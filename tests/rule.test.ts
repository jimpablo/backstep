import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { startBackstep } from "./backstep-harness.js";
import type { ScriptedReply } from "./model-server.js";
import type { RpcClient } from "./rpc-client.js";
import { collectSteps } from "../extensions/backstep/steps.js";
import type { SessionEntry } from "@step-harness/coding-agent";

const root = resolve(import.meta.dirname, "..");
const COMMAND_ID = "backstep-rule";
const REWIND_NOTICE = "The conversation and the project files have already been put back to this point, so there is nothing to restore. Carry on with my request from here.";

async function sendBackstep(client: RpcClient, args: string): Promise<number> {
  const index = client.frames.length - 1;
  client.send("prompt", { id: COMMAND_ID, message: `/backstep ${args}` });
  return index;
}

async function commandDone(client: RpcClient, after: number): Promise<void> {
  await client.waitFor(
    (frame) => frame.type === "response" && frame.id === COMMAND_ID
      && client.frames.indexOf(frame) > after,
    "backstep command response",
  );
}

function noticesAfter(client: RpcClient, index: number) {
  return client.frames.filter((frame) =>
    frame.type === "extension_ui_request" && frame.method === "notify"
    && client.frames.indexOf(frame) > index);
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const text = (part as { text?: unknown }).text;
    return typeof text === "string" ? [text] : [];
  }).join("\n");
}

function diagnosis(quote: string): ScriptedReply {
  return {
    type: "text",
    text: JSON.stringify({
      verdict: "rewind",
      candidates: [{
        step: 1,
        quote,
        reason: "Step 1 caused the problem.",
        hint: "Avoid the first command.",
      }],
    }),
  };
}

test("only the exact first word --rule enables rule mode", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "--rule=true");
  const running = await client.noticeMatching(/Running Check: --rule=true/i, beforeCommand);
  assert.match(running.message!, /Running Check: --rule=true/);
  const selection = await client.nextUi("select", client.frames.indexOf(running));
  assert.equal(model.requests.length, 3);
  assert.equal(model.requests[2].model, "step-5");
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("--rule rewinds the latest non-zero exit without Step 5 or a Hint", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "exit 3" } },
    { type: "tool", name: "bash", arguments: { command: "printf later" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "--rule");
  const confirmation = await client.nextUi("confirm", beforeCommand);
  assert.match(confirmation.message!, /Selected by rule: Step 1: bash — exit 3/);
  assert.equal(client.frames.some((frame) =>
    frame.type === "extension_ui_request" && frame.method === "select"), false);
  client.respondUi(confirmation, { confirmed: true });
  await client.settledAfter(client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 4);
  assert.ok(model.requests.every((request) => request.model === "scripted"));
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: unknown }>;
  const userTexts = messages.filter((message) => message.role === "user").map((message) => messageText(message.content));
  assert.equal(userTexts.filter((text) => text === REWIND_NOTICE).length, 1);
  assert.equal(userTexts.some((text) => /Hint:/i.test(text)), false);
  assert.doesNotMatch(JSON.stringify(messages), /printf later|Original branch finished/);
  void root;
});

test("--rule with a Check retries the same Step three times without Step 5", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt; exit 1" } },
    { type: "text", text: "Original branch finished" },
    { type: "tool", name: "bash", arguments: { command: "printf attempt-one > state.txt" } },
    { type: "text", text: "Attempt 1 finished" },
    { type: "tool", name: "bash", arguments: { command: "printf attempt-two > state.txt" } },
    { type: "text", text: "Attempt 2 finished" },
    { type: "tool", name: "bash", arguments: { command: "printf attempt-three > state.txt" } },
    { type: "text", text: "Attempt 3 finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  }, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "--rule printf check; exit 1");
  const confirmation = await client.nextUi("confirm", beforeCommand);
  assert.match(confirmation.message!, /Selected by rule: Step 1/);
  assert.match(confirmation.message!, /Check: printf check; exit 1/);
  assert.match(confirmation.message!, /up to 3 Attempts/i);
  client.respondUi(confirmation, { confirmed: true });
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 8);
  assert.ok(model.requests.every((request) => request.model === "scripted"));
  assert.equal(client.frames.some((frame) =>
    frame.type === "extension_ui_request" && frame.method === "select"), false);

  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  for (const number of [1, 2, 3]) {
    assert.ok(notices.some((frame) => new RegExp(`Attempt ${number} of 3: Step 1`).test(frame.message ?? "")));
    assert.ok(notices.some((frame) => new RegExp(`Attempt ${number} of 3 failed`).test(frame.message ?? "")));
  }
  assert.equal(notices.some((frame) => /asking Step 5/i.test(frame.message ?? "")), false);
  const summaries = notices.filter((frame) => /^Attempts:/.test(frame.message ?? ""));
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].message!.split("\n"), [
    "Attempts:",
    "Attempt 1: Step 1 — failed (Check failed with exit code 1.)",
    "Attempt 2: Step 1 — failed (Check failed with exit code 1.)",
    "Attempt 3: Step 1 — failed (Check failed with exit code 1.)",
  ]);

  for (const index of [2, 4, 6]) {
    const messages = model.requests[index].messages as Array<{ role: string; content: unknown }>;
    const userTexts = messages.filter((message) => message.role === "user").map((message) => messageText(message.content));
    assert.equal(userTexts.filter((text) => text === REWIND_NOTICE).length, 1);
    assert.equal(userTexts.some((text) => /Hint:/i.test(text)), false);
  }
});

test("--rule confirmation says every Attempt returns to the same Step", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "exit 1" } },
    { type: "text", text: "Original branch finished" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "--rule false");
  const confirmation = await client.nextUi("confirm", beforeCommand);
  assert.match(confirmation.message!, /Every Attempt goes back to the same Step\./);
  assert.doesNotMatch(confirmation.message!, /Later Attempts may rewind to a different Step\./);
  client.respondUi(confirmation, { confirmed: false });
  await commandDone(client, beforeCommand);
});

test("--rule selects a Step whose tool result isError is true", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "read", arguments: { path: "missing.txt" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Read the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "--rule");
  const confirmation = await client.nextUi("confirm", beforeCommand);
  assert.match(confirmation.message!, /Selected by rule: Step 1: read — missing\.txt/);
  client.respondUi(confirmation, { confirmed: true });
  await client.settledAfter(client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 3);
  assert.ok(model.requests.every((request) => request.model === "scripted"));
});

test("--rule selects the last Step before a Stuck Conversation API error", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    { type: "invalid" },
    { type: "text", text: "Recovered branch continued" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Inspect the project." });
  await client.settledAfter(-1);
  const beforeFailure = client.frames.length - 1;
  await client.command("prompt", { message: "Continue." });
  await client.settledAfter(beforeFailure);

  const beforeCommand = await sendBackstep(client, "--rule");
  const confirmation = await client.nextUi("confirm", beforeCommand);
  assert.match(confirmation.message!, /Selected by rule: Step 2: bash — printf second/);
  client.respondUi(confirmation, { confirmed: true });
  await client.settledAfter(client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 5);
  assert.ok(model.requests.every((request) => request.model === "scripted"));
  assert.doesNotMatch(JSON.stringify(model.requests.at(-1)!.messages), /printf second|Continue\./);
});

test("--rule does nothing when no Step raised an error", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "--rule touch should-not-exist");
  const notice = await client.noticeMatching(/rule does not apply.*no Step raised an error/i, beforeCommand);
  assert.match(notice.message!, /rule does not apply.*no Step raised an error/i);
  await commandDone(client, beforeCommand);

  await assert.rejects(readFile(join(project, "should-not-exist")), { code: "ENOENT" });
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 2);
  assert.equal(client.frames.some((frame) =>
    frame.type === "extension_ui_request" && (frame.method === "select" || frame.method === "confirm")), false);
});

test("--rule does nothing when the selected Step has no snapshot", async (t) => {
  const { client, home, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "exit 3" } },
    { type: "text", text: "Original branch finished" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const projects = join(home, ".local", "share", "backstep", "snapshots");
  const projectSnapshots = await readdir(projects);
  const sessionSnapshots = await readdir(join(projects, projectSnapshots[0]));
  const [snapshot] = await readdir(join(projects, projectSnapshots[0], sessionSnapshots[0]));
  await writeFile(join(projects, projectSnapshots[0], sessionSnapshots[0], snapshot, "manifest.json"), "{damaged");

  const beforeCommand = await sendBackstep(client, "--rule");
  const notice = await client.noticeMatching(/rule does not apply.*Step 1 has no file snapshot/i, beforeCommand);
  assert.match(notice.message!, /rule does not apply.*Step 1 has no file snapshot/i);
  await commandDone(client, beforeCommand);

  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 2);
  assert.equal(client.frames.some((frame) =>
    frame.type === "extension_ui_request" && (frame.method === "select" || frame.method === "confirm")), false);
});

test("a timed out tool result marks the Step as an error", () => {
  const entries: SessionEntry[] = [
    {
      id: "assistant",
      parentId: "user",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 5" } }],
        timestamp: 0,
        stopReason: "tool_calls",
      },
    },
    {
      id: "result",
      parentId: "assistant",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        content: [],
        isError: false,
        timestamp: 0,
        details: { execution: { exitCode: null, timedOut: true } },
      },
    },
  ];
  assert.equal(collectSteps(entries)[0].error, true);
});

test("--rule stop restores everything without Step 5", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt; exit 1" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch still working", delayMs: 1_000 },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  }, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "--rule false");
  const confirmation = await client.nextUi("confirm", beforeCommand);
  client.respondUi(confirmation, { confirmed: true });
  await model.waitForRequests(3);
  const stopped = await client.command("prompt", { message: "/backstep stop" });
  assert.equal(stopped.success, true);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 3);
  assert.ok(model.requests.every((request) => request.model === "scripted"));
  const notices = noticesAfter(client, client.frames.indexOf(confirmation));
  assert.ok(notices.some((frame) => /Attempt 1 of 3 stopped.*restored/i.test(frame.message ?? "")));
  assert.equal(notices.some((frame) => /Attempt 2 of 3|asking Step 5/i.test(frame.message ?? "")), false);
});
