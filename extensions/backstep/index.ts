import type { ExtensionAPI, SessionEntry, ToolCall } from "@step-harness/coding-agent";
import {
  captureSnapshot,
  InvalidSnapshotError,
  loadSnapshot,
  previewSnapshot,
  pruneAllSnapshots,
  rewindSnapshot,
  snapshotBase,
  snapshotRoot,
  SkippedPathConflictError,
  SnapshotLimitError,
  type FileChange,
  type FileSnapshot,
  type SkipReason,
} from "./snapshots.js";

const HINT = "Backstep rewound the conversation and project files to just before the Step you chose. Continue from here without repeating the dropped work.";

interface Step {
  parentId: string;
  label: string;
  command: boolean;
  snapshot?: FileSnapshot;
}

function assistantParent(entries: SessionEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message?.role === "assistant") return entry.parentId ?? undefined;
  }
  return undefined;
}

function isCommandTool(toolName: string): boolean {
  return toolName === "run_command" || toolName === "bash" || toolName === "powershell";
}

function describeChange(change: FileChange): string {
  if (change.kind === "skipped") return `Skipped (not restored): ${change.path} (${change.reason})`;
  return `${change.kind === "delete" ? "Delete" : "Rewind"}: ${change.path}`;
}

function previewMessage(changes: FileChange[], commandsDropped: boolean): string {
  const fileChanges = changes.filter((change) => change.kind !== "skipped");
  const skipped = changes.filter((change) => change.kind === "skipped");
  const lines = fileChanges.slice(0, 20).map(describeChange);
  if (fileChanges.length > 20) {
    lines.push(`... and ${fileChanges.length - 20} more file${fileChanges.length - 20 === 1 ? "" : "s"} would change.`);
  }
  if (fileChanges.length === 0) lines.push("No project files would change.");

  const dependencies = skipped.filter((change) => change.reason === "dependency");
  for (const change of dependencies) lines.push(`Dependency folder: ${change.path} (not restored)`);

  const git = skipped.filter((change) => change.reason === "git");
  if (git.length > 0) lines.push(`Git's own data: ${git.map((change) => change.path).join(", ")} (not restored)`);

  const otherSkipped = skipped.filter((change) => change.reason !== "dependency" && change.reason !== "git");
  for (const change of otherSkipped.slice(0, 20)) lines.push(describeChange(change));
  if (otherSkipped.length > 20) lines.push(`... and ${otherSkipped.length - 20} more skipped paths.`);

  if (commandsDropped) {
    lines.push("", "Warning: effects outside the project stay when the dropped Steps ran commands.");
  }
  return lines.join("\n");
}

const SKIP_LABELS: Record<SkipReason, string> = {
  git: "Git's own data",
  dependency: "dependency folder",
  large: "single file over 20 MB",
  unreadable: "file that could not be read",
};

function skippedNotice(changes: FileChange[]): string | undefined {
  const skipped = changes.filter((change) => change.kind === "skipped");
  if (skipped.length === 0) return undefined;
  const details = skipped.slice(0, 5).map((change) => `${change.path} (${SKIP_LABELS[change.reason!]})`);
  const more = skipped.length > 5 ? `; ${skipped.length - 5} more` : "";
  return `Skipped paths were not restored: ${details.join(", ")}${more}.`;
}

function toolSummary(toolCall: ToolCall): string {
  const args = toolCall.arguments;
  const value = typeof args.command === "string"
    ? args.command
    : typeof args.path === "string"
      ? args.path
      : JSON.stringify(args);
  const summary = value.replace(/\s+/g, " ").trim();
  return summary.length > 70 ? `${summary.slice(0, 67)}...` : summary;
}

function snapshotLimitMessage(error: SnapshotLimitError): string {
  const limit = error.limit === "files" ? "20,000-file" : "1 GB";
  return `Backstep snapshot limit: the project exceeds the ${limit} limit. File snapshots are unavailable until the project is smaller.`;
}

function collectSteps(entries: SessionEntry[]): Step[] {
  const steps: Step[] = [];

  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const message = entry.message;
    const toolCalls = message.content.filter((part): part is ToolCall => part.type === "toolCall");
    for (const toolCall of toolCalls) {
      if (!entry.parentId) continue;
      steps.push({
        parentId: entry.parentId,
        label: `Step ${steps.length + 1}: ${toolCall.name} — ${toolSummary(toolCall)}`,
        command: isCommandTool(toolCall.name),
      });
    }
  }

  return steps;
}

export default function backstep(pi: ExtensionAPI): void {
  const snapshots = new Map<string, FileSnapshot>();
  const unavailableSnapshotParents = new Set<string>();
  let limitNoticeShown = false;

  pi.on("session_start", async (_event, ctx) => {
    snapshots.clear();
    unavailableSnapshotParents.clear();
    limitNoticeShown = false;
    try {
      await pruneAllSnapshots();
    } catch (error) {
      ctx.ui.notify(`Backstep could not remove expired file snapshots: ${String(error)}`, "warning");
    }
  });

  pi.on("tool_call", async (_event, ctx) => {
    const parentId = assistantParent(ctx.sessionManager.getBranch());
    if (!parentId || snapshots.has(parentId) || unavailableSnapshotParents.has(parentId)) return;
    try {
      snapshots.set(parentId, await captureSnapshot(
        ctx.cwd,
        snapshotRoot(ctx.cwd, ctx.sessionManager.getSessionId()),
        parentId,
      ));
    } catch (error) {
      unavailableSnapshotParents.add(parentId);
      if (error instanceof SnapshotLimitError && !limitNoticeShown) {
        limitNoticeShown = true;
        ctx.ui.notify(snapshotLimitMessage(error), "warning");
      } else if (!(error instanceof SnapshotLimitError)) {
        ctx.ui.notify(`Backstep could not snapshot project files: ${String(error)}`, "warning");
      }
    }
  });

  pi.registerCommand("backstep", {
    description: "Go back to a Step you choose and carry on",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Backstep cannot run while the agent is working. Nothing changed.", "warning");
        return;
      }
      try {
        await pruneAllSnapshots();
      } catch (error) {
        ctx.ui.notify(`Backstep could not remove expired file snapshots: ${String(error)}`, "warning");
      }

      const allEntries = ctx.sessionManager.getEntries();
      const branchIds = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
      const steps = collectSteps(allEntries.filter((entry) => branchIds.has(entry.id)));
      if (steps.length === 0) {
        ctx.ui.notify("Backstep found no Step to go back to. Nothing changed.", "warning");
        return;
      }

      const root = snapshotRoot(ctx.cwd, ctx.sessionManager.getSessionId());
      let unavailable = 0;
      for (const step of steps) {
        try {
          step.snapshot = await loadSnapshot(root, step.parentId, ctx.cwd);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof InvalidSnapshotError)) throw error;
          unavailable++;
        }
      }
      const available = steps.filter((step) => step.snapshot);
      if (available.length === 0) {
        ctx.ui.notify("Backstep found no Step with a file snapshot. Nothing changed.", "warning");
        return;
      }

      const selected = await ctx.ui.select("Go back to which Step?", available.map((step) => step.label));
      if (selected === undefined) {
        ctx.ui.notify("Backstep cancelled. Nothing changed.", "info");
        return;
      }

      const step = available.find((candidate) => candidate.label === selected);
      if (!step?.snapshot) return;
      let changes: FileChange[];
      try {
        changes = await previewSnapshot(step.snapshot, ctx.cwd);
      } catch (error) {
        if (error instanceof SkippedPathConflictError) {
          ctx.ui.notify(error.message, "warning");
          return;
        }
        if (error instanceof SnapshotLimitError) {
          if (!limitNoticeShown) {
            limitNoticeShown = true;
            ctx.ui.notify(snapshotLimitMessage(error), "warning");
          }
          return;
        }
        throw error;
      }
      const commandsDropped = steps.slice(steps.indexOf(step)).some((candidate) => candidate.command);
      const confirmed = await ctx.ui.confirm(
        "Rewind conversation and files?",
        previewMessage(changes, commandsDropped),
      );
      if (!confirmed) {
        ctx.ui.notify("Backstep cancelled. Nothing changed.", "info");
        return;
      }

      const previousLeaf = ctx.sessionManager.getLeafId();
      const navigation = await ctx.navigateTree(step.parentId);
      if (navigation.cancelled) {
        ctx.ui.notify("Backstep could not change branches. Nothing changed.", "warning");
        return;
      }
      try {
        await rewindSnapshot(step.snapshot, ctx.cwd);
      } catch (error) {
        if (previousLeaf) {
          const restoration = await ctx.navigateTree(previousLeaf);
          if (restoration.cancelled) {
            ctx.ui.notify(
              `Backstep could not rewind project files: ${String(error)}. The conversation could not be restored.`,
              "error",
            );
            return;
          }
        }
        if (error instanceof SnapshotLimitError) {
          if (!limitNoticeShown) {
            limitNoticeShown = true;
            ctx.ui.notify(snapshotLimitMessage(error), "warning");
          }
          return;
        }
        ctx.ui.notify(`Backstep could not rewind project files: ${String(error)}`, "error");
        return;
      }
      const notice = skippedNotice(changes);
      if (notice) ctx.ui.notify(notice, "warning");
      if (unavailable > 0) {
        ctx.ui.notify(`${unavailable} Step${unavailable === 1 ? "" : "s"} without a file snapshot could not be chosen.`, "warning");
      }
      pi.sendUserMessage(HINT);
    },
  });
}
