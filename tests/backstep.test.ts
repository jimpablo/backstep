import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ScriptedModelServer } from "./model-server.js";
import { RpcClient, type RpcFrame } from "./rpc-client.js";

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
  prepare?: (project: string) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "backstep-test-"));
  const project = join(directory, "project");
  const home = join(directory, "home");
  const sessions = join(directory, "sessions");
  await Promise.all([
    mkdir(project),
    mkdir(join(home, ".stepcode"), { recursive: true }),
  ]);
  await prepare?.(project);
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
    "--tools", "read,run_command,bash,edit,write",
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
    // Prevent fresh test homes from downloading the bundled steppage plugin.
    STEPCODE_STEPPAGE_INSTALLER_URL: "http://127.0.0.1:9/disabled",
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
  return { client, model, home, project };
}

async function confirmSelection(client: RpcClient, selection: RpcFrame): Promise<void> {
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  client.respondUi(confirmation, { confirmed: true });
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
  await confirmSelection(client, selection);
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
  await confirmSelection(client, selection);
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
  await confirmSelection(client, selection);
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
  await confirmSelection(client, selection);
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

test("a cancelled conversation restoration is reported after a file failure", async (t) => {
  const { client, home, project } = await startBackstep(t, [
    { type: "tool", name: "run_command", arguments: { command: "printf after > file.txt" } },
    { type: "text", text: "Original branch finished" },
  ], [join(root, "tests/fixtures/cancel-second-navigation.ts")], async (directory) => {
    await writeFile(join(directory, "file.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the file." });
  await client.settledAfter(-1);
  const projects = join(home, ".local", "share", "backstep", "snapshots");
  const projectSnapshots = join(projects, (await readdir(projects))[0]);
  const sessionSnapshots = join(projectSnapshots, (await readdir(projectSnapshots))[0]);
  const [step] = await readdir(sessionSnapshots);
  const objects = join(sessionSnapshots, step, "..", "objects");
  const [object] = await readdir(objects);
  await writeFile(join(objects, object), "partial");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  await confirmSelection(client, selection);
  const notice = await client.nextUi("notify", client.frames.indexOf(selection));

  assert.match(notice.message!, /conversation could not be restored/i);
  assert.equal(notice.notifyType, "error");
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "after");
  const treeAfter = await client.command("get_tree");
  assert.notEqual(treeAfter.data!.leafId, treeBefore.data!.leafId);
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

test("a chosen Step previews and restores files, including files ignored by Git", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: {
      command: "rm deleted.txt; printf after > changed.txt; printf new > created.txt; printf ignored-after > ignored.txt; printf dependency-after > node_modules/dependency.js",
    } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ], [], async (directory) => {
    await writeFile(join(directory, ".gitignore"), "ignored.txt\n");
    await writeFile(join(directory, "deleted.txt"), "bring me back\n");
    await writeFile(join(directory, "changed.txt"), "before\n");
    await writeFile(join(directory, "ignored.txt"), "ignored before\n");
    await mkdir(join(directory, "node_modules"));
    await writeFile(join(directory, "node_modules", "dependency.js"), "dependency before\n");
  });

  await client.command("prompt", { message: "Change these files." });
  await client.settledAfter(-1);
  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "after");

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 1);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  assert.match(confirmation.message!, /deleted\.txt/);
  assert.match(confirmation.message!, /changed\.txt/);
  assert.match(confirmation.message!, /created\.txt/);
  assert.match(confirmation.message!, /ignored\.txt/);
  assert.match(confirmation.message!, /Dependency folder: node_modules/);
  assert.match(confirmation.message!, /outside the project/i);
  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "after");

  client.respondUi(confirmation, { confirmed: true });
  await client.settledAfter(client.frames.indexOf(confirmation));

  assert.equal(await readFile(join(project, "deleted.txt"), "utf8"), "bring me back\n");
  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "before\n");
  assert.equal(await readFile(join(project, "ignored.txt"), "utf8"), "ignored before\n");
  assert.equal(await readFile(join(project, "node_modules", "dependency.js"), "utf8"), "dependency-after");
  await assert.rejects(readFile(join(project, "created.txt")), { code: "ENOENT" });
});

test("the confirmation caps file changes and groups skipped paths", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "run_command", arguments: {
      command: "for i in $(seq 0 24); do printf after > file-$i.txt; done; printf dependency-after > node_modules/dependency.js",
    } },
    { type: "text", text: "Original branch finished" },
  ], [], async (project) => {
    for (let index = 0; index < 25; index++) {
      await writeFile(join(project, `file-${index}.txt`), "before\n");
    }
    await mkdir(join(project, "node_modules"));
    await writeFile(join(project, "node_modules", "dependency.js"), "before\n");
    await mkdir(join(project, ".git"));
    await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  });
  await client.command("prompt", { message: "Change these files." });
  await client.settledAfter(-1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  const lines = confirmation.message!.split("\n");
  const fileLines = lines.filter((line) => /^(Rewind|Delete):/.test(line));

  assert.equal(fileLines.length, 20);
  assert.match(confirmation.message!, /5 more/);
  assert.match(confirmation.message!, /Dependency folder: node_modules/);
  assert.doesNotMatch(confirmation.message!, /\.git\/HEAD/);
  assert.ok(lines.indexOf(fileLines.at(-1)!) < lines.findIndex((line) => line.includes("Dependency folder:")));
  client.respondUi(confirmation, { confirmed: false });
});

test("a skipped-path conflict stops before confirmation and explains why", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "run_command", arguments: {
      command: "rm file.txt; mkdir -p file.txt/.git; printf 'ref: refs/heads/keep\\n' > file.txt/.git/HEAD",
    } },
    { type: "text", text: "Original branch finished" },
  ], [], async (directory) => {
    await writeFile(join(directory, "file.txt"), "before\n");
  });
  await client.command("prompt", { message: "Replace the file." });
  await client.settledAfter(-1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const notice = await client.nextUi("notify", client.frames.indexOf(selection));

  assert.match(notice.message!, /skipped data.*Nothing changed/i);
  assert.equal(notice.notifyType, "warning");
  assert.equal(await readFile(join(project, "file.txt", ".git", "HEAD"), "utf8"), "ref: refs/heads/keep\n");
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(notice),
    "skipped-path conflict command response",
  );
});

test("a snapshot limit is reported once per session and creates no Step snapshot", async (t) => {
  const { client, home } = await startBackstep(t, [
    { type: "tools", calls: [
      { name: "read", arguments: { path: "file-0.txt" } },
      { name: "read", arguments: { path: "file-1.txt" } },
    ] },
    { type: "text", text: "Original branch finished" },
  ], [], async (project) => {
    for (let index = 0; index < 20_001; index++) {
      await writeFile(join(project, `file-${index}.txt`), "");
    }
  });
  await client.command("prompt", { message: "Inspect the project." });
  await client.settledAfter(-1);

  const notices = client.frames.filter((frame) =>
    frame.type === "extension_ui_request"
    && frame.method === "notify"
    && /snapshot limit/i.test(frame.message ?? ""));
  assert.equal(notices.length, 1);

  const projects = join(home, ".local", "share", "backstep", "snapshots");
  const projectSnapshots = join(projects, (await readdir(projects))[0]);
  const sessionSnapshots = join(projectSnapshots, (await readdir(projectSnapshots))[0]);
  assert.deepEqual(await readdir(sessionSnapshots), []);
});

test("a project that grows past the scan limit gets a notice instead of an extension error", async (t) => {
  const { client, project } = await startBackstep(t, [
    { type: "tool", name: "run_command", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ]);
  await client.command("prompt", { message: "Inspect the project." });
  await client.settledAfter(-1);
  for (let index = 0; index < 52; index++) {
    const path = join(project, `large-${index}.bin`);
    await writeFile(path, "");
    await truncate(path, 20 * 1024 * 1024);
  }

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const notice = await client.nextUi("notify", client.frames.indexOf(selection));

  assert.match(notice.message!, /snapshot limit/i);
  assert.equal(notice.notifyType, "warning");
  assert.equal(client.frames.some((frame) => frame.type === "extension_error"), false);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "confirm"), false);
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(notice),
    "snapshot limit command response",
  );
});

test("a Step without a snapshot cannot be chosen", async (t) => {
  const { client, home } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: "Rewound branch continued" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const projects = join(home, ".local", "share", "backstep", "snapshots");
  const projectSnapshots = join(projects, (await readdir(projects))[0]);
  const sessionSnapshots = join(projectSnapshots, (await readdir(projectSnapshots))[0]);
  const snapshots = await readdir(sessionSnapshots);
  assert.equal(snapshots.length, 2);
  const oldest = (await Promise.all(snapshots.map(async (name) => ({
    name,
    mtimeMs: (await stat(join(sessionSnapshots, name))).mtimeMs,
  })))).sort((a, b) => a.mtimeMs - b.mtimeMs)[0];
  await rm(join(sessionSnapshots, oldest.name), { recursive: true });

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 1);
  assert.match(selection.options![0], /Step 2/);
  client.respondUi(selection, { cancelled: true });
});

test("a damaged snapshot record does not hide the other Steps", async (t) => {
  const { client, home } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const projects = join(home, ".local", "share", "backstep", "snapshots");
  const projectSnapshots = join(projects, (await readdir(projects))[0]);
  const sessionSnapshots = join(projectSnapshots, (await readdir(projectSnapshots))[0]);
  const snapshots = await readdir(sessionSnapshots);
  const oldest = (await Promise.all(snapshots.map(async (name) => ({
    name,
    mtimeMs: (await stat(join(sessionSnapshots, name))).mtimeMs,
  })))).sort((a, b) => a.mtimeMs - b.mtimeMs)[0];
  await writeFile(join(sessionSnapshots, oldest.name, "manifest.json"), "{damaged");

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 1);
  assert.match(selection.options![0], /Step 2/);
  assert.equal(client.frames.some((frame) => frame.type === "extension_error"), false);
  client.respondUi(selection, { cancelled: true });
});

for (const toolName of ["bash", "run_command"]) {
  test(`the confirmation warns about outside effects from ${toolName}`, async (t) => {
    const { client } = await startBackstep(t, [
      { type: "tool", name: "read", arguments: { path: "file.txt" } },
      { type: "tool", name: toolName, arguments: { command: "printf outside" } },
      { type: "text", text: "Original branch finished" },
    ], [], async (project) => {
      await writeFile(join(project, "file.txt"), "contents\n");
    });
    await client.command("prompt", { message: "Inspect the project." });
    await client.settledAfter(-1);

    const beforeCommand = client.frames.length - 1;
    client.send("prompt", { message: "/backstep" });
    const selection = await client.nextUi("select", beforeCommand);
    assert.match(selection.options![0], /Step 1.*read/);
    client.respondUi(selection, { value: selection.options![0] });
    const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
    assert.match(confirmation.message!, /effects outside the project stay/i);
    client.respondUi(confirmation, { confirmed: false });
  });
}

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
  await confirmSelection(client, selection);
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
