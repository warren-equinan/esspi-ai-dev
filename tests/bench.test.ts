import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { main, plan, loadSuite } from "../bench/run.ts";
import { parseResult } from "../bench/lib/claude.ts";
import { buildReport } from "../bench/lib/report.ts";
import type { RunResult } from "../bench/lib/types.ts";
import { PLUGIN, sh } from "./helpers.ts";

const FAKE = join(import.meta.dirname, "fake-claude.mjs");
afterEach(() => { for (const k of ["ESSPI_BENCH_CLAUDE_BIN", "FAKE_MODE", "FAKE_COST", "FAKE_ISAAC_STATE"]) delete process.env[k]; });
const quiet = async <T,>(f: () => Promise<T>): Promise<T> => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; try { return await f(); } finally { console.log = l; console.error = e; } };

function fixture(extraArms: Record<string, unknown> = {}, tasks?: unknown[]) {
  const root = mkdtempSync(join(tmpdir(), "bench-"));
  const proj = join(root, "project"); mkdirSync(proj);
  sh(proj, "init", "-q", "-b", "main"); writeFileSync(join(proj, "package.json"), '{"name":"p","scripts":{"test":"echo ok"}}\n'); writeFileSync(join(proj, "base.txt"), "base\n");
  mkdirSync(join(proj, "blueprint", ".state"), { recursive: true });                                      // the standard Team Mode baseline (Blueprint >= 1.12, pull-request landing)
  writeFileSync(join(proj, "blueprint", "config.json"), '{"schemaVersion":1,"git":{"landing":"pull-request"}}\n'); writeFileSync(join(proj, "blueprint", ".state", "manifest.json"), '{"version":"1.17.0"}\n');
  sh(proj, "add", "-A"); sh(proj, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  const wrapper = join(root, "claude"); writeFileSync(wrapper, `#!/bin/sh\nexec node "${FAKE}" "$@"\n`); chmodSync(wrapper, 0o755);
  const suite = {
    name: "test-suite", project: { path: proj, ref: "main", verify: "test -f package.json" },
    tasks: tasks ?? [{ id: "t1", title: "Develop the header", size: "small", buildPlanIds: ["1"], acceptance: ["test -f feature.txt"] }],
    arms: { esspi: { pluginDir: PLUGIN }, ...extraArms },
    limits: { maxBudgetUsdPerCall: 3, maxBudgetUsdPerTask: 5, maxContinues: 2, maxTurnsPerCall: 20, maxCallsPerTask: 8 },
    allowedTools: ["Bash(esspi *)"],
  };
  const file = join(root, "suite.json"); writeFileSync(file, JSON.stringify(suite));
  return { root, file, wrapper, out: join(root, "out"), proj };
}
const results = (out: string): RunResult[] => readdirSync(out).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(out, f), "utf8")) as RunResult);

test("SAFETY: nothing real runs without --yes-spend; --dry-run prints the hard spend cap and touches nothing", async () => {
  const f = fixture();
  assert.equal(await quiet(() => main(["--suite", f.file, "--arms", "esspi", "--out", f.out])), 2);
  assert.ok(!existsSync(f.out));
  assert.equal(await quiet(() => main(["--suite", f.file, "--arms", "esspi", "--out", f.out, "--dry-run", "--yes-spend"])), 0);
  assert.ok(!existsSync(f.out));
  const p = plan(loadSuite(f.file), ["esspi", "isaac"], "single", 3);
  assert.equal(p.maxUsd, 2 * 3 * 1 * 5); assert.match(p.lines.join("\n"), /hard cap, not an estimate/);
});

test("suite validation rejects missing verify command / limits / plugin dirs", () => {
  const f = fixture({ isaac: { pluginDir: "/nonexistent" } });
  assert.throws(() => loadSuite(f.file), /arms\.isaac\.pluginDir not found/);
  const bad = JSON.parse(readFileSync(f.file, "utf8")); delete bad.project.verify; writeFileSync(f.file, JSON.stringify(bad));
  assert.throws(() => loadSuite(f.file), /verify/);
});

test("claude JSON parsing: tokens/cost come from the CLI's own report (shape captured from a real `claude -p` run), summed over ALL models", () => {
  const real = { type: "result", session_id: "22ff4227-3b3e-4d83-9272-d96dd0a4abc7", total_cost_usd: 0.06594099999999999, duration_ms: 1462, duration_api_ms: 1967, num_turns: 1, is_error: false, result: "pong",
    usage: { input_tokens: 2, cache_creation_input_tokens: 15863, cache_read_input_tokens: 23201, output_tokens: 4 },
    modelUsage: { "claude-haiku-5-5": { inputTokens: 1174, outputTokens: 15, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }, "claude-sonnet-5-5": { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 23201, cacheCreationInputTokens: 15863 } } };
  const c = parseResult(JSON.stringify(real), "p");
  assert.deepEqual(c.tokens, { input: 1176, output: 19, cacheRead: 23201, cacheCreate: 15863 });
  assert.equal(c.costUsd, 0.06594099999999999); assert.equal(c.apiMs, 1967); assert.equal(Object.keys(c.byModel).length, 2);
  assert.equal(parseResult(JSON.stringify([{ type: "system" }, real]), "p").sessionId, real.session_id);
  assert.throws(() => parseResult("not json", "p"));
  assert.throws(() => parseResult(JSON.stringify({ type: "result" }), "p"), /session_id/);
});

test("ESSPI arm end to end (simulated claude): scripted approval, endpoint reached, harness-measured quality, summed real accounting, SIMULATED banner", async () => {
  const f = fixture(); process.env.ESSPI_BENCH_CLAUDE_BIN = f.wrapper;
  assert.equal(await quiet(() => main(["--suite", f.file, "--arms", "esspi", "--out", f.out])), 0);
  const [r] = results(f.out) as [RunResult];
  assert.equal(r.endpointReached, true); assert.equal(r.outcome, "ENDPOINT"); assert.equal(r.simulated, true);
  assert.equal(r.calls, 2);                                                                         // team start + one scripted approval
  assert.equal(r.scriptedReplies, 1); assert.equal(r.continues, 0);
  assert.equal(r.costUsd, 1.0); assert.deepEqual(r.tokens, { input: 220, output: 410, cacheRead: 2000, cacheCreate: 1000 });
  assert.equal(r.approvalWaitSeconds, null);                                                        // never pretends to know human wait
  assert.equal(r.evaluation.verifyPassed, true); assert.equal(r.evaluation.acceptancePassed, true); assert.equal(r.evaluation.regression, false);
  assert.equal(r.evaluation.filesChanged, 1);
  const am = (r.armMetrics as Array<{ approvals: Record<string, number>; verification: { passed: boolean } }>)[0]!;
  assert.equal(am.approvals["plan:approve"], 1); assert.equal(am.verification.passed, true);        // ESSPI's own timeline/approval record
  const md = readFileSync(join(f.out, "REPORT.md"), "utf8");
  assert.match(md, /SIMULATED RUN.*NOT measurements/s); assert.match(md, /n\/a/); assert.match(md, /fewer than 3 repeats/);
});

test("quality is judged by the harness, not the arm: a fake 'success' whose code fails the acceptance check is reported as FAIL", async () => {
  const f = fixture({}, [{ id: "t1", title: "Develop the header", size: "small", acceptance: ["test -f does-not-exist.txt"] }]); process.env.ESSPI_BENCH_CLAUDE_BIN = f.wrapper;
  await quiet(() => main(["--suite", f.file, "--arms", "esspi", "--out", f.out]));
  const [r] = results(f.out) as [RunResult];
  assert.equal(r.endpointReached, true); assert.equal(r.evaluation.acceptancePassed, false);
  assert.match(readFileSync(join(f.out, "REPORT.md"), "utf8"), /FAIL/);
});

test("stalled runs and budget overruns stop, are recorded as such, and are listed (not hidden) in the report", async () => {
  const f = fixture(); process.env.ESSPI_BENCH_CLAUDE_BIN = f.wrapper; process.env.FAKE_MODE = "stall";
  await quiet(() => main(["--suite", f.file, "--arms", "esspi", "--out", f.out]));
  const [r] = results(f.out) as [RunResult];
  assert.equal(r.endpointReached, false); assert.match(r.outcome, /^STALLED/); assert.equal(r.continues, 3);
  assert.match(readFileSync(join(f.out, "REPORT.md"), "utf8"), /did NOT reach the endpoint/);
  const g = fixture(); process.env.ESSPI_BENCH_CLAUDE_BIN = g.wrapper; delete process.env.FAKE_MODE; process.env.FAKE_COST = "3";
  await quiet(() => main(["--suite", g.file, "--arms", "esspi", "--out", g.out]));
  assert.equal((results(g.out)[0] as RunResult).outcome, "BUDGET");
});

test("parallel mode: two teams run concurrently in ONE repository, each reaches the endpoint with its own result", async () => {
  const f = fixture({}, [{ id: "header", title: "Develop the header", size: "small", acceptance: ["test -f feature.txt"] }, { id: "footer", title: "Develop the footer", size: "small", acceptance: ["test -f feature.txt"] }]);
  process.env.ESSPI_BENCH_CLAUDE_BIN = f.wrapper;
  await quiet(() => main(["--suite", f.file, "--arms", "esspi", "--mode", "parallel", "--out", f.out]));
  const rs = results(f.out);
  assert.equal(rs.length, 2); assert.ok(rs.every((r) => r.mode === "parallel" && r.endpointReached));
  assert.deepEqual(rs.map((r) => r.taskId).sort(), ["footer", "header"]);
});

test("Isaac arm: refuses to run unvalidated without an explicit flag; when run, reads his stages, and STOPS (never guesses) on an unreadable status", async () => {
  const state = mkdtempSync(join(tmpdir(), "isaac-state-")); process.env.FAKE_ISAAC_STATE = state;
  const plug = mkdtempSync(join(tmpdir(), "isaac-plug-")); mkdirSync(join(plug, "bin"));
  writeFileSync(join(plug, "bin", "ai-dev-orch"), `#!/usr/bin/env node\nconsole.log("feature 1  " + require("node:fs").readFileSync("${state}/stage", "utf8") + "  Develop the header");\n`); chmodSync(join(plug, "bin", "ai-dev-orch"), 0o755);
  const f = fixture({ isaac: { pluginDir: plug } }); process.env.ESSPI_BENCH_CLAUDE_BIN = f.wrapper;
  const real = delete process.env.ESSPI_BENCH_CLAUDE_BIN;                                       // unset => not simulated => safeguards apply
  assert.equal(await quiet(() => main(["--suite", f.file, "--arms", "isaac", "--out", f.out, "--yes-spend"])), 2);
  assert.ok(real);
  process.env.ESSPI_BENCH_CLAUDE_BIN = f.wrapper;
  // the Isaac fake needs no esspi plugin, so make the fake behave as Isaac by pointing at the Isaac plugin dir
  await quiet(() => main(["--suite", f.file, "--arms", "isaac", "--out", f.out]));
  const [ok] = results(f.out) as [RunResult];
  assert.equal(ok.outcome, "ENDPOINT"); assert.equal(ok.scriptedReplies, 1); assert.ok(ok.notes.some((n) => /unvalidated/.test(n)));
  const g = fixture({ isaac: { pluginDir: plug } }); process.env.FAKE_MODE = "unreadable";
  await quiet(() => main(["--suite", g.file, "--arms", "isaac", "--out", g.out]));
  assert.equal((results(g.out)[0] as RunResult).outcome, "STALLED:status-unreadable");
});

test("report: shows n/a for unmeasured values; a cost ratio appears only when BOTH arms reached the endpoint with real costs", () => {
  const dir = mkdtempSync(join(tmpdir(), "rep-"));
  const base = (arm: "esspi" | "isaac", cost: number | null, ok = true): RunResult => ({
    schema: 1, simulated: false, suite: "s", arm, taskId: "t1", mode: "single", repeat: 1, endpointReached: ok, outcome: ok ? "ENDPOINT" : "STALLED", wallSeconds: 100, apiSeconds: null, calls: 3, claudeCalls: [],
    tokens: { input: 10, output: 20, cacheRead: 30, cacheCreate: 40 }, costUsd: cost, byModel: {}, scriptedReplies: 1, continues: 0, approvalWaitSeconds: null, armMetrics: null,
    evaluation: { codeDir: "x", verifyPassed: true, verifyTail: "", baselineVerifyPassed: true, regression: false, acceptance: [], acceptancePassed: null, filesChanged: 2, insertions: 5, deletions: 1 }, notes: [], startedAt: "", endedAt: "" });
  let md = buildReport(dir, [base("esspi", 2), base("isaac", 4)]);
  assert.match(md, /esspi ÷ isaac \| n \(esspi \/ isaac\)/); assert.match(md, /0\.50x/); assert.doesNotMatch(md, /SIMULATED/);
  md = buildReport(dir, [base("esspi", 2), base("isaac", null)]);  assert.doesNotMatch(md, /esspi ÷ isaac/);       // missing cost => no ratio
  md = buildReport(dir, [base("esspi", 2), base("isaac", 4, false)]); assert.doesNotMatch(md, /esspi ÷ isaac/);     // one arm failed => no ratio
  assert.match(md, /Runs that did NOT reach the endpoint/); assert.match(md, /n\/a/);
  assert.doesNotMatch(md, /winner|saves|savings of/i);
});

test("preview resource sampling measures the whole process group (and returns null when it is gone)", async () => {
  const { spawn } = await import("node:child_process");
  const { measureGroup, sampleGroup } = await import("../bench/preview-resources.ts");
  const p = spawn("sh", ["-c", "sleep 30 & sleep 30"], { detached: true, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300));
  try {
    const one = sampleGroup(p.pid!)!;
    assert.ok(one.processes >= 2 && one.rssMb > 0);
    const s = measureGroup(p.pid!, 1, 200)!;
    assert.ok(s.samples >= 2 && s.rssMbMax >= s.rssMbMin && s.processesMax >= 2);
  } finally { process.kill(-p.pid!, "SIGKILL"); }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(sampleGroup(p.pid!), null);
});
