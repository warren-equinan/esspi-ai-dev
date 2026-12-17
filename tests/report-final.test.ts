// Beta.13, improvement 8: `esspi report teamN --final` reads the CURRENT final report of ONE team's task (evidence, findings with details, "What your approval does"), redacted,
// read-only, never another team's, never a raw state file. `esspi report` itself is unchanged (it prints the status lines and the report file path).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, reportPrepare, setProviderOverride, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { BIN, commitIn, fakeProvider, makeFixture } from "./helpers.ts";

const TOKEN = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

function boot() {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  setProviderOverride(fakeProvider());
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  return { f, store, t1, t2, run };
}
function toReport(h: ReturnType<typeof boot>) {
  const { store, t1 } = h;
  writeFileSync(join(t1.runDir, "plan.md"), "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, "1", join(t1.runDir, "plan.md"), ["header.tsx"]); assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  commitIn(t1.worktree, "header.tsx", "export const Header = 1;\n"); advance(store, "1", "VERIFYING");
  verifyRecord(store, "1", { checks: [{ name: "unit tests", required: true, status: "passed", evidence: "12 passed" }], findings: [{ severity: "P3", title: "Naming nit", files: ["header.tsx"], detail: `The constant could be clearer.\nSee also ${TOKEN}.` }] });
  writeFileSync(join(t1.runDir, "body.md"), "Adds the header.\n");
  reportPrepare(store, "1", { title: "Add header", bodyFile: join(t1.runDir, "body.md") });
}

test("--final prints the current report: evidence, findings WITH their detail, 'What your approval does', and redacts anything token-like", () => {
  const h = boot(); toReport(h);
  const r = h.run("report", "team1", "--final");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^Team 1 \(.+\) is WAITING_PR_CREATION_APPROVAL\. Final report, approval version [0-9a-f]{8}/);
  assert.match(r.stdout, /## What your approval does/);
  assert.match(r.stdout, /## Verification evidence\n- \[passed\] \(required\) unit tests — 12 passed/);
  assert.match(r.stdout, /## Open findings\n- P3 Naming nit \(header\.tsx\) — The constant could be clearer\. See also /);
  assert.doesNotMatch(r.stdout, new RegExp(TOKEN), "no token-like text"); assert.match(r.stdout, /<redacted-token>/);
  assert.doesNotMatch(r.stdout, new RegExp(h.f.stateHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "no path of ESSPI's private state");
  assert.match(r.stdout, /## PR description\nAdds the header\./);
});

test("the plain `esspi report` is unchanged (status lines and the report file path), and --final needs a team or task", () => {
  const h = boot(); toReport(h);
  const plain = h.run("report", "team1");
  assert.equal(plain.status, 0); assert.match(plain.stdout, /report: .*report\.[0-9a-f]{8}\.md/); assert.doesNotMatch(plain.stdout, /## What your approval does/);
  for (const scope of ["all", "history"]) { const r = h.run("report", scope, "--final"); assert.notEqual(r.status, 0, scope); assert.match(r.stderr + r.stdout, /Usage: esspi report team<N> --final/); }
  assert.notEqual(h.run("report", "--final").status, 0);
});

test("a team with no CURRENT report is told so (it never shows an older or another team's report)", () => {
  const h = boot(); toReport(h);
  const none = h.run("report", "team2", "--final");
  assert.equal(none.status, 0); assert.match(none.stdout, /^Team 2 .* has no CURRENT final report/); assert.doesNotMatch(none.stdout, /Add header/);
  h.store.mutate((s) => { s.tasks[h.t1.id]!.report = undefined; });                      // e.g. the approved version was invalidated
  const gone = h.run("report", "team1", "--final");
  assert.match(gone.stdout, /has no CURRENT final report: none was prepared yet, or the approved version was invalidated/);
});

test("a task-bound session reads only its own final report; the developer's own session may read any team's; the guard names the supported command", () => {
  const h = boot(); toReport(h);
  const bash = (cwd: string, command: string, role?: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd, ...(role ? { agent_type: role } : {}) });
  assert.equal(bash(h.t1.worktree, "esspi report team1 --final").decision, "allow");
  assert.equal(bash(h.t1.worktree, `esspi report ${h.t1.id} --final`).decision, "allow");
  const other = bash(h.t1.worktree, "esspi report team2 --final"); assert.equal(other.decision, "deny");
  assert.match((other as { reason: string }).reason, /a team may read only its own final report[\s\S]*Instead: run 'esspi report team1 --final'/);
  assert.equal(bash(h.t1.worktree, `esspi report ${h.t2.id} --final`).decision, "deny");
  assert.equal(bash(h.t1.worktree, "esspi report all --final").decision, "deny");
  assert.equal(bash(h.t2.worktree, "esspi report team2 --final").decision, "allow");
  assert.equal(bash(h.f.work, "esspi report team2 --final").decision, "allow", "the developer's unbound session");
  assert.equal(bash(h.t1.worktree, "esspi report team2").decision, "allow", "the existing status form is unchanged");
});
