// Worktree health and safe recovery.
//
// A team's worktree can disappear behind ESSPI's back (rm -rf, `git worktree remove --force`, a cleaned checkout). The BRANCH keeps every committed
// change, and the coordinator's central state keeps the plan, spec, revisions and report. What is lost with the folder is uncommitted work and any
// run files created after the last checkpoint. `recover` rebuilds the worktree from the branch and puts back the archived run files.
//
// Hard rules: never force (no `worktree add --force`, no checkout -f), never overwrite anything that exists at the target (a folder, a file, a
// changed branch), and report exactly what could not be recovered. After recovery the task is PAUSED so the developer decides when to continue.
import { existsSync } from "node:fs";
import { withLock } from "./fsx.ts";
import { codeIdentity, git, revParse } from "./git.ts";
import { realish } from "./paths.ts";
import { stopOwnedPreview } from "./preview.ts";
import { prepareRunDir, restoreRunDir, archiveDirOf } from "./rundir.ts";
import type { Store } from "./state.ts";
import { teamKey, type Task, type TaskState } from "./types.ts";
import { EsspiError, now, shortHash } from "./util.ts";
import { isTerminal, markState } from "./workflow.ts";

export type ProblemCode = "WORKTREE_MISSING" | "STALE_REGISTRATION" | "BRANCH_MISSING" | "WORKTREE_UNREGISTERED" | "WRONG_BRANCH" | "RUN_DIR_MISSING";
export interface HealthProblem { code: ProblemCode; detail: string }
export interface Health { ok: boolean; problems: HealthProblem[]; branchLocal: boolean; branchRemote: boolean }

interface Reg { path: string; branch?: string; prunable: boolean }
function registrations(repoRoot: string): Map<string, Reg> {
  const out = new Map<string, Reg>();
  for (const block of git(repoRoot, ["worktree", "list", "--porcelain"]).out.split("\n\n")) {
    const lines = block.split("\n");
    const wt = lines.find((l) => l.startsWith("worktree "));
    if (!wt) continue;
    const path = realish(wt.slice(9));
    const br = lines.find((l) => l.startsWith("branch "));
    out.set(path, { path, branch: br?.slice(7).replace(/^refs\/heads\//, ""), prunable: lines.some((l) => l.startsWith("prunable")) });
  }
  return out;
}

export function worktreeHealth(store: Store, task: Task): Health {
  const problems: HealthProblem[] = [];
  const branchLocal = Boolean(revParse(store.ctx.repoRoot, `refs/heads/${task.branch}`));
  const branchRemote = Boolean(revParse(store.ctx.repoRoot, `refs/remotes/${task.remote}/${task.branch}`));
  if (task.state === "QUEUED") return { ok: true, problems, branchLocal, branchRemote };
  const reg = registrations(store.ctx.repoRoot).get(realish(task.worktree));
  const exists = existsSync(task.worktree);
  if (!exists) {
    problems.push({ code: "WORKTREE_MISSING", detail: `the folder ${task.worktree} no longer exists` });
    if (reg) problems.push({ code: "STALE_REGISTRATION", detail: "git still lists the missing worktree (it will be pruned during recovery)" });
    if (!branchLocal) problems.push({ code: "BRANCH_MISSING", detail: branchRemote ? `local branch ${task.branch} is gone but ${task.remote}/${task.branch} exists` : `branch ${task.branch} exists neither locally nor on ${task.remote}: committed work cannot be restored` });
  } else if (!reg) {
    problems.push({ code: "WORKTREE_UNREGISTERED", detail: "a folder exists at the worktree path but git does not know it as a worktree" });
  } else {
    if (reg.branch !== task.branch) problems.push({ code: "WRONG_BRANCH", detail: `the worktree is on ${reg.branch ?? "a detached HEAD"}, but this task's branch is ${task.branch}` });
    if (!existsSync(task.runDir)) problems.push({ code: "RUN_DIR_MISSING", detail: "the .esspi/run folder is missing" });
  }
  return { ok: problems.length === 0, problems, branchLocal, branchRemote };
}

/** Cheap guard used before any operation that needs the worktree: a clear message instead of a raw git error. */
export function needWorktree(task: Task): void {
  if (task.state === "QUEUED" || existsSync(task.worktree)) return;
  throw new EsspiError("WORKTREE_MISSING", `Team ${task.team}'s worktree is missing (${task.worktree}). Nothing committed was lost: it is on branch ${task.branch}. Run 'esspi recover team${task.team}' from the main checkout (add --dry-run to preview what it will do).`);
}

export interface RecoverReport {
  team: string; taskId: string;
  action: "none" | "recovered" | "blocked" | "refused" | "dry-run";
  steps: string[]; restored: string[]; unrecoverable: string[]; notes: string[]; state: TaskState;
}

const POST_VERIFICATION: TaskState[] = ["PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "COMPLETING", "PUBLISHING", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];

export function recoverTask(store: Store, teamArg: string, opts: { dryRun?: boolean } = {}): RecoverReport {
  const team = teamKey(teamArg);
  const t0 = store.activeTask(store.read(), team);
  return withLock(store.lockPath(`recover-${t0.id}`), () => {                         // two terminals recovering at once: one works, the other finds it healthy
    const task = store.read().tasks[t0.id]!;
    const rep: RecoverReport = { team, taskId: task.id, action: "none", steps: [], restored: [], unrecoverable: [], notes: [], state: task.state };
    if (isTerminal(task.state)) throw new EsspiError("TASK_FINISHED", `Task ${task.id} is ${task.state}; there is nothing to recover.`);
    const h = worktreeHealth(store, task);
    if (h.ok) { rep.notes.push("The worktree is healthy; nothing to recover."); return rep; }
    const has = (c: ProblemCode): boolean => h.problems.some((p) => p.code === c);
    const dry = Boolean(opts.dryRun);
    const act = (msg: string): void => { rep.steps.push(dry ? `would: ${msg}` : msg); };

    if (has("WORKTREE_UNREGISTERED")) {
      rep.action = "refused";
      rep.notes.push(`A folder already exists at ${task.worktree} but git does not recognise it as this task's worktree. ESSPI will not touch or replace it. Move it aside (or add it back with 'git worktree add'), then run recover again.`);
      return rep;
    }
    if (has("WRONG_BRANCH")) {
      rep.action = "refused";
      rep.notes.push(`${h.problems.find((p) => p.code === "WRONG_BRANCH")!.detail}. ESSPI will not switch branches in a worktree that holds your work. Save anything you need, then run 'git -C "${task.worktree}" switch ${task.branch}' yourself.`);
      return rep;
    }
    if (!has("WORKTREE_MISSING")) {                                                     // worktree is fine; only the run folder is missing
      act("recreate .esspi/run");
      if (!dry) { prepareRunDir(task.runDir); const r = restoreRunDir(store, task); rep.restored.push(...r.restored); if (!r.hadArchive) rep.unrecoverable.push("run files (no archive existed)"); }
      rep.action = dry ? "dry-run" : "recovered";
      store.event("recover", { task: task.id, kind: "run-dir" });
      return rep;
    }

    // ---- the worktree folder is gone ----
    if (!h.branchLocal && !h.branchRemote) {
      rep.action = "blocked";
      rep.notes.push(`Branch ${task.branch} no longer exists locally or on ${task.remote}, so committed work cannot be restored. The central copies of the approved plan, spec and report are intact under ${store.ctx.stateDir}/tasks/${task.id}/. Cancel this task and start a new one from the archived plan.`);
      rep.unrecoverable.push("all committed work on the missing branch", "uncommitted changes in the removed worktree");
      if (!dry) store.mutate((s) => { const t = s.tasks[task.id]!; if (t.state !== "BLOCKED") { const prior = t.state; markState(t, "BLOCKED"); t.resumeTo = prior; } t.blockedReason = "worktree and branch are both gone; cannot recover committed work"; rep.state = t.state; });
      return rep;
    }
    if (!h.branchLocal) act(`recreate local branch ${task.branch} from ${task.remote}/${task.branch}`);
    if (has("STALE_REGISTRATION")) act("prune the stale git registration of the missing worktree (metadata only; other folders are untouched)");
    act(`git worktree add "${task.worktree}" ${task.branch}   (existing branch, no force)`);
    act("recreate .esspi/run and restore archived run files (never overwriting existing files)");
    if (dry) { rep.action = "dry-run"; rep.notes.push("Dry run: nothing was changed."); return rep; }

    if (!h.branchLocal) {
      const b = git(store.ctx.repoRoot, ["branch", task.branch, `${task.remote}/${task.branch}`]);
      if (b.code !== 0) { rep.action = "refused"; rep.notes.push(`Could not recreate branch ${task.branch}: ${b.err.trim()}`); return rep; }
    }
    if (has("STALE_REGISTRATION")) git(store.ctx.repoRoot, ["worktree", "prune"]);
    const add = git(store.ctx.repoRoot, ["worktree", "add", task.worktree, task.branch], 120_000);       // no -f, no -B: git refuses if anything is in the way
    if (add.code !== 0) { rep.action = "refused"; rep.notes.push(`git refused to re-create the worktree (nothing was forced): ${add.err.trim()}`); return rep; }
    prepareRunDir(task.runDir);
    const r = restoreRunDir(store, task);
    rep.restored = r.restored;
    if (!r.hadArchive) rep.unrecoverable.push("run files: no archive existed for this task (the approved plan, spec, revisions and report are still intact in central state)");
    else if (r.archivedAt) rep.notes.push(`Run files were restored from the checkpoint taken at ${r.archivedAt}; anything created in the run folder after that is gone.`);
    if (r.keptExisting.length) rep.notes.push(`Kept ${r.keptExisting.length} run file(s) that already existed (never overwritten).`);
    rep.unrecoverable.push("uncommitted changes that were in the removed worktree (ESSPI cannot know whether there were any)");

    // Verification judged code that may no longer exist: re-check against what was actually restored.
    let invalidated = false;
    if (task.verification) {
      let now2 = ""; try { now2 = codeIdentity(task.worktree); } catch { /* handled below */ }
      if (now2 !== task.verification.codeId) { invalidated = true; rep.notes.push(`The restored code (${shortHash(now2 || "unknown")}) differs from what was verified (${shortHash(task.verification.codeId)}): verification and any report were discarded and must be redone.`); }
    }
    store.mutate((s) => {
      const t = s.tasks[task.id]!;
      if (invalidated) { t.verification = undefined; t.report = undefined; if (t.completion?.state === "claimed") t.completion = undefined; }      // a claim belongs to an approval that no longer exists; a VALIDATED completion stays (its Git evidence is judged again at the next approval)
      if (t.completion?.lease) t.completion.lease = undefined;                                           // the session that held it is gone; the next one takes it through complete-begin, which reads the phase from Git
      stopOwnedPreview(t);                                                              // a preview served from the removed folder is stale
      const prior = t.state === "PAUSED" || t.state === "BLOCKED" ? (t.resumeTo ?? t.state) : t.state;
      if (t.state !== "PAUSED") { markState(t, "PAUSED"); t.blockedReason = undefined; }
      t.resumeTo = invalidated && POST_VERIFICATION.includes(prior) ? "VERIFYING" : prior;
      rep.state = t.state;
      rep.notes.push(`The task is PAUSED (resumes at ${t.resumeTo}). Review the report, then: /esspi-ai-dev:coordinator team${team} resume`);
    });
    rep.action = "recovered";
    store.event("recover", { task: task.id, kind: "worktree", restored: rep.restored.length, invalidated, at: now() });
    return rep;
  });
}

export function formatRecover(r: RecoverReport): string {
  const L = [`Team ${r.team} (${r.taskId}): ${r.action.toUpperCase()}`];
  if (r.steps.length) L.push("Steps:", ...r.steps.map((s) => `  - ${s}`));
  if (r.restored.length) L.push(`Restored run files (${r.restored.length}):`, ...r.restored.slice(0, 10).map((f) => `  - ${f}`), ...(r.restored.length > 10 ? [`  ... and ${r.restored.length - 10} more`] : []));
  if (r.unrecoverable.length) L.push("NOT recoverable:", ...r.unrecoverable.map((u) => `  - ${u}`));
  if (r.notes.length) L.push(...r.notes);
  return L.join("\n");
}
export { archiveDirOf };
