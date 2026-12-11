// PR monitor + target-branch tracking. Runs lazily (on status/sync/publish/session start) under a
// non-blocking lock, so any number of terminals produce at most one poll at a time. No background
// daemon is required; after downtime the next tick reconciles everything missed. No model calls.
import { fetchRemote, isAncestor, revParse } from "./git.ts";
import { tryLock } from "./fsx.ts";
import { activateQueued, providerOf, repoRef, syncTask } from "./coordinator.ts";
import { notify } from "./notify.ts";
import { releaseSlot } from "./approval.ts";
import type { Store } from "./state.ts";
import type { PrRecord, Task } from "./types.ts";
import { markState, transition, isTerminal } from "./workflow.ts";
import { now, shortHash } from "./util.ts";
import { checkpointRunDir } from "./rundir.ts";
import { writeOutcome } from "./outcome.ts";
import { safeReconcile } from "./workspace.ts";
import { cleanupSetup } from "./setup-cleanup.ts";

export interface TickReport { ran: boolean; reason?: string; changes: string[]; offline?: boolean }

export function tick(store: Store, opts: { force?: boolean } = {}): TickReport {
  const out = tryLock(store.lockPath("monitor"), (): TickReport => {
    const s0 = store.read();
    const meta = s0.repo;
    if (!meta) return { ran: false, reason: "repository not connected", changes: [] };
    const cfg = store.config();
    if (!opts.force && s0.monitor.nextTickAfter && Date.now() < Date.parse(s0.monitor.nextTickAfter)) {
      return { ran: false, reason: "not due yet", changes: [] };
    }
    const changes: string[] = [];
    const active = Object.values(s0.tasks).filter((t) => !isTerminal(t.state));

    // 1. Refresh the target ref(s). Failure => stale/unknown, with exponential backoff.
    const fetched = fetchRemote(store.ctx.repoRoot, meta.remote);
    if (!fetched.ok) {
      store.mutate((s) => {
        s.monitor.failures += 1;
        const wait = Math.min(cfg.pollIntervalSeconds * 2 ** s.monitor.failures, 900);
        s.monitor.nextTickAfter = new Date(Date.now() + wait * 1000).toISOString();
        s.monitor.lastTickAt = now();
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

    // 2. Query tracked PRs (network, outside the state lock).
    const provider = providerOf(meta);
    const ref = repoRef(meta);
    const prUpdates = new Map<string, { ok: boolean; pr?: PrRecord; detail: string }>();
    if (provider && ref) {
      for (const t of active) {
        if (!t.pr?.number) continue;
        const r = provider.getPr(ref, t.pr.number);
        prUpdates.set(t.id, { ok: r.ok, pr: r.data, detail: r.detail });
      }
    }

    // 3. Apply everything in one atomic mutation.
    store.mutate((s) => {
      s.monitor.failures = 0;
      s.monitor.lastTickAt = now();
      s.monitor.nextTickAfter = new Date(Date.now() + cfg.pollIntervalSeconds * 1000).toISOString();

      for (const [tref, sha] of targets) {
        const moved = s.monitor.targets[tref] !== undefined && s.monitor.targets[tref] !== sha;
        s.monitor.targets[tref] = sha; // events are deduplicated by ref + sha
        if (moved) { changes.push(`${tref} moved to ${shortHash(sha)}`); store.event("target-changed", { ref: tref, sha }); }
        for (const t of Object.values(s.tasks)) {
          if (t.targetRef !== tref || isTerminal(t.state)) continue;
          if (isAncestor(t.worktree, sha, "HEAD")) continue; // branch already contains the target
          if (t.sync.state === "STALE" && t.sync.targetSha === sha) continue;
          if (t.sync.state === "WAITING_CONFLICT_APPROVAL" && t.conflict?.targetSha !== sha) t.conflict = undefined; // proposal was for an older target
          t.sync = { ...t.sync, state: "STALE", targetSha: sha, checkedAt: now(), note: `${tref} moved; sync needed at next safe checkpoint` };
          changes.push(`team ${t.team}: sync STALE`);
        }
      }

      for (const [taskId, u] of prUpdates) {
        const t = s.tasks[taskId];
        if (!t || isTerminal(t.state)) continue;
        if (!u.ok || !u.pr) {
          t.pr = { ...t.pr, state: "UNKNOWN", lastError: u.detail, lastCheckedAt: now() }; // unknown, never "clean"
          continue;
        }
        const before = t.pr;
        t.pr = { ...before, ...u.pr, lastError: undefined, lastCheckedAt: now() };
        if (u.pr.state === "MERGED" && u.pr.mergedAt) {
          checkpointRunDir(store, t);                         // keep the run files centrally before anything can remove the worktree
          markState(t, "COMPLETED"); // provider evidence of the merge: mergedAt + MERGED state
          releaseSlot(s, t);
          writeOutcome(store.ctx.stateDir, t);                  // final facts (merge SHA, PR, agents, tokens) before cleanup can remove the monitor view
          changes.push(`team ${t.team}: PR #${u.pr.number} MERGED (confirmed by GitHub)`);
          store.event("pr-merged", { task: t.id, pr: u.pr.number, mergeCommit: u.pr.mergeCommit });
          continue;
        }
        if (u.pr.state === "CLOSED") {
          markState(t, "BLOCKED"); t.resumeTo = "PROPOSING_REVISIONS"; t.blockedReason = "PR was closed without merge";
          changes.push(`team ${t.team}: PR closed WITHOUT merge`);
          continue;
        }
        if (before?.ci !== u.pr.ci) { changes.push(`team ${t.team}: CI ${u.pr.ci}`); store.event("ci", { task: t.id, ci: u.pr.ci }); }
        if (before?.reviewDecision !== u.pr.reviewDecision && u.pr.reviewDecision) changes.push(`team ${t.team}: review ${u.pr.reviewDecision}`);
        const passing = u.pr.ci === "PASSING";
        const approved = u.pr.reviewDecision === "APPROVED";
        if (t.state === "WAITING_CI" && passing) transition(s, t, approved ? "WAITING_HUMAN_MERGE" : "WAITING_HUMAN_REVIEW", { store });
        else if (t.state === "WAITING_HUMAN_REVIEW" && passing && approved) transition(s, t, "WAITING_HUMAN_MERGE", { store });
        else if ((t.state === "WAITING_HUMAN_REVIEW" || t.state === "WAITING_HUMAN_MERGE") && u.pr.ci === "FAILING") transition(s, t, "WAITING_CI", { store });
      }
    });
    if (changes.some((c) => /MERGED|closed WITHOUT/.test(c))) safeReconcile(store);
    for (const a of activateQueued(store)) if (a.result !== "WAITING") changes.push(`team ${a.team}: queued task ${a.result} (${a.detail})`);
    // After a confirmed merge (or any target move): synchronize the teams that are idle at a safe checkpoint, then say what happened to everyone else.
    const moved = changes.some((c) => /moved to|MERGED/.test(c));
    if (moved && cfg.autoSyncOnMerge) for (const line of autoSync(store)) changes.push(line);
    try { const c = cleanupSetup(store); if (c.action === "cleaned" || c.action === "merged") changes.push(c.detail); }       // setup PR merged into the expected target: remove ESSPI's own setup leftovers
    catch (e) { store.event("setup-cleanup-failed", { err: (e as Error).message }); }
    if (changes.length) {
      store.mutate((s) => {
        for (const c of changes) {
          const m = /^team (\d+)\b/.exec(c);
          notify(s, { team: m?.[1], level: /CONFLICT|WITHOUT|FAILING|REJECT/i.test(c) ? "warn" : "info", text: c });
        }
      });
    }
    return { ran: true, changes };
  });
  return out ?? { ran: false, reason: "another monitor tick is running", changes: [] };
}

/** Only a team that is idle at a safe checkpoint WITHOUT a pending decision on its code is merged automatically: its plan awaits approval, nothing is being edited, and the
 * worktree is clean. Teams that are working, verifying, or waiting for the developer's decision on a report keep their code as they are; they are told, and their
 * orchestrator synchronizes them at the next checkpoint (before verification and before the report). Real conflicts are never resolved here; only the deterministic, addition-only
 * build-plan case is settled (engine/planmerge.ts, the same implementation as `esspi sync` and COMPLETING). */
const AUTO_SYNC_STATES = ["WAITING_PLAN_APPROVAL"];
function autoSync(store: Store): string[] {
  const out: string[] = [];
  for (const t of Object.values(store.read().tasks)) {
    if (isTerminal(t.state) || t.sync.state !== "STALE") continue;
    if (!AUTO_SYNC_STATES.includes(t.state)) { out.push(`team ${t.team}: ${t.targetRef} moved; this team (${t.state}) is synchronized at its next safe checkpoint`); continue; }
    try {
      const r = syncTask(store, t.team);
      out.push(r.result === "SYNCED" ? `team ${t.team}: synchronized automatically with ${t.targetRef} (${r.detail})` : r.result === "CONFLICT" ? `team ${t.team}: CONFLICT with ${t.targetRef} (${r.detail}) needs your decision` : `team ${t.team}: automatic sync ${r.result.toLowerCase()} (${r.detail})`);
    } catch (e) { out.push(`team ${t.team}: automatic sync failed (${(e as Error).message})`); }
  }
  return out;
}

export const maybeTick = (store: Store): TickReport => tick(store);

export type { Task };
