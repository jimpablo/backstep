import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { confirmSelection, startBackstep } from "./backstep-harness.js";
import type { ScriptedReply } from "./model-server.js";
import type { RpcClient } from "./rpc-client.js";

interface Candidate {
  step: number;
  quote: string;
  reason: string;
  hint: string;
}

function diagnosis(candidates: Candidate[], verdict: "rewind" | "continue" = "rewind"): ScriptedReply {
  return { type: "text", text: JSON.stringify({ verdict, candidates }) };
}

async function command(client: RpcClient): Promise<number> {
  const index = client.frames.length - 1;
  client.send("prompt", { message: "/backstep" });
  return index;
}

async function commandDone(client: RpcClient, after: number): Promise<void> {
  await client.waitFor(
    (frame) => frame.type === "response" && frame.command === "prompt"
      && client.frames.indexOf(frame) > after,
    "backstep command response",
  );
}

const candidate = (step: number, quote: string, hint = `Hint for Step ${step}`): Candidate => ({
  step,
  quote,
  reason: `Step ${step} caused the problem.`,
  hint,
});

test("the current Check has a distinct prompt heading", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = client.frames.length - 1;
  client.send("prompt", { message: "/backstep false" });
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  assert.match(request, /The Check that must pass, and its output now:\nfalse/);
  assert.doesNotMatch(request, /(?:^|\n)Check output:\nfalse/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("the Diagnosis prompt explains earlier file changes and Stuck Conversations", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const systemPrompt = messages.find((message) => message.role === "system")!.content;
  for (const line of [
    "The mistake is often earlier than the Step that shows the error. Look at which Steps deleted or changed project files.",
    "If a Step deleted or overwrote files that are needed and cannot be made again, the Faulty Step is that Step, even if it seemed to work. Its Hint must say which files to leave alone.",
    "When there is a Check, the user wants that Check to pass. Stopping, waiting or asking the user does not make it pass.",
    'Use "continue" only for a small mistake that can be fixed by more chatting, and never when needed files were lost.',
    "Stuck means that the model API rejects every new request because of something already in the Conversation, such as an image it cannot decode. The bug in the user's task is not the cause.",
    "In a stuck Conversation, the Faulty Step is the one that brought that content in. The Hint must first tell the agent not to bring it in again, naming the file or command, and to get what it needs in another way. Only then may it mention the task.",
  ]) {
    assert.ok(systemPrompt.includes(line), line);
  }
  assert.equal(systemPrompt.includes('Use "continue" only for a small mistake that can be fixed by more chatting.'), false);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Diagnosis notifies the user before asking Step 5", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const notice = await client.nextUi("notify", beforeCommand);
  assert.match(notice.message!, /asking Step 5|Step 5.*Diagnosis/i);
  assert.equal(notice.notifyType, "info");
  const selection = await client.nextUi("select", client.frames.indexOf(notice));
  assert.equal(model.requests.length, 3);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Diagnosis preselects the first Candidate and offers two alternatives and cancel", async (t) => {
  const hint = "Backstep rewound the conversation and files. Do not repeat the first command.";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "tool", name: "bash", arguments: { command: "printf third" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      candidate(1, "printf first", hint),
      candidate(2, "printf second"),
      candidate(3, "printf third"),
    ]),
    { type: "text", text: "Rewound branch continued" },
  ]);

  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);

  assert.deepEqual(selection.options, ["Step 1", "Step 2", "Step 3", "Cancel"]);
  assert.match(selection.title!, /Step 1: bash — printf first/);
  assert.match(selection.title!, /Quote: printf first/);
  assert.match(selection.title!, /Reason: Step 1 caused the problem/);
  assert.match(selection.title!, /Step 2: bash — printf second/);
  assert.match(selection.title!, /Quote: printf second/);
  assert.match(selection.title!, /Reason: Step 2 caused the problem/);
  assert.match(selection.title!, /Step 3: bash — printf third/);
  assert.match(selection.title!, /Quote: printf third/);
  assert.match(selection.title!, /Reason: Step 3 caused the problem/);
  assert.equal(model.requests.length, 5);
  assert.match(String(model.requests[4].model), /step-5$/);

  client.respondUi(selection, { value: selection.options![0] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));

  assert.equal(model.requests.length, 6);
  assert.equal(model.requests[5].model, "scripted");
  assert.match(JSON.stringify(model.requests[5].messages), /Do not repeat the first command/);
  assert.doesNotMatch(JSON.stringify(model.requests[5].messages), /Backstep put the conversation and project files back\./);
});

test("the selection title shortens long Quotes and keeps options on one line", async (t) => {
  const quote = `printf '${"x".repeat(300)}'`;
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: quote } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, quote)]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.deepEqual(selection.options, ["Step 1", "Cancel"]);
  assert.match(selection.title!, /Quote: printf 'x{100}/);
  assert.match(selection.title!, /\.\.\./);
  assert.equal(selection.title!.includes(quote), false);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("the chosen Candidate's Hint is sent after the Rewind", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      candidate(1, "printf first", "Do not repeat the first command."),
      candidate(2, "printf second", "Do not repeat the second command."),
    ]),
    { type: "text", text: "Rewound branch continued" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  client.respondUi(selection, { value: selection.options![1] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));

  const rewoundRequest = JSON.stringify(model.requests.at(-1)!.messages);
  assert.match(rewoundRequest, /Do not repeat the second command/);
  assert.doesNotMatch(rewoundRequest, /Do not repeat the first command/);
  assert.match(rewoundRequest, /conversation and the project files have already been put back to this point/i);
  assert.match(rewoundRequest, /nothing to restore/i);
});

test("continue advice sends the Hint and leaves the current work in place", async (t) => {
  const hint = "Carry on with the current work; avoid changing the config.";
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf first", hint)], "continue"),
    { type: "text", text: "Carried on with the Hint" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options![0], "Carry on with this Hint");
  assert.match(selection.title!, /avoid changing the config/);
  assert.equal(selection.options!.length, 3);
  client.respondUi(selection, { value: selection.options![0] });
  await client.settledAfter(client.frames.indexOf(selection));
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 4);
  const continuedRequest = JSON.stringify(model.requests.at(-1)!.messages);
  assert.match(continuedRequest, /Carry on with the current work; avoid changing the config/);
  assert.doesNotMatch(continuedRequest, /Backstep rewound/);
  const messagesAfter = (await client.command("get_messages")).data!.messages as Array<{ role: string; content: unknown }>;
  const originalMessages = messagesBefore.data!.messages as Array<{ role: string; content: unknown }>;
  assert.equal(messagesAfter.length, originalMessages.length + 2);
  assert.deepEqual(messagesAfter.slice(0, originalMessages.length), originalMessages);
  assert.notEqual((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  await assert.rejects(readFile(join(project, "unexpected.txt")), { code: "ENOENT" });
});

test("the user can rewind even when Step 5 advises carrying on", async (t) => {
  const hint = "Backstep rewound the conversation and files. Keep the good edit.";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf first", hint)], "continue"),
    { type: "text", text: "Rewound branch continued" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.match(selection.options![0], /Carry on/i);
  assert.match(selection.options![1], /Step 1/);
  client.respondUi(selection, { value: selection.options![1] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));

  assert.match(JSON.stringify(model.requests.at(-1)!.messages), /Keep the good edit/);
});

test("a Stuck Conversation is marked and never offers carry-on advice", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf image" } },
    { type: "text", text: "I read the image" },
    { type: "invalid" },
    diagnosis([candidate(1, "printf image")], "continue"),
    { type: "text", text: "Recovered branch continued" },
  ]);
  await client.command("prompt", { message: "Read the image." });
  await client.settledAfter(-1);
  const beforeFailure = client.frames.length - 1;
  await client.command("prompt", { message: "Continue." });
  await client.settledAfter(beforeFailure);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.match(JSON.stringify(model.requests[3].messages), /Stuck Conversation: yes/);
  assert.equal(selection.options!.some((option) => /Carry on/i.test(option)), false);
  client.respondUi(selection, { value: selection.options![0] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));
});

test("an invalid request error marks the Conversation as Stuck", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    {
      type: "error",
      status: 400,
      message: "Bad request: messages[2].content[0].type: Field required",
      errorType: "server_error",
    },
    diagnosis([candidate(1, "printf first")], "continue"),
    { type: "text", text: "Recovered branch continued" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeFailure = client.frames.length - 1;
  await client.command("prompt", { message: "Continue." });
  await client.settledAfter(beforeFailure);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.match(JSON.stringify(model.requests[3].messages), /Stuck Conversation: yes/);
  assert.equal(selection.options!.some((option) => /Carry on/i.test(option)), false);
  client.respondUi(selection, { value: selection.options![0] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));
});

test("Diagnosis keeps messages and Steps in chronological order", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "After first" },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "After second" },
    diagnosis([candidate(2, "printf second")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeSecond = client.frames.length - 1;
  await client.command("prompt", { message: "Continue." });
  await client.settledAfter(beforeSecond);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  const firstStep = request.indexOf("Step 1:");
  const afterFirst = request.indexOf("Assistant: After first");
  const secondUser = request.indexOf("User: Continue.");
  const secondStep = request.indexOf("Step 2:");
  const afterSecond = request.indexOf("Assistant: After second");
  assert.ok(firstStep > 0 && firstStep < afterFirst);
  assert.ok(afterFirst < secondUser && secondUser < secondStep);
  assert.ok(secondStep < afterSecond);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("parallel Steps are introduced as one group before they are listed", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tools", calls: [
      { name: "bash", arguments: { command: "printf first" } },
      { name: "bash", arguments: { command: "printf second" } },
    ] },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  const groupNotice = "Steps 1-2 ran together. Going back to any of them undoes all of them.";
  assert.ok(request.includes(`${groupNotice}\n\nStep 1:`));
  assert.ok(request.indexOf(groupNotice) < request.indexOf("Step 1:"));
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Diagnosis reports file changes from adjacent snapshots and one current scan", async (t) => {
  const { client, model, home } = await startBackstep(t, [
    { type: "tools", calls: [
      { name: "bash", arguments: { command: "rm deleted.txt; printf after > changed.txt; printf new > added.txt" } },
      { name: "bash", arguments: { command: "printf parallel > parallel.txt" } },
    ] },
    { type: "tool", name: "bash", arguments: { command: "printf final > later.txt" } },
    { type: "tool", name: "bash", arguments: { command: "printf nothing" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(3, "printf final > later.txt")]),
  ], [], async (project) => {
    await writeFile(join(project, "deleted.txt"), "delete me\n");
    await writeFile(join(project, "changed.txt"), "before\n");
    await writeFile(join(project, "later.txt"), "before\n");
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  const snapshotCount = async (): Promise<number> => {
    const projects = join(home, ".local", "share", "backstep", "snapshots");
    const [project] = await readdir(projects);
    const [session] = await readdir(join(projects, project));
    return (await readdir(join(projects, project, session))).filter((name) => name.startsWith("step-")).length;
  };
  const snapshotsBefore = await snapshotCount();

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  const first = request.indexOf("Step 1:");
  const second = request.indexOf("Step 2:");
  const third = request.indexOf("Step 3:");
  const fourth = request.indexOf("Step 4:");
  const finished = request.indexOf("Assistant: Original branch finished");
  assert.doesNotMatch(request.slice(first, second), /Project files after this Step:/);
  assert.match(request.slice(second, third), /Project files after this Step: deleted deleted\.txt; changed changed\.txt; added added\.txt, parallel\.txt/);
  assert.match(request.slice(third, fourth), /Project files after this Step: changed later\.txt/);
  assert.doesNotMatch(request.slice(fourth, finished), /Project files after this Step:/);
  assert.equal(await snapshotCount(), snapshotsBefore);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Diagnosis caps each project-file change list at ten paths", async (t) => {
  const shellCommand = Array.from({ length: 12 }, (_, index) => {
    const suffix = String(index).padStart(2, "0");
    return `rm deleted-${suffix}.txt; printf after > changed-${suffix}.txt; printf new > added-${suffix}.txt`;
  }).join("; ");
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: shellCommand } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "rm deleted-00.txt")]),
  ], [], async (project) => {
    for (let index = 0; index < 12; index++) {
      const suffix = String(index).padStart(2, "0");
      await writeFile(join(project, `deleted-${suffix}.txt`), "delete me\n");
      await writeFile(join(project, `changed-${suffix}.txt`), "before\n");
    }
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  assert.match(request, /Project files after this Step: deleted deleted-00\.txt, deleted-01\.txt, deleted-02\.txt, deleted-03\.txt, deleted-04\.txt, deleted-05\.txt, deleted-06\.txt, deleted-07\.txt, deleted-08\.txt, deleted-09\.txt, and 2 more; changed changed-00\.txt, changed-01\.txt, changed-02\.txt, changed-03\.txt, changed-04\.txt, changed-05\.txt, changed-06\.txt, changed-07\.txt, changed-08\.txt, changed-09\.txt, and 2 more; added added-00\.txt, added-01\.txt, added-02\.txt, added-03\.txt, added-04\.txt, added-05\.txt, added-06\.txt, added-07\.txt, added-08\.txt, added-09\.txt, and 2 more/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Diagnosis omits file changes when a scan cannot read a changed file", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "chmod 000 secret.txt" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "chmod 000 secret.txt")]),
  ], [], async (project) => {
    await writeFile(join(project, "secret.txt"), "secret\n");
  });
  await client.command("prompt", { message: "Change the file permissions." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  assert.doesNotMatch(messages.find((message) => message.role === "user")!.content, /Project files after this Step:/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Diagnosis keeps comparable file changes when other paths cannot be compared", async (t) => {
  const shellCommand = "chmod 000 secret.txt; chmod 000 locked; truncate -s 20971521 large.bin; rm deleted.txt; printf after > changed.txt; printf new > added.txt";
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: shellCommand } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "rm deleted.txt")]),
  ], [], async (project) => {
    await writeFile(join(project, "secret.txt"), "secret\n");
    await writeFile(join(project, "large.bin"), "before\n");
    await writeFile(join(project, "deleted.txt"), "delete me\n");
    await writeFile(join(project, "changed.txt"), "before\n");
    await mkdir(join(project, "locked"));
    await writeFile(join(project, "locked", "inside.txt"), "inside\n");
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  try {
    const beforeCommand = await command(client);
    const selection = await client.nextUi("select", beforeCommand);
    const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
    const request = messages.find((message) => message.role === "user")!.content;
    const step = request.slice(request.indexOf("Step 1:"), request.indexOf("Assistant: Original branch finished"));
    const fileChanges = step.match(/Project files after this Step:.*/)?.[0] ?? "";
    assert.match(fileChanges, /deleted deleted\.txt; changed changed\.txt; added added\.txt/);
    assert.doesNotMatch(fileChanges, /secret\.txt|locked|large\.bin/);
    client.respondUi(selection, { cancelled: true });
    await commandDone(client, beforeCommand);
  } finally {
    await chmod(join(project, "locked"), 0o700);
    await chmod(join(project, "secret.txt"), 0o600);
  }
});

test("Diagnosis does not report newly comparable paths as added", async (t) => {
  const shellCommand = "rm important.txt; truncate -s 0 large.bin";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: shellCommand } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "rm important.txt")]),
  ], [], async (project) => {
    await writeFile(join(project, "important.txt"), "important\n");
    await writeFile(join(project, "large.bin"), "");
    await truncate(join(project, "large.bin"), 20 * 1024 * 1024 + 1);
  });
  await client.command("prompt", { message: "Change the files." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  const step = request.slice(request.indexOf("Step 1:"), request.indexOf("Assistant: Original branch finished"));
  const fileChanges = step.match(/Project files after this Step:.*/)?.[0] ?? "";
  assert.match(fileChanges, /deleted important\.txt/);
  assert.doesNotMatch(fileChanges, /large\.bin/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("a Stuck Conversation includes the API error text in the Diagnosis request", async (t) => {
  const errorText = "Bad request: messages[2].content[0].type: Field required\nprovider detail: malformed image";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    { type: "error", status: 400, message: errorText, errorType: "invalid_request_error" },
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const beforeFailure = client.frames.length - 1;
  await client.command("prompt", { message: "Continue." });
  await client.settledAfter(beforeFailure);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  assert.match(request, /Stuck Conversation: yes/);
  assert.match(request, /Bad request: messages\[2\]\.content\[0\]\.type: Field required/);
  assert.match(request, /provider detail: malformed image/);
  assert.match(request, /invalid_request_error/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

for (const failure of [
  { name: "rate limit", status: 429, message: "Rate limit exceeded", errorType: "rate_limit_error" },
  { name: "network fault", status: 502, message: "Network unavailable", errorType: "network_error" },
  { name: "sign-in error", status: 401, message: "Sign in required", errorType: "authentication_error" },
]) {
  test(`${failure.name} does not mark the Conversation as Stuck`, async (t) => {
    const { client, model } = await startBackstep(t, [
      { type: "tool", name: "bash", arguments: { command: "printf first" } },
      { type: "text", text: "Original branch finished" },
      { type: "error", status: failure.status, message: failure.message, errorType: failure.errorType },
      diagnosis([candidate(1, "printf first")]),
    ]);
    await client.command("prompt", { message: "Please inspect the project." });
    await client.settledAfter(-1);
    const beforeFailure = client.frames.length - 1;
    await client.command("prompt", { message: "Continue." });
    await client.settledAfter(beforeFailure);

    const beforeCommand = await command(client);
    const selection = await client.nextUi("select", beforeCommand);
    assert.match(JSON.stringify(model.requests[3].messages), /Stuck Conversation: no/);
    client.respondUi(selection, { cancelled: true });
    await commandDone(client, beforeCommand);
  });
}

test("Diagnosis omits images and shortens long outputs without dropping Steps", async (t) => {
  const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "head -c 5000 /dev/zero | tr '\\0' x" } },
    { type: "tool", name: "bash", arguments: { command: "printf second" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(2, "printf second")]),
  ]);
  await client.command("prompt", {
    message: "Inspect this image and the project.",
    images: [{ type: "image", data: image, mimeType: "image/png" }],
  });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const request = JSON.stringify(model.requests[3].messages);
  assert.doesNotMatch(request, /"type":"image"/);
  assert.doesNotMatch(request, /iVBOR/);
  assert.match(request, /\[image omitted\]/);
  assert.match(request, /Step 1/);
  assert.match(request, /Step 2/);
  assert.match(request, /shortened/i);
  assert.doesNotMatch(request, /x{5000}/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Step 5 receives multiline arguments with indentation intact", async (t) => {
  const shellCommand = "printf 'def solve():\n    return 42\n' > solver.py";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: shellCommand } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "def solve():")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  assert.ok(request.includes(`Arguments: ${shellCommand}`));
  assert.match(request, /def solve\(\):\n    return 42/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("long outputs keep their beginning and end", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: {
      command: "printf 'BEGIN-'; printf 'MARKER'; head -c 5000 /dev/zero | tr '\\0' x; printf 'END-'; printf 'MARKER'",
    } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "BEGIN-MARKER")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const request = JSON.stringify(model.requests.at(-1)!.messages);
  assert.match(request, /BEGIN-MARKER/);
  assert.match(request, /END-MARKER/);
  assert.match(request, /shortened/i);
  assert.doesNotMatch(request, /x{5000}/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Step 5 sees a command exit code even when isError is false", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "exit 3" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "exit 3")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  const request = messages.find((message) => message.role === "user")!.content;
  assert.match(request, /Result \(exit 3\):/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Candidate quotes are checked against parsed content rather than escaped JSON", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf 'quoted \"value\"'" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([
      candidate(1, 'quoted \\"value\\"'),
      candidate(1, 'quoted "value"'),
    ]),
    { type: "text", text: "Rewound branch continued" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 2);
  assert.equal(selection.options![0], "Step 1");
  assert.match(selection.title!, /quoted "value"/);
  assert.doesNotMatch(selection.title!, /\\"value\\"/);
  assert.equal(selection.options![1], "Cancel");
  assert.equal(model.requests.length, 3);
  client.respondUi(selection, { value: selection.options![0] });
  await confirmSelection(client, selection);
  await client.settledAfter(client.frames.indexOf(selection));
});

test("Candidate quotes ignore whitespace and newline differences", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "printf   \n  first")]),
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 2);
  assert.equal(selection.options![0], "Step 1");
  assert.match(selection.title!, /Quote: printf first/);
  assert.equal(model.requests.length, 3);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Candidate quotes can include rendered Step labels and omitted images", async (t) => {
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=", "base64");
  const renderedQuote = "Arguments: image.png\nResult: Read image file [image/png]\n[Current model does not support images. The image will be omitted from this request.]\n[image omitted]";
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "read", arguments: { path: "image.png" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, renderedQuote)]),
    diagnosis([candidate(1, "image.png")]),
    { type: "text", text: "Rewound branch continued" },
  ], [], async (project) => {
    await writeFile(join(project, "image.png"), image);
  });
  await client.command("prompt", { message: "Please inspect the image." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  const messages = model.requests.at(-1)!.messages as Array<{ role: string; content: string }>;
  assert.ok(messages.find((message) => message.role === "user")!.content.includes(renderedQuote));
  assert.deepEqual(selection.options, ["Step 1", "Cancel"]);
  assert.match(selection.title!, /Quote: Arguments: image\.png Result: Read image file \[image\/png\]/);
  assert.equal(model.requests.length, 3);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Candidate quotes cannot span separately parsed fields", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "bash\nprintf first")]),
    diagnosis([candidate(1, "printf first")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.length, 2);
  assert.equal(selection.options![0], "Step 1");
  assert.match(selection.title!, /Quote: printf first/);
  assert.doesNotMatch(selection.title!, /bash\nprintf first/);
  assert.equal(model.requests.length, 4);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("Step 5 is asked once more when every Candidate quote is invalid", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "not in the conversation")]),
    diagnosis([candidate(1, "still not in the conversation")]),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await command(client);
  const started = await client.noticeMatching(/asking Step 5/i, beforeCommand);
  assert.match(started.message!, /asking Step 5/i);
  const notice = await client.noticeMatching(/no valid Candidate/i, client.frames.indexOf(started));
  assert.match(notice.message!, /no valid Candidate/i);
  assert.equal(notice.notifyType, "warning");
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 4);
  assert.match(JSON.stringify(model.requests[3].messages), /No Candidate|quote/i);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "select"), false);
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
});

test("the retry supplies both the Candidates and the verdict", async (t) => {
  const { client } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    diagnosis([candidate(1, "not in the conversation")], "continue"),
    diagnosis([candidate(1, "printf first")], "rewind"),
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const selection = await client.nextUi("select", beforeCommand);
  assert.equal(selection.options!.some((option) => /Carry on/i.test(option)), false);
  assert.match(selection.options![0], /Step 1/);
  client.respondUi(selection, { cancelled: true });
  await commandDone(client, beforeCommand);
});

test("an unreachable Step 5 reports the failure and changes nothing", async (t) => {
  const { client, model, project } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    { type: "error", status: 500, message: "Step 5 unavailable" },
  ]);
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");
  const treeBefore = await client.command("get_tree");

  const beforeCommand = await command(client);
  const started = await client.noticeMatching(/asking Step 5/i, beforeCommand);
  assert.match(started.message!, /asking Step 5/i);
  const notice = await client.noticeMatching(/Step 5.*could not be reached/i, client.frames.indexOf(started));
  assert.match(notice.message!, /Step 5.*could not be reached/i);
  assert.equal(notice.notifyType, "error");
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 3);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "select"), false);
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
  assert.equal((await client.command("get_tree")).data!.leafId, treeBefore.data!.leafId);
  await assert.rejects(readFile(join(project, "unexpected.txt")), { code: "ENOENT" });
});

test("a slow Step 5 times out without changing the Conversation", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
    { type: "text", text: JSON.stringify({ verdict: "rewind", candidates: [candidate(1, "printf first")] }), delayMs: 500 },
  ], [], undefined, { BACKSTEP_DIAGNOSIS_TIMEOUT_MS: "50" });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);
  const messagesBefore = await client.command("get_messages");

  const beforeCommand = await command(client);
  const started = await client.noticeMatching(/asking Step 5/i, beforeCommand);
  assert.match(started.message!, /asking Step 5/i);
  const notice = await client.noticeMatching(/Step 5.*(timed out|could not be reached)/i, client.frames.indexOf(started));
  assert.match(notice.message!, /Step 5.*(timed out|could not be reached)/i);
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 3);
  assert.deepEqual((await client.command("get_messages")).data, messagesBefore.data);
});

test("a missing Step 5 model is reported before calling complete", async (t) => {
  const { client, model } = await startBackstep(t, [
    { type: "tool", name: "bash", arguments: { command: "printf first" } },
    { type: "text", text: "Original branch finished" },
  ], [], undefined, { BACKSTEP_TEST_DIAGNOSIS_MODEL: "0" });
  await client.command("prompt", { message: "Please inspect the project." });
  await client.settledAfter(-1);

  const beforeCommand = await command(client);
  const started = await client.noticeMatching(/asking Step 5/i, beforeCommand);
  assert.match(started.message!, /asking Step 5/i);
  const notice = await client.noticeMatching(/Step 5.*(not available|not found)/i, client.frames.indexOf(started));
  assert.match(notice.message!, /Step 5.*(not available|not found)/i);
  await commandDone(client, beforeCommand);

  assert.equal(model.requests.length, 2);
  assert.equal(client.frames.some((frame) => frame.type === "extension_ui_request" && frame.method === "select"), false);
});
