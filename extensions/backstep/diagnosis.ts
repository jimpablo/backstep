import type {
  AssistantMessage,
  ExtensionContext,
  TextContent,
  UserMessage,
} from "@step-harness/coding-agent";
import { projectFileChanges, scanProjectFiles, type ProjectFileScan } from "./snapshots.js";
import { conversationText, formatProjectFileChanges, type Step } from "./steps.js";

const SYSTEM_PROMPT = `You diagnose a failed coding-agent run.
Return only JSON in this shape:
{"verdict":"rewind"|"continue","candidates":[{"step":1,"quote":"exact parsed content","reason":"one sentence","hint":"short guidance without the answer"}]}
Give one first choice and at most two alternatives, best first.
Every quote must be copied exactly from the parsed content of that Step, not from escaped JSON.
A Candidate's step and quote must come only from a Step in the original conversation, never from Previous Attempts.
The Hint must say what went wrong and what to avoid, without giving the answer.
The mistake is often earlier than the Step that shows the error. Look at which Steps deleted or changed project files.
If a Step deleted or overwrote files that are needed and cannot be made again, the Faulty Step is that Step, even if it seemed to work. Its Hint must say which files to leave alone.
When there is a Check, the user wants that Check to pass. Stopping, waiting or asking the user does not make it pass.
Use "continue" only for a small mistake that can be fixed by more chatting, and never when needed files were lost.
When Previous Attempts and Unused Candidates are present, prefer an unused Candidate.
You may propose a new Step or a new Hint, but never repeat the same Step with the same Hint.
If the Conversation is stuck, you must use "rewind".
Stuck means that the model API rejects every new request because of something already in the Conversation, such as an image it cannot decode. The bug in the user's task is not the cause.
In a stuck Conversation, the Faulty Step is the one that brought that content in. The Hint must first tell the agent not to bring it in again, naming the file or command, and to get what it needs in another way. Only then may it mention the task.`;

const DEFAULT_TIMEOUT_MS = 120_000;

interface RawCandidate {
  step?: unknown;
  quote?: unknown;
  reason?: unknown;
  hint?: unknown;
}

interface RawDiagnosis {
  verdict?: unknown;
  candidates?: unknown;
}

export interface Candidate {
  step: Step;
  quote: string;
  reason: string;
  hint: string;
}

export interface AttemptFeedback {
  number: number;
  step: Step;
  hint: string;
  actions: string;
  checkOutput?: string;
  result: "passed" | "failed" | "stopped";
  detail: string;
}

export interface DiagnosisOptions {
  signal?: AbortSignal;
  attempts?: AttemptFeedback[];
  unusedCandidates?: Candidate[];
}

export type DiagnosisResult =
  | { kind: "diagnosis"; verdict: "rewind" | "continue"; candidates: Candidate[] }
  | { kind: "error"; message: string; severity: "warning" | "error" };

export function classifyAgentFailure(message: string): "transient" | "conversation" | "other" {
  if (/rate.?limit|network|sign.?in|log[- ]?in|api key|unauthorized|authentication|\b(?:401|403|429|5\d\d)\b/i.test(message)) {
    return "transient";
  }
  if (/\b400\b|bad request|invalid[_ -]?(?:image|request|argument)|malformed (?:image|request)|field required|messages\[|image.*(?:invalid|malformed|could not be (?:decoded|parsed))|invalid.*image/i.test(message)) {
    return "conversation";
  }
  return "other";
}

export function stuckConversationError(entries: AssistantMessage[]): string | undefined {
  const last = entries.at(-1);
  if (!last || last.stopReason !== "error") return undefined;
  const error = String(last.errorMessage ?? "");
  return classifyAgentFailure(error) === "conversation" ? error : undefined;
}

function parseDiagnosis(text: string): RawDiagnosis {
  const trimmed = text.trim();
  const json = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
    : trimmed;
  const value = JSON.parse(json) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("reply is not a JSON object");
  return value as RawDiagnosis;
}

function validCandidates(raw: RawDiagnosis, steps: Step[]): Candidate[] {
  if (!Array.isArray(raw.candidates)) return [];
  const candidates: Candidate[] = [];
  const usedSteps = new Set<number>();
  for (const value of raw.candidates) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const candidate = value as RawCandidate;
    if (typeof candidate.step !== "number" || !Number.isInteger(candidate.step)
      || typeof candidate.quote !== "string" || candidate.quote.length === 0
      || typeof candidate.reason !== "string" || candidate.reason.trim().length === 0
      || typeof candidate.hint !== "string" || candidate.hint.trim().length === 0) continue;
    const quote = candidate.quote.replace(/\s+/g, " ").trim();
    const step = steps.find((item) => item.number === candidate.step);
    if (!quote || !step?.snapshot || usedSteps.has(step.number)
      || !step.quoteTexts.some((text) => text.replace(/\s+/g, " ").trim().includes(quote))) continue;
    usedSteps.add(step.number);
    candidates.push({
      step,
      quote,
      reason: candidate.reason.trim(),
      hint: candidate.hint.trim(),
    });
    if (candidates.length === 3) break;
  }
  return candidates;
}

function diagnosisModel(ctx: ExtensionContext) {
  const available = ctx.modelRegistry.getAvailable().filter((model) => model.id === "step-5");
  const current = available.find((model) => model.provider === ctx.model?.provider && model.id === ctx.model.id);
  return current
    ?? available.find((model) => model.provider === "step-api")
    ?? available.find((model) => model.provider === "step")
    ?? available[0];
}

async function requestDiagnosis(
  ctx: ExtensionContext,
  transcript: string,
  stuck: boolean,
  stuckError?: string,
  retry = false,
  checkOutput?: string,
  options: DiagnosisOptions = {},
): Promise<RawDiagnosis> {
  const model = diagnosisModel(ctx);
  if (!model) throw new Error("Step 5 model is not available in this session.");
  const timeout = Number(process.env.BACKSTEP_DIAGNOSIS_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);
  const retryNote = retry
    ? "\nNo Candidate in the previous reply had a quote found in the parsed Step content. Return a new Diagnosis with valid quotes."
    : "";
  const checkText = checkOutput === undefined ? "" : `\n\nThe Check that must pass, and its output now:\n${checkOutput}`;
  const errorText = stuckError === undefined ? "" : `\n\nStuck Conversation error:\n${stuckError}`;
  const attemptsText = options.attempts?.length
    ? `\n\nPrevious Attempts:\n${options.attempts.map((attempt) => [
        `Attempt ${attempt.number} ${attempt.result}`,
        `Step: ${attempt.step.label}`,
        `Hint: ${attempt.hint}`,
        `Agent actions:\n${attempt.actions || "(none)"}`,
        attempt.checkOutput === undefined ? "" : `Check output:\n${attempt.checkOutput}`,
        `Detail: ${attempt.detail}`,
        attempt.result === "failed" && classifyAgentFailure(attempt.detail) === "conversation"
          ? "This Attempt got the Conversation stuck again. Its Hint did not prevent it."
          : "",
      ].filter(Boolean).join("\n")).join("\n\n")}`
    : "";
  const unusedText = options.unusedCandidates?.length
    ? `\n\nUnused Candidates:\n${options.unusedCandidates.map((candidate) => [
        candidate.step.label,
        `Quote: ${candidate.quote}`,
        `Reason: ${candidate.reason}`,
        `Hint: ${candidate.hint}`,
      ].join("\n")).join("\n\n")}`
    : "";
  try {
    const response = await ctx.modelRegistry.complete(
      model,
      {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{
          role: "user",
          content: `Stuck Conversation: ${stuck ? "yes" : "no"}${retryNote}${errorText}\n\n${transcript}${checkText}${attemptsText}${unusedText}`,
          timestamp: Date.now(),
        } satisfies UserMessage],
      },
      { signal: controller.signal },
    );
    if (response.stopReason === "aborted") {
      throw new Error(controller.signal.aborted ? "Step 5 timed out." : "Step 5 request was aborted.");
    }
    if (response.stopReason !== "stop") {
      throw new Error(response.errorMessage || `Step 5 stopped with ${response.stopReason}.`);
    }
    const text = response.content
      .filter((part): part is TextContent => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    return parseDiagnosis(text);
  } catch (error) {
    if (options.signal?.aborted) throw new Error("Step 5 request was aborted.");
    if (timedOut) throw new Error("Step 5 timed out.");
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function diagnose(
  ctx: ExtensionContext,
  steps: Step[],
  checkOutput?: string,
  options: DiagnosisOptions = {},
): Promise<DiagnosisResult> {
  const branch = ctx.sessionManager.getBranch();
  const assistants = branch
    .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
    .map((entry) => entry.message as AssistantMessage);
  const stuckError = stuckConversationError(assistants);
  const stuck = stuckError !== undefined;
  const groups = new Map<string, Step[]>();
  for (const step of steps) {
    const group = groups.get(step.entryId) ?? [];
    group.push(step);
    groups.set(step.entryId, group);
  }
  const orderedGroups = [...groups.values()];
  const projectChanges = new Map<string, string>();
  for (let index = 0; index < orderedGroups.length; index++) {
    const group = orderedGroups[index];
    const before = group[0].snapshot;
    if (!before) continue;
    let after: ProjectFileScan | undefined;
    if (index + 1 < orderedGroups.length) {
      const snapshot = orderedGroups[index + 1][0].snapshot;
      after = snapshot ? { files: snapshot.files, skipped: snapshot.skipped } : undefined;
    } else {
      try {
        after = await scanProjectFiles(ctx.cwd);
      } catch {
        continue;
      }
    }
    if (!after) continue;
    const changes = projectFileChanges(before, after);
    if (!changes) continue;
    const formatted = formatProjectFileChanges(changes);
    if (formatted) projectChanges.set(group[0].entryId, formatted);
  }
  const transcript = conversationText(branch, steps, true, "Step", projectChanges);

  try {
    let raw = await requestDiagnosis(ctx, transcript, stuck, stuckError, false, checkOutput, options);
    let candidates = validCandidates(raw, steps);
    if (candidates.length === 0) {
      raw = await requestDiagnosis(ctx, transcript, stuck, stuckError, true, checkOutput, options);
      candidates = validCandidates(raw, steps);
      if (candidates.length === 0) {
        return {
          kind: "error",
          message: "Step 5 returned no valid Candidate after a second request. Nothing changed.",
          severity: "warning",
        };
      }
    }
    const verdict = raw.verdict === "continue" && !stuck ? "continue" : "rewind";
    return { kind: "diagnosis", verdict, candidates };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (/aborted/i.test(detail)) return { kind: "error", message: "Step 5 request was aborted. Nothing changed.", severity: "warning" };
    if (/not available/i.test(detail)) return { kind: "error", message: `${detail} Nothing changed.`, severity: "error" };
    if (/timed out/i.test(detail)) return { kind: "error", message: `${detail} Nothing changed.`, severity: "error" };
    return { kind: "error", message: `Step 5 could not be reached: ${detail} Nothing changed.`, severity: "error" };
  }
}
