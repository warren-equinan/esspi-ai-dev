// Beta.8: Blueprint's /complete runs AFTER PR Creation Approval and BEFORE the push. The spec stays active through development, verification, the preview and revisions;
// the approval authorizes completion and the PR together; the engine validates what /complete left behind before anything leaves the machine.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginCompletion, completeFail, completePrecheck, completionStatus, completionStatusText, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, describePending, openStore, planSubmit, publish, reportPrepare, resume, setProviderOverride, startTeam, stop, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { handlePrompt, handleSessionStart } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { recoverTask } from "../plugins/esspi-ai-dev/engine/recover.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { spawn } from "node:child_process";
import { advanceOrigin, BIN, commitIn, fakeProvider, hostedAs, makeFixture, sh, type FakeProvider, type Fixture } from "./helpers.ts";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const STUB = "# Current Feature\n\n> **Generated file.** Holds the one feature or fix being built in this checkout.\n\n_Nothing in progress. Run `/feature` or `/fix` to start._\n";
const specText = (extra = "") => `# Feature: Header

**From build-plan:** feature 1
**Build attempt:** 1
**Status:** not started
**Branch:** \`feature/header\`

## Goal

A responsive header with navigation.

## Design reference

${extra || "- none"}

## In scope

- Responsive nav with 5 links.

## Out of scope

- Everything else.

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
const archiveOf = (spec: string, head: string, branch: string, over: Record<string, unknown> = {}) => {
  const note = { schemaVersion: 2, specBytes: Buffer.byteLength(spec), specSha256: sha(spec), branch: `refs/heads/${branch}`, head, baseRef: "refs/heads/main", baseCommit: head, sourceTree: "c".repeat(40), landing: "pull-request", absentOptional: [], ...over };
  return `${spec}\n\n<!-- blueprint:completion ${JSON.stringify(note)} -->\n\n## Findings\n\nnone\n\n## Try it now\n\nOpen the page.\n`;
};
const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}${re ? ` ${re}` : ""}`);
const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");

interface H { f: Fixture; store: Store; t: Task; prov: FakeProvider; spec: string }
function boot(opts: { spec?: string; noSpec?: boolean } = {}): H {
  const f = makeFixture();
  const store = openStore(f.work);
  const prov = fakeProvider(); setProviderOverride(prov);
  const t0 = startTeam(store, { team: "1", title: "Header" });
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const spec = opts.noSpec ? "" : (opts.spec ?? specText());
  if (!opts.noSpec) { mkdirSync(join(t0.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t0.worktree), spec); sh(t0.worktree, "add", "-A"); sh(t0.worktree, "commit", "-q", "-m", "spec"); }
  writeFileSync(join(t0.runDir, "plan.md"), "# Plan\nBuild the header test-first. Acceptance: nav renders 5 links.");
  planSubmit(store, "1", join(t0.runDir, "plan.md"), ["components/Header.tsx"]);
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  return { f, store, t: store.task(t0.id), prov, spec };
}
/** Develop, verify and prepare the report; the spec is still the active spec (no /complete yet). */
function toReport(h: H, code = "export const H = 1;\n"): string {
  commitIn(h.t.worktree, "components/Header.tsx", code);
  advance(h.store, "1", "VERIFYING");
  assert.equal(verifyRecord(h.store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(h.t.runDir, "body.md"), "Adds the header.\n");
  return reportPrepare(h.store, "1", { title: "Add header", bodyFile: join(h.t.runDir, "body.md") }).hash;
}
const approve = (h: H) => recordDecision(h.store, { team: "1", type: "pr", decision: "approve" });
const task = (h: H) => h.store.task(h.t.id);

/** What a correct Blueprint 1.17 /complete leaves behind: ONE work commit holding the archive, the checked-off build-plan item and the reset spec. */
function simulateComplete(h: H, o: { stage?: "commit" | "staged"; extra?: (wt: string) => void; plan?: (t: string) => string } = {}): void {
  const wt = h.t.worktree; const head = sh(wt, "rev-parse", "HEAD");
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true });
  writeFileSync(join(wt, "blueprint", "history", "features", "01-header.md"), archiveOf(h.spec, head, h.t.branch));
  const plan = join(wt, "blueprint", "build-plan.md");
  writeFileSync(plan, (o.plan ?? ((t) => t.replace("- [ ] 1. **Header**", "- [x] 1. **Header**")))(readFileSync(plan, "utf8")));
  writeFileSync(specFile(wt), STUB);
  o.extra?.(wt);
  sh(wt, "add", "-A");
  if ((o.stage ?? "commit") === "commit") {
    const lease = h.store.task(h.t.id).completion?.lease;                                                 // the orchestrator's own order: precheck what is staged (a failure is simply left unstamped), then commit
    if (lease) { try { completePrecheck(h.store, h.t.team, lease.token); } catch { /* the test's own record step reports what is wrong */ } }
    sh(wt, "commit", "-q", "-m", "feat: header");
  }
}
const lsRemote = (h: H) => sh(h.f.work, "ls-remote", "--heads", "origin", h.t.branch);

test("the spec stays active and the tree clean through verification, preview and the report; the report says what the approval will do; nothing is archived yet", () => {
  const h = boot();
  toReport(h);
  assert.equal(task(h).state, "WAITING_PR_CREATION_APPROVAL");
  assert.match(readFileSync(specFile(h.t.worktree), "utf8"), /# Feature: Header/);                                // still the real spec
  assert.equal(existsSync(join(h.t.worktree, "blueprint", "history", "features", "01-header.md")), false);
  assert.equal(task(h).completion, undefined, "no completion record exists before the approval");
  const report = readFileSync(task(h).report!.file, "utf8");
  assert.match(report, /## What your approval does/); assert.match(report, /Runs Blueprint's \/complete/); assert.match(report, /IS Blueprint's commit approval/); assert.match(report, /NOT a merge/);
  assert.match(describePending(task(h))!.what, /runs Blueprint's \/complete, then push \+ open PR/);
  throwsCode(() => beginCompletion(h.store, "1"), "WRONG_STATE");                                                   // /complete cannot be started before the approval
  throwsCode(() => publish(h.store, "1"), "NOT_APPROVED");
});

test("a dirty tree is refused with the right instruction (checkpoint commits, never /complete), and a revision before approval keeps the spec active", () => {
  const h = boot();
  commitIn(h.t.worktree, "components/Header.tsx", "export const H = 1;\n");
  advance(h.store, "1", "VERIFYING"); verifyRecord(h.store, "1", PASS);
  writeFileSync(join(h.t.worktree, "components", "Header.tsx"), "export const H = 2; // dirty\n");
  writeFileSync(join(h.t.runDir, "body.md"), "b");
  throwsCode(() => reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") }), "DIRTY", /checkpoint commits[\s\S]*Do NOT run Blueprint's \/complete/);
  sh(h.t.worktree, "checkout", "--", "components/Header.tsx");
  reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") });
  // the developer asks for a change after the preview: a revision cycle, with no archive and the spec untouched
  const hook = handlePrompt({ prompt: '/esspi-ai-dev:coordinator team1 revise pr "make the nav 6 links"', cwd: h.t.worktree });
  assert.match(hook.additionalContext ?? "", /RECORDED/); assert.equal(task(h).state, "PROPOSING_REVISIONS");
  assert.equal(existsSync(join(h.t.worktree, "blueprint", "history", "features", "01-header.md")), false);
  assert.match(readFileSync(specFile(h.t.worktree), "utf8"), /# Feature: Header/);
});

test("PR Creation Approval claims the completion atomically and moves to COMPLETING; nothing can be published until the engine validates it", () => {
  const h = boot(); toReport(h);
  const hook = handlePrompt({ prompt: "/esspi-ai-dev:coordinator team1 approve pr", cwd: h.t.worktree });
  assert.match(hook.additionalContext ?? "", /authorizes BOTH Blueprint's \/complete AND the push \+ PR[\s\S]*complete-begin team1/);
  const t = task(h); assert.equal(t.state, "COMPLETING");
  assert.equal(t.completion?.state, "claimed"); assert.equal(t.completion?.attempts, 0); assert.equal(t.completion?.reviewedHead, t.report!.headSha);
  throwsCode(() => publish(h.store, "1"), "NOT_APPROVED");                                                         // wrong state: not PUBLISHING
  assert.throws(() => h.store.mutate((s) => transition(s, s.tasks[h.t.id]!, "PUBLISHING", { store: h.store })), /GATE_COMPLETION|not been validated/);
  assert.equal(lsRemote(h), "");
  assert.equal(h.prov.created.length, 0);
});

test("happy path: begin -> /complete (one work commit) -> record -> publish; the approval is not asked again and the PR contains the archive", () => {
  const h = boot(); const hash = toReport(h); approve(h);
  const b = beginCompletion(h.store, "1");
  assert.ok(b.run); assert.equal(b.phase, "not-started"); assert.match(b.message, /PR Creation Approval is the commit approval/); assert.match(b.message, /STOP before Step 3/);
  simulateComplete(h);
  const r = recordCompletion(h.store, "1", b.token);
  assert.equal(r.next, "PUBLISHING");
  const t = task(h);
  assert.equal(t.state, "PUBLISHING"); assert.equal(t.completion?.state, "validated"); assert.equal(t.report!.hash, hash, "the approved hash is unchanged by completion");
  assert.equal(t.completion?.archive, "blueprint/history/features/01-header.md");
  assert.equal(h.store.read().approvals.filter((a) => a.type === "pr").length, 1, "no second approval was needed");
  const out = publish(h.store, "1");
  assert.equal(out.created, true); assert.match(lsRemote(h), new RegExp(h.t.branch));
  assert.match(sh(h.f.work, "show", `origin/${h.t.branch}:blueprint/history/features/01-header.md`), /blueprint:completion/);
  assert.equal(task(h).state, "WAITING_CI");
  assert.throws(() => h.store.mutate((s) => transition(s, s.tasks[h.t.id]!, "COMPLETED", { store: h.store })), /merged/);   // still only a confirmed merge completes the task
});

test("two sessions: a live lease refuses the second one; the token renews; an expired lease can be taken over and the old token is then useless", () => {
  const h = boot(); toReport(h); approve(h);
  const a = beginCompletion(h.store, "1");
  throwsCode(() => beginCompletion(h.store, "1"), "COMPLETION_IN_PROGRESS");                                         // a second session
  throwsCode(() => beginCompletion(h.store, "1", { token: "L-wrong" }), "COMPLETION_IN_PROGRESS");
  const renewed = beginCompletion(h.store, "1", { token: a.token }); assert.equal(renewed.token, a.token); assert.equal(task(h).completion!.attempts, 1, "a renewal is not a new attempt");
  h.store.mutate((s) => { s.tasks[h.t.id]!.completion!.lease!.heartbeatAt = new Date(Date.now() - 60 * 60_000).toISOString(); });   // the first session died an hour ago
  const b = beginCompletion(h.store, "1"); assert.notEqual(b.token, a.token); assert.equal(task(h).completion!.attempts, 2);
  simulateComplete(h);
  throwsCode(() => recordCompletion(h.store, "1", a.token), "LEASE_MISMATCH");
  throwsCode(() => completeFail(h.store, "1", a.token, "x", false), "LEASE_MISMATCH");
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
});

test("interrupted completion: the phase comes from Git and Blueprint's own recovery is used; no duplicate archive, build-plan update or commit is ever accepted", () => {
  const h = boot(); toReport(h); approve(h);
  const a = beginCompletion(h.store, "1");
  simulateComplete(h, { stage: "staged" });                                                                           // the session died after logging, before the work commit
  h.store.mutate((s) => { s.tasks[h.t.id]!.completion!.lease!.heartbeatAt = new Date(Date.now() - 60 * 60_000).toISOString(); });
  const b = beginCompletion(h.store, "1");
  assert.ok(b.run); assert.equal(b.phase, "archiving"); assert.match(b.message, /recovery contract/); assert.match(b.message, /second archive/);
  assert.equal(completionStatus(h.store, task(h)).kind, "partial");
  throwsCode(() => recordCompletion(h.store, "1", b.token), "COMPLETION_FAILED");                                     // not committed: refused, nothing pushed
  assert.equal(lsRemote(h), "");
  const r = beginCompletion(h.store, "1", { retry: true });                                                           // the refused record cleared the lease; another attempt takes a new one
  assert.equal(completePrecheck(h.store, "1", r.token).ok, true);                                                      // recovery follows the same order: the staged work is checked first
  sh(h.t.worktree, "commit", "-q", "-m", "feat: header");                                                             // Blueprint's recovery finishes the commit
  const c = beginCompletion(h.store, "1", { token: r.token, retry: true });
  assert.equal(c.run, false); assert.match(c.message, /Do NOT run \/complete again/);                                 // already committed: nothing to run again
  assert.equal(recordCompletion(h.store, "1", c.token).next, "PUBLISHING");
  void a;
  // a duplicate /complete (a second, extra commit) is rejected by the engine even if a session ignored the instruction
  const d = boot(); toReport(d); approve(d); const e = beginCompletion(d.store, "1");
  simulateComplete(d); writeFileSync(join(d.t.worktree, "blueprint", "build-plan.md"), readFileSync(join(d.t.worktree, "blueprint", "build-plan.md"), "utf8") + "\n"); sh(d.t.worktree, "commit", "-qam", "feat: header again");
  throwsCode(() => recordCompletion(d.store, "1", e.token), "COMPLETION_FAILED", /exactly ONE work commit/);
  assert.equal(task(d).state, "COMPLETING"); throwsCode(() => publish(d.store, "1"), "NOT_APPROVED"); assert.equal(lsRemote(d), "");
});

test("a finished completion is never run again, and a second begin after validation says so", () => {
  const h = boot(); toReport(h); approve(h);
  const a = beginCompletion(h.store, "1"); simulateComplete(h); recordCompletion(h.store, "1", a.token);
  throwsCode(() => beginCompletion(h.store, "1"), "WRONG_STATE", /Completion is not needed or already validated/);
});

test("/complete failing blocks PR creation with the exact reason; a retry needs the developer; a gate that needs code invalidates the approval", () => {
  const h = boot(); toReport(h); approve(h);
  const a = beginCompletion(h.store, "1");
  const msg = completeFail(h.store, "1", a.token, "P1 finding F-02 is open in blueprint/context/findings.md", false);
  assert.match(msg, /PR creation is blocked[\s\S]*F-02/);
  const t = task(h); assert.equal(t.state, "COMPLETING"); assert.match(t.completion!.failure!.reason, /F-02/); assert.equal(t.completion!.lease, undefined);
  throwsCode(() => publish(h.store, "1"), "NOT_APPROVED"); assert.equal(lsRemote(h), "");
  throwsCode(() => beginCompletion(h.store, "1"), "COMPLETION_FAILED", /F-02[\s\S]*--retry/);                      // never automatic
  const again = beginCompletion(h.store, "1", { retry: true }); assert.equal(again.run, true); assert.equal(task(h).completion!.attempts, 2);
  const out = completeFail(h.store, "1", again.token, "Verify command failed: npm test exited 1", true);
  assert.match(out, /approval was invalidated/);
  const after = task(h); assert.equal(after.state, "PROPOSING_REVISIONS"); assert.equal(after.report, undefined); assert.match(after.revisionFeedback ?? "", /Verify command failed/);
  assert.equal(h.store.read().approvals.filter((x) => x.type === "pr" && x.decision === "approve").length, 1);
});

test("/complete's own output is checked: an open P0/P1 in the ledger, a pending review, the wrong build-plan item and a foreign landing are all refused", () => {
  const cases: Array<[string, Parameters<typeof simulateComplete>[1], RegExp]> = [
    ["open P1 finding", { extra: (wt) => writeFileSync(join(wt, "blueprint", "context", "findings.md"), "# Findings\n\n### F-01 [P1] open - XSS in search\n") }, /unresolved P0\/P1/],
    ["pending review", { extra: (wt) => writeFileSync(join(wt, "blueprint", "context", "review.md"), "# Independent Review\n\n**Status:** pending\n") }, /review that is pending/],
    ["another item checked off", { plan: (t) => t.replace("- [ ] 1. **Header**", "- [x] 1. **Header**").replace("- [ ] 2. **Footer**", "- [x] 2. **Footer**") }, /not this task's/],
    ["item not checked off", { plan: (t) => t }, /not checked off/],
  ];
  for (const [name, o, re] of cases) {
    const h = boot(); toReport(h); approve(h); const a = beginCompletion(h.store, "1");
    simulateComplete(h, o);
    throwsCode(() => recordCompletion(h.store, "1", a.token), "COMPLETION_FAILED", re);
    assert.equal(task(h).state, "COMPLETING", name); assert.equal(lsRemote(h), "", name); assert.equal(h.prov.created.length, 0, name);
  }
});

test("a /complete that changes anything but its own bookkeeping is a MATERIAL change: the approval is invalidated and the reviewed implementation must be reviewed again", () => {
  const h = boot(); toReport(h); approve(h); const a = beginCompletion(h.store, "1");
  simulateComplete(h, { extra: (wt) => writeFileSync(join(wt, "components", "Header.tsx"), "export const H = 'changed during /complete';\n") });
  throwsCode(() => recordCompletion(h.store, "1", a.token), "COMPLETION_MATERIAL", /invalidated/);
  const t = task(h); assert.equal(t.state, "PROPOSING_REVISIONS"); assert.equal(t.report, undefined); assert.equal(t.verification, undefined);
  assert.match(t.revisionFeedback ?? "", /changed the reviewed implementation/); assert.equal(lsRemote(h), "");
});

test("prototypes/ may be deleted by /complete only when the approved spec names it; otherwise it is a material change", () => {
  const named = boot({ spec: specText("- Look from `prototypes/header.html` (throwaway).") });
  mkdirSync(join(named.t.worktree, "prototypes"), { recursive: true }); commitIn(named.t.worktree, "prototypes/header.html", "<h1>mock</h1>\n");
  toReport(named); approve(named); const a = beginCompletion(named.store, "1");
  simulateComplete(named, { extra: (wt) => rmSync(join(wt, "prototypes"), { recursive: true, force: true }) });
  assert.equal(recordCompletion(named.store, "1", a.token).next, "PUBLISHING");
  assert.notEqual(task(named).completion!.finalCodeId, task(named).completion!.reviewedCodeId, "the deletion changed the code identity, and that is recorded");
  assert.equal(publish(named.store, "1").created, true);                                                              // the approval still matches: it binds what was reviewed
  const unnamed = boot();
  mkdirSync(join(unnamed.t.worktree, "prototypes"), { recursive: true }); commitIn(unnamed.t.worktree, "prototypes/header.html", "<h1>mock</h1>\n");
  toReport(unnamed); approve(unnamed); const b = beginCompletion(unnamed.store, "1");
  simulateComplete(unnamed, { extra: (wt) => rmSync(join(wt, "prototypes"), { recursive: true, force: true }) });
  throwsCode(() => recordCompletion(unnamed.store, "1", b.token), "COMPLETION_MATERIAL", /does not name the prototypes folder/);
  assert.equal(task(unnamed).state, "PROPOSING_REVISIONS");
});

test("the target moving before /complete starts invalidates the approval and /complete is NOT run; moving during it keeps the valid completion and re-asks", () => {
  const h = boot(); toReport(h); approve(h);
  advanceOrigin(h.f, "other.txt", "x\n"); sh(h.f.work, "fetch", "-q", "origin");
  throwsCode(() => beginCompletion(h.store, "1"), "STALE_APPROVAL", /was NOT run/);
  // Beta.9: ESSPI itself synchronizes at this safe checkpoint (clean worktree, conflict-free merge) instead of just refusing; verification and the approval are renewed.
  assert.equal(task(h).state, "VERIFYING"); assert.equal(task(h).completion, undefined); assert.equal(task(h).report, undefined);
  assert.ok(sh(h.t.worktree, "merge-base", "--is-ancestor", "origin/main", "HEAD") === "", "the branch now contains the new target"); assert.equal(existsSync(join(h.t.worktree, "blueprint", "history", "features", "01-header.md")), false);

  const g = boot(); toReport(g); approve(g); const a = beginCompletion(g.store, "1");
  simulateComplete(g);
  advanceOrigin(g.f, "other.txt", "x\n");                                                                             // another team merged while /complete ran
  const r = recordCompletion(g.store, "1", a.token);
  assert.equal(r.next, "PREPARING_FINAL_REPORT"); assert.match(r.detail, /Do NOT run \/complete again/);
  assert.equal(task(g).completion!.state, "validated"); assert.equal(task(g).report, undefined);
  // sync, re-verify, new report, new approval: the earlier completion is still valid, so it is NOT run again and the PR goes out
  assert.equal(syncTask(g.store, "1").result, "SYNCED");
  assert.equal(task(g).state, "VERIFYING"); assert.equal(verifyRecord(g.store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  reportPrepare(g.store, "1", { title: "Add header", bodyFile: join(g.t.runDir, "body.md") });
  assert.match(readFileSync(task(g).report!.file, "utf8"), /was already done for this task[\s\S]*NOT run again/);
  approve(g); assert.equal(task(g).state, "PUBLISHING");
  assert.equal(publish(g.store, "1").created, true);
});

test("after the spec was archived, a code-only revision keeps the completion valid; a requirements change blocks publishing instead of silently skipping /complete", () => {
  const h = boot(); toReport(h); approve(h); const a = beginCompletion(h.store, "1"); simulateComplete(h); recordCompletion(h.store, "1", a.token); publish(h.store, "1");
  // CI feedback after the PR exists: a code-only change inside the approved contract
  h.store.mutate((s) => { const t = s.tasks[h.t.id]!; transition(s, t, "WAITING_HUMAN_REVIEW", { store: h.store }); });
  assert.equal(completionStatus(h.store, task(h)).kind, "valid");
  commitIn(h.t.worktree, "components/Header.tsx", "export const H = 3; // review fix\n");
  assert.equal(completionStatus(h.store, task(h)).kind, "valid", "the archive still matches the approved contract: the completion stays valid");
  // a requirements change: the active spec is a real work item again while the feature is already archived
  writeFileSync(specFile(h.t.worktree), h.spec.replace("- Everything else.", "- Everything else.\n- Billing.")); sh(h.t.worktree, "add", "-A"); sh(h.t.worktree, "commit", "-q", "-m", "spec again");
  const st = completionStatus(h.store, task(h)); assert.equal(st.kind, "invalid"); assert.match(st.kind === "invalid" ? st.reasons.join() : "", /archives this feature, but the active spec is a real work item again/);
});

test("tasks started under the older order keep working: an archive committed before the report is adopted at approval and goes straight to PUBLISHING", () => {
  const h = boot();
  commitIn(h.t.worktree, "components/Header.tsx", "export const H = 1;\n");
  simulateComplete(h);                                                                                                 // the older order: /complete before verification
  advance(h.store, "1", "VERIFYING"); verifyRecord(h.store, "1", PASS);
  writeFileSync(join(h.t.runDir, "body.md"), "b"); reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") });
  assert.match(readFileSync(task(h).report!.file, "utf8"), /already done for this task/);
  const r = approve(h); assert.equal(r.task!.state, "PUBLISHING"); assert.equal(task(h).completion?.adopted, true); assert.equal(task(h).completion?.state, "validated");
  assert.match(handlePrompt({ prompt: "/esspi-ai-dev:coordinator team1 approve pr", cwd: h.t.worktree }).additionalContext ?? "", /Decision NOT recorded/);   // not waiting any more
  assert.equal(publish(h.store, "1").created, true);
  // and a legacy task that is already PUBLISHING with no record at all can still publish (Git evidence decides)
  const g = boot();
  commitIn(g.t.worktree, "components/Header.tsx", "export const H = 1;\n"); simulateComplete(g);
  advance(g.store, "1", "VERIFYING"); verifyRecord(g.store, "1", PASS); writeFileSync(join(g.t.runDir, "body.md"), "b"); reportPrepare(g.store, "1", { title: "T", bodyFile: join(g.t.runDir, "body.md") });
  approve(g); g.store.mutate((s) => { s.tasks[g.t.id]!.completion = undefined; });
  assert.equal(publish(g.store, "1").created, true);
});

test("a task whose plan had no Blueprint spec has nothing to complete: the approval goes straight to PUBLISHING and the report says so", () => {
  const h = boot({ noSpec: true }); toReport(h);
  assert.match(readFileSync(task(h).report!.file, "utf8"), /\/complete will NOT run: no Blueprint spec was approved/);
  assert.equal(approve(h).task!.state, "PUBLISHING"); assert.equal(publish(h.store, "1").created, true);
});

test("stop, resume, crash and recovery: a paused team gives up its lease; resume returns to COMPLETING; a recovered worktree clears the old lease", () => {
  const h = boot(); toReport(h); approve(h); const a = beginCompletion(h.store, "1");
  stop(h.store, "1"); assert.equal(task(h).state, "PAUSED"); assert.equal(task(h).completion!.lease, undefined);
  throwsCode(() => recordCompletion(h.store, "1", a.token), "WRONG_STATE");
  resume(h.store, "1"); assert.equal(task(h).state, "COMPLETING");
  const b = beginCompletion(h.store, "1"); assert.notEqual(b.token, a.token);
  assert.match(handleSessionStart({ cwd: h.t.worktree }).additionalContext ?? "", /Blueprint's \/complete is authorized and in progress[\s\S]*complete-status team1/);
  // the worktree folder is deleted by hand mid-completion; the branch (and any committed bookkeeping) survives
  rmSync(h.t.worktree, { recursive: true, force: true }); sh(h.f.work, "worktree", "prune");
  const rep = recoverTask(h.store, "1"); assert.equal(rep.action, "recovered");
  assert.equal(task(h).state, "PAUSED"); assert.equal(task(h).resumeTo, "COMPLETING"); assert.equal(task(h).completion!.lease, undefined);
  resume(h.store, "1"); assert.equal(task(h).state, "COMPLETING");
  const c = beginCompletion(h.store, "1"); assert.equal(c.phase, "not-started"); simulateComplete(h);
  assert.equal(recordCompletion(h.store, "1", c.token).next, "PUBLISHING");
  assert.match(completionStatusText(h.store, "1"), /Completion: validated/);
});

test("guard: Blueprint files and the work commit are writable ONLY while COMPLETING; code edits, push, gh pr and merge never are; prototypes/ may be deleted only then", () => {
  const h = boot(); toReport(h);
  const wt = h.t.worktree;
  const g = (tool: string, input: Record<string, unknown>, agent?: string) => decide({ tool_name: tool, tool_input: input, cwd: wt, ...(agent ? { agent_type: agent } : {}) }).decision;
  const bp = { file_path: join(wt, "blueprint", "history", "features", "01-header.md"), content: "x" };
  assert.equal(task(h).state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(g("Write", bp), "deny", "the spec and Blueprint files are untouchable before the approval");
  assert.equal(g("Bash", { command: "rm -rf prototypes" }), "deny");
  mkdirSync(join(wt, "prototypes"), { recursive: true }); writeFileSync(join(wt, "prototypes", "a.html"), "x");
  assert.equal(g("Bash", { command: "git rm -r prototypes" }), "deny");
  approve(h); assert.equal(task(h).state, "COMPLETING");
  assert.equal(g("Write", bp), "allow");
  assert.equal(g("Bash", { command: "git rm -r prototypes" }), "allow");
  assert.equal(g("Edit", { file_path: join(wt, "blueprint", "build-plan.md"), old_string: "a", new_string: "b" }), "allow");
  assert.equal(g("Bash", { command: "rm -rf prototypes" }), "allow");
  assert.equal(g("Bash", { command: 'git commit -m "feat: header"' }), "deny", "Beta.13: the completion commit waits for the engine's precheck stamp (tests/complete-precheck.test.ts covers the allowed case)");
  assert.equal(g("Write", { file_path: join(wt, "components", "Header.tsx"), content: "x" }), "deny");
  assert.equal(g("Bash", { command: "rm -rf components" }), "deny");
  assert.equal(g("Bash", { command: "git push origin HEAD" }), "deny");
  assert.equal(g("Bash", { command: "gh pr create --fill" }), "deny");
  assert.equal(g("Bash", { command: "gh pr merge 3 --squash" }), "deny");
  assert.equal(g("Bash", { command: "esspi complete-begin team1" }), "allow");
  for (const v of ["complete-begin team1", "complete-record team1 --token x", "complete-fail team1 --token x --reason y", "complete-status team1"]) {
    assert.equal(g("Bash", { command: `esspi ${v}` }, "development"), "deny", `a sub-agent may not run esspi ${v}`);
    assert.equal(g("Bash", { command: `esspi ${v}` }, "verification"), "deny");
  }
  assert.equal(g("Bash", { command: "esspi complete-begin team2" }), "deny", "a session acts only on its own team");
});

test("live monitor: Blueprint Completion sits between PR Creation Approval and PR Creation and follows the new order", () => {
  const h = boot(); toReport(h);
  const stages = () => deriveStages(task(h), [], {}, new Date().toISOString());
  const byId = (id: string) => stages().find((s) => s.id === id)!;
  assert.deepEqual(stages().map((s) => s.id).slice(-6), ["preview", "prApproval", "blueprint", "prCreate", "merge", "complete"]);
  assert.equal(byId("prApproval").status, "awaiting"); assert.equal(byId("blueprint").status, "pending");
  approve(h);
  assert.equal(byId("prApproval").status, "done"); assert.equal(byId("blueprint").status, "running"); assert.equal(byId("prCreate").status, "pending");
  const a = beginCompletion(h.store, "1");
  completeFail(h.store, "1", a.token, "Verify failed", false);
  // Beta.15 (Phase 3): a failed, never-published completion with repairs left waits for the developer's repair request, which the monitor shows as Awaiting Developer Approval (it was "failed / Blocked" before).
  assert.equal(byId("blueprint").status, "awaiting"); assert.equal(byId("blueprint").detail, "Awaiting Developer Approval");
  const b = beginCompletion(h.store, "1", { retry: true }); simulateComplete(h); recordCompletion(h.store, "1", b.token);
  assert.equal(byId("blueprint").status, "done"); assert.equal(byId("blueprint").detail, "Validated"); assert.equal(byId("prCreate").status, "running");
  publish(h.store, "1");
  assert.equal(byId("prCreate").status, "done"); assert.equal(byId("merge").status, "awaiting");
  const n = boot({ noSpec: true }); toReport(n); approve(n);
  assert.equal(deriveStages(n.store.task(n.t.id), [], {}, new Date().toISOString()).find((s) => s.id === "blueprint")!.status, "skipped");
});

test("a revision requested BEFORE approval changes the report, so an older approval can never authorize /complete for newer code", () => {
  const h = boot(); const first = toReport(h);
  h.store.mutate((s) => { transition(s, s.tasks[h.t.id]!, "VERIFYING", { store: h.store }); });
  commitIn(h.t.worktree, "components/Header.tsx", "export const H = 2;\n");
  verifyRecord(h.store, "1", PASS);
  const second = reportPrepare(h.store, "1", { title: "Add header", bodyFile: join(h.t.runDir, "body.md") }).hash;
  assert.notEqual(first, second);
  assert.equal(task(h).completion, undefined);
  const r = recordDecision(h.store, { team: "1", type: "pr", decision: "approve", expectHash: first.slice(0, 8) });
  assert.equal(r.ok, false); assert.match(r.message, /Stale/);
  assert.equal(task(h).state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(approve(h).task!.state, "COMPLETING");
});

/** Run the real `esspi` binary, the way separate Claude sessions would. */
const esspi = (cwd: string, args: string[]): Promise<{ code: number; out: string; err: string }> => new Promise((res) => {
  const p = spawn(BIN, args, { cwd, env: { ...process.env } }); let out = "", err = "";
  p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { err += d; });
  p.on("close", (code) => res({ code: code ?? 1, out, err }));
});

test("simultaneous completion attempts from 6 sessions (real processes): exactly one gets the lease; the others are refused and nothing is duplicated", async () => {
  const h = boot(); toReport(h); approve(h);
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map(() => esspi(h.t.worktree, ["complete-begin", "team1"])));
  const winners = results.filter((r) => r.code === 0);
  const refused = results.filter((r) => r.code !== 0 && /already running for this task in another session/.test(r.err));
  assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.err)));
  assert.equal(refused.length, 5);
  assert.equal(task(h).completion!.attempts, 1, "one claim, one attempt");
  const token = /Lease token: (\S+)/.exec(winners[0]!.out)![1]!;
  simulateComplete(h);
  // two sessions race to validate with the same token: both see the same Git state, exactly one transition to PUBLISHING happens
  const rec = await Promise.all([esspi(h.t.worktree, ["complete-record", "team1", "--token", token]), esspi(h.t.worktree, ["complete-record", "team1", "--token", token])]);
  assert.ok(rec.some((r) => r.code === 0), JSON.stringify(rec.map((r) => r.err)));
  assert.equal(task(h).state, "PUBLISHING"); assert.equal(sh(h.t.worktree, "rev-list", "--count", `${task(h).completion!.reviewedHead}..HEAD`), "1");
});
