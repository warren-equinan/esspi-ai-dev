// Git automation: all deterministic, no model calls. Everything uses argv arrays (no shell).
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, sleepSync } from "./fsx.ts";
import { EsspiError, redact, run, sha256 } from "./util.ts";

/** Read-only git commands: when one times out (a machine so busy that git cannot start in time), asking again is always safe. A mutating command is never repeated automatically. */
const READ_ONLY = new Set(["rev-parse", "remote", "symbolic-ref", "config", "status", "log", "show", "cat-file", "ls-tree", "ls-files", "diff", "merge-base", "for-each-ref", "grep", "ls-remote", "show-ref"]);
export function git(cwd: string, args: string[], timeoutMs = 60_000) {
  let r = run("git", ["-C", cwd, ...args], { timeoutMs });
  for (let i = 1; i <= 2 && r.timedOut && READ_ONLY.has(args[0] ?? "") && !args.includes("--output"); i++) r = run("git", ["-C", cwd, ...args], { timeoutMs: timeoutMs * 2 });
  return r;
}

export function gitOk(cwd: string, args: string[], timeoutMs?: number): string {
  const r = git(cwd, args, timeoutMs);
  if (r.code !== 0) throw new EsspiError("GIT_FAILED", `git ${args.slice(0, 3).join(" ")} failed: ${r.err.trim() || r.out.trim()}`);
  return r.out.trim();
}

export const headSha = (cwd: string): string => gitOk(cwd, ["rev-parse", "HEAD"]);
export const revParse = (cwd: string, ref: string): string | null => {
  const r = git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return r.code === 0 ? r.out.trim() : null;
};

export function isClean(cwd: string): boolean {
  const r = git(cwd, ["status", "--porcelain", "--untracked-files=normal"]);
  return r.code === 0 && r.out.trim() === "";
}

export function gitVersion(): string {
  const r = run("git", ["--version"]);
  return r.out.trim();
}

/** `git merge-tree --write-tree` needs git >= 2.38. */
export function supportsMergeTree(): boolean {
  const m = /(\d+)\.(\d+)/.exec(gitVersion());
  if (!m) return false;
  return Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38);
}

export interface RemoteInfo { name: string; url: string; fetch: boolean }

/** Configured remotes with credentials redacted. */
export function remotes(repoRoot: string): RemoteInfo[] {
  const r = git(repoRoot, ["remote", "-v"]);
  if (r.code !== 0) return [];
  const seen = new Map<string, RemoteInfo>();
  for (const line of r.out.split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (m && m[3] === "fetch") seen.set(m[1]!, { name: m[1]!, url: redact(m[2]!), fetch: true });
  }
  return [...seen.values()];
}

export function remoteUrlRaw(repoRoot: string, remote: string): string {
  return gitOk(repoRoot, ["remote", "get-url", remote]);
}

/** Keep generated worktree/run folders out of `git status` without touching tracked .gitignore. */
export function excludeLocally(repoRoot: string, patterns: string[]): void {
  const file = join(repoRoot, ".git", "info", "exclude");
  ensureDir(join(repoRoot, ".git", "info"));
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  const missing = patterns.filter((p) => !cur.split("\n").includes(p));
  if (missing.length) appendFileSync(file, (cur.endsWith("\n") || cur === "" ? "" : "\n") + missing.join("\n") + "\n");
}

export function fetchRemote(repoRoot: string, remote: string): { ok: boolean; err: string } {
  // Teams start and poll at the same moment, and two `git fetch` calls may update the same remote-tracking ref. Git then refuses one of them with "cannot lock ref";
  // that is contention, not a network failure, so it is retried a few times (a real failure keeps its error and is reported as "cannot verify").
  let r = git(repoRoot, ["fetch", "--quiet", remote], 120_000);
  for (let i = 1; i <= 5 && r.code !== 0 && /cannot lock ref|Unable to create '.*\.lock'/.test(r.err); i++) {
    sleepSync(100 * i);
    r = git(repoRoot, ["fetch", "--quiet", remote], 120_000);
  }
  return { ok: r.code === 0, err: r.err.trim() };
}

export function createWorktree(repoRoot: string, path: string, branch: string, baseRef: string): void {
  if (revParse(repoRoot, `refs/heads/${branch}`)) throw new EsspiError("BRANCH_EXISTS", `Branch ${branch} already exists (an earlier or cancelled attempt at this feature keeps its branch). ESSPI never reuses or deletes it: remove it yourself if it is no longer needed, or choose another feature.`);
  gitOk(repoRoot, ["worktree", "add", "--quiet", "-b", branch, path, baseRef], 120_000);
}

export type SimResult =
  | { status: "clean"; targetSha: string; headSha: string; tree: string }
  | { status: "conflict"; targetSha: string; headSha: string; files: string[]; tree: string }
  | { status: "unknown"; reason: string };

/**
 * Read-only merge simulation on committed snapshots (never touches a working tree or index).
 * exit 0 = clean, 1 = conflicted, anything else = unknown. Cannot see uncommitted edits or semantic breakage.
 */
export function simulateMerge(repoRoot: string, targetRef: string, headRef: string): SimResult {
  if (!supportsMergeTree()) return { status: "unknown", reason: `git ${gitVersion()} lacks merge-tree --write-tree (needs >= 2.38)` };
  const targetSha = revParse(repoRoot, targetRef);
  const head = revParse(repoRoot, headRef);
  if (!targetSha || !head) return { status: "unknown", reason: `cannot resolve ${!targetSha ? targetRef : headRef}` };
  const r = git(repoRoot, ["merge-tree", "--write-tree", "--name-only", "--no-messages", targetSha, head]);
  if (r.code === 0) return { status: "clean", targetSha, headSha: head, tree: r.out.split("\n")[0]!.trim() };
  if (r.code === 1) {
    // Output: tree oid, then conflicted file names (one per line) after a blank line.
    const lines = r.out.split("\n").map((l) => l.trim()).filter(Boolean);
    return { status: "conflict", targetSha, headSha: head, files: lines.slice(1), tree: lines[0] ?? "" };
  }
  return { status: "unknown", reason: r.err.trim() || `merge-tree exited ${String(r.code)}` };
}

/** Merge the target into the feature branch inside its worktree (never rebase, never force). */
export function mergeTargetInto(worktree: string, targetSha: string): { ok: boolean; conflict: boolean; err: string } {
  const r = git(worktree, ["merge", "--no-edit", targetSha]);
  if (r.code === 0) return { ok: true, conflict: false, err: "" };
  const unmerged = git(worktree, ["diff", "--name-only", "--diff-filter=U"]).out.trim();
  if (unmerged) {
    git(worktree, ["merge", "--abort"]);
    return { ok: false, conflict: true, err: "conflict" };
  }
  return { ok: false, conflict: false, err: r.err.trim() || r.out.trim() };
}

/** Exact identity of what would be published: head commit, target, and PR metadata. */
export function prHash(parts: { codeId: string; headSha: string; targetSha: string; targetRef: string; branch: string; title: string; body: string; remoteId: string; planHash?: string }): string {
  // planHash binds the approval to the approved plan AND Blueprint spec contract (both are in the plan hash): changing either invalidates a PR approval.
  return sha256(JSON.stringify([parts.remoteId, parts.branch, parts.codeId, parts.headSha, parts.targetRef, parts.targetSha, parts.title, parts.body, parts.planHash ?? ""]));
}

export function diffStat(worktree: string, base: string): string {
  const r = git(worktree, ["diff", "--stat", `${base}...HEAD`]);
  return r.out.trim();
}

export function changedFiles(worktree: string, base: string): string[] {
  const r = git(worktree, ["diff", "--name-only", `${base}...HEAD`]);
  return r.out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * Paths left OUT of the code identity. `blueprint/` changes legitimately (Blueprint progress/archive/plan updates). `.esspi/` is ESSPI's own runtime folder and must never
 * be published. Everything else, including `.claude/` (skills, settings, hooks), IS verified code.
 */
export const IDENTITY_EXCLUDED = ["blueprint", ".esspi"] as const;
/** Runtime/bookkeeping locations that must never appear in a published commit. */
const NEVER_PUBLISHED = [".esspi/", ".claude/worktrees/", ".claude/esspi-runs/"];

/** Files this branch adds/changes versus the target that verification does NOT cover (they are excluded from the code identity). */
export function uncoveredFiles(worktree: string, base: string): string[] {
  return changedFiles(worktree, base).filter((f) => IDENTITY_EXCLUDED.some((p) => f === p || f.startsWith(`${p}/`)));
}

/** Runtime files that are tracked at HEAD or changed by the branch (validated from the actual committed tree, not from git command text). */
export function forbiddenCommitted(worktree: string, base: string): string[] {
  const tracked = git(worktree, ["ls-tree", "-r", "--name-only", "HEAD", "--", ".esspi", ".claude/worktrees", ".claude/esspi-runs"]).out.split("\n").filter(Boolean);
  const changed = changedFiles(worktree, base).filter((f) => NEVER_PUBLISHED.some((p) => f.startsWith(p)));
  return [...new Set([...tracked, ...changed])];
}

/**
 * Content identity of the code in a worktree, independent of commits: a tree hash of the files on disk,
 * excluding Blueprint's own bookkeeping (blueprint/, .claude/) which legitimately changes at /complete.
 * Uses a throwaway index, so the real index and working tree are never modified.
 */
export function codeIdentity(worktree: string): string {
  const idx = join(gitOk(worktree, ["rev-parse", "--path-format=absolute", "--git-dir"]), `esspi-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: idx };
  try {
    const add = run("git", ["-C", worktree, "add", "-A"], { env, timeoutMs: 120_000 });
    if (add.code !== 0) throw new EsspiError("GIT_FAILED", `cannot compute code identity: ${add.err.trim()}`);
    // Bookkeeping that legitimately changes without the CODE changing is removed from the throwaway index (an exclude pathspec would make git
    // complain when those folders are git-ignored, as .esspi/ always is).
    run("git", ["-C", worktree, "rm", "-r", "--cached", "-q", "--ignore-unmatch", "--", ...IDENTITY_EXCLUDED], { env });
    const wt = run("git", ["-C", worktree, "write-tree"], { env });
    if (wt.code !== 0) throw new EsspiError("GIT_FAILED", `cannot compute code identity: ${wt.err.trim()}`);
    return wt.out.trim();
  } finally {
    rmSync(idx, { force: true });
  }
}

export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  return git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]).code === 0;
}

export function hasConflictMarkers(worktree: string): boolean {
  const r = git(worktree, ["grep", "-n", "-E", "^(<<<<<<<|>>>>>>>) ", "--", ".", ":(exclude)blueprint"]);
  return r.code === 0 && r.out.trim() !== "";
}

/** Files and changed lines between two trees (or commits/trees mixed). Used to measure a revision cycle against its baseline. */
export function treeDiff(worktree: string, a: string, b: string): { files: string[]; lines: number } {
  const r = git(worktree, ["diff", "--numstat", "--no-renames", a, b]);
  if (r.code !== 0) throw new EsspiError("GIT_FAILED", `cannot measure the change: ${r.err.trim()}`);
  const files: string[] = []; let lines = 0;
  for (const row of r.out.split("\n").filter(Boolean)) {
    const [add, del, ...rest] = row.split("\t");
    files.push(rest.join("\t"));
    lines += (add === "-" ? 0 : Number(add)) + (del === "-" ? 0 : Number(del));   // binary files count as touched but have no line count
  }
  return { files, lines };
}

/** Files the branch already changes versus its target at the given tree (the footprint the approved work has). */
export function footprint(worktree: string, targetRef: string, tree: string): string[] {
  return git(worktree, ["diff", "--name-only", "--no-renames", targetRef, tree]).out.split("\n").map((s) => s.trim()).filter(Boolean);
}
