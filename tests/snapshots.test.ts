import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { captureSnapshot, loadSnapshot, previewSnapshot, pruneSnapshots, restoreSnapshot } from "../extensions/backstep/snapshots.js";

const exec = promisify(execFile);

test("a Rewind restores deleted, overwritten and new files, including ignored files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-snapshot-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, ".gitignore"), "ignored.txt\n");
  await writeFile(join(project, "deleted.txt"), "bring me back\n");
  await writeFile(join(project, "changed.txt"), "before\n");
  await writeFile(join(project, "ignored.txt"), "ignored before\n");

  const snapshot = await captureSnapshot(project, snapshots);
  await rm(join(project, "deleted.txt"));
  await writeFile(join(project, "changed.txt"), "after\n");
  await writeFile(join(project, "ignored.txt"), "ignored after\n");
  await writeFile(join(project, "created.txt"), "remove me\n");

  await restoreSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "deleted.txt"), "utf8"), "bring me back\n");
  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "before\n");
  assert.equal(await readFile(join(project, "ignored.txt"), "utf8"), "ignored before\n");
  await assert.rejects(readFile(join(project, "created.txt")), { code: "ENOENT" });
});

test("restoring a file replaced by a symlink never writes outside the project", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-symlink-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const outside = join(directory, "outside.txt");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  await writeFile(outside, "outside must stay\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await rm(join(project, "file.txt"));
  const { symlink } = await import("node:fs/promises");
  await symlink(outside, join(project, "file.txt"));

  await restoreSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "before\n");
  assert.equal(await readFile(outside, "utf8"), "outside must stay\n");
});

test("the preview lists file changes before anything is restored", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "keep.txt"), "before\n");
  await writeFile(join(project, "deleted.txt"), "deleted\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));

  await writeFile(join(project, "keep.txt"), "after\n");
  await rm(join(project, "deleted.txt"));
  await writeFile(join(project, "new.txt"), "new\n");

  assert.deepEqual(await previewSnapshot(snapshot, project), [
    { path: "deleted.txt", kind: "restore" },
    { path: "keep.txt", kind: "restore" },
    { path: "new.txt", kind: "delete" },
  ]);
  assert.equal(await readFile(join(project, "keep.txt"), "utf8"), "after\n");
});

test("dependencies, Git data, symlinks and files over 20 MB are skipped and reported when changed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-skips-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(join(project, "node_modules"), { recursive: true });
  await mkdir(join(project, ".git"));
  await writeFile(join(project, "node_modules", "dependency.js"), "before\n");
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(project, "large.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 1));
  await writeFile(join(directory, "outside.txt"), "outside\n");
  const { symlink } = await import("node:fs/promises");
  await symlink(join(directory, "outside.txt"), join(project, "link.txt"));

  const snapshot = await captureSnapshot(project, snapshots);
  assert.deepEqual(snapshot.files, {});
  assert.equal(snapshot.skipped["node_modules/dependency.js"].reason, "dependency");
  assert.deepEqual(snapshot.skipped["large.bin"], { reason: "large", size: 20 * 1024 * 1024 + 1, mtimeMs: (await stat(join(project, "large.bin"))).mtimeMs });
  assert.equal((await stat(snapshot.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(snapshot.directory, "manifest.json"))).mode & 0o777, 0o600);

  await writeFile(join(project, "node_modules", "dependency.js"), "after\n");
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/other\n");
  await writeFile(join(project, "large.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 2));
  await rm(join(project, "link.txt"));
  const changes = await previewSnapshot(snapshot, project);

  assert.ok(changes.some((change) => change.path === "large.bin" && change.reason === "large"));
  assert.ok(changes.some((change) => change.path === "node_modules/dependency.js" && change.reason === "dependency"));
  assert.ok(changes.some((change) => change.path === "link.txt" && change.reason === "symlink"));
  assert.deepEqual(snapshot.files, {});

  await restoreSnapshot(snapshot, project);
  assert.equal(await readFile(join(project, ".git", "HEAD"), "utf8"), "ref: refs/heads/other\n");
});

test("capturing and restoring files leaves Git history, index, stash and branches untouched", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-git-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  const git = (...args: string[]) => exec("git", args, { cwd: project });
  await git("init", "-b", "main");
  await git("config", "user.email", "test@example.invalid");
  await git("config", "user.name", "Backstep Test");
  await writeFile(join(project, "tracked.txt"), "committed\n");
  await git("add", "tracked.txt");
  await git("commit", "-m", "initial");
  await writeFile(join(project, "tracked.txt"), "staged\n");
  await git("add", "tracked.txt");
  await writeFile(join(project, "stashed.txt"), "stash me\n");
  await git("stash", "push", "--include-untracked", "-m", "keep me");
  await git("branch", "feature");
  const gitState = async () => ({
    history: (await git("log", "--all", "--format=%H %s")).stdout,
    index: (await git("ls-files", "--stage")).stdout,
    stash: (await git("stash", "list", "--format=%H %s")).stdout,
    branches: (await git("branch", "--format=%(refname)")).stdout,
  });
  const beforeCapture = await gitState();
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  assert.deepEqual(await gitState(), beforeCapture);

  await writeFile(join(project, "tracked.txt"), "changed by command\n");
  await writeFile(join(project, "stashed.txt"), "created again\n");
  const beforeRestore = await gitState();
  await restoreSnapshot(snapshot, project);

  assert.deepEqual(await gitState(), beforeRestore);
});

test("a Step snapshot can be found again by its key after a restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-key-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  const first = await captureSnapshot(project, snapshots, "parent-entry");
  await writeFile(join(project, "file.txt"), "after\n");

  const reloaded = await captureSnapshot(project, snapshots, "parent-entry");
  const loaded = await loadSnapshot(snapshots, "parent-entry", project);
  await assert.rejects(loadSnapshot(snapshots, "missing", project), { code: "ENOENT" });

  assert.equal(reloaded.directory, first.directory);
  assert.equal(loaded.directory, first.directory);
  await restoreSnapshot(reloaded, project);
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "before\n");
});

test("expired snapshots are pruned from nested project and session directories", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-prune-nested-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots", "project-hash", "session-id");
  await mkdir(project);
  const oldSnapshot = await captureSnapshot(project, snapshots);
  const freshSnapshot = await captureSnapshot(project, snapshots);
  await writeFile(join(oldSnapshot.directory, "manifest.json"), JSON.stringify({
    ...oldSnapshot,
    createdAt: oldSnapshot.createdAt - 8 * 24 * 60 * 60 * 1000,
  }));

  await pruneSnapshots(join(directory, "snapshots"));

  await assert.rejects(stat(oldSnapshot.directory), { code: "ENOENT" });
  assert.equal((await stat(freshSnapshot.directory)).isDirectory(), true);
});

test("snapshots older than seven days are removed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-prune-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  const oldSnapshot = await captureSnapshot(project, snapshots);
  const freshSnapshot = await captureSnapshot(project, snapshots);
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  await writeFile(join(oldSnapshot.directory, "manifest.json"), JSON.stringify({
    ...oldSnapshot,
    createdAt: oldSnapshot.createdAt - eightDays,
  }));

  await pruneSnapshots(snapshots);

  await assert.rejects(stat(oldSnapshot.directory), { code: "ENOENT" });
  assert.equal((await stat(freshSnapshot.directory)).isDirectory(), true);
});
