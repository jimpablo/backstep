import type {
  AssistantMessage,
  ExtensionAPI,
  ExtensionCommandContext,
  SessionEntry,
} from "@step-harness/coding-agent";
import { runCheck, type CheckResult } from "./checks.js";
import { restoreSnapshot, type FileSnapshot } from "./snapshots.js";

interface AgentSettledEvent {
  aborted?: boolean;
  failure?: { kind?: string; reason?: string; message?: string };
}

export type AttemptResult =
  | { kind: "passed" }
  | { kind: "failed"; reason: "check" | "stopped" | "crash"; detail: string; restoreError?: string };

interface AttemptOptions {
  hint: string;
  check: string;
  restoreSnapshot: FileSnapshot;
  previousLeaf: string;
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
  try {
    const changes = await restoreSnapshot(snapshot, ctx.cwd);
    const unreadable = changes.filter((change) => change.kind === "skipped" && change.reason === "unreadable");
    if (unreadable.length > 0) {
      errors.push(`unreadable files were not restored: ${unreadable.map((change) => change.path).join(", ")}`);
    }
    const large = changes.filter((change) => change.kind === "skipped" && change.reason === "large");
    if (large.length > 0) {
      errors.push(`files over 20 MB were not restored: ${large.map((change) => change.path).join(", ")}`);
    }
  } catch (error) {
    errors.push(`file restoration failed: ${String(error)}`);
  }
  return errors.length > 0 ? errors.join("; ") : undefined;
}

export function createAttemptRunner(pi: ExtensionAPI) {
  let settledWaiter: ((event: AgentSettledEvent) => void) | undefined;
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
    const fail = async (reason: "check" | "stopped" | "crash", detail: string): Promise<AttemptResult> => {
      const restoreError = await restoreState(ctx, options.restoreSnapshot, options.previousLeaf);
      return { kind: "failed", reason, detail, restoreError };
    };
    let startupTimer: NodeJS.Timeout | undefined;
    const settled = new Promise<AgentSettledEvent | { startupTimedOut: true }>((resolve) => {
      settledWaiter = resolve;
      const configured = Number(process.env.BACKSTEP_AGENT_START_TIMEOUT_MS ?? 5_000);
      const timeout = Number.isFinite(configured) && configured > 0 ? configured : 5_000;
      const watch = (): void => {
        startupTimer = setTimeout(() => {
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
      return fail("crash", `Backstep could not start the Attempt: ${String(error)}`);
    }

    const event = await settled;
    clearTimeout(startupTimer);
    if ("startupTimedOut" in event) {
      return fail("crash", "The Agent did not start after the Rewind.");
    }
    const assistant = lastAssistant(ctx);
    if (event.aborted || assistant?.stopReason === "aborted") {
      return fail("stopped", "Backstep stopped during the Attempt.");
    }
    if (event.failure || assistant?.stopReason === "error") {
      const detail = event.failure?.message ?? assistant?.errorMessage ?? "The Agent failed during the Attempt.";
      return fail("crash", detail);
    }

    let check: CheckResult;
    try {
      check = await runCheck(options.check, ctx.cwd, ctx.signal);
    } catch (error) {
      return fail("crash", `Backstep could not run the Check: ${String(error)}`);
    }
    if (check.aborted) return fail("stopped", "Backstep stopped during the Attempt Check.");
    if (check.exitCode === 0 && !check.timedOut) return { kind: "passed" };

    return fail("check", check.timedOut ? "Check timed out." : `Check failed with exit code ${check.exitCode ?? "unknown"}.`);
  };
}
