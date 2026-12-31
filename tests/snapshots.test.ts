import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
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
  restoreSnapshot,
  snapshotBase,
} from "../extensions/backstep/snapshots.js";

const exec = promisify(execFile);

async function waitForDirectoryEntry(directory: string, prefix: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      if ((await readdir(directory)).some((name) => name.startsWith(prefix))) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Timed out waiting for ${prefix} entries in ${directory}`);
}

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

test("prototype-named files are restored and new files under them are deleted", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-prototype-names-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(join(project, "constructor"), { recursive: true });
  await writeFile(join(project, "__proto__"), "proto before\n");
  await writeFile(join(project, "constructor", "old.txt"), "old before\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));

  await rm(join(project, "__proto__"));
  await rm(join(project, "constructor", "old.txt"));
  await writeFile(join(project, "constructor", "new.txt"), "new after\n");

  assert.deepEqual(await previewSnapshot(snapshot, project), [
    { path: "__proto__", kind: "rewind" },
    { path: "constructor/new.txt", kind: "delete" },
    { path: "constructor/old.txt", kind: "rewind" },
  ]);
  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "__proto__"), "utf8"), "proto before\n");
  assert.equal(await readFile(join(project, "constructor", "old.txt"), "utf8"), "old before\n");
  await assert.rejects(readFile(join(project, "constructor", "new.txt")), { code: "ENOENT" });
});

test("a failed Rewind puts the current project state back", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-rewind-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const locked = join(project, "locked");
  await mkdir(locked, { recursive: true });
  await writeFile(join(project, "a.txt"), "before a\n");
  await writeFile(join(locked, "z.txt"), "before z\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));

  await writeFile(join(project, "a.txt"), "user's later edit\n");
  await rm(join(locked, "z.txt"));
  await chmod(locked, 0o500);

  await assert.rejects(rewindSnapshot(snapshot, project));
  await chmod(locked, 0o700);

  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "user's later edit\n");
  await assert.rejects(readFile(join(locked, "z.txt")), { code: "ENOENT" });
});

test("Restore leaves unchanged files and their timestamps alone", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-unchanged-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "a.txt"), "a\n");
  await writeFile(join(project, "b.txt"), "b\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  const old = new Date("2020-01-01T00:00:00Z");
  await utimes(join(project, "a.txt"), old, old);
  await utimes(join(project, "b.txt"), old, old);

  assert.deepEqual(await restoreSnapshot(snapshot, project), []);

  assert.equal((await stat(join(project, "a.txt"))).mtimeMs, old.getTime());
  assert.equal((await stat(join(project, "b.txt"))).mtimeMs, old.getTime());
});

test("Restore writes only the file whose content changed", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-changed-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "changed.txt"), "before\n");
  await writeFile(join(project, "untouched.txt"), "untouched\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  const old = new Date("2020-01-01T00:00:00Z");
  await utimes(join(project, "untouched.txt"), old, old);
  await writeFile(join(project, "changed.txt"), "after\n");

  assert.deepEqual(await restoreSnapshot(snapshot, project), [
    { path: "changed.txt", kind: "rewind" },
  ]);

  assert.equal(await readFile(join(project, "changed.txt"), "utf8"), "before\n");
  assert.equal((await stat(join(project, "untouched.txt"))).mtimeMs, old.getTime());
});

test("Restore keeps original empty directories and removes new empty directories", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-directories-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(join(project, "original-empty"), { recursive: true });
  await mkdir(join(project, "original-parent"), { recursive: true });
  await writeFile(join(project, "original-parent", "keep.txt"), "before\n");
  const snapshot = await captureSnapshot(project, snapshots);

  await rename(join(project, "original-empty"), join(directory, "original-empty-away"));
  await mkdir(join(project, "attempt-empty"), { recursive: true });
  await mkdir(join(project, "attempt-parent"), { recursive: true });
  await writeFile(join(project, "attempt-parent", "new.txt"), "new\n");

  await restoreSnapshot(snapshot, project);

  assert.equal((await stat(join(project, "original-empty"))).isDirectory(), true);
  await assert.rejects(stat(join(project, "attempt-empty")), { code: "ENOENT" });
  await assert.rejects(stat(join(project, "attempt-parent")), { code: "ENOENT" });
  assert.equal(await readFile(join(project, "original-parent", "keep.txt"), "utf8"), "before\n");
});

test("Restore creates missing directories with the default umask permissions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-directory-mode-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(join(project, "nested"), { recursive: true });
  await writeFile(join(project, "nested", "file.txt"), "before\n");
  const snapshot = await captureSnapshot(project, snapshots);

  await rename(join(project, "nested"), join(directory, "nested-away"));
  await restoreSnapshot(snapshot, project);

  assert.equal((await stat(join(project, "nested"))).mode & 0o777, 0o777 & ~process.umask());
  assert.equal(await readFile(join(project, "nested", "file.txt"), "utf8"), "before\n");
});

test("Restore ignores unchanged large files but reports changed and new large files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-large-skip-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  const large = join(project, "large.bin");
  await writeFile(large, "");
  await truncate(large, 20 * 1024 * 1024 + 1);
  const snapshot = await captureSnapshot(project, snapshots);

  assert.deepEqual(await restoreSnapshot(snapshot, project), []);

  await truncate(large, 20 * 1024 * 1024 + 2);
  assert.deepEqual(await restoreSnapshot(snapshot, project), [
    { path: "large.bin", kind: "skipped", reason: "large" },
  ]);

  await writeFile(join(project, "new-large.bin"), "");
  await truncate(join(project, "new-large.bin"), 20 * 1024 * 1024 + 3);
  assert.deepEqual(await restoreSnapshot(snapshot, project), [
    { path: "large.bin", kind: "skipped", reason: "large" },
    { path: "new-large.bin", kind: "skipped", reason: "large" },
  ]);
});

test("a failed Restore keeps its snapshot and reports its location", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "a.txt"), "before\n");
  const snapshot = await captureSnapshot(project, snapshots);
  const object = snapshot.files["a.txt"];
  assert.equal(object.kind, "file");
  if (object.kind !== "file") return;
  await writeFile(join(snapshots, "objects", object.hash), "damaged");
  await writeFile(join(project, "a.txt"), "current\n");

  await assert.rejects(restoreSnapshot(snapshot, project), (error: Error) => {
    assert.match(error.message, /snapshot kept at/i);
    assert.ok(error.message.includes(snapshot.directory));
    return true;
  });

  assert.equal(await readFile(join(snapshot.directory, "manifest.json"), "utf8").then(() => true), true);
  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "current\n");
});

test("a failed Restore keeps a covered file that became oversized", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-restore-large-rollback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "a.txt"), "before a\n");
  await writeFile(join(project, "b.txt"), "before b\n");
  const snapshot = await captureSnapshot(project, snapshots);
  const object = snapshot.files["b.txt"];
  assert.equal(object.kind, "file");
  if (object.kind !== "file") return;
  await writeFile(join(snapshots, "objects", object.hash), "damaged");
  await writeFile(join(project, "a.txt"), "");
  await truncate(join(project, "a.txt"), 20 * 1024 * 1024 + 1);
  await writeFile(join(project, "b.txt"), "current b\n");

  await assert.rejects(restoreSnapshot(snapshot, project));

  assert.equal((await stat(join(project, "a.txt"))).size, 20 * 1024 * 1024 + 1);
  assert.equal(await readFile(join(project, "b.txt"), "utf8"), "current b\n");
});

test("a failed Restore puts the current project state back", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-force-restore-failure-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "a.txt"), "before\n");
  const snapshot = await captureSnapshot(project, snapshots);
  const object = snapshot.files["a.txt"];
  assert.equal(object.kind, "file");
  if (object.kind !== "file") return;
  await writeFile(join(snapshots, "objects", object.hash), "damaged");
  await writeFile(join(project, "a.txt"), "current\n");
  for (let index = 0; index < 52; index++) {
    const path = join(project, `large-${index}.bin`);
    await writeFile(path, "");
    await truncate(path, 20 * 1024 * 1024);
  }

  await assert.rejects(restoreSnapshot(snapshot, project));

  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "current\n");
  assert.equal((await stat(join(project, "large-0.bin"))).size, 20 * 1024 * 1024);
});

test("an unreadable file is reported as uncovered and is never deleted by a Rewind", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-unreadable-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "readable.txt"), "before\n");
  await writeFile(join(project, "secret.txt"), "secret before\n");
  await chmod(join(project, "secret.txt"), 0o000);

  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  assert.equal(snapshot.skipped["secret.txt"].reason, "unreadable");
  assert.equal(snapshot.files["readable.txt"].kind, "file");

  await chmod(join(project, "secret.txt"), 0o600);
  await writeFile(join(project, "secret.txt"), "user's later edit\n");
  await writeFile(join(project, "readable.txt"), "after\n");
  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(project, "readable.txt"), "utf8"), "before\n");
  assert.equal(await readFile(join(project, "secret.txt"), "utf8"), "user's later edit\n");
});

test("a currently unreadable file is skipped while other files are rewound", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-current-unreadable-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "a.txt"), "before a\n");
  await writeFile(join(project, "secret.txt"), "secret before\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));

  await writeFile(join(project, "a.txt"), "after a\n");
  await writeFile(join(project, "secret.txt"), "user's later secret\n");
  await chmod(join(project, "secret.txt"), 0o000);

  assert.deepEqual(await previewSnapshot(snapshot, project), [
    { path: "a.txt", kind: "rewind" },
    { path: "secret.txt", kind: "skipped", reason: "unreadable" },
  ]);
  await rewindSnapshot(snapshot, project);
  await chmod(join(project, "secret.txt"), 0o600);

  assert.equal(await readFile(join(project, "a.txt"), "utf8"), "before a\n");
  assert.equal(await readFile(join(project, "secret.txt"), "utf8"), "user's later secret\n");
});

test("files under a directory that was unreadable at snapshot time are never deleted", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-unreadable-parent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const locked = join(project, "locked");
  await mkdir(locked, { recursive: true });
  await writeFile(join(locked, "file.txt"), "before\n");
  await chmod(locked, 0o000);

  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  await chmod(locked, 0o700);
  await writeFile(join(locked, "file.txt"), "user's later edit\n");
  await writeFile(join(locked, "new.txt"), "new file\n");

  assert.deepEqual(await previewSnapshot(snapshot, project), [
    { path: "locked", kind: "skipped", reason: "unreadable" },
  ]);
  await rewindSnapshot(snapshot, project);

  assert.equal(await readFile(join(locked, "file.txt"), "utf8"), "user's later edit\n");
  assert.equal(await readFile(join(locked, "new.txt"), "utf8"), "new file\n");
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

test("a Rewind detects and restores changed file permissions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-mode-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  const script = join(project, "script.sh");
  await writeFile(script, "#!/bin/sh\nprintf run\n");
  await chmod(script, 0o755);
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));

  await chmod(script, 0o644);
  assert.deepEqual(await previewSnapshot(snapshot, project), [{ path: "script.sh", kind: "rewind" }]);
  await rewindSnapshot(snapshot, project);

  assert.equal((await stat(script)).mode & 0o777, 0o755);
});

test("a snapshot file that becomes oversized stops the Rewind and keeps the large file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-grow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "file.bin"), "before\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));
  const largeContent = Buffer.alloc(20 * 1024 * 1024 + 1, 1);
  await writeFile(join(project, "file.bin"), largeContent);

  await assert.rejects(previewSnapshot(snapshot, project), { code: "BACKSTEP_SKIPPED_PATH_CONFLICT" });
  await assert.rejects(rewindSnapshot(snapshot, project), { code: "BACKSTEP_SKIPPED_PATH_CONFLICT" });
  assert.deepEqual(await readFile(join(project, "file.bin")), largeContent);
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

test("a Rewind stops instead of deleting skipped data under a replaced file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-skipped-conflict-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  const snapshot = await captureSnapshot(project, join(directory, "snapshots"));

  await rm(join(project, "file.txt"));
  await mkdir(join(project, "file.txt", ".git"), { recursive: true });
  const gitHead = join(project, "file.txt", ".git", "HEAD");
  await writeFile(gitHead, "ref: refs/heads/keep\n");

  await assert.rejects(previewSnapshot(snapshot, project), { code: "BACKSTEP_SKIPPED_PATH_CONFLICT" });
  await assert.rejects(rewindSnapshot(snapshot, project), { code: "BACKSTEP_SKIPPED_PATH_CONFLICT" });
  assert.equal(await readFile(gitHead, "utf8"), "ref: refs/heads/keep\n");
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
  assert.deepEqual(Object.keys(snapshot.files), []);
  assert.equal(snapshot.skipped["node_modules"].reason, "dependency");
  assert.equal(snapshot.skipped["nested/.git"].reason, "git");
  assert.deepEqual(snapshot.skipped["large.bin"], { reason: "large", size: 20 * 1024 * 1024 + 1, mtimeMs: (await stat(join(project, "large.bin"))).mtimeMs });
  assert.equal((await stat(snapshot.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(join(snapshot.directory, "manifest.json"))).mode & 0o777, 0o600);

  await writeFile(join(project, "node_modules", "dependency.js"), "after\n");
  await writeFile(join(project, ".git", "HEAD"), "ref: refs/heads/other\n");
  await writeFile(join(project, "nested", ".git", "HEAD"), "ref: refs/heads/changed\n");
  await writeFile(join(project, "large.bin"), Buffer.alloc(20 * 1024 * 1024 + 1, 2));
  const changes = await previewSnapshot(snapshot, project);

  assert.ok(changes.some((change) => change.path === "large.bin" && change.reason === "large"));
  assert.ok(changes.some((change) => change.path === "node_modules" && change.reason === "dependency"));
  assert.ok(changes.some((change) => change.path === "nested/.git" && change.reason === "git"));
  assert.deepEqual(Object.keys(snapshot.files), []);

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

test("unchanged file content is stored once across Steps", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-dedup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "same.txt"), "same content\n");

  await captureSnapshot(project, snapshots, "step-one");
  await captureSnapshot(project, snapshots, "step-two");

  assert.deepEqual(await readdir(join(snapshots, "objects")), [
    "f953bbd204bb867e48a6ff774cffa3dcffd02c6580e8f1d00c37dbbaa743d6c8",
  ]);
});

test("capture stops at the file limit and takes no snapshot", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-file-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  for (let index = 0; index < 20_002; index++) {
    await writeFile(join(project, `file-${index}.txt`), "");
  }

  await assert.rejects(
    captureSnapshot(project, snapshots, "too-many-files"),
    (error: NodeJS.ErrnoException & { limit?: string; observed?: number }) =>
      error.code === "BACKSTEP_SNAPSHOT_LIMIT"
      && error.limit === "files"
      && error.observed === 20_001,
  );
  assert.deepEqual(await readdir(snapshots), []);
});

test("capture stops at the total-size limit without copying the rest", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-size-limit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  for (let index = 0; index < 52; index++) {
    const path = join(project, `file-${index}.bin`);
    await writeFile(path, "");
    await truncate(path, 20 * 1024 * 1024);
  }

  await assert.rejects(
    captureSnapshot(project, snapshots, "too-large"),
    (error: NodeJS.ErrnoException & { limit?: string; observed?: number }) =>
      error.code === "BACKSTEP_SNAPSHOT_LIMIT"
      && error.limit === "bytes"
      && error.observed === 52 * 20 * 1024 * 1024,
  );
  assert.deepEqual(await readdir(snapshots), []);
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

test("pruning during a capture keeps the objects being written", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-concurrent-prune-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  for (let index = 0; index < 10_000; index++) {
    await writeFile(join(project, `file-${index}.txt`), `content-${index}\n`);
  }

  const capturing = captureSnapshot(project, snapshots, "step-one");
  const objects = join(snapshots, "objects");
  await waitForDirectoryEntry(objects, ".object-");

  await pruneSnapshots(snapshots);
  const snapshot = await capturing;
  const stored = await readdir(objects);

  assert.equal(stored.length, 10_000);
  assert.equal(stored.some((name) => name.startsWith(".object-")), false);
  await writeFile(join(project, "file-0.txt"), "later\n");
  await rewindSnapshot(snapshot, project);
  assert.equal(await readFile(join(project, "file-0.txt"), "utf8"), "content-0\n");
});

test("concurrent stale-lock recovery cannot unlock an active capture", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-stale-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await mkdir(join(snapshots, ".capture.lock"), { recursive: true });
  await writeFile(join(snapshots, ".capture.lock", "owner.json"), JSON.stringify({
    pid: 99_999_999,
    token: "stale",
    padding: "x".repeat(32 * 1024 * 1024),
  }));
  for (let index = 0; index < 5_000; index++) {
    await writeFile(join(project, `file-${index}.txt`), `content-${index}\n`);
  }

  const capturing = captureSnapshot(project, snapshots, "step-one");
  await Promise.all(Array.from({ length: 16 }, () => pruneSnapshots(snapshots)));
  const snapshot = await capturing;
  const objects = join(snapshots, "objects");

  assert.equal((await readdir(objects)).length, 5_000);
  await writeFile(join(project, "file-0.txt"), "later\n");
  await rewindSnapshot(snapshot, project);
  assert.equal(await readFile(join(project, "file-0.txt"), "utf8"), "content-0\n");
});

test("pruning never hides a live capture owner", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-live-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshots = join(directory, "snapshots");
  const lockPath = join(snapshots, ".capture.lock");
  const ownerPath = join(lockPath, "owner.json");
  await mkdir(lockPath, { recursive: true });
  const owner = JSON.stringify({
    pid: process.pid,
    token: "active",
    padding: "x".repeat(32 * 1024 * 1024),
  });
  await writeFile(ownerPath, owner);

  let pruning = true;
  const cleanup = pruneSnapshots(snapshots).finally(() => {
    pruning = false;
  });
  let checks = 0;
  let missingChecks = 0;
  do {
    try {
      await stat(ownerPath);
      checks++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missingChecks++;
    }
  } while (pruning);
  await cleanup;

  assert.ok(checks > 0);
  assert.equal(missingChecks, 0, "owner.json disappeared while pruning a live lock");
  assert.equal(await readFile(ownerPath, "utf8"), owner);
});

test("stale-lock cleanup preserves a replacement live lock", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-replaced-lock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshots = join(directory, "snapshots");
  const lockPath = join(snapshots, ".capture.lock");
  const oldLockPath = join(snapshots, ".capture.lock.old");
  const ownerPath = join(lockPath, "owner.json");
  await mkdir(lockPath, { recursive: true });
  await writeFile(ownerPath, JSON.stringify({
    pid: 99_999_999,
    token: "stale",
    padding: "x".repeat(64 * 1024 * 1024),
  }));

  const pruning = pruneSnapshots(snapshots);
  await new Promise((resolve) => setTimeout(resolve, 3));
  await rename(lockPath, oldLockPath);
  await mkdir(lockPath);
  await writeFile(ownerPath, JSON.stringify({ pid: process.pid, token: "live" }));
  await pruning;

  const owner = JSON.parse(await readFile(ownerPath, "utf8"));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.token, "live");
});

test("a damaged shared object is never restored over the user's current file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-damaged-object-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  const snapshot = await captureSnapshot(project, snapshots, "step-one");
  const objects = join(snapshot.directory, "..", "objects");
  const [object] = await readdir(objects);
  await writeFile(join(objects, object), "partial");
  await writeFile(join(project, "file.txt"), "user's later edit\n");

  await assert.rejects(rewindSnapshot(snapshot, project), { code: "BACKSTEP_INVALID_SNAPSHOT" });
  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "user's later edit\n");
});

test("capturing repairs a damaged shared object before publishing a new record", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-repair-object-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "correct content\n");
  const first = await captureSnapshot(project, snapshots, "step-one");
  const objects = join(first.directory, "..", "objects");
  const [object] = await readdir(objects);
  await writeFile(join(objects, object), "partial");

  const second = await captureSnapshot(project, snapshots, "step-two");
  await writeFile(join(project, "file.txt"), "later\n");
  await rewindSnapshot(second, project);

  assert.equal(await readFile(join(project, "file.txt"), "utf8"), "correct content\n");
});

test("a snapshot record with invalid numeric fields is treated as damaged", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-invalid-numbers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  const snapshot = await captureSnapshot(project, snapshots, "step-one");
  const manifestPath = join(snapshot.directory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.files["file.txt"].mode = -1;
  await writeFile(manifestPath, JSON.stringify(manifest));

  await assert.rejects(loadSnapshot(snapshots, "step-one", project), { code: "BACKSTEP_INVALID_SNAPSHOT" });
});

test("a damaged snapshot record can be recaptured without following a manifest symlink", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-damaged-record-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  const outside = join(directory, "outside.json");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "before\n");
  const first = await captureSnapshot(project, snapshots, "parent-entry");
  await writeFile(outside, "outside must stay\n");
  await rm(join(first.directory, "manifest.json"));
  const { symlink } = await import("node:fs/promises");
  await symlink(outside, join(first.directory, "manifest.json"));
  await writeFile(join(project, "file.txt"), "current\n");

  const retried = await captureSnapshot(project, snapshots, "parent-entry");
  await rewindSnapshot(retried, project);

  assert.equal(await readFile(outside, "utf8"), "outside must stay\n");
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

test("expired snapshots also remove their unreferenced shared objects", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "backstep-prune-objects-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const project = join(directory, "project");
  const snapshots = join(directory, "snapshots");
  await mkdir(project);
  await writeFile(join(project, "file.txt"), "shared content\n");
  const first = await captureSnapshot(project, snapshots, "step-one");
  const second = await captureSnapshot(project, snapshots, "step-two");
  const fresh = await captureSnapshot(project, snapshots, "step-three");
  const eightDays = 8 * 24 * 60 * 60 * 1000;
  for (const snapshot of [first, second]) {
    await writeFile(join(snapshot.directory, "manifest.json"), JSON.stringify({
      ...snapshot,
      createdAt: snapshot.createdAt - eightDays,
    }));
  }

  await pruneSnapshots(snapshots);
  assert.equal((await readdir(join(snapshots, "objects"))).length, 1);

  await writeFile(join(fresh.directory, "manifest.json"), JSON.stringify({
    ...fresh,
    createdAt: fresh.createdAt - eightDays,
  }));
  await pruneSnapshots(snapshots);

  assert.deepEqual(await readdir(join(snapshots, "objects")), []);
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
