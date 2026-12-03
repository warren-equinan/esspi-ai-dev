// Locations agents must not search, read or write, and the path logic shared by the Glob/Grep checks and the shell guard.
// Honest scope: this protects the Read/Write/Edit/Glob/Grep tools well, and the shell only as far as command text can be analysed
// (an interpreter that builds a path at runtime is invisible to it). See docs/SECURITY-REVIEW.md.
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve, sep } from "node:path";
import { isInside } from "./paths.ts";

/** Credential stores that no agent has any reason to read. Extra locations can be added in config (`protectedPaths`) or ESSPI_EXTRA_PROTECTED (colon-separated). */
export function credentialPaths(extra: string[] = []): string[] {
  const h = homedir();
  const env = (process.env.ESSPI_EXTRA_PROTECTED ?? "").split(":").filter(Boolean);
  return [
    ".config/gh", ".ssh", ".git-credentials", ".netrc", ".aws", ".config/git/credentials", ".docker/config.json", ".npmrc", ".gnupg", ".claude/.credentials.json", ".config/glab-cli",
  ].map((p) => join(h, p)).concat(extra.map((p) => (isAbsolute(p) ? p : join(h, p))), env);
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
