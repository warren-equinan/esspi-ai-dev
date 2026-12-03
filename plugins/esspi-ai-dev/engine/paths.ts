// Canonical repository identity. Every terminal and every linked worktree resolves to the same
// state directory, because identity comes from the shared git common dir, not the current directory.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { run, sha256, EsspiError } from "./util.ts";

export interface RepoCtx {
  repoRoot: string; // main checkout
  commonDir: string;
  repoId: string;
  stateDir: string;
  worktreesDir: string;
  runsDir: string;
}

export function stateHome(): string {
  return process.env.ESSPI_STATE_HOME ? resolve(process.env.ESSPI_STATE_HOME) : join(homedir(), ".esspi-ai-dev");
}

export function resolveRepo(cwd: string): RepoCtx {
  const r = run("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { timeoutMs: 15_000 });
  if (r.code !== 0) throw new EsspiError("NOT_A_REPO", `Not inside a git repository: ${cwd}`);
  const commonDir = realpathSync(r.out.trim());
  if (basename(commonDir) !== ".git") throw new EsspiError("UNSUPPORTED_REPO", "Bare or non-standard git layouts are not supported.");
  const repoRoot = dirname(commonDir);
  const repoId = sha256(commonDir).slice(0, 12);
  return {
    repoRoot,
    commonDir,
    repoId,
    stateDir: join(stateHome(), repoId),
    worktreesDir: join(repoRoot, ".claude", "worktrees"),
    runsDir: join(repoRoot, ".claude", "esspi-runs"),
  };
}

/** Resolve symlinks of the deepest existing ancestor, so a not-yet-created path cannot escape through a symlink. */
export function realish(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

export function isInside(child: string, parent: string): boolean {
  const c = realish(child);
  const p = realish(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}
