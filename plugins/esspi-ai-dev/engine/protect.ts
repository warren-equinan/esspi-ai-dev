// Locations agents must not search, read or write, and the path logic shared by the Glob/Grep checks and the shell guard.
// Honest scope: this protects the Read/Write/Edit/Glob/Grep tools well, and the shell only as far as command text can be analysed
// (an interpreter that builds a path at runtime is invisible to it). See docs/SECURITY-REVIEW.md.
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { isInside, stateHome } from "./paths.ts";
import type { RepoCtx } from "./paths.ts";
import { credentialsPath } from "./credentials.ts";

/** Files of the live monitor that Claude Code (or the developer) executes or trusts: no agent may read or change them (a changed script or `chain` command would run every 2 seconds, outside any hook). */
export const monitorFiles = (): string[] => ["statusline.json", "statusline.mjs", "monitor-index.json"].map((f) => join(stateHome(), f));
/**
 * ESSPI's machine-wide state root (default ~/.esspi-ai-dev, or ESSPI_STATE_HOME) is private as a WHOLE: every repository's state folder, the launch
 * inbox, ticket records, the mailbox, keys and the monitor files. Until Beta.14 only the current repository's own state folder was protected, so
 * a task session could read or change a sibling repository's state, or any shared file placed directly under the root (the ticket launch inbox
 * lives there). Agents never need a path here: the `esspi` command reads and writes it as its own process.
 *
 * There is no exception. A state folder that overlaps the repository is not "protected less": resolveRepo refuses it (BAD_STATE_HOME) before anything
 * runs, and the guard fails closed on it (see paths.ts). The ctx parameter is kept so callers need not change.
 */
export function stateRootTargets(_ctx?: Pick<RepoCtx, "repoRoot" | "stateDir">): string[] {
  return [stateHome()];
}
/** Is `target` anywhere in ESSPI's private state (the whole root, see above)? Symlinks and `..` are resolved on both sides. */
export const isStatePath = (target: string, ctx?: Pick<RepoCtx, "repoRoot" | "stateDir">): boolean => stateRootTargets(ctx).some((t) => isInside(target, t));
/** A pattern that finds the state root in text that builds a path at run time: the default folder name, or the full path of an ESSPI_STATE_HOME override. */
export function stateNamePattern(): RegExp {
  const full = stateHome().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:\\.esspi-ai-dev|${full})`);
}

/** The developer's own Claude Code settings files (user level). Task-bound agent sessions never have a reason to touch them; the developer's own sessions may. */
export function userClaudeSettings(): string[] {
  const d = process.env.CLAUDE_CONFIG_DIR ? resolve(process.env.CLAUDE_CONFIG_DIR) : join(homedir(), ".claude");
  return [join(d, "settings.json"), join(d, "settings.local.json")];
}

/** The Bitbucket credential file ESSPI itself reads. The default location is protected as a whole folder (so a copy or a sibling file is covered too); an ESSPI_CREDENTIALS_FILE override protects just that file. */
export function bitbucketCredentialPaths(): string[] {
  const f = credentialsPath();
  return [process.env.ESSPI_CREDENTIALS_FILE ? f : dirname(f)];
}

/** Credential stores that no agent has any reason to read. Extra locations can be added in config (`protectedPaths`) or ESSPI_EXTRA_PROTECTED (colon-separated). */
export function credentialPaths(extra: string[] = []): string[] {
  const h = homedir();
  const env = (process.env.ESSPI_EXTRA_PROTECTED ?? "").split(":").filter(Boolean);
  return [
    ".config/gh", ".ssh", ".git-credentials", ".netrc", ".aws", ".config/git/credentials", ".docker/config.json", ".npmrc", ".gnupg", ".claude/.credentials.json", ".config/glab-cli",
  ].map((p) => join(h, p)).concat(extra.map((p) => (isAbsolute(p) ? p : join(h, p))), env, monitorFiles(), bitbucketCredentialPaths());
}

export const isCredentialPath = (target: string, extra: string[] = []): boolean => credentialPaths(extra).some((c) => isInside(target, c));

export const expandHome = (p: string): string => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p.replace(/^\$HOME(?=\/|$)/, homedir()).replace(/^\$\{HOME\}(?=\/|$)/, homedir()));

const GLOB_CHARS = /[*?[\]{}]/;

/** Split a search/glob pattern into the literal directory prefix it is rooted at and how deep it can reach below it. */
export function globRoot(pattern: string, base: string): { root: string; recursive: boolean; depth: number } {
  const full = normalize(isAbsolute(expandHome(pattern)) ? expandHome(pattern) : resolve(base, pattern));
  const segs = full.split(sep).filter((s, i) => s !== "" || i === 0);
  const lit: string[] = [];
  let i = 0;
  for (; i < segs.length; i++) { if (GLOB_CHARS.test(segs[i]!)) break; lit.push(segs[i]!); }
  const rest = segs.slice(i);
  if (rest.length === 0) lit.pop(); // fully literal: it names a file; the root is its folder
  const root = lit.join(sep) || sep;
  return { root, recursive: rest.some((s) => s.includes("**")), depth: rest.length };
}

/**
 * Could a search rooted at `root` (with the given reach) return anything inside `target`?
 *  - root inside target: yes.
 *  - root above target: yes if the search is recursive, or is deep enough to reach it.
 */
export function searchReaches(root: string, recursive: boolean, depth: number, target: string): boolean {
  if (isInside(root, target)) return true;
  if (!isInside(target, root)) return false;
  if (recursive) return true;
  const rel = resolve(target).slice(resolve(root).length).split(sep).filter(Boolean).length;
  return depth >= rel;
}
