import type { SessionEntry, ToolCall, ToolResultMessage } from "@step-harness/coding-agent";
import type { FileSnapshot } from "./snapshots.js";

export interface Step {
  number: number;
  entryId: string;
  parentId: string;
  label: string;
  command: boolean;
  error: boolean;
  snapshot?: FileSnapshot;
  quoteTexts: string[];
  requestText: string;
}

const MAX_FIELD_LENGTH = 1_200;

function shorten(value: string): string {
  if (value.length <= MAX_FIELD_LENGTH) return value;
  const marker = " [shortened] ";
  const kept = Math.floor((MAX_FIELD_LENGTH - marker.length) / 2);
  return `${value.slice(0, kept)}${marker}${value.slice(-kept)}`;
}

function contentParts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const part = value as { type?: unknown; text?: unknown; thinking?: unknown };
    if (part.type === "text" && typeof part.text === "string") return [part.text];
    if (part.type === "thinking" && typeof part.thinking === "string") return [part.thinking];
    return [];
  });
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((value) => {
    if (!value || typeof value !== "object") return [];
    const part = value as { type?: unknown };
    return part.type === "image" ? ["[image omitted]"] : contentParts([value]);
  }).join("\n");
}

function argumentParts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(argumentParts);
  if (value && typeof value === "object") return Object.values(value).flatMap(argumentParts);
  return value === undefined ? [] : [JSON.stringify(value)];
}

function argumentText(value: unknown): string {
  return argumentParts(value).join("\n");
}

function toolSummary(toolCall: ToolCall): string {
  const args = toolCall.arguments;
  const value = typeof args.command === "string"
    ? args.command
    : typeof args.path === "string"
      ? args.path
      : argumentText(args);
  const summary = value.replace(/\s+/g, " ").trim();
  return summary.length > 70 ? `${summary.slice(0, 67)}...` : summary;
}

function isCommandTool(toolName: string): boolean {
  return toolName === "run_command" || toolName === "bash" || toolName === "powershell";
}

export function collectSteps(entries: SessionEntry[]): Step[] {
  const results = new Map<string, ToolResultMessage>();
  for (const entry of entries) {
    if (entry.type === "message" && entry.message?.role === "toolResult") {
      results.set(entry.message.toolCallId, entry.message);
    }
  }

  const steps: Step[] = [];
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message?.role !== "assistant" || !entry.parentId) continue;
    const toolCalls = entry.message.content.filter((part): part is ToolCall => part.type === "toolCall");
    for (const toolCall of toolCalls) {
      const result = results.get(toolCall.id);
      const argumentsList = argumentParts(toolCall.arguments);
      const resultParts = result ? contentParts(result.content) : [];
      const argumentsText = argumentsList.join("\n");
      const resultText = result ? contentText(result.content) : "";
      const number = steps.length + 1;
      const exitCode = result?.details?.execution?.exitCode;
      const timedOut = result?.details?.execution?.timedOut === true;
      const error = result?.isError === true
        || (typeof exitCode === "number" && exitCode !== 0)
        || timedOut;
      const resultStatus = result?.isError
        ? " (error)"
        : typeof exitCode === "number" && exitCode !== 0 ? ` (exit ${exitCode})` : "";
      steps.push({
        number,
        entryId: entry.id,
        parentId: entry.parentId,
        label: `Step ${number}: ${toolCall.name} — ${toolSummary(toolCall)}`,
        command: isCommandTool(toolCall.name),
        error,
        quoteTexts: [toolCall.name, ...argumentsList, ...resultParts].filter(Boolean),
        requestText: [
          `Step ${number}: ${toolCall.name}`,
          `Arguments: ${shorten(argumentsText) || "(none)"}`,
          `Result${resultStatus}: ${shorten(resultText) || "(none)"}`,
        ].join("\n"),
      });
    }
  }
  return steps;
}

export function conversationText(
  entries: SessionEntry[],
  steps: Step[],
  annotateMissingSnapshots = true,
  stepLabel = "Step",
): string {
  const messages: string[] = [];
  const stepsByEntry = new Map<string, Step[]>();
  for (const step of steps) {
    const entrySteps = stepsByEntry.get(step.entryId) ?? [];
    entrySteps.push(step);
    stepsByEntry.set(step.entryId, entrySteps);
  }
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message?.role === "user") {
      messages.push(`User: ${shorten(contentText(message.content))}`);
    } else if (message?.role === "assistant") {
      const text = contentText(message.content);
      if (text) messages.push(`Assistant: ${shorten(text)}`);
      const entrySteps = stepsByEntry.get(entry.id) ?? [];
      messages.push(...entrySteps.map((step) => {
        const requestText = step.requestText.replace(/^Step \d+:/, `${stepLabel} ${step.number}:`);
        return step.snapshot || !annotateMissingSnapshots
          ? requestText
          : `${requestText}\nCannot be selected: no file snapshot.`;
      }));
    }
  }
  return messages.join("\n\n");
}
