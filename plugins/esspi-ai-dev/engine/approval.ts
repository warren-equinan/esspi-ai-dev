// Human approvals. Records are bound to the exact content hash the human decided on, to one task,
// and signed (HMAC) so a corrupted or hand-edited record fails closed.
//
// Only the UserPromptSubmit hook calls recordDecision(): approvals come from messages the human typed,
// never from an agent. The CLI deliberately has no approve/reject command.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, ensureDir } from "./fsx.ts";
import type { Store } from "./state.ts";
import { markState, transition } from "./workflow.ts";
import { onPrApproved } from "./completion.ts";
import { ensureRegistration } from "./registration.ts";
import { writeOutcome } from "./outcome.ts";
import type { Approval, ApprovalType, Decision, State, Task, TaskState } from "./types.ts";
import { newId, now, shortHash } from "./util.ts";

function keyFor(store: Store): Buffer {
  const file = join(store.ctx.stateDir, "keys", "approval.key");
  if (!existsSync(file)) {
    ensureDir(join(store.ctx.stateDir, "keys"));
    // wx-style creation race is harmless: atomicWrite replaces with a complete key and all readers re-read.
    if (!existsSync(file)) atomicWrite(file, randomBytes(32).toString("hex"));
  }
  return Buffer.from(readFileSync(file, "utf8").trim(), "hex");
}

/** Generic signing with the coordinator's key (used for developer-typed authorizations as well as approvals). */
export function signText(store: Store, text: string): string { return createHmac("sha256", keyFor(store)).update(text).digest("hex"); }
export function verifyText(store: Store, text: string, sig: string): boolean {
  const expect = Buffer.from(signText(store, text), "hex"); const got = Buffer.from(String(sig), "hex");
  return got.length === expect.length && timingSafeEqual(got, expect);
}

const payload = (a: Omit<Approval, "sig">): string =>
  JSON.stringify([a.id, a.taskId, a.team, a.type, a.decision, a.hash, a.feedback ?? "", a.approver, a.at]);

export function sign(store: Store, a: Omit<Approval, "sig">): string {
  return createHmac("sha256", keyFor(store)).update(payload(a)).digest("hex");
}

function sigOk(store: Store, a: Approval): boolean {
  const { sig, ...rest } = a;
  const expect = Buffer.from(sign(store, rest), "hex");
  const got = Buffer.from(String(sig), "hex");
  return got.length === expect.length && timingSafeEqual(got, expect);
}

/** True when `id` is a genuine, untampered, developer-typed decision record for this task. Used to authorize a minor cycle from the developer's own feedback. */
export function genuineDecision(store: Store, s: State, taskId: string, id: string): Approval | undefined {
  const a = s.approvals.find((x) => x.id === id && x.taskId === taskId);
  return a && sigOk(store, a) ? a : undefined;
}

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

/**
 * True only if the latest decision for (task,type) is "approve", is bound to `currentHash`,
 * and carries a valid signature. Any mismatch (changed plan/code, other task, tampering) -> false.
 * Signature checking needs the store; callers without one use `isApprovedUnsigned` for hook-time reads.
 */
export function isApproved(s: State, task: Task, type: ApprovalType, currentHash: string, store?: Store): boolean {
  const recs = s.approvals.filter((a) => a.taskId === task.id && a.type === type);
  const last = recs[recs.length - 1];
  if (!last || last.decision !== "approve" || last.hash !== currentHash) return false;
  if (store && !sigOk(store, last)) return false;
  return true;
}

export interface DecisionResult { ok: boolean; message: string; task?: Task }

/** Record a human decision and apply its workflow consequence. Called by the approvals hook only. */
export function recordDecision(
  store: Store,
  args: { team: string; type: ApprovalType; decision: Decision; feedback?: string; expectHash?: string; approver?: string },
): DecisionResult {
  return store.mutate((s): DecisionResult => {
    const slot = s.teams[args.team];
    const task = slot?.activeTaskId ? s.tasks[slot.activeTaskId] : undefined;
    if (!task) return { ok: false, message: `Team ${args.team} has no active task.` };
    // A conflict resolution is decided as a REVISION proposal. The old `... conflicts` wording still works and is mapped onto it.
    if (args.type === "conflicts" && task.state === "WAITING_REVISION_APPROVAL" && task.revisions?.kind === "conflict") args = { ...args, type: "revisions" };
    if (!AWAITING[args.type](task)) {
      return { ok: false, message: `Team ${args.team} is not waiting for a ${args.type} decision (state: ${task.state}, sync: ${task.sync.state}).`, task };
    }
    const hash = subjectHash(task, args.type);
    if (!hash) return { ok: false, message: `Nothing to ${args.decision} yet: no ${args.type} version has been submitted.`, task };
    if (args.expectHash && !hash.startsWith(args.expectHash)) {
      return { ok: false, message: `Stale: you referred to ${args.expectHash}, but the current ${args.type} version is ${shortHash(hash)}. Review it and decide again.`, task };
    }

    const rec: Omit<Approval, "sig"> = {
      id: newId("A"), taskId: task.id, team: args.team, type: args.type, decision: args.decision,
      hash, feedback: args.feedback, approver: args.approver ?? process.env.USER ?? "developer", at: now(),
    };
    const signed = { ...rec, sig: sign(store, rec) };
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
