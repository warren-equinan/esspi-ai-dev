// Spec contract protection: Blueprint progress is free; scope / requirements / acceptance changes need a fresh Plan Approval.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, reportPrepare, specCheck, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { contractDiff, parseContract } from "../plugins/esspi-ai-dev/engine/spec.ts";
import { commitIn, makeFixture, sh } from "./helpers.ts";

// A faithful copy of the structure of Blueprint's feature-spec-template.md, filled in.
const SPEC = `# Feature: Header

**From build-plan:** feature 1
**Build attempt:** 1
**Status:** not started
**Branch:** \`feature/header\`

## Goal

A responsive header with navigation.

## In scope

- Responsive nav with 5 links.

## Out of scope

- The footer.

## Build loop

Build one small step at a time.

## Build steps

- [ ] **Step 1 - Nav** - build the nav. *Done when:* nav renders 5 links.

## Files / areas

- components/Header.tsx

## Data / contracts

- none yet

## Testing

- unit test for the nav links.

## Notes for the AI

(none)
`;
const PASS = { checks: [{ name: "unit", required: true, status: "passed" as const }], findings: [] };
const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");

function boot(spec: string | null = SPEC) {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  if (spec !== null) { mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t.worktree), spec.replaceAll("feature/header", t.branch)); }
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild the header test-first. Acceptance: nav renders 5 links.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["components/Header.tsx"]);
  recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  return { f, store, t, edit: (fn: (s: string) => string) => writeFileSync(specFile(t.worktree), fn(readFileSync(specFile(t.worktree), "utf8"))) };
}

test("parser: Blueprint's own progress edits never change the contract; scope, acceptance, new steps and unknown sections always do", () => {
  const base = parseContract(SPEC).hash;
  const same = [
    ["Status verified", SPEC.replace("**Status:** not started", "**Status:** verified")], ["Build attempt", SPEC.replace("**Build attempt:** 1", "**Build attempt:** 2")],
    ["step ticked", SPEC.replace("- [ ] **Step 1", "- [x] **Step 1")], ["notes", SPEC.replace("(none)", "stopped at step 1; resume from the nav test")],
    ["build-loop text", SPEC.replace("Build one small step at a time.", "Follow workflow.stepReview.")], ["re-wrapped whitespace", SPEC.replace("A responsive header with navigation.", "A  responsive\nheader with   navigation.")],
    ["branch renamed", SPEC.replace("feature/header", "feature/header-2")], ["CRLF line endings", SPEC.replace(/\n/g, "\r\n")],
  ] as const;
  for (const [n, md] of same) assert.equal(parseContract(md).hash, base, `${n} must not change the contract`);
  const changed = [
    ["In scope added", SPEC.replace("- Responsive nav with 5 links.", "- Responsive nav with 5 links.\n- A mega menu.")], ["Out of scope removed", SPEC.replace("- The footer.", "")],
    ["Done-when changed", SPEC.replace("5 links", "3 links")], ["new step", SPEC.replace("## Files / areas", "- [ ] **Step 2 - Search** - add search. *Done when:* works.\n\n## Files / areas")],
    ["step removed", SPEC.replace(/- \[ \] \*\*Step 1[^\n]*\n/, "")], ["files/areas", SPEC.replace("components/Header.tsx", "components/Header.tsx, package.json")], ["goal", SPEC.replace("responsive header", "sticky header")],
    ["data contract", SPEC.replace("- none yet", "- adds a Navigation schema")], ["testing", SPEC.replace("unit test for the nav links.", "no tests")], ["feature identity", SPEC.replace("feature 1", "feature 4")],
    ["unknown new section (fail closed)", SPEC + "\n## Review packet\n\nMust support RTL.\n"], ["section removed", SPEC.replace(/## Testing[\s\S]*?(?=## Notes)/, "")],
  ] as const;
  for (const [n, md] of changed) assert.notEqual(parseContract(md).hash, base, `${n} must change the contract`);
  assert.deepEqual(parseContract(SPEC + "\n## Review packet\n\nx\n").unclassified, ["review packet"]);
  assert.match(contractDiff(parseContract(SPEC).sections, parseContract(changed[0]![1]).sections), /section "in scope"[\s\S]*\+ - A mega menu\./);
});

test("progress during implementation is free: advance, verify-record and report-prepare all proceed and the spec file is never touched by ESSPI", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n");
  edit((s) => s.replace("**Status:** not started", "**Status:** verified").replace("- [ ] **Step 1", "- [x] **Step 1").replace("(none)", "all steps done"));
  const before = createHash("sha256").update(readFileSync(specFile(t.worktree))).digest("hex");
  advance(store, "1", "VERIFYING"); verifyRecord(store, "1", PASS);
  writeFileSync(join(t.runDir, "body.md"), "b"); sh(t.worktree, "add", "-A"); sh(t.worktree, "commit", "-q", "-m", "work");
  reportPrepare(store, "1", { title: "T", bodyFile: join(t.runDir, "body.md") });
  assert.equal(store.task(t.id).state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(createHash("sha256").update(readFileSync(specFile(t.worktree))).digest("hex"), before, "ESSPI is read-only with respect to Blueprint's spec");
  assert.equal(specCheck(store, store.task(t.id)).kind, "ok");
});

test("a scope or acceptance change returns the task to planning with the exact diff; code edits are blocked again and the old approval is dead", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n");
  edit((s) => s.replace("5 links", "3 links").replace("- The footer.", "- The footer.\n- Search."));
  assert.throws(() => advance(store, "1", "VERIFYING"), /SPEC|approved contract changed[\s\S]*3 links/);
  const task = store.task(t.id);
  assert.equal(task.state, "PLANNING"); assert.equal(task.verification, undefined);
  assert.match(task.planFeedback!, /Fresh Plan Approval needed[\s\S]*5 links[\s\S]*\+ .*3 links[\s\S]*\+ - Search\./);
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(t.worktree, "Header.tsx") }, cwd: t.worktree }).decision, "deny", "no implementation before the new approval");
  assert.match(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).message, /not waiting/, "the old approval cannot be reused");
  // the developer's fresh approval of the NEW contract brings it back
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["components/Header.tsx"]);
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  assert.equal(store.task(t.id).state, "DEVELOPING");
  advance(store, "1", "VERIFYING");                                                                            // the changed contract is now the approved one
  assert.equal(specCheck(store, store.task(t.id)).kind, "ok");
});

test("drift is caught at each enforcement point (verify-record, report-prepare), and the spec check command reports it", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n"); advance(store, "1", "VERIFYING");
  edit((s) => s.replace("*Done when:* nav renders 5 links.", "*Done when:* nav renders."));
  assert.equal(specCheck(store, store.task(t.id)).kind, "drift");
  assert.throws(() => verifyRecord(store, "1", PASS), /contract changed/);
  assert.equal(store.task(t.id).state, "PLANNING");
});

test("before AND after Blueprint's /complete: the archived spec (with its extra annotation sections) validates; a changed archive does not", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n");
  edit((s) => s.replace("**Status:** not started", "**Status:** verified").replace("- [ ] **Step 1", "- [x] **Step 1"));
  advance(store, "1", "VERIFYING"); verifyRecord(store, "1", PASS);                                              // checked while the spec is still active
  // /complete: archive the verified spec (+ Blueprint's annotation sections) and reset the active file to a stub
  const archivePath = join(t.worktree, "blueprint", "history", "features"); mkdirSync(archivePath, { recursive: true });
  writeFileSync(join(archivePath, "03-header.md"), readFileSync(specFile(t.worktree), "utf8") + "\n## Completion\n\nArchived by /complete. Commit abc.\n\n## Try guide\n\nOpen the page.\n");
  writeFileSync(specFile(t.worktree), "# No active feature\n\nRun /feature to start one.\n");
  sh(t.worktree, "add", "-A"); sh(t.worktree, "commit", "-q", "-m", "complete");
  assert.equal(specCheck(store, store.task(t.id)).kind, "ok");
  assert.deepEqual(specCheck(store, store.task(t.id)), { kind: "ok", via: "archive", archive: "blueprint/history/features/03-header.md" });
  writeFileSync(join(t.runDir, "body.md"), "b");
  reportPrepare(store, "1", { title: "T", bodyFile: join(t.runDir, "body.md") });                                  // validated via the archive after /complete
  assert.equal(store.task(t.id).state, "WAITING_PR_CREATION_APPROVAL");
  // an archive whose contract differs from what was approved is drift
  writeFileSync(join(archivePath, "03-header.md"), readFileSync(join(archivePath, "03-header.md"), "utf8").replace("5 links", "9 links"));
  assert.equal(specCheck(store, store.task(t.id)).kind, "drift");
});

test("fail closed: active spec deleted/reset and no matching archive => drift (never silently accepted)", () => {
  const { store, t } = boot();
  writeFileSync(specFile(t.worktree), "# No active feature\n");
  const st = specCheck(store, store.task(t.id));
  assert.equal(st.kind, "drift"); assert.match((st as { why: string }).why, /changed|missing/);
});

test("a task approved with NO Blueprint spec is reported as 'not protected' (honest), and unknown sections are listed for the developer", () => {
  const none = boot(null);
  assert.equal(specCheck(none.store, none.store.task(none.t.id)).kind, "not-protected");
  const odd = boot(SPEC + "\n## Review packet\n\nx\n");
  assert.deepEqual(odd.store.task(odd.t.id).plan!.specContract!.unclassified, ["review packet"]);
  assert.ok(readdirSync(join(odd.store.ctx.stateDir, "tasks", odd.t.id)).some((n) => n.startsWith("spec-contract.v")), "the approved contract is stored centrally for diffs");
});

test("isolation + concurrency: a spec change in team 1 never affects team 2; extra progress sections can be configured", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const forTeam = (t: { feature?: { id?: number } }, n: string) => SPEC.replace("Header", `Part ${n}`).replace("feature/header", `feature/part-${n}`).replace("feature 1", `feature ${t.feature!.id}`);   // the spec names the build-plan ID ESSPI reserved for the team
  const mk = (n: string) => { const t = startTeam(store, { team: n, title: `Part ${n}` }); mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t.worktree), forTeam(t, n)); writeFileSync(join(t.runDir, "plan.md"), `# Plan ${n}\nBuild part ${n} test-first. Acceptance: renders.`); planSubmit(store, n, join(t.runDir, "plan.md"), []); recordDecision(store, { team: n, type: "plan", decision: "approve" }); return t; };
  const t1 = mk("1"), t2 = mk("2");
  writeFileSync(specFile(t1.worktree), forTeam(t1, "1").replace("5 links", "9 links"));
  assert.equal(specCheck(store, store.task(t1.id)).kind, "drift"); assert.equal(specCheck(store, store.task(t2.id)).kind, "ok");
  writeFileSync(specFile(t2.worktree), forTeam(t2, "2") + "\n## Review packet\n\nprogress notes\n");
  assert.equal(specCheck(store, store.task(t2.id)).kind, "drift", "unknown section: fail closed");
  writeFileSync(store.configFile, JSON.stringify({ specProgressSections: ["Review packet"] }));
  assert.equal(specCheck(store, store.task(t2.id)).kind, "ok", "once the developer declares it progress bookkeeping");
});
