import type { ExtensionAPI, SessionEntry, ToolCall } from "@step-harness/coding-agent";

const HINT = "Backstep rewound the conversation to just before the Step you chose. Continue from here without repeating the dropped work.";

interface Step {
  parentId: string;
  label: string;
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
      });
    }
  }

  return steps;
}

export default function backstep(pi: ExtensionAPI): void {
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

      const selected = await ctx.ui.select("Go back to which Step?", steps.map((step) => step.label));
      if (selected === undefined) {
        ctx.ui.notify("Backstep cancelled. Nothing changed.", "info");
        return;
      }

      const step = steps.find((candidate) => candidate.label === selected);
      if (!step) return;
      const navigation = await ctx.navigateTree(step.parentId);
      if (navigation.cancelled) {
        ctx.ui.notify("Backstep could not change branches. Nothing changed.", "warning");
        return;
      }
      pi.sendUserMessage(HINT);
    },
  });
}
