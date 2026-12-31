import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { confirmSelection, startBackstep } from "./backstep-harness.js";
import type { ScriptedReply } from "./model-server.js";

const root = resolve(import.meta.dirname, "..");
const HINT = "Backstep rewound the conversation and project files. Continue without repeating the dropped work.";

function diagnosis(candidates: Array<{ step: number; quote: string }>): ScriptedReply {
  return {
    type: "text",
    text: JSON.stringify({
      verdict: "rewind",
      candidates: candidates.map((candidate) => ({
        ...candidate,
        reason: `Step ${candidate.step} caused the problem.`,
        hint: HINT,
      })),
    }),
  };
}

async function readOptionalFile(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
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
    diagnosis([{ step: 1, quote: "printf first" }]),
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

  assert.equal(model.requests.length, 4);
  const rewoundRequest = JSON.stringify(model.requests[3].messages);
  assert.match(rewoundRequest, /Please inspect the project\./);
  assert.match(rewoundRequest, /already been put back to this point/i);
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
    diagnosis([
      { step: 1, quote: "printf first" },
      { step: 2, quote: "printf second" },
    ]),
    { type: "text", text: "Rewound branch continued" },
  ]);

  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 3);
  client.respondUi(selection, { value: selection.options![1] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 4);
  const rewoundRequest = JSON.stringify(model.requests[3].messages);
  assert.match(rewoundRequest, /Please inspect the project\./);
  assert.match(rewoundRequest, /already been put back to this point/i);
  assert.doesNotMatch(rewoundRequest, /printf first/);
  assert.doesNotMatch(rewoundRequest, /printf second/);
  assert.doesNotMatch(rewoundRequest, /Original branch finished/);
});

test("Backstep recovers a Stuck Conversation", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf image" } },
    { type: "text", text: "I read the image" },
    { type: "invalid" },
    diagnosis([{ step: 1, quote: "printf image" }]),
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

  assert.equal(model.requests.length, 5);
  const recoveredRequest = JSON.stringify(model.requests[4].messages);
  assert.match(recoveredRequest, /Read the image\./);
  assert.match(recoveredRequest, /already been put back to this point/i);
  assert.doesNotMatch(recoveredRequest, /I read the image/);
  assert.doesNotMatch(recoveredRequest, /Continue\./);
});

test("cancelled tree navigation does not send the Hint or continue", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf first" }]),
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
  const notice = await client.noticeMatching(/could not change branches/i, client.frames.indexOf(selection));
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
  assert.equal(model.requests.length, 3);
});

test("a cancelled conversation restoration is reported after a file failure", async (t) => {
  const { client, home, project } = await startBackstep(t, [
    { type: "tool", name: "run_command", arguments: { command: "printf after > file.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf after > file.txt" }]),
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
  const notice = await client.noticeMatching(/conversation could not be restored/i, client.frames.indexOf(selection));

  assert.match(notice.message!, /conversation could not be restored/i);
  assert.equal(notice.notifyType, "error");
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "after");
  const treeAfter = await client.command("get_tree");
  assert.notEqual(treeAfter.data!.leafId, treeBefore.data!.leafId);
});

test("cancelling the selection keeps edits and new files without touching other files", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf first" }]),
  ], [], async (directory) => {
    await writeFile(join(directory, "changed.txt"), "before\n");
    await writeFile(join(directory, "untouched.txt"), "untouched\n");
    const old = new Date("2020-01-01T00:00:00Z");
    await utimes(join(directory, "untouched.txt"), old, old);
  });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");
  const untouchedBefore = await stat(join(project, "untouched.txt"));

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  await writeFile(join(project, "changed.txt"), "user edit\n");
  await writeFile(join(project, "new.txt"), "new file\n");
  client.respondUi(selection, { cancelled: true });
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(selection),
    "cancelled command response",
  );

  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "user edit\n");
  assert.equal(await readFile(join(project, "new.txt"), "utf8"), "new file\n");
  assert.equal((await stat(join(project, "untouched.txt"))).mtimeMs, untouchedBefore.mtimeMs);
  const messagesAfter = await client.command("get_messages");
  const treeAfter = await client.command("get_tree");
  assert.deepEqual(messagesAfter.data, messagesBefore.data);
  assert.equal(treeAfter.data!.leafId, treeBefore.data!.leafId);
  assert.equal(model.requests.length, 3);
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
  const notice = await client.noticeMatching(/agent is working/i, beforeCommand);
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
  const notice = await client.noticeMatching(/no Step/i, beforeCommand);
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
    diagnosis([{ step: 1, quote: "rm deleted.txt" }]),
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
  assert.equal(selection.options!.length, 2);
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
    diagnosis([{ step: 1, quote: "for i in $(seq 0 24)" }]),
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
    diagnosis([{ step: 1, quote: "rm file.txt" }]),
  ], [], async (directory) => {
    await writeFile(join(directory, "file.txt"), "before\n");
  });
  await client.command("prompt", { message: "Replace the file." });
  await client.settledAfter(-1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![0] });
  const notice = await client.noticeMatching(/skipped data.*Nothing changed/i, client.frames.indexOf(selection));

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

test("a project that grows past the scan limit stops after selection instead of an extension error", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "run_command", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 1, quote: "printf first" }]),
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
  const diagnosisNotice = await client.noticeMatching(/asking Step 5/i, beforeCommand);
  assert.match(diagnosisNotice.message!, /asking Step 5/i);
  const selection = await client.nextUi("select", client.frames.indexOf(diagnosisNotice));
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  assert.doesNotMatch(messages.find((message) => message.role === "user")!.content, /Project files after this Step:/);
  client.respondUi(selection, { value: selection.options![0] });
  const notice = await client.noticeMatching(/snapshot limit/i, client.frames.indexOf(selection));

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

test("a Step without a snapshot is described and its Candidate is dropped", async (t) => {
  const { client, home, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      { step: 1, quote: "printf first" },
      { step: 2, quote: "printf second" },
    ]),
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
  const request = JSON.stringify(model.requests.at(-1)!.messages);
  assert.match(request, /Step 1/);
  assert.match(request, /cannot be selected|unavailable/i);
  assert.equal(selection.options!.length, 2);
  assert.match(selection.options![0], /Step 2/);
  assert.equal(model.requests.length, 4);
  client.respondUi(selection, { cancelled: true });
});

test("no selectable snapshot stops before requesting Step 5", async (t) => {
  const { client, home, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const projects = join(home, ".local", "share", "backstep", "snapshots");
  const projectSnapshots = join(projects, (await readdir(projects))[0]);
  const sessionSnapshots = join(projectSnapshots, (await readdir(projectSnapshots))[0]);
  const [snapshot] = await readdir(sessionSnapshots);
  await rename(join(sessionSnapshots, snapshot), join(sessionSnapshots, `${snapshot}-missing`));

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  const notice = await client.noticeMatching(/no Step with a file snapshot/i, beforeCommand);
  assert.match(notice.message!, /no Step with a file snapshot/i);
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > client.frames.indexOf(notice),
    "no-snapshot command response",
  );

  assert.equal(model.requests.length, 2);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "select"), false);
});

test("a damaged snapshot record does not hide the other Steps", async (t) => {
  const { client, home } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([{ step: 2, quote: "printf second" }]),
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
  assert.equal(selection.options!.length, 2);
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
      diagnosis([{ step: 1, quote: "file.txt" }]),
    ], [], async (project) => {
      await writeFile(join(project, "file.txt"), "contents\n");
    });
    await client.command("prompt", { message: "Inspect the project." });
    await client.settledAfter(-1);

    const beforeCommand = client.frames.length - 1;
    client.send("prompt", { message: "/backstep" });
    const selection = await client.nextUi("select", beforeCommand);
    assert.equal(selection.options![0], "Step 1");
    assert.match(selection.title!, /Step 1: read — file\.txt/);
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
    diagnosis([
      { step: 1, quote: "printf first" },
      { step: 2, quote: "printf second" },
    ]),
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
  assert.equal(options.length, 3);
  assert.deepEqual(options, ["Step 1", "Step 2", "Cancel"]);
  assert.match(selection.title!, /Step 1: bash — printf first/);
  assert.match(selection.title!, /Step 2: bash — printf second/);
  client.respondUi(selection, { value: options[1] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 5);
  const rewoundRequest = JSON.stringify(model.requests[4].messages);
  assert.match(rewoundRequest, /Please inspect the project\./);
  assert.match(rewoundRequest, /printf first/);
  assert.match(rewoundRequest, /already been put back to this point/i);
  assert.doesNotMatch(rewoundRequest, /printf second/);
  assert.doesNotMatch(rewoundRequest, /Original branch finished/);

  const tree = await client.command("get_tree");
  const serializedTree = JSON.stringify(tree.data);
  assert.match(serializedTree, /printf second/);
  assert.match(serializedTree, /Original branch finished/);
});
