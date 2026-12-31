import { spawn, type ChildProcess } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_CHARS = 20_000;
const OUTPUT_GRACE_MS = 1_000;
const TERMINATE_GRACE_MS = 100;
const OUTPUT_OMISSION = "\n[shortened]\n";

export interface CheckResult {
  command: string;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
}

function checkTimeout(): number {
  const value = Number(process.env.BACKSTEP_CHECK_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

function appendOutput(output: string, chunk: string): string {
  const text = `${output}${chunk}`;
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const kept = Math.floor((MAX_OUTPUT_CHARS - OUTPUT_OMISSION.length) / 2);
  return `${text.slice(0, kept)}${OUTPUT_OMISSION}${text.slice(-kept)}`;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): boolean {
  if (!child.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

async function terminate(child: ChildProcess): Promise<void> {
  const signalled = signalGroup(child, "SIGTERM");
  if (signalled) await new Promise((resolve) => setTimeout(resolve, TERMINATE_GRACE_MS));
  signalGroup(child, "SIGKILL");
  child.stdout?.destroy();
  child.stderr?.destroy();
}

export function runCheck(command: string, cwd: string, signal?: AbortSignal): Promise<CheckResult> {
  if (signal?.aborted) {
    return Promise.resolve({ command, exitCode: null, output: "", timedOut: false, aborted: true });
  }
  const timeout = checkTimeout();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    let aborted = false;
    let stopping = false;
    let settled = false;
    let mainExitCode: number | null | undefined;
    let outputTimer: NodeJS.Timeout | undefined;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const append = (chunk: string): void => {
      if (!settled) output = appendOutput(output, chunk);
    };
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(outputTimer);
      signal?.removeEventListener("abort", onAbort);
      if (timedOut) output = `${output}\nCheck timed out after ${timeout} ms.`;
      if (aborted) output = `${output}\nCheck stopped.`;
      resolve({ command, exitCode, output, timedOut, aborted });
    };
    const stop = (wasAborted: boolean): void => {
      if (settled || stopping) return;
      stopping = true;
      aborted = wasAborted;
      timedOut = !wasAborted;
      clearTimeout(outputTimer);
      void terminate(child).then(() => finish(null));
    };
    const onAbort = (): void => stop(true);

    const timer = setTimeout(() => stop(false), timeout);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("error", (error) => {
      output = `${output}\n${error.message}`;
      stop(true);
    });
    child.on("exit", (code) => {
      if (settled || stopping) return;
      mainExitCode = code;
      clearTimeout(timer);
      outputTimer = setTimeout(() => {
        stopping = true;
        void terminate(child).then(() => finish(mainExitCode ?? null));
      }, OUTPUT_GRACE_MS);
    });
    child.on("close", (code) => {
      if (settled || stopping) return;
      stopping = true;
      clearTimeout(outputTimer);
      void terminate(child).then(() => finish(mainExitCode ?? code));
    });
  });
}
