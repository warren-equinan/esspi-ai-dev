// Human approvals. Records are bound to the exact content hash the human decided on, to one task,
// and signed (HMAC) so a corrupted or hand-edited record fails closed.
//
// Only the UserPromptSubmit hook calls recordDecision(): approvals come from messages the human typed,
// never from an agent. The CLI deliberately has no approve/reject command.
import { sign, signVia } from "./approvalcore.ts";
import type { Store } from "./state.ts";
import { markState, transition } from "./workflow.ts";
import { onPrApproved } from "./completion.ts";
import { ensureRegistration } from "./registration.ts";
import { writeOutcome } from "./outcome.ts";
import type { Approval, ApprovalType, Decision, State, Task, TaskState } from "./types.ts";
import { newId, now, shortHash } from "./util.ts";

export { genuineDecision, isApproved, sign, signText, verifyText } from "./approvalcore.ts";

/** The hash of what is currently awaiting a decision of this type, or undefined if nothing is. */
export function subjectHash(task: Task, type: ApprovalType): string | undefined {
  switch (type) {
    case "plan": return task.plan?.hash;
    case "revisions": return task.revisions?.hash;
    case "pr": return task.report?.hash;
    case "conflicts": return task.conflict?.hash;
  }
}

const AWAITING: Record<ApprovalType, (t: Task) => boolean> = {
  plan: (t) => t.state === "WAITING_PLAN_APPROVAL",
  revisions: (t) => t.state === "WAITING_REVISION_APPROVAL",
  pr: (t) => t.state === "WAITING_PR_CREATION_APPROVAL",
  conflicts: (t) => t.sync.state === "WAITING_CONFLICT_APPROVAL",
};

export interface DecisionResult { ok: boolean; message: string; task?: Task }

/** What a decision would act on right now, or why it cannot be made. Read-only: the hook uses it to bind a claim, recordDecision to judge it. `bind` is what the claim was made against. */
export type DecisionCheck = { ok: false; message: string; task?: Task } | { ok: true; task: Task; type: ApprovalType; hash: string };
export function checkDecision(s: State, args: { team: string; type: ApprovalType; decision: Decision; expectHash?: string; bind?: { taskId: string; type: ApprovalType; hash: string } }): DecisionCheck {
  const slot = s.teams[args.team];
  const task = slot?.activeTaskId ? s.tasks[slot.activeTaskId] : undefined;
  if (!task) return { ok: false, message: `Team ${args.team} has no active task.` };
  let type = args.type;
  // A conflict resolution is decided as a REVISION proposal. The old `... conflicts` wording still works and is mapped onto it.
  if (type === "conflicts" && task.state === "WAITING_REVISION_APPROVAL" && task.revisions?.kind === "conflict") type = "revisions";
  if (!AWAITING[type](task)) {
    return { ok: false, message: `Team ${args.team} is not waiting for a ${type} decision (state: ${task.state}, sync: ${task.sync.state}).`, task };
  }
  const hash = subjectHash(task, type);
  if (!hash) return { ok: false, message: `Nothing to ${args.decision} yet: no ${type} version has been submitted.`, task };
  if (args.expectHash && !hash.startsWith(args.expectHash)) {
    return { ok: false, message: `Stale: you referred to ${args.expectHash}, but the current ${type} version is ${shortHash(hash)}. Review it and decide again.`, task };
  }
  // Beta.16: a decision that was submitted for one task and one version is never applied to another (the plan or report changed, or the team has a new task, since you typed it).
  if (args.bind && (args.bind.taskId !== task.id || args.bind.type !== type || args.bind.hash !== hash)) {
    return { ok: false, message: `Stale: you decided on ${type} version ${shortHash(args.bind.hash)}${args.bind.taskId !== task.id ? " of an earlier task" : ""}, but the current ${type} version is ${shortHash(hash)}. Nothing was approved; review the current one and decide again.`, task };
  }
  return { ok: true, task, type, hash };
}

/** Record a human decision and apply its workflow consequence. Called by the approvals hook only. */
export function recordDecision(
  store: Store,
  args: { team: string; type: ApprovalType; decision: Decision; feedback?: string; expectHash?: string; approver?: string; via?: { session: string; prompt: string }; bind?: { taskId: string; type: ApprovalType; hash: string } },
): DecisionResult {
  if (/^engine:/i.test(String(args.approver ?? ""))) return { ok: false, message: "An approval can only be recorded for a person; 'engine:' identities cannot approve." };
  return store.mutate((s): DecisionResult => {
    const c = checkDecision(s, args);
    if (!c.ok) return { ok: false, message: c.message, ...(c.task ? { task: c.task } : {}) };
    const { task, hash } = c; args = { ...args, type: c.type };

    const rec: Omit<Approval, "sig"> = {
      id: newId("A"), taskId: task.id, team: args.team, type: args.type, decision: args.decision,
      hash, feedback: args.feedback, approver: args.approver ?? process.env.USER ?? "developer", at: now(),
    };
    const signed: Approval = { ...rec, sig: sign(store, rec), ...(args.via ? { via: args.via, viaSig: signVia(store, rec.id, args.via) } : {}) };
    s.approvals.push(signed);
    applyConsequence(s, store, task, args.type, args.decision, args.feedback, signed);
    store.event("approval", { task: task.id, team: args.team, type: args.type, decision: args.decision, hash: shortHash(hash) });
    const note = task.clarification && args.type === "pr" ? " The PR was NOT approved: ask the developer what to change (or to cancel) before doing anything else." : "";
    return { ok: true, message: `${args.decision.toUpperCase()} recorded for team ${args.team} ${args.type} (version ${shortHash(hash)}). Task state: ${task.state}.${note}`, task };
  });
}

function applyConsequence(s: State, store: Store, task: Task, type: ApprovalType, decision: Decision, feedback: string | undefined, rec: Approval): void {
  const go = (to: TaskState): void => transition(s, task, to, { store });
  const block = (resumeTo: TaskState, why: string): void => {
    markState(task, "BLOCKED");
    task.resumeTo = resumeTo;
    task.blockedReason = why;
  };
  if (type === "plan") {
    if (decision === "approve") { ensureRegistration(store, s, task); go("DEVELOPING"); }       // the approved registration becomes a fact in the committed baseline first (it throws, and nothing is recorded, when that is not safe)
    else if (decision === "revise") { task.planFeedback = feedback; go("PLANNING"); }
    else { markState(task, "CANCELLED"); task.blockedReason = "plan rejected"; releaseSlot(s, task); writeOutcome(store.ctx.stateDir, task); }
  } else if (type === "revisions") {
    const conflict = task.revisions?.kind === "conflict";
    if (decision === "approve") { if (conflict) task.sync.state = "SYNCING"; go("REVISING"); }
    else if (decision === "revise") { task.revisionFeedback = feedback; if (conflict) task.sync.state = "CONFLICT"; go("PROPOSING_REVISIONS"); }
    else { if (conflict) task.sync.state = "BLOCKED"; block("PROPOSING_REVISIONS", conflict ? "conflict resolution rejected; the branch stays unsynchronized and cannot be published" : "revisions rejected; required issues remain unresolved and block publication"); }
  } else if (type === "pr") {
    task.clarification = undefined;
    // PR Creation Approval authorizes BOTH Blueprint's /complete and the push + PR. Whether /complete still has to run is read from Git, and its claim is made in this same write.
    if (decision === "approve") go(onPrApproved(store, task, rec.id));
    else if (decision === "revise" || (decision === "reject" && feedback)) {
      // The developer's own typed change request. It stays PROPOSING_REVISIONS (the strict path) until the orchestrator routes it with
      // `esspi feedback-route`; only that command can open a minor cycle, and only from this signed record.
      task.revisionFeedback = feedback;
      task.feedback = { approvalId: rec.id, text: feedback!, reportHash: rec.hash, codeId: task.report?.codeId ?? "", at: rec.at };
      go("PROPOSING_REVISIONS");
    } else {
      task.clarification = { at: rec.at, reason: "You declined the PR without saying what to change." };   // pause: nothing pushed, state unchanged, ask for clarification
    }
  } else {
    // conflicts
    if (decision === "approve") task.sync.state = "SYNCING";
    else if (decision === "revise") { task.sync.state = "CONFLICT"; task.sync.note = feedback; }
    else task.sync.state = "BLOCKED";
  }
}

export function releaseSlot(s: State, task: Task): void {
  // The task ended (cancelled, completed, failed): its plan-derived preview authorization ends with it.
  for (const a of s.authorizations ?? []) if (a.taskId === task.id && !a.consumedAt) a.consumedAt = new Date().toISOString();
  const slot = s.teams[task.team];
  if (slot && slot.activeTaskId === task.id) {
    slot.activeTaskId = null;
    slot.lastTaskId = task.id;
  }
}
