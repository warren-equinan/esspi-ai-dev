// Independent quality evaluation: the HARNESS runs the checks itself. An arm's own claim of "tests pass" is never trusted.
import { spawnSync } from "node:child_process";
import type { Evaluation, Suite } from "./types.ts";

const sh = (cmd: string, cwd: string, timeoutSec = 900): { ok: boolean; tail: string } => {
  const r = spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8", timeout: timeoutSec * 1000, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, tail: ((r.stdout ?? "") + (r.stderr ?? "")).trim().split("\n").slice(-12).join("\n") };
};

/** Run once on the pristine snapshot so a failing verify can be told apart from a regression the arm introduced. */
export function baselineVerify(dir: string, suite: Suite): boolean {
  return sh(suite.project.verify, dir, suite.project.verifyTimeoutSec).ok;
}

export function evaluate(codeDir: string | null, baseRef: string, baselinePassed: boolean | null, suite: Suite, acceptance: string[] = []): Evaluation {
  if (!codeDir) return { codeDir: null, verifyPassed: null, verifyTail: "no code produced", baselineVerifyPassed: baselinePassed, regression: null, acceptance: [], acceptancePassed: null, filesChanged: null, insertions: null, deletions: null };
  const v = sh(suite.project.verify, codeDir, suite.project.verifyTimeoutSec);
  const acc = acceptance.map((cmd) => ({ cmd, passed: sh(cmd, codeDir, 300).ok }));
  const stat = spawnSync("git", ["-C", codeDir, "diff", "--shortstat", `${baseRef}...HEAD`], { encoding: "utf8" }).stdout ?? "";
  const num = (re: RegExp): number | null => { const m = re.exec(stat); return m ? Number(m[1]) : stat.trim() === "" ? 0 : null; };
  return {
    codeDir, verifyPassed: v.ok, verifyTail: v.tail, baselineVerifyPassed: baselinePassed,
    regression: baselinePassed === null ? null : baselinePassed && !v.ok,
    acceptance: acc, acceptancePassed: acc.length ? acc.every((a) => a.passed) : null,
    filesChanged: num(/(\d+) files? changed/), insertions: num(/(\d+) insertions?/), deletions: num(/(\d+) deletions?/),
  };
}
