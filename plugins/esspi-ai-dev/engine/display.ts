// How a task's pull request is shown in `esspi status` and `esspi report`. Pure: no I/O.
import type { Task } from "./types.ts";

/** True when the PR could not be read the last time ESSPI tried: whatever else is stored about it (the CI result, the review decision) is only what was seen EARLIER. */
export const prUnread = (pr: NonNullable<Task["pr"]>): boolean => pr.state === "UNKNOWN" || Boolean(pr.lastError);

/**
 * The PR cell of the status table. A CI result next to an unread PR is labelled "last known" so a stale PASSING cannot be mistaken for the current state
 * (found in the live Bitbucket test: `#5 UNKNOWN ci:PASSING` while the credential was missing).
 */
export function prCell(t: Pick<Task, "pr">): string {
  const pr = t.pr;
  if (!pr?.number) return "-";
  const ci = pr.ci ? (prUnread(pr) ? ` (last known ci:${pr.ci})` : ` ci:${pr.ci}`) : "";
  return `#${pr.number} ${pr.state ?? ""}${ci}`;
}

/** The PR line of `esspi report`: same rule for the CI result and the review decision. */
export function prReportLine(t: Pick<Task, "pr">): string {
  const pr = t.pr;
  if (!pr?.url) return "  PR: none";
  const old = prUnread(pr) ? " last known" : "";
  return `  PR: ${pr.url} (${pr.state}, ci ${pr.ci ?? "?"}${old}, review ${pr.reviewDecision ?? "none"}${old})`;
}
