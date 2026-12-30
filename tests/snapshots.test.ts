import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  captureSnapshot,
  loadSnapshot,
  previewSnapshot,
  pruneAllSnapshots,
  pruneSnapshots,
  rewindSnapshot,
  snapshotBase,
} from "../extensions/backstep/snapshots.js";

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

  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "deleted.txt"), "utf8"), "bring me back\n");
  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "before\n");
  assert.equal(await readFile(join(project, "ignored.txt"), "utf8"), "ignored before\n");
  await assert.rejects(readFile(join(project, "created.txt")), { code: "ENOENT" });
});

test("POSIX filenames containing backslashes stay inside the project", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-backslash-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const outside = join(directory, "outside.txt");
  await mkdir(project);
  await writeFile(join(project, "..\\outside.txt"), "inside before\n");
  await writeFile(outside, "outside must stay\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await rm(join(project, "..\\outside.txt"));
  await writeFile(outside, "outside changed\n");

  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "..\\outside.txt"), "utf8"), "inside before\n");
  assert.equal(await readFile(outside, "utf8"), "outside changed\n");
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

  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "before\n");
  assert.equal(await readFile(outside, "utf8"), "outside must stay\n");
});

test("rewinding a file replaced by a hard link never writes outside the project", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-hardlink-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const outside = join(directory, "outside.txt");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  await writeFile(outside, "outside must stay\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await rm(join(project, "file.txt"));
  const { link } = await import("node:fs/promises");
  await link(outside, join(project, "file.txt"));

  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "before\n");
  assert.equal(await readFile(outside, "utf8"), "outside must stay\n");
});

test("a symlink present at snapshot time is restored as a symlink", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-symlink-snapshot-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  const { readlink, symlink } = await import("node:fs/promises");
  await symlink("../outside.txt", join(project, "link.txt"));
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await rm(join(project, "link.txt"));
  await writeFile(join(project, "link.txt"), "replacement\n");

  await rewindSnapshot(snapshot, project);

  assert.equal(await readlink(join(project, "link.txt")), "../outside.txt");
});

test("a snapshot file that becomes oversized is rewound without a misleading skipped notice", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-grow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "file.bin"), "before\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await writeFile(join(project, "file.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 1));

  assert.deepEqual(await previewSnapshot(snapshot, project), [{ path: "file.bin", kind: "rewind" }]);
});

test("snapshot storage stays outside the project even when the project is the home directory", () => {
  const home = homedir();
  const base = snapshotBase(home);
  assert.ok(base !== home && !base.startsWith(`${home}/`));
});

test("a path skipped at snapshot time is not deleted when it later becomes eligible", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-skipped-shrink-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "large.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 1));
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await writeFile(join(project, "large.bin"), "now small\n");

  const changes = await previewSnapshot(snapshot, project);
  await rewindSnapshot(snapshot, project);

  assert.deepEqual(changes, [{ path: "large.bin", kind: "skipped", reason: "large" }]);
  assert.equal(await readFile(join(project, "large.bin"), "utf8"), "now small\n");
});

test("rewinding handles files replaced by directories and directories replaced by files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-types-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(join(project, "folder"), { recursive: true });
  await writeFile(join(project, "folder", "inside.txt"), "inside before\n");
  await writeFile(join(project, "file.txt"), "file before\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await rm(join(project, "folder"), { recursive: true });
  await writeFile(join(project, "folder"), "now a file\n");
  await rm(join(project, "file.txt"));
  await mkdir(join(project, "file.txt"));
  await writeFile(join(project, "file.txt", "new.txt"), "remove me\n");

  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "folder", "inside.txt"), "utf8"), "inside before\n");
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "file before\n");
  await assert.rejects(
    readFile(join(project, "file.txt", "new.txt")),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT" || error.code === "ENOTDIR",
  );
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
    { path: "deleted.txt", kind: "rewind" },
    { path: "keep.txt", kind: "rewind" },
    { path: "new.txt", kind: "delete" },
  ]);
  assert.equal(await readFile(join(project, "keep.txt"), "utf8"), "after\n");
});

test("dependencies, Git data and files over 20 MB are skipped and reported when changed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-skips-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(join(project, "node_modules"), { recursive: true });
  await mkdir(join(project, ".git"));
  await mkdir(join(project, "nested", ".git"), { recursive: true });
  await writeFile(join(project, "node_modules", "dependency.js"), "before\n");
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(project, "nested", ".git", "HEAD"), "ref: refs/heads/nested\n");
  await writeFile(join(project, "large.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 1));
  const snapshot = await captureSnapshot(project, snapshots);
  assert.deepEqual(snapshot.files, {});
  assert.equal(snapshot.skipped["node_modules/dependency.js"].reason, "dependency");
  assert.equal(snapshot.skipped["nested/.git/HEAD"].reason, "git");
  assert.deepEqual(snapshot.skipped["large.bin"], { reason: "large", size: 20 * 1024 * 1024 + 1, mtimeMs: (await stat(join(project, "large.bin"))).mtimeMs });
  assert.equal((await stat(snapshot.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(snapshot.directory, "manifest.json"))).mode & 0o777, 0o600);

  await writeFile(join(project, "node_modules", "dependency.js"), "after\n");
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/other\n");
  await writeFile(join(project, "nested", ".git", "HEAD"), "ref: refs/heads/changed\n");
  await writeFile(join(project, "large.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 2));
  const changes = await previewSnapshot(snapshot, project);

  assert.ok(changes.some((change) => change.path === "large.bin" && change.reason === "large"));
  assert.ok(changes.some((change) => change.path === "node_modules/dependency.js" && change.reason === "dependency"));
  assert.ok(changes.some((change) => change.path === "nested/.git/HEAD" && change.reason === "git"));
  assert.deepEqual(snapshot.files, {});

  await rewindSnapshot(snapshot, project);
  assert.equal(await readFile(join(project, ".git", "HEAD"), "utf8"), "ref: refs/heads/other\n");
  assert.equal(await readFile(join(project, "nested", ".git", "HEAD"), "utf8"), "ref: refs/heads/changed\n");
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
  await rewindSnapshot(snapshot, project);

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
  await rewindSnapshot(reloaded, project);
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "before\n");
});

test("an interrupted capture can be retried for the same Step", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-retry-capture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  const first = await captureSnapshot(project, snapshots, "parent-entry");
  await rm(join(first.directory, "manifest.json"));
  await writeFile(join(project, "file.txt"), "current\n");

  const retried = await captureSnapshot(project, snapshots, "parent-entry");
  await rewindSnapshot(retried, project);

  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "current\n");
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

test("an incomplete snapshot directory is removed after seven days", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-prune-incomplete-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshots = join(directory, "snapshots");
  const incomplete = join(snapshots, "step-incomplete");
  await mkdir(incomplete, { recursive: true });
  const { utimes } = await import("node:fs/promises");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(incomplete, old, old);

  await pruneSnapshots(snapshots);

  await assert.rejects(stat(incomplete), { code: "ENOENT" });
});

test("all snapshot storage bases are pruned, including the temporary fallback", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-prune-all-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const normal = join(directory, "normal");
  const fallback = join(directory, "fallback");
  await mkdir(project);
  const oldSnapshot = await captureSnapshot(project, fallback);
  await writeFile(join(oldSnapshot.directory, "manifest.json"), JSON.stringify({
    ...oldSnapshot,
    createdAt: oldSnapshot.createdAt - 8 * 24 * 60 * 60 * 1000,
  }));

  await pruneAllSnapshots([normal, fallback]);

  await assert.rejects(stat(oldSnapshot.directory), { code: "ENOENT" });
});
