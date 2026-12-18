// PR monitor + target-branch tracking. Runs lazily (on status/sync/publish/session start) under a non-blocking lock, so any number of terminals produce at most one cycle at a
// time, and continuously from the background watcher (one per repository). After downtime the next cycle reconciles everything missed. No model calls.
//
// Beta.11: both the target fetch (git fetch) and every tracked PR (one provider read each, or one batch read) are checked every 15 seconds by default (pollIntervalSeconds, prPollSeconds). Nothing is requested
// twice: a PR is read once per cycle however many teams need it, a PR read a moment ago by another process is reused, a moved target reads the relevant PRs at once, and provider
// trouble (rate limit, network, auth) backs the provider requests off exponentially without stopping the git side. Every event is announced once, keyed by what it is about, and
// the keys survive restarts. Every active team's merge with the new target is simulated (read only, no tokens) so a conflict is known the moment the target moves.
//
// Beta.12 (Bitbucket Cloud, same defaults): the PRs due this cycle are read with ONE batch request, CI is read separately and only when it can have changed (not settled, a new head or
// PR stamp, the target moved, or the settled interval passed, which is how a pipeline rerun on the same commit is noticed), and every request is counted in a shared hourly budget
// (rateBudgetPerHour, default 800). At 80% of it the scheduled PR reads slow down smoothly and the monitor says so; at 100% they pause. git fetch and local conflict detection are never slowed.
import { refreshLiveness } from "./launch.ts";
import { retryWaitingActivations } from "./ticket.ts";
import { autoPass } from "./ticketauto.ts";
import { beta14TicketProblem } from "./compat.ts";
import { isChild } from "./role.ts";
import { existsSync } from "node:fs";
import { fetchRemote, git, headSha, isAncestor, revParse } from "./git.ts";
import { tryLock } from "./fsx.ts";
import { activateQueued, providerById, providerOf, repoRef, syncTask } from "./coordinator.ts";
import { describeIdentity, driftMessage, hostingMatches, noteDrift, taskTarget } from "./hosting.ts";
import { assessMerge, conflictClass, conflictText, ensureJob, postPendingComments, reapJobs } from "./conflictjob.ts";
import { notify } from "./notify.ts";
import { releaseSlot } from "./approval.ts";
import { cleanupPass } from "./ticketcleanup.ts";
import type { Store } from "./state.ts";
import type { Config, MergeCheck, PrRecord, State, Task } from "./types.ts";
import { markState, transition, isTerminal } from "./workflow.ts";
import { now, sameSha, shortHash } from "./util.ts";
import { checkpointRunDir } from "./rundir.ts";
import { writeOutcome } from "./outcome.ts";
import { safeReconcile } from "./workspace.ts";
import { cleanupSetup } from "./setup-cleanup.ts";
import type { FailureKind } from "./provider.ts";
import { asManualCheck, paceFor, paceLine, usedLastHour, type Pace } from "./ratebudget.ts";

export interface TickReport { ran: boolean; reason?: string; changes: string[]; offline?: boolean }
export interface TickOptions {
  force?: boolean;                // run now, ignoring the schedule (a command the developer ran, or the watcher)
  scheduled?: boolean;            // together with force: this is the watcher's own timer, so the per-PR schedule, the provider backoff and the request budget apply. A manual force reads every PR.
}

const floorSeconds = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.max(5, n) : 15);
/** The polling intervals in milliseconds (git fetch, PR reads, and how often a SETTLED CI result is re-read). ESSPI_WATCH_INTERVAL_MS (tests, diagnostics) overrides all of them. */
export function intervals(cfg: Config): { fetchMs: number; prMs: number; ciMs: number } {
  const o = Number(process.env.ESSPI_WATCH_INTERVAL_MS);
  if (o > 0) return { fetchMs: o, prMs: o, ciMs: o };
  const ci = typeof cfg.ciRefreshSeconds === "number" && Number.isFinite(cfg.ciRefreshSeconds) ? Math.max(15, cfg.ciRefreshSeconds) : 60;
  return { fetchMs: floorSeconds(cfg.pollIntervalSeconds) * 1000, prMs: floorSeconds(cfg.prPollSeconds) * 1000, ciMs: ci * 1000 };
}
const budgetOf = (cfg: Config): number => (typeof cfg.rateBudgetPerHour === "number" && Number.isFinite(cfg.rateBudgetPerHour) ? Math.max(50, Math.floor(cfg.rateBudgetPerHour)) : 800);

const REUSE_MS = 1500;                // a PR read this recently (by another process) is reused, not requested again
const SEEN_KEPT = 300;
const MAX_BACKOFF_S = 900;

/** First time this key is seen: true. Keys persist in the state, so a restart or a recovered session never repeats an announcement. */
export function once(s: State, key: string): boolean {
  const seen = (s.monitor.seen ??= []);
  if (seen.includes(key)) return false;
  seen.push(key);
  if (seen.length > SEEN_KEPT) seen.splice(0, seen.length - SEEN_KEPT);
  return true;
}

interface Note { key?: string; team?: string; level?: "info" | "warn"; text: string; silent?: boolean }
interface PrRead { at: string; ok: boolean; pr?: PrRecord; detail: string; kind?: FailureKind; retryAfterSeconds?: number; /** The host that answered, when it is not the connected repository's. */ via?: string }
/** Drop the keys a partial read did not carry (a Bitbucket batch read has no `ci`), so merging never erases what an earlier read knew. */
const defined = (o: PrRecord): PrRecord => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as PrRecord;

/** One monitoring cycle. A check the developer asked for (`force` without `scheduled`) is never withheld by a provider pause: it makes its one attempt and reports what the provider says. */
export function tick(store: Store, opts: TickOptions = {}): TickReport {
  const r = asManualCheck(!!opts.force && !opts.scheduled, () => tickCycle(store, opts));
  maintainTickets(store);
  return r;
}

/**
 * Collaborative tickets only (a no-op for every repository without one): refresh each worker session's liveness verdict. Throttled, never throws, never calls a model. A ticket that
 * Beta.14 still works (state schema 2 with an unfinished ticket) is left alone: this engine does not operate on it.
 */
let lastTicketCheck = 0;
function maintainTickets(store: Store): void {
  try {
    if (Date.now() - lastTicketCheck < 5_000) return;
    lastTicketCheck = Date.now();
    const s = store.read(); if (s.schema !== 3 || beta14TicketProblem(s)) return;
    for (const p of Object.values(s.tasks)) if (p.ticket?.role === "parent" && !isTerminal(p.state)) refreshLiveness(store, p.id);
    autoPass(store);                                                   // handed-off workers whose turn has come (a lead that was dirty and is clean now, an integration a crash interrupted); off with ticket.autoIntegrate: false
    retryWaitingActivations(store);                                 // an approved split that found too few slots starts, unchanged, when enough are free (no model)
    cleanupPass(store);                                             // a COMPLETED ticket: archive, show the final summary for ticket.summarySeconds, then retire ITS monitor views (ticketcleanup.ts)
  } catch { /* the monitor must never affect the workflow */ }
}

function tickCycle(store: Store, opts: TickOptions): TickReport {
  const out = tryLock(store.lockPath("monitor"), (): TickReport => {
    noteDrift(store);                                                  // has the remote been re-pointed? recorded and announced, never acted on
    const s0 = store.read();
    const meta = s0.repo;
    if (!meta) return { ran: false, reason: "repository not connected", changes: [] };
    const cfg = store.config();
    const { fetchMs, prMs, ciMs } = intervals(cfg);
    if (!opts.force && s0.monitor.nextTickAfter && Date.now() < Date.parse(s0.monitor.nextTickAfter)) {
      return { ran: false, reason: "not due yet", changes: [] };
    }
    const manual = !!opts.force && !opts.scheduled;
    const changes: string[] = [];
    const notes: Note[] = [];
    const say = (n: Note): void => { changes.push(n.text); notes.push(n); };
    if (meta.drift) say({ key: `drift:${meta.drift.since}`, level: "warn", text: driftMessage(meta)! });
    const calls = { fetch: 1, prView: 0, prReused: 0, prNotDue: 0, ciRead: 0, batchRead: 0 };
    const active = Object.values(s0.tasks).filter((t) => !isTerminal(t.state) && !isChild(t));     // a ticket worker is judged against the TICKET branch (ticket.ts), never against the target: no sync, merge simulation or conflict job of its own

    // 1. Refresh the target ref(s). Failure => stale/unknown, with exponential backoff.
    const fetched = fetchRemote(store.ctx.repoRoot, meta.remote);
    if (!fetched.ok) {
      store.mutate((s) => {
        s.monitor.failures += 1;
        const wait = Math.min((fetchMs / 1000) * 2 ** s.monitor.failures, MAX_BACKOFF_S);
        s.monitor.nextTickAfter = new Date(Date.now() + wait * 1000).toISOString();
        s.monitor.lastTickAt = now();
        addCalls(s, calls);
        for (const t of Object.values(s.tasks)) if (!isTerminal(t.state) && t.pr?.number) t.pr = { ...t.pr, lastError: `offline: ${fetched.err}` };
      });
      store.event("monitor-offline", { err: fetched.err });
      return { ran: true, offline: true, reason: `cannot fetch ${meta.remote}: status is stale/unknown`, changes };
    }
    const targets = new Map<string, string>();
    for (const ref of new Set(active.map((t) => t.targetRef))) {
      const sha = revParse(store.ctx.repoRoot, ref);
      if (sha) targets.set(ref, sha);
    }
    const movedRefs = new Map<string, { from: string; to: string }>();
    for (const [ref, sha] of targets) { const prev = s0.monitor.targets[ref]; if (prev !== undefined && prev !== sha) movedRefs.set(ref, { from: prev, to: sha }); }

    // 2. What changed on the target: commit subjects and files (local Git only, no request), so each team can be told what actually happened.
    const what = new Map<string, { subjects: string[]; prs: string[]; files: string[] }>();
    for (const [ref, m] of movedRefs) {
      const log = git(store.ctx.repoRoot, ["log", "--format=%s", "-n", "8", `${m.from}..${m.to}`]);
      const subjects = log.code === 0 ? log.out.split("\n").map((l) => l.trim()).filter(Boolean) : [];
      const prs = [...new Set(subjects.flatMap((l) => [...l.matchAll(/\(#(\d+)\)|pull request #(\d+)/gi)].map((x) => x[1] ?? x[2]!)))];
      const files = git(store.ctx.repoRoot, ["diff", "--name-only", m.from, m.to]).out.split("\n").map((l) => l.trim()).filter(Boolean);
      what.set(ref, { subjects, prs, files });
    }

    // 3. Simulate the merge for every active team whose branch lacks the target, once per (branch head, target) pair (read only; busy teams too).
    const checks = new Map<string, MergeCheck>();
    const lacking = new Set<string>();
    for (const t of active) {
      const sha = targets.get(t.targetRef);
      if (!sha || t.state === "QUEUED" || !existsSync(t.worktree)) continue;
      const head = headSha(t.worktree);
      if (isAncestor(t.worktree, sha, head)) continue;
      lacking.add(t.id);
      const merging = t.conflictJob?.merging && head === t.conflictJob.startHead;     // the engine's own merge is in progress: the pair is the job's, nothing to simulate
      if (!cfg.conflicts.detect || merging || (t.mergeCheck?.targetSha === sha && t.mergeCheck.headSha === head)) continue;
      try { checks.set(t.id, assessMerge(store, t, sha, head)); } catch { /* detection is best effort; the sync itself still decides */ }
    }

    // 4. Query tracked PRs (network, outside the state lock): each PR once per cycle; scheduled by prPollSeconds; read at once when the target moved.
    const provider = providerOf(meta);
    const ref = repoRef(meta);
    const noun = provider?.noun ?? "the Git host";
    const prUpdates = new Map<string, PrRead>();
    const byNumber = new Map<number, PrRead>();
    let apiFail = null as { kind: FailureKind; detail: string; retryAfterSeconds?: number } | null;
    let apiAsked = false;
    const api0 = s0.monitor.api ?? s0.monitor.gh;                                                   // Beta.11 states call it `gh`
    const backingOff = !manual && !!api0 && Date.now() < Date.parse(api0.nextAfter);
    // The request budget paces SCHEDULED PR reads only (never git fetch, conflict detection, publishing or a manual refresh).
    const bkey = provider?.budgetKey && ref ? provider.budgetKey(ref) : null;
    const pace: Pace | null = bkey ? paceFor(usedLastHour(bkey), budgetOf(cfg), prMs) : null;
    const effPrMs = pace ? pace.intervalMs : prMs;
    const paused = !manual && pace?.state === "paused";
    if (provider && ref) {
      const due: Array<{ t: Task; n: number; moved: boolean }> = [];
      for (const t of active) {
        const n = t.pr?.number;
        if (!n || !hostingMatches(t.hosting, meta.provider, ref)) continue;                         // a task of another repository is never read through this one (see 4d)
        const cached = byNumber.get(n);
        if (cached) { prUpdates.set(t.id, cached); calls.prReused++; continue; }                     // two teams, one PR: one request
        if (due.some((d) => d.n === n)) { calls.prReused++; continue; }                            // already scheduled for this cycle: two teams, one PR, one request
        if (backingOff) continue;
        if (paused) { calls.prNotDue++; continue; }                                                // the hourly budget is used up: scheduled reads wait until requests age out
        const age = t.pr?.lastCheckedAt ? Date.now() - Date.parse(t.pr.lastCheckedAt) : Infinity;
        const moved = movedRefs.has(t.targetRef);
        if (!manual) {
          if (age < REUSE_MS && !t.pr?.lastError) { calls.prReused++; continue; }                    // another process read it a moment ago (a failed read is retried, never "reused")
          const retry = !!api0 && Date.now() >= Date.parse(api0.nextAfter);                           // the back-off is over: try again now
          if (!moved && !retry && age + Math.min(2000, effPrMs / 4) < effPrMs) { calls.prNotDue++; continue; }   // not due yet, and nothing moved
        }
        due.push({ t, n, moved });
      }
      const failRead = (n: number, r: { detail: string; kind?: FailureKind; retryAfterSeconds?: number }): void => {
        byNumber.set(n, { at: now(), ok: false, detail: r.detail, kind: r.kind, retryAfterSeconds: r.retryAfterSeconds });
        if (!apiFail) apiFail = { kind: r.kind ?? "error", detail: r.detail, retryAfterSeconds: r.retryAfterSeconds };
      };
      // 4a. one batch request for all due PRs when the provider has one (Bitbucket); the ones it did not return are read singly
      if (due.length >= 2 && provider.getPrs) {
        const r = provider.getPrs(ref, due.map((d) => d.n));
        calls.prView++; calls.batchRead++; apiAsked = true;
        if (!r.ok || !r.data) for (const d of due) failRead(d.n, r);
        else for (const d of due) { const p = r.data.prs[d.n]; if (p) byNumber.set(d.n, { at: now(), ok: true, pr: p, detail: "ok" }); }
      }
      // 4b. single reads (GitHub, a lone Bitbucket PR, and batch leftovers: a PR that is no longer open is read once to learn how it ended)
      for (const d of due) {
        if (byNumber.has(d.n)) continue;
        if (apiFail && apiFail.kind !== "error") break;                                              // rate limit, network or login failure: it would fail for every PR, so never keep asking (a PR-specific error does not stop the others)
        const r = provider.getPr(ref, d.n);
        calls.prView++; apiAsked = true;
        if (r.ok) byNumber.set(d.n, { at: now(), ok: true, pr: r.data, detail: r.detail });
        else failRead(d.n, r);
      }
      // 4c. CI, only where it can have changed (providers with a separate CI read)
      if (provider.getCi) {
        for (const d of due) {
          const read = byNumber.get(d.n);
          if (!read?.ok || !read.pr || read.pr.state !== "OPEN") continue;
          if (apiFail && apiFail.kind !== "error") break;
          const prev = d.t.pr;
          const lastCi = prev?.ciCheckedAt ? Date.parse(prev.ciCheckedAt) : 0;
          const published = [...(d.t.history ?? [])].reverse().find((h) => h.state === "WAITING_CI" || h.state === "PR_CREATED");
          const fresh = published ? Date.now() - Date.parse(published.at) < 180_000 : false;           // a pipeline takes a moment to appear after a push: look every poll for 3 minutes
          const headChanged = !!read.pr.headSha && !!prev?.headSha && !sameSha(read.pr.headSha, prev.headSha);
          const stampChanged = !!read.pr.stamp && read.pr.stamp !== prev?.stamp;
          const settledMs = Math.max(ciMs, pace && pace.state !== "normal" ? effPrMs : 0);
          const need = manual || !lastCi || prev?.ci === "PENDING" || (prev?.ci === "UNKNOWN" && fresh) || prev?.ci === undefined || headChanged || stampChanged || d.moved || Date.now() - lastCi >= settledMs;
          if (!need) continue;
          const c = provider.getCi(ref, d.n, read.pr.headSha);
          calls.ciRead++; apiAsked = true;
          if (c.ok && c.data) read.pr = { ...read.pr, ci: c.data.ci, ciCheckedAt: now() };
          else { read.pr = { ...read.pr, ci: "UNKNOWN" }; if (!apiFail) apiFail = { kind: c.kind ?? "error", detail: c.detail, retryAfterSeconds: c.retryAfterSeconds }; }   // unavailable is never reported as passing
        }
      }
      for (const t of active) { const n = t.pr?.number; const r = n && hostingMatches(t.hosting, meta.provider, ref) ? byNumber.get(n) : undefined; if (r && !prUpdates.has(t.id)) prUpdates.set(t.id, r); }
      // 4d. Tasks created for ANOTHER host or repository (the remote was moved): each is read from the repository it belongs to, one request each, never through the connected one.
      // Failures here stay local to the task (they never back off the connected repository's reads).
      const other = new Map<string, PrRead>();
      for (const t of active) {
        const n = t.pr?.number;
        if (!n || hostingMatches(t.hosting, meta.provider, ref)) continue;
        const tg = taskTarget(t.hosting); const fp = tg ? providerById(tg.id) : null;
        const key = `${t.hosting!.provider}/${t.hosting!.host}/${t.hosting!.repo}#${n}`;
        const age = t.pr?.lastCheckedAt ? Date.now() - Date.parse(t.pr.lastCheckedAt) : Infinity;
        if (!manual && age < effPrMs && !t.pr?.lastError) { calls.prNotDue++; continue; }
        let r = other.get(key);
        if (!r) {
          if (!tg || !fp) r = { at: now(), ok: false, detail: `PR status unknown: this task's pull request belongs to ${t.hosting ? describeIdentity({ provider: t.hosting.provider, host: t.hosting.host, owner: t.hosting.repo?.split("/")[0], repo: t.hosting.repo?.split("/")[1] }) : "another repository"}, which ESSPI cannot read for this project any more` };
          else { const x = fp.getPr(tg.ref, n); calls.prView++; r = x.ok ? { at: now(), ok: true, pr: x.data, detail: "ok", via: fp.noun } : { at: now(), ok: false, detail: x.detail, kind: x.kind }; }
          other.set(key, r);
        }
        prUpdates.set(t.id, r);
      }
    }

    // 5. Apply everything in one atomic mutation.
    store.mutate((s) => {
      s.monitor.failures = 0;
      s.monitor.lastTickAt = now();
      s.monitor.nextTickAfter = new Date(Date.now() + fetchMs).toISOString();
      addCalls(s, calls);
      if (apiAsked) {
        if (apiFail) {
          const failures = (s.monitor.api?.failures ?? s.monitor.gh?.failures ?? 0) + 1;
          const base = apiFail.kind === "rate-limit" ? Math.max(60, prMs / 1000) : prMs / 1000;
          const wait = Math.min(Math.max(base * 2 ** failures, apiFail.retryAfterSeconds ?? 0), MAX_BACKOFF_S);
          const since = s.monitor.api?.since ?? s.monitor.gh?.since ?? now();
          s.monitor.api = { failures, kind: apiFail.kind, lastError: apiFail.detail.slice(0, 200), nextAfter: new Date(Date.now() + wait * 1000).toISOString(), since };
          delete s.monitor.gh;
          if (failures === 1) say({ key: `gh-down:${since}`, level: "warn", text: `${noun} is ${apiFail.kind === "rate-limit" ? "rate limiting this account" : apiFail.kind === "auth" ? (provider?.id === "github" ? "refusing the saved login" : "refusing the saved credential") : "not answering"}; PR status is unknown until it recovers (retrying with backoff, next try in about ${Math.round(wait)}s). Git monitoring continues.` });
        } else if (s.monitor.api ?? s.monitor.gh) {
          const since = (s.monitor.api ?? s.monitor.gh)!.since; s.monitor.api = undefined; delete s.monitor.gh;
          say({ key: `gh-up:${since}`, text: `${noun} PR monitoring recovered.` });
        }
      }
      // pace: visible in the monitor line, announced once per change
      if (pace && pace.state !== "normal") {
        const was = s.monitor.pace;
        const since = was && was.state === pace.state ? was.since : now();
        s.monitor.pace = { state: pace.state, intervalSeconds: Math.round(pace.intervalMs / 1000), baseSeconds: Math.round(pace.baseMs / 1000), used: pace.used, budget: pace.budget, reserve: pace.reserve, since };
        if (!was || was.state !== pace.state) say({ key: `pace:${pace.state}:${since}`, level: "warn", text: paceLine(pace, noun) });
      } else if (s.monitor.pace) {
        const since = s.monitor.pace.since; s.monitor.pace = undefined;
        say({ key: `pace-up:${since}`, text: `${noun} request budget recovered: PR status is read every ${Math.round(prMs / 1000)}s again.` });
      }

      for (const [tref, sha] of targets) {
        const moved = movedRefs.get(tref);
        s.monitor.targets[tref] = sha; // events are deduplicated by ref + sha
        if (moved) { changes.push(`${tref} moved to ${shortHash(sha)}`); notes.push({ key: `target:${tref}:${sha}`, text: `${tref} moved to ${shortHash(sha)}` }); store.event("target-changed", { ref: tref, sha }); }
        for (const t of Object.values(s.tasks)) {
          if (t.targetRef !== tref || isTerminal(t.state)) continue;
          if (!lacking.has(t.id)) continue;                                                 // the branch already contains the target
          const mc = checks.get(t.id); if (mc) t.mergeCheck = mc;
          const known = t.sync.targetSha === sha && t.sync.state !== "UNKNOWN";            // this target was already evaluated for this team: never re-mark (it would erase a conflict, or announce again)
          if (!known) {
            if (t.sync.state === "WAITING_CONFLICT_APPROVAL" && t.conflict?.targetSha !== sha) t.conflict = undefined; // proposal was for an older target
            t.sync = { ...t.sync, state: "STALE", targetSha: sha, checkedAt: now(), note: `${tref} moved; sync needed at next safe checkpoint` };
            say({ silent: true, text: `team ${t.team}: sync STALE` });
          }
          const cur = t.mergeCheck && t.mergeCheck.targetSha === sha ? t.mergeCheck : undefined;
          if (moved) {
            const w = what.get(tref);
            const overlap = (w?.files ?? []).filter((f) => (t.plan?.files ?? []).some((p) => p === f || (p.endsWith("/") && f.startsWith(p))));
            const prs = w?.prs.length ? ` (${w.prs.map((n) => `#${n}`).join(", ")})` : "";
            const verdict = !cur ? "" : cur.status === "clean" || cur.status === "reconciled" ? " It merges cleanly." : cur.status === "conflict" ? ` It CONFLICTS in ${(cur.files ?? []).slice(0, 3).join(", ")}.` : "";
            const autoable = t.state === "WAITING_PLAN_APPROVAL" || (cfg.conflicts.syncOpenPrs === "always" && ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"].includes(t.state));
            const open = t.pr?.number && t.pr.state === "OPEN" && cfg.conflicts.syncOpenPrs !== "always" && cur && cur.status !== "conflict" ? ` The open PR needs no sync; ${noun} merges it cleanly.` : autoable ? "" : ` It (${t.state}) is synchronized at its next safe checkpoint.`;
            say({ key: `moved:${t.id}:${sha}`, team: t.team, level: cur?.status === "conflict" && cfg.conflicts.detect ? "info" : undefined, text: `team ${t.team}: ${tref} moved${prs}${w?.subjects.length ? `: ${w.subjects.slice(0, 3).join("; ").slice(0, 160)}` : ""}.${overlap.length ? ` It touches your plan files: ${overlap.slice(0, 4).join(", ")}.` : ""}${verdict}${open}` });
          }
          if (cur?.status === "conflict" && cfg.conflicts.detect) {
            const r = ensureJob(t, cur, cfg.conflicts.autoMinor);
            if (r === "created" && t.conflictJob) {
              const resolves = conflictClass(t.conflictJob) === "minor-auto";                                // only an authorized minor conflict is resolved for you; everything else gets a written proposal that you decide on
              const how = cfg.conflicts.dispatch === "headless" ? ` A headless worker takes it up when the team is idle${resolves ? "." : " and writes a resolution proposal; you decide."}` : ` ${resolves ? "Resolve it" : "Prepare the proposal"} at the team's next safe checkpoint: esspi conflict-job begin team${t.team}.`;
              say({ key: `conflict:${t.conflictJob.key}`, team: t.team, level: "warn", text: `${conflictText(t, t.conflictJob)}.${how}` });
            }
          }
        }
      }

      for (const [taskId, u] of prUpdates) {
        const t = s.tasks[taskId];
        if (!t || isTerminal(t.state)) continue;
        if (!u.ok || !u.pr) {
          t.pr = { ...t.pr, state: "UNKNOWN", lastError: u.detail, lastCheckedAt: u.at }; // unknown, never "clean"
          continue;
        }
        const before = t.pr;
        const read = defined(u.pr);
        if (before?.headSha && read.headSha && sameSha(before.headSha, read.headSha)) read.headSha = before.headSha;      // Bitbucket abbreviates SHAs: keep the full one we already know
        t.pr = { ...before, ...read, lastError: undefined, lastCheckedAt: u.at };
        const cur = t.pr;
        if (u.pr.state === "MERGED" && u.pr.mergedAt) {
          checkpointRunDir(store, t);                         // keep the run files centrally before anything can remove the worktree
          markState(t, "COMPLETED"); // provider evidence of the merge: mergedAt + MERGED state
          releaseSlot(s, t);
          writeOutcome(store.ctx.stateDir, t);                  // final facts (merge SHA, PR, agents, tokens) before cleanup can remove the monitor view
          say({ key: `merged:${t.id}:${u.pr.number}`, team: t.team, text: `team ${t.team}: PR #${u.pr.number} MERGED (confirmed by ${u.via ?? noun})` });
          store.event("pr-merged", { task: t.id, pr: u.pr.number, mergeCommit: u.pr.mergeCommit });
          continue;
        }
        if (u.pr.state === "CLOSED") {
          markState(t, "BLOCKED"); t.resumeTo = "PROPOSING_REVISIONS"; t.blockedReason = "PR was closed without merge";
          say({ key: `closed:${t.id}:${u.pr.number}`, team: t.team, text: `team ${t.team}: PR closed WITHOUT merge` });
          continue;
        }
        if (before?.ci !== cur.ci && cur.ci) { changes.push(`team ${t.team}: CI ${cur.ci}`); notes.push({ team: t.team, text: `team ${t.team}: CI ${cur.ci}` }); store.event("ci", { task: t.id, ci: cur.ci }); }
        if (before?.reviewDecision !== cur.reviewDecision && cur.reviewDecision) { changes.push(`team ${t.team}: review ${cur.reviewDecision}`); notes.push({ team: t.team, text: `team ${t.team}: review ${cur.reviewDecision}` }); }
        const passing = cur.ci === "PASSING";
        const approved = cur.reviewDecision === "APPROVED";
        if (t.state === "WAITING_CI" && passing) transition(s, t, approved ? "WAITING_HUMAN_MERGE" : "WAITING_HUMAN_REVIEW", { store });
        else if (t.state === "WAITING_HUMAN_REVIEW" && passing && approved) transition(s, t, "WAITING_HUMAN_MERGE", { store });
        else if ((t.state === "WAITING_HUMAN_REVIEW" || t.state === "WAITING_HUMAN_MERGE") && cur.ci === "FAILING") transition(s, t, "WAITING_CI", { store });
      }
    });
    if (changes.some((c) => /MERGED|closed WITHOUT/.test(c))) safeReconcile(store);
    for (const a of activateQueued(store)) if (a.result !== "WAITING") say({ text: `team ${a.team}: queued task ${a.result} (${a.detail})` });
    for (const line of reapJobs(store)) say({ level: "warn", text: line });
    if (provider && ref) { try { postPendingComments(store, provider, ref); } catch { /* a courtesy; retried next cycle */ } }       // a conflict-resolution comment that could not be posted at publish time
    // After a confirmed merge (or any target move): synchronize the teams that are idle at a safe checkpoint, then say what happened to everyone else.
    const moved = movedRefs.size > 0 || changes.some((c) => /MERGED/.test(c));
    if (moved && cfg.autoSyncOnMerge) for (const line of autoSync(store, cfg)) say({ level: /CONFLICT/.test(line) ? "warn" : "info", team: /^team (T?\d+)\b/.exec(line)?.[1], text: line });
    try { const c = cleanupSetup(store); if (c.action === "cleaned" || c.action === "merged") say({ text: c.detail }); }       // setup PR merged into the expected target: remove ESSPI's own setup leftovers
    catch (e) { store.event("setup-cleanup-failed", { err: (e as Error).message }); }
    if (notes.some((n) => !n.silent)) {
      store.mutate((s) => {
        for (const n of notes) {
          if (n.silent) continue;
          if (n.key && !once(s, n.key)) continue;                                        // announced before (possibly before a restart)
          const m = /^team (T?\d+)\b/.exec(n.text);
          notify(s, { team: n.team ?? m?.[1], level: n.level ?? (/CONFLICT|WITHOUT|FAILING|REJECT/i.test(n.text) ? "warn" : "info"), text: n.text });
        }
      });
    }
    return { ran: true, changes };
  });
  return out ?? { ran: false, reason: "another monitor tick is running", changes: [] };
}

function addCalls(s: State, c: { fetch: number; prView: number; prReused: number; prNotDue: number; ciRead?: number; batchRead?: number }): void {
  const cur = s.monitor.calls ?? { fetch: 0, prView: 0, prReused: 0, prNotDue: 0, since: now() };
  s.monitor.calls = { fetch: cur.fetch + c.fetch, prView: cur.prView + c.prView, prReused: cur.prReused + c.prReused, prNotDue: cur.prNotDue + c.prNotDue, since: cur.since, ciRead: (cur.ciRead ?? 0) + (c.ciRead ?? 0), batchRead: (cur.batchRead ?? 0) + (c.batchRead ?? 0) };
}

/** Only a team that is idle at a safe checkpoint WITHOUT a pending decision on its code is merged automatically: its plan awaits approval, nothing is being edited, and the
 * worktree is clean. With `syncOpenPrs: "always"` a team whose PR is already open is merged too (conflict-free only). Teams that are working, verifying, or waiting for the
 * developer's decision on a report keep their code as they are; they are told, and their orchestrator synchronizes them at the next checkpoint (before verification and before
 * the report). A real conflict is never resolved here: it becomes ONE conflict job (conflictjob.ts); only the deterministic, addition-only build-plan case is settled
 * (engine/planmerge.ts, the same implementation as `esspi sync` and COMPLETING). */
function autoSync(store: Store, cfg: Config): string[] {
  const out: string[] = [];
  for (const t of Object.values(store.read().tasks)) {
    if (isTerminal(t.state) || isChild(t) || t.sync.state !== "STALE") continue;
    const auto = t.state === "WAITING_PLAN_APPROVAL" || (cfg.conflicts.syncOpenPrs === "always" && ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"].includes(t.state));
    if (!auto) continue;                                                                 // told already by the "moved" notice; synchronized at its own checkpoint
    if (t.mergeCheck?.targetSha === t.sync.targetSha && t.mergeCheck?.status === "conflict" && t.state !== "WAITING_PLAN_APPROVAL") continue;   // a conflict is a job, not an automatic merge
    try {
      const r = syncTask(store, t.team);
      out.push(r.result === "SYNCED" ? `team ${t.team}: synchronized automatically with ${t.targetRef} (${r.detail})` : r.result === "CONFLICT" ? `team ${t.team}: CONFLICT with ${t.targetRef} (${r.detail}) needs your decision` : `team ${t.team}: automatic sync ${r.result.toLowerCase()} (${r.detail})`);
    } catch (e) { out.push(`team ${t.team}: automatic sync failed (${(e as Error).message})`); }
  }
  return out;
}

export const maybeTick = (store: Store): TickReport => tick(store);

export type { Task };
