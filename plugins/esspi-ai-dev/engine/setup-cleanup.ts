// Deterministic cleanup of ESSPI's OWN setup resources (the setup worktree and the setup branch) after the Git host (GitHub or Bitbucket) confirms that the setup PR was merged into the expected target branch.
//
// No model, no guessing. Everything is removed only when ALL of this holds, otherwise it is kept and the reason is reported:
//   - the provider says MERGED (with a merge time), into the target branch setup was prepared for (not into some other branch);
//   - the worktree and branch are exactly the recorded ESSPI-owned ones;
//   - the worktree has no uncommitted or untracked files;
//   - the local branch tip is the very commit that was pushed (and the PR's head, when GitHub reports it), so nothing unpublished is lost. A squash or rebase merge does not make the
//     branch an ancestor of the target, which is why the head commit (not ancestry) is the proof.
// Team worktrees, the developer's checkout and the remote branch are never touched.
import { existsSync } from "node:fs";
import { tryLock } from "./fsx.ts";
import { git, isClean, revParse } from "./git.ts";
import { providerOf, repoRef } from "./coordinator.ts";
import { SETUP_BRANCH, setupWorktree } from "./setup-plan.ts";
import type { Store } from "./state.ts";
import type { PrRecord } from "./types.ts";
import { now, sameSha } from "./util.ts";
import { nounFor } from "./provider.ts";

export interface CleanupReport { action: "none" | "merged" | "cleaned" | "kept"; detail: string }
const none = (detail = "no setup pull request is being tracked"): CleanupReport => ({ action: "none", detail });

/**
 * True when the recorded setup PR cannot be THIS setup's: it is closed or merged, its head is not the commit this setup pushed, and (when both times are known) it was merged before this setup was published.
 * Found live (Bitbucket, Beta.12 test): the branch name is reused, so the first setup's merged PR was recorded as the second setup's. An OPEN or unreadable PR is never judged foreign.
 */
export function isForeignPr(rec: { headSha?: string; publishedAt?: string }, pr: PrRecord): boolean {
  if (!pr.state || pr.state === "OPEN" || pr.state === "UNKNOWN" || !pr.headSha || !rec.headSha || sameSha(pr.headSha, rec.headSha)) return false;
  const merged = pr.mergedAt ? Date.parse(pr.mergedAt) : NaN; const published = rec.publishedAt ? Date.parse(rec.publishedAt) : NaN;
  return Number.isNaN(merged) || Number.isNaN(published) || merged < published;
}

/** Cheap, safe to call from status/monitor/setup-check: returns immediately unless a published setup PR is being tracked, and skips (never waits) while a setup run holds the lock. */
export function cleanupSetup(store: Store): CleanupReport {
  const rec = store.read().setup;
  if (rec?.flow !== "consolidated" || !rec.pr || (rec.phase !== "published" && rec.phase !== "merged")) return none();
  return tryLock(store.lockPath("setup"), () => cleanupSetupLocked(store), { leaseMs: 120_000 }) ?? none("a setup run is in progress");
}

/** For callers that already hold the setup lock. */
export function cleanupSetupLocked(store: Store): CleanupReport {
  const rec = store.read().setup;
  if (rec?.flow !== "consolidated" || !rec.pr || (rec.phase !== "published" && rec.phase !== "merged")) return none();
  const meta = store.read().repo; const prov = providerOf(meta); const ref = meta ? repoRef(meta) : null;
  if (!meta || !prov || !ref) return { action: "kept", detail: "cannot reach the provider; the setup PR state is unknown" };
  const g = prov.getPr(ref, rec.pr.number);
  if (!g.ok || !g.data) return { action: "kept", detail: `setup PR #${rec.pr.number} state unknown (${g.detail}); nothing was removed` };
  const pr = g.data;
  if (isForeignPr(rec, pr)) {                                                           // not our pull request: forget it, so setup-finish (which needs no new approval for an unchanged scope) opens the real one
    store.mutate((s) => { if (s.setup) { s.setup.phase = "prepared"; delete s.setup.pr; delete s.setup.publishedAt; delete s.setup.mergedAt; s.setup.note = undefined; } });
    store.event("setup-pr-foreign", { pr: rec.pr.number });
    return { action: "kept", detail: `setup PR #${rec.pr.number} is an earlier, already ${pr.state === "MERGED" ? "merged" : "closed"} pull request that merely shares the branch name; it is not this setup's. The setup is prepared again: run esspi setup-finish to open the real pull request. Nothing was removed.` };
  }
  if (pr.state !== "MERGED" || !pr.mergedAt) return { action: "kept", detail: `setup PR #${rec.pr.number} is ${pr.state ?? "UNKNOWN"}, not merged; its branch and worktree are kept` };
  const expected = (rec.target ?? meta.targetRef).replace(`${meta.remote}/`, "");
  if (pr.baseRef !== expected) {
    const note = `setup PR #${rec.pr.number} was merged into ${pr.baseRef ?? "an unknown branch"}, not the expected ${expected}; nothing was removed`;
    store.mutate((s) => { if (s.setup) s.setup.note = note; });
    return { action: "kept", detail: note };
  }
  const root = store.ctx.repoRoot; const wt = setupWorktree(store);
  if (rec.phase !== "merged") { store.mutate((s) => { if (s.setup) { s.setup.phase = "merged"; s.setup.mergedAt = pr.mergedAt ?? now(); } }); store.event("setup-merged", { pr: rec.pr.number, base: expected }); }
  const keep = (why: string): CleanupReport => {
    const note = `setup PR #${rec.pr!.number} is merged into ${expected}, but the setup leftovers were kept: ${why}`;
    store.mutate((s) => { if (s.setup) s.setup.note = note; });
    return { action: "kept", detail: note };
  };
  const tip = revParse(root, `refs/heads/${SETUP_BRANCH}`);
  if (tip && rec.headSha && tip !== rec.headSha) return keep(`${SETUP_BRANCH} has commits that were not part of the merged PR (${tip.slice(0, 8)} vs ${rec.headSha.slice(0, 8)}); inspect it yourself`);
  if (tip && pr.headSha && !sameSha(tip, pr.headSha)) return keep(`${SETUP_BRANCH} is not the head ${nounFor(meta.provider)} merged (${pr.headSha.slice(0, 8)}); inspect it yourself`);       // sameSha: Bitbucket abbreviates commit ids
  if (tip && !rec.headSha && !pr.headSha) return keep("the pushed head cannot be proven");
  if (existsSync(wt)) {
    const listed = git(root, ["worktree", "list", "--porcelain"]).out.split("\n\n").find((blk) => blk.split("\n").includes(`worktree ${wt}`));
    if (!listed || !listed.split("\n").includes(`branch refs/heads/${SETUP_BRANCH}`)) return keep(`${wt} is not the recorded ESSPI setup worktree`);
    if (rec.worktree !== wt) return keep("the recorded worktree path differs");
    if (!isClean(wt)) return keep(`${wt} has uncommitted or untracked files`);
    const r = git(root, ["worktree", "remove", wt]);                                    // no --force: git itself refuses a dirty or locked worktree
    if (r.code !== 0) return keep(`git would not remove ${wt} (${r.err.trim().split("\n")[0] ?? "unknown"})`);
  }
  if (tip) {
    const b = git(root, ["branch", "-D", SETUP_BRANCH]);                                // not --merged: a squash/rebase merge leaves the branch un-merged by ancestry; the head commit above is the proof
    if (b.code !== 0) return keep(`git would not delete ${SETUP_BRANCH} (${b.err.trim().split("\n")[0] ?? "unknown"})`);
  }
  git(root, ["worktree", "prune"]);
  store.mutate((s) => { if (s.setup) { s.setup.phase = "cleaned"; s.setup.cleanedAt = now(); s.setup.note = undefined; } });
  store.event("setup-cleaned", { pr: rec.pr.number, branch: SETUP_BRANCH });
  return { action: "cleaned", detail: `setup PR #${rec.pr.number} was merged into ${expected}; removed the setup worktree and branch ${SETUP_BRANCH} (the remote branch is left to ${nounFor(meta.provider)})` };
}
