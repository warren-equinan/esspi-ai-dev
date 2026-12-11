#!/usr/bin/env node
// TEST DOUBLE for the `claude` CLI as the headless conflict worker uses it. No model, no tokens. It answers the preflight questions (--version, --help, auth status,
// plugin list) and, for a `-p` run, does what a well-behaved agent would, driven by environment variables the test sets:
//   FAKE_LOG      file that receives one JSON line per run (argv, cwd, role, the lease token it was given, the first part of the prompt)
//   FAKE_RESOLVE  JSON {file: content}: what the Development Agent writes into the conflicted files
//   FAKE_MODE     ok | fail (exit 2) | slow (sleeps; used to prove exclusivity)
//   FAKE_HOOKS    on (default: the plugin's real session-start and guard hooks are run, as Claude Code does) | off (none run) | canary-only (only for the hook canary)
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("2.1.999 (Claude Code)"); process.exit(0); }
if (argv[0] === "--help") { console.log("--max-budget-usd --permission-mode --allowedTools --agent --output-format"); process.exit(0); }
if (argv[0] === "auth") { console.log(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_IN !== "0", authMethod: "claude.ai", subscriptionType: "enterprise", orgName: "Test Org" })); process.exit(0); }
if (argv[0] === "plugin") { console.log("Installed plugins:\n  esspi-ai-dev@esspi-marketplace\n    Status: ✔ enabled"); process.exit(0); }

const prompt = readFileSync(0, "utf8");
const role = argv.includes("--agent") ? argv[argv.indexOf("--agent") + 1] : "";
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ argv, cwd: process.cwd(), role, token: process.env.ESSPI_JOB_TOKEN, prompt: prompt.slice(0, 1500) })}\n`);
const mode = process.env.FAKE_MODE ?? "ok";
const pluginRoot = join(dirname(process.env.FAKE_ESSPI ?? "."), "..");
const hooksOn = (process.env.FAKE_HOOKS ?? "on") === "on" || ((process.env.FAKE_HOOKS) === "canary-only" && prompt.includes("esspi-hook-canary"));
/** Run one of the plugin's real hook scripts the way Claude Code does (JSON on stdin); returns true when the hook did not deny. */
const hook = (name, input) => {
  if (!hooksOn) return true;
  const r = spawnSync(process.execPath, [join(pluginRoot, "hooks", name), ], { cwd: process.cwd(), input: JSON.stringify({ cwd: process.cwd(), ...input }), encoding: "utf8", env: process.env });
  return !/"permissionDecision":"deny"/.test(r.stdout ?? "");
};
hook("session-start.mjs", { hook_event_name: "SessionStart" });
if (prompt.includes("esspi-hook-canary")) { hook("guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo esspi-hook-canary" } }); console.log(JSON.stringify({ type: "result", is_error: false, total_cost_usd: 0.004, num_turns: 2, result: "OK" })); process.exit(0); }
if (mode === "fail") process.exit(2);
if (mode === "slow") spawnSync(process.execPath, ["-e", "setTimeout(()=>{}, 4000)"]);
const esspi = (...a) => spawnSync(process.execPath, [process.env.FAKE_ESSPI, ...a], { cwd: process.cwd(), encoding: "utf8", env: process.env });
const team = /team (\d+)/.exec(prompt)?.[1] ?? "1";

if (role.endsWith("development") && prompt.includes("Resolve the conflict markers")) {
  for (const [f, c] of Object.entries(JSON.parse(process.env.FAKE_RESOLVE ?? "{}"))) { if (hook("guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(process.cwd(), f) } })) writeFileSync(join(process.cwd(), f), c); }
} else if (role.endsWith("development") && prompt.includes("conflict-proposal.md")) {
  const file = /(\S+conflict-proposal\.md)/.exec(prompt)[1];
  hook("guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file } });
  writeFileSync(file, "# Proposal\nKeep both sides: the target's header line first, then this branch's note. Risk: low. Tests: rerun unit tests.\n");
  esspi("conflict-propose", `team${team}`, file);
} else if (role.endsWith("verification")) {
  const file = /(\S+verification\.json)/.exec(prompt)[1];
  hook("guard.mjs", { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file } });
  writeFileSync(file, JSON.stringify({ checks: [{ name: "unit tests", required: true, status: "passed", evidence: "fake: 12 passed" }], findings: [] }));
  esspi("verify-record", `team${team}`, file);
}
console.log(JSON.stringify({ type: "result", is_error: false, total_cost_usd: 0.12, num_turns: 3, result: "done" }));
