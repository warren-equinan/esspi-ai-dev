// Delegation authority: how a ticket's human-approved plan lets the ENGINE start child workers, and what that does and does not authorize.
//
// THE RULE THIS FILE EXISTS TO KEEP: a delegation is not an approval. It is a separate, engine-signed record that
//   - is issued only while a person's genuine, untampered, current approval of the PARENT plan exists, and that plan's text names this exact split;
//   - names ONE child, the parent it belongs to, the ticket, the worker's branch/worktree, and the paths it may change (ownership) and may only read;
//   - lasts only as long as the parent plan it came from, and ends (superseded or revoked) the moment that plan changes, is withdrawn or ends;
//   - never appears in `state.approvals`, never satisfies `isApproved`, and grants nothing a person must decide: plan, revisions, conflict resolution and
//     pull-request approval of the child still need the person, exactly as for an independent team.
// Everything here is deterministic. The AI proposes (delegation.json); this code checks, signs, verifies and ends. The signing key is the same one that protects
// approvals (agents cannot read it), under a different domain prefix so a delegation signature can never be mistaken for an approval signature.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { genuineDecision, isApproved, signText, verifyText } from "./approvalcore.ts";
import { canon, globMatch, hashOf, validateProposal, type Proposal } from "./delegation.ts";
import { isDevTeamKey, isLeadId } from "./identity.ts";
import type { Store } from "./state.ts";
import { hasTicketSchema, type ApprovalType, type Delegation, type State, type Task, type TaskState } from "./types.ts";
import { EsspiError, newId, now } from "./util.ts";
import { markState } from "./workflow.ts";

export const SIGN_DOMAIN = "esspi-delegation-v1:";
export const DELEGATION_APPROVER = "engine:ticket-plan" as const;
/** What a delegation can ever allow. Everything a person decides is deliberately absent. */
export const DELEGATION_GRANTS = ["start-child", "work-within-scope"] as const;
export const HUMAN_ONLY: readonly ApprovalType[] = ["plan", "revisions", "pr", "conflicts"];

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const ENDED: string[] = ["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"];
const FORK = /^[0-9a-f]{40}$/;

// ------------------------------------------------------------------------------------------------------------------ signing
const bodyOf = (d: Omit<Delegation, "sig">): string => SIGN_DOMAIN + canon(d);
export function signDelegation(store: Store, d: Omit<Delegation, "sig">): string { return signText(store, bodyOf(d)); }
export function delegationSigOk(store: Store, d: Delegation): boolean {
  if (!d || typeof d !== "object" || typeof d.sig !== "string") return false;
  const { sig, ...rest } = d;
  try { return verifyText(store, bodyOf(rest), sig); } catch { return false; }
}
const resign = (store: Store, d: Delegation): void => { const { sig: _old, ...rest } = d; d.sig = signDelegation(store, rest); };

/** The scope a child is held to, as one hash: what it owns, what it may only read, what it waits for. */
export const scopeHashOf = (ownership: string[], readOnly: string[], dependsOn: string[]): string => hashOf({ ownership: [...ownership].sort(), readOnly: [...readOnly].sort(), dependsOn: [...dependsOn].sort() });

// ------------------------------------------------------------------------------------------------------------------ slots
const occupies = (s: State, team: string, except?: string): boolean => {
  const slot = s.teams[team];
  if (slot?.activeTaskId && slot.activeTaskId !== except) { const t = s.tasks[slot.activeTaskId]; if (!t || !ENDED.includes(t.state)) return true; }       // an unknown task in a slot is treated as occupying it
  return Object.values(s.tasks).some((t) => t.id !== except && t.team === team && !ENDED.includes(t.state));
};
/** Development slots currently working (tickets' children and independent teams together). A ticket lead is not a development team. */
export const activeDevTeams = (s: State): number => Object.values(s.tasks).filter((t) => isDevTeamKey(t.team) && !ENDED.includes(t.state)).length;

/**
 * Choose `count` free numbered slots for a ticket's children: the lowest numbers that nothing occupies. An independent team's slot (or any slot holding an unfinished
 * task, or a task that cannot be found) is never taken, never queued behind and never reassigned. Returns null when there are not enough free slots under the ceiling.
 */
export function pickChildSlots(s: State, count: number, ceiling?: number): string[] | null {
  if (!Number.isInteger(count) || count < 1) return null;
  if (ceiling !== undefined && activeDevTeams(s) + count > ceiling) return null;
  const out = freeSlotList(s, count);
  return out.length === count ? out : null;
}
/** The lowest numbered slots nothing occupies (at most `limit`, default all 64). Read-only: this is what `esspi ticket capacity` reports and what activation takes from. */
export function freeSlotList(s: State, limit = 64): string[] {
  const out: string[] = [];
  for (let n = 1; out.length < limit && n <= 64; n++) if (!occupies(s, String(n))) out.push(String(n));
  return out;
}
/** Bind a free slot to a child task, inside the caller's state write. Throws SLOT_OCCUPIED rather than ever displacing anything. */
export function claimChildSlot(s: State, team: string, taskId: string): void {
  if (!isDevTeamKey(team)) throw new EsspiError("BAD_TEAM", `'${team}' is not a development team slot.`);
  if (occupies(s, team, taskId)) throw new EsspiError("SLOT_OCCUPIED", `Team ${team} is in use. A ticket worker never takes a slot that holds a team's work.`);
  const prev = s.teams[team]; s.teams[team] = { id: team, activeTaskId: taskId, ...(prev?.lastTaskId ? { lastTaskId: prev.lastTaskId } : {}) };
}

// ------------------------------------------------------------------------------------------------------------------ the plan the person approved
const PROPOSAL_LINE = (h: string): RegExp => new RegExp(`^Delegation proposal \\(sha256\\): ${h}[ \\t]*$`, "m");
/** The line the parent's plan text must carry so that what the person approves names the exact split. */
export const proposalLine = (hash: string): string => `Delegation proposal (sha256): ${hash}`;

export const DELEG_BEGIN = "<!-- esspi:delegation:begin -->", DELEG_END = "<!-- esspi:delegation:end -->";
/** Remove an earlier delegation block (and any stray proposal line) from a plan text, so a resubmitted plan carries exactly one, computed from the file as it is NOW. */
export const stripDelegationBlock = (t: string): string => t.replace(new RegExp(`${DELEG_BEGIN}[\\s\\S]*?${DELEG_END}\\s*`, "g"), "").replace(/^Delegation proposal \(sha256\): [0-9a-f]{64}[ \t]*\n?/gm, "").trimEnd();
/**
 * What the person reads and approves: every worker, what it may change, what it may only read, what it waits for, and the exact hash of the proposal. The ENGINE writes this
 * block at plan-submit from delegation.json; the planning agent never has to (and cannot) state a hash, and the approved text always names the file's current content.
 */
/** Waves of workers that can run at the same time: wave 1 has no dependency, wave n waits for something in an earlier wave. Pure; the proposal is already known to be acyclic. */
export function waves(p: Proposal): string[][] {
  const level = new Map<string, number>(); const byKey = new Map(p.children.map((c) => [c.key, c]));
  const lv = (k: string, seen: string[] = []): number => {
    if (level.has(k)) return level.get(k)!; if (seen.includes(k)) return 1;
    const l = 1 + Math.max(0, ...(byKey.get(k)?.dependsOn ?? []).map((d) => lv(d, [...seen, k]))); level.set(k, l); return l;
  };
  const out: string[][] = [];
  for (const c of p.children) { const l = lv(c.key); (out[l - 1] ??= []).push(c.key); }
  return out.map((w) => w ?? []);
}
export function delegationBlock(p: Proposal, hash: string, ceiling?: number): string {
  const w = waves(p);
  const lines = [DELEG_BEGIN, "## Delegation (computed by ESSPI from delegation.json)",
    `Recommended workers: ${p.children.length}${ceiling !== undefined ? ` (ceiling ${ceiling}: a ceiling, not a target)` : ""}. Ticket ${p.ticketId}, integrated in this order: ${p.integrationOrder.join(" -> ")}.`];
  if (p.rationale?.trim()) lines.push(`Why this many: ${p.rationale.trim().replace(/\s*\n\s*/g, " ")}`);
  lines.push(`Parallel work: ${w.map((ks, i) => i === 0 ? `${ks.join(", ")} start together` : `${ks.join(", ")} start after their dependencies are integrated`).join("; then ")}.`);
  if (p.contracts?.length) lines.push(`Shared interfaces (read-only for every worker; the lead owns them): ${p.contracts.join(", ")}`);
  for (const c of p.children) lines.push(`- [${c.key}] ${c.title}${c.summary ? ` — ${c.summary.trim().replace(/\s*\n\s*/g, " ")}` : ""}: may change ${c.ownership.join(", ")}${c.readOnly?.length ? `; read-only ${c.readOnly.join(", ")}` : ""}${c.dependsOn?.length ? `; depends on ${c.dependsOn.join(", ")} (starts after it is integrated)` : "; no dependencies"}; criteria ${c.criteria.join(", ")}`);
  lines.push("Workers never run Blueprint's /complete, never touch the build plan or the specification, and never open a pull request: the ticket lead does that once.", proposalLine(hash), DELEG_END);
  return lines.join("\n");
}

/** The text of the parent's submitted plan, if it still hashes to the hash the person approved (a plan file edited after submission is not what was approved). */
function approvedPlanText(parent: Task): string | null {
  const p = parent.plan; if (!p) return null;
  let text: string; try { text = readFileSync(p.file, "utf8"); } catch { return null; }
  const again = sha256(text + "\n#files:" + p.files.join(",") + "\n#spec-contract:" + (p.specContract?.hash ?? "none"));
  return again === p.hash ? text : null;
}

interface Bound { parent: Task; approvalId: string }
/**
 * Is there, right now, a genuine human approval of the parent's CURRENT plan? Returns the parent and that approval's id, or the reason there is not.
 * Signature, type, decision and hash are all checked, and the latest decision must still be an approval.
 */
function humanApprovalOf(store: Store, s: State, parentId: string): { ok: true; v: Bound } | { ok: false; code: string; reason: string } {
  const parent = s.tasks[parentId];
  if (!parent) return { ok: false, code: "NO_PARENT", reason: `parent task ${parentId} does not exist` };
  if (parent.ticket?.role !== "parent" || !isLeadId(parent.team)) return { ok: false, code: "NOT_A_PARENT", reason: `task ${parentId} is not a ticket lead's task` };
  if (!parent.plan) return { ok: false, code: "NO_PLAN", reason: "the ticket lead has no submitted plan" };
  const recs = s.approvals.filter((a) => a.taskId === parent.id && a.type === "plan");
  const last = recs[recs.length - 1];
  if (!last || last.decision !== "approve") return { ok: false, code: "NOT_APPROVED", reason: "the person has not approved the ticket plan" };
  if (/^engine:/i.test(last.approver)) return { ok: false, code: "NOT_HUMAN", reason: "that approval was not made by a person" };
  if (last.hash !== parent.plan.hash) return { ok: false, code: "STALE_PLAN", reason: "the ticket plan changed after it was approved; it must be approved again" };
  if (!genuineDecision(store, s, parent.id, last.id) || !isApproved(s, parent, "plan", parent.plan.hash, store)) return { ok: false, code: "FORGED_APPROVAL", reason: "the plan approval record fails its signature check" };
  return { ok: true, v: { parent, approvalId: last.id } };
}

// ------------------------------------------------------------------------------------------------------------------ issuing
export interface ChildSpec { key: string; childTaskId: string; childTeam: string; worktree: string; branch: string; forkSha: string }
export interface IssueArgs { parentTaskId: string; proposal: unknown; ticketSha256: string; children: ChildSpec[]; pluginVersion: string }

/**
 * Issue one delegation per child, all or none, in ONE state write. Requires schema 2 (it never migrates by itself: activation is a separate, checked step).
 * Re-checks everything itself; nothing the caller says about the proposal or the approval is trusted.
 */
export const issueDelegations = (store: Store, a: IssueArgs): Delegation[] => store.mutate((s) => issueIn(store, s, a));
/** The same, inside a state write the caller already holds (ticket activation reserves slots and issues delegations in ONE write). */
export function issueIn(store: Store, s: State, a: IssueArgs): Delegation[] {
  {
    if (!hasTicketSchema(s)) throw new EsspiError("SCHEMA_NOT_ACTIVE", "Ticket delegation needs the collaborative ticket state, which has not been activated for this repository.");
    const h = humanApprovalOf(store, s, a.parentTaskId);
    if (!h.ok) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: ${h.reason}.`);
    const { parent, approvalId } = h.v;
    if (ENDED.includes(parent.state)) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: the ticket lead's task is ${parent.state}.`);
    if (!/^[0-9a-f]{64}$/.test(a.ticketSha256)) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: the ticket file hash is not a sha256.");
    if (parent.ticket!.ticketSha256 && parent.ticket!.ticketSha256 !== a.ticketSha256) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: the ticket file changed since the plan was made.");
    const v = validateProposal(a.proposal, { maxTeams: store.config().ticket.maxTeams, planFiles: parent.plan!.files });
    if (!v.ok) throw new EsspiError("DELEGATION_INVALID", `delegation.json is not valid, so no delegation was issued:\n- ${v.errors.join("\n- ")}`);
    if (v.proposal.ticketId !== parent.ticket!.ticketId) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: the proposal is for ticket ${v.proposal.ticketId}, the plan is for ${parent.ticket!.ticketId}.`);
    const text = approvedPlanText(parent);
    if (text === null) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: the approved plan text cannot be read back unchanged.");
    if (!PROPOSAL_LINE(v.hash).test(text)) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: the plan the person approved does not name this split (its 'Delegation proposal' line is missing or different).");
    // A revocation lasts for the approval it ended: authority comes back only through a NEW human approval, never by asking the engine again.
    if ((s.delegations ?? []).some((d) => d.parentTaskId === parent.id && d.status === "revoked" && d.parentApprovalId === approvalId)) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: delegations under this plan approval were revoked. The person must approve the plan again.");
    // A worker whose commits are already integrated is finished; a re-issue after a plan re-approval covers only the others.
    const integratedKeys = new Set(Object.values(s.tasks).filter((t) => t.ticket?.role === "child" && t.ticket.parent === parent.id && t.state === "INTEGRATED").map((t) => t.ticket!.key));
    const remaining = v.proposal.children.filter((c) => !integratedKeys.has(c.key));
    // Idempotent: the same split already delegated for this very plan returns what exists.
    const live = (s.delegations ?? []).filter((d) => d.parentTaskId === parent.id && d.status === "active");
    if (live.length) {
      const same = live.length === remaining.length && live.every((d) => d.proposalHash === v.hash && d.parentPlanHash === parent.plan!.hash && delegationSigOk(store, d));
      if (same) return live;
      throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: this ticket already has active delegations for a different plan or split. End them first (they end by themselves when the plan changes).");
    }
    // Every child spec matches exactly one proposal child, and its task is a genuine, unclaimed ticket child bound to its slot.
    const byKey = new Map(remaining.map((c) => [c.key, c]));
    if (a.children.length !== byKey.size || new Set(a.children.map((c) => c.key)).size !== a.children.length) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: the children do not match the proposal one to one.");
    const teams = new Set<string>(); const tasksSeen = new Set<string>();
    for (const c of a.children) {
      if (!byKey.has(c.key)) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: '${c.key}' is not a child of the proposal.`);
      if (teams.has(c.childTeam) || tasksSeen.has(c.childTaskId)) throw new EsspiError("DELEGATION_REFUSED", "No delegation was issued: two children share a team or a task.");
      teams.add(c.childTeam); tasksSeen.add(c.childTaskId);
      if (!isDevTeamKey(c.childTeam)) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: '${c.childTeam}' is not a development team slot.`);
      if (!FORK.test(c.forkSha)) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: child '${c.key}' has no valid fork commit.`);
      const t = s.tasks[c.childTaskId];
      if (!t) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: child task ${c.childTaskId} does not exist.`);
      if (t.ticket?.role !== "child" || t.ticket.parent !== parent.id || t.ticket.ticketId !== parent.ticket!.ticketId || t.ticket.key !== c.key) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: task ${t.id} is not child '${c.key}' of this ticket (an independent team's task can never be delegated to).`);
      if (t.team !== c.childTeam || t.worktree !== c.worktree || t.branch !== c.branch) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: child '${c.key}' does not match its task's team, worktree and branch.`);
      if (s.teams[c.childTeam]?.activeTaskId !== t.id) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: team ${c.childTeam} is not held by child '${c.key}'.`);
      if (Object.values(s.tasks).some((o) => o.id !== t.id && o.team === c.childTeam && !ENDED.includes(o.state))) throw new EsspiError("SLOT_OCCUPIED", `No delegation was issued: team ${c.childTeam} also holds another unfinished task.`);
      if (ENDED.includes(t.state)) throw new EsspiError("DELEGATION_REFUSED", `No delegation was issued: child task ${t.id} is ${t.state}.`);
    }
    const at = now(); const out: Delegation[] = [];
    for (const c of a.children) {
      const p = byKey.get(c.key)!; const ownership = [...p.ownership]; const readOnly = [...(p.readOnly ?? []), ...(v.proposal.contracts ?? [])]; const dependsOn = [...(p.dependsOn ?? [])];
      const rec: Omit<Delegation, "sig"> = {
        id: newId("D"), v: 1, ticketId: parent.ticket!.ticketId, parentTaskId: parent.id, parentApprovalId: approvalId, parentPlanHash: parent.plan!.hash,
        ticketSha256: a.ticketSha256, proposalHash: v.hash, childKey: c.key, childTaskId: c.childTaskId, childTeam: c.childTeam, worktree: c.worktree, branch: c.branch, forkSha: c.forkSha,
        ownership, readOnly, dependsOn, scopeHash: scopeHashOf(ownership, readOnly, dependsOn), pluginVersion: a.pluginVersion, approver: DELEGATION_APPROVER, status: "active", issuedAt: at,
      };
      out.push({ ...rec, sig: signDelegation(store, rec) });
    }
    (s.delegations ??= []).push(...out);
    parent.ticket!.children = [...new Set([...(parent.ticket!.children ?? []), ...a.children.map((c) => c.childTaskId)])];
    store.event("delegations-issued", { ticket: parent.ticket!.ticketId, parent: parent.id, children: out.length, proposal: v.hash.slice(0, 12) });
    return out;
  }
}

// ------------------------------------------------------------------------------------------------------------------ verifying
export type Verdict = { ok: true; delegation: Delegation } | { ok: false; code: string; reason: string };
const no = (code: string, reason: string): Verdict => ({ ok: false, code, reason });

/**
 * May this task act as a delegated ticket worker right now? Every condition is re-derived from the state: nothing is cached. Fails closed.
 * Passing this means ONLY that the child may work within its scope. It says nothing about any approval.
 */
export function verifyDelegation(store: Store, s: State, childTaskId: string): Verdict {
  const mine = (s.delegations ?? []).filter((d) => d && d.childTaskId === childTaskId);
  const active = mine.filter((d) => d.status === "active");
  if (active.length === 0) return no(mine.length ? "ENDED" : "NO_DELEGATION", mine.length ? `the delegation for this task has ended (${mine[mine.length - 1]!.endedReason ?? mine[mine.length - 1]!.status})` : "this task has no delegation");
  if (active.length > 1) return no("AMBIGUOUS", "more than one active delegation names this task");
  const d = active[0]!;
  if (!delegationSigOk(store, d)) return no("FORGED", "the delegation fails its signature check");
  if (d.v !== 1 || d.approver !== DELEGATION_APPROVER) return no("FORGED", "the delegation is not an engine-issued record");
  if (d.scopeHash !== scopeHashOf(d.ownership, d.readOnly, d.dependsOn)) return no("SCOPE_CHANGED", "the delegation's scope does not match its scope hash");
  const child = s.tasks[d.childTaskId];
  if (!child) return no("NO_CHILD", "the child task does not exist");
  if (child.ticket?.role !== "child" || child.ticket.parent !== d.parentTaskId || child.ticket.ticketId !== d.ticketId || child.ticket.key !== d.childKey) return no("WRONG_CHILD", "the task is not the child this delegation names");
  if (child.team !== d.childTeam || !isDevTeamKey(child.team) || child.worktree !== d.worktree || child.branch !== d.branch) return no("WRONG_CHILD", "the task's team, worktree or branch differs from the delegation");
  if (s.teams[d.childTeam]?.activeTaskId !== child.id) return no("SLOT_MISMATCH", `team ${d.childTeam} is not held by this task`);
  if (ENDED.includes(child.state)) return no("CHILD_ENDED", `the child task is ${child.state}`);
  if (s.delegations!.some((o) => o !== d && o.status === "active" && o.childTeam === d.childTeam)) return no("AMBIGUOUS", `team ${d.childTeam} appears in two active delegations`);
  const h = humanApprovalOf(store, s, d.parentTaskId);
  if (!h.ok) return no(h.code, h.reason);
  const { parent } = h.v;
  if (parent.ticket!.ticketId !== d.ticketId) return no("CROSS_TICKET", "the parent belongs to a different ticket");
  if (!(parent.ticket!.children ?? []).includes(child.id)) return no("WRONG_CHILD", "the parent does not list this task as its child");
  if (d.parentPlanHash !== parent.plan!.hash || d.parentApprovalId !== h.v.approvalId) return no("STALE_PLAN", "the delegation was issued for an earlier approval of the ticket plan");
  if (ENDED.includes(parent.state)) return no("PARENT_ENDED", `the ticket lead's task is ${parent.state}`);
  return { ok: true, delegation: d };
}
export const isDelegated = (store: Store, s: State, childTaskId: string): boolean => verifyDelegation(store, s, childTaskId).ok;

/** Is this path inside the child's ownership? (Read-only paths and everything else: no.) */
export const owns = (d: Delegation, path: string): boolean => d.ownership.some((p) => globMatch(p, path));
export const readOnlyPath = (d: Delegation, path: string): boolean => d.readOnly.some((p) => globMatch(p, path));

// ------------------------------------------------------------------------------------------------------------------ ending
function end(store: Store, d: Delegation, status: "superseded" | "revoked", reason: string): void {
  if (d.status !== "active") return;
  d.status = status; d.endedAt = now(); d.endedReason = reason; resign(store, d);
  store.event("delegation-ended", { delegation: d.id, child: d.childTaskId, status, reason: reason.slice(0, 80) });
}

/**
 * End every active delegation that no longer stands. Run inside the caller's state write whenever a parent's plan or a task's state may have changed.
 * It only ENDS records; it never creates, renews or re-activates one (a new plan approval needs a new, explicit issue).
 *   plan changed or approval withdrawn  -> superseded      parent ended or gone, child ended or gone, record forged -> revoked
 */
export function reconcileIn(store: Store, s: State): { superseded: string[]; revoked: string[] } {
  const superseded: string[] = []; const revoked: string[] = [];
  for (const d of s.delegations ?? []) {
    if (d.status !== "active") continue;
    const parent = s.tasks[d.parentTaskId]; const child = s.tasks[d.childTaskId];
    if (!delegationSigOk(store, d)) { end(store, d, "revoked", "record failed its signature check"); revoked.push(d.id); pauseWorker(s, d.childTaskId, "its delegation failed a signature check"); continue; }
    if (!parent || ENDED.includes(parent.state)) { end(store, d, "revoked", "the ticket lead's task ended"); revoked.push(d.id); pauseWorker(s, d.childTaskId, "the ticket lead's task ended"); continue; }
    if (!child || ENDED.includes(child.state)) { end(store, d, "revoked", "the child task ended"); revoked.push(d.id); continue; }
    const h = humanApprovalOf(store, s, d.parentTaskId);
    if (!h.ok || h.v.approvalId !== d.parentApprovalId || parent.plan!.hash !== d.parentPlanHash) {
      const why = h.ok ? "the ticket plan was approved again or changed" : h.reason;
      end(store, d, "superseded", why); superseded.push(d.id); pauseWorker(s, d.childTaskId, `${why}; it resumes only after the ticket plan is approved and its delegation re-issued`);
    }
  }
  return { superseded, revoked };
}

/**
 * A worker whose authority just ended stops where it is (work and commits are kept). Finished work (INTEGRATED) and tasks already stopped are left alone.
 * The pause is STATE, not a message: the guard refuses edits to a PAUSED task and the worker's hand-off, sync and launch checks re-read the state, so a worker that never hears
 * about the pause still cannot work on. The ticket lead is told by the command that caused it, and `esspi ticket status` shows it (with the reason) to everyone.
 */
const PAUSABLE: TaskState[] = ["INITIALIZING", "DEVELOPING", "VERIFYING", "REVISING", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "ADVANCED_REVIEW", "DONE_CHILD"];
export function pauseWorker(s: State, taskId: string, why: string): void {
  const t = s.tasks[taskId];
  if (!t || !PAUSABLE.includes(t.state)) return;
  const from = t.state; markState(t, "PAUSED"); t.resumeTo = from; t.blockedReason = `Paused by ESSPI: ${why}.`;
}
export const reconcileDelegations = (store: Store): { superseded: string[]; revoked: string[] } => store.mutate((s) => reconcileIn(store, s));

/** Revoke one child's delegation (for example, the person cancels that worker). Returns false when it had none active. */
export function revokeDelegation(store: Store, childTaskId: string, reason: string): boolean {
  return store.mutate((s) => { let hit = false; for (const d of s.delegations ?? []) if (d.childTaskId === childTaskId && d.status === "active") { end(store, d, "revoked", reason); hit = true; pauseWorker(s, childTaskId, reason); } return hit; });
}
/** Revoke every active delegation of a ticket. */
export function revokeTicket(store: Store, parentTaskId: string, reason: string): number {
  return store.mutate((s) => { let n = 0; for (const d of s.delegations ?? []) if (d.parentTaskId === parentTaskId && d.status === "active") { end(store, d, "revoked", reason); n++; pauseWorker(s, d.childTaskId, reason); } return n; });
}

export type { Proposal };
