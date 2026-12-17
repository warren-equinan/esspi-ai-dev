// Worker scope check: did a child worker change only what its delegation lets it change?
//
// It reads Git, not the worker's word. Every commit the worker authored since its fork point is examined, then the working tree for anything not yet committed.
// A path passes only when its exact spelling is matched by an ownership pattern. Symlinks and submodule links are refused outright (a link inside owned
// territory can point anywhere), as are paths that collide under case or Unicode folding, anything under ESSPI's, Claude's, Git's or Blueprint's own folders,
// and any merge that is not a plain "bring the ticket branch up to date" merge. Renames are read as a delete plus an add, so BOTH ends must be owned.
//
// This is a verdict for the engine's integration gate and for the child's own pre-commit/pre-integration checks. It is not an operating-system sandbox.
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { FORBIDDEN_ROOTS, globMatch } from "./delegation.ts";

export interface ScopeInput {
  /** The child's worktree. */
  repo: string;
  /** The commit the child's branch was forked from (recorded in its delegation). */
  forkSha: string;
  /** The child's branch head, or any commit-ish that names it. */
  head: string;
  /** The ticket branch's head, when known. Required for a child to have brought the ticket branch up to date by a merge; without it every merge is refused. */
  parentHead?: string;
  ownership: string[];
  readOnly?: string[];
  /** Also check uncommitted and untracked files in the worktree (default true). */
  worktree?: boolean;
}
export interface ScopeResult { ok: boolean; violations: string[]; changed: string[]; commits: number }

const MAX_ENTRIES = 20000, MAX_VIOLATIONS = 40;
const git = (repo: string, args: string[]): Buffer => execFileSync("git", ["-c", "core.quotepath=off", "-C", repo, ...args], { maxBuffer: 256 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" }, stdio: ["ignore", "pipe", "pipe"] });
const gitOk = (repo: string, args: string[]): boolean => { try { git(repo, args); return true; } catch { return false; } };
const text = (b: Buffer): string => b.toString("utf8");

const fold = (s: string): string => s.normalize("NFC").toLowerCase();
const CONTROL = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/;
const SPECIAL = new Set(["120000", "160000"]);

/** Why a path in a diff is unacceptable whatever it is owned by, or null. */
function pathProblem(p: string): string | null {
  if (!p) return "an empty path";
  if (CONTROL.test(p)) return "a path with a control or invisible character";
  if (p.includes("\\")) return "a path containing a backslash";
  if (p.startsWith("/")) return "an absolute path";
  if (p !== p.normalize("NFC")) return "a path that is not in Unicode NFC form (it could collide with another spelling)";
  const segs = p.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) return "a path with an empty, '.' or '..' segment";
  if (FORBIDDEN_ROOTS.includes(fold(segs[0]!) as (typeof FORBIDDEN_ROOTS)[number])) return `a path under ${segs[0]}/, which workers never change`;
  if (segs.some((s) => fold(s) === ".git" || fold(s) === ".gitmodules")) return "a Git control path";
  return null;
}

interface Entry { path: string; status: string; oldMode: string; newMode: string }
/** `git diff --raw -z --no-renames A B`, parsed. A rename arrives as a delete and an add. */
function rawDiff(repo: string, a: string, b: string): Entry[] {
  const toks = text(git(repo, ["diff", "--raw", "-z", "--no-renames", "--no-ext-diff", a, b])).split("\0");
  const out: Entry[] = [];
  for (let i = 0; i < toks.length; i++) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(toks[i] ?? "");
    if (!m) continue;
    out.push({ oldMode: m[1]!, newMode: m[2]!, status: m[3]!, path: toks[++i] ?? "" });
    if (out.length > MAX_ENTRIES) { out.push({ oldMode: "000000", newMode: "000000", status: "M", path: "" }); break; }                     // too large to judge: never "judged fine" (the empty path is refused by pathProblem)
  }
  return out;
}
const names = (repo: string, a: string, b: string): Set<string> => new Set(text(git(repo, ["diff", "--name-only", "-z", "--no-renames", a, b])).split("\0").filter(Boolean));

export function checkWorkerScope(input: ScopeInput): ScopeResult {
  const { repo } = input; const violations: string[] = []; const changed = new Set<string>();
  const bad = (m: string): void => { if (violations.length < MAX_VIOLATIONS) violations.push(m); };
  if (input.ownership.length === 0) bad("the delegation grants no ownership");
  const FULL = /^[0-9a-f]{40}$/;
  if (!FULL.test(input.forkSha)) { bad("the fork commit is not a full commit id"); return { ok: false, violations, changed: [], commits: 0 }; }
  const resolve = (x: string): string | null => { try { return text(git(repo, ["rev-parse", "--verify", "--quiet", `${x}^{commit}`])).trim() || null; } catch { return null; } };
  const fork = resolve(input.forkSha), head = resolve(input.head), parentHead = input.parentHead ? resolve(input.parentHead) : null;
  if (!fork || !head) { bad("the fork commit or the branch head cannot be found in this repository"); return { ok: false, violations, changed: [], commits: 0 }; }
  if (input.parentHead && !parentHead) bad("the ticket branch head cannot be found in this repository");
  if (!gitOk(repo, ["merge-base", "--is-ancestor", fork, head])) { bad("the branch no longer descends from its fork commit (history was rewritten or replaced)"); return { ok: false, violations, changed: [], commits: 0 }; }

  // Existing spellings in the fork tree, for case/Unicode collision checks on ADDED paths (built once, only if something is added).
  let existing: Map<string, string> | null = null;
  const forkSpellings = (): Map<string, string> => {
    if (!existing) { existing = new Map(); for (const p of text(git(repo, ["ls-tree", "-r", "--name-only", "-z", fork])).split("\0").filter(Boolean)) existing.set(fold(p), p); }
    return existing;
  };
  const addedFold = new Map<string, string>();
  const ownedExactly = (p: string): boolean => input.ownership.some((o) => globMatch(o, p));
  const judge = (e: Entry, where: string): void => {
    const why = pathProblem(e.path);
    if (why) { bad(`${where}: ${why}: ${JSON.stringify(e.path).slice(0, 120)}`); return; }
    changed.add(e.path);
    if (SPECIAL.has(e.newMode)) { bad(`${where}: ${e.newMode === "120000" ? "a symbolic link" : "a submodule link"} is not allowed: ${e.path}`); return; }
    if (!ownedExactly(e.path)) {
      const readOnly = (input.readOnly ?? []).some((o) => globMatch(o, e.path));
      const near = input.ownership.some((o) => globMatch(fold(o), fold(e.path)));
      bad(`${where}: ${e.status === "D" ? "deletes" : e.status === "A" ? "adds" : "changes"} ${e.path}, ${readOnly ? "which is read-only for this worker" : near ? "which differs from an owned path only by letter case or Unicode form" : "which this worker does not own"}`);
      return;
    }
    if (e.status === "A") {
      const f = fold(e.path); const seen = addedFold.get(f); const was = forkSpellings().get(f);
      if ((seen && seen !== e.path) || (was && was !== e.path)) bad(`${where}: ${e.path} collides with ${seen ?? was} under case or Unicode folding`);
      addedFold.set(f, e.path);
    }
  };

  // Commits the worker authored: everything between the fork point and the head that the ticket branch does not already contain.
  const revArgs = ["rev-list", "--parents", "--reverse", head, `^${fork}`, ...(parentHead ? [`^${parentHead}`] : [])];
  const lines = text(git(repo, revArgs)).split("\n").filter(Boolean);
  for (const line of lines) {
    const [c, ...parents] = line.split(" ") as [string, ...string[]]; const tag = `commit ${c.slice(0, 10)}`;
    if (parents.length === 0) { bad(`${tag}: a root commit cannot be part of a worker branch`); continue; }
    if (parents.length === 1) { for (const e of rawDiff(repo, parents[0]!, c)) judge(e, tag); continue; }
    // A merge is allowed only to bring the ticket branch up to date: two parents, the second already in the ticket branch. What the merge itself adds (a conflict
    // resolution) is every path where the result differs from BOTH parents, and those paths are held to the same rules as any commit.
    if (parents.length !== 2 || !parentHead || !gitOk(repo, ["merge-base", "--is-ancestor", parents[1]!, parentHead])) { bad(`${tag}: a merge that is not "bring the ticket branch up to date" (second parent is not in the ticket branch)`); continue; }
    const vsFirst = names(repo, parents[0]!, c); const vsSecond = names(repo, parents[1]!, c);
    const own = rawDiff(repo, parents[0]!, c).filter((e) => vsSecond.has(e.path) && vsFirst.has(e.path));
    for (const e of own) judge(e, `${tag} (merge)`);
  }

  // The NET change the fast-forward will land. When the worker is up to date with the ticket branch this is exactly parentHead..head, and it is judged as a whole, so a merge
  // that brought old content back (a revert or a deletion of something already integrated) cannot hide behind the per-commit rule above.
  if (parentHead && gitOk(repo, ["merge-base", "--is-ancestor", parentHead, head])) for (const e of rawDiff(repo, parentHead, head)) judge(e, "net change");

  // Anything not committed yet: modified, staged, deleted and untracked paths. Ignored files are not part of the work.
  if (input.worktree !== false) {
    const toks = text(git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])).split("\0");
    for (const t of toks) {
      if (t.length < 4) continue;
      const xy = t.slice(0, 2); const path = t.slice(3);
      const status = xy.includes("D") ? "D" : xy === "??" || xy.includes("A") ? "A" : "M";
      let newMode = "100644";
      try { const st = lstatSync(join(repo, path)); if (st.isSymbolicLink()) newMode = "120000"; else if (st.isDirectory()) newMode = "160000"; } catch { newMode = status === "D" ? "000000" : "100644"; }
      judge({ path, status, oldMode: "100644", newMode }, "uncommitted");
    }
  }
  return { ok: violations.length === 0, violations, changed: [...changed].sort(), commits: lines.length };
}
