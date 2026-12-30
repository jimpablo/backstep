import type { ExtensionAPI } from "@step-harness/coding-agent";

export default function cancelSecondNavigation(pi: ExtensionAPI): void {
  let navigations = 0;
  pi.on("session_before_tree", async () => {
    if (++navigations === 2) return { cancel: true };
  });
}
