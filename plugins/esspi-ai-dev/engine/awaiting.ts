// "Awaiting Developer Approval": the ONE place that says which developer approval a task is waiting for, in one wording everywhere (Beta.15).
//
// It is a VIEW of facts the coordinator already keeps: the task's state, its approval records and its completion record. It adds no state, no state-machine transition, no approval
// gate and no identifier; the internal states (WAITING_PLAN_APPROVAL ...) and the ids the developer types are unchanged. It is pure (no file, no Git, no clock, no network), so the
// live monitor, `esspi status`, `esspi pending` and the reports can all call it and cannot disagree.
//
// Scope: the answer is about ONE task (one team or one ticket member). A task that is not waiting on the developer answers null, which is exactly why an approval waiting in team 1 never
// shows up in, pauses or blocks team 2: nothing here (or anywhere) looks across tasks.
//
// What is NOT an approval wait, by design, and never reported with this wording:
//   - a ticket worker waiting for another worker's work (task.ticket / dependencies): that is dependency waiting, shown as "waiting for dependencies";
//   - a failed verification, which goes to the revision loop by itself;
//   - an open pull request waiting for CI, review or the human merge in the Git host ("Awaiting merge"): that is external review, and ESSPI never merges.
import type { Task } from "./types.ts";

/** Compact Live Monitor wording. */
export const AWAITING_COMPACT = "AWAITING DEV APPROVAL";
/** Detailed Live Monitor, reports and every sentence. */
export const AWAITING_DETAILED = "Awaiting Developer Approval";

export type AwaitingKind = "setup" | "plan" | "revision" | "conflict" | "pr" | "completion-repair" | "spec-check";
export interface Awaiting {
  kind: AwaitingKind;
  /** The specific approval requested, as the developer knows it: "Plan Approval", "Conflict Resolution Approval" ... */
  label: string;
  /** Why it is waiting, in one plain sentence. */
  reason: string;
  /** The exact message the developer types to give it. */
  command: string;
  /** The other things they may type (revise / reject), for the long views. */
  alternatives: string[];
}

const MAX_REPAIRS = 2;                                                                                                // the same limit repair.ts enforces; kept here so this file stays pure
const one = (s: string, n = 200): string => s.replace(/\s+/g, " ").trim().slice(0, n);

/** The approval this task is waiting on, or null. Internal states and ids are untouched; this only names them. */
export function awaitingApproval(task: Task): Awaiting | null {
  const t = `team${task.team}`;
  const cmd = (x: string): string => `/esspi-ai-dev:coordinator ${t} ${x}`;
  const alt = (what: string): string[] => [cmd(`revise ${what} "<feedback>"`), cmd(`reject ${what}`)];
  if (task.state === "WAITING_PLAN_APPROVAL")
    return { kind: "plan", label: "Plan Approval", reason: `plan v${task.plan?.version ?? "?"} is ready for your decision; no code is written before you approve it`, command: cmd("approve plan"), alternatives: alt("plan") };
  if (task.state === "WAITING_REVISION_APPROVAL") {
    if (task.revisions?.kind === "conflict")
      return { kind: "conflict", label: "Conflict Resolution Approval", reason: `a proposal to resolve a merge conflict with the target branch (v${task.revisions.version}) is ready for your decision`, command: cmd("approve revisions"), alternatives: alt("revisions") };
    return { kind: "revision", label: "Revision Approval", reason: `a proposal to revise the implementation (v${task.revisions?.version ?? "?"}) is ready for your decision`, command: cmd("approve revisions"), alternatives: alt("revisions") };
  }
  if (task.state === "WAITING_PR_CREATION_APPROVAL")
    return { kind: "pr", label: "PR Creation Approval", reason: task.clarification ? one(task.clarification.reason) : "the final report is ready; approving pushes the branch and opens the pull request (ESSPI never merges)", command: cmd("approve pr"), alternatives: alt("pr") };
  if (task.sync?.state === "WAITING_CONFLICT_APPROVAL")
    return { kind: "conflict", label: "Conflict Resolution Approval", reason: "a proposal to resolve a merge conflict with the target branch is ready for your decision", command: cmd("approve conflicts"), alternatives: alt("conflicts") };
  if (task.state === "PLANNING" && task.planFeedback?.startsWith("Fresh Plan Approval needed:"))
    return { kind: "spec-check", label: "Spec Check Decision", reason: "the Blueprint spec no longer matches the approved plan; say whether it was meant to change", command: `esspi spec-recover ${t}`, alternatives: [`esspi spec-check ${t}`] };
  const c = task.completion;
  if (task.state === "COMPLETING" && c?.failure && c.state !== "validated" && c.failure.kind !== "material") {
    const used = [...(task.repairLog ?? []), ...(c.repairs ?? [])].filter((e) => e.phase === "done").length;
    if (used < MAX_REPAIRS)
      return { kind: "completion-repair", label: "Completion Repair Approval", reason: `Blueprint's completion failed (${one(c.failure.reason, 160)}); a repair rolls back only the unpublished completion commit so /complete can run again`, command: cmd("repair completion"), alternatives: [`esspi complete-repair ${t} --plan   (read-only: shows whether a repair is possible)`] };
  }
  return null;
}

/** One line for terminals and reports: "Awaiting Developer Approval: Plan Approval (reason). Type: command". */
export function awaitingLine(a: Awaiting): string { return `${AWAITING_DETAILED}: ${a.label} (${a.reason}). Type: ${a.command}`; }
