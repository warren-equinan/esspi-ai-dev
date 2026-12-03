// Report generator: tables of MEASURED numbers only. Missing values print as n/a. No invented savings, no "winner" language.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./types.ts";

const n = (v: number | null | undefined, d = 0): string => (v === null || v === undefined ? "n/a" : v.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));
const usd = (v: number | null): string => (v === null ? "n/a" : `$${v.toFixed(2)}`);
const med = (xs: number[]): number | null => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const range = (xs: Array<number | null>, d = 0, f: (v: number | null) => string = (v) => n(v, d)): string => {
  const v = xs.filter((x): x is number => x !== null);
  if (v.length !== xs.length || !v.length) return "n/a";
  return v.length === 1 ? f(v[0]!) : `${f(med(v))} (${f(Math.min(...v))}–${f(Math.max(...v))})`;
};

export function loadResults(dir: string): RunResult[] {
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as RunResult).filter((r) => r.schema === 1);
}

export function buildReport(dir: string, given?: RunResult[]): string {
  const rs = given ?? loadResults(dir);
  const L: string[] = ["# Benchmark report", ""];
  if (rs.some((r) => r.simulated)) L.push("> **SIMULATED RUN (test double instead of the real Claude CLI). These numbers are NOT measurements of any real workflow. Do not quote them.**", "");
  if (!rs.length) return [...L, "No results."].join("\n");
  L.push(`Suite: ${rs[0]!.suite}. Runs: ${rs.length}.`, "",
    "How to read this: each row is one arm on one task, starting from an identical snapshot, stopping at the same endpoint (verified work ready for the developer's final approval, nothing pushed). Tokens and cost are what Claude Code itself reported. Quality is re-measured by the harness, never taken from the arm. A scripted developer approves every gate instantly, so **approval wait and developer QA time are NOT measured (n/a)**, and each scripted reply is counted as a human intervention. Preview resource use is measured separately (see preview-resources).", "");
  for (const mode of ["single", "parallel"] as const) {
    const m = rs.filter((r) => r.mode === mode); if (!m.length) continue;
    L.push(`## ${mode === "single" ? "Single team (one task at a time)" : "Parallel (tasks together)"}`, "");
    L.push("| task | arm | n | endpoint | outcome | wall | API time | calls | tokens in / out | cache read / write | cost | replies+continues | revisions | verify | acceptance | regression | files +/- |", "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    const keys = [...new Set(m.map((r) => `${r.taskId}|${r.arm}`))].sort();
    for (const k of keys) {
      const g = m.filter((r) => `${r.taskId}|${r.arm}` === k); const [task, arm] = k.split("|");
      const rev = g.map((r) => { const am = (r.armMetrics as Array<{ revisionCycles?: number }> | null)?.[0]; return am?.revisionCycles ?? null; });
      L.push(`| ${task} | ${arm} | ${g.length} | ${g.filter((r) => r.endpointReached).length}/${g.length} | ${[...new Set(g.map((r) => r.outcome))].join(", ")} | ${range(g.map((r) => r.wallSeconds), 0, (v) => (v === null ? "n/a" : `${n(v)}s`))} | ${range(g.map((r) => r.apiSeconds), 0, (v) => (v === null ? "n/a" : `${n(v)}s`))} | ${range(g.map((r) => r.calls))} | ${range(g.map((r) => r.tokens.input))} / ${range(g.map((r) => r.tokens.output))} | ${range(g.map((r) => r.tokens.cacheRead))} / ${range(g.map((r) => r.tokens.cacheCreate))} | ${range(g.map((r) => r.costUsd), 2, usd)} | ${range(g.map((r) => r.scriptedReplies + r.continues))} | ${arm === "esspi" ? range(rev) : "n/a"} | ${g.map((r) => (r.evaluation.verifyPassed === null ? "n/a" : r.evaluation.verifyPassed ? "pass" : "FAIL")).join("/")} | ${g.map((r) => (r.evaluation.acceptancePassed === null ? "n/a" : r.evaluation.acceptancePassed ? "pass" : "FAIL")).join("/")} | ${g.map((r) => (r.evaluation.regression === null ? "n/a" : r.evaluation.regression ? "YES" : "no")).join("/")} | ${range(g.map((r) => r.evaluation.filesChanged))} (+${range(g.map((r) => r.evaluation.insertions))}/-${range(g.map((r) => r.evaluation.deletions))}) |`);
    }
    // Side-by-side differences, only where both arms have the metric for the same task and BOTH reached the endpoint.
    const tasks = [...new Set(m.map((r) => r.taskId))];
    const rows: string[] = [];
    for (const t of tasks) {
      const e = m.filter((r) => r.taskId === t && r.arm === "esspi" && r.endpointReached), i = m.filter((r) => r.taskId === t && r.arm === "isaac" && r.endpointReached);
      if (!e.length || !i.length) continue;
      const ec = e.map((r) => r.costUsd), ic = i.map((r) => r.costUsd);
      if (ec.includes(null) || ic.includes(null)) continue;
      const em = med(ec as number[])!, im = med(ic as number[])!;
      rows.push(`| ${t} | ${usd(em)} | ${usd(im)} | ${im === 0 ? "n/a" : `${(em / im).toFixed(2)}x`} | ${e.length} / ${i.length} |`);
    }
    if (rows.length) L.push("", "Median cost where both arms reached the endpoint (raw measured ratio; read with the quality columns above):", "", "| task | esspi | isaac | esspi ÷ isaac | n (esspi / isaac) |", "|---|---|---|---|---|", ...rows);
    L.push("");
  }
  const small = rs.filter((r) => rs.filter((x) => x.taskId === r.taskId && x.arm === r.arm && x.mode === r.mode).length < 3).length;
  L.push("## Caveats", "",
    small ? "- Some task/arm cells have fewer than 3 repeats. A single run shows what happened once, not typical behaviour; model output varies run to run. Do not generalise from n=1 or n=2." : "- Every cell has at least 3 repeats.",
    "- Quality here means: the project's verify command and per-task acceptance checks, run by the harness on the produced code, plus regression versus the pristine snapshot. It does not include human code review.",
    "- Costs are Claude Code's own reported figures at the time of the run. Cache effects, model mix and prices change between runs.",
    "- The Isaac arm's driver is unvalidated unless `validatedAgainstLiveRun` is true in the suite; its outcome column shows when the probe could not interpret its status.",
    "- Arm-specific setup (ESSPI needs only Blueprint; Isaac's ai-dev needs its own `/ai-dev:setup` files and build-plan items) is excluded from per-task numbers and must be reported separately.");
  const incomplete = rs.filter((r) => !r.endpointReached);
  if (incomplete.length) L.push("", "## Runs that did NOT reach the endpoint (included, not hidden)", "", ...incomplete.map((r) => `- ${r.arm} / ${r.taskId} / r${r.repeat}: ${r.outcome}${r.notes.length ? ` (${r.notes[0]!.slice(0, 120)})` : ""}`));
  return L.join("\n") + "\n";
}
