import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, opendir, readFile, readdir, readlink, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 20_000;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CAPTURE_LOCK = ".capture.lock";
const CAPTURE_LOCK_STALE_MS = 60_000;
const CAPTURE_LOCK_WAIT_MS = 5 * 60_000;
const DEPENDENCY_DIRECTORIES = new Set([
  "node_modules", "bower_components", "vendor", ".venv", "venv", ".tox",
  ".yarn", ".pnpm-store", "__pycache__",
]);

export type SkipReason = "git" | "dependency" | "large" | "unreadable";

export class SnapshotLimitError extends Error {
  readonly code = "BACKSTEP_SNAPSHOT_LIMIT";

  constructor(readonly limit: "files" | "bytes", readonly observed: number) {
    super(`Backstep snapshot limit exceeded: ${observed} ${limit}`);
    this.name = "SnapshotLimitError";
  }
}

export class SkippedPathConflictError extends Error {
  readonly code = "BACKSTEP_SKIPPED_PATH_CONFLICT";

  constructor(readonly mutationPath: string, readonly skippedPath: string, readonly reason: SkipReason) {
    super(`Backstep could not rewind project files: changing ${mutationPath} would affect skipped data at ${skippedPath} (${reason}). Nothing changed.`);
    this.name = "SkippedPathConflictError";
  }
}

export class InvalidSnapshotError extends Error {
  readonly code = "BACKSTEP_INVALID_SNAPSHOT";

  constructor(detail: string) {
    super(`Backstep snapshot record is damaged: ${detail}`);
    this.name = "InvalidSnapshotError";
  }
}

interface CaptureLock {
  release(): Promise<void>;
}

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
  directories?: Record<string, true>;
}

export interface FileChange {
  path: string;
  kind: "rewind" | "delete" | "skipped";
  reason?: SkipReason;
}

interface ScanResult {
  files: Record<string, FileRecord>;
  skipped: Record<string, SkippedPath>;
  directories: Record<string, true>;
}

function isUnavailablePathError(error: unknown): boolean {
  return ["EACCES", "EPERM", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function removeStaleCaptureLock(lockPath: string): Promise<boolean> {
  const ownerPath = join(lockPath, "owner.json");
  let stat;
  try {
    stat = await lstat(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  let contents: string | undefined;
  try {
    contents = await readFile(ownerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (contents === undefined) {
    if (Date.now() - stat.mtimeMs < CAPTURE_LOCK_STALE_MS) return false;
    try {
      await rmdir(lockPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") return false;
      throw error;
    }
  }

  let owner: { pid?: unknown } | undefined;
  try {
    owner = JSON.parse(contents) as { pid?: unknown };
  } catch {
    owner = undefined;
  }
  if (typeof owner?.pid === "number" && isProcessRunning(owner.pid)) return false;

  const quarantined = join(lockPath, `.owner-${process.pid}-${randomUUID()}.stale`);
  try {
    await rename(ownerPath, quarantined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  try {
    owner = JSON.parse(await readFile(quarantined, "utf8")) as { pid?: unknown };
  } catch {
    owner = undefined;
  }
  if (typeof owner?.pid === "number" && isProcessRunning(owner.pid)) {
    await rename(quarantined, ownerPath);
    return false;
  }
  await rm(quarantined, { force: true });
  try {
    await rmdir(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") return false;
    throw error;
  }
}

async function tryAcquireCaptureLock(directory: string): Promise<CaptureLock | undefined> {
  const lockPath = join(directory, CAPTURE_LOCK);
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      try {
        await writeFile(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, token }), {
          mode: 0o600,
          flag: "wx",
        });
      } catch (error) {
        await rm(join(lockPath, "owner.json"), { force: true });
        await rmdir(lockPath).catch(() => undefined);
        throw error;
      }
      return {
        release: async () => {
          const ownerPath = join(lockPath, "owner.json");
          const released = join(lockPath, `.owner-${process.pid}-${randomUUID()}.released`);
          try {
            await rename(ownerPath, released);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
          }
          try {
            const current = JSON.parse(await readFile(released, "utf8")) as { token?: string };
            if (current.token !== token) {
              await rename(released, ownerPath);
              return;
            }
            await rm(released, { force: true });
            await rmdir(lockPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!await removeStaleCaptureLock(lockPath)) return undefined;
    }
  }
  return undefined;
}

async function acquireCaptureLock(directory: string): Promise<CaptureLock> {
  const deadline = Date.now() + CAPTURE_LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    const lock = await tryAcquireCaptureLock(directory);
    if (lock) return lock;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Backstep timed out waiting for another snapshot capture to finish");
}

interface ScanOptions {
  enforceLimits?: boolean;
  includeLarge?: boolean;
}

async function scanProject(root: string, options: ScanOptions = {}): Promise<ScanResult> {
  const enforceLimits = options.enforceLimits ?? true;
  const includeLarge = options.includeLarge ?? false;
  const files: Record<string, FileRecord> = Object.create(null);
  const skipped: Record<string, SkippedPath> = Object.create(null);
  const directories: Record<string, true> = Object.create(null);
  let fileCount = 0;
  let totalBytes = 0;

  function checkFile(size: number): void {
    if (!enforceLimits) return;
    if (fileCount + 1 > MAX_FILES) throw new SnapshotLimitError("files", fileCount + 1);
    if (totalBytes + size > MAX_TOTAL_BYTES) throw new SnapshotLimitError("bytes", totalBytes + size);
  }

  function countFile(size: number): void {
    if (!enforceLimits) return;
    fileCount++;
    totalBytes += size;
  }

  function skipUnavailablePath(name: string, error: unknown): void {
    if (!isUnavailablePathError(error)) throw error;
    skipped[name] = { reason: "unreadable" };
  }

  async function walk(directory: string): Promise<void> {
    const directoryHandle = await opendir(directory);
    for await (const entry of directoryHandle) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split(sep).join("/");
      let stat;
      try {
        stat = await lstat(path);
      } catch (error) {
        skipUnavailablePath(name, error);
        continue;
      }
      if (entry.name === ".git") {
        skipped[name] = { reason: "git", size: stat.size, mtimeMs: stat.mtimeMs };
      } else if (entry.isSymbolicLink()) {
        checkFile(0);
        try {
          files[name] = { kind: "symlink", target: await readlink(path) };
          countFile(0);
        } catch (error) {
          skipUnavailablePath(name, error);
        }
      } else if (entry.isDirectory()) {
        if (DEPENDENCY_DIRECTORIES.has(entry.name)) {
          skipped[name] = { reason: "dependency", size: stat.size, mtimeMs: stat.mtimeMs };
        } else {
          try {
            await walk(path);
            directories[name] = true;
          } catch (error) {
            skipUnavailablePath(name, error);
          }
        }
      } else if (entry.isFile()) {
        if (stat.size > MAX_FILE_BYTES && !includeLarge) {
          skipped[name] = { reason: "large", size: stat.size, mtimeMs: stat.mtimeMs };
        } else {
          checkFile(stat.size);
          try {
            const content = await readFile(path);
            files[name] = {
              kind: "file",
              hash: createHash("sha256").update(content).digest("hex"),
              size: stat.size,
              mode: stat.mode & 0o777,
            };
            countFile(stat.size);
          } catch (error) {
            skipUnavailablePath(name, error);
          }
        }
      }
    }
  }

  await walk(root);
  return { files, skipped, directories };
}

function sameFile(left: FileRecord | undefined, right: FileRecord | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === "symlink" && right.kind === "symlink") return left.target === right.target;
  return left.kind === "file" && right.kind === "file"
    && left.hash === right.hash && left.mode === right.mode;
}

export interface ProjectFileChanges {
  deleted: string[];
  changed: string[];
  added: string[];
}

export interface ProjectFileScan {
  files: FileSnapshot["files"];
  skipped: FileSnapshot["skipped"];
}

function sameSkipped(
  left: FileSnapshot["skipped"][string] | undefined,
  right: FileSnapshot["skipped"][string] | undefined,
): boolean {
  return left?.reason === right?.reason && left?.size === right?.size && left?.mtimeMs === right?.mtimeMs;
}

export function projectFileChanges(
  before: FileSnapshot,
  after: ProjectFileScan,
): ProjectFileChanges | undefined {
  for (const [name, skipped] of Object.entries(after.skipped)) {
    if (skipped.reason !== "large" && skipped.reason !== "unreadable") continue;
    if (!sameSkipped(before.skipped[name], skipped)) return undefined;
  }
  for (const name of Object.keys(before.skipped)) {
    const skipped = before.skipped[name];
    if (skipped.reason !== "large" && skipped.reason !== "unreadable") continue;
    if (Object.keys(after.files).some((file) => isCoveredBySkippedPath({ [name]: skipped }, file))) return undefined;
  }
  const deleted = Object.keys(before.files).filter((name) => !after.files[name]).sort((a, b) => a.localeCompare(b));
  const added = Object.keys(after.files).filter((name) => !before.files[name]).sort((a, b) => a.localeCompare(b));
  const changed = Object.keys(before.files)
    .filter((name) => after.files[name] && !sameFile(before.files[name], after.files[name]))
    .sort((a, b) => a.localeCompare(b));
  return { deleted, changed, added };
}

export async function scanProjectFiles(projectRoot: string): Promise<ProjectFileScan> {
  const scan = await scanProject(resolve(projectRoot));
  return { files: scan.files, skipped: scan.skipped };
}

function isCoveredBySkippedPath(skipped: Record<string, SkippedPath>, name: string): boolean {
  let current = name;
  while (true) {
    if (Object.hasOwn(skipped, current)) return true;
    const separator = current.lastIndexOf("/");
    if (separator === -1) return false;
    current = current.slice(0, separator);
  }
}

function storedObject(snapshot: FileSnapshot, record: RegularFileRecord): string {
  return join(dirname(snapshot.directory), "objects", record.hash);
}

async function hashFile(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function storeObject(source: string, object: string, expectedHash: string): Promise<void> {
  await mkdir(dirname(object), { recursive: true, mode: 0o700 });
  try {
    if (await hashFile(object) === expectedHash) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = join(dirname(object), `.object-${process.pid}-${randomUUID()}.tmp`);
  try {
    await copyFile(source, temporary);
    await chmod(temporary, 0o600);
    if (await hashFile(temporary) !== expectedHash) {
      throw new InvalidSnapshotError("file content changed while it was being stored");
    }
    await rename(temporary, object);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function copyStoredFile(
  snapshot: FileSnapshot,
  name: string,
  record: RegularFileRecord,
  destination: string,
): Promise<void> {
  const object = storedObject(snapshot, record);
  try {
    if (await hashFile(object) !== record.hash) {
      throw new InvalidSnapshotError(`shared object for ${name} failed its hash check`);
    }
    await copyFile(object, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const legacy = join(snapshot.directory, "files", name);
    if (await hashFile(legacy) !== record.hash) {
      throw new InvalidSnapshotError(`stored file for ${name} failed its hash check`);
    }
    await copyFile(legacy, destination);
  }
}

function snapshotDirectory(snapshotRoot: string, key: string): string {
  return join(snapshotRoot, `step-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`);
}

function containsPath(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function snapshotBases(): string[] {
  return [
    join(homedir(), ".local", "share", "backstep", "snapshots"),
    join(tmpdir(), `backstep-${process.getuid?.() ?? "user"}`, "snapshots"),
  ];
}

export function snapshotBase(projectRoot: string): string {
  const root = resolve(projectRoot);
  const base = snapshotBases().find((candidate) => !containsPath(root, candidate));
  if (!base) throw new Error("Backstep could not find a snapshot location outside the project");
  return base;
}

export async function pruneAllSnapshots(bases = snapshotBases(), now = Date.now()): Promise<void> {
  for (const base of new Set(bases)) await pruneSnapshots(base, now);
}

export function snapshotRoot(projectRoot: string, sessionId: string): string {
  const project = createHash("sha256").update(resolve(projectRoot)).digest("hex").slice(0, 24);
  return join(snapshotBase(projectRoot), project, sessionId);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRelativePath(name: string): boolean {
  return name.length > 0 && !isAbsolute(name)
    && name.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isFileSnapshot(value: unknown, directory: string, projectRoot: string): value is FileSnapshot {
  if (!isObject(value) || value.version !== 1 || value.directory !== directory
    || value.root !== resolve(projectRoot) || typeof value.id !== "string"
    || typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt) || value.createdAt < 0
    || !isObject(value.files) || !isObject(value.skipped)) {
    return false;
  }
  for (const [name, record] of Object.entries(value.files)) {
    if (!isSafeRelativePath(name) || !isObject(record)) return false;
    if (record.kind === "symlink") {
      if (typeof record.target !== "string") return false;
    } else if (record.kind === "file") {
      if (typeof record.hash !== "string" || !/^[a-f0-9]{64}$/.test(record.hash)
        || typeof record.size !== "number" || !Number.isInteger(record.size)
        || record.size < 0 || record.size > MAX_FILE_BYTES
        || typeof record.mode !== "number" || !Number.isInteger(record.mode)
        || record.mode < 0 || record.mode > 0o777) return false;
    } else {
      return false;
    }
  }
  for (const [name, skipped] of Object.entries(value.skipped)) {
    if (!isSafeRelativePath(name) || !isObject(skipped)
      || !["git", "dependency", "large", "unreadable"].includes(String(skipped.reason))) return false;
    if (skipped.size !== undefined && (typeof skipped.size !== "number"
      || !Number.isFinite(skipped.size) || skipped.size < 0)) return false;
    if (skipped.mtimeMs !== undefined && (typeof skipped.mtimeMs !== "number"
      || !Number.isFinite(skipped.mtimeMs) || skipped.mtimeMs < 0)) return false;
  }
  if (value.directories !== undefined) {
    if (!isObject(value.directories)) return false;
    for (const [name, record] of Object.entries(value.directories)) {
      if (!isSafeRelativePath(name) || record !== true) return false;
    }
  }
  return value.id === basename(directory);
}

export async function loadSnapshot(snapshotRoot: string, key: string, projectRoot: string): Promise<FileSnapshot> {
  const directory = snapshotDirectory(snapshotRoot, key);
  let contents: string;
  try {
    contents = await readFile(join(directory, "manifest.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw new InvalidSnapshotError(String(error));
  }
  let snapshot: unknown;
  try {
    snapshot = JSON.parse(contents);
  } catch {
    throw new InvalidSnapshotError("manifest.json is not valid JSON");
  }
  if (!isFileSnapshot(snapshot, directory, projectRoot)) {
    throw new InvalidSnapshotError("manifest.json has an invalid shape or project root");
  }
  snapshot.files = Object.assign(Object.create(null), snapshot.files);
  snapshot.skipped = Object.assign(Object.create(null), snapshot.skipped);
  if (snapshot.directories) snapshot.directories = Object.assign(Object.create(null), snapshot.directories);
  return snapshot;
}

export async function captureSnapshot(
  projectRoot: string,
  snapshotRoot: string,
  key?: string,
  options: { enforceLimits?: boolean; includeLarge?: boolean } = {},
): Promise<FileSnapshot> {
  const root = resolve(projectRoot);
  await mkdir(snapshotRoot, { recursive: true, mode: 0o700 });
  await chmod(snapshotRoot, 0o700);
  const lock = await acquireCaptureLock(snapshotRoot);
  try {
    return await captureSnapshotUnlocked(root, snapshotRoot, key, options);
  } finally {
    await lock.release();
  }
}

async function captureSnapshotUnlocked(
  root: string,
  snapshotRoot: string,
  key?: string,
  options: { enforceLimits?: boolean; includeLarge?: boolean } = {},
): Promise<FileSnapshot> {
  if (key) {
    try {
      return await loadSnapshot(snapshotRoot, key, root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof InvalidSnapshotError)) throw error;
    }
  }
  const snapshot = await scanProject(root, { enforceLimits: options.enforceLimits, includeLarge: options.includeLarge });
  const directory = key
    ? snapshotDirectory(snapshotRoot, key)
    : await mkdtemp(join(snapshotRoot, "step-"));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await rm(join(directory, "files"), { recursive: true, force: true });
  const result: FileSnapshot = {
    version: 1,
    id: basename(directory),
    root,
    createdAt: Date.now(),
    directory,
    files: Object.create(null),
    skipped: snapshot.skipped,
    directories: snapshot.directories,
  };

  for (const [name, record] of Object.entries(snapshot.files)) {
    const stored = join(directory, "files", name);
    await mkdir(dirname(stored), { recursive: true, mode: 0o700 });
    if (record.kind === "symlink") {
      await symlink(record.target, stored);
    } else {
      try {
        await storeObject(join(root, name), join(snapshotRoot, "objects", record.hash), record.hash);
      } catch (error) {
        if (!isUnavailablePathError(error)) throw error;
        snapshot.skipped[name] = { reason: "unreadable" };
        continue;
      }
    }
    result.files[name] = record;
  }
  const manifest = join(directory, "manifest.json");
  try {
    if ((await lstat(manifest)).isDirectory()) await rm(manifest, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = join(directory, `.manifest-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(result), { mode: 0o600, flag: "wx" });
    await rename(temporary, manifest);
  } finally {
    await rm(temporary, { force: true });
  }
  return result;
}

function planChanges(
  snapshot: FileSnapshot,
  current: ScanResult,
  options: { restore?: boolean } = {},
): FileChange[] {
  const changes: FileChange[] = [];
  for (const [name, record] of Object.entries(snapshot.files)) {
    if (current.skipped[name]?.reason === "unreadable") {
      changes.push({ path: name, kind: "skipped", reason: "unreadable" });
    } else if (options.restore && current.skipped[name]?.reason === "large") {
      changes.push({ path: name, kind: "rewind" });
    } else if (!sameFile(current.files[name], record)) {
      changes.push({ path: name, kind: "rewind" });
    }
  }
  for (const name of Object.keys(current.files)) {
    if (!snapshot.files[name] && !isCoveredBySkippedPath(snapshot.skipped, name)) {
      changes.push({ path: name, kind: "delete" });
    }
  }
  for (const [name, before] of Object.entries(snapshot.skipped)) {
    const after = current.skipped[name];
    if (before.reason === "large" && after?.reason === "large"
      && before.size === after.size && before.mtimeMs === after.mtimeMs) continue;
    changes.push({ path: name, kind: "skipped", reason: current.skipped[name]?.reason ?? before.reason });
  }
  for (const [name, after] of Object.entries(current.skipped)) {
    if (!snapshot.skipped[name] && !snapshot.files[name]) {
      changes.push({
        path: name,
        kind: "skipped",
        reason: after.reason,
      });
    }
  }
  for (const change of changes) {
    if (change.kind === "skipped") continue;
    for (const [skippedPath, skipped] of Object.entries(current.skipped)) {
      const samePath = change.path === skippedPath;
      const nested = change.path.startsWith(`${skippedPath}/`) || skippedPath.startsWith(`${change.path}/`);
      if (samePath || nested) {
        if (options.restore && samePath && skipped.reason === "large" && snapshot.files[change.path]) continue;
        throw new SkippedPathConflictError(change.path, skippedPath, skipped.reason);
      }
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

export async function previewSnapshot(snapshot: FileSnapshot, projectRoot: string): Promise<FileChange[]> {
  if (resolve(projectRoot) !== snapshot.root) throw new Error("Snapshot belongs to a different project");
  return planChanges(snapshot, await scanProject(snapshot.root));
}

async function pruneObjects(objects: string): Promise<void> {
  const referenced = new Set<string>();
  let sessionEntries;
  try {
    sessionEntries = await readdir(dirname(objects), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of sessionEntries) {
    if (!entry.isDirectory() || !entry.name.startsWith("step-")) continue;
    try {
      const manifest = JSON.parse(await readFile(join(dirname(objects), entry.name, "manifest.json"), "utf8")) as Partial<FileSnapshot>;
      for (const record of Object.values(manifest.files ?? {})) {
        if (record.kind === "file") referenced.add(record.hash);
      }
    } catch {
      // Damaged and incomplete records do not keep shared objects alive.
    }
  }
  let objectEntries;
  try {
    objectEntries = await readdir(objects);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of objectEntries) {
    if (!referenced.has(name)) await rm(join(objects, name), { recursive: true, force: true });
  }
}

export async function pruneSnapshots(snapshotRoot: string, now = Date.now()): Promise<void> {
  async function walk(directory: string): Promise<void> {
    const lock = await tryAcquireCaptureLock(directory);
    if (!lock) return;
    try {
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      const objectDirectories: string[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === CAPTURE_LOCK) continue;
        const path = join(directory, entry.name);
        if (entry.name === "objects") {
          objectDirectories.push(path);
          continue;
        }
        if (!entry.name.startsWith("step-")) {
          await walk(path);
          continue;
        }
        let contents: string;
        try {
          contents = await readFile(join(path, "manifest.json"), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            const stat = await lstat(path);
            if (now - stat.mtimeMs > RETENTION_MS) await rm(path, { recursive: true });
            continue;
          }
          throw error;
        }
        try {
          const manifest = JSON.parse(contents) as Partial<FileSnapshot>;
          if (typeof manifest.createdAt !== "number") throw new Error("Invalid createdAt");
          if (now - manifest.createdAt > RETENTION_MS) await rm(path, { recursive: true });
        } catch {
          await rm(path, { recursive: true, force: true });
        }
      }
      for (const objects of objectDirectories) await pruneObjects(objects);
    } finally {
      await lock.release();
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
        await mkdir(directory);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(directory);
    }
  }
  const destination = join(root, name);
  await rm(destination, { recursive: true, force: true });
  return destination;
}

async function applySnapshot(
  snapshot: FileSnapshot,
  changes: FileChange[],
  currentDirectories: Record<string, true>,
): Promise<void> {
  for (const change of changes) {
    if (change.kind === "delete") await rm(join(snapshot.root, change.path), { force: true });
  }
  if (snapshot.directories) {
    for (const name of Object.keys(snapshot.directories).sort((a, b) => a.split("/").length - b.split("/").length)) {
      await mkdir(join(snapshot.root, name), { recursive: true });
    }
  }
  for (const change of changes) {
    if (change.kind !== "rewind") continue;
    const name = change.path;
    const record = snapshot.files[name];
    const destination = await prepareDestination(snapshot.root, name);
    if (record.kind === "symlink") {
      await symlink(record.target, destination);
    } else {
      await copyStoredFile(snapshot, name, record, destination);
      await chmod(destination, record.mode);
    }
  }
  if (!snapshot.directories) return;
  const newDirectories = Object.keys(currentDirectories)
    .filter((name) => !snapshot.directories?.[name])
    .sort((a, b) => b.split("/").length - a.split("/").length);
  for (const name of newDirectories) {
    try {
      await rmdir(join(snapshot.root, name));
    } catch (error) {
      if (["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
      throw error;
    }
  }
}

export async function rewindSnapshot(
  snapshot: FileSnapshot,
  projectRoot: string,
  options: { restore?: boolean } = {},
): Promise<FileChange[]> {
  if (resolve(projectRoot) !== snapshot.root) throw new Error("Snapshot belongs to a different project");
  const recoveryRoot = await mkdtemp(join(tmpdir(), "backstep-rewind-"));
  let keepRecovery = false;
  try {
    const scanOptions = { enforceLimits: !options.restore };
    const recovery = await captureSnapshot(snapshot.root, recoveryRoot, undefined, {
      ...scanOptions,
      includeLarge: options.restore,
    });
    const current = await scanProject(snapshot.root, scanOptions);
    const changes = planChanges(snapshot, current, { restore: options.restore });
    try {
      await applySnapshot(snapshot, changes, current.directories);
    } catch (error) {
      try {
        const recoveryCurrent = await scanProject(snapshot.root, {
          ...scanOptions,
          includeLarge: options.restore,
        });
        await applySnapshot(recovery, planChanges(recovery, recoveryCurrent), recoveryCurrent.directories);
      } catch (recoveryError) {
        keepRecovery = true;
        throw new AggregateError(
          [error, recoveryError],
          `Backstep could not rewind project files (${String(error)}); restoring the current files also failed (${String(recoveryError)}). Recovery kept at ${recoveryRoot}`,
        );
      }
      throw error;
    }
    return changes;
  } catch (error) {
    if (options.restore) {
      throw new Error(`${String(error)}. Snapshot kept at ${snapshot.directory}`, { cause: error });
    }
    throw error;
  } finally {
    if (!keepRecovery) await rm(recoveryRoot, { recursive: true, force: true });
  }
}

export async function restoreSnapshot(snapshot: FileSnapshot, projectRoot: string): Promise<FileChange[]> {
  return rewindSnapshot(snapshot, projectRoot, { restore: true });
}
