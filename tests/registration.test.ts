// Beta.9: build-plan registration at Plan Approval, and synchronization + registration repair before Blueprint's /complete.
//
// The live failure these tests pin down: "changes that are not Blueprint's completion bookkeeping: blueprint/build-plan.md: lines were added or removed (only checking off an
// item is part of completion)". A NEW feature had never been registered in blueprint/build-plan.md, so Blueprint's /complete appended a new, already checked line instead of
// checking one off, and the (unchanged, strict) validator refused it. Now the engine registers the approved feature when the plan is approved, and /complete only checks it off.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginCompletion, completeFail, completePrecheck, completionStatus, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, conflictPropose, openStore, planSubmit, publish, reportPrepare, revisionsSubmit, setProviderOverride, startTeam, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { DESCRIPTION_LIMIT, insertLine, nextFreeId, registrationLine, restoreRegistration, shortDescription, verdictFor } from "../plugins/esspi-ai-dev/engine/registration.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { commitIn, fakeProvider, hostedAs, makeFixture, sh, type FakeProvider, type Fixture } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const STUB = "# Current Feature\n\n> **Generated file.** Holds the one feature or fix being built in this checkout.\n\n_Nothing in progress. Run `/feature` or `/fix` to start._\n";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}${re ? ` ${re}` : ""}`);
const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");
const PLAN = "blueprint/build-plan.md";

const specText = (title: string, id: number | null, branch: string, kind: "Feature" | "Fix" = "Feature") => `# ${kind}: ${title}

${id === null ? "" : `**From build-plan:** feature ${id}\n`}**Build attempt:** 1
**Status:** not started
**Branch:** \`${branch}\`

## Goal

Add the ${title} to the site.

## In scope

- The ${title} component.

## Out of scope

- Everything else.

## Build loop

Build one small step at a time.

## Build steps

- [ ] **Step 1 - ${title}** - build it. *Done when:* it renders.

## Files / areas

- components/${title.replace(/\W+/g, "")}.tsx

## Data / contracts

- none yet

## Testing

- unit test for the ${title}.

## Notes for the AI

(none)
`;
const archiveOf = (spec: string, head: string, branch: string) => {
  const note = { schemaVersion: 2, specBytes: Buffer.byteLength(spec), specSha256: sha(spec), branch: `refs/heads/${branch}`, head, baseRef: "refs/heads/main", baseCommit: head, sourceTree: "c".repeat(40), landing: "pull-request", absentOptional: [] };
  return `${spec}\n\n<!-- blueprint:completion ${JSON.stringify(note)} -->\n\n## Findings\n\nnone\n\n## Try it now\n\nOpen the page.\n`;
};

interface T { t: Task; spec: string; title: string; team: string }
interface H { f: Fixture; store: Store; prov: FakeProvider }
function world(): H {
  const f = makeFixture(); const store = openStore(f.work);
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, prov };
}
/** Start a team and plan its feature the way the Planning Agent does (spec in the worktree, plan submitted), but do NOT approve yet. */
function plan(h: H, team: string, title: string, o: { feature?: string; kind?: "Feature" | "Fix"; specId?: number | null; agentLine?: string } = {}): T {
  const t0 = startTeam(h.store, { team, title, feature: o.feature });
  const id = o.specId === undefined ? t0.feature!.id! : o.specId;
  const spec = specText(title, o.kind === "Fix" ? null : id, t0.branch, o.kind);
  mkdirSync(join(t0.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t0.worktree), spec);
  if (o.agentLine) writeFileSync(join(t0.worktree, PLAN), readFileSync(join(t0.worktree, PLAN), "utf8") + `${o.agentLine}\n`);   // Blueprint's /feature wrote the line, uncommitted
  sh(t0.worktree, "add", "blueprint/context/current-feature.md"); sh(t0.worktree, "commit", "-q", "-m", "spec");
  writeFileSync(join(t0.runDir, "plan.md"), `# Plan\nBuild the ${title} test-first. Acceptance: it renders.`);
  planSubmit(h.store, team, join(t0.runDir, "plan.md"), [`components/${title.replace(/\W+/g, "")}.tsx`]);
  return { t: h.store.task(t0.id), spec, title, team };
}
const approvePlan = (h: H, x: T) => recordDecision(h.store, { team: x.team, type: "plan", decision: "approve" });
const boot = (o: Parameters<typeof plan>[3] & { title?: string } = {}): H & T => { const h = world(); const x = plan(h, "1", o.title ?? "Dark mode", o); assert.ok(approvePlan(h, x).ok); return { ...h, ...x, t: h.store.task(x.t.id) }; };
const task = (h: H, x: T) => h.store.task(x.t.id);
const planText = (wt: string, ref = "HEAD") => sh(wt, "show", `${ref}:${PLAN}`);
const countLines = (text: string, re: RegExp) => text.split("\n").filter((l) => re.test(l)).length;

/** Develop, verify and prepare the report; the spec is still the active spec (no /complete yet). */
function toReport(h: H, x: T): void {
  const wt = task(h, x).worktree;
  commitIn(wt, `components/${x.title.replace(/\W+/g, "")}.tsx`, "export const C = 1;\n");
  advance(h.store, x.team, "VERIFYING");
  assert.equal(verifyRecord(h.store, x.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(task(h, x).runDir, "body.md"), `Adds the ${x.title}.\n`);
  reportPrepare(h.store, x.team, { title: `Add ${x.title}`, bodyFile: join(task(h, x).runDir, "body.md") });
}
const approvePr = (h: H, x: T) => recordDecision(h.store, { team: x.team, type: "pr", decision: "approve" });
const toApproval = (h: H, x: T) => { toReport(h, x); assert.equal(approvePr(h, x).task!.state, "COMPLETING"); };

/** What a correct Blueprint /complete leaves behind: ONE work commit with the archive, the item CHECKED OFF, and the reset spec. */
function simulateComplete(h: H, x: T, o: { plan?: (t: string) => string; stage?: "commit" | "staged" } = {}): void {
  const t = task(h, x); const wt = t.worktree; const head = sh(wt, "rev-parse", "HEAD");
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true });
  writeFileSync(join(wt, "blueprint", "history", "features", `${String(t.feature!.id).padStart(2, "0")}-${t.slug}.md`), archiveOf(x.spec, head, t.branch));
  const f = join(wt, PLAN);
  const check = (txt: string) => txt.replace(new RegExp(`- \\[ \\] ${t.feature!.id}\\. \\*\\*`), `- [x] ${t.feature!.id}. **`);
  writeFileSync(f, (o.plan ?? check)(readFileSync(f, "utf8")));
  writeFileSync(specFile(wt), STUB);
  sh(wt, "add", "-A");
  if ((o.stage ?? "commit") === "commit") {
    const lease = task(h, x).completion?.lease;                                                           // the orchestrator's own order: precheck what is staged (a failure is simply left unstamped), then commit
    if (lease) { try { completePrecheck(h.store, x.team, lease.token); } catch { /* the test's own record step reports what is wrong */ } }
    sh(wt, "commit", "-q", "-m", `feat: ${x.title}`);
  }
}
/** Another developer (another laptop: a throwaway clone) edits blueprint/build-plan.md and pushes it to origin/main, as a merged PR would. */
function otherDev(f: Fixture, edit: (text: string) => string, msg = "other developer's merged PR"): void {
  const other = mkdtempSync(join(f.root, "laptop-"));
  sh(f.root, "clone", "-q", f.origin, other);
  writeFileSync(join(other, PLAN), edit(readFileSync(join(other, PLAN), "utf8")));
  sh(other, "add", "-A"); sh(other, "commit", "-q", "-m", msg); sh(other, "push", "-q", "origin", "main");
  sh(f.work, "fetch", "-q", "origin");
}
const withLineFirst = (line: string) => (t: string) => t.replace("- [ ] 1. **Header**", `${line}\n- [ ] 1. **Header**`);
const fetchOrigin = (h: H) => sh(h.f.work, "fetch", "-q", "origin");

// ---- the exact live failure -----------------------------------------------------------------------------------------------------------------------------

test("REGRESSION (live test): a feature that was never registered made /complete ADD a checked line; the validator still refuses that exact change, now with a diagnosis", () => {
  const h = boot();
  // Reproduce the old situation: the feature was never registered (a task planned before Beta.9 has no registration record and no committed line).
  sh(h.t.worktree, "reset", "-q", "--hard", "HEAD~1"); assert.doesNotMatch(readFileSync(join(h.t.worktree, PLAN), "utf8"), /Dark mode/);
  h.store.mutate((s) => { s.tasks[h.t.id]!.registration = undefined; });
  toApproval(h, h);
  const b = beginCompletion(h.store, "1");
  assert.equal(b.run, true);
  // Blueprint's /complete, finding no item for this feature, appends a NEW, already checked entry instead of checking one off.
  simulateComplete(h, h, { plan: (t) => `${t.trimEnd()}\n- [x] 5. **Dark mode** - Add the Dark mode to the site.\n` });
  throwsCode(() => recordCompletion(h.store, "1", b.token), "COMPLETION_FAILED",
    /changes that are not Blueprint's completion bookkeeping: blueprint\/build-plan\.md: lines were added or removed \(only checking off an item is part of completion\); this feature was never registered in the build plan before \/complete/);
  assert.equal(task(h, h).state, "COMPLETING"); assert.equal(sh(h.f.work, "ls-remote", "--heads", "origin", h.t.branch), "", "nothing was pushed");
});

test("the same feature, registered at Plan Approval: /complete only checks the item off, the validator accepts it and the PR goes out", () => {
  const h = boot();
  assert.match(planText(h.t.worktree), /^- \[ \] 5\. \*\*Dark mode\*\* - Add the Dark mode to the site\.$/m);
  toApproval(h, h);
  const b = beginCompletion(h.store, "1"); assert.equal(b.run, true); assert.equal(b.phase, "not-started");
  simulateComplete(h, h);
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
  assert.match(planText(h.t.worktree), /^- \[x\] 5\. \*\*Dark mode\*\*/m);
  assert.equal(countLines(planText(h.t.worktree), /\*\*Dark mode\*\*/), 1, "exactly one entry for the feature");
  assert.equal(publish(h.store, "1").created, true);
  // and a /complete that adds a SECOND entry even though one is registered is still refused (the validator is unchanged)
  const g = boot({ title: "Search" }); toApproval(g, g); const c = beginCompletion(g.store, "1");
  simulateComplete(g, g, { plan: (t) => `${t.replace("- [ ] 5.", "- [x] 5.").trimEnd()}\n- [x] 6. **Search again** - dup\n` });
  throwsCode(() => recordCompletion(g.store, "1", c.token), "COMPLETION_FAILED", /lines were added or removed \(only checking off an item is part of completion\); this feature was registered as item 5 at Plan Approval/);
});

// ---- Plan Approval --------------------------------------------------------------------------------------------------------------------------------------

test("a new feature: ID reserved at start, shown in the plan the developer approves (and bound to its hash), then committed alone, unchecked, without touching anything else", () => {
  const h = world();
  const t0 = startTeam(h.store, { team: "1", title: "Dark mode" });
  assert.equal(t0.feature!.id, 5, "above every ID in the plan (1-4)"); assert.equal(t0.feature!.planned, false);
  // unrelated work exists in the worktree: a staged file, an unstaged edit, and an untracked file. None of it may be committed or lost.
  writeFileSync(join(t0.worktree, "staged.txt"), "staged\n"); sh(t0.worktree, "add", "staged.txt");
  writeFileSync(join(t0.worktree, "app.txt"), "line1\nCHANGED\nline3\n");
  writeFileSync(join(t0.worktree, "scratch.txt"), "untracked\n");
  mkdirSync(join(t0.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t0.worktree), specText("Dark mode", 5, t0.branch));
  writeFileSync(join(t0.runDir, "plan.md"), "# Plan\nBuild dark mode test-first. Acceptance: it renders.");
  const before = sh(t0.worktree, "rev-parse", "HEAD"); const planBefore = readFileSync(join(t0.worktree, PLAN), "utf8");
  planSubmit(h.store, "1", join(t0.runDir, "plan.md"), ["components/Darkmode.tsx"]);
  const submitted = readFileSync(h.store.task(t0.id).plan!.file, "utf8");
  assert.match(submitted, /## Build-plan registration[\s\S]*New feature #5 "Dark mode"[\s\S]*`- \[ \] 5\. \*\*Dark mode\*\* - Add the Dark mode to the site\.`[\s\S]*Blueprint's \/complete will \*\*check this item off\*\*/);
  assert.equal(h.store.task(t0.id).registration!.mode, "new"); assert.equal(sh(t0.worktree, "rev-parse", "HEAD"), before, "plan-submit changes no commit");
  assert.equal(readFileSync(join(t0.worktree, PLAN), "utf8"), planBefore, "plan-submit does not touch the build plan");
  assert.ok(recordDecision(h.store, { team: "1", type: "plan", decision: "approve" }).ok);
  const t = h.store.task(t0.id);
  assert.equal(t.state, "DEVELOPING"); assert.equal(t.registration!.registeredFor, t.plan!.hash, "the registration is bound to the approved plan");
  assert.equal(t.registration!.committed, true); assert.equal(t.registration!.registeredHead, sh(t0.worktree, "rev-parse", "HEAD"));
  assert.equal(sh(t0.worktree, "rev-list", "--count", `${before}..HEAD`), "1", "exactly one registration commit");
  assert.equal(sh(t0.worktree, "show", "--name-only", "--format=", "HEAD"), PLAN, "the commit holds only blueprint/build-plan.md");
  assert.equal(planText(t0.worktree), `${planBefore.trimEnd()}\n- [ ] 5. **Dark mode** - Add the Dark mode to the site.`, "existing entries are preserved; exactly one unchecked line was added");
  assert.equal(sh(t0.worktree, "diff", "--cached", "--name-only"), "staged.txt", "a staged file stays staged and uncommitted");
  assert.match(sh(t0.worktree, "diff", "--name-only"), /app\.txt/); assert.equal(readFileSync(join(t0.worktree, "app.txt"), "utf8"), "line1\nCHANGED\nline3\n");
  assert.equal(readFileSync(join(t0.worktree, "scratch.txt"), "utf8"), "untracked\n");
});

test("a feature the Planning Agent already wrote through Blueprint's /feature flow: exactly that uncommitted line is what gets committed; other uncommitted build-plan edits block", () => {
  const h = world(); const line = "- [ ] 5. **Dark mode** - the agent's own description";
  const x = plan(h, "1", "Dark mode", { agentLine: line });
  assert.equal(h.store.task(x.t.id).registration!.line, line);
  assert.ok(approvePlan(h, x).ok);
  assert.match(planText(x.t.worktree), /^- \[ \] 5\. \*\*Dark mode\*\* - the agent's own description$/m);
  assert.equal(sh(x.t.worktree, "status", "--porcelain", "--", PLAN), "", "the line is committed, not left in the working tree");
  // another developer-style edit: an unrelated uncommitted change to the build plan next to the registered line
  const g = world(); const y = plan(g, "1", "Search");
  writeFileSync(join(y.t.worktree, PLAN), readFileSync(join(y.t.worktree, PLAN), "utf8").replace("site header", "SITE HEADER (edited)"));
  const head = sh(y.t.worktree, "rev-parse", "HEAD");
  const r = (): unknown => recordDecision(g.store, { team: "1", type: "plan", decision: "approve" });
  throwsCode(r, "REGISTRATION_DIRTY", /uncommitted changes other than the one line this plan registers/);
  assert.equal(g.store.task(y.t.id).state, "WAITING_PLAN_APPROVAL", "the plan is not approved"); assert.equal(g.store.read().approvals.length, 0, "no approval was recorded");
  assert.equal(sh(y.t.worktree, "rev-parse", "HEAD"), head, "nothing was committed"); assert.match(readFileSync(join(y.t.worktree, PLAN), "utf8"), /SITE HEADER \(edited\)/, "the developer's edit is untouched");
});

test("an existing build-plan item is reused: nothing is added, no commit is made", () => {
  const h = world(); const x = plan(h, "1", "Header", { feature: "1" });
  assert.equal(h.store.task(x.t.id).registration!.mode, "existing"); assert.equal(h.store.task(x.t.id).registration!.id, 1);
  assert.match(readFileSync(h.store.task(x.t.id).plan!.file, "utf8"), /Existing item #1 "Header"/);
  const head = sh(x.t.worktree, "rev-parse", "HEAD"); assert.ok(approvePlan(h, x).ok);
  assert.equal(sh(x.t.worktree, "rev-parse", "HEAD"), head); assert.equal(h.store.task(x.t.id).registration!.committed, false);
  assert.equal(countLines(planText(x.t.worktree), /Header/), 1);
  // by title (no --feature): the same item
  const g = world(); const y = plan(g, "1", "Footer"); assert.equal(g.store.task(y.t.id).registration!.mode, "existing"); assert.equal(g.store.task(y.t.id).registration!.id, 2);
});

test("bug fixes and ad-hoc tasks are not forced to register: a fix spec, or no spec at all, needs no build-plan entry", () => {
  const h = world(); const x = plan(h, "1", "Broken nav link", { kind: "Fix" });
  assert.equal(h.store.task(x.t.id).registration!.mode, "not-required"); assert.match(h.store.task(x.t.id).registration!.reason!, /fix is not a build-plan item/);
  assert.match(readFileSync(h.store.task(x.t.id).plan!.file, "utf8"), /Not required:/);
  const head = sh(x.t.worktree, "rev-parse", "HEAD"); assert.ok(approvePlan(h, x).ok); assert.equal(sh(x.t.worktree, "rev-parse", "HEAD"), head, "no commit"); assert.equal(h.store.task(x.t.id).state, "DEVELOPING");
  const g = world(); const t = startTeam(g.store, { team: "1", title: "Quick tweak" });                    // no Blueprint spec at all
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nTweak the colour. Acceptance: it is blue."); planSubmit(g.store, "1", join(t.runDir, "plan.md"), []);
  assert.equal(g.store.task(t.id).registration!.mode, "not-required"); assert.ok(recordDecision(g.store, { team: "1", type: "plan", decision: "approve" }).ok);
  assert.equal(g.store.task(t.id).state, "DEVELOPING");
});

test("the spec must agree with the registration: another ID in the spec header is refused at plan-submit (nothing submitted), and an ID is never renumbered silently", () => {
  const h = world(); const t = startTeam(h.store, { team: "1", title: "Dark mode" });
  mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t.worktree), specText("Dark mode", 9, t.branch));
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it test-first. Acceptance: it renders.");
  throwsCode(() => planSubmit(h.store, "1", join(t.runDir, "plan.md"), []), "REGISTRATION_INVALID", /says "From build-plan: feature 9", but this feature is build-plan item 5[\s\S]*does not renumber/);
  assert.equal(h.store.task(t.id).plan, undefined); assert.equal(h.store.task(t.id).state, "INITIALIZING");
  writeFileSync(specFile(t.worktree), specText("Dark mode", 5, t.branch)); planSubmit(h.store, "1", join(t.runDir, "plan.md"), []);        // corrected: accepted
  assert.equal(h.store.task(t.id).state, "WAITING_PLAN_APPROVAL");
});

test("development cannot start without the registration: the gate needs it ensured for exactly the approved plan, and approving a plan that cannot be registered records nothing", () => {
  const h = boot();
  assert.equal(task(h, h).state, "DEVELOPING");
  // the registration was not ensured for this plan version (a tampered or stale record): no way into DEVELOPING, even with the approval signature intact
  h.store.mutate((s) => { const t = s.tasks[h.t.id]!; t.state = "WAITING_PLAN_APPROVAL"; t.registration!.registeredFor = "something-else"; });
  assert.throws(() => h.store.mutate((s) => transition(s, s.tasks[h.t.id]!, "DEVELOPING", { store: h.store })), (e: Error & { code?: string }) => e.code === "GATE_REGISTRATION" && /Development cannot start/.test(e.message));
  h.store.mutate((s) => { s.tasks[h.t.id]!.registration!.registeredFor = s.tasks[h.t.id]!.plan!.hash; });
  h.store.mutate((s) => transition(s, s.tasks[h.t.id]!, "DEVELOPING", { store: h.store }));
  // approval-time refusal: the build plan on the target now holds ID 5 for ANOTHER feature
  const g = world(); const x = plan(g, "1", "Search");
  otherDev(g.f, (t) => `${t.trimEnd()}\n- [ ] 5. **Wishlist** - another developer's feature\n`);
  const head = sh(x.t.worktree, "rev-parse", "HEAD");
  throwsCode(() => approvePlan(g, x), "REGISTRATION_CONFLICT", /feature ID 5 belongs to "Wishlist"[\s\S]*Revise the plan[\s\S]*never renumbers/);
  assert.equal(g.store.task(x.t.id).state, "WAITING_PLAN_APPROVAL"); assert.equal(g.store.read().approvals.length, 0); assert.equal(sh(x.t.worktree, "rev-parse", "HEAD"), head);
  // ... and re-planning proposes a fresh, free ID (this is not a renumbering: nothing was approved yet)
  mkdirSync(join(x.t.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(x.t.worktree), specText("Search", 6, x.t.branch));
  g.store.mutate((s) => { s.tasks[x.t.id]!.state = "PLANNING"; });                                              // the developer asked for a revision: back to planning
  planSubmit(g.store, "1", join(x.t.runDir, "plan.md"), []); assert.equal(g.store.task(x.t.id).registration!.id, 6); assert.ok(approvePlan(g, x).ok);
  assert.match(planText(x.t.worktree), /^- \[ \] 6\. \*\*Search\*\*/m); assert.equal(countLines(planText(x.t.worktree, "origin/main"), /^- \[ \] 5\. \*\*Wishlist/), 1, "the other developer's item 5 is untouched"); assert.equal(countLines(planText(x.t.worktree), /^- \[ \] 5\./), 0, "and ours never took it");
});

test("registration is idempotent: a second plan version and a second approval add nothing; the entry exists exactly once", () => {
  const h = boot(); const wt = h.t.worktree;
  const head = sh(wt, "rev-parse", "HEAD");
  writeFileSync(join(wt, ".esspi", "run", "plan.md"), "# Plan v2\nBuild dark mode test-first. Acceptance: it renders, and it remembers the choice.");
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "PLANNING"; });                                              // a material change returned the task to planning
  planSubmit(h.store, "1", join(wt, ".esspi", "run", "plan.md"), []);
  assert.equal(task(h, h).registration!.mode, "new"); assert.equal(task(h, h).registration!.id, 5);
  assert.ok(recordDecision(h.store, { team: "1", type: "plan", decision: "approve" }).ok);
  assert.equal(sh(wt, "rev-parse", "HEAD"), head, "no second registration commit"); assert.equal(countLines(planText(wt), /\*\*Dark mode\*\*/), 1);
  assert.equal(task(h, h).registration!.registeredFor, task(h, h).plan!.hash);
});

// ---- parallel teams and other developers -----------------------------------------------------------------------------------------------------------

test("two local teams registering new features at once get different IDs; the same feature, or a taken ID, is refused", () => {
  const h = world();
  const a = startTeam(h.store, { team: "1", title: "Dark mode" }), b = startTeam(h.store, { team: "2", title: "Wishlist" });
  assert.deepEqual([a.feature!.id, b.feature!.id], [5, 6]);
  throwsCode(() => startTeam(h.store, { team: "3", title: "Dark mode" }), "FEATURE_RESERVED");
  throwsCode(() => startTeam(h.store, { team: "3", title: "Anything", feature: "5" }), "FEATURE_UNKNOWN");            // 5 is not in the build plan yet, so a number cannot claim it
  assert.equal(nextFreeId(["- [ ] 1. **A**\n- [x] 7. **B**"], [3, 12]), 13, "above every ID in the plan and every reserved ID");
  // a cancelled team gives its reservation back
  h.store.mutate((s) => { s.tasks[b.id]!.state = "CANCELLED"; s.teams["2"]!.activeTaskId = null; });
  assert.equal(startTeam(h.store, { team: "4", title: "Gallery" }).feature!.id, 6);
});

test("another developer (another laptop) registered the SAME feature meanwhile: it is reused, never duplicated; a different feature under our ID gets a fresh free ID", () => {
  const h = world(); const t = startTeam(h.store, { team: "1", title: "Dark mode" }); assert.equal(t.feature!.id, 5);
  otherDev(h.f, (x) => `${x.trimEnd()}\n- [ ] 9. **Dark mode** - registered by someone else\n`);
  mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it test-first. Acceptance: it renders.");
  writeFileSync(specFile(t.worktree), specText("Dark mode", 5, t.branch));
  throwsCode(() => planSubmit(h.store, "1", join(t.runDir, "plan.md"), []), "REGISTRATION_INVALID", /feature 5", but this feature is build-plan item 9/);
  writeFileSync(specFile(t.worktree), specText("Dark mode", 9, t.branch)); planSubmit(h.store, "1", join(t.runDir, "plan.md"), []);
  const r = h.store.task(t.id).registration!; assert.equal(r.mode, "existing"); assert.equal(r.id, 9);
  const head = sh(t.worktree, "rev-parse", "HEAD"); assert.ok(recordDecision(h.store, { team: "1", type: "plan", decision: "approve" }).ok);
  assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head, "no duplicate entry is created; the existing one arrives with the next sync");
  // the other case: someone took ID 5 for a different feature before our plan was submitted
  const g = world(); const u = startTeam(g.store, { team: "1", title: "Search" });
  otherDev(g.f, (x) => `${x.trimEnd()}\n- [ ] 5. **Wishlist** - not ours\n`);
  mkdirSync(join(u.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(join(u.runDir, "plan.md"), "# Plan\nBuild it test-first. Acceptance: it renders.");
  writeFileSync(specFile(u.worktree), specText("Search", 5, u.branch));
  throwsCode(() => planSubmit(g.store, "1", join(u.runDir, "plan.md"), []), "REGISTRATION_INVALID", /feature 5", but this feature is build-plan item 6/);
});

// ---- COMPLETING: synchronize, validate, repair -------------------------------------------------------------------------------------------------------

test("another team's PR merged while this one waited (different files): COMPLETING synchronizes at the safe checkpoint, /complete is NOT run, the approval is renewed through the normal gates, then it completes", () => {
  const h = boot(); toApproval(h, h);
  const old = sh(h.t.worktree, "rev-parse", "HEAD");
  otherDev(h.f, (t) => t.replace("- [ ] 1. **Header**", "- [x] 1. **Header**"), "team 2 merged: Header");       // an item that is not ours
  const prApprovals = () => h.store.read().approvals.filter((a) => a.type === "pr").length;
  throwsCode(() => beginCompletion(h.store, "1"), "STALE_APPROVAL", /merged origin\/main[\s\S]*was NOT run[\s\S]*PR Creation Approval/);
  let t = task(h, h);
  // Beta.13: only Blueprint bookkeeping (build-plan.md) arrived, so the independent verification of this exact code is KEPT; the report and the approval are not.
  assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.report, undefined); assert.equal(t.completion, undefined); assert.equal(t.sync.state, "UP_TO_DATE"); assert.equal(t.verification?.passed, true);
  assert.equal(sh(t.worktree, "merge-base", "--is-ancestor", "origin/main", "HEAD"), "", "the branch contains the new target"); assert.notEqual(sh(t.worktree, "rev-parse", "HEAD"), old);
  assert.equal(existsSync(join(t.worktree, "blueprint", "history", "features")), false, "no archive was made"); assert.match(planText(t.worktree), /^- \[x\] 1\. \*\*Header\*\*/m);
  assert.equal(countLines(planText(t.worktree), /\*\*Dark mode\*\*/), 1);
  assert.equal(syncTask(h.store, "1").result, "UP_TO_DATE", "nothing is left to synchronize");
  // no new verification round: a new report, the developer's approval again, then the same completion
  reportPrepare(h.store, "1", { title: "Add Dark mode", bodyFile: join(t.runDir, "body.md") });
  assert.equal(approvePr(h, h).task!.state, "COMPLETING"); assert.equal(prApprovals(), 2, "the existing PR Creation Approval process was used again");
  const b = beginCompletion(h.store, "1"); assert.equal(b.run, true); simulateComplete(h, h);
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
  assert.equal(countLines(planText(task(h, h).worktree), /\*\*Dark mode\*\*/), 1); assert.equal(publish(h.store, "1").created, true);
});

test("a registration that went missing from the branch is restored BEFORE /complete, in its own commit, and the approval is renewed; /complete then only checks it off", () => {
  const h = boot();
  // a later commit dropped the registered line (a bad revision, a reverted merge)
  commitIn(h.t.worktree, PLAN, readFileSync(join(h.t.worktree, PLAN), "utf8").replace(/^- \[ \] 5\..*\n?/m, ""), "drop the line");
  assert.equal(countLines(planText(h.t.worktree), /\*\*Dark mode\*\*/), 0);
  toApproval(h, h);
  const reviewed = task(h, h).completion!.reviewedHead;
  throwsCode(() => beginCompletion(h.store, "1"), "STALE_APPROVAL", /restored the approved build-plan item 5 "Dark mode"/);
  const t = task(h, h); assert.equal(t.state, "PREPARING_FINAL_REPORT", "the restored line is bookkeeping: the verification was kept"); assert.equal(t.verification?.passed, true);
  assert.equal(sh(t.worktree, "rev-list", "--count", `${reviewed}..HEAD`), "1", "exactly one repair commit"); assert.equal(sh(t.worktree, "show", "--name-only", "--format=", "HEAD"), PLAN);
  assert.match(sh(t.worktree, "log", "-1", "--format=%s"), /restore build-plan item 5 "Dark mode" before completion/);
  assert.equal(countLines(planText(t.worktree), /^- \[ \] 5\. \*\*Dark mode\*\*/), 1); assert.equal(existsSync(join(t.worktree, "blueprint", "history", "features")), false, "/complete did not run");
  assert.equal(restoreRegistration(t.worktree, t.registration!).restored, false, "restoring again is a no-op: no duplicate entry, no duplicate commit");
  assert.equal(sh(t.worktree, "rev-list", "--count", `${reviewed}..HEAD`), "1");
  reportPrepare(h.store, "1", { title: "Add Dark mode", bodyFile: join(t.runDir, "body.md") }); assert.equal(approvePr(h, h).task!.state, "COMPLETING");
  const b = beginCompletion(h.store, "1"); assert.equal(b.run, true); simulateComplete(h, h);
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
});

test("another developer registers the SAME ID for another feature (a clean Git merge, no text conflict): detected before anything is merged, routed to the conflict flow, nothing renumbered", () => {
  const h = boot(); toApproval(h, h); const head = sh(h.t.worktree, "rev-parse", "HEAD");
  otherDev(h.f, withLineFirst("- [ ] 5. **Wishlist** - registered first by another developer"));              // far from our line at the end: Git merges it cleanly
  throwsCode(() => beginCompletion(h.store, "1"), "COMPLETION_CONFLICT", /feature ID 5 belongs to "Wishlist"[\s\S]*Nothing was merged[\s\S]*conflict-propose/);
  const t = task(h, h);
  assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head, "no merge, no commit, no renumbering"); assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.sync.state, "CONFLICT"); assert.deepEqual(t.sync.conflictFiles, [PLAN]);
  assert.equal(t.report, undefined); assert.equal(t.completion, undefined); assert.match(planText(t.worktree), /^- \[ \] 5\. \*\*Dark mode\*\*/m, "our approved line is exactly as approved");
  // the existing conflict flow takes it from here (a proposal for the developer's decision)
  writeFileSync(join(t.runDir, "conflict.md"), "Renumber our feature to 6 (needs a fresh plan approval) and merge origin/main.");
  assert.ok(conflictPropose(h.store, "1", join(t.runDir, "conflict.md")).hash); assert.equal(task(h, h).state, "WAITING_REVISION_APPROVAL");
});

test("another developer already COMPLETED this feature (checked off on the target): reconcile, never create a duplicate or complete it twice", () => {
  const h = world(); const x = plan(h, "1", "Header", { feature: "1" }); assert.ok(approvePlan(h, x).ok); toApproval(h, x);
  otherDev(h.f, (t) => t.replace("- [ ] 1. **Header**", "- [x] 1. **Header**"), "another developer completed Header");
  throwsCode(() => beginCompletion(h.store, "1"), "COMPLETION_CONFLICT", /"Header" \(item 1\) is already checked off[\s\S]*another developer has completed this feature/);
  assert.equal(task(h, x).sync.state, "CONFLICT"); assert.equal(existsSync(join(x.t.worktree, "blueprint", "history", "features")), false); assert.equal(countLines(planText(x.t.worktree), /\*\*Header\*\*/), 1);
});

test("Team 1 merges before Team 2, and Team 2 before Team 1: the later team's new line lands at the same spot; ESSPI keeps BOTH entries (ascending IDs, nothing renumbered), the approval is renewed, and the later team completes", () => {
  for (const first of ["1", "2"]) {
    const h = world(); const a = plan(h, "1", "Dark mode"), b = plan(h, "2", "Wishlist");
    assert.deepEqual([a.t.feature!.id, b.t.feature!.id], [5, 6]); assert.ok(approvePlan(h, a).ok); assert.ok(approvePlan(h, b).ok);
    toApproval(h, a); toApproval(h, b);
    // the first team's PR (registration checked off) is merged on GitHub by someone on another machine
    const [done, later] = first === "1" ? [a, b] : [b, a]; const id = done.t.feature!.id;
    otherDev(h.f, (t) => `${t.trimEnd()}\n- [x] ${id}. **${done.title}** - merged\n`, `team ${done.team} merged`);
    throwsCode(() => beginCompletion(h.store, later.team), "STALE_APPROVAL", /reconciled blueprint\/build-plan\.md \(addition-only\): kept[\s\S]*no ID was changed[\s\S]*was NOT run/);
    let t = task(h, later); assert.equal(t.state, "PREPARING_FINAL_REPORT", "bookkeeping only: the verification is kept"); assert.equal(t.report, undefined); assert.equal(t.completion, undefined);
    assert.match(planText(t.worktree), new RegExp(`^- \\[x\\] ${id}\\. \\*\\*${done.title}\\*\\* - merged$`, "m"), "the other team's entry is kept exactly as written, checkbox included");
    assert.match(planText(t.worktree), new RegExp(`^- \\[ \\] ${later.t.feature!.id}\\. \\*\\*${later.title}\\*\\*`, "m"), "our approved entry is kept exactly");
    const order = [...planText(t.worktree).matchAll(/^- \[.\] (\d+)\./gm)].map((m) => Number(m[1])); assert.deepEqual(order, [...order].sort((x, y) => x - y), "ascending IDs");
    assert.equal(t.reconciliations!.length, 1); assert.equal(t.reconciliations![0]!.via, "precomplete"); assert.equal(t.sync.state, "UP_TO_DATE"); assert.equal(t.verification?.passed, true);
    assert.equal(sh(t.worktree, "rev-list", "--parents", "-1", "HEAD").split(" ").length, 3, "a merge commit with two parents");
    assert.equal(task(h, done).state, "COMPLETING", "the other team is untouched: independent branches, worktrees and approvals");
    // the normal gates again (a new report and the developer's approval; no new verification round), then the same completion
    reportPrepare(h.store, later.team, { title: `Add ${later.title}`, bodyFile: join(t.runDir, "body.md") });
    assert.match(readFileSync(task(h, later).report!.file, "utf8"), /Build plan: while synchronizing with origin\/main, ESSPI settled an addition-only conflict[\s\S]*No ID was renumbered/);
    assert.equal(approvePr(h, later).task!.state, "COMPLETING");
    const c = beginCompletion(h.store, later.team); assert.equal(c.run, true); simulateComplete(h, later);
    assert.equal(recordCompletion(h.store, later.team, c.token).next, "PUBLISHING");
    t = task(h, later); assert.equal(countLines(planText(t.worktree), new RegExp(`\\*\\*${later.title}\\*\\*`)), 1); assert.match(planText(t.worktree), new RegExp(`^- \\[x\\] ${later.t.feature!.id}\\. \\*\\*${later.title}`, "m"));
    assert.equal(publish(h.store, later.team).created, true);
  }
  // different existing items: a merged checkoff of item 1 never disturbs the team completing item 2
  const g = world(); const x = plan(g, "1", "Footer"); assert.ok(approvePlan(g, x).ok); toApproval(g, x);
  otherDev(g.f, (t) => t.replace("- [ ] 1. **Header**", "- [x] 1. **Header**"));
  throwsCode(() => beginCompletion(g.store, "1"), "STALE_APPROVAL", /merged origin\/main/); assert.equal(task(g, x).sync.state, "UP_TO_DATE", "bookkeeping only: the verification is kept"); assert.equal(task(g, x).reconciliations, undefined, "a clean Git merge is not a reconciliation");
});

test("a target that changes while the PR Creation Approval waits is handled the same way; and a worktree with uncommitted changes is never synchronized", () => {
  const h = boot(); toApproval(h, h);
  writeFileSync(join(h.t.worktree, "notes.txt"), "uncommitted\n");
  otherDev(h.f, (t) => t.replace("- [ ] 1. **Header**", "- [x] 1. **Header**"));
  throwsCode(() => beginCompletion(h.store, "1"), "STALE_APPROVAL", /uncommitted changes/);
  assert.equal(readFileSync(join(h.t.worktree, "notes.txt"), "utf8"), "uncommitted\n", "the developer's file is untouched"); assert.equal(sh(h.t.worktree, "merge-base", "HEAD", "origin/main") !== sh(h.t.worktree, "rev-parse", "origin/main"), true, "nothing was merged");
});

test("retries cannot loop: a block that needs the developer stays blocked until --retry, never burns attempts or adds commits, and never duplicates a registration", () => {
  const h = world(); const x = plan(h, "1", "Header", { feature: "1" }); assert.ok(approvePlan(h, x).ok);
  // the registered item is renamed on the branch (the approved title is gone, another entry carries a different title): ESSPI cannot restore it safely
  commitIn(x.t.worktree, PLAN, readFileSync(join(x.t.worktree, PLAN), "utf8").replace("- [ ] 1. **Header**", "- [ ] 1. **Page header**"), "rename");
  toApproval(h, x); const head = sh(x.t.worktree, "rev-parse", "HEAD");
  for (let i = 0; i < 3; i++) {
    throwsCode(() => beginCompletion(h.store, "1", i ? { retry: true } : {}), "COMPLETION_BLOCKED", /already registered|belongs to|Page header/);
    assert.equal(task(h, x).completion!.attempts, 0, "a blocked pre-check never spends an attempt"); assert.equal(sh(x.t.worktree, "rev-parse", "HEAD"), head, "no commit was added");
  }
  throwsCode(() => beginCompletion(h.store, "1"), "COMPLETION_FAILED", /already failed[\s\S]*--retry/);          // without --retry it stays blocked
  assert.equal(countLines(planText(x.t.worktree), /header\*\*/i), 1);
});

// ---- after /complete: archived, and the registration is missing --------------------------------------------------------------------------------------

test("archived but the registration is missing: blocked with an exact diagnosis and a recovery procedure; history is not rewritten, /complete is not repeated, and the validator is not weakened", () => {
  const h = boot(); toApproval(h, h);
  const b = beginCompletion(h.store, "1");
  simulateComplete(h, h, { plan: (t) => t.replace(/^- \[ \] 5\..*\n?/m, "") });                                        // Blueprint archived, but the build plan has no entry for the feature
  const completionHead = sh(h.t.worktree, "rev-parse", "HEAD");
  const st = completionStatus(h.store, task(h, h));
  assert.equal(st.kind, "invalid"); assert.match(st.kind === "invalid" ? st.reasons.join() : "", /cannot be found in blueprint\/build-plan\.md\.[\s\S]*must NOT be run again[\s\S]*complete-fail team1[\s\S]*--needs-changes[\s\S]*checked \(\[x\]\)[\s\S]*adopted from Git evidence/);
  throwsCode(() => recordCompletion(h.store, "1", b.token), "COMPLETION_FAILED", /lines were added or removed/);
  assert.equal(sh(h.t.worktree, "rev-parse", "HEAD"), completionHead, "ESSPI rewrote nothing");
  throwsCode(() => beginCompletion(h.store, "1"), "COMPLETION_FAILED");                                              // no automatic retry
  throwsCode(() => beginCompletion(h.store, "1", { retry: true }), "COMPLETION_BLOCKED", /cannot be found/);         // and a retry does not run /complete again
  assert.equal(countLines(sh(h.t.worktree, "ls-tree", "-r", "--name-only", "HEAD"), /blueprint\/history\/features\//), 1, "one archive, never two");
  // the recovery uses the existing mechanisms: with no live lease any session may report the failure, which invalidates the approval and opens the revision loop
  assert.match(completeFail(h.store, "1", "", "the build-plan item was never registered", true), /revision loop starts/);
  assert.equal(task(h, h).state, "PROPOSING_REVISIONS"); assert.equal(task(h, h).report, undefined);
  throwsCode(() => completeFail(h.store, "1", "", "x", false), "WRONG_STATE");
  // ... and the loop closes through the normal gates: one approved revision restores the CHECKED line, then verify, report and PR Creation Approval; the completion is adopted from Git
  const wt = task(h, h).worktree;
  writeFileSync(join(task(h, h).runDir, "rev.md"), "# Revision\nRestore build-plan item 5 \"Dark mode\" as checked ([x]) in blueprint/build-plan.md. Nothing else.");
  revisionsSubmit(h.store, "1", join(task(h, h).runDir, "rev.md")); assert.equal(recordDecision(h.store, { team: "1", type: "revisions", decision: "approve" }).task!.state, "REVISING");
  commitIn(wt, PLAN, `${readFileSync(join(wt, PLAN), "utf8").trimEnd()}\n- [x] 5. **Dark mode** - Add the Dark mode to the site.\n`, "restore the checked item");
  advance(h.store, "1", "VERIFYING"); assert.equal(verifyRecord(h.store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  reportPrepare(h.store, "1", { title: "Add Dark mode", bodyFile: join(task(h, h).runDir, "body.md") });
  const r2 = approvePr(h, h); assert.equal(r2.task!.state, "PUBLISHING", "the completion is adopted from Git evidence: /complete is not run a second time");
  assert.equal(task(h, h).completion!.adopted, true); assert.equal(countLines(sh(wt, "ls-tree", "-r", "--name-only", "HEAD"), /blueprint\/history\/features\//), 1, "still exactly one archive");
  assert.equal(countLines(planText(wt), /\*\*Dark mode\*\*/), 1); assert.equal(publish(h.store, "1").created, true);
});

test("after /complete the target moves and brings a duplicate of our ID: the completion stays valid, the approval is renewed, and the duplicate is still caught before anything is published", () => {
  const h = boot(); toApproval(h, h); const b = beginCompletion(h.store, "1"); simulateComplete(h, h);
  otherDev(h.f, withLineFirst("- [ ] 5. **Wishlist** - another developer, same ID"));                              // lands while /complete ran
  const r = recordCompletion(h.store, "1", b.token); assert.equal(r.next, "PREPARING_FINAL_REPORT");
  assert.equal(syncTask(h.store, "1").result, "SYNCED");                                                          // Git merges it cleanly: the duplicate ID is now in the branch
  assert.equal(task(h, h).state, "PREPARING_FINAL_REPORT");                                                       // (only bookkeeping arrived: the verification is kept)
  // Git merged it cleanly, so the branch now has two entries for ID 5. Every later gate still sees it:
  const st = completionStatus(h.store, task(h, h)); assert.equal(st.kind, "invalid"); assert.match(st.kind === "invalid" ? st.reasons.join() : "", /feature ID 5 belongs to "Wishlist"[\s\S]*not renumber/);
  throwsCode(() => reportPrepare(h.store, "1", { title: "Add Dark mode", bodyFile: join(task(h, h).runDir, "body.md") }), "REGISTRATION_CONFLICT", /Refusing to prepare the report: feature ID 5 belongs to "Wishlist"/);
  // even if a report existed and the task were PUBLISHING, publish() looks at the freshly fetched target once more and the completion is not consistent
  h.store.mutate((s) => { const t = s.tasks[h.t.id]!; t.state = "PUBLISHING"; });
  assert.throws(() => publish(h.store, "1"), (e: Error & { code?: string }) => ["NOT_COMPLETED", "REGISTRATION_CONFLICT", "STALE_APPROVAL"].includes(e.code ?? ""));
  assert.equal(h.prov.created.length, 0); assert.equal(sh(h.f.work, "ls-remote", "--heads", "origin", h.t.branch), "");
});

test("publishing's last look at the target: a feature registered or completed meanwhile is never published as a duplicate", () => {
  const h = boot(); toApproval(h, h); const b = beginCompletion(h.store, "1"); simulateComplete(h, h); assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
  // the report binds the target sha, so a moved target already invalidates; here the target moves only in what the registration cares about
  otherDev(h.f, (t) => `${t.trimEnd()}\n- [x] 5. **Dark mode** - completed by someone else\n`);
  assert.throws(() => publish(h.store, "1"), (e: Error & { code?: string }) => ["STALE_APPROVAL", "REGISTRATION_CONFLICT"].includes(e.code ?? ""));
  assert.equal(h.prov.created.length, 0); assert.equal(sh(h.f.work, "ls-remote", "--heads", "origin", h.t.branch), "");
});

// ---- the pure parts, and what stays the same ----------------------------------------------------------------------------------------------------------

test("the build-plan helpers: one entry judged by ID and title, placement after the last top-level item, line format, CRLF preserved", () => {
  const plan = "# Plan\n\n- [ ] 1. **Header** - h\n  - [ ] 1.1. **Sub** - s\n- [x] 2. **Footer** - f\n\nNotes below.\n";
  assert.equal(insertLine(plan, "- [ ] 3. **New** - n"), "# Plan\n\n- [ ] 1. **Header** - h\n  - [ ] 1.1. **Sub** - s\n- [x] 2. **Footer** - f\n- [ ] 3. **New** - n\n\nNotes below.\n");
  assert.equal(insertLine("- [ ] 1. **A**\r\n- [ ] 2. **B**\r\n", "- [ ] 3. **C**"), "- [ ] 1. **A**\r\n- [ ] 2. **B**\r\n- [ ] 3. **C**\r\n\r\n".replace(/\r\n\r\n$/, "\r\n"));
  assert.equal(insertLine(null, "- [ ] 1. **A** - a"), "# Build Plan\n\n- [ ] 1. **A** - a\n"); assert.equal(insertLine("# Plan\n", "- [ ] 1. **A** - a"), "# Plan\n\n- [ ] 1. **A** - a\n");
  assert.equal(registrationLine(7, "Dark *mode*", "## Goal\n\nShip dark   mode.\n"), "- [ ] 7. **Dark mode** - Ship dark mode.");
  const v = (id: number | undefined, title: string, text: string, un = false) => verdictFor({ id, title }, text, { expectUnchecked: un }).kind;
  assert.equal(v(5, "New", plan), "missing"); assert.equal(v(1, "Header", plan), "ok"); assert.equal(v(1, "Other", plan), "id-taken"); assert.equal(v(9, "Header", plan), "title-elsewhere");
  assert.equal(v(2, "Footer", plan, true), "done-elsewhere"); assert.equal(v(2, "Footer", plan), "ok");
  assert.equal(v(1, "Header", `${plan}- [ ] 1. **Header**\n`), "duplicate"); assert.equal(v(1, "Header", `${plan}- [ ] 8. **Header**\n`), "duplicate");
});

test("security and monitoring are unchanged: blueprint/ stays unwritable while developing, the live monitor still derives every stage, and the registration commit is the engine's alone", () => {
  const h = boot();
  const g = () => decide({ tool_name: "Edit", tool_input: { file_path: join(h.t.worktree, PLAN), old_string: "a", new_string: "b" }, cwd: h.t.worktree }).decision;
  toReport(h, h); assert.equal(g(), "deny", "an agent still cannot edit the build plan while the task waits for PR Creation Approval");
  approvePr(h, h); assert.equal(g(), "allow", "Blueprint's /complete may, only while COMPLETING (unchanged)");
  const stages = () => deriveStages(task(h, h), [], {}, new Date().toISOString()).map((s) => s.id);
  assert.ok(stages().includes("blueprint"));
  const b = beginCompletion(h.store, "1"); assert.equal(deriveStages(task(h, h), [], {}, new Date().toISOString()).find((s) => s.id === "blueprint")!.status, "running");
  simulateComplete(h, h); recordCompletion(h.store, "1", b.token);
  // the approvals are still only the developer's typed decisions: nothing in this file created one outside recordDecision
  assert.ok(h.store.read().approvals.every((a) => a.sig && a.decision === "approve"));
});

// ---- Beta.13: a registered description never ends in the middle of a word ------------------------------------------------------------------------
test("registrationLine / shortDescription: whole text when it fits, first sentence when that fits, else whole words plus '...'; never mid-word; the title is never shortened", () => {
  const short = "Let a developer switch between light and dark themes.";
  assert.equal(shortDescription(short), short);
  assert.equal(shortDescription("x".repeat(DESCRIPTION_LIMIT)), "x".repeat(DESCRIPTION_LIMIT), "exactly at the limit is kept");
  const twoSentences = "Add a dark mode switch to the header that remembers the choice. It also needs to respect the operating system preference and avoid a flash of the wrong theme on load.";
  assert.equal(shortDescription(twoSentences), "Add a dark mode switch to the header that remembers the choice.");
  const long = "Replace the hand written session handling with the shared authentication library across the dashboard billing and settings pages while keeping every existing cookie name and expiry unchanged for users";
  const d = shortDescription(long);
  assert.ok(d.length <= DESCRIPTION_LIMIT, `${d.length}`);
  assert.ok(d.endsWith("..."));
  const body = d.slice(0, -3);
  assert.ok(long.startsWith(body), "a prefix of the original");
  assert.match(long.slice(body.length), /^\s/, "the cut falls on a word boundary");
  assert.doesNotMatch(body, /\s$/); assert.doesNotMatch(body, /[,;:]$/);
  assert.equal(shortDescription("y".repeat(300)).length, DESCRIPTION_LIMIT, "an unbroken word longer than the limit is the only mid-word cut");
  const line = registrationLine(4, "A very long feature title that is far longer than the description limit would ever allow for a description", `## Goal\n\n${long}\n`);
  assert.match(line, /^- \[ \] 4\. \*\*A very long feature title that is far longer than the description limit would ever allow for a description\*\* - .*\.\.\.$/);
  assert.equal(registrationLine(4, "T", null), "- [ ] 4. **T** - Registered by ESSPI from the approved plan.");
});

// ---- Beta.13: the completion PRECHECK and its stamp ---------------------------------------------------------------------------------------------------
// `esspi complete-precheck` validates what the commit WILL contain (the staged index) with the same rules `complete-record` applies to the finished commit; the guard refuses the
// completion `git commit` unless the task's own stamp still matches; `complete-record` requires the commit's tree to be the stamped tree.

/** Stage what a correct /complete leaves (archive of `spec`, item checked off, spec reset) WITHOUT committing, from an arbitrary spec text. */
function stageComplete(h: H, x: T, o: { spec?: string } = {}): void {
  const t = task(h, x); const wt = t.worktree; const head = sh(wt, "rev-parse", "HEAD");
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true });
  writeFileSync(join(wt, "blueprint", "history", "features", `${String(t.feature!.id).padStart(2, "0")}-${t.slug}.md`), archiveOf(o.spec ?? x.spec, head, t.branch));
  const f = join(wt, PLAN);
  writeFileSync(f, readFileSync(f, "utf8").replace(new RegExp(`- \\[ \\] ${t.feature!.id}\\. \\*\\*`), `- [x] ${t.feature!.id}. **`));
  writeFileSync(specFile(wt), STUB);
  sh(wt, "add", "-A");
}
const commitDecision = (h: H, x: T) => decide({ tool_name: "Bash", tool_input: { command: 'git commit -m "feat: work"' }, cwd: task(h, x).worktree } as never);
const denyReason = (d: { decision: string }) => (d.decision === "deny" ? (d as unknown as { reason: string }).reason : "");
const strayFile = (wt: string, name = "Late.tsx") => { mkdirSync(join(wt, "components"), { recursive: true }); writeFileSync(join(wt, "components", name), "export const L = 1;\n"); };

test("precheck OK: the stamp is recorded, the guard then allows the ONE commit, complete-record accepts it, and the stamp is bound to the commit's tree", () => {
  const h = boot(); toApproval(h, h);
  const b = beginCompletion(h.store, "1"); assert.equal(b.run, true); assert.match(b.message, /complete-precheck team1 --token/);
  assert.match(denyReason(commitDecision(h, h)), /Blocked: git commit[\s\S]*Task state: COMPLETING[\s\S]*the engine has not checked what this commit will contain[\s\S]*complete-precheck team1/, "no commit before the precheck");
  stageComplete(h, h);
  assert.match(denyReason(commitDecision(h, h)), /has not checked/, "staging alone does not unlock the commit");
  const r = completePrecheck(h.store, "1", b.token);
  assert.equal(r.ok, true, r.detail); assert.match(r.detail, /Precheck OK/);
  const stamp = task(h, h).completion!.precheck!;
  const wt = task(h, h).worktree;
  assert.equal(stamp.head, task(h, h).completion!.reviewedHead); assert.equal(stamp.indexTree, sh(wt, "write-tree")); assert.equal(stamp.lease, b.token); assert.equal(stamp.reportHash, task(h, h).report!.hash);
  assert.equal(commitDecision(h, h).decision, "allow");
  sh(wt, "commit", "-q", "-m", "feat: work");
  assert.equal(sh(wt, "rev-parse", "HEAD^{tree}"), stamp.indexTree);
  assert.match(denyReason(commitDecision(h, h)), /the branch head changed since the precheck/, "a second commit (extra or amend) is refused: it would break Blueprint's recovery contract");
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
});

test("precheck catches a spec note inside Build steps BEFORE any commit exists: exact diff with the step, the supported place for the note, no stamp, no attempt spent, no state change", () => {
  const h = boot(); toApproval(h, h);
  const b = beginCompletion(h.store, "1"); const attempts = task(h, h).completion!.attempts;
  stageComplete(h, h, { spec: h.spec.replace("*Done when:* it renders.", "*Done when:* it renders.\n  - Note: used the existing component; 12 tests green.") });
  const r = completePrecheck(h.store, "1", b.token);
  assert.equal(r.ok, false);
  assert.match(r.detail, /\[step 1\]/); assert.match(r.detail, /Note: used the existing component/); assert.match(r.detail, /Notes for the AI/); assert.match(r.detail, /dev-notes\.md/); assert.match(r.detail, /Nothing was committed, no attempt was spent/);
  const t = task(h, h);
  assert.equal(t.completion!.precheck, undefined); assert.equal(t.completion!.attempts, attempts); assert.equal(t.state, "COMPLETING"); assert.equal(t.completion!.failure, undefined);
  assert.equal(sh(t.worktree, "rev-parse", "HEAD"), t.completion!.reviewedHead, "no commit exists");
  assert.match(denyReason(commitDecision(h, h)), /has not checked/);
  // the correction is a staged change, not a rollback: put the archive right, stage, precheck again
  stageComplete(h, h);
  assert.equal(completePrecheck(h.store, "1", b.token).ok, true); assert.equal(commitDecision(h, h).decision, "allow");
});

test("precheck refuses what is not Blueprint's bookkeeping: loose files, a missing archive, a base commit outside this branch's history, and a foreign lease", () => {
  const h = boot(); toApproval(h, h);
  const b = beginCompletion(h.store, "1"); const wt = task(h, h).worktree;
  assert.match(completePrecheck(h.store, "1", b.token).problems.join("\n"), /archived|archive/, "nothing staged yet");
  stageComplete(h, h);
  strayFile(wt);
  let r = completePrecheck(h.store, "1", b.token);
  assert.match(r.problems.join("\n"), /files are untracked \(components\/Late\.tsx\)/);
  sh(wt, "add", "-A");
  r = completePrecheck(h.store, "1", b.token);
  assert.match(r.problems.join("\n"), /changes that are not Blueprint's completion bookkeeping: A\s+components\/Late\.tsx/);
  sh(wt, "reset", "-q", "--", "components/Late.tsx"); rmSync(join(wt, "components", "Late.tsx"));
  writeFileSync(join(wt, PLAN), readFileSync(join(wt, PLAN), "utf8") + "\n"); r = completePrecheck(h.store, "1", b.token);
  assert.match(r.problems.join("\n"), /files are modified but not staged \(blueprint\/build-plan\.md\)/);
  sh(wt, "add", "-A");
  const arch = sh(wt, "ls-files", "blueprint/history/features").trim();
  writeFileSync(join(wt, arch), readFileSync(join(wt, arch), "utf8").replace(/"baseCommit":"[0-9a-f]{40}"/, `"baseCommit":"${"d".repeat(40)}"`)); sh(wt, "add", "-A");
  r = completePrecheck(h.store, "1", b.token);
  assert.match(r.problems.join("\n"), /base commit/i);
  throwsCode(() => completePrecheck(h.store, "1", "L-not-the-lease"), "LEASE_MISMATCH");
});

test("the stamp stops matching the moment anything it was made from changes: untracked file, staged tree, the lease, the report; each refusal says which", () => {
  const h = boot(); toApproval(h, h);
  const b = beginCompletion(h.store, "1"); const wt = task(h, h).worktree;
  stageComplete(h, h); assert.equal(completePrecheck(h.store, "1", b.token).ok, true); assert.equal(commitDecision(h, h).decision, "allow");
  writeFileSync(join(wt, "extra.txt"), "x"); assert.match(denyReason(commitDecision(h, h)), /files changed after the precheck \(extra\.txt\)/);
  sh(wt, "add", "-A"); assert.match(denyReason(commitDecision(h, h)), /what is staged differs from what the precheck approved/);
  sh(wt, "reset", "-q", "--", "extra.txt"); rmSync(join(wt, "extra.txt")); assert.equal(commitDecision(h, h).decision, "allow", "back to exactly the stamped tree: allowed again");
  const lease = task(h, h).completion!.lease!;
  h.store.mutate((s) => { s.tasks[h.t.id]!.completion!.lease = { ...lease, token: "L-other" }; });
  assert.match(denyReason(commitDecision(h, h)), /the completion lease changed since the precheck/);
  h.store.mutate((s) => { s.tasks[h.t.id]!.completion!.lease = lease; });
  assert.equal(commitDecision(h, h).decision, "allow");
  h.store.mutate((s) => { s.tasks[h.t.id]!.report!.hash = "f".repeat(64); });
  assert.match(denyReason(commitDecision(h, h)), /the approved report changed since the precheck/);
});

test("complete-record rejects a commit whose tree is not the stamped one (a commit made around the guard), and a commit with no stamp at all (only a genuine Beta.12 record is excused: tests/beta12-compat.test.ts)", () => {
  const a = boot(); toApproval(a, a);
  const ba = beginCompletion(a.store, "1"); stageComplete(a, a); assert.equal(completePrecheck(a.store, "1", ba.token).ok, true);
  const wa = task(a, a).worktree;
  strayFile(wa);                                                                                         // added after the stamp; committed directly, around the guard
  sh(wa, "add", "-A"); sh(wa, "commit", "-q", "-m", "feat: work");
  throwsCode(() => recordCompletion(a.store, "1", ba.token), "COMPLETION_MATERIAL", /tree is not the one 'esspi complete-precheck' approved/);
  // a completion this engine claimed carries `precheckRequired`: a commit that never went through the precheck is a failed completion, never excused
  const g = boot(); toApproval(g, g);
  const bg = beginCompletion(g.store, "1"); stageComplete(g, g); sh(task(g, g).worktree, "commit", "-q", "-m", "feat: work");     // committed around the guard: no precheck ever ran
  assert.equal(task(g, g).completion!.precheck, undefined); assert.equal(task(g, g).completion!.precheckRequired, true);
  throwsCode(() => recordCompletion(g.store, "1", bg.token), "COMPLETION_FAILED", /without a passing 'esspi complete-precheck'/);
  assert.equal(task(g, g).state, "COMPLETING"); assert.ok(task(g, g).completion!.failure);
});

test("two teams completing at once: each stamp is its own; one team's precheck or failure never allows, blocks or invalidates the other's commit", () => {
  const h = world(); const a = plan(h, "1", "Dark mode"), b = plan(h, "2", "Wishlist");
  assert.ok(approvePlan(h, a).ok); assert.ok(approvePlan(h, b).ok); toApproval(h, a); toApproval(h, b);
  const ba = beginCompletion(h.store, "1"), bb = beginCompletion(h.store, "2");
  assert.notEqual(ba.token, bb.token);
  stageComplete(h, a); stageComplete(h, b);
  assert.equal(completePrecheck(h.store, "1", ba.token).ok, true);
  assert.equal(commitDecision(h, a).decision, "allow"); assert.match(denyReason(commitDecision(h, b)), /has not checked/, "team 1's stamp does not unlock team 2");
  throwsCode(() => completePrecheck(h.store, "2", ba.token), "LEASE_MISMATCH");                          // a lease from another team is never accepted
  const wt2 = task(h, b).worktree; writeFileSync(join(wt2, "stray.txt"), "x");
  assert.equal(completePrecheck(h.store, "2", bb.token).ok, false, "team 2 has a problem");
  assert.equal(commitDecision(h, a).decision, "allow", "team 1 is untouched by team 2's failed precheck");
  rmSync(join(wt2, "stray.txt")); assert.equal(completePrecheck(h.store, "2", bb.token).ok, true);
  assert.equal(commitDecision(h, b).decision, "allow");
  sh(task(h, a).worktree, "commit", "-q", "-m", "feat: a"); sh(task(h, b).worktree, "commit", "-q", "-m", "feat: b");
  assert.equal(recordCompletion(h.store, "2", bb.token).next, "PUBLISHING"); assert.equal(recordCompletion(h.store, "1", ba.token).next, "PUBLISHING");
});
