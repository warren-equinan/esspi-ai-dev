// Beta.13, improvement 5: a passed verification survives a change of the branch head ONLY when every changed file is recognized Blueprint bookkeeping, the code identity is the verified
// one and the verification record is intact. The report and the PR Creation Approval never survive. Everything else (code, dependencies, configuration, the Verify command, standards,
// requirements) means independent verification again.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, reportPrepare, reusableVerification, setProviderOverride, startTeam, syncTask, verifyRecord, BOOKKEEPING_ONLY } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { headSha } from "../plugins/esspi-ai-dev/engine/git.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { advanceOrigin, commitIn, fakeProvider, makeFixture } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };

function boot() {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Develop the header" });
  setProviderOverride(fakeProvider());
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["header.tsx"]); assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "header.tsx", "export const Header = 1;\n"); advance(store, "1", "VERIFYING");
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  reportPrepare(store, "1", { title: "Add header", bodyFile: join(t.runDir, "body.md") });
  return { f, store, t, task: () => store.task(t.id) };
}

test("bookkeeping-only target change: verification kept, report and PR approval invalidated, state PREPARING_FINAL_REPORT, and the sync result says why", () => {
  const h = boot();
  const verifiedAt = h.task().verification!.codeId;
  advanceOrigin(h.f, "blueprint/build-plan.md", "# Build Plan\n\n- [x] 3. **Other feature** - done\n", "another team completed");
  advanceOrigin(h.f, "blueprint/history/features/03-other-feature.md", "# Feature: Other\n", "its archive");
  const r = syncTask(h.store, "1");
  assert.equal(r.result, "SYNCED");
  assert.match(r.detail, /Only Blueprint bookkeeping changed \(blueprint\/build-plan\.md, blueprint\/history\/features\/03-other-feature\.md\).*KEPT.*PR Creation Approval is needed again/);
  const t = h.task();
  assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.sync.state, "UP_TO_DATE");
  assert.equal(t.verification?.passed, true); assert.equal(t.verification?.codeId, verifiedAt); assert.equal(t.verification?.headSha, headSha(t.worktree));
  assert.equal(t.report, undefined, "the report never survives");
  // the normal gates: a new report, then a NEW signed PR Creation Approval for the new version
  reportPrepare(h.store, "1", { title: "Add header", bodyFile: join(t.runDir, "body.md") });
  assert.equal(h.task().state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(recordDecision(h.store, { team: "1", type: "pr", decision: "approve" }).ok, true);
});

test("anything that is not recognized bookkeeping forces verification again: code, Blueprint configuration (the Verify command), standards, skills, AGENTS.md", () => {
  const cases: Array<[string, string, string]> = [
    ["code", "src/other.ts", "export const x = 1;\n"],
    ["Blueprint configuration (holds the Verify command and landing mode)", "blueprint/config.json", '{"git":{"landing":"pull-request"},"verify":"npm run other"}\n'],
    ["a development standard", "blueprint/context/standards.md", "# Standards\nUse tabs.\n"],
    ["a Blueprint skill", ".claude/skills/feature/SKILL.md", "changed skill\n"],
    ["agent instructions", "AGENTS.md", "# Agents\nnew rules\n"],
    ["a dependency manifest", "package.json", '{"dependencies":{"left-pad":"1.0.0"}}\n'],
    ["CI configuration", ".github/workflows/ci.yml", "name: ci\n"],
  ];
  for (const [what, file, content] of cases) {
    const h = boot();
    advanceOrigin(h.f, file, content, `target: ${what}`);
    const r = syncTask(h.store, "1");
    assert.equal(r.result, "SYNCED", what);
    assert.match(r.detail, /Re-verification is required and publishing approval was invalidated/, what);
    const t = h.task();
    assert.equal(t.state, "VERIFYING", what); assert.equal(t.verification, undefined, what); assert.equal(t.report, undefined, what); assert.equal(t.sync.state, "VERIFYING", what);
  }
});

test("a mix of bookkeeping and one other file is NOT reusable: the closed list is all-or-nothing", () => {
  const h = boot();
  advanceOrigin(h.f, "blueprint/build-plan.md", "# Build Plan\n\n- [x] 3. **Other** - done\n", "plan");
  advanceOrigin(h.f, "blueprint/context/standards.md", "# Standards\n", "standard");
  syncTask(h.store, "1");
  assert.equal(h.task().state, "VERIFYING"); assert.equal(h.task().verification, undefined);
  assert.ok(BOOKKEEPING_ONLY.every((r) => !r.test("blueprint/config.json") && !r.test("blueprint/context/standards.md") && !r.test("blueprint/context/current-feature.md")));
});

test("a tampered or missing verification record is never reused, even for a bookkeeping-only change", () => {
  const h = boot();
  const dir = join(h.store.ctx.stateDir, "tasks", h.t.id);
  const rec = readdirSync(dir).find((f) => /^verification\.\d+\.json$/.test(f))!;
  const j = JSON.parse(readFileSync(join(dir, rec), "utf8")); j.checks[0].evidence = "edited afterwards"; writeFileSync(join(dir, rec), JSON.stringify(j));
  const before = headSha(h.t.worktree);
  advanceOrigin(h.f, "blueprint/build-plan.md", "# Build Plan\n\n- [x] 3. **Other** - done\n", "plan");
  syncTask(h.store, "1");
  assert.equal(h.task().state, "VERIFYING"); assert.equal(h.task().verification, undefined);
  const r = reusableVerification(h.store, h.task(), before);
  assert.equal(r.ok, false); assert.match(r.ok ? "" : r.why, /no intact passed verification/);
});

test("code changed in the worktree itself (same heads or not) is not reusable: the identity must be the verified one", () => {
  const h = boot();
  const before = headSha(h.t.worktree);
  commitIn(h.t.worktree, "header.tsx", "export const Header = 2;\n", "changed after verification");
  const r = reusableVerification(h.store, h.task(), before);
  assert.equal(r.ok, false);
});

test("a published task (WAITING_CI) goes back to the report with a kept verification, but never without one", () => {
  const h = boot();
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "WAITING_CI"; });
  advanceOrigin(h.f, "blueprint/build-plan.md", "# Build Plan\n\n- [x] 3. **Other** - done\n", "plan");
  assert.equal(syncTask(h.store, "1").result, "SYNCED");
  assert.equal(h.task().state, "PREPARING_FINAL_REPORT"); assert.equal(h.task().verification?.passed, true);
  for (const from of ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"] as const) {
    assert.throws(() => h.store.mutate((s) => { const t = s.tasks[h.t.id]!; t.state = from; t.verification = undefined; transition(s, t, "PREPARING_FINAL_REPORT", { store: h.store }); }), (e: Error & { code?: string }) => e.code === "GATE_VERIFICATION", from);
  }
});
