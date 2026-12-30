import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ScriptedModelServer } from "./model-server.js";
import { RpcClient, type RpcFrame } from "./rpc-client.js";

const root = resolve(import.meta.dirname, "..");

export async function startBackstep(
  t: test.TestContext,
  replies: Parameters<ScriptedModelServer["enqueue"]>,
  extraExtensions: string[] = [],
  prepare?: (project: string) => Promise<void>,
  env: Record<string, string> = {},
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
    ...env,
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

export async function confirmSelection(client: RpcClient, selection: RpcFrame): Promise<void> {
  const confirmation = await client.nextUi("confirm", client.frames.indexOf(selection));
  client.respondUi(confirmation, { confirmed: true });
}
