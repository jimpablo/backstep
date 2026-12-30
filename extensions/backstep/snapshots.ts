import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEPENDENCY_DIRECTORIES = new Set([
  "node_modules", "bower_components", "vendor", ".venv", "venv", ".tox",
  ".yarn", ".pnpm-store", "__pycache__",
]);

export type SkipReason = "git" | "dependency" | "large" | "symlink";

interface SkippedPath {
  reason: SkipReason;
  size?: number;
  mtimeMs?: number;
}

interface FileRecord {
  hash: string;
  size: number;
  mode: number;
}

export interface FileSnapshot {
  version: 1;
  id: string;
  root: string;
  createdAt: number;
  directory: string;
  files: Record<string, FileRecord>;
  skipped: Record<string, SkippedPath>;
}

export interface FileChange {
  path: string;
  kind: "restore" | "delete" | "skipped";
  reason?: SkipReason;
}

interface ScanResult {
  files: Record<string, FileRecord>;
  skipped: Record<string, SkippedPath>;
}

async function scanProject(root: string): Promise<ScanResult> {
  const files: Record<string, FileRecord> = {};
  const skipped: Record<string, SkippedPath> = {};

  async function walk(directory: string, inheritedSkip?: SkipReason): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split(/[\\/]/).join("/");
      const stat = await lstat(path);
      if (inheritedSkip || entry.isSymbolicLink()) {
        skipped[name] = {
          reason: inheritedSkip ?? "symlink",
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        };
        if (inheritedSkip && entry.isDirectory()) await walk(path, inheritedSkip);
      } else if (entry.isDirectory()) {
        const reason = name === ".git" ? "git" : DEPENDENCY_DIRECTORIES.has(entry.name) ? "dependency" : undefined;
        if (reason === "dependency") {
          skipped[name] = { reason, size: stat.size, mtimeMs: stat.mtimeMs };
          await walk(path, reason);
        } else if (reason) {
          skipped[name] = { reason, size: stat.size, mtimeMs: stat.mtimeMs };
        } else {
          await walk(path);
        }
      } else if (entry.isFile()) {
        if (name === ".git") {
          skipped[name] = { reason: "git", size: stat.size, mtimeMs: stat.mtimeMs };
        } else if (stat.size > MAX_FILE_BYTES) {
          skipped[name] = { reason: "large", size: stat.size, mtimeMs: stat.mtimeMs };
        } else {
          const content = await readFile(path);
          files[name] = {
            hash: createHash("sha256").update(content).digest("hex"),
            size: stat.size,
            mode: stat.mode & 0o777,
          };
        }
      }
    }
  }

  await walk(root);
  return { files, skipped };
}

function snapshotDirectory(snapshotRoot: string, key: string): string {
  return join(snapshotRoot, `step-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`);
}

export async function loadSnapshot(snapshotRoot: string, key: string, projectRoot: string): Promise<FileSnapshot> {
  const snapshot = JSON.parse(await readFile(
    join(snapshotDirectory(snapshotRoot, key), "manifest.json"),
    "utf8",
  )) as FileSnapshot;
  if (snapshot.root !== resolve(projectRoot)) throw new Error("Snapshot belongs to a different project");
  return snapshot;
}

export async function captureSnapshot(projectRoot: string, snapshotRoot: string, key?: string): Promise<FileSnapshot> {
  const root = resolve(projectRoot);
  await mkdir(snapshotRoot, { recursive: true, mode: 0o700 });
  await chmod(snapshotRoot, 0o700);
  const directory = key
    ? snapshotDirectory(snapshotRoot, key)
    : await mkdtemp(join(snapshotRoot, "step-"));
  if (key) {
    try {
      return JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")) as FileSnapshot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(directory, { mode: 0o700 });
    }
  }
  await chmod(directory, 0o700);
  const snapshot = await scanProject(root);
  const result: FileSnapshot = {
    version: 1,
    id: basename(directory),
    root,
    createdAt: Date.now(),
    directory,
    files: {},
    skipped: snapshot.skipped,
  };

  for (const [name, record] of Object.entries(snapshot.files)) {
    const stored = join(directory, "files", name);
    await mkdir(dirname(stored), { recursive: true, mode: 0o700 });
    await copyFile(join(root, name), stored);
    await chmod(stored, 0o600);
    result.files[name] = record;
  }
  await writeFile(join(directory, "manifest.json"), JSON.stringify(result), { mode: 0o600 });
  return result;
}

export async function previewSnapshot(snapshot: FileSnapshot, projectRoot: string): Promise<FileChange[]> {
  if (resolve(projectRoot) !== snapshot.root) throw new Error("Snapshot belongs to a different project");
  const current = await scanProject(snapshot.root);
  const changes: FileChange[] = [];
  for (const [name, record] of Object.entries(snapshot.files)) {
    if (current.files[name]?.hash !== record.hash) changes.push({ path: name, kind: "restore" });
  }
  for (const name of Object.keys(current.files)) {
    if (!snapshot.files[name]) changes.push({ path: name, kind: "delete" });
  }
  for (const [name, before] of Object.entries(snapshot.skipped)) {
    const after = current.skipped[name];
    if (after?.reason !== before.reason || after?.size !== before.size || after?.mtimeMs !== before.mtimeMs) {
      changes.push({ path: name, kind: "skipped", reason: after?.reason ?? before.reason });
    }
  }
  for (const [name, after] of Object.entries(current.skipped)) {
    if (!snapshot.skipped[name]) changes.push({ path: name, kind: "skipped", reason: after.reason });
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

export async function pruneSnapshots(snapshotRoot: string, now = Date.now()): Promise<void> {
  async function walk(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const path = join(directory, entry.name);
      if (!entry.name.startsWith("step-")) {
        await walk(path);
        continue;
      }
      try {
        const manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8")) as FileSnapshot;
        if (now - manifest.createdAt > 7 * 24 * 60 * 60 * 1000) await rm(path, { recursive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  await walk(snapshotRoot);
}

async function prepareDestination(root: string, name: string): Promise<string> {
  const segments = dirname(name).split("/").filter((segment) => segment && segment !== ".");
  let directory = root;
  for (const segment of segments) {
    directory = join(directory, segment);
    try {
      if (!(await lstat(directory)).isDirectory()) {
        await rm(directory, { recursive: true, force: true });
        await mkdir(directory, { mode: 0o700 });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(directory, { mode: 0o700 });
    }
  }
  const destination = join(root, name);
  try {
    if (!(await lstat(destination)).isFile()) await rm(destination, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return destination;
}

export async function restoreSnapshot(snapshot: FileSnapshot, projectRoot: string): Promise<FileChange[]> {
  if (resolve(projectRoot) !== snapshot.root) throw new Error("Snapshot belongs to a different project");
  const current = await scanProject(snapshot.root);
  for (const [name, record] of Object.entries(snapshot.files)) {
    if (current.files[name]?.hash === record.hash) continue;
    const destination = await prepareDestination(snapshot.root, name);
    await copyFile(join(snapshot.directory, "files", name), destination);
    await chmod(destination, record.mode);
  }
  for (const name of Object.keys(current.files)) {
    if (!snapshot.files[name]) await rm(join(snapshot.root, name), { force: true });
  }
  return previewSnapshot(snapshot, snapshot.root);
}
