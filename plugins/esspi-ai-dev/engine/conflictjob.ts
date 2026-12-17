// Proactive conflict handling (Beta.11): detection, ONE job per (task, branch head, target SHA), the lease, and the engine-driven resolution of minor conflicts.
//
// Nothing here is a new workflow stage, agent or approval. A job is bookkeeping that points into the flow that already exists:
//   * a conflict that needs a decision  -> the existing `conflict-propose` and Revision Approval (the job only records that, and who is looking at it);
//   * a MINOR conflict, and ONLY when the developer authorized it in the ESSPI config (conflicts.autoMinor) -> the engine starts the merge itself, the Development Agent edits the
//     conflicted files and nothing else, the engine checks the result (conflictcheck.ts) and makes the merge commit, and the task goes to the existing VERIFYING stage. The report
//     and every approval are invalidated exactly as for any sync, so nothing reaches GitHub without independent verification and a fresh PR Creation Approval.
// All decisions are deterministic TypeScript: path rules, size limits, SHA revalidation, the lease and its fencing token.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkResolution, classifyConflict, type Classification } from "./conflictcheck.ts";
import { FINAL_JOB_STATES, holderAlive, jobKey, leaseExpired, leaseLive, sweepHooks } from "./conflictlease.ts";
import { completionLeaseLive } from "./completion.ts";
import { codeIdentity, fetchRemote, git, headSha, isAncestor, isClean, revParse } from "./git.ts";
import { hostingMatches } from "./hosting.ts";
import { planMerge } from "./planmerge.ts";
import { procInfo } from "./preview.ts";
import { needWorktree } from "./recover.ts";
import type { Provider, RepoRef } from "./provider.ts";
import type { Store } from "./state.ts";
import { teamKey, type ConflictJob, type ConflictRecord, type MergeCheck, type State, type Task, type TaskState } from "./types.ts";
import { EsspiError, newId, now, shortHash } from "./util.ts";
import { isTerminal, markState, transition } from "./workflow.ts";

/** States at which a team's code is not being written and nothing is half-finished: where a conflict can be taken up without disturbing anyone. */
const CHECKPOINTS: TaskState[] = ["PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];
const OPEN_PR_STATES: TaskState[] = ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];
const LEASE_MINUTES = 15;                                                      // an interactive session renews it with every conflict-job command
const keep = <T>(list: T[] | undefined, item: T, max: number): T[] => [...(list ?? []), item].slice(-max);

// ---- detection --------------------------------------------------------------------------------------------------------------------------------------

/** Read-only: what merging `targetSha` into `head` would do. One `git merge-tree`, never touches a worktree. */
export function assessMerge(store: Store, task: Task, targetSha: string, head: string): MergeCheck {
  const p = planMerge(store.ctx.repoRoot, targetSha, head);
  const at = now();
  if (p.status === "unknown") return { targetSha, headSha: head, status: "unknown", why: p.reason, at };
  if (p.status === "conflict") {
    const cls = classifyConflict(store, task, p.files, p.headSha, p.targetSha);
    return { targetSha: p.targetSha, headSha: p.headSha, status: "conflict", files: p.files, why: p.why, at, kind: cls.kind, reasons: cls.reasons };
  }
  return { targetSha: p.targetSha, headSha: p.headSha, status: p.status, at };
}

const retire = (task: Task, job: ConflictJob, state: ConflictJob["state"], note?: string): void => {
  const rec: ConflictRecord = { at: now(), key: job.key, state, kind: job.kind, via: job.via, files: job.files, targetSha: job.targetSha, headSha: job.headSha, newHead: job.newHead, note };
  if ((task.conflictLog ?? []).some((r) => r.key === rec.key && r.state === rec.state)) return;                     // the same fact is recorded once
  task.conflictLog = keep(task.conflictLog, rec, 10);
};

/**
 * Create the ONE job for this (head, target) pair, or find it already there. Called from the monitor, from `esspi sync` and from the orchestrator; all of them run it inside the
 * state lock, so any number of them at once end up with a single record. A job somebody is working on is never replaced from underneath them; the worker finds out when it revalidates.
 */
export function ensureJob(task: Task, check: MergeCheck, autoMinor = false): "created" | "same" | "busy" {
  if (check.status !== "conflict") return "same";
  const unclassified = check.kind === undefined;
  const cls: Classification = { kind: check.kind ?? "substantive", reasons: check.reasons?.length ? check.reasons : unclassified ? ["the engine could not classify this conflict, so it is treated as needing your decision"] : [] };
  const key = jobKey(task.id, check.headSha, check.targetSha);
  const cur = task.conflictJob;
  if (cur?.key === key) { if (cur.auto !== autoMinor) cur.auto = autoMinor; return "same"; }
  if (cur && cur.state === "running" && leaseLive(cur)) return "busy";
  if (cur) retire(task, cur, FINAL_JOB_STATES.includes(cur.state) ? cur.state : "superseded");
  const t = now();
  task.conflictJob = { key, targetSha: check.targetSha, headSha: check.headSha, files: check.files ?? [], kind: cls.kind, reasons: cls.reasons, ...(unclassified ? { unclassified: true } : {}), auto: autoMinor, state: "queued", attempts: 0, createdAt: t, updatedAt: t };
  return "created";
}

// ---- the four classes, in ONE vocabulary used by the monitor, status, the session hint, the CLI and the engine's own instructions -----------------------------

export type ConflictClass = "minor-auto" | "minor-needs-decision" | "substantive" | "unclassified";

/**
 * Derived, never stored: what the engine will actually do with this conflict.
 *   minor-auto            minor by the engine's rules AND the developer authorized automatic resolution (conflicts.autoMinor): ESSPI resolves it, re-verifies, and asks again before publishing
 *   minor-needs-decision  minor by the engine's rules, but automatic resolution is NOT authorized (or it was tried and gave up): it goes to the developer like any other conflict
 *   substantive           the engine's rules say it is more than minor (a manifest, config or security-sensitive file, a file outside the plan, too large ...): the developer decides
 *   unclassified          no classification is available: treated like substantive, never as minor
 */
export function conflictClass(job: Pick<ConflictJob, "kind" | "unclassified" | "auto" | "state">): ConflictClass {
  if (job.unclassified) return "unclassified";
  if (job.kind === "substantive") return "substantive";
  return job.auto === true && job.state !== "needs-approval" ? "minor-auto" : "minor-needs-decision";
}

export const CONFLICT_CLASS_TEXT: Record<ConflictClass, string> = {
  "minor-auto": "minor: ESSPI resolves it automatically, as you authorized",
  "minor-needs-decision": "minor, but automatic resolution is not authorized (or did not succeed): it needs your decision",
  substantive: "substantive: it needs your decision",
  unclassified: "unclassified: it is treated as needing your decision",
};

/** A short label for lists and one-line status ("minor-auto" etc. with the reason a decision is needed). */
export function conflictLabel(job: ConflictJob): string {
  const c = conflictClass(job);
  return c === "minor-auto" ? "minor, automatic" : c === "minor-needs-decision" ? "minor, your decision" : c === "substantive" ? `substantive${job.reasons[0] ? ` (${job.reasons[0]})` : ""}` : "unclassified";
}

export const conflictText = (task: Task, job: ConflictJob): string =>
  `team ${task.team}: CONFLICT with ${task.targetRef} (${shortHash(job.targetSha)}) in ${job.files.slice(0, 4).join(", ")}${job.files.length > 4 ? ", ..." : ""}: ${CONFLICT_CLASS_TEXT[conflictClass(job)]}${conflictClass(job) === "substantive" || conflictClass(job) === "unclassified" ? ` (${job.reasons[0] ?? "no reason recorded"})` : ""}`;

// ---- who may take a job up, and when ---------------------------------------------------------------------------------------------------------------

function interactiveActive(store: Store, task: Task, quietSeconds: number): boolean {
  try {
    const f = join(store.ctx.stateDir, "monitor", task.id, "activity.json");
    if (!existsSync(f)) return false;
    const a = JSON.parse(readFileSync(f, "utf8")) as { text?: string; at?: string };
    if (!a.at || a.text === "Session closed") return false;
    return Date.now() - Date.parse(a.at) < quietSeconds * 1000;
  } catch { return false; }
}

/** Why this task cannot take up its conflict job right now (null = it can). Shared by the queue (interactive) and the headless worker. */
export function eligibility(store: Store, task: Task, mode: "interactive" | "headless"): string | null {
  const cfg = store.config().conflicts;
  if (isTerminal(task.state)) return "the task is finished";
  if (!CHECKPOINTS.includes(task.state)) return `the task is ${task.state}; a conflict is taken up at a safe checkpoint (after the code is written and verified, or while a PR waits)`;
  if (task.state === "PREPARING_FINAL_REPORT" && mode === "headless") return "the orchestrator is preparing the report";
  if (OPEN_PR_STATES.includes(task.state) && cfg.syncOpenPrs === "never") return "syncOpenPrs is 'never': the open PR is only reported on";
  if (task.completion?.lease && completionLeaseLive(task.completion)) return "Blueprint's /complete is running";
  if (task.sync.state === "WAITING_CONFLICT_APPROVAL" || task.sync.state === "SYNCING") return `a conflict resolution is already ${task.sync.state === "SYNCING" ? "in progress" : "awaiting your decision"}`;
  if (!existsSync(task.worktree)) return "the worktree is missing";
  const j = task.conflictJob;
  if (!(j?.merging && git(task.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0)) {
    if (git(task.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0) return "a merge that ESSPI did not start is in progress in the worktree";
    if (!isClean(task.worktree)) return "the worktree has uncommitted changes";
  }
  if (mode === "headless" && interactiveActive(store, task, cfg.headless.quietSeconds)) return `a session was active in this worktree in the last ${cfg.headless.quietSeconds} seconds`;
  return null;
}

// ---- the merge the engine starts, and proof that it is ours ----------------------------------------------------------------------------------------

const mergeHead = (wt: string): string | null => { const r = git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]); return r.code === 0 ? r.out.trim() : null; };
/** A merge in the worktree is ESSPI's own only when this job started it and nothing has moved since: same recorded head, MERGE_HEAD is exactly the job's target. */
const ownMerge = (task: Task, job: ConflictJob): boolean => !!job.merging && !!job.startHead && mergeHead(task.worktree) === job.targetSha && headSha(task.worktree) === job.startHead;

function abortOwnMerge(task: Task, job: ConflictJob): { aborted: boolean; note: string } {
  if (!job.merging) return { aborted: false, note: "no merge was started" };
  if (!mergeHead(task.worktree)) { job.merging = false; return { aborted: false, note: "no merge is in progress any more" }; }
  if (!ownMerge(task, job)) return { aborted: false, note: "a merge is in progress that ESSPI cannot prove it started; it was left exactly as it is" };
  const r = git(task.worktree, ["merge", "--abort"]);
  if (r.code !== 0) return { aborted: false, note: `git merge --abort failed (${r.err.trim().slice(0, 100)}); left as it is` };
  job.merging = false;
  return { aborted: true, note: "the merge ESSPI started was aborted; the branch is exactly as it was" };
}

/** Give the task back to the state it was in before the job opened a cycle (nothing was committed, so every approval and the report are still what they were). */
function restoreTask(task: Task, job: ConflictJob): void {
  if (task.state === "REVISING" && task.autoRevision?.kind === "conflict") {
    task.autoRevision = undefined;
    markState(task, job.origState ?? "PREPARING_FINAL_REPORT");
  }
  if (task.sync.state === "SYNCING") task.sync = { ...task.sync, state: "STALE", note: "automatic conflict resolution was given up; the conflict is still open" };
}

// ---- begin / finish / fail / abort -----------------------------------------------------------------------------------------------------------------

export interface BeginResult {
  phase: "resolve" | "propose" | "wait" | "none" | "superseded" | "busy";
  message: string; token?: string; files?: string[]; job?: ConflictJob;
}

const find = (store: Store, s: State, teamArg: string): Task => store.activeTask(s, teamKey(teamArg));

function issueLease(job: ConflictJob, mode: "interactive" | "headless", pid: number | undefined, headlessMinutes: number): string {
  const token = newId("L");
  const at = now();
  const mins = mode === "headless" ? headlessMinutes * 3 + 10 : LEASE_MINUTES;
  job.lease = { token, mode, pid, pidStart: pid ? procInfo(pid).start : undefined, at, heartbeatAt: at, expiresAt: new Date(Date.now() + mins * 60_000).toISOString() };
  return token;
}

/**
 * Take the job up: revalidate everything against Git, take the lease, and (for a minor conflict the developer authorized) start the merge. Returns what the caller must do next.
 * `token` lets the holder of a lease resume it. A takeover of an EXPIRED lease needs more than the clock (see below) and always changes the token.
 */
export function beginJob(store: Store, teamArg: string, opts: { mode: "interactive" | "headless"; token?: string; pid?: number }): BeginResult {
  const meta = store.read().repo;
  const t0 = find(store, store.read(), teamArg);
  needWorktree(t0);
  if (meta) { const f = fetchRemote(store.ctx.repoRoot, meta.remote); if (!f.ok) return { phase: "wait", message: `Cannot verify the latest ${t0.targetRef} (${f.err}); nothing was started.` }; }
  return store.mutate((s): BeginResult => {
    const task = find(store, s, teamArg);
    const cfg = store.config();
    const job = task.conflictJob;
    if (!job || FINAL_JOB_STATES.includes(job.state)) return { phase: "none", message: "There is no open conflict job for this team." };
    if (job.state === "proposed") return { phase: "none", message: "The conflict resolution proposal awaits the developer's decision; nothing to start.", job };

    // 1. Is the job still about the code and the target that exist now? If not it is superseded, and a fresh one is created from the new pair.
    const target = revParse(store.ctx.repoRoot, task.targetRef);
    const head = headSha(task.worktree);
    const headOk = head === (job.merging ? job.startHead : job.headSha);
    if (!target || target !== job.targetSha || !headOk) {
      const a = abortOwnMerge(task, job);
      restoreTask(task, job);
      job.state = "superseded"; job.lease = undefined; job.updatedAt = now(); retire(task, job, "superseded", target !== job.targetSha ? "the target moved" : "the branch head moved");
      store.event("conflict-job-superseded", { task: task.id, key: shortHash(job.key.split(":")[2] ?? ""), why: target !== job.targetSha ? "target" : "head", aborted: a.aborted });
      return { phase: "superseded", message: `The job is outdated (${target !== job.targetSha ? `${task.targetRef} moved` : "the branch moved"}); ${a.note}. A new job is created from the current state at the next check.` };
    }

    // 2. Lease. A live lease belongs to someone; an expired one is a reason to LOOK, not proof the holder stopped.
    const l = job.lease;
    const resumes = !!l && !!opts.token && l.token === opts.token;
    if (l && !resumes) {
      if (leaseLive(job)) return { phase: "busy", message: `Another ${l.mode} worker holds this job (since ${l.at}${l.pid ? `, pid ${l.pid}` : ""}). It is not started twice.`, job };
      if (holderAlive(job) === true) return { phase: "busy", message: `The lease expired but its worker (pid ${l.pid}) is still running; it is not taken over.`, job };
      if (holderAlive(job) === undefined && interactiveActive(store, task, cfg.conflicts.headless.quietSeconds)) return { phase: "busy", message: "The lease expired, but a session was active in this worktree a moment ago; it is not taken over while that is possible.", job };
      if (job.merging && !ownMerge(task, job)) return { phase: "wait", message: "The previous worker's merge is not in the state ESSPI recorded, so it is not taken over. Run 'esspi conflict-job abort' to look at it.", job };
    }
    const inProgress = !!job.merging && task.state === "REVISING" && task.autoRevision?.kind === "conflict" && ownMerge(task, job);     // resuming or taking over a resolution that is already under way
    const why = inProgress ? null : eligibility(store, task, opts.mode);
    if (why) return { phase: "wait", message: `Not now: ${why}. It is taken up at the next safe checkpoint.`, job };

    // 3. Bounded attempts: after the limit the conflict goes to the developer through the existing proposal flow.
    if (!resumes && job.attempts >= cfg.maxRepairAttempts && job.state !== "needs-approval") {
      job.state = "needs-approval"; job.reasons = [...job.reasons, `automatic resolution was tried ${job.attempts} time(s) without success`];
    }
    job.auto = cfg.conflicts.autoMinor;                                                   // what the developer's config says NOW (display only; the decision below uses the same value)
    const auto = job.kind === "minor" && !job.unclassified && cfg.conflicts.autoMinor && job.state !== "needs-approval";
    job.updatedAt = now();
    const token = resumes ? opts.token! : issueLease(job, opts.mode, opts.pid, cfg.conflicts.headless.timeoutMinutes);
    if (resumes && job.lease) { job.lease.heartbeatAt = now(); job.lease.expiresAt = new Date(Date.now() + LEASE_MINUTES * 60_000).toISOString(); }

    if (!auto) {
      // A decision is needed: the existing flow. The task's sync state becomes CONFLICT so `conflict-propose` accepts the proposal that is written next.
      job.state = "needs-approval"; job.attempts += 1;
      task.sync = { ...task.sync, state: "CONFLICT", targetSha: job.targetSha, headSha: job.headSha, checkedAt: now(), conflictFiles: job.files, note: `${job.files.length} conflicted file(s); a resolution proposal is needed` };
      store.event("conflict-job-propose", { task: task.id, files: job.files, attempts: job.attempts });
      return { phase: "propose", token, files: job.files, job, message: `This conflict is ${CONFLICT_CLASS_TEXT[conflictClass(job)]}${job.reasons[0] ? ` (${job.reasons[0]})` : ""}. Read both sides of ${job.files.join(", ")}, write a short resolution proposal (what each side intended, how they combine, risks) and run: esspi conflict-propose team${task.team} <file>. Do not change any code.` };
    }

    // 4. The developer authorized automatic MINOR resolution: the engine starts the merge itself, so the worktree holds exactly Git's own result plus the conflicted files.
    if (!(job.merging && ownMerge(task, job))) {
      if (!isClean(task.worktree)) return { phase: "wait", message: "The worktree has uncommitted changes; nothing was started.", job };
      const m = git(task.worktree, ["merge", "--no-commit", "--no-ff", job.targetSha]);
      const unmerged = git(task.worktree, ["diff", "--name-only", "--diff-filter=U"]).out.split("\n").map((x) => x.trim()).filter(Boolean).sort();
      if (m.code === 0 || (mergeHead(task.worktree) === null && !unmerged.length)) {
        if (mergeHead(task.worktree)) git(task.worktree, ["merge", "--abort"]);
        job.state = "superseded"; job.lease = undefined; retire(task, job, "superseded", "the merge no longer conflicts");
        return { phase: "superseded", message: "The merge no longer conflicts; the ordinary sync takes it from here." };
      }
      if (unmerged.join("\n") !== [...job.files].sort().join("\n")) {
        git(task.worktree, ["merge", "--abort"]);
        job.kind = "substantive"; job.state = "needs-approval"; job.lease = undefined;
        job.reasons = [...job.reasons, `the conflicted files differ from the simulation (${unmerged.slice(0, 3).join(", ")})`];
        return { phase: "wait", message: `The merge conflicts in different files than simulated; it was aborted and the conflict goes to the developer.`, job };
      }
      job.startHead = head; job.merging = true;
    }
    job.attempts += 1; job.state = "running"; job.origState = task.state === "REVISING" ? (job.origState ?? "PREPARING_FINAL_REPORT") : task.state;
    // The prior report's title and body are kept, so a new report can be prepared after verification without asking the model for them.
    if (task.report && !job.prMeta) {
      try { const body = join(task.runDir, "pr-body.md"); writeFileSync(body, readFileSync(task.report.bodyFile, "utf8")); job.prMeta = { title: task.report.title, bodyFile: body }; } catch { /* the orchestrator can supply them */ }
    }
    if (task.state !== "REVISING") {
      task.autoRevision = { kind: "conflict", baseCodeId: codeIdentity(task.worktree), at: now() };
      if (task.state !== "PROPOSING_REVISIONS") transition(s, task, "PROPOSING_REVISIONS", { store });
      transition(s, task, "REVISING", { store });
    }
    task.sync = { state: "SYNCING", targetSha: job.targetSha, headSha: job.headSha, checkedAt: now(), conflictFiles: job.files, note: "automatic resolution of a minor conflict (authorized in the config); re-verification follows" };
    store.event("conflict-job-begin", { task: task.id, mode: opts.mode, attempts: job.attempts, files: job.files });
    return { phase: "resolve", token, files: job.files, job, message: `Resolve the conflict markers in exactly these files and nothing else: ${job.files.join(", ")}. Keep BOTH sides: this branch's approved work and what the target added. Do not take one side wholesale, do not edit other files, and do not run git add, commit, merge, reset or stash (ESSPI checks the result and commits the merge itself). When the markers are gone run: esspi conflict-job finish team${task.team} --token ${token}` };
  });
}

export interface FinishResult { ok: boolean; message: string; reasons?: string[]; next: "verify" | "propose" | "stale" }

/** The worker says it is done. Revalidate, check the resolution, commit the merge, and hand the task to the existing VERIFYING stage. */
export function finishJob(store: Store, teamArg: string, token: string): FinishResult {
  const meta = store.read().repo;
  const t0 = find(store, store.read(), teamArg);
  if (meta) fetchRemote(store.ctx.repoRoot, meta.remote);                                   // the target is read again, from the freshly fetched remote, right before anything is committed
  return store.mutate((s): FinishResult => {
    const task = find(store, s, teamArg);
    if (task.id !== t0.id) throw new EsspiError("RACE", "The team changed task.");
    const job = task.conflictJob;
    if (!job || job.state !== "running" || !job.lease || job.lease.token !== token) throw new EsspiError("LEASE_MISMATCH", "This session does not hold the conflict job (it finished, was superseded, or another worker took it over). Nothing was changed.");
    const target = revParse(store.ctx.repoRoot, task.targetRef);
    if (target !== job.targetSha) {
      const a = abortOwnMerge(task, job); restoreTask(task, job);
      job.state = "superseded"; job.lease = undefined; retire(task, job, "superseded", "the target moved during resolution");
      return { ok: false, next: "stale", message: `${task.targetRef} moved during the resolution; ${a.note}. Nothing was committed; a new job is created for the new target.` };
    }
    if (!ownMerge(task, job)) throw new EsspiError("MERGE_STATE", "The merge in the worktree is not the one ESSPI started (the head or MERGE_HEAD changed). Nothing was committed; run 'esspi conflict-job abort' to look at it.");
    const reasons = checkResolution(store, task, job);
    if (reasons.length) {
      const a = abortOwnMerge(task, job); restoreTask(task, job);
      job.kind = "substantive"; job.state = "needs-approval"; job.lease = undefined; job.reasons = [...job.reasons, ...reasons]; job.updatedAt = now();
      task.sync = { ...task.sync, state: "CONFLICT", targetSha: job.targetSha, headSha: job.headSha, conflictFiles: job.files, checkedAt: now(), note: "the automatic resolution was not accepted" };
      store.event("conflict-job-rejected", { task: task.id, reasons });
      return { ok: false, next: "propose", reasons, message: `The resolution was NOT accepted (${reasons.join("; ")}). ${a.note}. The conflict goes to the developer: write a resolution proposal and run esspi conflict-propose team${task.team} <file>.` };
    }
    const sha = git(task.worktree, ["commit", "-q", "-m", `Merge ${task.targetRef} (${shortHash(job.targetSha)}) into ${task.branch}\n\nESSPI resolved ${job.files.length} conflicted file(s) (${job.files.join(", ")}); a minor conflict, resolution checked by the engine and authorized in the ESSPI config.`]);
    if (sha.code !== 0) throw new EsspiError("COMMIT_FAILED", `The merge could not be committed (${sha.err.trim().slice(0, 120)}). Nothing was lost; try finish again or abort.`);
    const newHead = headSha(task.worktree);
    if (!isAncestor(task.worktree, job.targetSha, newHead) || !isAncestor(task.worktree, job.startHead!, newHead)) throw new EsspiError("NOT_MERGED", "The committed merge does not contain both the branch and the target.");
    job.merging = false;
    finalize(store, s, task, job, "auto", newHead, job.lease.mode === "headless");   // a headless worker keeps the lease through verification and the report: nobody else works in the worktree meanwhile
    return { ok: true, next: "verify", message: `Conflict resolved and committed (${shortHash(newHead)}). Independent re-verification is now required; the report and every approval were invalidated. Verify (esspi-ai-dev:verification), then prepare the report.` };
  });
}

/** The resolution is in the branch: record it, invalidate what depended on the old code, and hand over to verification. Used by finishJob and by the approved-proposal path (syncComplete). */
export function finalize(store: Store, s: State, task: Task, job: ConflictJob, via: "auto" | "approved", newHead: string, keepLease = false): void {
  job.state = "resolved"; job.via = via; job.newHead = newHead; job.resolvedAt = now(); if (!keepLease) job.lease = undefined; job.updatedAt = now();
  retire(task, job, "resolved");
  task.autoRevision = undefined;
  task.sync = { state: "VERIFYING", targetSha: job.targetSha, headSha: newHead, checkedAt: now(), note: `conflict resolved (${via === "auto" ? "automatically, minor" : "approved by the developer"}); re-verification required` };
  task.report = undefined; task.verification = undefined;
  (task.revisionLog ??= []).push({ n: task.revisionLog.length + 1, at: now(), source: "conflict", class: "conflict", baseCodeId: task.revisions?.codeId ?? "", codeId: codeIdentity(task.worktree), files: job.files, lines: 0 });
  if (task.state === "REVISING") transition(s, task, "VERIFYING", { store });
  store.event("conflict-job-resolved", { task: task.id, via, files: job.files, head: shortHash(newHead) });
}

/** The worker is finished with the job (the whole chain ran, or stopped at a human gate): let go of the lease. Only the holder can. */
export function releaseJob(store: Store, teamArg: string, token: string): void {
  store.mutate((s) => {
    const job = find(store, s, teamArg).conflictJob;
    if (job?.lease && job.lease.token === token) { job.lease = undefined; job.updatedAt = now(); }
  });
}

/** Give a job up (a worker failed or stopped). The merge ESSPI started is aborted only if it is provably ours; the job is retried while attempts remain, then goes to the developer. */
export function failJob(store: Store, teamArg: string, token: string | null, reason: string): string {
  return store.mutate((s) => {
    const task = find(store, s, teamArg);
    const job = task.conflictJob;
    if (!job || !job.lease) return "There is no conflict job in progress.";
    if (token !== null && job.lease.token !== token) throw new EsspiError("LEASE_MISMATCH", "This session does not hold the conflict job.");
    if (job.state !== "running") { job.lease = undefined; job.updatedAt = now(); return "The worker released the conflict job."; }      // proposing, verifying or reporting: nothing of the merge is left to undo
    return giveUp(store, task, job, reason);
  });
}

function giveUp(store: Store, task: Task, job: ConflictJob, reason: string): string {
  const a = abortOwnMerge(task, job);
  restoreTask(task, job);
  job.lease = undefined; job.updatedAt = now(); job.failure = { at: now(), reason: reason.slice(0, 300) };
  const more = job.attempts < store.config().maxRepairAttempts;
  job.state = more ? "queued" : "needs-approval";
  if (!more) { job.kind = "substantive"; job.reasons = [...job.reasons, `automatic resolution failed ${job.attempts} time(s): ${reason.slice(0, 120)}`]; }
  store.event("conflict-job-failed", { task: task.id, attempts: job.attempts, retry: more, reason: reason.slice(0, 200) });
  return `${a.note}. ${more ? `The job will be retried (attempt ${job.attempts} of ${store.config().maxRepairAttempts} used).` : "No attempts are left: the conflict goes to the developer through the existing proposal flow."}`;
}

/** The developer (or a session) deliberately stops the job. Only a merge ESSPI provably started is aborted. */
export function abortJob(store: Store, teamArg: string): string {
  return store.mutate((s) => {
    const task = find(store, s, teamArg);
    const job = task.conflictJob;
    if (!job || FINAL_JOB_STATES.includes(job.state)) return "There is no open conflict job.";
    const a = abortOwnMerge(task, job);
    restoreTask(task, job);
    job.lease = undefined; job.state = "queued"; job.updatedAt = now();
    store.event("conflict-job-abort", { task: task.id, aborted: a.aborted });
    return `${a.note}. The job is queued again (nothing was committed).`;
  });
}

/**
 * Called by every monitor cycle: a headless worker whose process is gone (proved by pid AND start time, not by the clock) gives its job up so it is retried or escalated.
 * An interactive lease is never reaped automatically: a closed session leaves no process to look at, so the lease simply expires and the next `begin` applies the takeover rules.
 */
export function reapJobs(store: Store): string[] {
  const out: string[] = [];
  sweepHooks(store.ctx.stateDir);
  const s = store.read();
  for (const t of Object.values(s.tasks)) {
    const j = t.conflictJob;
    if (!j || !j.lease || j.lease.mode !== "headless" || !j.lease.pid) continue;
    const p = procInfo(j.lease.pid);
    const gone = !p.alive || (!!j.lease.pidStart && !!p.start && p.start !== j.lease.pidStart);
    if (!gone) continue;
    // A worker is started detached, so it leads its own process group: whatever it spawned (the claude run) is still in that group. Stop the leftovers BEFORE the merge is aborted, so
    // an orphaned agent cannot keep editing a worktree the job has let go of. (A group id that is a dead worker's pid can only contain that worker's own descendants.)
    try { process.kill(-j.lease.pid, "SIGKILL"); } catch { /* no group left: nothing was orphaned */ }
    try { out.push(`team ${t.team}: the headless conflict worker stopped; ${failJob(store, t.team, null, "the worker process stopped before it finished")}`); }
    catch (e) { out.push(`team ${t.team}: could not recover the conflict job (${(e as Error).message})`); }
  }
  return out;
}

/** A job is settled without ESSPI's own merge: the developer approved a proposal and the Development Agent applied it (`sync-complete`). */
export function markResolvedByApproval(task: Task, newHead: string): void {
  const j = task.conflictJob;
  if (!j || FINAL_JOB_STATES.includes(j.state) || j.targetSha !== task.conflict?.targetSha) return;
  j.state = "resolved"; j.via = "approved"; j.newHead = newHead; j.resolvedAt = now(); j.lease = undefined; j.merging = false; j.updatedAt = now();
  retire(task, j, "resolved");
}

export function supersedeJob(task: Task, why: string): void {
  const j = task.conflictJob;
  if (!j || FINAL_JOB_STATES.includes(j.state)) return;
  j.state = "superseded"; j.lease = undefined; j.merging = false; j.updatedAt = now();
  retire(task, j, "superseded", why);
}

/**
 * ONE short comment on the PR, only after the authorized update was really pushed. Idempotent three ways: the job remembers it posted, a claim stops two processes posting at the same
 * moment, and the comment carries a hidden marker the provider looks for before it posts (so even a crash between the post and the record posts nothing twice).
 */
export function postPendingComments(store: Store, provider: Provider, ref: RepoRef | null): string[] {
  const out: string[] = [];
  if (!ref || !provider.commentPr || !store.config().conflicts.comment) return out;
  for (const t of Object.values(store.read().tasks)) {
    const j = t.conflictJob;
    if (!j || j.state !== "published" || j.comment || !t.pr?.number || (j.commentTries ?? 0) >= 3) continue;
    if (!hostingMatches(t.hosting, provider.id, ref)) continue;                                  // a task's comment goes only to the repository its PR is in
    const claimed = store.mutate((s) => {
      const jj = s.tasks[t.id]?.conflictJob;
      if (!jj || jj.key !== j.key || jj.comment) return false;
      if (jj.commentClaim && Date.now() - Date.parse(jj.commentClaim) < 120_000) return false;
      jj.commentClaim = now(); return true;
    });
    if (!claimed) continue;
    const v = t.verification;
    const body = [`**ESSPI updated this branch after \`${t.targetRef}\` moved** (${shortHash(j.targetSha)}).`, "",
      `- Conflict in ${j.files.map((f) => `\`${f}\``).join(", ")} resolved ${j.via === "auto" ? "automatically (a minor conflict, authorized by the developer's configuration); both sides' changes were kept" : "as the developer approved in the resolution proposal (the resolution is the developer's choice; see the task report)"}.`,
      `- Independent verification: ${v ? `${v.passed ? "passed" : "NOT passed"} (${v.requiredCount} required checks)` : "recorded in the task report"}.`,
      "- The update was pushed after the developer's fresh PR Creation Approval. Nothing was merged; merging stays a human decision."].join("\n");
    const r = provider.commentPr(ref, t.pr.number, body, `<!-- esspi-conflict-update:${j.key} -->`);
    store.mutate((s) => {
      const jj = s.tasks[t.id]?.conflictJob;
      if (!jj || jj.key !== j.key) return;
      jj.commentClaim = undefined;
      if (r.ok) jj.comment = { postedAt: now(), pr: t.pr!.number! }; else jj.commentTries = (jj.commentTries ?? 0) + 1;
    });
    out.push(r.ok ? `team ${t.team}: ${r.data?.posted === false ? "the PR already had the conflict comment" : "posted the conflict-resolution comment"} on #${t.pr.number}` : `team ${t.team}: PR comment not posted (${r.detail})`);
  }
  return out;
}

// ---- visibility -------------------------------------------------------------------------------------------------------------------------------------

export function jobLine(task: Task): string | null {
  const j = task.conflictJob;
  if (!j) return null;
  const w = j.lease ? ` — ${j.lease.mode} worker${j.lease.pid ? ` pid ${j.lease.pid}` : ""}${leaseExpired(j) ? " (lease EXPIRED, not taken over)" : ""}` : "";
  return `conflict job ${j.state.toUpperCase()} (${conflictLabel(j)}, ${j.files.length} file(s): ${j.files.slice(0, 3).join(", ")}; target ${shortHash(j.targetSha)}; attempts ${j.attempts})${w}${j.state === "needs-approval" && j.reasons.length ? ` — ${j.reasons[0]}` : ""}`;
}

export function jobStatusText(store: Store, scope: string): string {
  const s = store.read();
  const tasks = Object.values(s.tasks).filter((t) => !isTerminal(t.state) && t.conflictJob && (scope === "all" || t.team === teamKey(scope)));
  if (!tasks.length) return "No conflict jobs.";
  return tasks.map((t) => {
    const j = t.conflictJob!;
    return [`team${t.team} (${t.id}, ${t.state}): ${jobLine(t)}`, ...(j.failure ? [`  last failure: ${j.failure.reason}`] : []), ...(j.runs?.length ? [`  headless runs: ${j.runs.map((r) => `${r.role} ${r.ok ? "ok" : "failed"} ${Math.round(r.ms / 1000)}s${r.costUsd !== undefined ? ` $${r.costUsd.toFixed(2)}` : ""}`).join("; ")}`] : []),
      ...(j.comment ? [`  PR comment posted ${j.comment.postedAt} on #${j.comment.pr}`] : [])].join("\n");
  }).join("\n");
}

export type { Classification };
export { classifyConflict };
