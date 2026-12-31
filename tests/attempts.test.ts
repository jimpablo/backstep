import assert from "node:assert/strict";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { confirmSelection, startBackstep } from "./backstep-harness.js";
import type { ScriptedReply } from "./model-server.js";
import type { RpcClient } from "./rpc-client.js";

const root = resolve(import.meta.dirname, "..");

function diagnosis(quote: string): ScriptedReply {
  return {
    type: "text",
    text: JSON.stringify({
      verdict: "rewind",
      candidates: [{
        step: 1,
        quote,
        reason: "Step 1 caused the problem.",
        hint: "Do not repeat the broken command.",
      }],
    }),
  };
}

const COMMAND_ID = "backstep-attempts";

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

async function chooseAndConfirm(
  client: RpcClient,
  beforeCommand: number,
  beforeConfirm?: () => Promise<void>,
) {
  const selection = await client.nextUi("select", beforeCommand);
  await beforeConfirm?.();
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

test("Check announces its command before running", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "printf check-started; exit 1");
  const notice = await client.nextUi("notify", beforeCommand);
  assert.match(notice.message!, /Running Check: printf check-started; exit 1/i);
  const diagnosisNotice = await client.noticeMatching(/asking Step 5/i, client.frames.indexOf(notice));
  assert.match(diagnosisNotice.message!, /asking Step 5/i);
  const selection = await client.nextUi("select", client.frames.indexOf(diagnosisNotice));
  assert.equal(model.requests.length, 3);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("cancelling after a failing initial Check keeps files changed during the Check", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "touch check-started; while [ ! -f check-finish ]; do sleep 0.01; done; exit 1",
  );
  await waitForFile(join(project, "check-started"));
  await writeFile(join(project, "state.txt"), "user edit\n");
  await writeFile(join(project, "new.txt"), "new file\n");
  await writeFile(join(project, "check-finish"), "");
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.equal(await readFile(join(project, "new.txt"), "utf8"), "new file\n");
  await stat(join(project, "check-started"));
});

test("a passing initial Check keeps files changed during the Check", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "touch check-started; while [ ! -f check-finish ]; do sleep 0.01; done; exit 0",
  );
  await waitForFile(join(project, "check-started"));
  await writeFile(join(project, "state.txt"), "user edit\n");
  await writeFile(join(project, "new.txt"), "new file\n");
  await writeFile(join(project, "check-finish"), "");
  await client.noticeMatching(/Check passed/i, beforeCommand);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.equal(await readFile(join(project, "new.txt"), "utf8"), "new file\n");
  await stat(join(project, "check-started"));
});

test("stopping the initial Check keeps files changed during the Check", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "touch check-started; sleep 5");
  await waitForFile(join(project, "check-started"));
  await writeFile(join(project, "state.txt"), "user edit\n");
  await writeFile(join(project, "new.txt"), "new file\n");
  const stopped = await client.command("prompt", { message: "/backstep stop" });
  assert.equal(stopped.success, true);
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.equal(await readFile(join(project, "new.txt"), "utf8"), "new file\n");
  await stat(join(project, "check-started"));
  assert.equal(client.frames.some((frame) =>
    frame.type === "extension_ui_request" && (frame.method === "select" || frame.method === "confirm")), false);
});

test("a passing Check runs before the Diagnosis and stops", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "true");
  const started = await client.noticeMatching(/Running Check: true/i, beforeCommand);
  assert.match(started.message!, /Running Check: true/i);
  const notice = await client.noticeMatching(/Check passed/i, client.frames.indexOf(started));
  assert.match(notice.message!, /Check passed/i);
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 2);
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("a Check uses the main process exit code without waiting for background output", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const started = Date.now();
  const beforeCommand = await sendBackstep(client, "sleep 6 & echo ok; exit 0");
  const running = await client.noticeMatching(/Running Check: sleep 6 & echo ok; exit 0/i, beforeCommand);
  assert.match(running.message!, /Running Check: sleep 6 & echo ok; exit 0/i);
  const notice = await client.noticeMatching(/Check passed/i, client.frames.indexOf(running));
  assert.match(notice.message!, /Check passed/i);
  await commandDone(client, beforeCommand);

  assert.ok(Date.now() - started < 4_000, "Check waited for background output");
  assert.equal(model.requests.length, 2);
});

test("a failing Check output reaches the Diagnosis and the confirmation shows the Check", async (t) => {
  const check = "printf 'check-output-marker' >&2; exit 1";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, check);
  const selection = await client.nextUi("select", beforeCommand);
  assert.match(JSON.stringify(model.requests[2].messages), /check-output-marker/);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  assert.match(confirmation.message!, /Check: printf 'check-output-marker'/);
  assert.match(confirmation.message!, /Later Attempts may rewind to a different Step\./);
  assert.doesNotMatch(confirmation.message!, /Every Attempt goes back to the same Step\./);
  client.respondUi(confirmation, { confirmed: false });
  await commandDone(client, beforeCommand);
});

test("failing Check output keeps split UTF-8 characters intact", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "printf '\\342'; sleep 0.05; printf '\\202'; sleep 0.05; printf '\\254'; exit 1");
  const selection = await client.nextUi("select", beforeCommand);
  const request = JSON.stringify(model.requests[2].messages);
  assert.match(request, /€/);
  assert.doesNotMatch(request, /\uFFFD/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("long Check output keeps its beginning and end", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "printf 'CHECK-'; printf 'HEAD'; head -c 25000 /dev/zero | tr '\\0' x; printf 'CHECK-'; printf 'TAIL'; exit 1",
  );
  const selection = await client.nextUi("select", beforeCommand);
  const request = JSON.stringify(model.requests.at(-1)!.messages);
  assert.match(request, /CHECK-HEAD/);
  assert.match(request, /CHECK-TAIL/);
  assert.match(request, /shortened/i);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("a command without a Check returns before the rewound Agent settles", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
    { type: "text", text: "Rewound branch still working", delayMs: 500 },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(confirmation),
    "backstep command response before Agent settlement",
    200,
  );
});

test("a passing Attempt keeps the new conversation and files", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "tool", name: "bash", arguments: { command: "printf fixed > state.txt" } },
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, 'test "$(cat state.txt)" = fixed');
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await client.noticeMatching(/Check passed/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "fixed");
  assert.equal(model.requests.length, 5);
  assert.notEqual((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("a failing Attempt restores the conversation and the user's file edits", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "tool", name: "bash", arguments: { command: "printf still-broken > state.txt" } },
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, 'test "$(cat state.txt)" = fixed');
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await client.noticeMatching(/Check failed.*restored/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("Restore keeps file edits made while Diagnosis and confirmation are open", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "before Diagnosis\n");

  const beforeCommand = await sendBackstep(client, "false");
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  await writeFile(join(project, "state.txt"), "after confirm\n");
  await writeFile(join(project, "new.txt"), "new after confirm\n");
  client.respondUi(confirmation, { confirmed: true });
  await client.noticeMatching(/restored.*just after you confirmed/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "after confirm\n");
  assert.equal(await readFile(join(project, "new.txt"), "utf8"), "new after confirm\n");
});

test("Rewind and Restore clear the editor after tree navigation", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "text", text: "Rewound branch finished" },
  ]);
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await commandDone(client, beforeCommand);

  const clears = client.frames.filter((frame) =>
    frame.type === "extension_ui_request" && frame.method === "set_editor_text"
    && client.frames.indexOf(frame) > client.frames.indexOf(confirmation));
  assert.equal(clears.length, 2);
  assert.deepEqual(clears.map((frame) => frame.text), ["", ""]);
});

test("stopping the Attempt restores everything", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "text", text: "Rewound branch still working", delayMs: 500 },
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
  await client.command("abort");
  await client.noticeMatching(/stopped.*restored/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("a hanging Check times out, stops its child and restores everything", async (t) => {
  const { client, home, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "tool", name: "bash", arguments: { command: "touch attempt-started" } },
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  }, { BACKSTEP_CHECK_TIMEOUT_MS: "50" });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(
    client,
    'if [ -f attempt-started ]; then sleep 5 & echo $! > "$HOME/child.pid"; wait; else exit 1; fi',
  );
  const { confirmation } = await chooseAndConfirm(client, beforeCommand, async () => {
    await assert.rejects(readFile(join(home, "child.pid")), { code: "ENOENT" });
  });
  await client.noticeMatching(/timed out.*restored/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  const pid = Number(await readFile(join(home, "child.pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("an Attempt crash restores everything and reports it", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "error", status: 500, message: "Attempt crashed" },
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
  await client.noticeMatching(/Attempt 1 of 3 failed.*Attempt crashed.*restored/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("an Agent that never starts restores everything after the startup timeout", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
  ], [join(root, "tests/fixtures/unregister-provider-before-attempt.ts")], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  }, { BACKSTEP_AGENT_START_TIMEOUT_MS: "50" });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  await client.noticeMatching(/did not start.*restored/i, client.frames.indexOf(confirmation));
  await commandDone(client, beforeCommand);

  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("a preview scan limit keeps files changed by the failing Check", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "for i in $(seq 0 51); do truncate -s 20971520 large-$i.bin; done; exit 1",
  );
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const notice = await client.noticeMatching(/snapshot limit/i, client.frames.indexOf(selection));
  assert.match(notice.message!, /snapshot limit/i);
  await commandDone(client, beforeCommand);
  assert.equal((await stat(join(project, "large-0.bin"))).size, 20 * 1024 * 1024);
});

test("Restore keeps a new oversized file and reports it", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
    { type: "text", text: "Rewound branch finished" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "truncate -s 20971521 new-large.bin; exit 1");
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  client.respondUi(confirmation, { confirmed: true });
  const skippedNotice = await client.noticeMatching(/Skipped paths were not restored/i, client.frames.indexOf(confirmation));
  await client.noticeMatching(/Check failed.*not restored/i, client.frames.indexOf(skippedNotice));
  await commandDone(client, beforeCommand);
  assert.equal((await stat(join(project, "new-large.bin"))).size, 20 * 1024 * 1024 + 1);
});

test("Restore reports an unreadable file instead of claiming success", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
    { type: "tool", name: "bash", arguments: { command: "touch attempt-started" } },
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "if [ -f attempt-started ]; then printf after > state.txt; chmod 000 state.txt; fi; exit 1",
  );
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  client.respondUi(confirmation, { confirmed: true });
  await client.noticeMatching(/Check failed.*unreadable.*not restored/i, client.frames.indexOf(selection));
  await commandDone(client, beforeCommand);
  await chmod(join(project, "state.txt"), 0o600);
  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "after");
});

test("Restore rewinds a covered file that became oversized", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
    { type: "tool", name: "bash", arguments: { command: "touch attempt-started" } },
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "if [ -f attempt-started ]; then truncate -s 20971521 state.txt; fi; exit 1",
  );
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  client.respondUi(confirmation, { confirmed: true });
  await client.noticeMatching(/Check failed.*restored/i, client.frames.indexOf(selection));
  await commandDone(client, beforeCommand);
  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "before\n");
});

test("a second Backstep command cannot interrupt a running Attempt", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "tool", name: "bash", arguments: { command: "touch attempt-started" } },
    { type: "text", text: "Rewound branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  }, { BACKSTEP_CHECK_TIMEOUT_MS: "2_000" });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(
    client,
    "if [ -f attempt-started ]; then touch attempt-check-started; sleep 1; exit 1; else exit 1; fi",
  );
  const { confirmation } = await chooseAndConfirm(client, beforeCommand, async () => {
    await assert.rejects(readFile(join(project, "attempt-check-started")), { code: "ENOENT" });
  });
  await waitForFile(join(project, "attempt-check-started"));
  const secondCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep true" });
  const secondNotice = await client.noticeMatching(/already running|in progress/i, secondCommand);
  assert.match(secondNotice.message!, /already running|in progress/i);
  await client.noticeMatching(/Check failed.*restored/i, client.frames.indexOf(secondNotice));
  await commandDone(client, beforeCommand);
});

test("new RPC input is blocked while Backstep owns the project", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf broken > state.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf broken > state.txt"),
    { type: "tool", name: "bash", arguments: { command: "touch attempt-started" } },
    { type: "text", text: "Rewound branch finished" },
    diagnosis("printf broken > state.txt"),
  ], [], async (directory) => {
    await writeFile(join(directory, "state.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  await writeFile(join(project, "state.txt"), "user edit\n");

  const beforeCommand = await sendBackstep(
    client,
    "if [ -f attempt-started ]; then touch attempt-check-started; sleep 0.2; exit 1; else exit 1; fi",
  );
  const { confirmation } = await chooseAndConfirm(client, beforeCommand, async () => {
    await assert.rejects(readFile(join(project, "attempt-check-started")), { code: "ENOENT" });
  });
  await waitForFile(join(project, "attempt-check-started"));
  const blocked = await client.command("prompt", { message: "Change the project during Check." });
  assert.equal(blocked.success, true);
  const notice = await client.noticeMatching(/Backstep is running.*try again later/i, client.frames.indexOf(confirmation));
  await client.noticeMatching(/Check failed.*restored/i, client.frames.indexOf(notice));
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 6);
  assert.equal(await readFile(join(project, "state.txt"), "utf8"), "user edit\n");
});

test("an extension approval gate still runs during the Attempt", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis("printf first"),
    { type: "tool", name: "bash", arguments: { command: "printf protected > protected.txt" } },
    { type: "text", text: "Rewound branch finished" },
  ], [join(root, "tests/fixtures/approval-gate.ts")]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await sendBackstep(client, "false");
  const { confirmation } = await chooseAndConfirm(client, beforeCommand);
  const approval = await client.nextUi("select", client.frames.indexOf(confirmation));
  assert.match(approval.title!, /protected command/i);
  client.respondUi(approval, { value: "No" });
  await client.noticeMatching(/Check failed.*restored/i, client.frames.indexOf(approval));
  await commandDone(client, beforeCommand);
  await assert.rejects(readFile(join(project, "protected.txt")), { code: "ENOENT" });
});
