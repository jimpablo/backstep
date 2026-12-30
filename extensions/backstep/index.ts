import type { ExtensionAPI, SessionEntry, ToolCall } from "@step-harness/coding-agent";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  captureSnapshot,
  loadSnapshot,
  previewSnapshot,
  pruneSnapshots,
  restoreSnapshot,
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

function snapshotRoot(cwd: string, sessionId: string): string {
  const project = createHash("sha256").update(cwd).digest("hex").slice(0, 24);
  return join(homedir(), ".local", "share", "backstep", "snapshots", project, sessionId);
}

function assistantParent(entries: SessionEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message?.role === "assistant") return entry.parentId ?? undefined;
  }
  return undefined;
}

function commandTool(toolName: string): boolean {
  return toolName === "bash" || toolName === "powershell";
}

function describeChange(change: FileChange): string {
  if (change.kind === "skipped") return `Skipped (not restored): ${change.path} (${change.reason})`;
  return `${change.kind === "delete" ? "Delete" : "Restore"}: ${change.path}`;
}

function previewMessage(changes: FileChange[], step: Step): string {
  const lines = changes.length > 0
    ? changes.slice(0, 50).map(describeChange)
    : ["No project files would change."];
  if (changes.length > 50) lines.push(`... and ${changes.length - 50} more files.`);
  if (step.command) {
    lines.push("", "Warning: effects outside the project stay when the dropped Steps ran commands.");
  }
  return lines.join("\n");
}

const SKIP_LABELS: Record<SkipReason, string> = {
  git: "Git's own data",
  dependency: "dependency folder",
  large: "single file over 20 MB",
  symlink: "symbolic link",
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
        command: commandTool(toolCall.name),
      });
    }
  }

  return steps;
}

export default function backstep(pi: ExtensionAPI): void {
  const snapshots = new Map<string, FileSnapshot>();

  pi.on("session_start", async (_event, ctx) => {
    snapshots.clear();
    try {
      await pruneSnapshots(join(homedir(), ".local", "share", "backstep", "snapshots"));
    } catch (error) {
      ctx.ui.notify(`Backstep could not remove expired file snapshots: ${String(error)}`, "warning");
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    const parentId = assistantParent(ctx.sessionManager.getBranch());
    if (!parentId || snapshots.has(parentId)) return;
    try {
      snapshots.set(parentId, await captureSnapshot(
        ctx.cwd,
        snapshotRoot(ctx.cwd, ctx.sessionManager.getSessionId()),
        parentId,
      ));
    } catch (error) {
      ctx.ui.notify(`Backstep could not snapshot project files: ${String(error)}`, "warning");
    }
  });

  pi.registerCommand("backstep", {
    description: "Go back to a Step you choose and carry on",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify("Backstep cannot run while the agent is working. Nothing changed.", "warning");
        return;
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
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
      const changes = await previewSnapshot(step.snapshot, ctx.cwd);
      const confirmed = await ctx.ui.confirm(
        "Rewind conversation and files?",
        previewMessage(changes, step),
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
        await restoreSnapshot(step.snapshot, ctx.cwd);
      } catch (error) {
        if (previousLeaf) await ctx.navigateTree(previousLeaf);
        ctx.ui.notify(`Backstep could not restore project files: ${String(error)}`, "error");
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
