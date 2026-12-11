// PR monitor + target-branch tracking. Runs lazily (on status/sync/publish/session start) under a non-blocking lock, so any number of terminals produce at most one cycle at a
// time, and continuously from the background watcher (one per repository). After downtime the next cycle reconciles everything missed. No model calls.
//
// Beta.11: both the target fetch (git fetch) and every tracked PR (gh pr view) are checked every 15 seconds by default (pollIntervalSeconds, prPollSeconds). Nothing is requested
// twice: a PR is read once per cycle however many teams need it, a PR read a moment ago by another process is reused, a moved target reads the relevant PRs at once, and GitHub
// trouble (rate limit, network, auth) backs the GitHub requests off exponentially without stopping the git side. Every event is announced once, keyed by what it is about, and
// the keys survive restarts. Every active team's merge with the new target is simulated (read only, no tokens) so a conflict is known the moment the target moves.
import { existsSync } from "node:fs";
import { fetchRemote, git, headSha, isAncestor, revParse } from "./git.ts";
import { tryLock } from "./fsx.ts";
import { activateQueued, providerOf, repoRef, syncTask } from "./coordinator.ts";
import { assessMerge, conflictText, ensureJob, postPendingComments, reapJobs } from "./conflictjob.ts";
import { notify } from "./notify.ts";
import { releaseSlot } from "./approval.ts";
import type { Store } from "./state.ts";
import type { Config, MergeCheck, PrRecord, State, Task } from "./types.ts";
import { markState, transition, isTerminal } from "./workflow.ts";
import { now, shortHash } from "./util.ts";
import { checkpointRunDir } from "./rundir.ts";
import { writeOutcome } from "./outcome.ts";
import { safeReconcile } from "./workspace.ts";
import { cleanupSetup } from "./setup-cleanup.ts";
import type { FailureKind } from "./provider.ts";

export interface TickReport { ran: boolean; reason?: string; changes: string[]; offline?: boolean }
export interface TickOptions {
  force?: boolean;                // run now, ignoring the schedule (a command the developer ran, or the watcher)
  scheduled?: boolean;            // together with force: this is the watcher's own timer, so the per-PR schedule and the GitHub backoff apply. A manual force reads every PR.
}

const floorSeconds = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.max(5, n) : 15);
/** The two polling intervals in milliseconds. ESSPI_WATCH_INTERVAL_MS (tests, diagnostics) overrides both. */
export function intervals(cfg: Config): { fetchMs: number; prMs: number } {
  const o = Number(process.env.ESSPI_WATCH_INTERVAL_MS);
  if (o > 0) return { fetchMs: o, prMs: o };
  return { fetchMs: floorSeconds(cfg.pollIntervalSeconds) * 1000, prMs: floorSeconds(cfg.prPollSeconds) * 1000 };
}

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
interface PrRead { at: string; ok: boolean; pr?: PrRecord; detail: string; kind?: FailureKind }

export function tick(store: Store, opts: TickOptions = {}): TickReport {
  const out = tryLock(store.lockPath("monitor"), (): TickReport => {
    const s0 = store.read();
    const meta = s0.repo;
    if (!meta) return { ran: false, reason: "repository not connected", changes: [] };
    const cfg = store.config();
    const { fetchMs, prMs } = intervals(cfg);
    if (!opts.force && s0.monitor.nextTickAfter && Date.now() < Date.parse(s0.monitor.nextTickAfter)) {
      return { ran: false, reason: "not due yet", changes: [] };
    }
    const manual = !!opts.force && !opts.scheduled;
    const changes: string[] = [];
    const notes: Note[] = [];
    const say = (n: Note): void => { changes.push(n.text); notes.push(n); };
    const calls = { fetch: 1, prView: 0, prReused: 0, prNotDue: 0 };
    const active = Object.values(s0.tasks).filter((t) => !isTerminal(t.state));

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
    const prUpdates = new Map<string, PrRead>();
    const byNumber = new Map<number, PrRead>();
    let ghFail: { kind: FailureKind; detail: string } | null = null;
    let ghAsked = false;
    const gh0 = s0.monitor.gh;
    const backingOff = !manual && !!gh0 && Date.now() < Date.parse(gh0.nextAfter);
    if (provider && ref) {
      for (const t of active) {
        const n = t.pr?.number;
        if (!n) continue;
        const cached = byNumber.get(n);
        if (cached) { prUpdates.set(t.id, cached); calls.prReused++; continue; }                     // two teams, one PR: one request
        if (backingOff) continue;
        const age = t.pr?.lastCheckedAt ? Date.now() - Date.parse(t.pr.lastCheckedAt) : Infinity;
        const moved = movedRefs.has(t.targetRef);
        if (!manual) {
          if (age < REUSE_MS && !t.pr?.lastError) { calls.prReused++; continue; }                    // another process read it a moment ago (a failed read is retried, never "reused")
          const retry = !!gh0 && Date.now() >= Date.parse(gh0.nextAfter);                             // the back-off is over: try again now
          if (!moved && !retry && age + Math.min(2000, prMs / 4) < prMs) { calls.prNotDue++; continue; }       // not due yet, and nothing moved
        }
        if (ghFail && ghFail.kind !== "error") break;                                              // rate limit, network or login failure: it would fail for every PR, so never keep asking (a PR-specific error does not stop the others)
        const r = provider.getPr(ref, n);
        calls.prView++; ghAsked = true;
        const read: PrRead = { at: now(), ok: r.ok, pr: r.data, detail: r.detail, kind: r.kind };
        byNumber.set(n, read); prUpdates.set(t.id, read);
        if (!r.ok && !ghFail) ghFail = { kind: r.kind ?? "error", detail: r.detail };
      }
    }

    // 5. Apply everything in one atomic mutation.
    store.mutate((s) => {
      s.monitor.failures = 0;
      s.monitor.lastTickAt = now();
      s.monitor.nextTickAfter = new Date(Date.now() + fetchMs).toISOString();
      addCalls(s, calls);
      if (ghAsked) {
        if (ghFail) {
          const failures = (s.monitor.gh?.failures ?? 0) + 1;
          const base = ghFail.kind === "rate-limit" ? Math.max(60, prMs / 1000) : prMs / 1000;
          const wait = Math.min(base * 2 ** failures, MAX_BACKOFF_S);
          s.monitor.gh = { failures, kind: ghFail.kind, lastError: ghFail.detail.slice(0, 200), nextAfter: new Date(Date.now() + wait * 1000).toISOString(), since: s.monitor.gh?.since ?? now() };
          if (failures === 1) say({ key: `gh-down:${s.monitor.gh.since}`, level: "warn", text: `GitHub is ${ghFail.kind === "rate-limit" ? "rate limiting this account" : ghFail.kind === "auth" ? "refusing the saved login" : "not answering"}; PR status is unknown until it recovers (retrying with backoff, next try in about ${Math.round(wait)}s). Git monitoring continues.` });
        } else if (s.monitor.gh) {
          const since = s.monitor.gh.since; s.monitor.gh = undefined;
          say({ key: `gh-up:${since}`, text: "GitHub PR monitoring recovered." });
        }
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
            const open = t.pr?.number && t.pr.state === "OPEN" && cfg.conflicts.syncOpenPrs !== "always" && cur && cur.status !== "conflict" ? " The open PR needs no sync; GitHub merges it cleanly." : autoable ? "" : ` It (${t.state}) is synchronized at its next safe checkpoint.`;
            say({ key: `moved:${t.id}:${sha}`, team: t.team, level: cur?.status === "conflict" && cfg.conflicts.detect ? "info" : undefined, text: `team ${t.team}: ${tref} moved${prs}${w?.subjects.length ? `: ${w.subjects.slice(0, 3).join("; ").slice(0, 160)}` : ""}.${overlap.length ? ` It touches your plan files: ${overlap.slice(0, 4).join(", ")}.` : ""}${verdict}${open}` });
          }
          if (cur?.status === "conflict" && cfg.conflicts.detect) {
            const r = ensureJob(t, cur);
            if (r === "created" && t.conflictJob) {
              const how = cfg.conflicts.dispatch === "headless" ? " A headless worker takes it up when the team is idle." : ` Resolve it at the team's next safe checkpoint: esspi conflict-job begin team${t.team}.`;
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
        t.pr = { ...before, ...u.pr, lastError: undefined, lastCheckedAt: u.at };
        if (u.pr.state === "MERGED" && u.pr.mergedAt) {
          checkpointRunDir(store, t);                         // keep the run files centrally before anything can remove the worktree
          markState(t, "COMPLETED"); // provider evidence of the merge: mergedAt + MERGED state
          releaseSlot(s, t);
          writeOutcome(store.ctx.stateDir, t);                  // final facts (merge SHA, PR, agents, tokens) before cleanup can remove the monitor view
          say({ key: `merged:${t.id}:${u.pr.number}`, team: t.team, text: `team ${t.team}: PR #${u.pr.number} MERGED (confirmed by GitHub)` });
          store.event("pr-merged", { task: t.id, pr: u.pr.number, mergeCommit: u.pr.mergeCommit });
          continue;
        }
        if (u.pr.state === "CLOSED") {
          markState(t, "BLOCKED"); t.resumeTo = "PROPOSING_REVISIONS"; t.blockedReason = "PR was closed without merge";
          say({ key: `closed:${t.id}:${u.pr.number}`, team: t.team, text: `team ${t.team}: PR closed WITHOUT merge` });
          continue;
        }
        if (before?.ci !== u.pr.ci) { changes.push(`team ${t.team}: CI ${u.pr.ci}`); notes.push({ team: t.team, text: `team ${t.team}: CI ${u.pr.ci}` }); store.event("ci", { task: t.id, ci: u.pr.ci }); }
        if (before?.reviewDecision !== u.pr.reviewDecision && u.pr.reviewDecision) { changes.push(`team ${t.team}: review ${u.pr.reviewDecision}`); notes.push({ team: t.team, text: `team ${t.team}: review ${u.pr.reviewDecision}` }); }
        const passing = u.pr.ci === "PASSING";
        const approved = u.pr.reviewDecision === "APPROVED";
        if (t.state === "WAITING_CI" && passing) transition(s, t, approved ? "WAITING_HUMAN_MERGE" : "WAITING_HUMAN_REVIEW", { store });
        else if (t.state === "WAITING_HUMAN_REVIEW" && passing && approved) transition(s, t, "WAITING_HUMAN_MERGE", { store });
        else if ((t.state === "WAITING_HUMAN_REVIEW" || t.state === "WAITING_HUMAN_MERGE") && u.pr.ci === "FAILING") transition(s, t, "WAITING_CI", { store });
      }
    });
    if (changes.some((c) => /MERGED|closed WITHOUT/.test(c))) safeReconcile(store);
    for (const a of activateQueued(store)) if (a.result !== "WAITING") say({ text: `team ${a.team}: queued task ${a.result} (${a.detail})` });
    for (const line of reapJobs(store)) say({ level: "warn", text: line });
    if (provider && ref) { try { postPendingComments(store, provider, ref); } catch { /* a courtesy; retried next cycle */ } }       // a conflict-resolution comment that could not be posted at publish time
    // After a confirmed merge (or any target move): synchronize the teams that are idle at a safe checkpoint, then say what happened to everyone else.
    const moved = movedRefs.size > 0 || changes.some((c) => /MERGED/.test(c));
    if (moved && cfg.autoSyncOnMerge) for (const line of autoSync(store, cfg)) say({ level: /CONFLICT/.test(line) ? "warn" : "info", team: /^team (\d+)\b/.exec(line)?.[1], text: line });
    try { const c = cleanupSetup(store); if (c.action === "cleaned" || c.action === "merged") say({ text: c.detail }); }       // setup PR merged into the expected target: remove ESSPI's own setup leftovers
    catch (e) { store.event("setup-cleanup-failed", { err: (e as Error).message }); }
    if (notes.some((n) => !n.silent)) {
      store.mutate((s) => {
        for (const n of notes) {
          if (n.silent) continue;
          if (n.key && !once(s, n.key)) continue;                                        // announced before (possibly before a restart)
          const m = /^team (\d+)\b/.exec(n.text);
          notify(s, { team: n.team ?? m?.[1], level: n.level ?? (/CONFLICT|WITHOUT|FAILING|REJECT/i.test(n.text) ? "warn" : "info"), text: n.text });
        }
      });
    }
    return { ran: true, changes };
  });
  return out ?? { ran: false, reason: "another monitor tick is running", changes: [] };
}

function addCalls(s: State, c: { fetch: number; prView: number; prReused: number; prNotDue: number }): void {
  const cur = s.monitor.calls ?? { fetch: 0, prView: 0, prReused: 0, prNotDue: 0, since: now() };
  s.monitor.calls = { fetch: cur.fetch + c.fetch, prView: cur.prView + c.prView, prReused: cur.prReused + c.prReused, prNotDue: cur.prNotDue + c.prNotDue, since: cur.since };
}

/** Only a team that is idle at a safe checkpoint WITHOUT a pending decision on its code is merged automatically: its plan awaits approval, nothing is being edited, and the
 * worktree is clean. With `syncOpenPrs: "always"` a team whose PR is already open is merged too (conflict-free only). Teams that are working, verifying, or waiting for the
 * developer's decision on a report keep their code as they are; they are told, and their orchestrator synchronizes them at the next checkpoint (before verification and before
 * the report). A real conflict is never resolved here: it becomes ONE conflict job (conflictjob.ts); only the deterministic, addition-only build-plan case is settled
 * (engine/planmerge.ts, the same implementation as `esspi sync` and COMPLETING). */
function autoSync(store: Store, cfg: Config): string[] {
  const out: string[] = [];
  for (const t of Object.values(store.read().tasks)) {
    if (isTerminal(t.state) || t.sync.state !== "STALE") continue;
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
