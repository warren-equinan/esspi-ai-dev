// The ticket lead's edit lock while workers are active (Beta.14, Phase 6). Deterministic; no model; reads engine state and Git.
//
// While a worker is still working on its slice, the ticket branch must not change underneath it in the places it depends on:
//   - the worker's OWNED paths (it is changing them; two writers would conflict at integration);
//   - the READ-ONLY contract paths of the split (every worker relies on them as they were when the plan was approved);
//   - blueprint/ (the approved specification and Blueprint's bookkeeping belong to the plan the developer approved: a change to the plan is a NEW plan with a new approval, which
//     also supersedes every worker's delegation; bookkeeping happens at its own lifecycle stage, after the workers' code is integrated).
// Everything else (files no worker owns) stays open to the lead. The lock ends for a worker the moment it is INTEGRATED (or the worker is cancelled), so integration, the
// integrated verification, bookkeeping and Blueprint's /complete are never blocked by it: ESSPI's own integration is a git operation of the engine, not an agent's edit.
//
// Three lines, strongest last (all of them are guardrails against mistakes and drift, NOT operating-system isolation: a determined agent with a shell could still write a file
// the guard did not recognise; the third line finds it in Git before anything is integrated):
//   1. the file guard refuses an edit of a locked path by the lead's tools (guard.ts);
//   2. the shell guard refuses `git commit` while the lead's tree holds a change to a locked path (shellguard.ts, via the commit gate);
//   3. integration judges the ticket branch from GIT: every commit the lead itself made since the split was activated, against the areas that were locked at that moment, and the
//      uncommitted tree against the areas locked now (ticket.ts, `ticket integrate`; `esspi ticket status` shows the same verdict).
import { globMatch } from "./delegation.ts";
import { git, headSha, isAncestor } from "./git.ts";
import type { State, Task } from "./types.ts";

export interface LockedArea { key: string; team: string; state: string; ownership: string[]; readOnly: string[] }
const FINISHED = new Set(["INTEGRATED", "CANCELLED", "COMPLETED", "FAILED"]);
const MAX_LISTED = 20;

const areaOf = (s: State, id: string): LockedArea | null => {
  const c = s.tasks[id]; const d = (s.delegations ?? []).filter((x) => x.childTaskId === id).pop();
  return c && d ? { key: d.childKey, team: c.team, state: c.state, ownership: d.ownership, readOnly: d.readOnly } : null;
};
/** The areas frozen right now: every worker of this ticket that is not yet integrated (or ended). */
export function lockedAreas(s: State, parent: Task): LockedArea[] {
  const out: LockedArea[] = [];
  for (const id of parent.ticket?.children ?? []) { const c = s.tasks[id]; if (!c || FINISHED.has(c.state)) continue; const a = areaOf(s, id); if (a) out.push(a); }
  return out;
}

const SPEC = /^blueprint(\/|$)/;
/** Why this path (relative to the ticket worktree) may not be changed by the lead while these areas are locked, or null. */
export function pathLockProblem(areas: LockedArea[], path: string): string | null {
  if (!areas.length) return null;
  const rel = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (SPEC.test(rel)) return `${rel} is part of the approved specification and Blueprint's bookkeeping, which are frozen while workers are still active (a change to the plan is a new plan with a new approval, which re-issues every worker's delegation; bookkeeping comes after the workers' code is integrated)`;
  for (const a of areas) if (a.ownership.some((p) => globMatch(p, rel))) return `${rel} belongs to worker team ${a.team} [${a.key}], who is still ${a.state} (integrate its work first; to change what it does, tell it by esspi mail, or re-plan)`;
  for (const a of areas) if (a.readOnly.some((p) => globMatch(p, rel))) return `${rel} is a read-only contract of this ticket's split that worker team ${a.team} [${a.key}] relies on (a contract change is a plan change that needs a new approval)`;
  return null;
}

/** The blob id of a path in a commit: "" when the path does not exist there, null when Git could not say (which the caller treats as NOT proven: fail closed). */
function blobAt(wt: string, rev: string, path: string): string | null {
  const r = git(wt, ["rev-parse", "--verify", "--quiet", `${rev}:${path}`]);
  if (r.code === 0) return r.out.trim(); if (r.code === 1) return ""; return null;
}
/**
 * The commit the target ref points to, or null. Only a remote-tracking or local BRANCH is accepted, spelled fully (refs/remotes/<t>, refs/heads/<t>): a short name such as `origin/main`
 * would let a tag of that name (or any ref an agent can write under another namespace) shadow the real target and blind the lock.
 */
function targetSha(wt: string, ref: string | undefined): string | null {
  if (!ref) return null;
  const cands = ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/") ? [ref] : [`refs/remotes/${ref}`, `refs/heads/${ref}`];
  for (const c of cands) { const r = git(wt, ["rev-parse", "--verify", "--quiet", `${c}^{commit}`]); if (r.code === 0 && /^[0-9a-f]{40}$/.test(r.out.trim())) return r.out.trim(); }
  return null;
}
const lines = (out: string): string[] => out.split("\n").map((x) => x.trim()).filter(Boolean);

/** Paths with uncommitted changes (modified, staged, deleted, untracked) in the lead's worktree that the lock refuses. */
export function dirtyLockViolations(s: State, parent: Task): string[] {
  const areas = lockedAreas(s, parent); if (!areas.length) return [];
  const r = git(parent.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]); if (r.code !== 0) return ["the lead's worktree status cannot be read from Git, so uncommitted edits cannot be judged"];
  const out: string[] = [];
  for (const t of r.out.split("\0")) { if (t.length < 4) continue; const p = t.slice(3); const why = pathLockProblem(areas, p); if (why && out.length < MAX_LISTED) out.push(`uncommitted: ${why}`); }
  return out;
}

/**
 * What the lead itself committed (not the workers' integrated commits) since the split was activated, judged against the areas that were still locked WHEN each commit was made.
 * A commit made after a worker was integrated may touch that worker's area; one made before may not.
 */
export function leadCommitViolations(s: State, parent: Task, exclude?: string): string[] {
  const tk = parent.ticket; const fork = tk?.forkSha; if (!tk || !fork) return [];
  const wt = parent.worktree; const head = headSha(wt); if (!head) return ["the lead's branch head cannot be read from Git, so its commits cannot be judged (nothing is integrated on an unknown answer)"];
  // The lead's own commits are the NON-MERGE commits on the first-parent line, judged one by one. A merge is judged separately and strictly (below): a sync merge of the moved target
  // (git.ts) brings the target's own commits in through its SECOND parent, which is the engine's operation and not the lead's edit, but "a merge" must never be a place where an
  // edit can hide. Commits the target already contains (a fast-forward sync) are not the lead's either.
  const target = targetSha(wt, s.repo?.targetRef);
  const mine = git(wt, ["rev-list", "--reverse", "--first-parent", "--no-merges", `${fork}..${head}`, ...(target || exclude ? ["--not", ...(target ? [target] : []), ...(exclude ? [exclude] : [])] : [])]); if (mine.code !== 0) return ["the lead's commits cannot be listed from Git, so they cannot be judged (nothing is integrated on an unknown answer)"];
  const integ = tk.integrations ?? [];
  const theirs = new Set<string>();
  for (const i of integ) { const r = git(wt, ["rev-list", `${i.parentBefore}..${i.parentAfter}`]); if (r.code === 0) for (const c of lines(r.out)) theirs.add(c); }
  const kids = (tk.children ?? []).filter((id) => s.tasks[id] && s.tasks[id]!.state !== "CANCELLED");
  const out: string[] = [];
  const areasAt = (c: string): LockedArea[] => {
    const done = new Set(integ.filter((i) => isAncestor(wt, i.parentAfter, c)).map((i) => i.child));
    return kids.filter((id) => !done.has(id)).map((id) => areaOf(s, id)).filter((a): a is LockedArea => !!a);
  };
  // MERGE PROVENANCE. A merge on the first-parent line is accepted as the engine's synchronisation only for what it can prove from Git alone:
  //   (1) every parent after the first is history the TARGET already has (an ancestor of the target ref), so nothing of the lead's own side branch or of any other branch rode in; and
  //   (2) for every locked path the merge changed, the merge's version is exactly the version of the target's parent (no conflict resolution or hand edit hidden in the merge commit).
  // Anything else that changes a locked path is reported like the lead's own edit. A merge that changes no locked path is not the lock's business (scope is judged at hand-off and at the end).
  const merges = git(wt, ["rev-list", "--reverse", "--first-parent", "--merges", `${fork}..${head}`]);
  if (merges.code === 0) for (const m of lines(merges.out)) {
    const areas = areasAt(m); if (!areas.length) continue;
    const ps = git(wt, ["rev-list", "--parents", "-n", "1", m]); if (ps.code !== 0) { out.push(`merge ${m.slice(0, 10)}: its parents cannot be read from Git, so it cannot be judged`); continue; } const [, p1, ...rest] = lines(ps.out.replace(/ /g, "\n")); if (!p1 || !rest.length) continue;
    const fromTarget = !!target && rest.every((p) => isAncestor(wt, p, target));
    const d = git(wt, ["diff", "--name-only", "-z", "--no-renames", p1, m]); if (d.code !== 0) { out.push(`merge ${m.slice(0, 10)}: its changes cannot be read from Git, so it cannot be judged`); continue; }
    for (const f of d.out.split("\0").filter(Boolean)) {
      const why = pathLockProblem(areas, f); if (!why || out.length >= MAX_LISTED) continue;
      if (!fromTarget) { out.push(`merge ${m.slice(0, 10)} brings history the target does not have and changes ${f}: ${why}`); continue; }
      const mine2 = blobAt(wt, m, f); if (mine2 === null || !rest.some((p) => blobAt(wt, p, f) === mine2)) out.push(`merge ${m.slice(0, 10)} changes ${f} to a version no parent of the target side has (a hand edit inside the merge): ${why}`);
    }
  }
  for (const c of lines(mine.out)) {
    if (theirs.has(c)) continue;                                                       // a worker's own commit, integrated by the engine and already judged against its scope
    const done = new Set(integ.filter((i) => isAncestor(wt, i.parentAfter, c)).map((i) => i.child));
    const areas = kids.filter((id) => !done.has(id)).map((id) => areaOf(s, id)).filter((a): a is LockedArea => !!a);
    if (!areas.length) continue;
    const d = git(wt, ["diff", "--name-only", "-z", "--no-renames", `${c}^1`, c]); if (d.code !== 0) { out.push(`commit ${c.slice(0, 10)}: its changes cannot be read from Git, so it cannot be judged`); continue; }
    for (const f of d.out.split("\0").filter(Boolean)) { const why = pathLockProblem(areas, f); if (why && out.length < MAX_LISTED) out.push(`commit ${c.slice(0, 10)}: ${why}`); }
  }
  return out;
}

/** The whole verdict for `ticket integrate` and `ticket status`. */
/** `exclude`: a commit whose history is NOT the lead's (the worker head being recorded after a crash), so its own commits are not judged as the lead's. */
export function parentLockViolations(s: State, parent: Task, exclude?: string): string[] { return [...leadCommitViolations(s, parent, exclude), ...dirtyLockViolations(s, parent)]; }
