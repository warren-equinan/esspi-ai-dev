// Deterministic workflow: which state may follow which, and which transitions need a valid human approval.
import { verifyDelegation } from "./delegate.ts";
import { isApproved } from "./approvalcore.ts";
import type { Store } from "./state.ts";
import { TERMINAL_STATES, type State, type Task, type TaskState } from "./types.ts";
import { EsspiError, now } from "./util.ts";

const T: Record<string, TaskState[]> = {
  IDLE: ["QUEUED", "INITIALIZING"],
  QUEUED: ["INITIALIZING"],
  INITIALIZING: ["ANALYZING", "PLANNING"],
  ANALYZING: ["PLANNING"],
  PLANNING: ["WAITING_PLAN_APPROVAL"],
  WAITING_PLAN_APPROVAL: ["DEVELOPING", "PLANNING"],
  DEVELOPING: ["VERIFYING", "WAITING_PLAN_APPROVAL"],
  VERIFYING: ["ADVANCED_REVIEW", "PROPOSING_REVISIONS", "PREPARING_FINAL_REPORT", "REVISING", "DONE_CHILD"],            // VERIFYING -> REVISING only for a routine repair (see the gate below)
  ADVANCED_REVIEW: ["PROPOSING_REVISIONS", "PREPARING_FINAL_REPORT"],
  PROPOSING_REVISIONS: ["WAITING_REVISION_APPROVAL", "REVISING", "PLANNING"],                              // REVISING: authorized-minor feedback only; PLANNING: a material change
  WAITING_REVISION_APPROVAL: ["REVISING", "PROPOSING_REVISIONS"],
  REVISING: ["VERIFYING", "WAITING_PLAN_APPROVAL", "PROPOSING_REVISIONS", "PLANNING"],                      // the last two: a "minor" cycle turned out to need approval / a new plan
  DONE_CHILD: ["INTEGRATED", "VERIFYING"],                                                                 // a worker's hand-off, then the engine's fast-forward integration (ticket.ts); both ticket children only (gated below)
  PREPARING_FINAL_REPORT: ["WAITING_PR_CREATION_APPROVAL", "VERIFYING", "PROPOSING_REVISIONS", "ADVANCED_REVIEW"],
  WAITING_PR_CREATION_APPROVAL: ["COMPLETING", "PUBLISHING", "PROPOSING_REVISIONS", "VERIFYING", "PREPARING_FINAL_REPORT"],       // COMPLETING: Blueprint's /complete, authorized by that approval; PUBLISHING directly when it is not needed or already valid
  COMPLETING: ["PUBLISHING", "PREPARING_FINAL_REPORT", "PROPOSING_REVISIONS", "VERIFYING"],
  PUBLISHING: ["PR_CREATED", "WAITING_PR_CREATION_APPROVAL", "PREPARING_FINAL_REPORT"],
  PR_CREATED: ["WAITING_CI"],
  // PREPARING_FINAL_REPORT from the three published states: only when the engine KEPT a verification that is still valid for the code (target change that was bookkeeping only); gated below.
  WAITING_CI: ["WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "PROPOSING_REVISIONS", "VERIFYING", "PREPARING_FINAL_REPORT", "COMPLETED"],
  WAITING_HUMAN_REVIEW: ["WAITING_HUMAN_MERGE", "WAITING_CI", "PROPOSING_REVISIONS", "VERIFYING", "PREPARING_FINAL_REPORT", "COMPLETED"],
  WAITING_HUMAN_MERGE: ["COMPLETED", "WAITING_CI", "PROPOSING_REVISIONS", "VERIFYING", "PREPARING_FINAL_REPORT"],
};

/** States from which a task may be paused, blocked, failed or cancelled. */
const ANY_ACTIVE: TaskState[] = ["PAUSED", "BLOCKED", "FAILED", "CANCELLED"];

/** Only these states allow source-code edits in the task worktree. */
export const WRITE_STATES: readonly TaskState[] = ["DEVELOPING", "REVISING"];
/** States where Blueprint planning files (spec, plan) may be written. */
export const PLANNING_STATES: readonly TaskState[] = ["INITIALIZING", "ANALYZING", "PLANNING", "PROPOSING_REVISIONS"];

/** The single place a task's state changes, so its timeline (used for real elapsed/active/waiting metrics) is always complete. */
export function markState(task: Task, to: TaskState): void {
  task.state = to;
  task.updatedAt = now();
  (task.history ??= []).push({ state: to, at: task.updatedAt });
}

export const isTerminal = (s: TaskState): boolean => (TERMINAL_STATES as readonly string[]).includes(s);

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (isTerminal(from)) return false;
  if (ANY_ACTIVE.includes(to)) return true;
  return (T[from] ?? []).includes(to);
}

/**
 * Move a task to a new state, enforcing both the transition table and the approval gates.
 * Gates hold for every caller, so a buggy or malicious caller cannot skip them.
 * Passing `store` makes the gate also verify approval signatures (fail closed on tampering).
 */
/** Where `spec-recover` may put a task back. Every gate on the way in (plan approval for DEVELOPING, revision approval or authorization for REVISING) is still checked. Never PUBLISHING, never past the report. */
export const SPEC_RECOVER_TARGETS: readonly TaskState[] = ["DEVELOPING", "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING", "PREPARING_FINAL_REPORT", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];

export function transition(s: State, task: Task, to: TaskState, opts: { store?: Store; reason?: "spec-drift" | "spec-recover" } = {}): void {
  const from = task.state;
  if (isTerminal(from)) throw new EsspiError("BAD_TRANSITION", `Task ${task.id} is already ${from}.`);
  const stopping = to === "PAUSED" || to === "BLOCKED";
  const wasStopped = from === "PAUSED" || from === "BLOCKED";
  if (wasStopped) {
    if (to !== task.resumeTo && !ANY_ACTIVE.includes(to)) {
      throw new EsspiError("BAD_TRANSITION", `Task ${task.id} is ${from}; resume it first.`);
    }
  } else if (task.ticket?.role === "child" && from === "INITIALIZING" && to === "DEVELOPING") {
    // A ticket worker starts from its delegation, never from a plan of its own: the approval gate below is replaced by the delegation check.
  } else if (!(opts.reason === "spec-drift" && to === "PLANNING") && !(opts.reason === "spec-recover" && from === "PLANNING" && SPEC_RECOVER_TARGETS.includes(to)) && !canTransition(from, to)) {
    throw new EsspiError("BAD_TRANSITION", `Illegal transition ${from} -> ${to} for ${task.id}.`);
  }

  if ((to === "DONE_CHILD" || to === "INTEGRATED") && task.ticket?.role !== "child") throw new EsspiError("BAD_TRANSITION", `${to} belongs to ticket workers only (task ${task.id}).`);
  if (to === "DEVELOPING" && from !== "DEVELOPING" && task.ticket?.role === "child") {
    // Engine authority, not a human approval: an active, unforged delegation for THIS child under the parent's CURRENT approved plan.
    const v = opts.store ? verifyDelegation(opts.store, s, task.id) : null;
    if (!v || !v.ok) throw new EsspiError("GATE_DELEGATION", `A ticket worker may develop only under a valid delegation from its ticket lead's approved plan${v && !v.ok ? ` (${v.reason})` : ""}. Nothing was changed.`);
  } else if (to === "DEVELOPING" && from !== "DEVELOPING") {
    if (!task.plan || !isApproved(s, task, "plan", task.plan.hash, opts.store)) {
      throw new EsspiError("GATE_PLAN", "Implementation requires an approved plan for the exact current plan version.");
    }
    // The feature the plan builds must be registered in the build plan (ensured by the engine when the plan was approved), bound to THIS plan version. A plan with no
    // registration record at all predates Beta.9 and is not blocked here.
    const reg = task.registration;
    if (reg && reg.mode !== "not-required" && reg.registeredFor !== task.plan.hash) {
      throw new EsspiError("GATE_REGISTRATION", `Development cannot start: the build-plan registration of "${reg.title}" has not been ensured for the approved plan (the engine does that when the plan is approved). Nothing was changed.`);
    }
  }
  if (to === "VERIFYING" && task.ticket?.role === "parent" && from !== "VERIFYING") {
    const open = (task.ticket.children ?? []).map((id) => s.tasks[id]).filter((c) => !c || c.state !== "INTEGRATED");
    if (open.length) throw new EsspiError("GATE_CHILDREN", `The ticket cannot be verified as a whole until every worker's commits are integrated into the ticket branch. Not integrated yet: ${open.map((c) => (c ? `team ${c.team} (${c.state})` : "a missing worker")).join(", ")}.`);
  }
  if (to === "REVISING" && from !== "REVISING") {
    // Two ways in, and nothing else: the developer approved THIS revision proposal, or an authorized-minor cycle was opened (a signed typed
    // feedback record or a bounded routine repair). A stale approval of an earlier proposal never counts (it must be the state we leave).
    const resumed = opts.reason === "spec-recover";                                                  // resuming the cycle the spec check interrupted: the SAME approval or authorization must still hold
    const byApproval = (from === "WAITING_REVISION_APPROVAL" || wasStopped || resumed) && !!task.revisions && isApproved(s, task, "revisions", task.revisions.hash, opts.store);
    const byAuto = (from === "PROPOSING_REVISIONS" || from === "VERIFYING" || wasStopped || resumed) && !!task.autoRevision;
    if (!byApproval && !byAuto) {
      throw new EsspiError("GATE_REVISIONS", "Applying revisions requires approval of the exact current revision proposal (or a developer-typed minor change request / a bounded routine repair).");
    }
  }
  if (to === "PREPARING_FINAL_REPORT" && ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"].includes(from) && !task.verification?.passed) {
    throw new EsspiError("GATE_VERIFICATION", "A published task goes back to the report only with a verification that passed and was kept; otherwise it must be verified again first.");
  }
  if (to === "COMPLETING" && from !== "COMPLETING") {
    // Blueprint's /complete (archive, build-plan update, work commit) is authorized by the very approval that authorizes the PR: the exact current report, signed.
    if (!task.report || !isApproved(s, task, "pr", task.report.hash, opts.store)) {
      throw new EsspiError("GATE_PR", "Blueprint's /complete needs PR Creation Approval for the exact current code version and PR metadata.");
    }
  }
  if (to === "PUBLISHING") {
    if (!task.report || !isApproved(s, task, "pr", task.report.hash, opts.store)) {
      throw new EsspiError("GATE_PR", "Publishing requires PR Creation Approval for the exact current code version and PR metadata.");
    }
    // A task started under the new order carries a completion record; it can be published only once the engine validated /complete. (No record = started before Beta.8, where
    // completion came first; `publish` itself then checks the Git evidence.)
    if (task.completion && task.completion.state !== "validated") {
      throw new EsspiError("GATE_COMPLETION", `Blueprint's /complete has not been validated for this task${task.completion.failure ? ` (${task.completion.failure.reason})` : ""}. Nothing is pushed until 'esspi complete-record' accepts it.`);
    }
  }
  if (to === "COMPLETED" && task.pr?.state !== "MERGED") {
    throw new EsspiError("GATE_MERGE", "A task is completed only after GitHub reports the PR as merged.");
  }

  if (stopping && !wasStopped) task.resumeTo = from;
  if (!stopping && wasStopped) { task.resumeTo = undefined; task.blockedReason = undefined; }
  markState(task, to);
}

export function resumeTarget(task: Task): TaskState {
  return task.resumeTo ?? "PLANNING";
}
