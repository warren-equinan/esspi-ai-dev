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
    s.approvals.push({ ...rec, sig: sign(store, rec) });
    applyConsequence(s, store, task, args.type, args.decision, args.feedback);
    store.event("approval", { task: task.id, team: args.team, type: args.type, decision: args.decision, hash: shortHash(hash) });
    return { ok: true, message: `${args.decision.toUpperCase()} recorded for team ${args.team} ${args.type} (version ${shortHash(hash)}). Task state: ${task.state}.`, task };
  });
}

function applyConsequence(s: State, store: Store, task: Task, type: ApprovalType, decision: Decision, feedback?: string): void {
  const go = (to: TaskState): void => transition(s, task, to, { store });
  const block = (resumeTo: TaskState, why: string): void => {
    markState(task, "BLOCKED");
    task.resumeTo = resumeTo;
    task.blockedReason = why;
  };
  if (type === "plan") {
    if (decision === "approve") go("DEVELOPING");
    else if (decision === "revise") { task.planFeedback = feedback; go("PLANNING"); }
    else { markState(task, "CANCELLED"); task.blockedReason = "plan rejected"; releaseSlot(s, task); }
  } else if (type === "revisions") {
    if (decision === "approve") go("REVISING");
    else if (decision === "revise") { task.revisionFeedback = feedback; go("PROPOSING_REVISIONS"); }
    else block("PROPOSING_REVISIONS", "revisions rejected; required issues remain unresolved and block publication");
  } else if (type === "pr") {
    if (decision === "approve") go("PUBLISHING");
    else if (decision === "revise") { task.revisionFeedback = feedback; go("PROPOSING_REVISIONS"); }
    else block("PROPOSING_REVISIONS", "PR creation rejected; nothing was pushed");
  } else {
    // conflicts
    if (decision === "approve") task.sync.state = "SYNCING";
    else if (decision === "revise") { task.sync.state = "CONFLICT"; task.sync.note = feedback; }
    else task.sync.state = "BLOCKED";
  }
}

export function releaseSlot(s: State, task: Task): void {
  const slot = s.teams[task.team];
  if (slot && slot.activeTaskId === task.id) {
    slot.activeTaskId = null;
    slot.lastTaskId = task.id;
  }
}
