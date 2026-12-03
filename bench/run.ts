// Benchmark runner.  node bench/run.ts --suite <suite.json> [--arms esspi,isaac] [--mode single|parallel] [--repeats N] [--out dir]
//                                      [--dry-run] [--yes-spend] [--allow-unvalidated-arms]
// SAFETY: real runs spend model tokens. Nothing real runs without --yes-spend; --dry-run shows the plan and the MAXIMUM possible spend.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addUsage, driveEsspi, driveIsaac, type DriveCtx, type DriveOutcome } from "./lib/arms.ts";
import { SIMULATED } from "./lib/claude.ts";
import { evaluate } from "./lib/evaluate.ts";
import { copyTemplate, makeTemplate, type Template } from "./lib/snapshot.ts";
import type { RunResult, Suite, Usage } from "./lib/types.ts";
import { buildReport } from "./lib/report.ts";

const flag = (a: string[], n: string): string | undefined => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
const has = (a: string[], n: string): boolean => a.includes(n);
const z = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });

export function loadSuite(file: string): Suite {
  const s = JSON.parse(readFileSync(file, "utf8")) as Suite;
  const problems: string[] = [];
  if (!existsSync(s.project?.path ?? "")) problems.push(`project.path not found: ${s.project?.path}`);
  if (!s.project?.verify) problems.push("project.verify (the independent quality command) is required");
  if (!s.tasks?.length) problems.push("no tasks");
  for (const [arm, cfg] of Object.entries(s.arms ?? {})) if (!existsSync(cfg.pluginDir)) problems.push(`arms.${arm}.pluginDir not found: ${cfg.pluginDir}`);
  if (!s.limits || !s.allowedTools?.length) problems.push("limits and allowedTools are required (they bound spend and permissions identically for every arm)");
  if (problems.length) throw new Error("Invalid suite:\n  - " + problems.join("\n  - "));
  return s;
}

export function plan(suite: Suite, arms: string[], mode: string, repeats: number): { runs: number; maxUsd: number; lines: string[] } {
  const perRun = suite.limits.maxBudgetUsdPerTask;
  const units = mode === "parallel" ? arms.length * repeats * suite.tasks.length : arms.length * repeats * suite.tasks.length; // each task is its own budget either way
  return { runs: units, maxUsd: units * perRun, lines: [`suite: ${suite.name}`, `arms: ${arms.join(", ")} | mode: ${mode} | repeats: ${repeats} | tasks: ${suite.tasks.map((t) => t.id).join(", ")}`, `maximum possible spend: ${units} task-runs x $${perRun} cap = $${(units * perRun).toFixed(2)} (a hard cap, not an estimate of actual cost)`] };
}

async function runOne(suite: Suite, arm: "esspi" | "isaac", tpl: Template, outDir: string, mode: "single" | "parallel", repeat: number, tasks: Suite["tasks"]): Promise<RunResult[]> {
  const cfg = suite.arms[arm]!;
  const runDir = copyTemplate(tpl, join(outDir, `work-${arm}-${mode}-r${repeat}`));
  const stateHome = join(outDir, `state-${arm}-${mode}-r${repeat}`); mkdirSync(stateHome, { recursive: true });
  const base = (team: string, title: string, ids?: string[]): DriveCtx => ({ suite, pluginDir: cfg.pluginDir, runDir, stateHome, team, title, ids, model: cfg.model });
  let outcomes: Array<{ task: Suite["tasks"][number]; o: DriveOutcome }> = [];
  if (arm === "esspi") {
    const drive = (t: Suite["tasks"][number], i: number) => driveEsspi(base(String(mode === "parallel" ? i + 1 : 1), t.title)).then((o) => ({ task: t, o }));
    outcomes = mode === "parallel" ? await Promise.all(tasks.map(drive)) : [await drive(tasks[0]!, 0)];
  } else {
    // Isaac's /ai-dev:build handles several approved items in one run, so a parallel group is ONE session over all ids.
    const ids = (mode === "parallel" ? tasks : [tasks[0]!]).flatMap((t) => t.buildPlanIds ?? []);
    const o = await driveIsaac(base("1", tasks[0]!.title, ids));
    outcomes = [{ task: mode === "parallel" ? { ...tasks[0]!, id: `group:${tasks.map((t) => t.id).join("+")}`, acceptance: tasks.flatMap((t) => t.acceptance ?? []) } : tasks[0]!, o }];
  }
  return outcomes.map(({ task, o }): RunResult => {
    const ev = evaluate(o.codeDir, "bench-base", tpl.baselinePassed, suite, task.acceptance);
    const tokens = o.calls.reduce((a, c) => addUsage(a, c.tokens), z());
    const byModel: Record<string, Usage> = {};
    for (const c of o.calls) for (const [m, u] of Object.entries(c.byModel)) byModel[m] = addUsage(byModel[m] ?? z(), u);
    const costs = o.calls.map((c) => c.costUsd);
    const apis = o.calls.map((c) => c.apiMs);
    return {
      schema: 1, simulated: SIMULATED(), suite: suite.name, arm, taskId: task.id, mode, repeat, endpointReached: o.endpoint, outcome: o.outcome,
      wallSeconds: (Date.parse(o.endedAt) - Date.parse(o.startedAt)) / 1000, apiSeconds: apis.every((x) => x !== null) ? apis.reduce((a, b) => a + (b ?? 0), 0) / 1000 : null,
      calls: o.calls.length, claudeCalls: o.calls, tokens, costUsd: costs.every((c) => c !== null) ? costs.reduce((a, b) => a! + b!, 0) : null, byModel,
      scriptedReplies: o.replies, continues: o.continues, approvalWaitSeconds: null, armMetrics: o.armMetrics, evaluation: ev, notes: o.notes, startedAt: o.startedAt, endedAt: o.endedAt,
    };
  });
}

export async function main(argv: string[]): Promise<number> {
  const suite = loadSuite(resolve(flag(argv, "--suite") ?? "bench/suite.json"));
  const arms = (flag(argv, "--arms") ?? "esspi,isaac").split(",").filter((a) => a in suite.arms) as Array<"esspi" | "isaac">;
  const mode = (flag(argv, "--mode") ?? "single") as "single" | "parallel";
  const repeats = Number(flag(argv, "--repeats") ?? 1);
  const out = resolve(flag(argv, "--out") ?? `bench/results/${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const p = plan(suite, arms, mode, repeats);
  console.log(p.lines.join("\n"));
  if (has(argv, "--dry-run")) { console.log("dry run: nothing was cloned, run or spent."); return 0; }
  if (!SIMULATED() && !has(argv, "--yes-spend")) { console.error("Refusing to start: real runs spend model tokens. Review the plan above, then add --yes-spend."); return 2; }
  if (arms.includes("isaac") && !SIMULATED() && !has(argv, "--allow-unvalidated-arms") && !suite.arms.isaac?.validatedAgainstLiveRun) {
    console.error("The Isaac arm's driver has not been validated against a live run. Add --allow-unvalidated-arms to proceed anyway (results will be flagged)."); return 2;
  }
  mkdirSync(out, { recursive: true });
  const results: RunResult[] = [];
  for (const arm of arms) {
    const tpl = makeTemplate(suite, out, arm, suite.arms[arm]?.ref ?? suite.project.ref);
    console.log(`[${arm}] template at ${tpl.baseSha.slice(0, 8)}; baseline verify ${tpl.baselinePassed ? "PASSES" : "FAILS (regressions can only be judged against this)"}`);
    for (let r = 1; r <= repeats; r++) {
      const groups: Suite["tasks"][] = mode === "parallel" ? [suite.tasks] : suite.tasks.map((t) => [t]);
      for (const g of groups) {
        const rs = await runOne(suite, arm, tpl, out, mode, r, g);
        for (const x of rs) { writeFileSync(join(out, `${arm}-${mode}-${x.taskId.replace(/[^\w+-]/g, "_")}-r${r}.json`), JSON.stringify(x, null, 2)); results.push(x); console.log(`[${arm}] ${x.taskId} r${r}: ${x.outcome} | $${x.costUsd?.toFixed(2) ?? "n/a"} | ${x.wallSeconds.toFixed(0)}s`); }
      }
    }
  }
  writeFileSync(join(out, "REPORT.md"), buildReport(out, results));
  console.log(`report: ${join(out, "REPORT.md")}`);
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
