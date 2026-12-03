// TEST DOUBLE for `claude -p --output-format json`. It performs the state changes a well-behaved ESSPI/Isaac session would,
// by calling the real esspi CLI / real hook scripts, so the benchmark harness can be tested without spending any tokens.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const a = process.argv.slice(2);
const val = (n) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined; };
const prompt = a.at(-1); const plug = val("--plugin-dir"); const cwd = process.cwd();
const bin = plug && existsSync(join(plug, "bin", "esspi")) ? join(plug, "bin", "esspi") : null;
const run = (...x) => spawnSync(process.execPath, [bin, ...x], { cwd, encoding: "utf8", env: process.env });
const mode = process.env.FAKE_MODE ?? "ok";

function esspiSession() {
  let m;
  if ((m = /^\/esspi-ai-dev:team (\d+) "(.*)"$/.exec(prompt))) {
    const [, n, title] = m; run("start", n, title);
    if (mode === "stall") return;
    const t = JSON.parse(run("status", "all", "--json", "--no-refresh").stdout).find((x) => x.team === n);
    writeFileSync(join(t.runDir, "plan.md"), `# Plan: ${title}\nWrite the feature test-first.\nAcceptance: file exists.`);
    run("plan-submit", `team${n}`, join(t.runDir, "plan.md"), "--files", `f${n}.txt`);
  } else if ((m = /^\/esspi-ai-dev:coordinator team(\d+) approve (\w+)$/.exec(prompt))) {
    const [, n, type] = m;
    spawnSync(process.execPath, [join(plug, "hooks", "approvals.mjs")], { input: JSON.stringify({ prompt, cwd }), encoding: "utf8", env: process.env });
    if (type !== "plan") return;
    const t = JSON.parse(run("status", "all", "--json", "--no-refresh").stdout).find((x) => x.team === n);
    writeFileSync(join(t.worktree, "feature.txt"), "built\n");
    spawnSync("git", ["-C", t.worktree, "add", "-A"]); spawnSync("git", ["-C", t.worktree, "-c", "user.email=f@f", "-c", "user.name=f", "commit", "-qm", "feat"]);
    run("advance", `team${n}`, "VERIFYING");
    const v = join(t.runDir, "verification.json");
    writeFileSync(v, JSON.stringify({ checks: [{ name: "unit tests", required: true, status: "passed", evidence: "fake" }], findings: [] }));
    run("verify-record", `team${n}`, v);
    writeFileSync(join(t.runDir, "body.md"), "Adds the feature.\n");
    run("report-prepare", `team${n}`, "--title", "Add feature", "--body-file", join(t.runDir, "body.md"));
  }
}
function isaacSession() {
  const f = join(process.env.FAKE_ISAAC_STATE, "stage");
  if (prompt === "/ai-dev:build") writeFileSync(f, mode === "unreadable" ? "???" : "spec-ready");
  else if (/^approve /.test(prompt)) writeFileSync(f, "land-pending");
}
if (bin) esspiSession(); else if (process.env.FAKE_ISAAC_STATE) isaacSession();

const cost = Number(process.env.FAKE_COST ?? 0.5);
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: val("--resume") ?? randomUUID(), total_cost_usd: cost, duration_ms: 1500, duration_api_ms: 1000, num_turns: 3, result: "ok",
  usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: { "claude-sonnet-5-5": { inputTokens: 100, outputTokens: 200, cacheReadInputTokens: 1000, cacheCreationInputTokens: 500 }, "claude-haiku-5-5": { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }));
