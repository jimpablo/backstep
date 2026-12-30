import type { ExtensionAPI } from "@step-harness/coding-agent";

export default function cancelNavigation(pi: ExtensionAPI): void {
  pi.on("session_before_tree", async () => ({ cancel: true }));
}
