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
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { completeRepair } from "../plugins/esspi-ai-dev/engine/repair.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { DESCRIPTION_LIMIT, insertLine, nextFreeId, registrationLine, restoreRegistration, shortDescription, verdictFor } from "../plugins/esspi-ai-dev/engine/registration.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { commitIn, fakeProvider, guardDecision, hostedAs, makeFixture, sh, type FakeProvider, type Fixture } from "./helpers.ts";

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
  if ((o.stage ?? "commit") === "commit") sh(wt, "commit", "-q", "-m", `feat: ${x.title}`);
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

// ---- Beta.13: controlled repair of a failed, never-published completion --------------------------------------------------------------------------------------

const BAD = (spec: string) => spec.replace("*Done when:* it renders.", "*Done when:* it renders.\n  - Note: used the existing component.");
const typed = (h: H, team = "1") => recordAuthorization(h.store, { action: "complete-repair", scope: team, flags: [] });
const failedCompletion = (h: H, x: T): string => {
  const b = beginCompletion(h.store, x.team); simulateComplete(h, { ...x, spec: BAD(x.spec) });
  assert.throws(() => recordCompletion(h.store, x.team, b.token), (e: Error & { code?: string }) => e.code === "COMPLETION_FAILED");
  return b.token;
};
const rec = (h: H, x: T) => task(h, x).completion!;

test("a failed completion is repaired ONLY on the developer's typed request: nothing changes without it, then the rollback keeps the evidence, the approval, and Blueprint /complete runs again cleanly", () => {
  const h = boot(); toApproval(h, h);
  failedCompletion(h, h);
  const wt = task(h, h).worktree; const bad = sh(wt, "rev-parse", "HEAD"); const reviewed = rec(h, h).reviewedHead;
  assert.notEqual(bad, reviewed);
  const p = completeRepair(h.store, "1", { plan: true });
  assert.equal(p.ok, true, p.detail); assert.match(p.detail, /read-only, nothing was changed/); assert.match(p.detail, /repair completion/); assert.equal(sh(wt, "rev-parse", "HEAD"), bad);
  throwsCode(() => completeRepair(h.store, "1"), "NEEDS_YOUR_REQUEST", /repair completion/);
  assert.equal(sh(wt, "rev-parse", "HEAD"), bad, "no typed request: nothing happened"); assert.equal(rec(h, h).repairs, undefined);
  typed(h);
  const r = completeRepair(h.store, "1");
  assert.equal(r.mode, "repaired"); assert.equal(r.approvalKept, true, r.detail);
  assert.equal(sh(wt, "rev-parse", "HEAD"), reviewed); assert.equal(sh(wt, "status", "--porcelain"), "");
  const ev = rec(h, h).repairs![0]!;
  assert.equal(ev.phase, "done"); assert.equal(sh(wt, "rev-parse", ev.evidenceRef), bad, "the rejected completion is kept as a local ref");
  assert.match(readFileSync(ev.patch!, "utf8"), /Note: used the existing component/, "and as a patch");
  assert.equal(task(h, h).state, "COMPLETING"); assert.equal(rec(h, h).failure, undefined); assert.equal(rec(h, h).precheck, undefined);
  assert.equal(completionStatus(h.store, task(h, h)).kind, "none");
  throwsCode(() => completeRepair(h.store, "1"), "REPAIR_REFUSED", /no completion commit exists/);          // nothing left to roll back; the request was single use anyway
  // /complete again, from the start, done the right way
  const b = beginCompletion(h.store, "1"); assert.equal(b.run, true); assert.equal(b.phase, "not-started");
  stageComplete(h, h); assert.equal(completePrecheck(h.store, "1", b.token).ok, true);
  sh(wt, "commit", "-q", "-m", "feat: work");
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
});

test("refused, with nothing changed: published work, a pull request, an unknown publication status, a live lease, unrelated changes, a non-bookkeeping commit, no commit at all", () => {
  const cases: Array<[string, (h: H & T, wt: string) => void, RegExp]> = [
    ["remote branch exists", (h, wt) => { sh(wt, "push", "-q", "origin", `${task(h, h).branch}:${task(h, h).branch}`); }, /exists on the remote|contained in remote/],
    ["a pull request exists", (h) => { h.prov.findPrByBranch = () => ({ ok: true, detail: "ok", data: { number: 9, state: "OPEN" } }); }, /pull request already exists/],
    ["lookup fails (unknown)", (h) => { h.prov.findPrByBranch = () => ({ ok: false, detail: "PR lookup failed: offline" }); }, /publication status unknown/],
    ["a PR is recorded", (h) => { h.store.mutate((s) => { s.tasks[h.t.id]!.pr = { number: 3, url: "u", state: "OPEN" } as never; }); }, /pull request is recorded/],
    ["unrelated change", (_h, wt) => { writeFileSync(join(wt, "notes.txt"), "x"); }, /other staged, unstaged or untracked changes \(notes\.txt\)/],
  ];
  for (const [name, setup, re] of cases) {
    const h = boot(); toApproval(h, h); failedCompletion(h, h);
    const wt = task(h, h).worktree; const head = sh(wt, "rev-parse", "HEAD");
    setup(h, wt);
    const p = completeRepair(h.store, "1", { plan: true });
    assert.equal(p.ok, false, name); assert.match(p.problems.join("\n"), re, name);
    typed(h);
    throwsCode(() => completeRepair(h.store, "1"), "REPAIR_REFUSED", re);
    assert.equal(sh(wt, "rev-parse", "HEAD"), head, `${name}: HEAD untouched`); assert.equal(rec(h, h).repairs, undefined, name);
  }
  // live lease: a session is still working
  const a = boot(); toApproval(a, a); const b = beginCompletion(a.store, "1"); simulateComplete(a, { ...a, spec: BAD(a.spec) });
  assert.match(completeRepair(a.store, "1", { plan: true }).problems.join("\n"), /live lease/); void b;
  // more than bookkeeping: that is the revision loop
  const c = boot(); toApproval(c, c); beginCompletion(c.store, "1"); simulateComplete(c, c);
  commitIn(task(c, c).worktree, "components/Extra.tsx", "export const E = 1;\n", "extra");           // never recorded: the engine has not judged it yet
  assert.match(completeRepair(c.store, "1", { plan: true }).problems.join("\n"), /changed more than Blueprint's bookkeeping/);
  // once recorded, the same commit is a MATERIAL change: the approval is gone and the revision loop owns it, so a repair does not even apply
  const m = boot(); toApproval(m, m); const bm = beginCompletion(m.store, "1"); simulateComplete(m, m);
  commitIn(task(m, m).worktree, "components/Extra.tsx", "export const E = 1;\n", "extra");
  assert.throws(() => recordCompletion(m.store, "1", bm.token), (e: Error & { code?: string }) => e.code === "COMPLETION_MATERIAL");
  throwsCode(() => completeRepair(m.store, "1", { plan: true }), "WRONG_STATE");
  // no commit at all
  const d = boot(); toApproval(d, d); beginCompletion(d.store, "1");
  assert.match(completeRepair(d.store, "1", { plan: true }).problems.join("\n"), /no completion commit exists/);
});

test("interrupted repair: the evidence ref is never overwritten, the marker blocks every other change in this worktree, and --resume finishes from the recorded phase without a new request", () => {
  const h = boot(); toApproval(h, h); failedCompletion(h, h);
  const t = task(h, h); const wt = t.worktree; const bad = sh(wt, "rev-parse", "HEAD");
  sh(wt, "update-ref", `refs/esspi/recovery/${t.id}/1`, rec(h, h).reviewedHead);              // something else already sits at the evidence ref
  typed(h);
  throwsCode(() => completeRepair(h.store, "1"), "REPAIR_INCOMPLETE", /evidence/);
  assert.equal(sh(wt, "rev-parse", "HEAD"), bad, "nothing was rolled back without the evidence");
  assert.equal(rec(h, h).repairs![0]!.phase, "evidence");
  throwsCode(() => beginCompletion(h.store, "1"), "REPAIR_IN_PROGRESS");
  throwsCode(() => recordCompletion(h.store, "1", "x"), "REPAIR_IN_PROGRESS");
  assert.match(denyReason(decide({ tool_name: "Write", tool_input: { file_path: join(wt, "blueprint", "x.md"), content: "x" }, cwd: wt } as never)), /completion repair owns this worktree/);
  assert.match(denyReason(commitDecision(h, h)), /repair is in progress/);
  throwsCode(() => completeRepair(h.store, "1"), "REPAIR_IN_PROGRESS");                         // a second start is not a resume
  sh(wt, "update-ref", "-d", `refs/esspi/recovery/${t.id}/1`);                                 // the cause is fixed by the developer
  const r = completeRepair(h.store, "1", { resume: true });
  assert.equal(r.mode, "repaired"); assert.equal(sh(wt, "rev-parse", "HEAD"), rec(h, h).reviewedHead); assert.equal(sh(wt, "rev-parse", `refs/esspi/recovery/${t.id}/1`), bad);
  assert.equal(beginCompletion(h.store, "1").run, true);
});

test("the approval survives only while everything it stood on is true: a moved target ends it (normal sync/report loop), and repairs are limited to two per task", () => {
  const h = boot(); toApproval(h, h); failedCompletion(h, h);
  otherDev(h.f, (t) => t.replace("- [ ] 1. **Header**", "- [ ] 1. **Header**\n- [ ] 9. **Other feature**")); typed(h);
  const r = completeRepair(h.store, "1");
  assert.equal(r.approvalKept, false, r.detail); assert.match(r.detail, /did NOT survive/);
  const t = task(h, h);
  assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.report, undefined); assert.equal(t.completion, undefined); assert.equal(t.repairLog!.length, 1);
  assert.equal(sh(t.worktree, "rev-parse", "HEAD"), t.repairLog![0]!.reviewedHead); assert.equal(sh(t.worktree, "status", "--porcelain"), "");
  // the limit counts earlier records too
  const g = boot(); toApproval(g, g); failedCompletion(g, g);
  g.store.mutate((s) => { const e = { n: 1, phase: "done" as const, at: "", updatedAt: "", reviewedHead: "", fromHead: "", evidenceRef: "", paths: [], reason: "" }; s.tasks[g.t.id]!.completion!.repairs = [e, { ...e, n: 2 }]; });
  assert.match(completeRepair(g.store, "1", { plan: true }).problems.join("\n"), /already repaired 2 times/);
});

test("two teams: a repair of team 1 never reads, changes or invalidates team 2, and one team's typed request cannot repair another; agents cannot reset or repair across teams", () => {
  const h = world(); const a = plan(h, "1", "Dark mode"), b = plan(h, "2", "Wishlist");
  assert.ok(approvePlan(h, a).ok); assert.ok(approvePlan(h, b).ok); toApproval(h, a); toApproval(h, b);
  failedCompletion(h, a);
  const tb = beginCompletion(h.store, "2"); stageComplete(h, b); assert.equal(completePrecheck(h.store, "2", tb.token).ok, true);
  const before = JSON.stringify(task(h, b)); const headB = sh(task(h, b).worktree, "rev-parse", "HEAD");
  typed(h, "2");
  throwsCode(() => completeRepair(h.store, "1"), "NEEDS_YOUR_REQUEST");                          // team 2's request does not unlock team 1
  typed(h, "1");
  assert.equal(completeRepair(h.store, "1").mode, "repaired");
  assert.equal(JSON.stringify(task(h, b)), before, "team 2's record is byte-for-byte unchanged");
  assert.equal(sh(task(h, b).worktree, "rev-parse", "HEAD"), headB); assert.equal(commitDecision(h, b).decision, "allow", "team 2's stamp still unlocks its own commit");
  sh(task(h, b).worktree, "commit", "-q", "-m", "feat: b"); assert.equal(recordCompletion(h.store, "2", tb.token).next, "PUBLISHING");
  // guard: a session acts only on its own team, and cannot roll back by itself
  const wt1 = task(h, a).worktree;
  assert.equal(guardDecision(wt1, "esspi complete-repair team2 --plan"), "deny");
  assert.equal(guardDecision(wt1, "esspi complete-repair team1 --plan"), "allow");
  assert.equal(guardDecision(wt1, "git reset --soft HEAD~1"), "deny");
});

test("the typed request is recorded by the prompt hook only from the developer's own message (never from an agent), for that team only, and the engine consumes it once", () => {
  const h = boot(); toApproval(h, h); failedCompletion(h, h);
  const ask = (prompt: string, extra: Record<string, string> = {}) => handlePrompt({ prompt, cwd: h.f.work, ...extra });
  assert.equal(ask("/esspi-ai-dev:coordinator team1 repair completion", { agent_type: "development" }).additionalContext, undefined, "a sub-agent cannot create it");
  throwsCode(() => completeRepair(h.store, "1"), "NEEDS_YOUR_REQUEST");
  assert.match(ask("/esspi-ai-dev:coordinator team2 repair completion").additionalContext ?? "", /YOUR REQUEST IS RECORDED/);
  throwsCode(() => completeRepair(h.store, "1"), "NEEDS_YOUR_REQUEST");                              // another team's request does not count
  assert.match(ask("/esspi-ai-dev:coordinator team1 repair completion").additionalContext ?? "", /YOUR REQUEST IS RECORDED.*complete-repair 1/);
  assert.equal(completeRepair(h.store, "1").mode, "repaired");
  assert.equal((h.store.read().authorizations ?? []).filter((a) => a.action === "complete-repair" && a.scope === "1" && a.consumedAt).length, 1);
});
