import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import {
  advance, openStore, planSubmit, publish, reportPrepare, revisionsSubmit, setProviderOverride, startTeam, verifyRecord,
} from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, fakeProvider, makeFixture, sh, type Fixture } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };

function boot(team = "1") {
  const f = makeFixture();
  const store = openStore(f.work);
  const t = startTeam(store, { team, title: "Develop the header" });
  const prov = fakeProvider();
  setProviderOverride(prov);
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, t, prov };
}
function plan(store: Store, t: Task, team = t.team) {
  const file = join(t.runDir, "plan.md"); writeFileSync(file, "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, team, file, ["header.tsx"]);
  assert.ok(recordDecision(store, { team, type: "plan", decision: "approve" }).ok);
}
function build(store: Store, t: Task, content = "export const Header = 1;\n") {
  commitIn(t.worktree, "header.tsx", content);
  advance(store, t.team, "VERIFYING");
}
function toApproval(store: Store, t: Task) {
  plan(store, t); build(store, t);
  assert.equal(verifyRecord(store, t.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  return reportPrepare(store, t.team, { title: "Add header", bodyFile: join(t.runDir, "body.md") });
}

test("full path: plan approval -> TDD -> independent verification -> PR approval -> push + PR; NOT merged and never completed by us", () => {
  const { f, store, t, prov } = boot();
  const r = toApproval(store, t);
  assert.equal(store.task(t.id).state, "WAITING_PR_CREATION_APPROVAL");
  assert.throws(() => publish(store, "1"), /PR Creation Approval/);                          // no approval yet -> nothing pushed
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch), "");
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) }).ok);
  const out = publish(store, "1");
  assert.equal(out.created, true);
  assert.match(sh(f.work, "ls-remote", "--heads", "origin", t.branch), new RegExp(t.branch));  // pushed, not force-pushed
  assert.equal(prov.created.length, 1);
  assert.equal(prov.created[0]!.base, "main");
  const done = store.task(t.id);
  assert.equal(done.state, "WAITING_CI"); assert.equal(done.pr?.number, 7);
  // There is no way for an agent-facing verb to jump to a merge state or complete the task.
  assert.throws(() => advance(store, "1", "WAITING_HUMAN_MERGE" as never), /cannot move/);
  assert.throws(() => advance(store, "1", "COMPLETED" as never), /cannot move/);
});

test("PR Creation Approval is not Merge Approval: nothing in the engine can complete a task without provider-confirmed merge", () => {
  const { store, t } = boot();
  toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  publish(store, "1");
  return import("../plugins/esspi-ai-dev/engine/workflow.ts").then(({ transition }) => {
    assert.throws(() => store.mutate((s) => transition(s, s.tasks[t.id]!, "COMPLETED", { store })), /merged/);
  });
});

test("publish refuses when verification is missing, failed, or required checks were skipped/missing", () => {
  const { store, t } = boot();
  plan(store, t); build(store, t);
  const r = verifyRecord(store, "1", { checks: [{ name: "unit", required: true, status: "failed" }, { name: "lint", required: true, status: "missing" }], findings: [] });
  assert.equal(r.passed, false); assert.equal(r.next, "PROPOSING_REVISIONS");
  writeFileSync(join(t.runDir, "body.md"), "x");
  assert.throws(() => reportPrepare(store, "1", { title: "x", bodyFile: join(t.runDir, "body.md") }), /not allowed while|PREPARING/);
});

test("a skipped required check cannot be reported as passed; substantive findings force the revision gate even when checks pass", () => {
  const { store, t } = boot();
  plan(store, t); build(store, t);
  const r = verifyRecord(store, "1", { checks: [{ name: "unit", required: true, status: "skipped" }], findings: [] });
  assert.equal(r.passed, false);
  assert.equal(r.next, "PROPOSING_REVISIONS");
  assert.equal(store.task(t.id).verification?.passed, false);
});

test("substantive finding -> consolidated proposal -> approval -> revise -> re-verify; retry limit stops the loop", () => {
  const { store, t } = boot();
  plan(store, t); build(store, t);
  const v = verifyRecord(store, "1", { checks: PASS.checks, findings: [{ severity: "P1", title: "XSS in header search", files: ["header.tsx"] }] });
  assert.equal(v.next, "PROPOSING_REVISIONS");
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(t.worktree, "header.tsx") }, cwd: t.worktree }).decision, "deny"); // fixes need approval first
  writeFileSync(join(t.runDir, "rev.md"), "# Revisions\nEscape output in header search. Severity P1. Tests: add XSS test.");
  revisionsSubmit(store, "1", join(t.runDir, "rev.md"));
  assert.ok(recordDecision(store, { team: "1", type: "revisions", decision: "approve" }).ok);
  assert.equal(store.task(t.id).state, "REVISING");
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(t.worktree, "header.tsx") }, cwd: t.worktree }).decision, "allow");
  commitIn(t.worktree, "header.tsx", "export const Header = 2; // escaped\n");
  advance(store, "1", "VERIFYING");
  assert.equal(store.task(t.id).retries, 1);
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
});

test("bounded retries: after the limit the task FAILS and stops, preserving work", () => {
  const { store, t } = boot();
  plan(store, t); build(store, t);
  for (let i = 0; i < 3; i++) {
    verifyRecord(store, "1", { checks: [{ name: "acceptance criteria", required: true, status: "failed" }], findings: [] });   // not a routine check: always needs the developer
    writeFileSync(join(t.runDir, "rev.md"), `# Revisions ${i}\nFix failing unit test number ${i} in header.`);
    revisionsSubmit(store, "1", join(t.runDir, "rev.md"));
    recordDecision(store, { team: "1", type: "revisions", decision: "approve" });
    commitIn(t.worktree, "header.tsx", `export const Header = ${10 + i};\n`);
    advance(store, "1", "VERIFYING");
    if (store.task(t.id).state === "FAILED") break;
  }
  assert.equal(store.task(t.id).state, "FAILED");
  assert.match(store.task(t.id).blockedReason ?? "", /retry limit/);
});

test("approval goes stale when the TARGET moves: publish invalidates it, pushes nothing, and demands a new report", () => {
  const { f, store, t } = boot();
  const r = toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  advanceOrigin(f, "other.txt", "someone else merged\n");
  assert.throws(() => publish(store, "1"), /no longer current/);
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch), "");
  const after = store.task(t.id);
  assert.equal(after.state, "PREPARING_FINAL_REPORT"); assert.equal(after.report, undefined);
  void r;
});

test("approval goes stale when CODE changes after approval (even a local commit)", () => {
  const { f, store, t } = boot();
  toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  commitIn(t.worktree, "sneaky.ts", "export const x = 1;\n");
  assert.throws(() => publish(store, "1"), /no longer current/);
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch), "");
});

test("reject pr with no feedback pauses for clarification; revise pr returns to the revision loop and approvals are invalidated", () => {
  const { f, store, t } = boot();
  toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "Fix mobile header layout" });
  assert.equal(store.task(t.id).state, "PROPOSING_REVISIONS");
  assert.equal(store.task(t.id).revisionFeedback, "Fix mobile header layout");
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch), "");
  const b = boot("2");
  toApproval(b.store, b.t);
  const r = recordDecision(b.store, { team: "2", type: "pr", decision: "reject" });
  assert.ok(r.ok);
  assert.equal(b.store.task(b.t.id).state, "WAITING_PR_CREATION_APPROVAL");               // nothing moved, nothing pushed
  assert.match(b.store.task(b.t.id).clarification?.reason ?? "", /without saying what to change/);
  assert.match(r.message, /ask the developer what to change/);
  assert.throws(() => publish(b.store, "2"), /Approval|approval/i);
  assert.ok(recordDecision(b.store, { team: "2", type: "pr", decision: "revise", feedback: "Make the title bold" }).ok);   // the answer clears the clarification
  assert.equal(b.store.task(b.t.id).clarification, undefined);
  assert.equal(b.store.task(b.t.id).state, "PROPOSING_REVISIONS");
});

test("publish fails closed when GitHub auth is gone or the remote cannot be reached; no push happens", () => {
  const { f, store, t, prov } = boot();
  toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  prov.authOk = false;
  assert.throws(() => publish(store, "1"), /Not authenticated|not authenticated/);
  prov.authOk = true;
  sh(f.work, "remote", "set-url", "origin", join(f.root, "nonexistent.git"));
  assert.throws(() => publish(store, "1"), /Cannot verify/);
  assert.equal(store.task(t.id).state, "PUBLISHING");   // still approved; can retry once reachable
});

test("updating an existing PR: needs a fresh approval, pushes to the same branch, creates NO duplicate PR", () => {
  const { f, store, t, prov } = boot();
  toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  publish(store, "1");
  // CI feedback -> change request -> new code
  advance(store, "1", "VERIFYING");
  commitIn(t.worktree, "header.tsx", "export const Header = 'fixed';\n");
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header. Fixes CI.\n");
  reportPrepare(store, "1", { title: "Add header", bodyFile: join(t.runDir, "body.md") });
  assert.throws(() => publish(store, "1"), /PR Creation Approval/);                          // old approval does not carry over
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  const before = sh(f.work, "ls-remote", "origin", t.branch);
  const out = publish(store, "1");
  assert.equal(out.created, false);
  assert.equal(prov.created.length, 1);
  assert.notEqual(sh(f.work, "ls-remote", "origin", t.branch), before);
});

test("non-GitHub hosts are unsupported: remote publishing is blocked honestly while local work is unaffected", async () => {
  const { store, t } = boot();
  setProviderOverride(null);
  store.mutate((s) => { Object.assign(s.repo!, { provider: "unknown", host: "git.example.org" }); });
  toApproval(store, t);                                                   // plan, TDD, verification, report all still work
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  assert.throws(() => publish(store, "1"), /Only GitHub is supported/);
  assert.equal(store.task(t.id).state, "PUBLISHING");                     // nothing pushed, nothing lost
});

test("CI/review feedback goes back through the revision gate; cleanup after cancel never discards uncommitted work", async () => {
  const { requestChanges, cleanup, cancel } = await import("../plugins/esspi-ai-dev/engine/coordinator.ts");
  const { store, t } = boot();
  toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  publish(store, "1");
  assert.throws(() => requestChanges(store, "1", ""), /Say what/);
  requestChanges(store, "1", "CI failed: header snapshot test");
  assert.equal(store.task(t.id).state, "PROPOSING_REVISIONS");
  assert.equal(store.task(t.id).report, undefined);
  assert.throws(() => cleanup(store, t.id), /only COMPLETED or CANCELLED/);
  writeFileSync(join(t.worktree, "wip.txt"), "precious\n");
  cancel(store, "1");
  const kept = cleanup(store, t.id);
  assert.equal(kept.removed, false);
  assert.ok(existsSync(join(t.worktree, "wip.txt")));
  rmSync(join(t.worktree, "wip.txt"));
  assert.equal(cleanup(store, t.id).removed, true);
  assert.ok(!existsSync(t.worktree));
});
