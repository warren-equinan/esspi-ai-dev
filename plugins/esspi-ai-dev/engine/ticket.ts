// The collaborative ticket lifecycle: deterministic, no model calls. A ticket file is analysed by the existing team (the lead, `T<n>`), which PROPOSES a split in
// delegation.json; everything below validates and carries it out.
//
//   start        the lead's task, the ticket text copied and hashed, this session registered, schema 3 activated (only after the pre-flight check)
//   activate     after a person approved the lead's plan, and that plan names this exact proposal (its sha-256): in ONE state write, free numbered slots are reserved,
//                the workers' task records are created, and one engine-signed delegation per worker is issued. Worktrees are created afterwards, idempotently.
//   handoff      a worker's internal "I am finished": scope checked against Git, clean tree, verified code, committed. State DONE_CHILD. This is NOT Blueprint's /complete.
//   integrate    the lead's coordinator takes a handed-off worker's commits into the ticket branch, by fast-forward only, after re-checking everything against Git.
//   sync-child   bring a worker up to date with the ticket branch (a merge; a conflict stops it, nothing is resolved automatically)
//
// Blueprint's /complete, the shared build plan, the specification archive and the pull request belong to the LEAD, once, for the whole ticket. A worker is refused all
// of them (role.ts). Independent teams never pass through any function here.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { releaseSlot } from "./approval.ts";
import { assertTicketOperable, beta14TicketProblem, upgradeForTickets } from "./compat.ts";
import { enforceSpecContract, reusableVerification, startLeadTask } from "./coordinator.ts";
import { validateProposal } from "./delegation.ts";
import { claimChildSlot, issueIn, pickChildSlots, verifyDelegation, type ChildSpec } from "./delegate.ts";
import { atomicWrite, ensureDir, withLock } from "./fsx.ts";
import { codeIdentity, git, gitOk, headSha, isAncestor, isClean, revParse } from "./git.ts";
import { jiraKeys, okJira } from "./historytext.ts";
import { isDevTeamKey, isLeadId } from "./identity.ts";
import { realish } from "./paths.ts";
import { currentPlatform } from "./platform.ts";
import { readRecord, registerSession } from "./sessions.ts";
import type { Store } from "./state.ts";
import { prepareRunDir } from "./rundir.ts";
import { excludeLocally } from "./git.ts";
import { checkWorkerScope } from "./workerscope.ts";
import { refreshLiveness, requestReadyLaunches, type LaunchOutcome } from "./launch.ts";
import { legacyNotice } from "./legacy.ts";
import { leadSessionName, nativeLine, nativeReport, ticketTag, workerSessionName } from "./native.ts";
import { ticketCeiling } from "./ticketconfig.ts";
import { capacityOf, clearSlotWait, readSlotWait, writeSlotWait, type CapacityReport } from "./ticketcapacity.ts";
import { transition } from "./workflow.ts";
import { lockedAreas, parentLockViolations } from "./parentlock.ts";
import { hasTicketSchema, teamKey, type State, type Task } from "./types.ts";
import { EsspiError, newId, now, sha256, shortHash, slugify } from "./util.ts";
import { isChild, isParent } from "./role.ts";

const TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_TICKET_BYTES = 1_000_000, MAX_PROPOSAL_BYTES = 256_000;
const ENDED = ["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"];
const PLUGIN_VERSION = "0.1.0-beta.17";
const ticketLock = (store: Store, parentId: string): string => store.lockPath(`ticket-${parentId}`);

const parentOf = (s: State, child: Task): Task => {
  const p = child.ticket?.parent ? s.tasks[child.ticket.parent] : undefined;
  if (!p || !isParent(p)) throw new EsspiError("NO_PARENT", `Worker ${child.id} has no ticket lead.`);
  return p;
};
function leadTask(store: Store, s: State, arg: string): Task {
  assertTicketOperable(s);                                                          // a Beta.15 engine never operates on a ticket that Beta.14 is still working (compat.ts)
  const key = teamKey(arg);
  if (!isLeadId(key)) throw new EsspiError("NOT_A_LEAD", `'${arg}' is not a ticket lead. A lead is named T<number>, for example T1.`);
  const t = store.activeTask(s, key);
  if (!isParent(t)) throw new EsspiError("NOT_A_LEAD", `${key} does not hold a ticket.`);
  return t;
}
function workerTask(store: Store, s: State, arg: string): Task {
  assertTicketOperable(s);
  const key = teamKey(arg);
  if (!isDevTeamKey(key)) throw new EsspiError("NOT_A_WORKER", `'${arg}' is not a numbered development team.`);
  const t = store.activeTask(s, key);
  if (!isChild(t)) throw new EsspiError("NOT_A_WORKER", `Team ${key} is an independent team, not a ticket worker. Independent teams finish with Blueprint's /complete as before.`);
  return t;
}
const gitBranch = (wt: string): string => { const r = git(wt, ["symbolic-ref", "--quiet", "--short", "HEAD"]); return r.code === 0 ? r.out.trim() : ""; };

// ------------------------------------------------------------------------------------------------------------------ start
const taken = (s: State, key: string): boolean => { const slot = s.teams[key]; return Boolean(slot?.activeTaskId && s.tasks[slot.activeTaskId] && !ENDED.includes(s.tasks[slot.activeTaskId]!.state)) || Object.values(s.tasks).some((t) => t.team === key && !ENDED.includes(t.state)); };
export const nextLeadKey = (s: State): string => { for (let n = 1; n <= 64; n++) if (!taken(s, `T${n}`)) return `T${n}`; throw new EsspiError("NO_LEAD_SLOT", "Sixty-four tickets are already open."); };

export interface StartTicketArgs { file: string; id?: string; title?: string; remote?: string; target?: string; maxTeams?: number }
export interface StartTicketResult { lead: Task; ticketId: string; upgraded: boolean; registered: string }

export function startTicket(store: Store, a: StartTicketArgs): StartTicketResult {
  const platform = currentPlatform();
  if (!platform.supported) throw new EsspiError("TICKET_UNAVAILABLE", platform.diagnostic());
  assertTicketOperable(store.read());                                               // before anything is written: an unfinished Beta.14 ticket is not moved by starting another
  if (a.maxTeams !== undefined && (!Number.isInteger(a.maxTeams) || a.maxTeams < 1)) throw new EsspiError("BAD_ARGS", "--max-teams must be a whole number of 1 or more (the repository's ticket.maxTeams is the upper limit).");
  const file = realish(resolve(a.file));
  if (!existsSync(file) || !statSync(file).isFile()) throw new EsspiError("NO_FILE", `Ticket file not found: ${a.file}`);
  if (statSync(file).size > MAX_TICKET_BYTES) throw new EsspiError("TOO_BIG", "The ticket file is over 1 MB.");
  const text = readFileSync(file, "utf8"); const hash = sha256(text);
  const ticketId = a.id ?? jiraKeys(basename(file), 1)[0] ?? jiraKeys(text, 1)[0];
  if (!ticketId || !TICKET_ID.test(ticketId)) throw new EsspiError("BAD_TICKET", "No ticket id found. Pass one with --id (letters, digits, '.', '_' or '-', for example ABC-123).");
  const title = (a.title ?? "").trim() || (text.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "").slice(0, 80) || `Ticket ${ticketId}`;
  // This very session is a live Claude session in the repository: if it is not registered the pre-flight check would (correctly) refuse the move because of it.
  // What this (the lead's own) session is, read BEFORE re-registering it (registering rewrites the record): its process, and its Claude session id when an earlier hook recorded it. A restart of
  // the lead resumes exactly this conversation; without the id ESSPI never guesses.
  const leadSession = ((): { sessionId?: string; pid: number; startTime: string } | null => {
    try { const o = platform.owningSession(process.pid); if (!o.ok) return null; const r = readRecord(store, o.session.pid); return { ...(r && r.startTime === o.session.startTime && r.sessionId ? { sessionId: r.sessionId } : {}), pid: o.session.pid, startTime: o.session.startTime }; } catch { return null; }
  })();
  const reg = registerSession(store);
  const upgraded = upgradeForTickets(store);
  let lead: Task | null = null;
  for (let attempt = 0; attempt < 4 && !lead; attempt++) {
    try { lead = startLeadTask(store, { team: nextLeadKey(store.read()), title: `${ticketId}: ${title}`, remote: a.remote, target: a.target, jira: okJira(ticketId) ? [ticketId] : [] }, { role: "parent", ticketId, ticketSha256: hash, children: [] }); }
    catch (e) { if ((e as { code?: string }).code !== "TEAM_BUSY" || attempt === 3) throw e; }                  // another ticket took that lead id a moment ago
  }
  const copy = join(lead!.runDir, "ticket.md"); atomicWrite(copy, text);
  store.mutate((s) => { const tk = s.tasks[lead!.id]!.ticket!; tk.ticketFile = copy; if (leadSession) tk.leadSession = { ...leadSession, at: now() }; if (a.maxTeams !== undefined) tk.maxTeams = Math.min(a.maxTeams, store.config().ticket.maxTeams); });
  store.event("ticket-start", { task: lead!.id, lead: lead!.team, ticket: ticketId, sha: hash.slice(0, 12), upgraded });
  const l2 = store.read().tasks[lead!.id]!;
  return { lead: l2, ticketId, upgraded, registered: reg.registered ? `session ${reg.pid} registered` : `this session is not registered (${reg.why})` };
}

// ------------------------------------------------------------------------------------------------------------------ activate
export interface ActivateResult { lead: string; proposalHash: string; children: Array<{ key: string; team: string; branch: string; worktree: string; state: string }>; reissued: boolean; launches: LaunchOutcome[] }

function readProposal(parent: Task): unknown {
  const file = join(parent.runDir, "delegation.json");
  if (!existsSync(file) || !statSync(file).isFile()) throw new EsspiError("NO_PROPOSAL", `${file} does not exist. The ticket analysis must write delegation.json before activation.`);
  if (statSync(file).size > MAX_PROPOSAL_BYTES) throw new EsspiError("TOO_BIG", "delegation.json is over 256 KB.");
  try { return JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new EsspiError("BAD_PROPOSAL", `delegation.json is not valid JSON: ${(e as Error).message}`); }
}

/** Reserve slots, create worker records and issue delegations in ONE state write; then build worktrees. Safe to repeat: it finishes whatever a crash left undone. */
export function activateTicket(store: Store, leadArg: string): ActivateResult {
  const first = leadTask(store, store.read(), leadArg);
  readProposal(first);                                                              // no split means nothing to activate (NO_PROPOSAL)
  return withLock(ticketLock(store, first.id), () => {
    const raw = readProposal(first);
    let reissued = false; let proposalHash = ""; let short = null as { needed: number; free: number } | null;
    try { store.mutate((s) => {
      if (!hasTicketSchema(s)) throw new EsspiError("SCHEMA_NOT_ACTIVE", "Ticket mode is not active for this repository (start the ticket with 'esspi ticket start').");
      const parent = s.tasks[first.id]!;
      if (parent.state !== "DEVELOPING") throw new EsspiError("NOT_APPROVED", `The ticket lead is ${parent.state}. Workers start only after the person approved the lead's plan (state DEVELOPING).`);
      if (!parent.plan) throw new EsspiError("NO_PLAN", "The ticket lead has no approved plan.");
      if (parent.ticket!.ticketFile) { let now_ = ""; try { now_ = sha256(readFileSync(parent.ticket!.ticketFile, "utf8")); } catch { /* unreadable */ } if (now_ !== parent.ticket!.ticketSha256) throw new EsspiError("TICKET_CHANGED", "The ticket text changed since the plan was made. Start the ticket again or restore the file."); }
      const v = validateProposal(raw, { maxTeams: ticketCeiling(store.config().ticket, parent), planFiles: parent.plan.files });
      if (!v.ok) throw new EsspiError("DELEGATION_INVALID", `delegation.json is not valid:\n- ${v.errors.join("\n- ")}`);
      proposalHash = v.hash;
      const existing = (parent.ticket!.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t);
      if (existing.length && parent.ticket!.proposalHash !== v.hash) throw new EsspiError("SPLIT_CHANGED", "Workers already exist for a different split. A changed split is not supported once workers were created: cancel this ticket (its branches are kept) and start it again, or ask the lead to resubmit the SAME split.");
      const headNow = headSha(parent.worktree);
      if (!isClean(parent.worktree)) throw new EsspiError("PARENT_DIRTY", "The lead's worktree has uncommitted changes. Commit or discard them first: workers are cut from a commit, and integration needs a clean ticket branch.");
      const specs: ChildSpec[] = []; const at = now();
      if (!existing.length) {
        const slots = pickChildSlots(s, v.proposal.children.length, store.config().maxActiveTeams);
        if (!slots) {
          // The slots are rechecked HERE, in the same state write that would take them, so two tickets can never be promised the same slot. Nothing has been created or reserved.
          const cap = capacityOf(s, store.config(), parent); short = { needed: v.proposal.children.length, free: Math.min(cap.freeCount, cap.headroom ?? Infinity) };
          throw new EsspiError("NO_FREE_SLOTS", `The approved split needs ${short.needed} free numbered team slots, and ${short.free} ${short.free === 1 ? "is" : "are"} free now (independent teams and other tickets keep theirs; the repository ceiling is ${store.config().maxActiveTeams ?? "not set"}). Nothing was created or changed, and the approved plan is untouched. ESSPI starts this split by itself when ${short.needed} slots are free (or retry: esspi ticket activate ${parent.team}). To use fewer workers, the lead must submit a revised plan, which needs a new Plan Approval.`);
        }
        const ticketSlug = slugify(parent.ticket!.ticketId);
        v.proposal.children.forEach((c, i) => {
          let id = newId("T"); while (s.tasks[id]) id = newId("T");
          const team = slots[i]!; const worktree = join(store.ctx.worktreesDir, `team${team}-${id.slice(-8)}`); const branch = `worker/${ticketSlug}/team${team}-${id.slice(-8)}`;
          s.tasks[id] = {
            id, team, title: `${parent.ticket!.ticketId}: ${c.title}`, slug: slugify(c.title), state: "INITIALIZING", history: [{ state: "INITIALIZING", at }], branch, worktree: realish(worktree), runDir: realish(join(worktree, ".esspi", "run")),
            remote: parent.remote, hosting: parent.hosting, targetRef: parent.targetRef, baseSha: headNow, createdAt: at, updatedAt: at, retries: 0,
            ticket: { role: "child", ticketId: parent.ticket!.ticketId, parent: parent.id, key: c.key, pending: true, forkSha: headNow },
            sync: { state: "UP_TO_DATE", targetSha: headNow, headSha: headNow, checkedAt: at },
          } as Task;
          claimChildSlot(s, team, id);
          specs.push({ key: c.key, childTaskId: id, childTeam: team, worktree: realish(worktree), branch, forkSha: headNow });
        });
      } else {
        // Re-approval of the SAME split after the plan was resubmitted: the workers (paused when their authority ended) get fresh delegations, and are resumed below.
        for (const t of existing) if (t.state !== "INTEGRATED") specs.push({ key: t.ticket!.key!, childTaskId: t.id, childTeam: t.team, worktree: t.worktree, branch: t.branch, forkSha: t.ticket!.forkSha! });
        reissued = true;
      }
      if (specs.length) issueIn(store, s, { parentTaskId: parent.id, proposal: raw, ticketSha256: parent.ticket!.ticketSha256!, children: specs, pluginVersion: PLUGIN_VERSION });
      parent.ticket!.proposalHash = v.hash; parent.ticket!.forkSha = parent.ticket!.forkSha ?? headNow; parent.ticket!.activatedAt = parent.ticket!.activatedAt ?? at;
      store.event("ticket-activated", { task: parent.id, children: specs.length, proposal: v.hash.slice(0, 12), reissued });
    }); } catch (e) { if (short && e instanceof EsspiError && e.code === "NO_FREE_SLOTS") writeSlotWait(store.ctx.stateDir, first.id, short); throw e; }
    clearSlotWait(store.ctx.stateDir, first.id);
    materialize(store, first.id);
    resumeAfterReissue(store, first.id);
    startReadyChildren(store, first.id);
    const launches = requestReadyLaunches(store, first.id);                      // one interactive session per ready worker, through the launcher (or by hand: esspi ticket launch --manual)
    const s = store.read();
    return { lead: first.team, proposalHash, reissued, launches, children: (s.tasks[first.id]!.ticket!.children ?? []).map((id) => s.tasks[id]!).map((t) => ({ key: t.ticket!.key!, team: t.team, branch: t.branch, worktree: t.worktree, state: t.state })) };
  });
}

/**
 * A split that was approved but found too few slots waits; it is never changed. When enough slots are free again this activates the SAME approved split (every check of
 * activateTicket runs again, including the atomic slot recheck), so nothing the developer approved is altered. Deterministic, no model; failures are recorded and retried later.
 */
export function retryWaitingActivations(store: Store): string[] {
  const started: string[] = [];
  const s0 = store.read(); if (!hasTicketSchema(s0)) return started;
  for (const t of Object.values(s0.tasks)) {
    if (!isParent(t) || t.state !== "DEVELOPING" || (t.ticket?.children ?? []).length) continue;
    const wait = readSlotWait(store.ctx.stateDir, t.id); if (!wait) continue;
    const cap = capacityOf(s0, store.config(), t); if (Math.min(cap.freeCount, cap.headroom ?? Infinity) < wait.needed) continue;
    try { activateTicket(store, t.team); started.push(t.team); } catch (e) { store.event("ticket-activate-retry-failed", { task: t.id, code: (e as { code?: string }).code ?? "ERROR" }); }
  }
  return started;
}

/** `esspi ticket capacity [T<n>]`: read-only. */
export function ticketCapacity(store: Store, leadArg?: string): CapacityReport {
  const s = store.read();
  return capacityOf(s, store.config(), leadArg ? leadTask(store, s, leadArg) : undefined);
}

/** Create the workers' worktrees (idempotent, crash-resumable). A worker whose worktree exists but is on the wrong branch, or not a descendant of its fork commit, is refused rather than adopted. */
export function materialize(store: Store, parentId: string): void {
  const s0 = store.read();
  for (const id of s0.tasks[parentId]?.ticket?.children ?? []) {
    const t = s0.tasks[id]; if (!t?.ticket?.pending || ENDED.includes(t.state)) continue;
    const fork = t.ticket.forkSha!;
    ensureDir(store.ctx.worktreesDir);
    if (!existsSync(t.worktree)) {
      const branchExists = revParse(store.ctx.repoRoot, `refs/heads/${t.branch}`);
      if (branchExists) { if (!isAncestor(store.ctx.repoRoot, fork, t.branch)) throw new EsspiError("BRANCH_EXISTS", `Branch ${t.branch} exists but does not descend from the ticket commit ${shortHash(fork)}; it was not reused.`); gitOk(store.ctx.repoRoot, ["worktree", "add", "--quiet", t.worktree, t.branch], 120_000); }
      else gitOk(store.ctx.repoRoot, ["worktree", "add", "--quiet", "-b", t.branch, t.worktree, fork], 120_000);
    }
    if (gitBranch(t.worktree) !== t.branch) throw new EsspiError("WORKTREE_MISMATCH", `${t.worktree} is not on branch ${t.branch}; it was not adopted.`);
    if (!isAncestor(t.worktree, fork, "HEAD")) throw new EsspiError("WORKTREE_MISMATCH", `${t.worktree} does not descend from the ticket commit ${shortHash(fork)}; it was not adopted.`);
    excludeLocally(store.ctx.repoRoot, [".claude/worktrees/", ".claude/esspi-runs/", ".esspi/"]);
    prepareRunDir(t.runDir);
    store.mutate((s) => { const x = s.tasks[id]; if (x?.ticket) x.ticket.pending = false; });
  }
}

/** After a re-approval, workers that were paused because their authority ended continue where they stopped (the gate re-checks their new delegation). */
function resumeAfterReissue(store: Store, parentId: string): void {
  store.mutate((s) => {
    for (const id of s.tasks[parentId]?.ticket?.children ?? []) {
      const t = s.tasks[id]; if (!t || t.state !== "PAUSED" || !t.resumeTo) continue;
      if (verifyDelegation(store, s, t.id).ok) transition(s, t, t.resumeTo, { store });
    }
  });
}

/** Start every worker whose dependencies are integrated. A worker with dependencies is first brought up to date with the ticket branch (it was cut before they were integrated). */
export function startReadyChildren(store: Store, parentId: string): string[] {
  const started: string[] = [];
  const s0 = store.read(); const parent = s0.tasks[parentId];
  for (const id of parent?.ticket?.children ?? []) {
    const t = s0.tasks[id]; if (!t || t.state !== "INITIALIZING" || t.ticket?.pending) continue;
    const v = verifyDelegation(store, s0, t.id); if (!v.ok) continue;
    const waiting = v.delegation.dependsOn.some((k) => { const dep = Object.values(s0.tasks).find((x) => x.ticket?.role === "child" && x.ticket.parent === parentId && x.ticket.key === k); return !dep || dep.state !== "INTEGRATED"; });
    if (waiting) continue;
    if (v.delegation.dependsOn.length) syncWorker(store, t, parent!);
    store.mutate((s) => { const x = s.tasks[id]; if (x?.state === "INITIALIZING") { transition(s, x, "DEVELOPING", { store }); started.push(id); } });
  }
  return started;
}

// ------------------------------------------------------------------------------------------------------------------ hand-off
export interface HandoffResult { team: string; head: string; commits: number; changed: string[] }

/** The worker's internal "finished" (NOT Blueprint's /complete): verified code, committed, clean, inside its delegated scope, judged from Git. */
function handoffChildInner(store: Store, teamArg: string): HandoffResult {
  const t0 = workerTask(store, store.read(), teamArg); const parent0 = parentOf(store.read(), t0);
  return withLock(ticketLock(store, parent0.id), () => {
    const s = store.read(); const t = s.tasks[t0.id]!; const parent = s.tasks[parent0.id]!;
    if (t.state !== "VERIFYING") throw new EsspiError("WRONG_STATE", `Hand-off needs a verified worker (state VERIFYING after a passing verification); team ${t.team} is ${t.state}.`);
    const v = verifyDelegation(store, s, t.id); if (!v.ok) throw new EsspiError("DELEGATION_INVALID", `Team ${t.team} has no valid delegation (${v.reason}); nothing was handed off.`);
    const d = v.delegation;
    if (!t.verification?.passed) throw new EsspiError("NOT_VERIFIED", "Hand-off needs a passing verification of exactly this code (esspi verify-record).");
    if (gitBranch(t.worktree) !== t.branch) throw new EsspiError("WORKTREE_MISMATCH", `The worktree is not on ${t.branch}.`);
    if (!isClean(t.worktree)) throw new EsspiError("DIRTY", "The worker has uncommitted changes. Commit them (locally; there is no push) and verify the committed code before handing off.");
    if (codeIdentity(t.worktree) !== t.verification.codeId) throw new EsspiError("STALE_VERIFICATION", "The code changed after it was verified. Verify it again before handing off.");
    const head = headSha(t.worktree); const parentHead = headSha(parent.worktree);
    const scope = checkWorkerScope({ repo: t.worktree, forkSha: d.forkSha, head, parentHead, ownership: d.ownership, readOnly: d.readOnly });
    if (!scope.ok) throw new EsspiError("OUT_OF_SCOPE", `The worker's commits go beyond what it was delegated, so nothing was handed off:\n- ${scope.violations.join("\n- ")}`);
    if (scope.commits === 0) throw new EsspiError("NOTHING_TO_HAND_OFF", "The worker has no commits of its own. Commit the work first.");
    store.mutate((x) => {
      const c = x.tasks[t.id]!; if (c.state !== "VERIFYING") throw new EsspiError("WRONG_STATE", "The worker changed state during hand-off; nothing was changed.");
      if (!verifyDelegation(store, x, c.id).ok) throw new EsspiError("DELEGATION_INVALID", "The delegation ended during hand-off; nothing was changed.");
      c.ticket!.verifiedHead = head; c.ticket!.syncedHead = isAncestor(t.worktree, parentHead, head) ? parentHead : undefined;
      transition(x, c, "DONE_CHILD", { store });
      store.event("handoff", { task: c.id, team: c.team, head: head.slice(0, 12), commits: scope.commits, files: scope.changed.length });
    });
    return { team: t.team, head, commits: scope.commits, changed: scope.changed };
  });
}

// ------------------------------------------------------------------------------------------------------------------ sync
function syncWorker(store: Store, t: Task, parent: Task): { merged: boolean; head: string } {
  if (!existsSync(t.worktree)) throw new EsspiError("NO_WORKTREE", `Team ${t.team}'s worktree is missing.`);
  if (!isClean(t.worktree)) throw new EsspiError("DIRTY", `Team ${t.team} has uncommitted changes; commit them first.`);
  const parentHead = headSha(parent.worktree); const before = headSha(t.worktree);
  if (isAncestor(t.worktree, parentHead, before)) return { merged: false, head: before };
  const r = git(t.worktree, ["merge", "--no-edit", parentHead], 120_000);
  if (r.code !== 0) {
    const files = git(t.worktree, ["diff", "--name-only", "--diff-filter=U"]).out.trim().split("\n").filter(Boolean);
    git(t.worktree, ["merge", "--abort"]);
    throw new EsspiError("SYNC_CONFLICT", `Bringing team ${t.team} up to date with the ticket branch conflicts in: ${files.join(", ") || "(unknown)"}. Nothing was merged. ESSPI does not resolve this itself: ask the lead, or resolve it in the worktree and commit.`);
  }
  const d = verifyDelegation(store, store.read(), t.id);
  if (d.ok) {
    const scope = checkWorkerScope({ repo: t.worktree, forkSha: d.delegation.forkSha, head: headSha(t.worktree), parentHead, ownership: d.delegation.ownership, readOnly: d.delegation.readOnly });
    if (!scope.ok) { gitOk(t.worktree, ["reset", "--hard", before]); throw new EsspiError("OUT_OF_SCOPE", `The merge would put changes outside the worker's scope; it was undone:\n- ${scope.violations.join("\n- ")}`); }
  }
  return { merged: true, head: headSha(t.worktree) };
}

function syncChildInner(store: Store, teamArg: string): { team: string; merged: boolean; head: string } {
  const t0 = workerTask(store, store.read(), teamArg); const parent0 = parentOf(store.read(), t0);
  return withLock(ticketLock(store, parent0.id), () => {
    const s = store.read(); const t = s.tasks[t0.id]!; const parent = s.tasks[parent0.id]!;
    if (ENDED.includes(t.state) || t.state === "PAUSED") throw new EsspiError("WRONG_STATE", `Team ${t.team} is ${t.state}.`);
    if (!verifyDelegation(store, s, t.id).ok) throw new EsspiError("DELEGATION_INVALID", `Team ${t.team} has no valid delegation.`);
    const r = syncWorker(store, t, parent);
    store.mutate((x) => {
      const c = x.tasks[t.id]!; c.ticket!.syncedHead = headSha(parent.worktree);
      if (r.merged && c.state === "DONE_CHILD") { c.ticket!.verifiedHead = undefined; transition(x, c, "VERIFYING", { store }); c.verification = undefined; }   // the code changed: it must be verified (and handed off) again
      store.event("sync-child", { task: c.id, merged: r.merged });
    });
    return { team: t.team, merged: r.merged, head: r.head };
  });
}

/** Most automatic synchronizations of one worker. A worker that needs more has a ticket branch that keeps moving under it: a person decides (esspi ticket sync-child, or the lead), not a loop. */
export const AUTO_SYNC_LIMIT = 4;
export interface AutoSyncResult { team: string; merged: boolean; head: string; /** The worker must verify (and hand off) again. False when the old verification may stay (only recognized bookkeeping arrived). */ reverify: boolean }

/**
 * Beta.17: bring a HANDED-OFF worker (DONE_CHILD) up to date with the ticket branch so it can be integrated. Safe by construction:
 *   - only a worker that stopped (handed off) is touched: its commits are verified, its worktree is clean and its head is exactly the head it handed off;
 *     one that is still developing or verifying is never merged into (it brings itself up to date at its own hand-off);
 *   - everything syncChild checks is checked again here (delegation valid, clean worktree, clean merge, scope after the merge, conflicts abort and are never resolved);
 *   - the worker's old verification survives ONLY when the existing rule allows it (reusableVerification: recognized bookkeeping only); otherwise it is cleared and the
 *     worker goes back to VERIFYING, so fresh verification is required before it can be integrated;
 *   - bounded: at most AUTO_SYNC_LIMIT automatic synchronizations per worker.
 */
export function autoSyncChild(store: Store, taskId: string): AutoSyncResult {
  const s0 = store.read(); const t0 = s0.tasks[taskId]; if (!t0?.ticket || t0.ticket.role !== "child") throw new EsspiError("NOT_A_WORKER", `${taskId} is not a ticket worker.`);
  const parent0 = parentOf(s0, t0);
  return withLock(ticketLock(store, parent0.id), () => {
    const s = store.read(); const t = s.tasks[t0.id]!; const parent = s.tasks[parent0.id]!;
    if (parent.state !== "DEVELOPING") throw new EsspiError("WRONG_STATE", `The lead is ${parent.state}; workers are synchronized while it is DEVELOPING.`);
    if (t.state !== "DONE_CHILD") throw new EsspiError("NOT_HANDED_OFF", `Team ${t.team} is ${t.state}; only a handed-off worker is synchronized automatically.`);
    if (!verifyDelegation(store, s, t.id).ok) throw new EsspiError("DELEGATION_INVALID", `Team ${t.team} has no valid delegation.`);
    if ((t.ticket!.autoSyncs ?? 0) >= AUTO_SYNC_LIMIT) throw new EsspiError("SYNC_LIMIT", `Team ${t.team} was brought up to date automatically ${AUTO_SYNC_LIMIT} times and the ticket branch moved again. Run esspi ticket sync-child team${t.team} (or ask the lead) once the ticket branch settles.`);
    if (gitBranch(t.worktree) !== t.branch) throw new EsspiError("WORKTREE_MISMATCH", `Team ${t.team}'s worktree is not on ${t.branch}.`);
    const before = headSha(t.worktree);
    if (before !== t.ticket!.verifiedHead) throw new EsspiError("MOVED", `Team ${t.team}'s branch moved after hand-off (${shortHash(t.ticket!.verifiedHead ?? "")} -> ${shortHash(before)}); it is not synchronized automatically.`);
    const r = syncWorker(store, t, parent);                                                    // DIRTY (also an unfinished merge), SYNC_CONFLICT (aborted, nothing merged), OUT_OF_SCOPE (undone)
    const parentHead = headSha(parent.worktree);
    const reuse = r.merged && t.verification ? reusableVerification(store, t, before, r.head) : { ok: false as const, why: "" };
    store.mutate((x) => {
      const c = x.tasks[t.id]!; c.ticket!.syncedHead = parentHead;
      if (!r.merged) return;
      c.ticket!.autoSyncs = (c.ticket!.autoSyncs ?? 0) + 1;
      if (reuse.ok) { c.verification = reuse.entry; c.ticket!.verifiedHead = r.head; store.event("verification-kept", { task: c.id, via: "auto-sync", files: reuse.files, n: reuse.n }); }
      else { c.ticket!.verifiedHead = undefined; transition(x, c, "VERIFYING", { store }); c.verification = undefined; }
      store.event("sync-child", { task: c.id, merged: true, auto: true, reverify: !reuse.ok });
    });
    return { team: t.team, merged: r.merged, head: r.head, reverify: r.merged && !reuse.ok };
  });
}

// ------------------------------------------------------------------------------------------------------------------ integrate
export interface IntegrateResult { team: string; childHead: string; parentBefore: string; parentAfter: string; already: boolean; started: string[]; launches: LaunchOutcome[]; /** Teams whose workers were waiting for this one (the lead may tell them; their own checks do not depend on it). */ waiting: string[] }

/**
 * Take a handed-off worker's commits into the ticket branch. Fast-forward only: if the ticket branch moved on and the worker does not contain it, the answer is
 * "sync first", never a merge made here. Every fact is read from Git again (heads, ancestry, scope); what the worker reported is not consulted.
 */
function integrateChildInner(store: Store, leadArg: string, childArg: string): IntegrateResult {
  const lead0 = leadTask(store, store.read(), leadArg);
  return withLock(ticketLock(store, lead0.id), () => {
    const s = store.read(); const parent = s.tasks[lead0.id]!; const t = workerTask(store, s, childArg);
    if (t.ticket!.parent !== parent.id) throw new EsspiError("NOT_YOUR_WORKER", `Team ${t.team} belongs to another ticket, not ${parent.team}.`);
    if (parent.state !== "DEVELOPING") throw new EsspiError("WRONG_STATE", `Workers are integrated while the lead is DEVELOPING; ${parent.team} is ${parent.state}.`);
    if (t.state !== "DONE_CHILD") throw new EsspiError("NOT_HANDED_OFF", `Team ${t.team} is ${t.state}; only a handed-off worker (DONE_CHILD) is integrated.`);
    const v = verifyDelegation(store, s, t.id); if (!v.ok) throw new EsspiError("DELEGATION_INVALID", `Team ${t.team}'s delegation is not valid (${v.reason}). Nothing was integrated.`);
    const d = v.delegation;
    // Order: the proposal's integration order and the worker's own dependencies.
    const prop = validateProposal(readProposal(parent), { maxTeams: ticketCeiling(store.config().ticket, parent), planFiles: parent.plan!.files });
    if (!prop.ok || prop.hash !== parent.ticket!.proposalHash) throw new EsspiError("PROPOSAL_CHANGED", "delegation.json no longer matches the split that was approved; nothing was integrated.");
    const keyState = (k: string): string | undefined => Object.values(s.tasks).find((x) => x.ticket?.role === "child" && x.ticket.parent === parent.id && x.ticket.key === k)?.state;
    const mine = prop.proposal.integrationOrder.indexOf(d.childKey);
    const blockers = [...prop.proposal.integrationOrder.slice(0, Math.max(0, mine)), ...d.dependsOn].filter((k, i, a) => a.indexOf(k) === i && keyState(k) !== undefined && keyState(k) !== "INTEGRATED" && keyState(k) !== "CANCELLED");
    if (blockers.length) throw new EsspiError("ORDER", `Integrate in order: ${blockers.join(", ")} must be integrated first.`);
    if (gitBranch(t.worktree) !== t.branch) throw new EsspiError("WORKTREE_MISMATCH", `Team ${t.team}'s worktree is not on ${t.branch}.`);
    if (!isClean(t.worktree)) throw new EsspiError("DIRTY", `Team ${t.team}'s worktree has uncommitted changes.`);
    if (gitBranch(parent.worktree) !== parent.branch) throw new EsspiError("WORKTREE_MISMATCH", `The ticket worktree is not on ${parent.branch}.`);
    if (!isClean(parent.worktree)) throw new EsspiError("PARENT_DIRTY", "The ticket branch has uncommitted changes; commit or discard them before integrating.");
    enforceSpecContract(store, parent.team, "integrate");                                           // a silently changed specification sends the lead back to planning (fresh approval), never into an integration
    const childHead = headSha(t.worktree); const parentHead = headSha(parent.worktree);
    if (childHead !== t.ticket!.verifiedHead) throw new EsspiError("MOVED", `Team ${t.team}'s branch moved after hand-off (${shortHash(t.ticket!.verifiedHead ?? "")} -> ${shortHash(childHead)}). It must be verified and handed off again.`);
    const last = parent.ticket!.lastIntegratedHead;
    if (last && !isAncestor(parent.worktree, last, parentHead)) throw new EsspiError("PARENT_REWRITTEN", "The ticket branch no longer contains what was integrated before (history was rewritten); nothing was integrated.");
    const scope = checkWorkerScope({ repo: t.worktree, forkSha: d.forkSha, head: childHead, parentHead, ownership: d.ownership, readOnly: d.readOnly });
    if (!scope.ok) throw new EsspiError("OUT_OF_SCOPE", `The worker's commits go beyond its delegation; nothing was integrated:\n- ${scope.violations.join("\n- ")}`);
    const already = isAncestor(parent.worktree, childHead, parentHead);                                  // a crash after the merge but before the state write: finish recording it
    // The lead's edit lock, judged from Git: nothing the lead itself committed may touch what a still-active worker owns, the split's read-only contracts or the specification.
    const lockViolations = parentLockViolations(s, parent, already ? childHead : undefined);     // also when only finishing the record of a merge already made: the worker's own commits are set aside, everything else the lead did is still judged
    if (lockViolations.length) { throw new EsspiError("PARENT_EDIT_LOCK", `The ticket branch holds changes the lead was not allowed to make while workers were active, so nothing was integrated:\n- ${lockViolations.join("\n- ")}\nTake those commits out of the ticket branch (for example git reset --hard <that commit>^ in the ticket worktree, then redo the allowed part of the work; a git revert would still be a commit that touches the locked path) and integrate again. A real change to the plan or a contract is a new plan: esspi plan-submit, with a new approval.`); }
    if (!already) {
      if (!isAncestor(parent.worktree, parentHead, childHead)) throw new EsspiError("NEEDS_SYNC", `The ticket branch moved since team ${t.team} last synced. Run: esspi ticket sync-child team${t.team}  (then verify and hand off again). Nothing was integrated.`);
      gitOk(parent.worktree, ["merge", "--ff-only", "--quiet", childHead], 120_000);
      if (headSha(parent.worktree) !== childHead) throw new EsspiError("INTEGRATION_FAILED", "The ticket branch is not at the worker's head after the merge; stopping.");
    }
    const parentAfter = headSha(parent.worktree);
    store.mutate((x) => {
      const c = x.tasks[t.id]!, p = x.tasks[parent.id]!;
      if (c.state !== "DONE_CHILD") throw new EsspiError("WRONG_STATE", "The worker changed state during integration; recorded nothing.");
      transition(x, c, "INTEGRATED", { store }); releaseSlot(x, c);
      p.ticket!.lastIntegratedHead = parentAfter; (p.ticket!.integrations ??= []).push({ child: c.id, childHead, parentBefore: parentHead, parentAfter, at: now() });
      store.event("integrated", { ticket: p.ticket!.ticketId, child: c.id, team: c.team, parentBefore: parentHead.slice(0, 12), parentAfter: parentAfter.slice(0, 12), already });
    });
    const started = startReadyChildren(store, parent.id);
    const launches = requestReadyLaunches(store, parent.id);
    // The workers that were waiting for this one: the lead may tell them over native messaging (a courtesy that saves them a wait). The FACT is in Git and in ESSPI's state, and each of
    // them re-checks it from there at its own checkpoints (session start, `esspi ticket status`, hand-off, sync); a message that never arrives changes nothing they are allowed to do.
    const s2 = store.read(); const waiting: string[] = [];
    for (const id of s2.tasks[parent.id]?.ticket?.children ?? []) {
      const w = s2.tasks[id]; if (!w || ENDED.includes(w.state)) continue;
      const dep = (s2.delegations ?? []).filter((y) => y.childTaskId === id && y.status === "active").pop();
      if (dep?.dependsOn.includes(d.childKey)) waiting.push(w.team);
    }
    return { team: t.team, childHead, parentBefore: parentHead, parentAfter, already, started, launches, waiting };
  });
}

// ------------------------------------------------------------------------------------------------------------------ refusals are facts too
/** Run a ticket operation; when the ENGINE refuses it, leave one event (code only, never text) so the report and the metrics can count retries and conflicts from facts. */
function noting<T>(store: Store, kind: string, data: Record<string, unknown>, fn: () => T): T {
  try { return fn(); } catch (e) { const code = (e as { code?: unknown }).code; if (typeof code === "string") { try {
      const s = store.read(); const id = s.teams[String(data.team ?? data.lead ?? "")]?.activeTaskId; const task = id ? s.tasks[id] : undefined;
      store.event(kind, { ...data, ...(task ? { task: task.id, ticket: task.ticket?.ticketId } : {}), code });
    } catch { /* an event must never change the outcome */ } } throw e; }
}
/** The integration itself, without leaving a "refused" event: the automatic path tries workers that may not be ready yet, and a refusal there is not a retry by a person. */
export const integrateQuiet = integrateChildInner;
export const handoffChild = (store: Store, teamArg: string): HandoffResult => noting(store, "handoff-refused", { team: teamKey(teamArg) }, () => handoffChildInner(store, teamArg));
export const syncChild = (store: Store, teamArg: string): { team: string; merged: boolean; head: string } => noting(store, "sync-refused", { team: teamKey(teamArg) }, () => syncChildInner(store, teamArg));
export const integrateChild = (store: Store, leadArg: string, childArg: string): IntegrateResult => noting(store, "integration-refused", { lead: teamKey(leadArg), team: teamKey(childArg) }, () => integrateChildInner(store, leadArg, childArg));

// ------------------------------------------------------------------------------------------------------------------ what the lead may relay
/**
 * Text for the lead (or the developer) after the engine changed something that other ticket members care about: who to tell over Claude Code's own messaging, by exact name and
 * working folder. It is only advice. The change is already in ESSPI's state; every member re-reads it at its own checkpoints, so a message that is late, lost or twice changes nothing.
 */
function relayTo(store: Store, s: State, lead: Task, teams: string[], what: string): string {
  const tid = lead.ticket?.ticketId ?? lead.id; const tag = ticketTag(store.ctx.repoRoot, lead.id);
  const who = teams.map((team) => { const w = (lead.ticket?.children ?? []).map((id) => s.tasks[id]).find((c) => c?.team === team); return w ? `team ${team} ("${workerSessionName(tid, tag, team)}", working in ${w.worktree})` : ""; }).filter(Boolean);
  if (!who.length) return "";
  return `Tell ${who.join("; ")} ${what} (SendMessage; that is a courtesy). ESSPI's state already holds the fact and each worker re-checks it at its own checkpoints; a message that does not arrive changes nothing they are allowed to do. No reply is needed.`;
}
/** The same advice, by lead id (used by the automatic path, which has no `integrate` call to hang it on). Empty when nobody is named. */
export function relayText(store: Store, leadId: string, teams: string[], what: string): string {
  const s = store.read(); const lead = s.tasks[leadId]; return lead ? relayTo(store, s, lead, teams, what) : "";
}
/** Advice for the one who ran a command: tell the ticket lead (by exact session name and folder) something it would otherwise only learn by checking. Courtesy only; `esspi ticket status` is the record. */
export function leadRelayText(store: Store, leadId: string, what: string): string {
  const s = store.read(); const lead = s.tasks[leadId]; if (!lead?.ticket) return "";
  const name = leadSessionName(lead.ticket.ticketId, ticketTag(store.ctx.repoRoot, lead.id), lead.team);
  return `Tell the ticket lead ("${name}", working in ${lead.worktree}) ${what} (SendMessage; that is a courtesy). ESSPI's state already holds the fact and \`esspi ticket status ${lead.team}\` shows it; a message that does not arrive changes nothing the lead is allowed to do.`;
}
/** The integration order the approved split names (empty when the proposal cannot be read: the engine's own integrate then refuses with the reason). */
export function integrationOrderOf(store: Store, parent: Task): string[] {
  try { const v = validateProposal(readProposal(parent), { maxTeams: ticketCeiling(store.config().ticket, parent), planFiles: parent.plan!.files }); return v.ok && v.hash === parent.ticket!.proposalHash ? v.proposal.integrationOrder : []; } catch { return []; }
}
/** After `integrate`: the workers that were waiting for this one. */
export function integrateRelay(store: Store, leadArg: string, teams: string[]): string {
  const s = store.read(); const lead = Object.values(s.tasks).find((t) => isParent(t) && t.team === teamKey(leadArg) && !["COMPLETED", "CANCELLED", "FAILED"].includes(t.state));
  return lead && teams.length ? relayTo(store, s, lead, teams, "that the worker they were waiting for is integrated, and they may continue") : "";
}
/** After `stop`, `resume` or `cancel` of a ticket member: the workers it concerns (the worker itself, and the workers that wait for it; every worker when a lead is stopped). */
export function memberRelay(store: Store, taskId: string, what: "paused" | "resumed" | "cancelled"): string {
  const s = store.read(); const t = s.tasks[taskId]; if (!t?.ticket || !hasTicketSchema(s)) return "";
  const lead = isParent(t) ? t : t.ticket.parent ? s.tasks[t.ticket.parent] : undefined; if (!lead?.ticket) return "";
  let teams: string[];
  if (isParent(t)) teams = (lead.ticket.children ?? []).map((id) => s.tasks[id]).filter((c): c is Task => !!c && !ENDED.includes(c.state)).map((c) => c.team);
  else {
    teams = [t.team];
    for (const id of lead.ticket.children ?? []) {
      const w = s.tasks[id]; if (!w || w.id === t.id || ENDED.includes(w.state)) continue;
      const dep = (s.delegations ?? []).filter((y) => y.childTaskId === id && y.status === "active").pop();
      if (t.ticket.key && dep?.dependsOn.includes(t.ticket.key)) teams.push(w.team);
    }
  }
  const text = what === "paused" ? "that this work is paused and they should stop at a safe point until it is resumed" : what === "resumed" ? "that this work was resumed" : "that this work was cancelled and what depends on it may need a new plan";
  return relayTo(store, s, lead, teams, text);
}

// ------------------------------------------------------------------------------------------------------------------ view
/**
 * The ticket view everyone may read (leads, workers, the developer). It states FACTS from ESSPI's own state: each worker's state, authority, session and pause reason. It is also
 * where a worker re-checks that a message it received was true. Beta.14's old mailbox is only counted here, never shown.
 */
export function ticketStatusText(store: Store, leadArg?: string, opts: { refresh?: boolean; native?: boolean } = {}): string {
  const lead0 = store.read(); const blocked = beta14TicketProblem(lead0);
  if (opts.refresh && hasTicketSchema(lead0) && !blocked) {                         // one process-table read, deterministic; never on a ticket that Beta.14 still works
    for (const p of Object.values(lead0.tasks)) if (isParent(p) && !["COMPLETED", "CANCELLED"].includes(p.state)) { try { refreshLiveness(store, p.id); } catch { /* liveness is advisory here */ } }
  }
  const s = store.read();
  const leads = Object.values(s.tasks).filter((t) => isParent(t) && (!leadArg || t.team === teamKey(leadArg)) && !["COMPLETED", "CANCELLED"].includes(t.state));
  if (!leads.length) return "No open tickets.";
  const out: string[] = [];
  if (blocked) out.push(`NOT OPERATED BY BETA.15: ${blocked}`, "");
  for (const p of leads) {
    out.push(`Ticket ${p.ticket!.ticketId} — lead ${p.team} (${p.state}), branch ${p.branch}`);
    for (const id of p.ticket!.children ?? []) {
      const c = s.tasks[id]; if (!c) { out.push(`  (missing worker ${id})`); continue; }
      const d = (s.delegations ?? []).filter((x) => x.childTaskId === id).pop();
      const L = s.launches?.[id]?.current;
      const session = L ? `session ${L.liveness?.class ?? L.status}${L.liveness?.class === "recoverable" ? " (resume: esspi ticket resume " + p.team + " team" + c.team + ")" : ""}${L.status === "failed" ? ` (${L.reason ?? "failed"})` : ""}` : "no session yet";
      out.push(`  team ${c.team} [${c.ticket?.key}] ${c.state}${c.ticket?.pending ? " (worktree pending)" : ""} — authority: ${d ? d.status : "none"} — ${session}${c.blockedReason ? ` — ${c.blockedReason}` : ""}`);
      if (p.ticket!.autoNote?.team === c.team) out.push(`    automatic integration is waiting (${p.ticket!.autoNote.code}): ${p.ticket!.autoNote.text}`);
      else if (c.state === "VERIFYING" && (c.ticket?.autoSyncs ?? 0) > 0 && !c.ticket?.verifiedHead) out.push(`    brought up to date with the ticket branch by ESSPI: verify again (esspi verify-record), then hand off again (esspi ticket handoff team${c.team})`);
      else if (c.state === "DONE_CHILD") out.push(`    handed off; ${store.config().ticket.autoIntegrate ? "integrated automatically when it is its turn" : "the lead integrates it: esspi ticket integrate " + p.team + " team" + c.team}`);
    }
    { const areas = lockedAreas(s, p); if (areas.length) { const v = parentLockViolations(s, p); out.push(`  lead edit lock: ${areas.length} worker area(s) frozen until integrated${v.length ? ` | VIOLATION${v.length === 1 ? "" : "S"}: ${v.slice(0, 3).join("; ")}` : " | no violation in Git"}`); } }
    if (!(p.ticket!.children ?? []).length) out.push("  no workers yet (a person approves the lead's plan, then: esspi ticket activate " + p.team + ")");
    else out.push(`  If a message to or from a member does not arrive or is doubtful, this view is the record. A worker whose session ended: esspi ticket resume ${p.team} team<N>. The lead's own session is the developer's: start claude in ${p.worktree}.`);
  }
  if (opts.native && !blocked) { try { out.push("", nativeLine(nativeReport(store.ctx.repoRoot))); } catch { /* advice only */ } }
  const legacy = legacyNotice(s); if (legacy) out.push("", legacy);
  const obsolete = store.obsoleteConfigKeys();
  if (obsolete.length) out.push("", `  Ignored Beta.14 setting${obsolete.length === 1 ? "" : "s"} in this repository's ESSPI config: ${obsolete.join(", ")}. Beta.15 has no mailbox and no messaging deny policy, so they do nothing; you may remove them.`);
  return out.join("\n");
}
