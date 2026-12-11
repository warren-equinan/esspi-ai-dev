// Deterministic reconciliation of addition-only conflicts in blueprint/build-plan.md, and the ONE merge implementation shared by `esspi sync`, the monitor's automatic sync and
// COMPLETING's precomplete step (Beta.9).
//
// Why: two teams (or developers on different machines) that register new features append their entry after the same last list item. Git cannot order two insertions at one
// spot, so it conflicts although both entries are valid and different. That is not a real conflict, so ESSPI settles exactly that case itself, and nothing else:
//   * only when blueprint/build-plan.md is the ONLY conflicted file (any other conflict sends the whole sync through the existing conflict flow);
//   * Git still does the merge of everything that does not overlap (toggled checkboxes, edits elsewhere); only the conflict BLOCKS are looked at (this is not a union merge);
//   * a block is settled only if both sides are pure insertions of build-plan item lines over the base, with unique IDs and titles in the whole resulting file;
//   * the new lines are ordered by ascending ID; every line stays byte for byte as its author wrote it (title, description, checkbox state); no ID is ever renumbered;
//   * a modified or deleted line, a duplicate ID or title, a non-item line or anything unexpected means "not safe": the conflict goes to the existing conflict flow, untouched.
// Applying a reconciled merge never leaves a half-done merge behind: the result is built from plumbing (no MERGE_HEAD, no index state in the worktree), both the branch head and
// the target are checked again right before it is applied, it moves the branch only with `merge --ff-only`, and the result is verified (rolled back if it is not exactly what
// was planned). The caller invalidates verification and approvals exactly as for any other sync.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUILD_PLAN_PATH, kebab, parseBuildPlan } from "./blueprint.ts";
import { git, headSha, isClean, mergeTargetInto, revParse, simulateMerge } from "./git.ts";
import { run } from "./util.ts";

const ITEM_LINE = /^\s*[-*]\s*\[( |x|X)\]\s*(\d+)\.\s*\*\*(.+?)\*\*/;
const MARKER = /^(<{7}|\|{7}|={7}|>{7})( |\r?$)/;
const noCr = (l: string): string => l.replace(/\r$/, "");

export type Reconciled = { ok: true; text: string; kept: string[] } | { ok: false; why: string };

/** Settle the conflict blocks of a `git merge-file --diff3` result (labels ours / base / theirs). Pure. */
export function reconcileBlocks(merged: string): Reconciled {
  const lines = merged.split("\n");
  const out: string[] = []; const kept: string[] = [];
  let i = 0; let blocks = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    if (!MARKER.test(l)) { out.push(l); i++; continue; }
    if (noCr(l) !== "<<<<<<< ours") return { ok: false, why: "unexpected conflict marker" };
    const O: string[] = [], B: string[] = [], T: string[] = [];
    let into = O; i++; let closed = false;
    for (; i < lines.length; i++) {
      const m = noCr(lines[i]!);
      if (m === "||||||| base" && into === O) { into = B; continue; }
      if (m === "=======" && into === B) { into = T; continue; }
      if (m === ">>>>>>> theirs" && into === T) { i++; closed = true; break; }
      if (MARKER.test(lines[i]!)) return { ok: false, why: "unexpected conflict marker" };
      into.push(lines[i]!);
    }
    if (!closed) return { ok: false, why: "unterminated conflict block" };
    blocks++;
    const r = settleBlock(B, O, T);
    if (!r.ok) return r;
    out.push(...r.lines); kept.push(...r.kept);
  }
  if (!blocks) return { ok: false, why: "no conflict block to settle" };
  const text = out.join("\n");
  const items = parseBuildPlan(text);
  const ids = new Set<number>(), titles = new Set<string>();
  for (const it of items) {
    if (ids.has(it.id)) return { ok: false, why: `feature ID ${it.id} would appear twice` };
    if (titles.has(kebab(it.title))) return { ok: false, why: `"${it.title}" would appear twice` };
    ids.add(it.id); titles.add(kebab(it.title));
  }
  return { ok: true, text, kept };
}

/** One block: both sides must be the base section plus inserted item lines, and nothing else. */
function settleBlock(B: string[], O: string[], T: string[]): { ok: true; lines: string[]; kept: string[] } | { ok: false; why: string } {
  const over = (X: string[]): Array<{ anchor: number; line: string }> | null => {
    let j = 0; const res: Array<{ anchor: number; line: string }> = [];
    for (const x of X) { if (j < B.length && x === B[j]) j++; else res.push({ anchor: j, line: x }); }
    return j === B.length ? res : null;
  };
  const ours = over(O), theirs = over(T);
  if (!ours || !theirs) return { ok: false, why: "an existing build-plan line was modified or removed on one side" };
  if (!ours.length && !theirs.length) return { ok: false, why: "no inserted entry to keep" };
  const at = new Map<number, Array<{ line: string; side: "ours" | "theirs" | "both" }>>();
  const add = (k: number, line: string, side: "ours" | "theirs"): void => {
    const g = at.get(k) ?? []; const same = g.find((e) => e.line === line);
    if (same) same.side = "both"; else g.push({ line, side });
    at.set(k, g);
  };
  for (const x of ours) { if (!ITEM_LINE.test(x.line)) return { ok: false, why: `an inserted line is not a build-plan item ("${noCr(x.line).trim().slice(0, 60)}")` }; add(x.anchor, x.line, "ours"); }
  for (const x of theirs) { if (!ITEM_LINE.test(x.line)) return { ok: false, why: `an inserted line is not a build-plan item ("${noCr(x.line).trim().slice(0, 60)}")` }; add(x.anchor, x.line, "theirs"); }
  const lines: string[] = []; const kept: string[] = [];
  for (let k = 0; k <= B.length; k++) {
    const g = (at.get(k) ?? []).sort((a, b) => Number(ITEM_LINE.exec(a.line)![2]) - Number(ITEM_LINE.exec(b.line)![2]));
    for (const e of g) { const m = ITEM_LINE.exec(e.line)!; kept.push(`#${m[2]} "${m[3]!.trim()}" (${e.side === "both" ? "both sides" : e.side === "ours" ? "this branch" : "the target"})`); lines.push(e.line); }
    if (k < B.length) lines.push(B[k]!);
  }
  return { ok: true, lines, kept };
}

/** Reconcile three versions of the build plan with Git's own three-way merge (`git merge-file`), then settle its conflict blocks. `dir` is a scratch folder for the three files. */
export function reconcileTexts(base: string, ours: string, theirs: string, dir: string): Reconciled {
  for (const t of [base, ours, theirs]) if (t.split("\n").some((l) => MARKER.test(l))) return { ok: false, why: "the build plan contains conflict-marker-like lines" };
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, "o"), ours); writeFileSync(join(dir, "b"), base); writeFileSync(join(dir, "t"), theirs);
    const r = run("git", ["merge-file", "-p", "--diff3", "-L", "ours", "-L", "base", "-L", "theirs", join(dir, "o"), join(dir, "b"), join(dir, "t")]);
    if (r.code === null || r.code < 0 || r.code > 127) return { ok: false, why: `git merge-file failed (${r.err.trim().slice(0, 100)})` };
    if (r.code === 0) return { ok: false, why: "Git sees no conflict in the file" };
    return reconcileBlocks(r.out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- the shared merge: plan, then apply ------------------------------------------------------------------------------------------------------------------

export type MergePlan =
  | { status: "clean"; targetSha: string; headSha: string; tree: string; planText: string | null; via: "git" }
  | { status: "reconciled"; targetSha: string; headSha: string; tree: string; planText: string; kept: string[]; via: "reconciled" }
  | { status: "conflict"; targetSha: string; headSha: string; files: string[]; why?: string }
  | { status: "unknown"; reason: string };

const showAt = (repoRoot: string, spec: string): string | null => { const r = git(repoRoot, ["show", spec]); return r.code === 0 ? r.out : null; };

/** Read-only: what merging `targetSha` into `headSha` would do (a clean Git merge, a reconciled build plan, or a conflict for the existing conflict flow). */
export function planMerge(repoRoot: string, targetSha: string, head: string): MergePlan {
  const sim = simulateMerge(repoRoot, targetSha, head);
  if (sim.status === "unknown") return { status: "unknown", reason: sim.reason };
  if (sim.status === "clean") return { status: "clean", targetSha: sim.targetSha, headSha: sim.headSha, tree: sim.tree, planText: showAt(repoRoot, `${sim.tree}:${BUILD_PLAN_PATH}`), via: "git" };
  const conflict = (why?: string): MergePlan => ({ status: "conflict", targetSha: sim.targetSha, headSha: sim.headSha, files: sim.files, why });
  if (sim.files.length !== 1 || sim.files[0] !== BUILD_PLAN_PATH) return conflict();       // any other conflicted file: the whole sync goes through the existing conflict flow
  const bases = git(repoRoot, ["merge-base", "--all", sim.headSha, sim.targetSha]).out.split("\n").map((x) => x.trim()).filter(Boolean);
  if (bases.length !== 1) return conflict("the merge base is ambiguous");
  const [b, o, t] = [bases[0]!, sim.headSha, sim.targetSha].map((rev) => showAt(repoRoot, `${rev}:${BUILD_PLAN_PATH}`));
  if (b === null || o === null || t === null) return conflict("the build plan is missing on one side");
  const gitDir = git(repoRoot, ["rev-parse", "--absolute-git-dir"]).out.trim();
  const rec = reconcileTexts(b!, o!, t!, join(gitDir, `esspi-planmerge-${process.pid}-${Date.now()}`));
  if (!rec.ok) return conflict(rec.why);
  const tree = buildTree(repoRoot, gitDir, sim.tree, rec.text);
  if (!tree) return conflict("the reconciled tree could not be built");
  return { status: "reconciled", targetSha: sim.targetSha, headSha: sim.headSha, tree, planText: rec.text, kept: rec.kept, via: "reconciled" };
}

/** The merge tree Git computed (conflict markers in the build plan) with the build plan replaced by the reconciled text. Uses a throwaway index; nothing else is touched. */
function buildTree(repoRoot: string, gitDir: string, mergeTree: string, text: string): string | null {
  const idx = join(gitDir, `esspi-planmerge-idx-${process.pid}-${Date.now()}`), blobFile = `${idx}.blob`;
  const env = { GIT_INDEX_FILE: idx };
  try {
    const entry = git(repoRoot, ["ls-tree", mergeTree, "--", BUILD_PLAN_PATH]).out.trim();
    const m = /^(100644|100755) blob [0-9a-f]+\t/.exec(entry);
    if (!m) return null;
    writeFileSync(blobFile, text);
    const oid = run("git", ["-C", repoRoot, "hash-object", "-w", blobFile]);
    if (oid.code !== 0) return null;
    for (const args of [["read-tree", mergeTree], ["update-index", "--cacheinfo", `${m[1]},${oid.out.trim()},${BUILD_PLAN_PATH}`]]) {
      if (run("git", ["-C", repoRoot, ...args], { env }).code !== 0) return null;
    }
    const w = run("git", ["-C", repoRoot, "write-tree"], { env });
    return w.code === 0 ? w.out.trim() : null;
  } finally { rmSync(idx, { force: true }); rmSync(blobFile, { force: true }); }
}

export type Applied = { ok: true; newHead: string } | { ok: false; reason: string };

/**
 * Apply a plan to the worktree. Before anything moves it re-reads the branch head and the target (they must still be exactly what was planned), and that the worktree is clean
 * and not in the middle of a merge; a reconciled merge is committed with plumbing and moves the branch only by fast-forward, then is verified. On any failure the worktree,
 * the index and the branch are exactly as they were (a failed verification rolls the one commit back).
 */
export function applyMerge(repoRoot: string, wt: string, plan: MergePlan, targetRef: string): Applied {
  if (plan.status !== "clean" && plan.status !== "reconciled") return { ok: false, reason: "there is nothing safe to apply" };
  const stale = (): string | null => {
    if (git(wt, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0) return "a merge is already in progress in the worktree";
    if (headSha(wt) !== plan.headSha) return "the branch moved after the merge was planned";
    if (revParse(repoRoot, targetRef) !== plan.targetSha) return `${targetRef} moved after the merge was planned`;
    if (!isClean(wt)) return "the worktree has uncommitted changes";
    return null;
  };
  const s1 = stale(); if (s1) return { ok: false, reason: s1 };
  if (plan.status === "clean") {
    const m = mergeTargetInto(wt, plan.targetSha);
    return m.ok ? { ok: true, newHead: headSha(wt) } : { ok: false, reason: m.conflict ? "the merge conflicted" : m.err };
  }
  const msg = `Merge ${targetRef} (${plan.targetSha.slice(0, 8)}) into the feature branch\n\nESSPI reconciled blueprint/build-plan.md (addition-only): kept ${plan.kept.join(", ")}.`;
  const c = git(wt, ["commit-tree", plan.tree, "-p", plan.headSha, "-p", plan.targetSha, "-m", msg]);
  if (c.code !== 0) return { ok: false, reason: `could not create the merge commit (${c.err.trim().slice(0, 120)})` };
  const commit = c.out.trim();
  const s2 = stale(); if (s2) return { ok: false, reason: s2 };                              // the last look before the branch moves
  const ff = git(wt, ["merge", "--ff-only", "-q", commit]);
  if (ff.code !== 0) return { ok: false, reason: `the fast-forward was refused (${(ff.err || ff.out).trim().slice(0, 120)}); nothing changed` };
  const ok = headSha(wt) === commit && git(wt, ["rev-parse", "HEAD^{tree}"]).out.trim() === plan.tree && isClean(wt);
  if (!ok) { git(wt, ["reset", "--keep", plan.headSha]); return { ok: false, reason: "the result did not match the plan; it was rolled back" }; }
  return { ok: true, newHead: commit };
}
