// Deterministic judgement of a merge conflict, before and after somebody resolves it. No model is involved in any decision in this file.
//
//   classifyConflict   minor or substantive? MINOR only when every conflicted file passes the SAME path rules a minor revision uses (not a manifest, lockfile, CI/build/env
//                      configuration or security-sensitive path; inside the plan or already part of the branch), is an ordinary text file present on both sides and the base,
//                      and the conflict is small (the minor-change limits). A small conflict is never assumed safe: everything else is substantive.
//   checkResolution   did the resolution really keep BOTH sides? Run on the merge the engine itself started, before it is committed: only the conflicted files may differ from
//                      what Git computed, no file may simply take one side, and every line that only one side added must still be there (a line both sides changed differently
//                      cannot be kept verbatim, so that case is handed to the developer instead of being guessed).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { git, simulateMerge, treeDiff, footprint } from "./git.ts";
import { pathProblem } from "./minor.ts";
import type { Store } from "./state.ts";
import type { Task } from "./types.ts";

export interface Classification { kind: "minor" | "substantive"; reasons: string[] }

const MARKER_OPEN = /^<{7}( |$)/m;
const MARKER_CLOSE = /^>{7}( |$)/m;
const TRIVIAL = /^[\s{}()[\];,]*$/;                                  // blank or purely structural lines carry no meaning of their own
const lineSet = (text: string): Set<string> => new Set(text.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => !TRIVIAL.test(l)));
const blob = (cwd: string, spec: string): string | null => { const r = git(cwd, ["show", spec]); return r.code === 0 ? r.out : null; };
const isText = (s: string): boolean => !s.includes("\0");

/** Lines inside conflict blocks of a file that still holds Git's markers. */
function conflictLines(text: string): number {
  let inBlock = false; let n = 0;
  for (const l of text.split("\n")) {
    if (/^<{7}( |$)/.test(l)) { inBlock = true; n++; continue; }
    if (/^>{7}( |$)/.test(l)) { inBlock = false; n++; continue; }
    if (inBlock) n++;
  }
  return n;
}

export function classifyConflict(store: Store, task: Task, files: string[], head: string, target: string): Classification {
  const reasons: string[] = [];
  const cfg = store.config().minorChange;
  if (!files.length) return { kind: "substantive", reasons: ["Git did not name the conflicted files"] };
  const baseline = new Set(footprint(task.worktree, task.targetRef, head));
  for (const f of files) { const why = pathProblem(task, store, f, baseline); if (why) reasons.push(why); }
  if (files.length > cfg.maxFiles) reasons.push(`${files.length} files conflict (a minor conflict is at most ${cfg.maxFiles})`);
  const bases = git(task.worktree, ["merge-base", "--all", head, target]).out.split("\n").map((x) => x.trim()).filter(Boolean);
  const base = bases.length === 1 ? bases[0]! : null;
  if (!base) reasons.push("the merge base is not unique");
  const sim = simulateMerge(task.worktree, target, head);
  let lines = 0;
  for (const f of files) {
    const o = blob(task.worktree, `${head}:${f}`), t = blob(task.worktree, `${target}:${f}`), b = base ? blob(task.worktree, `${base}:${f}`) : null;
    if (o === null || t === null || b === null) { reasons.push(`${f} was added or deleted on one side; that is not a content conflict`); continue; }
    if (!isText(o) || !isText(t) || !isText(b)) { reasons.push(`${f} is not a text file`); continue; }
    if (sim.status === "conflict") { const m = blob(task.worktree, `${sim.tree}:${f}`); if (m !== null) lines += conflictLines(m); }
  }
  if (lines > cfg.maxLines) reasons.push(`the conflicting regions hold ${lines} lines (a minor conflict is at most ${cfg.maxLines})`);
  return { kind: reasons.length ? "substantive" : "minor", reasons: [...new Set(reasons)] };
}

/**
 * Check a resolution while the engine's own merge is still uncommitted in the worktree. Stages the conflicted files (nothing else) as part of the check.
 * Returns the reasons it is NOT acceptable; an empty list means it may be committed.
 */
export function checkResolution(store: Store, task: Task, job: { files: string[]; headSha: string; targetSha: string }): string[] {
  const wt = task.worktree; const cfg = store.config().minorChange;
  const reasons: string[] = [];
  const stray = git(wt, ["diff", "--name-only"]).out.split("\n").map((x) => x.trim()).filter(Boolean).filter((f) => !job.files.includes(f));
  if (stray.length) reasons.push(`files other than the conflicted ones were edited (${stray.slice(0, 3).join(", ")})`);
  const untracked = git(wt, ["ls-files", "--others", "--exclude-standard"]).out.split("\n").map((x) => x.trim()).filter(Boolean);
  if (untracked.length) reasons.push(`new untracked files appeared (${untracked.slice(0, 3).join(", ")})`);
  if (reasons.length) return reasons;
  const base = git(wt, ["merge-base", job.headSha, job.targetSha]).out.trim();
  for (const f of job.files) {
    const res = readWorktree(wt, f);
    if (res === null) { reasons.push(`${f} cannot be read`); continue; }
    if (MARKER_OPEN.test(res) || MARKER_CLOSE.test(res)) { reasons.push(`${f} still contains conflict markers`); continue; }
    const ours = blob(wt, `${job.headSha}:${f}`), theirs = blob(wt, `${job.targetSha}:${f}`), orig = base ? blob(wt, `${base}:${f}`) : null;
    if (ours === null || theirs === null || orig === null) { reasons.push(`${f} has no common ancestor version to compare with`); continue; }
    if (res === ours) { reasons.push(`${f} was resolved by taking this branch's version wholesale; the target's changes to it are lost`); continue; }
    if (res === theirs) { reasons.push(`${f} was resolved by taking the target's version wholesale; this branch's work in it is lost`); continue; }
    const got = lineSet(res), was = lineSet(orig);
    const dropped = (side: string, who: string): void => {
      const lost = [...lineSet(side)].filter((l) => !was.has(l) && !got.has(l));
      if (lost.length) reasons.push(`${f}: ${lost.length} line(s) only ${who} added are not in the result (for example "${lost[0]!.trim().slice(0, 60)}"); keeping both sides cannot be shown`);
    };
    dropped(ours, "this branch"); dropped(theirs, "the target");
  }
  if (reasons.length) return reasons;
  const add = git(wt, ["add", "--", ...job.files]);
  if (add.code !== 0) return [`could not stage the resolution (${add.err.trim().slice(0, 100)})`];
  const unmerged = git(wt, ["diff", "--name-only", "--diff-filter=U"]).out.trim();
  if (unmerged) return [`still unmerged: ${unmerged.split("\n").slice(0, 3).join(", ")}`];
  const sim = simulateMerge(wt, job.targetSha, job.headSha);
  if (sim.status === "unknown") return [`the merge could not be re-simulated (${sim.reason})`];
  const idxTree = git(wt, ["write-tree"]).out.trim();
  const outside = git(wt, ["diff-tree", "-r", "--name-only", sim.tree, idxTree]).out.split("\n").map((x) => x.trim()).filter(Boolean).filter((f) => !job.files.includes(f));
  if (outside.length) return [`the result differs from what Git merged outside the conflicted files (${outside.slice(0, 3).join(", ")})`];
  const d = treeDiff(wt, sim.tree, idxTree);
  if (d.files.length > cfg.maxFiles) reasons.push(`the resolution changes ${d.files.length} files (limit ${cfg.maxFiles})`);
  if (d.lines > cfg.maxLines) reasons.push(`the resolution changes ${d.lines} lines (limit ${cfg.maxLines})`);
  return reasons;
}

function readWorktree(wt: string, rel: string): string | null {
  try { return readFileSync(join(wt, rel), "utf8"); } catch { return null; }
}
