// Identical starting points: every run starts from a byte-identical copy of one prepared template of the same commit.
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { baselineVerify } from "./evaluate.ts";
import type { Suite } from "./types.ts";

const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });

export interface Template { dir: string; baseSha: string; baselinePassed: boolean }

export function makeTemplate(suite: Suite, outDir: string, name: string, ref = suite.project.ref): Template {
  const dir = join(outDir, `template-${name}`);
  rmSync(dir, { recursive: true, force: true }); mkdirSync(outDir, { recursive: true });
  const c = spawnSync("git", ["clone", "--quiet", suite.project.path, dir], { encoding: "utf8" });
  if (c.status !== 0) throw new Error(`git clone failed: ${c.stderr}`);
  const sha = (git(dir, "rev-parse", "--verify", "--quiet", `origin/${ref}^{commit}`).stdout || git(dir, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`).stdout).trim();
  if (!sha) throw new Error(`ref '${ref}' not found in ${suite.project.path}`);
  git(dir, "checkout", "-q", "-B", "bench-base", sha);
  git(dir, "update-ref", "refs/remotes/origin/bench-base", sha);
  git(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/bench-base");
  for (const cmd of suite.project.prepare ?? []) {
    const r = spawnSync("sh", ["-c", cmd], { cwd: dir, encoding: "utf8", timeout: 1_800_000 });
    if (r.status !== 0) throw new Error(`prepare step failed: ${cmd}\n${(r.stderr ?? "").slice(-500)}`);
  }
  return { dir, baseSha: sha, baselinePassed: baselineVerify(dir, suite) };
}

/** A fresh, identical copy of the template for one run (node_modules and .git included). */
export function copyTemplate(t: Template, runDir: string): string {
  rmSync(runDir, { recursive: true, force: true });
  cpSync(t.dir, runDir, { recursive: true, verbatimSymlinks: true });
  if (!existsSync(join(runDir, ".git"))) throw new Error("copy lost .git");
  return runDir;
}
