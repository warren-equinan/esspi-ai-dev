// Preview feedback, minor / substantive / material routing, routine repair, history, and conflicts under Revision Approval.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import {
  advance, conflictPropose, feedbackRoute, openStore, planSubmit, publish, reportPrepare, revisionsSubmit, setProviderOverride, startTeam, syncComplete, syncTask, verifyRecord,
} from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { git } from "../plugins/esspi-ai-dev/engine/git.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, fakeProvider, hostedAs, makeFixture } from "./helpers.ts";

const PASS = { checks: [{ name: "acceptance criteria", required: true, status: "passed" as const, evidence: "ok" }], findings: [] };
const body = (t: Task): string => { const f = join(t.runDir, "body.md"); writeFileSync(f, "Adds the header.\n"); return f; };
const lines = (n: number, tag: string): string => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n") + "\n";

function boot(config?: object) {
  const f = makeFixture();
  const store = openStore(f.work);
  if (config) { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(config)); }
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["header.tsx"]);
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "header.tsx", "export const Header = 1;\n");
  advance(store, "1", "VERIFYING");
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  const report = reportPrepare(store, "1", { title: "Add header", bodyFile: body(t) });
  return { f, store, t, prov, report };
}
const state = (store: Store, t: Task) => store.task(t.id);
const allowed = (t: Task, file: string) => decide({ tool_name: "Write", tool_input: { file_path: join(t.worktree, file) }, cwd: t.worktree }).decision === "allow";

/** The developer types a change request, the orchestrator routes it as minor, the code changes, verification passes, a new report is prepared. */
function minorCycle(store: Store, t: Task, text: string, file: string, content: string): string {
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: text }).ok);
  feedbackRoute(store, "1", "minor");
  commitIn(t.worktree, file, content);
  advance(store, "1", "VERIFYING");
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  return reportPrepare(store, "1", { title: "Add header", bodyFile: body(t) }).hash;
}

test("minor feedback: no Revision Approval, no PR re-approval needed until the new report; old approval is dead; history is kept", () => {
  const { store, t, report } = boot();
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "approve" }).ok);              // approved once...
  assert.equal(state(store, t).state, "PUBLISHING");
  // ...but the developer changes their mind after looking at the preview instead of publishing: back at the report stage with a fresh request.
  store.mutate((s) => { s.tasks[t.id]!.state = "WAITING_PR_CREATION_APPROVAL"; });                    // (as if publish had not run yet)
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "Make the header title bold" }).ok);
  assert.equal(state(store, t).state, "PROPOSING_REVISIONS");
  assert.equal(state(store, t).feedback?.text, "Make the header title bold");
  const r = feedbackRoute(store, "1", "minor");
  assert.equal(r.state, "REVISING");
  assert.equal(state(store, t).autoRevision?.kind, "feedback");
  assert.equal(state(store, t).report, undefined);                                                    // the earlier report/approval can no longer match
  assert.equal(allowed(t, "header.tsx"), true);                                                       // a planned file, writable now
  commitIn(t.worktree, "header.tsx", "export const Header = 'bold';\n");
  advance(store, "1", "VERIFYING");
  assert.equal(state(store, t).retries, 0);                                                           // developer cycles never use the autonomous repair budget
  assert.equal(state(store, t).autoRevision, undefined);
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  const r2 = reportPrepare(store, "1", { title: "Add header", bodyFile: body(t) });
  assert.notEqual(r2.hash, report.hash);                                                              // a new version to approve
  assert.equal(state(store, t).state, "WAITING_PR_CREATION_APPROVAL");
  assert.throws(() => publish(store, "1"), /Approval|approval/);                                      // the OLD approval does not carry over
  const log = state(store, t).revisionLog!;
  assert.equal(log.length, 1); assert.equal(log[0]!.class, "minor"); assert.equal(log[0]!.feedback, "Make the header title bold"); assert.deepEqual(log[0]!.files, ["header.tsx"]);
  assert.equal(state(store, t).verificationLog!.length, 2);                                           // every verification is kept
  const text = readFileSync(state(store, t).report!.file, "utf8");
  assert.match(text, /Revision history/); assert.match(text, /minor \(feedback\).*Make the header title bold/);
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "approve" }).ok);
  assert.equal(publish(store, "1").created, true);
});

test("a minor change can only be opened by the developer's own signed request; forged, stale or missing requests are refused", () => {
  const { store, t } = boot();
  assert.throws(() => feedbackRoute(store, "1", "minor"), /Routing change requests is not allowed/);   // nothing was typed: wrong state
  recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "x" });
  // forge a record: same shape, an approval id that was never signed by the hook
  store.mutate((s) => { s.tasks[t.id]!.feedback = { ...s.tasks[t.id]!.feedback!, approvalId: "A-forged" }; });
  assert.throws(() => feedbackRoute(store, "1", "minor"), /could not be verified/);
  // tamper with a REAL record's signature
  const fresh = boot();
  recordDecision(fresh.store, { team: "1", type: "pr", decision: "revise", feedback: "make it blue" });
  fresh.store.mutate((s) => { const a = s.approvals[s.approvals.length - 1]!; a.feedback = "make it red and rewrite auth"; });
  assert.throws(() => feedbackRoute(fresh.store, "1", "minor"), /could not be verified/);
  // verification that fails (not routine) sends a task to PROPOSING_REVISIONS without any developer request: minor is not available
  const v = boot();
  v.store.mutate((s) => { s.tasks[v.t.id]!.state = "VERIFYING"; });
  verifyRecord(v.store, "1", { checks: [{ name: "acceptance criteria", required: true, status: "failed" }], findings: [] });
  assert.equal(state(v.store, v.t).state, "PROPOSING_REVISIONS");
  assert.throws(() => feedbackRoute(v.store, "1", "minor"), /no unrouted change request typed by the developer/);
});

test("scope, dependency, config and security paths are never part of a minor change: denied when written and refused when measured", () => {
  const { store, t } = boot();
  recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "tweak" });
  feedbackRoute(store, "1", "minor");
  assert.equal(allowed(t, "header.tsx"), true);
  assert.equal(allowed(t, "header.test.tsx"), true);                                                  // tests for the change are fine
  assert.equal(allowed(t, "package.json"), false);                                                    // dependency manifest
  assert.equal(allowed(t, "package-lock.json"), false);
  assert.equal(allowed(t, ".github/workflows/ci.yml"), false);                                        // CI
  assert.equal(allowed(t, "next.config.js"), false);                                                  // build config
  assert.equal(allowed(t, "src/auth/login.ts"), false);                                               // security-sensitive
  assert.equal(allowed(t, "src/payments/charge.ts"), false);
  assert.equal(allowed(t, "other-feature.tsx"), false);                                               // outside the approved plan
  const why = decide({ tool_name: "Write", tool_input: { file_path: join(t.worktree, "package.json") }, cwd: t.worktree });
  assert.match(JSON.stringify(why), /feedback-route/);
  // A shell or another tool could still write there: the engine measures the cycle and refuses to accept it.
  commitIn(t.worktree, "package.json", '{"name":"t","scripts":{"test":"echo ok"},"dependencies":{"left-pad":"1.0.0"}}\n');
  assert.throws(() => advance(store, "1", "VERIFYING"), /cannot go ahead without Revision Approval.*dependency manifest/s);
  assert.equal(state(store, t).state, "REVISING");                                                    // nothing was accepted
});

test("size limits are configurable upper bounds, per cycle AND cumulative: a substantive change cannot be split into small ones", () => {
  const { store, t } = boot({ minorChange: { maxLines: 100, totalLines: 150 } });
  const base = Array.from({ length: 80 }, (_, i) => `export const a${i} = ${i};`);
  minorCycle(store, t, "add the nav constants", "header.tsx", base.join("\n") + "\n");              // 81 lines changed: within 100 and within 150 so far
  assert.equal(state(store, t).minor!.spentLines, 81);
  const edit = (from: number): string => base.map((l, i) => (i >= from && i < from + 20 ? l.replace("a", "b") : l)).join("\n") + "\n";
  minorCycle(store, t, "rename the first constants", "header.tsx", edit(0));                          // 40 more: 121 in total
  assert.equal(state(store, t).minor!.spentLines, 121);
  // A third small change would be fine on its own (40 lines) but not on top of the others: the request has to go through Revision Approval.
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "and rename the next ones" }).ok);
  feedbackRoute(store, "1", "minor");
  commitIn(t.worktree, "header.tsx", edit(0).split("\n").map((l, i) => (i >= 20 && i < 40 ? l.replace("a", "c") : l)).join("\n"));
  assert.throws(() => advance(store, "1", "VERIFYING"), /cumulative limit 150/);
  // per-cycle limit, separately: one change of 200 lines is refused even with plenty of budget (config raised for the cumulative side only)
  const big = boot({ minorChange: { maxLines: 100, totalLines: 1000, totalFiles: 50 } });
  recordDecision(big.store, { team: "1", type: "pr", decision: "revise", feedback: "rewrite everything" });
  feedbackRoute(big.store, "1", "minor");
  commitIn(big.t.worktree, "header.tsx", lines(200, "z"));
  assert.throws(() => advance(big.store, "1", "VERIFYING"), /per-cycle limit 100/);
  // ...and the numbers never override the other checks: a one-line change to a dependency file still needs approval with every limit at maximum
  const wide = boot({ minorChange: { maxFiles: 99, maxLines: 99999, totalFiles: 99, totalLines: 99999 } });
  recordDecision(wide.store, { team: "1", type: "pr", decision: "revise", feedback: "add a package" });
  feedbackRoute(wide.store, "1", "minor");
  commitIn(wide.t.worktree, "package.json", '{"name":"t","scripts":{"test":"echo ok"},"dependencies":{"x":"1.0.0"}}\n');
  assert.throws(() => advance(wide.store, "1", "VERIFYING"), /dependency manifest/);
  assert.equal(allowed(wide.t, "src/auth/session.ts"), false);
});

test("an over-limit minor cycle is escalated IN PLACE: the exact code goes to the developer as a revision proposal, and only their approval continues", () => {
  const { store, t } = boot({ minorChange: { maxLines: 20 } });
  recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "rework the header" });
  feedbackRoute(store, "1", "minor");
  commitIn(t.worktree, "header.tsx", lines(60, "h"));
  assert.throws(() => advance(store, "1", "VERIFYING"), /per-cycle limit 20/);
  const r = feedbackRoute(store, "1", "substantive");
  assert.equal(r.state, "PROPOSING_REVISIONS"); assert.equal(state(store, t).autoRevision, undefined);
  writeFileSync(join(t.runDir, "rev.md"), "# Revisions\nRework the header: 60 lines in header.tsx, covered by the existing tests.");
  revisionsSubmit(store, "1", join(t.runDir, "rev.md"));
  assert.equal(state(store, t).state, "WAITING_REVISION_APPROVAL");
  assert.throws(() => advance(store, "1", "VERIFYING"), /Illegal transition/);                        // not without the developer
  assert.ok(recordDecision(store, { team: "1", type: "revisions", decision: "approve" }).ok);
  assert.equal(state(store, t).state, "REVISING");
  advance(store, "1", "VERIFYING");                                                                   // approved path: counted as an autonomous cycle, minor budget starts over
  assert.equal(state(store, t).retries, 1); assert.equal(state(store, t).minor, undefined);
  assert.equal(state(store, t).revisionLog!.at(-1)!.class, "substantive");
});

test("material change: back to planning, a NEW plan version, and nothing proceeds until the developer approves that plan", () => {
  const { store, t } = boot();
  recordDecision(store, { team: "1", type: "pr", decision: "revise", feedback: "Actually this should also show the user's name, change the acceptance criteria" });
  const r = feedbackRoute(store, "1", "material");
  assert.equal(r.state, "PLANNING");
  assert.match(state(store, t).planFeedback ?? "", /requirements or acceptance criteria/);
  assert.equal(state(store, t).report, undefined); assert.equal(state(store, t).verification, undefined);
  assert.equal(allowed(t, "header.tsx"), false);                                                      // no code edits while planning
  const before = state(store, t).plan!.hash;
  writeFileSync(join(t.runDir, "plan.md"), "# Plan v2\nShow the user's name too. Test-first.\nAcceptance: renders the name.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["header.tsx"]);
  assert.equal(state(store, t).state, "WAITING_PLAN_APPROVAL");
  assert.notEqual(state(store, t).plan!.hash, before);
  assert.equal(state(store, t).plan!.version, 2);
  assert.throws(() => advance(store, "1", "VERIFYING"), /Illegal transition|not allowed/i);
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  assert.equal(state(store, t).state, "DEVELOPING");
});

test("unlimited developer feedback cycles, but autonomous repair stays bounded", () => {
  const { store, t } = boot({ minorChange: { totalFiles: 99, totalLines: 99999 } });
  for (let i = 0; i < 5; i++) minorCycle(store, t, `change number ${i}`, "header.tsx", `export const Header = ${100 + i};\n`);
  assert.equal(state(store, t).feedbackCycles, 5);
  assert.equal(state(store, t).retries, 0);                                                           // five developer cycles did not touch the repair budget
  assert.equal(state(store, t).state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(state(store, t).revisionLog!.length, 5);
  assert.equal(state(store, t).revisionLog!.map((r) => r.feedback).join("|"), [0, 1, 2, 3, 4].map((i) => `change number ${i}`).join("|"));
  assert.equal(readFileSync(state(store, t).report!.file, "utf8").match(/^- #\d minor/gm)?.length, 5);   // and all five are in the report
});

test("routine failures (lint / format / type / unit tests) are repaired automatically, bounded; anything else needs the developer", () => {
  const { store, t } = boot();
  const lintFails = { checks: [{ name: "eslint", required: true, status: "failed" as const }], findings: [] };
  for (let i = 1; i <= 2; i++) {
    store.mutate((s) => { s.tasks[t.id]!.state = "VERIFYING"; });
    const r = verifyRecord(store, "1", lintFails);
    assert.equal(r.next, "REVISING"); assert.equal(r.routine, true);
    assert.equal(state(store, t).autoRevision?.kind, "routine");
    assert.equal(allowed(t, "header.tsx"), true); assert.equal(allowed(t, "package.json"), false);
    commitIn(t.worktree, "header.tsx", `export const Header = ${i + 10};\n`);
    advance(store, "1", "VERIFYING");
    assert.equal(state(store, t).retries, i);                                                         // each repair spends the autonomous budget
  }
  assert.equal(verifyRecord(store, "1", lintFails).next, "PROPOSING_REVISIONS");                      // budget used up: now it is the developer's decision
  for (const [name, status, extra] of [["acceptance criteria", "failed", []], ["security scan", "failed", []], ["unit", "skipped", []], ["unit", "failed", [{ severity: "P1", title: "bug" }]]] as const) {
    store.mutate((s) => { const x = s.tasks[t.id]!; x.state = "VERIFYING"; x.retries = 0; x.autoRevision = undefined; });
    const r = verifyRecord(store, "1", { checks: [{ name, required: true, status }], findings: [...extra] as never });
    assert.equal(r.next, "PROPOSING_REVISIONS", `${name}/${status} must not be auto-repaired`);
  }
});

test("a routine repair that strays outside the plan is refused like any other minor cycle", () => {
  const { store, t } = boot();
  store.mutate((s) => { s.tasks[t.id]!.state = "VERIFYING"; });
  verifyRecord(store, "1", { checks: [{ name: "typecheck", required: true, status: "failed" }], findings: [] });
  commitIn(t.worktree, "tsconfig.json", "{}\n");
  assert.throws(() => advance(store, "1", "VERIFYING"), /build, CI, tooling or environment configuration/);
});

test("PR approval is bound to the plan version: a new plan hash invalidates it even if the code were identical", () => {
  const { store, t } = boot();
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "approve" }).ok);
  store.mutate((s) => { s.tasks[t.id]!.plan!.hash = "f".repeat(64); });                                 // the approved plan/spec contract changed
  assert.throws(() => publish(store, "1"), /no longer current|plan, metadata or head changed/);
});

test("a conflict resolution is decided through Revision Approval (no separate approval type); the old wording still works", () => {
  const { f, store, t } = boot();
  advanceOrigin(f, "header.tsx", "export const Header = 'from main';\n");
  const out = syncTask(store, "1");
  assert.equal(out.result, "CONFLICT");
  writeFileSync(join(t.runDir, "c.md"), "# Resolution\nKeep both: take main's string and our export name.");
  conflictPropose(store, "1", join(t.runDir, "c.md"));
  assert.equal(state(store, t).state, "WAITING_REVISION_APPROVAL");
  assert.equal(state(store, t).revisions?.kind, "conflict");
  assert.ok(recordDecision(store, { team: "1", type: "revisions", decision: "approve" }).ok);        // the ordinary revision decision
  assert.equal(state(store, t).state, "REVISING"); assert.equal(state(store, t).sync.state, "SYNCING");
  git(t.worktree, ["merge", "--no-edit", "origin/main"]);
  writeFileSync(join(t.worktree, "header.tsx"), "export const Header = 'merged';\n");
  git(t.worktree, ["add", "-A"]); git(t.worktree, ["commit", "-q", "-m", "resolve"]);
  assert.equal(syncComplete(store, "1").result, "SYNCED");
  assert.equal(state(store, t).state, "VERIFYING");
  assert.equal(state(store, t).revisionLog!.at(-1)!.class, "conflict");
  // the legacy `approve conflicts` wording maps onto the same decision
  const g = boot();
  advanceOrigin(g.f, "header.tsx", "export const Header = 'from main';\n");
  syncTask(g.store, "1");
  writeFileSync(join(g.t.runDir, "c.md"), "# Resolution\nTake main's version fully, drop ours.");
  conflictPropose(g.store, "1", join(g.t.runDir, "c.md"));
  assert.ok(recordDecision(g.store, { team: "1", type: "conflicts", decision: "approve" }).ok);
  assert.equal(g.store.task(g.t.id).state, "REVISING");
  // revising or rejecting the proposal goes back through the same revision decisions
  const h = boot();
  advanceOrigin(h.f, "header.tsx", "export const Header = 'from main';\n");
  syncTask(h.store, "1");
  writeFileSync(join(h.t.runDir, "c.md"), "# Resolution\nTake ours.");
  conflictPropose(h.store, "1", join(h.t.runDir, "c.md"));
  assert.ok(recordDecision(h.store, { team: "1", type: "revisions", decision: "revise", feedback: "keep main's title" }).ok);
  assert.equal(h.store.task(h.t.id).sync.state, "CONFLICT"); assert.equal(h.store.task(h.t.id).state, "PROPOSING_REVISIONS");
});

// Found in the live Bitbucket test: after "approve revisions" the session ran `esspi sync`, which treated the REVISING task as busy and overwrote SYNCING with QUEUED. The Development
// Agent's merge was then refused ("Merging is done by 'esspi sync'") and `conflict-job begin` still said PROPOSED: the approved resolution could never be applied.
function approvedConflict() {
  const b = boot();
  advanceOrigin(b.f, "header.tsx", "export const Header = 'from main';\n");
  assert.equal(syncTask(b.store, "1").result, "CONFLICT");
  writeFileSync(join(b.t.runDir, "c.md"), "# Resolution\nKeep both: take main's string and our export name.");
  conflictPropose(b.store, "1", join(b.t.runDir, "c.md"));
  assert.ok(recordDecision(b.store, { team: "1", type: "revisions", decision: "approve" }).ok);
  return b;
}

test("a sync check never overwrites an approved conflict resolution that is under way", () => {
  const { store, t } = approvedConflict();
  assert.equal(state(store, t).sync.state, "SYNCING");
  const out = syncTask(store, "1");                                                                    // what the session did after the approval
  assert.equal(out.result, "DEFERRED"); assert.match(out.detail, /approved conflict resolution is in progress/);
  assert.equal(state(store, t).sync.state, "SYNCING");                                                 // still writable for the Development Agent
  git(t.worktree, ["merge", "--no-edit", "origin/main"]);                                              // conflicts, as expected
  writeFileSync(join(t.worktree, "header.tsx"), "export const Header = 'merged';\n");
  git(t.worktree, ["add", "-A"]); git(t.worktree, ["commit", "-q", "-m", "resolve"]);
  assert.equal(syncTask(store, "1").result, "DEFERRED");                                               // even once the branch contains the target it is not marked UP_TO_DATE
  assert.equal(state(store, t).sync.state, "SYNCING");
  assert.equal(syncComplete(store, "1").result, "SYNCED");
  assert.equal(state(store, t).state, "VERIFYING");
});

test("an approved resolution that an older sync had overwritten is restored from the signed approval, and only from it", () => {
  const { store, t, f } = approvedConflict();
  store.mutate((s) => { s.tasks[t.id]!.sync.state = "QUEUED"; });                                      // the state the live test was left in
  const out = syncTask(store, "1");
  assert.equal(out.result, "DEFERRED"); assert.equal(state(store, t).sync.state, "SYNCING");
  // no approval for THIS proposal: nothing is restored
  const g = approvedConflict();
  g.store.mutate((s) => { const x = s.tasks[g.t.id]!; x.sync.state = "QUEUED"; s.approvals = []; });
  syncTask(g.store, "1");
  assert.notEqual(g.store.task(g.t.id).sync.state, "SYNCING");
  // the target moved after the approval: the approval no longer applies
  const h = approvedConflict();
  advanceOrigin(h.f, "other.txt", "moved again\n");
  h.store.mutate((s) => { s.tasks[h.t.id]!.sync.state = "QUEUED"; });
  syncTask(h.store, "1");
  assert.notEqual(h.store.task(h.t.id).sync.state, "SYNCING");
  void f;
});
