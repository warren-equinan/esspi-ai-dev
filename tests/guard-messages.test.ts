// Beta.13, improvement 4: guard refusals say what was blocked and by which rule, the task's state, why, the supported alternative and (only where one exists) the exact approval command.
// They never name a command that does not exist, never hint at a way around the rule, and never carry a secret.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { refusal, situationOf } from "../plugins/esspi-ai-dev/engine/guardmsg.ts";
import { commitIn, makeFixture } from "./helpers.ts";

const reason = (v: { decision: string; reason?: string }): string => { assert.equal(v.decision, "deny"); return (v as { reason: string }).reason; };

function boot() {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  const plan = join(t.runDir, "plan.md"); writeFileSync(plan, "# Plan\nBuild the header test-first.\nAcceptance: renders nav.");
  const edit = () => decide({ tool_name: "Write", tool_input: { file_path: join(t.worktree, "header.tsx") }, cwd: t.worktree });
  const bash = (command: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd: t.worktree });
  return { f, store, t, plan, edit, bash };
}

test("an edit while the plan is waiting for approval names the rule, the state, the reason, what to do, and the real approval command", () => {
  const { store, t, plan, edit } = boot();
  planSubmit(store, "1", plan, ["header.tsx"]);
  const r = reason(edit());
  assert.match(r, /Blocked: this edit \(rule: code is edited only in DEVELOPING and REVISING/);
  assert.match(r, /Task state: WAITING_PLAN_APPROVAL\./);
  assert.match(r, /Why: the plan is waiting for the developer's Plan Approval\./);
  assert.match(r, /Instead: wait;/);
  assert.match(r, /Approval: the developer types \/esspi-ai-dev:coordinator team1 approve plan\./);
  assert.doesNotMatch(r, /no approved plan to implement/);
  void t;
});

test("while the task is VERIFYING the message says so (the old text claimed there was no approved plan) and offers no approval command", () => {
  const { store, t, plan, edit, bash } = boot();
  planSubmit(store, "1", plan, ["header.tsx"]); recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  commitIn(t.worktree, "header.tsx", "export const H = 1;\n");
  advance(store, "1", "VERIFYING");
  for (const r of [reason(edit()), reason(bash("echo x > header.tsx"))]) {
    assert.match(r, /Task state: VERIFYING\./);
    assert.match(r, /independent verification is running and the verified code is frozen/);
    assert.match(r, /Instead: record the result with 'esspi verify-record'/);
    assert.doesNotMatch(r, /Approval:/, "VERIFYING has no approval command, so none is named");
    assert.doesNotMatch(r, /no approved plan/);
  }
});

test("operations that have NO approval command no longer say 'needs approval': they say there is none, and give the supported alternative", () => {
  const { bash } = boot();
  const cases: Array<[string, RegExp]> = [
    ["git remote set-url origin https://example.com/x.git", /changing a Git remote[\s\S]*There is no approval command for this/],
    ["git branch -D feature/x", /deleting, renaming or copying a branch[\s\S]*esspi cancel[\s\S]*There is no approval command/],
    ["git reset --hard HEAD~1", /git reset --hard[\s\S]*git checkout -- <file>[\s\S]*There is no approval command/],
    ["git clean -fd", /git clean -f[\s\S]*remove the specific file you created[\s\S]*There is no approval command/],
    ["git config --global user.name x", /changing git configuration[\s\S]*There is no approval command/],
  ];
  for (const [cmd, re] of cases) {
    const r = reason(bash(cmd));
    assert.match(r, re, cmd);
    assert.doesNotMatch(r, /needs (developer )?approval/, cmd);
    assert.doesNotMatch(r, /Approval: the developer types/, cmd);
  }
});

test("installing dependencies before plan approval points at the plan, which is where the developer approves them", () => {
  const { bash } = boot();
  const r = reason(bash("npm install left-pad"));
  assert.match(r, /installing dependencies/); assert.match(r, /plan-submit/); assert.match(r, /Task state: (INITIALIZING|ANALYZING|PLANNING)/);
});

test("a command naming an engine file says it is about naming a file in the shell, and points at Read and 'esspi' (a plain read used to be called 'run or imported')", () => {
  const { bash } = boot();
  const r = reason(bash("cat plugins/esspi-ai-dev/engine/cli.ts"));
  assert.match(r, /names one of ESSPI's engine files \(running, importing or reading it in the shell\)/);
  assert.match(r, /use the Read tool to read a file, or the 'esspi' command/);
  assert.match(r, /There is no approval command/);
});

test("a path refusal shows the offending word (shortened, with nothing credential-like) and a supported alternative", () => {
  const { bash } = boot();
  const r = reason(bash("cat ~/.config/gh/hosts.yml"));
  assert.match(r, /the word "[^"]*hosts\.yml" points into a credential store/);
  assert.match(r, /Instead: work with paths inside your own worktree/);
  const q = reason(bash("cat ~/.ssh/id_ed25519 ~/.config/gh/hosts.yml?token=abc123secret"));
  assert.doesNotMatch(q, /abc123secret/);
});

test("refusal(): fixed order, no approval line unless a command is given, and every state has a Situation that names only real commands", () => {
  assert.equal(refusal({ blocked: "X", rule: "R", state: "VERIFYING", team: "2" }), "Blocked: X (rule: R). Task state: VERIFYING. Why: independent verification is running and the verified code is frozen. Instead: record the result with 'esspi verify-record'; if it finds a problem ESSPI routes the task to the repair or revision step, and code may be changed there.");
  assert.match(refusal({ blocked: "X", rule: "R", state: "WAITING_PR_CREATION_APPROVAL", team: "2" }), /Approval: the developer types \/esspi-ai-dev:coordinator team2 approve pr\.$/);
  assert.match(refusal({ blocked: "X", rule: "R", state: "WAITING_REVISION_APPROVAL", team: "3" }), /team3 approve revisions\.$/);
  const REAL = /esspi (plan-submit|verify-record|revisions-submit|report-prepare|complete-record|complete-fail|status|cancel|recover|publish|setup-check)\b/g;
  const ALL = ["INITIALIZING", "ANALYZING", "PLANNING", "WAITING_PLAN_APPROVAL", "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "COMPLETING", "PUBLISHING", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "SOMETHING_ELSE"];
  for (const s of ALL) {
    const sit = situationOf(s, "1");
    const named = [...(sit.instead.match(/esspi [a-z-]+/g) ?? [])];
    for (const n of named) assert.match(n, new RegExp(REAL.source.replace("g", "")), `${s}: '${n}' must be a real command`);
    assert.doesNotMatch(sit.instead, /bypass|work around|workaround|disable|--force/i, `${s}: no hints at a way around the rule`);
  }
});
