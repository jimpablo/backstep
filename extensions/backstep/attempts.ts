import type {
  AssistantMessage,
  ExtensionAPI,
  ExtensionCommandContext,
  SessionEntry,
} from "@step-harness/coding-agent";
import { runCheck, type CheckResult } from "./checks.js";
import { restoreSnapshot, type FileChange, type FileSnapshot } from "./snapshots.js";
import { collectSteps, conversationText } from "./steps.js";

interface AgentSettledEvent {
  aborted?: boolean;
  failure?: { kind?: string; reason?: string; message?: string };
}

export type AttemptResult =
  | { kind: "passed"; actions: string; checkOutput: string }
  | {
      kind: "failed";
      reason: "check" | "stopped" | "crash";
      detail: string;
      actions: string;
      checkOutput?: string;
    };

interface AttemptOptions {
  hint: string;
  check: string;
  signal?: AbortSignal;
}

function lastAssistant(ctx: ExtensionCommandContext): AssistantMessage | undefined {
  const entries: SessionEntry[] = ctx.sessionManager.getBranch();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message?.role === "assistant") {
      return entry.message as AssistantMessage;
    }
  }
  return undefined;
}

export async function restoreState(
  ctx: ExtensionCommandContext,
  snapshot: FileSnapshot,
  previousLeaf: string,
): Promise<string | undefined> {
  const errors: string[] = [];
  try {
    const navigation = await ctx.navigateTree(previousLeaf);
    if (navigation.cancelled) errors.push("conversation could not be restored: tree navigation was cancelled");
    else ctx.ui.setEditorText("");
  } catch (error) {
    errors.push(`conversation could not be restored: ${String(error)}`);
  }
  const files = await restoreFiles(ctx, snapshot);
  if (files.error) errors.push(files.error);
  if (files.skipped) errors.push(files.skipped);
  return errors.length > 0 ? errors.join("; ") : undefined;
}

export interface FileRestoreResult {
  error?: string;
  skipped?: string;
  changes: FileChange[];
}

export async function restoreFiles(
  ctx: ExtensionCommandContext,
  snapshot: FileSnapshot,
): Promise<FileRestoreResult> {
  const skipped: string[] = [];
  try {
    const changes = await restoreSnapshot(snapshot, ctx.cwd);
    const unreadable = changes.filter((change) => change.kind === "skipped" && change.reason === "unreadable");
    if (unreadable.length > 0) {
      skipped.push(`unreadable files were not restored: ${unreadable.map((change) => change.path).join(", ")}`);
    }
    const large = changes.filter((change) => change.kind === "skipped" && change.reason === "large");
    if (large.length > 0) {
      skipped.push(`files over 20 MB were not restored: ${large.map((change) => change.path).join(", ")}`);
    }
    return { skipped: skipped.join("; ") || undefined, changes };
  } catch (error) {
    return { error: `file restoration failed: ${String(error)}`, changes: [] };
  }
}

export function createAttemptRunner(pi: ExtensionAPI) {
  type SettledEvent = AgentSettledEvent | { startupTimedOut: true } | { stopped: true };
  let settledWaiter: ((event: SettledEvent) => void) | undefined;
  let agentStarted = false;

  pi.on("agent_start", () => {
    agentStarted = true;
  });

  pi.on("agent_settled", (event) => {
    const waiter = settledWaiter;
    settledWaiter = undefined;
    waiter?.(event as AgentSettledEvent);
  });

  return async function runAttempt(
    ctx: ExtensionCommandContext,
    options: AttemptOptions,
  ): Promise<AttemptResult> {
    agentStarted = false;
    const baseline = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
    const actions = (): string => {
      const entries = ctx.sessionManager.getBranch()
        .filter((entry) => !baseline.has(entry.id) && entry.message?.role !== "user");
      return conversationText(entries, collectSteps(entries), false, "Action");
    };
    const fail = (reason: "check" | "stopped" | "crash", detail: string, checkOutput?: string): AttemptResult => ({
      kind: "failed",
      reason,
      detail,
      actions: actions(),
      checkOutput,
    });
    if (options.signal?.aborted) return fail("stopped", "Backstep stopped before the Attempt.");
    let startupTimer: NodeJS.Timeout | undefined;
    let removeAbortListener: (() => void) | undefined;
    let stopRequested = false;
    const settled = new Promise<SettledEvent>((resolve) => {
      settledWaiter = resolve;
      const onAbort = (): void => {
        stopRequested = true;
        ctx.abort();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
      const configured = Number(process.env.BACKSTEP_AGENT_START_TIMEOUT_MS ?? 5_000);
      const timeout = Number.isFinite(configured) && configured > 0 ? configured : 5_000;
      const watch = (): void => {
        startupTimer = setTimeout(() => {
          if (stopRequested && !agentStarted && ctx.isIdle()) {
            settledWaiter = undefined;
            resolve({ stopped: true });
            return;
          }
          if (agentStarted) return;
          if (ctx.isIdle()) {
            settledWaiter = undefined;
            resolve({ startupTimedOut: true });
          } else {
            watch();
          }
        }, timeout);
      };
      watch();
    });

    try {
      pi.sendUserMessage(options.hint, { source: "extension" });
    } catch (error) {
      settledWaiter = undefined;
      clearTimeout(startupTimer);
      removeAbortListener?.();
      return fail("crash", `Backstep could not start the Attempt: ${String(error)}`);
    }

    const event = await settled;
    clearTimeout(startupTimer);
    removeAbortListener?.();
    if ("stopped" in event || stopRequested) {
      return fail("stopped", "Backstep stopped during the Attempt.");
    }
    if ("startupTimedOut" in event) {
      return fail("crash", "The Agent did not start after the Rewind.");
    }
    const assistant = lastAssistant(ctx);
    if (event.aborted || assistant?.stopReason === "aborted") {
      return fail("stopped", "Backstep stopped during the Attempt.");
    }
    if (event.failure || assistant?.stopReason === "error") {
      const detail = assistant?.errorMessage ?? event.failure?.message ?? "The Agent failed during the Attempt.";
      return fail("crash", detail);
    }

    let check: CheckResult;
    try {
      check = await runCheck(options.check, ctx.cwd, options.signal);
    } catch (error) {
      return fail("crash", `Backstep could not run the Check: ${String(error)}`);
    }
    const checkOutput = `${check.command}\n${check.output}`.trim();
    if (check.aborted) return fail("stopped", "Backstep stopped during the Attempt Check.", checkOutput);
    if (check.exitCode === 0 && !check.timedOut) return { kind: "passed", actions: actions(), checkOutput };

    return fail(
      "check",
      check.timedOut ? "Check timed out." : `Check failed with exit code ${check.exitCode ?? "unknown"}.`,
      checkOutput,
    );
  };
}
