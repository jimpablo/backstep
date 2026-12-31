import type { ExtensionCommandContext } from "@step-harness/coding-agent";
import { restoreState, type AttemptResult } from "./attempts.js";
import { classifyAgentFailure, type AttemptFeedback, type Candidate } from "./diagnosis.js";
import { skippedNotice } from "./notices.js";
import { rewindSnapshot, type FileChange, type FileSnapshot } from "./snapshots.js";
import type { Step } from "./steps.js";

export const REWIND_NOTICE = "Backstep put the conversation and project files back.";

type RunAttempt = (
  ctx: ExtensionCommandContext,
  options: { hint: string; check: string; signal?: AbortSignal },
) => Promise<AttemptResult>;

export interface NextCandidateContext {
  number: number;
  attempts: AttemptFeedback[];
  unusedCandidates: Candidate[];
  isUsed: (candidate: Candidate) => boolean;
  signal: AbortSignal;
}

export type NextCandidateResult = { candidate?: Candidate; candidates?: Candidate[] };
export type NextCandidate = (context: NextCandidateContext) => Promise<NextCandidateResult>;

interface AttemptLoopOptions {
  ctx: ExtensionCommandContext;
  runAttempt: RunAttempt;
  steps: Step[];
  initialCandidates: Candidate[];
  selectedCandidate: Candidate;
  nextCandidate: NextCandidate;
  check: string;
  restoreSnapshot: FileSnapshot;
  previousLeaf: string;
  signal: AbortSignal;
  unavailable?: number;
}

interface SummaryEntry {
  number: number;
  step: number;
  result: "passed" | "failed" | "stopped";
  detail: string;
}

function candidateKey(candidate: Candidate): string {
  const hint = candidate.hint.replace(/\s+/g, " ").trim().toLowerCase();
  return `${candidate.step.number}\u0000${hint}`;
}

function summaryMessage(entries: SummaryEntry[]): string {
  const details = entries.map((entry) => {
    const detail = entry.detail.replace(/\\n/g, " ").replace(/\s+/g, " ").trim();
    const shortDetail = detail.length > 160 ? `${detail.slice(0, 157)}...` : detail;
    return `Attempt ${entry.number}: Step ${entry.step} — ${entry.result} (${shortDetail})`;
  });
  return ["Attempts:", ...details].join("\n");
}

export async function runAttemptLoop(options: AttemptLoopOptions): Promise<void> {
  const {
    ctx,
    runAttempt,
    steps,
    initialCandidates,
    selectedCandidate,
    nextCandidate,
    check,
    restoreSnapshot,
    previousLeaf,
    signal,
    unavailable = 0,
  } = options;
  const candidatePool = [...initialCandidates];
  const used = new Set<string>();
  const attempts: AttemptFeedback[] = [];
  const summary: SummaryEntry[] = [];
  let candidate = selectedCandidate;
  let skippedNoticeShown = false;

  const notifySummary = (): void => {
    if (summary.length > 0) ctx.ui.notify(summaryMessage(summary), "info");
  };
  const stopWithSummary = (message: string, type: "info" | "warning" | "error" = "warning"): void => {
    ctx.ui.notify(message, type);
    notifySummary();
  };

  for (let number = 1; number <= 3; number++) {
    if (signal.aborted) {
      stopWithSummary("Backstep stopped. Nothing changed.");
      return;
    }

    if (number > 1) {
      const unused = candidatePool.filter((item) => !used.has(candidateKey(item)));
      const next = await nextCandidate({
        number,
        attempts,
        unusedCandidates: unused,
        isUsed: (item) => used.has(candidateKey(item)),
        signal,
      });
      if (signal.aborted) {
        stopWithSummary("Backstep stopped. Everything is unchanged.");
        return;
      }
      if (next.candidates) candidatePool.push(...next.candidates);
      candidate = next.candidate ?? unused[0];
      if (!candidate) {
        stopWithSummary(`Backstep could not find an unused Candidate for Attempt ${number} of 3. Everything is unchanged.`);
        return;
      }
    }

    used.add(candidateKey(candidate));
    const step = candidate.step;
    if (!step.snapshot) {
      stopWithSummary(`Attempt ${number} of 3 could not run because Step ${step.number} has no file snapshot. Everything is unchanged.`);
      return;
    }
    const navigation = await ctx.navigateTree(step.parentId);
    if (navigation.cancelled) {
      summary.push({ number, step: step.number, result: "failed", detail: "tree navigation was cancelled" });
      stopWithSummary(`Attempt ${number} of 3 failed: Backstep could not change branches. Everything is unchanged.`);
      return;
    }
    const previous = attempts.at(-1);
    const previousResult = previous ? `\nAttempt ${previous.number} ${previous.result}: ${previous.detail}` : "";
    ctx.ui.notify(`Attempt ${number} of 3: ${step.label}${previousResult}`, "info");
    ctx.ui.setEditorText("");

    let changes: FileChange[];
    try {
      changes = await rewindSnapshot(step.snapshot, ctx.cwd);
    } catch (error) {
      const restoreError = await restoreState(ctx, restoreSnapshot, previousLeaf);
      summary.push({ number, step: step.number, result: "failed", detail: `Rewind failed: ${String(error)}` });
      stopWithSummary(
        `Attempt ${number} of 3 failed: Backstep could not rewind project files: ${String(error)}. ${restoreError ?? "Backstep restored everything."}`,
        restoreError ? "error" : "warning",
      );
      return;
    }
    const skipped = skippedNotice(changes);
    if (skipped && !skippedNoticeShown) {
      skippedNoticeShown = true;
      ctx.ui.notify(skipped, "warning");
    }
    if (number === 1 && unavailable > 0) {
      ctx.ui.notify(`${unavailable} Step${unavailable === 1 ? "" : "s"} without a file snapshot could not be chosen.`, "warning");
    }
    if (signal.aborted) {
      const restoreError = await restoreState(ctx, restoreSnapshot, previousLeaf);
      summary.push({ number, step: step.number, result: "stopped", detail: "stopped after Rewind" });
      stopWithSummary(
        `Backstep stopped during Attempt ${number} of 3. ${restoreError ?? "Backstep restored everything."}`,
        restoreError ? "error" : "warning",
      );
      return;
    }

    let result: AttemptResult;
    try {
      result = await runAttempt(ctx, {
        hint: candidate.hint ? `${REWIND_NOTICE}\n${candidate.hint}` : REWIND_NOTICE,
        check,
        signal,
      });
    } catch (error) {
      result = { kind: "failed", reason: "crash", detail: String(error), actions: "" };
    }

    if (result.kind === "passed") {
      attempts.push({
        number,
        step,
        hint: candidate.hint,
        actions: result.actions,
        checkOutput: result.checkOutput,
        result: "passed",
        detail: "Check passed.",
      });
      summary.push({ number, step: step.number, result: "passed", detail: "Check passed." });
      ctx.ui.notify(`Attempt ${number} of 3 passed: Check passed. Backstep kept the new conversation and files.`, "info");
      notifySummary();
      return;
    }

    attempts.push({
      number,
      step,
      hint: candidate.hint,
      actions: result.actions,
      checkOutput: result.checkOutput,
      result: result.reason === "stopped" ? "stopped" : "failed",
      detail: result.detail,
    });
    summary.push({
      number,
      step: step.number,
      result: result.reason === "stopped" ? "stopped" : "failed",
      detail: result.detail,
    });
    const restoreError = await restoreState(ctx, restoreSnapshot, previousLeaf);
    if (restoreError) {
      stopWithSummary(
        `Attempt ${number} of 3 failed: ${result.detail} Backstep could not fully restore everything: ${restoreError}`,
        "error",
      );
      return;
    }
    if (result.reason === "stopped") {
      stopWithSummary(`Attempt ${number} of 3 stopped. Backstep restored the conversation and files to just after you confirmed.`);
      return;
    }
    ctx.ui.notify(
      `Attempt ${number} of 3 failed: ${result.detail} Backstep restored the conversation and files to just after you confirmed.`,
      "warning",
    );
    if (result.reason === "crash" && classifyAgentFailure(result.detail) !== "conversation") {
      notifySummary();
      return;
    }
    if (number === 3) {
      ctx.ui.notify("All 3 Attempts failed. Backstep restored the conversation and files to just after you confirmed.", "warning");
      notifySummary();
      return;
    }
  }
}
