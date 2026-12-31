import { join } from "node:path";
import type { AssistantMessage, ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry } from "@step-harness/coding-agent";
import { createAttemptRunner, restoreFiles, restoreState } from "./attempts.js";
import { runAttemptLoop, type NextCandidate } from "./attempt-loop.js";
import { runCheck } from "./checks.js";
import { diagnose, stuckConversationError, type Candidate } from "./diagnosis.js";
import { skippedNotice } from "./notices.js";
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
} from "./snapshots.js";
import { collectSteps, type Step } from "./steps.js";

const REWIND_NOTICE = "Backstep put the conversation and project files back.";

interface SelectableStep extends Step {
  snapshot: FileSnapshot;
}

function parseArgs(args: string): { rule: boolean; check?: string } {
  const trimmed = args.trim();
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const rule = match?.[1] === "--rule";
  const check = (rule ? match?.[2] : trimmed)?.trim() || undefined;
  return { rule, check };
}

function ruleCandidate(step: SelectableStep): Candidate {
  return { step, quote: "", reason: "Selected by rule.", hint: "" };
}

function assistantParent(entries: SessionEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message?.role === "assistant") return entry.parentId ?? undefined;
  }
  return undefined;
}

function describeChange(change: FileChange): string {
  if (change.kind === "skipped") return `Skipped (not restored): ${change.path} (${change.reason})`;
  return `${change.kind === "delete" ? "Delete" : "Rewind"}: ${change.path}`;
}

function previewMessage(changes: FileChange[], commandsDropped: boolean, check?: string): string {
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
  if (check) {
    lines.push(
      "",
      `Check: ${check}`,
      "Backstep may run up to 3 Attempts.",
      "Later Attempts may rewind to a different Step.",
      "Do not change project files while Backstep is running.",
      "Stop with Ctrl+Q or /backstep stop.",
    );
  }
  return lines.join("\n");
}

function snapshotLimitMessage(error: SnapshotLimitError): string {
  const limit = error.limit === "files" ? "20,000-file" : "1 GB";
  return `Backstep snapshot limit: the project exceeds the ${limit} limit. File snapshots are unavailable until the project is smaller.`;
}

export default function backstep(pi: ExtensionAPI): void {
  const snapshots = new Map<string, FileSnapshot>();
  const unavailableSnapshotParents = new Set<string>();
  let limitNoticeShown = false;
  let commandRunning = false;
  let activeController: AbortController | undefined;
  let activeContext: ExtensionCommandContext | undefined;
  const runAttempt = createAttemptRunner(pi);

  function stopBackstep(ctx: ExtensionCommandContext): void {
    if (!commandRunning || !activeController) {
      ctx.ui.notify("Backstep is not running. Nothing changed.", "info");
      return;
    }
    activeController.abort();
    activeContext?.abort();
    ctx.ui.notify("Backstep is stopping. Restoring everything.", "warning");
  }

  pi.registerShortcut("ctrl+q", {
    description: "Stop Backstep and restore everything",
    handler: (ctx) => stopBackstep(ctx),
  });

  pi.on("input", (event, ctx) => {
    if (!commandRunning || event.source === "extension") return { action: "continue" };
    ctx.ui.notify("Backstep is running. Please try again later.", "warning");
    return { action: "handled" };
  });

  function notifySnapshotLimit(ctx: ExtensionContext, error: SnapshotLimitError): void {
    if (limitNoticeShown) return;
    limitNoticeShown = true;
    ctx.ui.notify(snapshotLimitMessage(error), "warning");
  }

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
      if (error instanceof SnapshotLimitError) {
        notifySnapshotLimit(ctx, error);
      } else {
        ctx.ui.notify(`Backstep could not snapshot project files: ${String(error)}`, "warning");
      }
    }
  });

  pi.registerCommand("backstep", {
    description: "Go back to a Step you choose and carry on",
    handler: async (args, ctx) => {
      if (args.trim() === "stop") {
        stopBackstep(ctx);
        return;
      }
      if (commandRunning) {
        ctx.ui.notify("Backstep is already running. Nothing changed.", "warning");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Backstep cannot run while the agent is working. Nothing changed.", "warning");
        return;
      }
      commandRunning = true;
      const controller = new AbortController();
      activeController = controller;
      activeContext = ctx;
      const onAbort = (): void => controller.abort();
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      if (ctx.signal?.aborted) controller.abort();
      try {
      try {
        await pruneAllSnapshots();
      } catch (error) {
        ctx.ui.notify(`Backstep could not remove expired file snapshots: ${String(error)}`, "warning");
      }
      if (controller.signal.aborted) {
        ctx.ui.notify("Backstep stopped. Nothing changed.", "info");
        return;
      }

      const root = snapshotRoot(ctx.cwd, ctx.sessionManager.getSessionId());
      if (!ctx.sessionManager.getLeafId()) {
        ctx.ui.notify("Backstep could not find the current conversation branch. Nothing changed.", "error");
        return;
      }

      const { rule, check } = parseArgs(args);
      const loadSteps = async () => {
        const allEntries = ctx.sessionManager.getEntries();
        const branch = ctx.sessionManager.getBranch();
        const branchIds = new Set(branch.map((entry) => entry.id));
        const steps = collectSteps(allEntries.filter((entry) => branchIds.has(entry.id)));
        let unavailable = 0;
        for (const step of steps) {
          try {
            step.snapshot = await loadSnapshot(root, step.parentId, ctx.cwd);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof InvalidSnapshotError)) throw error;
            unavailable++;
          }
        }
        return { branch, steps, unavailable };
      };

      let steps!: Step[];
      let unavailable!: number;
      let candidate!: Candidate;
      let initialCandidates!: Candidate[];
      let nextCandidate!: NextCandidate;
      if (rule) {
        const loaded = await loadSteps();
        const { branch, steps: loadedSteps } = loaded;
        steps = loadedSteps;
        unavailable = loaded.unavailable;
        const assistants = branch
          .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
          .map((entry) => entry.message as AssistantMessage);
        const selectedStep = stuckConversationError(assistants) !== undefined
          ? steps.at(-1)
          : [...steps].reverse().find((step) => step.error);
        if (!selectedStep) {
          ctx.ui.notify("The rule does not apply: no Step raised an error. Nothing changed.", "warning");
          return;
        }
        if (!selectedStep.snapshot) {
          ctx.ui.notify(`The rule does not apply: Step ${selectedStep.number} has no file snapshot. Nothing changed.`, "warning");
          return;
        }
        candidate = ruleCandidate(selectedStep as SelectableStep);
        initialCandidates = [candidate];
        nextCandidate = async () => ({ candidate });
      }

      let checkOutput: string | undefined;
      if (check) {
        let checkSnapshot: FileSnapshot;
        try {
          checkSnapshot = await captureSnapshot(ctx.cwd, join(root, "check"));
        } catch (error) {
          if (error instanceof SnapshotLimitError) {
            notifySnapshotLimit(ctx, error);
            return;
          }
          ctx.ui.notify(`Backstep could not snapshot the project before the Check: ${String(error)}`, "error");
          return;
        }
        ctx.ui.notify(`Running Check: ${check}`, "info");
        const result = await runCheck(check, ctx.cwd, controller.signal);
        let afterCheck: FileSnapshot;
        try {
          afterCheck = await captureSnapshot(ctx.cwd, join(root, "check-after"), undefined, {
            enforceLimits: false,
            includeLarge: false,
          });
        } catch (error) {
          ctx.ui.notify(`Backstep could not inspect project files after the Check: ${String(error)}`, "error");
          return;
        }
        for (const [name, record] of Object.entries(afterCheck.skipped)) {
          if (!checkSnapshot.files[name] && !checkSnapshot.skipped[name]) checkSnapshot.skipped[name] = record;
        }
        const restored = await restoreFiles(ctx, checkSnapshot);
        if (restored.error) {
          ctx.ui.notify(`Backstep could not restore project files after the Check: ${restored.error}`, "error");
          return;
        }
        const skipped = skippedNotice(restored.changes);
        if (skipped) ctx.ui.notify(skipped, "warning");
        if (result.aborted) {
          ctx.ui.notify("Backstep stopped. Nothing changed.", "info");
          return;
        }
        if (result.exitCode === 0 && !result.timedOut) {
          ctx.ui.notify(`Check passed. Backstep stopped before the ${rule ? "Rewind" : "Diagnosis"}.`, "info");
          return;
        }
        checkOutput = `${result.command}\n${result.output}`.trim();
      }

      if (!rule) {
        const loaded = await loadSteps();
        steps = loaded.steps;
        unavailable = loaded.unavailable;
        if (steps.length === 0) {
          ctx.ui.notify("Backstep found no Step to go back to. Nothing changed.", "warning");
          return;
        }
        if (!steps.some((step) => step.snapshot)) {
          ctx.ui.notify("Backstep found no Step with a file snapshot. Nothing changed.", "warning");
          return;
        }
        ctx.ui.notify("Backstep is asking Step 5 for a Diagnosis.", "info");
        const diagnosis = await diagnose(ctx, steps, checkOutput, { signal: controller.signal });
        if (controller.signal.aborted) {
          ctx.ui.notify("Backstep stopped. Nothing changed.", "info");
          return;
        }
        if (diagnosis.kind === "error") {
          ctx.ui.notify(diagnosis.message, diagnosis.severity);
          return;
        }

        const shortenQuote = (quote: string): string => {
          const text = quote.replace(/\s+/g, " ").trim();
          return text.length > 180 ? `${text.slice(0, 177)}...` : text;
        };
        const candidateOption = (candidate: Candidate): string => `Step ${candidate.step.number}`;
        const candidateDetails = diagnosis.candidates.map((candidate) => [
          candidate.step.label,
          `Quote: ${shortenQuote(candidate.quote)}`,
          `Reason: ${candidate.reason}`,
        ].join("\n")).join("\n\n");
        const carryOn = diagnosis.verdict === "continue"
          ? ["Carry on with this Hint"]
          : [];
        const options = [...carryOn, ...diagnosis.candidates.map(candidateOption), "Cancel"];
        const title = diagnosis.verdict === "continue"
          ? `Carry on or go back to a Step?\n\nHint: ${diagnosis.candidates[0].hint}\n\n${candidateDetails}`
          : `Go back to which Step?\n\n${candidateDetails}`;
        const selected = await ctx.ui.select(
          title,
          options,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) {
          ctx.ui.notify("Backstep stopped. Nothing changed.", "info");
          return;
        }
        if (selected === undefined || selected === "Cancel") {
          ctx.ui.notify("Backstep cancelled. Nothing changed.", "info");
          return;
        }

        if (carryOn.length > 0 && selected === options[0]) {
          pi.sendUserMessage(diagnosis.candidates[0].hint, { source: "extension" });
          ctx.ui.notify("Backstep kept the current conversation and files.", "info");
          return;
        }
        const selectedCandidate = diagnosis.candidates.find((item) => candidateOption(item) === selected);
        if (!selectedCandidate) {
          ctx.ui.notify("Backstep cancelled. Nothing changed.", "info");
          return;
        }
        candidate = selectedCandidate;
        initialCandidates = diagnosis.candidates;
        nextCandidate = async ({ number, attempts, unusedCandidates, isUsed, signal }) => {
          ctx.ui.notify(`Backstep is asking Step 5 for Attempt ${number} of 3.`, "info");
          const nextDiagnosis = await diagnose(ctx, steps, undefined, {
            signal,
            attempts,
            unusedCandidates,
          });
          if (nextDiagnosis.kind === "diagnosis") {
            const fromDiagnosis = nextDiagnosis.candidates.find((item) => !isUsed(item));
            return { candidates: nextDiagnosis.candidates, candidate: fromDiagnosis ?? unusedCandidates[0] };
          }
          return { candidate: unusedCandidates[0] };
        };
      }
      const step = candidate.step as SelectableStep;
      let changes: FileChange[];
      try {
        changes = await previewSnapshot(step.snapshot, ctx.cwd);
      } catch (error) {
        if (error instanceof SkippedPathConflictError) {
          ctx.ui.notify(error.message, "warning");
          return;
        }
        if (error instanceof SnapshotLimitError) {
          ctx.ui.notify(snapshotLimitMessage(error), "warning");
          return;
        }
        throw error;
      }
      const commandsDropped = steps.slice(steps.indexOf(step)).some((candidate) => candidate.command);
      const confirmed = await ctx.ui.confirm(
        "Rewind conversation and files?",
        rule
          ? [`Selected by rule: ${step.label}`, "", previewMessage(changes, commandsDropped, check)].join("\n")
          : previewMessage(changes, commandsDropped, check),
        { signal: controller.signal },
      );
      if (controller.signal.aborted) {
        ctx.ui.notify("Backstep stopped. Nothing changed.", "info");
        return;
      }
      if (!confirmed) {
        ctx.ui.notify("Backstep cancelled. Nothing changed.", "info");
        return;
      }

      let restoreSnapshot: FileSnapshot;
      try {
        restoreSnapshot = await captureSnapshot(ctx.cwd, join(root, "restore"));
      } catch (error) {
        if (error instanceof SnapshotLimitError) {
          notifySnapshotLimit(ctx, error);
          return;
        }
        ctx.ui.notify(`Backstep could not snapshot the project for Restore: ${String(error)}`, "error");
        return;
      }
      const previousLeaf = ctx.sessionManager.getLeafId();
      if (!previousLeaf) {
        ctx.ui.notify("Backstep could not find the current conversation branch. Nothing changed.", "error");
        return;
      }
      if (controller.signal.aborted) {
        ctx.ui.notify("Backstep stopped. Nothing changed.", "info");
        return;
      }

      if (check) {
        await runAttemptLoop({
          ctx,
          runAttempt,
          steps,
          initialCandidates,
          selectedCandidate: candidate,
          nextCandidate,
          check,
          restoreSnapshot,
          previousLeaf,
          signal: controller.signal,
          unavailable,
        });
        return;
      }

      const navigation = await ctx.navigateTree(step.parentId);
      if (navigation.cancelled) {
        ctx.ui.notify("Backstep could not change branches. Nothing changed.", "warning");
        return;
      }
      ctx.ui.setEditorText("");
      try {
        await rewindSnapshot(step.snapshot, ctx.cwd);
      } catch (error) {
        const restoreError = await restoreState(ctx, restoreSnapshot, previousLeaf);
        ctx.ui.notify(
          `Backstep could not rewind project files: ${String(error)}. ${restoreError ?? "Backstep restored everything."}`,
          restoreError ? "error" : "warning",
        );
        return;
      }
      const notice = skippedNotice(changes);
      if (notice) ctx.ui.notify(notice, "warning");
      if (unavailable > 0) {
        ctx.ui.notify(`${unavailable} Step${unavailable === 1 ? "" : "s"} without a file snapshot could not be chosen.`, "warning");
      }
      if (!check) {
        pi.sendUserMessage(candidate.hint ? `${REWIND_NOTICE}\n${candidate.hint}` : REWIND_NOTICE, { source: "extension" });
        return;
      }
      } finally {
        ctx.signal?.removeEventListener("abort", onAbort);
        activeController = undefined;
        activeContext = undefined;
        commandRunning = false;
      }
    },
  });
}
