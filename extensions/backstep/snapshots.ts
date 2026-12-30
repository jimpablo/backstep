import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEPENDENCY_DIRECTORIES = new Set([
  "node_modules", "bower_components", "vendor", ".venv", "venv", ".tox",
  ".yarn", ".pnpm-store", "__pycache__",
]);

export type SkipReason = "git" | "dependency" | "large";

interface SkippedPath {
  reason: SkipReason;
  size?: number;
  mtimeMs?: number;
}

interface RegularFileRecord {
  kind: "file";
  hash: string;
  size: number;
  mode: number;
}

interface SymlinkRecord {
  kind: "symlink";
  target: string;
}

type FileRecord = RegularFileRecord | SymlinkRecord;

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
  kind: "rewind" | "delete" | "skipped";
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
      if (inheritedSkip) {
        skipped[name] = {
          reason: inheritedSkip,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        };
        if (inheritedSkip && entry.isDirectory()) await walk(path, inheritedSkip);
      } else if (entry.name === ".git") {
        skipped[name] = { reason: "git", size: stat.size, mtimeMs: stat.mtimeMs };
        if (entry.isDirectory()) await walk(path, "git");
      } else if (entry.isSymbolicLink()) {
        files[name] = { kind: "symlink", target: await readlink(path) };
      } else if (entry.isDirectory()) {
        const reason = entry.name === ".git" ? "git" : DEPENDENCY_DIRECTORIES.has(entry.name) ? "dependency" : undefined;
        if (reason === "dependency") {
          skipped[name] = { reason, size: stat.size, mtimeMs: stat.mtimeMs };
          await walk(path, reason);
        } else if (reason === "git") {
          skipped[name] = { reason, size: stat.size, mtimeMs: stat.mtimeMs };
          await walk(path, reason);
        } else {
          await walk(path);
        }
      } else if (entry.isFile()) {
        if (entry.name === ".git") {
          skipped[name] = { reason: "git", size: stat.size, mtimeMs: stat.mtimeMs };
        } else if (stat.size > MAX_FILE_BYTES) {
          skipped[name] = { reason: "large", size: stat.size, mtimeMs: stat.mtimeMs };
        } else {
          const content = await readFile(path);
          files[name] = {
            kind: "file",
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

function sameFile(left: FileRecord | undefined, right: FileRecord | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === "symlink" && right.kind === "symlink") return left.target === right.target;
  return left.kind === "file" && right.kind === "file" && left.hash === right.hash;
}

function snapshotDirectory(snapshotRoot: string, key: string): string {
  return join(snapshotRoot, `step-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`);
}

function containsPath(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export function snapshotBase(projectRoot: string): string {
  const root = resolve(projectRoot);
  const candidates = [
    join(homedir(), ".local", "share", "backstep", "snapshots"),
    join(tmpdir(), `backstep-${process.getuid?.() ?? "user"}`, "snapshots"),
  ];
  const base = candidates.find((candidate) => !containsPath(root, candidate));
  if (!base) throw new Error("Backstep could not find a snapshot location outside the project");
  return base;
}

export function snapshotRoot(projectRoot: string, sessionId: string): string {
  const project = createHash("sha256").update(resolve(projectRoot)).digest("hex").slice(0, 24);
  return join(snapshotBase(projectRoot), project, sessionId);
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
      return await loadSnapshot(snapshotRoot, key, root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await rm(directory, { recursive: true, force: true });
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
    if (record.kind === "symlink") {
      await symlink(record.target, stored);
    } else {
      await copyFile(join(root, name), stored);
      await chmod(stored, 0o600);
    }
    result.files[name] = record;
  }
  await writeFile(join(directory, "manifest.json"), JSON.stringify(result), { mode: 0o600 });
  return result;
}

function planChanges(snapshot: FileSnapshot, current: ScanResult): FileChange[] {
  const changes: FileChange[] = [];
  for (const [name, record] of Object.entries(snapshot.files)) {
    if (!sameFile(current.files[name], record)) changes.push({ path: name, kind: "rewind" });
  }
  for (const name of Object.keys(current.files)) {
    if (!snapshot.files[name] && !snapshot.skipped[name]) changes.push({ path: name, kind: "delete" });
  }
  for (const [name, before] of Object.entries(snapshot.skipped)) {
    const after = current.skipped[name];
    if (after?.reason !== before.reason || after?.size !== before.size || after?.mtimeMs !== before.mtimeMs) {
      changes.push({ path: name, kind: "skipped", reason: after?.reason ?? before.reason });
    }
  }
  for (const [name, after] of Object.entries(current.skipped)) {
    if (!snapshot.skipped[name] && !snapshot.files[name]) {
      changes.push({ path: name, kind: "skipped", reason: after.reason });
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

export async function previewSnapshot(snapshot: FileSnapshot, projectRoot: string): Promise<FileChange[]> {
  if (resolve(projectRoot) !== snapshot.root) throw new Error("Snapshot belongs to a different project");
  return planChanges(snapshot, await scanProject(snapshot.root));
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
        if (now - manifest.createdAt > RETENTION_MS) await rm(path, { recursive: true });
      } catch (error) {
        const stat = await lstat(path);
        if (now - stat.mtimeMs > RETENTION_MS) await rm(path, { recursive: true });
        else if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
  await rm(destination, { recursive: true, force: true });
  return destination;
}

export async function rewindSnapshot(snapshot: FileSnapshot, projectRoot: string): Promise<FileChange[]> {
  if (resolve(projectRoot) !== snapshot.root) throw new Error("Snapshot belongs to a different project");
  const current = await scanProject(snapshot.root);
  const changes = planChanges(snapshot, current);
  for (const change of changes) {
    if (change.kind === "delete") await rm(join(snapshot.root, change.path), { force: true });
  }
  for (const change of changes) {
    if (change.kind !== "rewind") continue;
    const name = change.path;
    const record = snapshot.files[name];
    const destination = await prepareDestination(snapshot.root, name);
    if (record.kind === "symlink") {
      await symlink(record.target, destination);
    } else {
      await copyFile(join(snapshot.directory, "files", name), destination);
      await chmod(destination, record.mode);
    }
  }
  return changes;
}
