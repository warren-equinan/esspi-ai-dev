// Beta.13, improvement 1: the spec contract stays strict, but every rejection says exactly what changed (with the build step), what is allowed instead, and where notes and
// evidence belong; the instructions (team skill, Planning and Development agents, docs) state the same single rule.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { completionStatus } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, openStore, planSubmit, specCheck, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { addedNoteInSteps, contractDiff, driftText, parseContract, PROGRESS_EDITS_RULE } from "../plugins/esspi-ai-dev/engine/spec.ts";
import { PLUGIN, commitIn, makeFixture } from "./helpers.ts";

const SPEC = `# Feature: Header

**From build-plan:** feature 1
**Build attempt:** 1
**Status:** not started
**Branch:** \`feature/header\`

## Goal

A responsive header with navigation.

## Build loop

Build one small step at a time.

## Build steps

- [ ] **Step 1 - Nav** - build the nav. *Done when:* nav renders 5 links.
- [ ] **Step 2 - Search** - add search. *Done when:* search finds a page.

## Testing

- unit test for the nav links.

## Notes for the AI

(none)
`;
const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");

function boot() {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t.worktree), SPEC.replaceAll("feature/header", t.branch));
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild the header test-first. Acceptance: nav renders 5 links.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["components/Header.tsx"]);
  recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  return { store, t, edit: (fn: (s: string) => string) => writeFileSync(specFile(t.worktree), fn(readFileSync(specFile(t.worktree), "utf8"))) };
}

const NOTE_UNDER_STEP2 = (s: string) => s.replace("*Done when:* search finds a page.", "*Done when:* search finds a page.\n  - Note: used the existing index; ran 12 tests, all green.");

test("the permitted progress edits stay free; a note inside Build steps is a contract change that names the step, the exact lines and where the note belongs", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n");
  edit((s) => s.replace("**Status:** not started", "**Status:** building").replace("**Build attempt:** 1", "**Build attempt:** 2").replace("- [ ] **Step 1", "- [x] **Step 1").replace("(none)", "resume at step 2; tests live in tests/nav.test.ts").replace("Build one small step at a time.", "Build loop notes."));
  assert.equal(specCheck(store, store.task(t.id)).kind, "ok", "checkbox, Status, Build attempt, Build loop and Notes for the AI are free");

  edit(NOTE_UNDER_STEP2);
  const st = specCheck(store, store.task(t.id));
  assert.equal(st.kind, "drift");
  if (st.kind !== "drift") return;
  assert.match(st.diff, /section "build steps"/);
  assert.match(st.diff, /\+ \[step 2\] - Note: used the existing index; ran 12 tests, all green\./, st.diff);
  assert.match(st.hint ?? "", /note or sub-item was added inside "Build steps"/);
  assert.match(st.hint ?? "", /## Notes for the AI/); assert.match(st.hint ?? "", /dev-notes\.md/); assert.match(st.hint ?? "", /verify-record/);
  assert.match(st.hint ?? "", /Remove the lines marked \+/);
});

test("the rejection at advance VERIFYING carries the diff and the hint; the task goes back to planning as before", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n");
  edit(NOTE_UNDER_STEP2);
  assert.throws(() => advance(store, "1", "VERIFYING"), (e: Error & { code?: string }) => e.code === "SPEC_DRIFT" && /\[step 2\]/.test(e.message) && /Notes for the AI/.test(e.message) && /dev-notes\.md/.test(e.message), "SPEC_DRIFT with the step and the supported place for notes");
  assert.equal(store.task(t.id).state, "PLANNING");
  assert.match(store.task(t.id).planFeedback ?? "", /\[step 2\][\s\S]*Notes for the AI/);
});

test("completion status explains an invalid completion with the same diff (it used to say only that the spec changed)", () => {
  const { store, t, edit } = boot();
  commitIn(t.worktree, "Header.tsx", "export const H = 1;\n");
  edit(NOTE_UNDER_STEP2);
  const c = completionStatus(store, store.task(t.id));
  assert.equal(c.kind, "invalid");
  if (c.kind !== "invalid") return;
  assert.match(c.reasons.join("\n"), /\[step 2\] - Note: used the existing index/);
  assert.match(c.reasons.join("\n"), /Notes for the AI/);
});

test("diff helpers: step numbers for added and removed lines, additions that are not steps are recognised, a changed Done-when names its step", () => {
  const a = parseContract(SPEC).sections;
  const withNote = parseContract(NOTE_UNDER_STEP2(SPEC)).sections;
  assert.equal(addedNoteInSteps(a, withNote), true);
  const newStep = parseContract(SPEC.replace("## Testing", "- [ ] **Step 3 - Footer** - add the footer. *Done when:* it renders.\n\n## Testing")).sections;
  assert.equal(addedNoteInSteps(a, newStep), false, "a whole new step is a scope change, not a stray note");
  assert.match(contractDiff(a, newStep, true), /\+ \[step 3\] - \[ \] \*\*Step 3 - Footer/);
  const changed = parseContract(SPEC.replace("search finds a page", "search finds a page and a post")).sections;
  const d = contractDiff(a, changed, true);
  assert.match(d, /- \[step 2\] - \[ \] \*\*Step 2 - Search/); assert.match(d, /\+ \[step 2\] - \[ \] \*\*Step 2 - Search[^\n]*a post/);
  assert.equal(contractDiff(a, changed), contractDiff(a, changed, false), "the plain form is unchanged");
  assert.match(driftText({ why: "W", diff: "D", hint: "H" }), /^W\nD\nH$/);
  assert.match(PROGRESS_EDITS_RULE, /Build loop/); assert.match(PROGRESS_EDITS_RULE, /Notes for the AI/);
});

test("one rule everywhere: the team skill, Planning and Development agents and the security doc no longer say that notes are free anywhere", () => {
  const read = (...p: string[]) => readFileSync(join(PLUGIN, ...p), "utf8");
  const team = read("skills", "team", "SKILL.md"), dev = read("agents", "development.md"), plan = read("agents", "planning.md");
  for (const [name, text] of [["team skill", team], ["development agent", dev]] as const) {
    assert.doesNotMatch(text, /\(Status, ticked steps, notes\) are fine/, name);
    assert.doesNotMatch(text, /the Status line and notes are normal progress/, name);
    assert.match(text, /Notes for the AI/, name); assert.match(text, /dev-notes\.md/, name); assert.match(text, /verify-record/, name);
  }
  assert.match(plan, /Notes for the AI/);
  assert.match(readFileSync(join(PLUGIN, "..", "..", "docs", "SECURITY-REVIEW.md"), "utf8"), /a note written inside Build steps IS a contract change/);
});
