import type { ExtensionAPI } from "@step-harness/coding-agent";

export default function approvalGate(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event, ctx) => {
    const toolCall = event as { toolName?: string; input?: { command?: unknown } };
    if (toolCall.toolName !== "bash" || typeof toolCall.input?.command !== "string") return;
    if (!toolCall.input.command.includes("printf protected")) return;
    const choice = await ctx.ui.select("Allow protected command?", ["Yes", "No"]);
    if (choice !== "Yes") return { block: true, reason: "Blocked by test approval gate" };
  });
}
