import type { ExtensionAPI } from "@step-harness/coding-agent";

export default function unregisterBeforeAttempt(pi: ExtensionAPI): void {
  pi.on("session_tree", () => {
    pi.unregisterProvider("scripted");
  });
}
