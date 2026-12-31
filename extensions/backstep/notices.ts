import type { FileChange, SkipReason } from "./snapshots.js";

export const REWIND_NOTICE = "The conversation and the project files have already been put back to this point, so there is nothing to restore. Carry on with my request from here.";

const SKIP_LABELS: Record<SkipReason, string> = {
  git: "Git's own data",
  dependency: "dependency folder",
  large: "single file over 20 MB",
  unreadable: "file that could not be read",
};

export function skippedNotice(changes: FileChange[]): string | undefined {
  const skipped = changes.filter((change) => change.kind === "skipped");
  if (skipped.length === 0) return undefined;
  const details = skipped.slice(0, 5).map((change) => `${change.path} (${SKIP_LABELS[change.reason!]})`);
  const more = skipped.length > 5 ? `; ${skipped.length - 5} more` : "";
  return `Skipped paths were not restored: ${details.join(", ")}${more}.`;
}
