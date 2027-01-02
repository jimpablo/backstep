import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { startBackstep } from "./backstep-harness.js";
import type { ScriptedReply } from "./model-server.js";
import type { RpcClient } from "./rpc-client.js";

const root = resolve(import.meta.dirname, "..");

function diagnosis(candidates: Array<{ step: number; quote: string; hint: string }>): ScriptedReply {
  return {
    type: "text",
    text: JSON.stringify({
      verdict: "rewind",
      candidates: candidates.map((candidate) => ({
        ...candidate,
        reason: `Step ${candidate.step} caused the problem.`,
      })),
    }),
  };
}

const COMMAND_ID = "backstep-main";

async function sendBackstep(client: RpcClient, check: string): Promise<number> {
  const index = client.frames.length - 1;
  client.send("prompt", { id: COMMAND_ID, message: `/backstep ${check}` });
  return index;
}

async function commandDone(client: RpcClient, after: number): Promise<void> {
  await client.waitFor(
    (frame) => frame.type === "response" && frame.id === COMMAND_ID
      && client.frames.indexOf(frame) > after,
    "backstep command response",
  );
}

async function chooseAndConfirm(client: RpcClient, beforeCommand: number) {
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  client.respondUi(confirmation, { confirmed: true });
  return { selection, confirmation };
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      await readFile(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function noticesAfter(client: RpcClient, index: number) {
  return client.frames.filter((frame) =>
    frame.type === "extension_ui_request" && frame.method === "notify"
    && client.frames.indexOf(frame) > index);
}

test("a cancelled Rewind does not announce an Attempt start", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf first", hint: "Avoid it." }]),
  ], [join(root, "tests/fixtures/cancel-navigation.ts")]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.equal(notices.some((frame) => /^Attempt 1 of 3:/.test(frame.message ?? "")), false);
  assert.ok(notices.some((frame) => /could not change branches/i.test(frame.message ?? "")));
});

test("the second Attempt learns from the first and can pass", async (t) => {
  const check = 'if [ "$(cat state.txt)" = fixed ]; then exit 0; fi; echo "check saw $(cat state.txt)"; exit 1';
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf original > original.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf broken > state.txt", hint: "Avoid the first command." },
      { step: 2, quote: "printf original > original.txt", hint: "Avoid the second command." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt; printf attempt-one > original.txt" } },
    { type: "text", text: "First Attempt finished" },
    diagnosis([
      { step: 2, quote: "printf original > original.txt", hint: "Use the second Step." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt; printf fixed > original.txt" } },
    { type: "text", text: "Second Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
    await writeFile(join(directory, "original.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, check);
  const { selection, confirmation } = await chooseAndConfirm(client, beforeCommand);
  assert.match(confirmation.message!, /up to 3 Attempts/i);
  assert.match(confirmation.message!, /do not change project files/i);
  assert.match(confirmation.message!, /ctrl\+q|\/backstep stop/i);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "fixed");
  assert.equal(await readFile(join(project, "original.txt"), "utf8"), "fixed");
  assert.equal(model.requests.length, 9);
  const secondDiagnosis = model.requests[6].messages as Array<{ role: string; content: string }>;
  const request = secondDiagnosis.find((message) => message.role === "user")!.content;
  assert.match(request, /printf broken > state\.txt/);
  assert.match(request, /attempt-one/);
  assert.match(request, /check saw attempt-one/);
  assert.match(request, /Step 2/);
  assert.match(request, /Avoid the second command/);
  assert.match(request, /Agent actions:\nAction 1: bash/);
  assert.doesNotMatch(request, /Agent actions:\nStep 1:/);
  const systemPrompt = secondDiagnosis.find((message) => message.role === "system")!.content;
  assert.ok(systemPrompt.includes(
    "A Candidate's step and quote must come only from a Step in the original conversation, never from Previous Attempts.",
  ));

  const notices = client.frames.filter((frame) =>
    frame.type === "extension_ui_request" && frame.method === "notify"
    && client.frames.indexOf(frame) > client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 1 of 3.*Step 1/i.test(frame.message ?? "")));
  const secondStart = notices.find((frame) => /^Attempt 2 of 3:/.test(frame.message ?? ""));
  assert.match(secondStart!.message!, /Step 2/);
  assert.match(secondStart!.message!, /Attempt 1 failed: Check failed with exit code 1\./);
  assert.ok(notices.some((frame) => /Attempt 1.*Step 1.*failed/i.test(frame.message ?? "")));
  assert.ok(notices.some((frame) => /Attempt 2.*Step 2.*passed/i.test(frame.message ?? "")));
  assert.equal(client.frames.filter((frame) => frame.type === "extension_ui_request" && frame.method === "select").length, 1);
  assert.equal(client.frames.filter((frame) => frame.type === "extension_ui_request" && frame.method === "confirm").length, 1);
  void root;
  void selection;
});

test("Diagnosis reuses the pre-Check scan across Attempts", async (t) => {
  const check = 'printf check >> check-created.txt; if [ "$(cat state.txt)" = fixed ]; then exit 0; fi; echo "check saw $(cat state.txt)"; exit 1';
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf original > original.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf broken > state.txt", hint: "Avoid the first command." },
      { step: 2, quote: "printf original > original.txt", hint: "Avoid the second command." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt; printf attempt-one > original.txt" } },
    { type: "text", text: "First Attempt finished" },
    diagnosis([
      { step: 2, quote: "printf original > original.txt", hint: "Use the second Step." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt; printf fixed > original.txt" } },
    { type: "text", text: "Second Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
    await writeFile(join(directory, "original.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, check);
  await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "fixed");
  for (const index of [3, 6]) {
    const messages = model.requests[index].messages as Array<{ role: string; content: string }>;
    const request = messages.find((message) => message.role === "user")!.content;
    assert.doesNotMatch(request, /Project files after this Step:.*check-created\.txt/);
  }
});

test("parallel Agent actions do not include the Step group notice", async (t) => {
  const check = 'if [ "$(cat state.txt)" = fixed ]; then exit 0; fi; exit 1';
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf original > original.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf broken > state.txt", hint: "Avoid the first command." },
      { step: 2, quote: "printf original > original.txt", hint: "Avoid the second command." },
    ]),
    { type: "tools", calls: [
      { name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
      { name: "bash", arguments: { command: "printf parallel > parallel.txt" } },
    ] },
    { type: "text", text: "First Attempt finished" },
    diagnosis([
      { step: 2, quote: "printf original > original.txt", hint: "Use the second Step." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt; printf fixed > original.txt" } },
    { type: "text", text: "Second Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
    await writeFile(join(directory, "original.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, check);
  await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  const messages = model.requests[6].messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  assert.match(request, /Agent actions:\nAction 1: bash/);
  assert.match(request, /Action 2: bash/);
  assert.doesNotMatch(request, /Steps 1-2 ran together\. Going back to any of them undoes all of them\./);
});

test("three failed Attempts restore the confirmed conversation and files", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf one > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf two > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf three > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf one > state.txt", hint: "Avoid Step 1." },
      { step: 2, quote: "printf two > state.txt", hint: "Avoid Step 2." },
      { step: 3, quote: "printf three > state.txt", hint: "Avoid Step 3." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
    { type: "text", text: "Attempt 1 finished" },
    diagnosis([{ step: 2, quote: "printf two > state.txt", hint: "Avoid Step 2." }]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-two > state.txt" } },
    { type: "text", text: "Attempt 2 finished" },
    diagnosis([{ step: 3, quote: "printf three > state.txt", hint: "Avoid Step 3." }]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-three > state.txt" } },
    { type: "text", text: "Attempt 3 finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
    await mkdir(join(directory, "node_modules"));
    await writeFile(join(directory, "node_modules", "keep.txt"), "dependency\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "echo check-failed; exit 1");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 13);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  for (const number of [1, 2, 3]) {
    assert.ok(notices.some((frame) => new RegExp(`Attempt ${number} of 3: Step ${number}`).test(frame.message ?? "")));
    assert.ok(notices.some((frame) => new RegExp(`Attempt ${number} of 3 failed`).test(frame.message ?? "")));
  }
  const summaries = notices.filter((frame) => /^Attempts:/.test(frame.message ?? ""));
  assert.equal(summaries.length, 1);
  assert.equal(notices.filter((frame) => /^Skipped paths were not restored:/.test(frame.message ?? "")).length, 1);
  assert.deepEqual(summaries[0].message!.split("\n"), [
    "Attempts:",
    "Attempt 1: Step 1 — failed (Check failed with exit code 1.)",
    "Attempt 2: Step 2 — failed (Check failed with exit code 1.)",
    "Attempt 3: Step 3 — failed (Check failed with exit code 1.)",
  ]);
  assert.equal(client.frames.filter((frame) => frame.type === "extension_ui_request" && frame.method === "select").length, 1);
  assert.equal(client.frames.filter((frame) => frame.type === "extension_ui_request" && frame.method === "confirm").length, 1);
});

test("a duplicate Step and Hint falls back to an unused old Candidate", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf one > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf two > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf one > state.txt", hint: "Avoid the first Step." },
      { step: 2, quote: "printf two > state.txt", hint: "Avoid the second Step." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
    { type: "text", text: "First Attempt finished" },
    diagnosis([
      { step: 1, quote: "printf one > state.txt", hint: "  avoid   THE first step.  " },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt" } },
    { type: "text", text: "Second Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, 'test "$(cat state.txt)" = fixed');
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "fixed");
  assert.equal(model.requests.length, 9);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 2 of 3: Step 2/i.test(frame.message ?? "")));
  assert.equal(notices.filter((frame) => /Attempt 2 of 3:/.test(frame.message ?? "")).length, 1);
  const secondDiagnosis = model.requests[6].messages as Array<{ role: string; content: string }>;
  assert.match(secondDiagnosis.find((message) => message.role === "user")!.content, /Avoid the second Step/);
});

test("a failed follow-up Diagnosis falls back to an unused old Candidate", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf one > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf two > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf one > state.txt", hint: "Avoid the first Step." },
      { step: 2, quote: "printf two > state.txt", hint: "Avoid the second Step." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
    { type: "text", text: "First Attempt finished" },
    { type: "error", status: 500, message: "Step 5 unavailable" },
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt" } },
    { type: "text", text: "Second Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, 'test "$(cat state.txt)" = fixed');
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "fixed");
  assert.equal(model.requests.length, 9);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 2 of 3: Step 2/i.test(frame.message ?? "")));
});

test("no unused Candidate stops after the first failed Attempt", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf broken > state.txt", hint: "Avoid the broken command." }]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
    { type: "text", text: "First Attempt finished" },
    diagnosis([{ step: 1, quote: "printf broken > state.txt", hint: "avoid the   BROKEN command." }]),
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 6);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /could not find an unused Candidate/i.test(frame.message ?? "")));
  assert.equal(notices.some((frame) => /Attempt 2 of 3:/i.test(frame.message ?? "")), false);
});

test("a transient Agent failure restores everything and stops retrying", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf broken > state.txt", hint: "Avoid the broken command." }]),
    { type: "error", status: 429, message: "Rate limit exceeded", errorType: "rate_limit_error" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 4);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.equal(notices.some((frame) => /Attempt 2 of 3/i.test(frame.message ?? "")), false);
  assert.ok(notices.some((frame) => /Rate limit exceeded.*restored/i.test(frame.message ?? "")));
});

test("the summary keeps each Attempt on one short line", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf broken > state.txt", hint: "Avoid the broken command." }]),
    { type: "error", status: 500, message: `First line\nSecond line ${"x".repeat(300)}` },
  ]);
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  const summaries = notices.filter((frame) => /^Attempts:/.test(frame.message ?? ""));
  assert.equal(summaries.length, 1);
  const lines = summaries[0].message!.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^Attempt 1: Step 1 — failed \(.+\.\.\.\)$/);
  assert.match(lines[1], /First line/);
  assert.match(lines[1], /Second line/);
  assert.equal(lines[1].includes("x".repeat(300)), false);
  assert.ok(lines[1].length < 240);
});

test("a conversation-damage Agent failure counts as failed and retries", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf one > state.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf two > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf one > state.txt", hint: "Avoid the first Step." },
      { step: 2, quote: "printf two > state.txt", hint: "Avoid the second Step." },
    ]),
    { type: "error", status: 400, message: "Bad request: messages[2].content[0].type: Field required", errorType: "invalid_request_error" },
    diagnosis([{ step: 2, quote: "printf two > state.txt", hint: "Avoid the second Step." }]),
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt" } },
    { type: "text", text: "Second Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, 'test "$(cat state.txt)" = fixed');
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "fixed");
  assert.equal(model.requests.length, 8);
  const secondDiagnosis = [...model.requests].reverse().find((request) =>
    request.model === "step-5" && JSON.stringify(request.messages).includes("Previous Attempts"));
  assert.ok(secondDiagnosis);
  const messages = secondDiagnosis.messages as Array<{ role: string; content: string }>;
  assert.match(messages.find((message) => message.role === "user")!.content, /This Attempt got the Conversation stuck again\. Its Hint did not prevent it\./);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 1 of 3 failed.*Bad request/i.test(frame.message ?? "")));
  assert.ok(notices.some((frame) => /Attempt 2 of 3: Step 2/i.test(frame.message ?? "")));
  assert.ok(notices.some((frame) => /Attempt 2 of 3 passed/i.test(frame.message ?? "")));
});

test("an incomplete Restore stops before the next Attempt", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf broken > state.txt", hint: "Avoid the broken command." },
    ]),
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
    { type: "text", text: "First Attempt finished" },
  ], [join(root, "tests/fixtures/cancel-second-navigation.ts")], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.equal(model.requests.length, 5);
  assert.notEqual((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /could not fully restore everything/i.test(frame.message ?? "")));
  assert.equal(notices.some((frame) => /Attempt 2 of 3/i.test(frame.message ?? "")), false);
});

test("backstep stop interrupts a running Check and restores everything", async (t) => {
  const { client, home, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf broken > state.txt", hint: "Avoid the broken command." }]),
    { type: "tool", name: "bash", arguments: { command: "touch attempt-started" } },
    { type: "text", text: "First Attempt finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(
    client,
    'if [ -f attempt-started ]; then sleep 5 & echo $! > "$HOME/child.pid"; touch check-started; wait; else exit 1; fi',
  );
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await waitForFile(join(project, "check-started"));
  const stopped = await client.command("prompt", { message: "/backstep stop" });
  assert.equal(stopped.success, true);
  await commandDone(client, beforeCommand);

  const pid = Number(await readFile(join(home, "child.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 1 of 3 stopped.*restored/i.test(frame.message ?? "")));
  assert.equal(notices.some((frame) => /Attempt 2 of 3/i.test(frame.message ?? "")), false);
});

test("backstep stop interrupts a working Agent and restores everything", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf broken > state.txt", hint: "Avoid the broken command." }]),
    { type: "text", text: "Rewound branch still working", delayMs: 1_000 },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await model.waitForRequests(4);
  const stopped = await client.command("prompt", { message: "/backstep stop" });
  assert.equal(stopped.success, true);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 1 of 3 stopped.*restored/i.test(frame.message ?? "")));
  assert.equal(notices.some((frame) => /Attempt 2 of 3/i.test(frame.message ?? "")), false);
});

test("backstep stop interrupts a pending Diagnosis without changing anything", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    {
      type: "text",
      text: JSON.stringify({
        verdict: "rewind",
        candidates: [{ step: 1, quote: "printf first", reason: "Step 1 caused the problem.", hint: "Avoid it." }],
      }),
      delayMs: 500,
    },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "false");
  const running = await client.noticeMatching(/Running Check: false/i, beforeCommand);
  assert.match(running.message!, /Running Check: false/i);
  const started = await client.noticeMatching(/asking Step 5/i, client.frames.indexOf(running));
  assert.match(started.message!, /asking Step 5/i);
  await model.waitForRequests(3);
  const stopped = await client.command("prompt", { message: "/backstep stop" });
  assert.equal(stopped.success, true);
  await commandDone(client, beforeCommand);

  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "select"), false);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "confirm"), false);
});

test("backstep stop only notifies when no command is running", async (t) => {
  const { client, model } = await startBackstep(t, []);
  const beforeCommand = client.frames.length - 1;
  const response = await client.command("prompt", { message: "/backstep stop" });
  assert.equal(response.success, true);
  const notice = await client.noticeMatching(/Backstep is not running/i, beforeCommand);
  assert.match(notice.message!, /Backstep is not running/i);
  assert.equal(model.requests.length, 0);
});
