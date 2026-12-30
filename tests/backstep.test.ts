import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ScriptedModelServer } from "./model-server.js";
import { RpcClient } from "./rpc-client.js";

const root = resolve(import.meta.dirname, "..");

async function readOptionalFile(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function startBackstep(
  t: test.TestContext,
  replies: Parameters<ScriptedModelServer["enqueue"]>,
  extraExtensions: string[] = [],
) {
  const directory = await mkdtemp(join(tmpdir(), "backstep-test-"));
  const project = join(directory, "project");
  const home = join(directory, "home");
  const sessions = join(directory, "sessions");
  await Promise.all([
    mkdir(project),
    mkdir(join(home, ".stepcode"), { recursive: true }),
  ]);
  const model = new ScriptedModelServer();
  await model.start();
  model.enqueue(...replies);

  const client = new RpcClient([
    "--mode", "rpc",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-update-check",
    "--approve",
    "--provider", "scripted",
    "--model", "scripted/scripted",
    "--session-dir", sessions,
    "--extension", join(root, "tests/fixtures/provider.ts"),
    "--extension", join(root, "extensions/backstep/index.ts"),
    ...extraExtensions.flatMap((extension) => ["--extension", extension]),
    "--cwd", project,
  ], {
    HOME: home,
    STEP_CODING_AGENT_DIR: join(home, ".stepcode", "agent"),
    BACKSTEP_TEST_MODEL_URL: model.url(),
  });

  t.after(async () => {
    await client.close();
    await model.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const commands = await client.command("get_commands");
  assert.equal(commands.success, true);
  await client.command("set_auto_compaction", { enabled: false });
  await client.command("set_auto_retry", { enabled: false });
  return { client, model, home };
}

test("RPC tests leave the real Step Code config unchanged", async (t) => {
  const realConfig = join(homedir(), ".stepcode", "config.toml");
  const before = await readOptionalFile(realConfig);
  const { client, home } = await startBackstep(t, []);
  await client.close();

  assert.deepEqual(await readOptionalFile(realConfig), before);
  assert.notEqual(await readOptionalFile(join(home, ".stepcode", "config.toml")), null);
});

test("choosing the first Step keeps the user's original request", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ]);

  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 3);
  const rewoundRequest = JSON.stringify(model.requests[2].messages);
  assert.match(rewoundRequest, /Please inspect the project\./);
  assert.match(rewoundRequest, /Backstep rewound/);
  assert.doesNotMatch(rewoundRequest, /printf first/);
  assert.doesNotMatch(rewoundRequest, /Original branch finished/);
});

test("parallel tool calls from one message are rewound together", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tools", calls: [
      { name: "bash", arguments: { command: "printf first" } },
      { name: "bash", arguments: { command: "printf second" } },
    ] },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ]);

  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 2);
  client.respondUi(selection, { value: selection.options![1] });
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 3);
  const rewoundRequest = JSON.stringify(model.requests[2].messages);
  assert.match(rewoundRequest, /Please inspect the project\./);
  assert.match(rewoundRequest, /Backstep rewound/);
  assert.doesNotMatch(rewoundRequest, /printf first/);
  assert.doesNotMatch(rewoundRequest, /printf second/);
  assert.doesNotMatch(rewoundRequest, /Original branch finished/);
});

test("Backstep recovers a Stuck Conversation", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf image" } },
    { type: "text", text: "I read the image" },
    { type: "invalid" },
    { type: "text", text: "Recovered branch continued" },
  ]);

  await client.command("prompt", { message: "Read the image." });
  await client.settledAfter(-1);
  const beforeFailure = client.frames.length - 1;
  await client.command("prompt", { message: "Continue." });
  await client.settledAfter(beforeFailure);
  assert.equal(model.requests.length, 3);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 4);
  const recoveredRequest = JSON.stringify(model.requests[3].messages);
  assert.match(recoveredRequest, /Read the image\./);
  assert.match(recoveredRequest, /Backstep rewound/);
  assert.doesNotMatch(recoveredRequest, /I read the image/);
  assert.doesNotMatch(recoveredRequest, /Continue\./);
});

test("cancelled tree navigation does not send the Hint or continue", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Unexpected continuation" },
  ], [join(root, "tests/fixtures/cancel-navigation.ts")]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const notice = await client.nextUi("notify", client.frames.indexOf(selection));
  assert.match(notice.message!, /could not change branches/i);
  assert.equal(notice.notifyType, "warning");
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(notice),
    "cancelled navigation command response",
  );

  const messagesAfter = await client.command("get_messages");
  const treeAfter = await client.command("get_tree");
  assert.deepEqual(messagesAfter.data, messagesBefore.data);
  assert.equal(treeAfter.data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 2);
});

test("cancelling the selection changes nothing", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { cancelled: true });
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(selection),
    "cancelled command response",
  );

  const messagesAfter = await client.command("get_messages");
  const treeAfter = await client.command("get_tree");
  assert.deepEqual(messagesAfter.data, messagesBefore.data);
  assert.equal(treeAfter.data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 2);
});

test("a busy agent gets a notice and nothing changes", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "text", text: "Finished working", delayMs: 400 },
  ]);
  const beforePrompt = client.frames.length - 1;
  client.send("prompt", { message: "Work for a while." });
  await model.waitForRequests(1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const notice = await client.nextUi("notify", beforeCommand);
  assert.match(notice.message!, /agent is working/i);
  assert.equal(notice.notifyType, "warning");
  await client.settledAfter(beforePrompt);

  assert.equal(client.frames.some((frame) => frame.method === "select"), false);
  assert.equal(model.requests.length, 1);
});

test("a session without a Step gets a notice and nothing changes", async (t) => {
  const { client, model } = await startBackstep(t, []);
  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const notice = await client.nextUi("notify", beforeCommand);
  assert.match(notice.message!, /no Step/i);
  assert.equal(notice.notifyType, "warning");
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(notice),
    "empty session command response",
  );

  const messages = await client.command("get_messages");
  assert.deepEqual(messages.data!.messages, []);
  assert.equal(model.requests.length, 0);
});

test("a chosen Step rewinds the next request and keeps the dropped work as a branch", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ]);

  const commandList = await client.command("get_commands");
  const commands = commandList.data!.commands as Array<{ name: string }>;
  assert.ok(commands.some((command) => command.name === "backstep"), "/backstep is offered");

  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  const options = selection.options!;
  assert.equal(options.length, 2);
  assert.match(options[0], /Step 1.*bash.*printf first/);
  assert.match(options[1], /Step 2.*bash.*printf second/);
  client.respondUi(selection, { value: options[1] });
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 4);
  const rewoundRequest = JSON.stringify(model.requests[3].messages);
  assert.match(rewoundRequest, /Please inspect the project\./);
  assert.match(rewoundRequest, /printf first/);
  assert.match(rewoundRequest, /Backstep rewound/);
  assert.doesNotMatch(rewoundRequest, /printf second/);
  assert.doesNotMatch(rewoundRequest, /Original branch finished/);

  const tree = await client.command("get_tree");
  const serializedTree = JSON.stringify(tree.data);
  assert.match(serializedTree, /printf second/);
  assert.match(serializedTree, /Original branch finished/);
});
