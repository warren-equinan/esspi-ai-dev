// Beta.11, headless dispatch (opt-in): the worker is driven against a stub `claude` (tests/fake-claude-conflict.mjs): no model, no tokens, no network.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { beginJob } from "../plugins/esspi-ai-dev/engine/conflictjob.ts";
import { dispatchHeadless, preflight, runJob } from "../plugins/esspi-ai-dev/engine/conflictrun.ts";
import { headSha, isClean } from "../plugins/esspi-ai-dev/engine/git.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, BIN, commitIn, fakeProvider, hostedAs, makeFixture, sh } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const scheduled = { force: true, scheduled: true } as const;
const MERGED_OK = "THEIRS1\nMINE1\nline2\nline3\n";
const FAKE = join(import.meta.dirname, "fake-claude-conflict.mjs");
const KEYS = ["ESSPI_CLAUDE_BIN", "FAKE_LOG", "FAKE_RESOLVE", "FAKE_MODE", "FAKE_LOGGED_IN", "FAKE_ESSPI", "ESSPI_JOB_TOKEN"];
afterEach(() => { for (const k of KEYS) delete process.env[k]; });

function boot(config: object = {}) {
  const f = makeFixture();
  const store = openStore(f.work);
  mkdirSync(store.ctx.stateDir, { recursive: true });
  writeFileSync(store.configFile, JSON.stringify({ conflicts: { dispatch: "headless", autoMinor: true }, ...config }));
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const wrapper = join(f.root, "claude"); writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`); chmodSync(wrapper, 0o755);
  const log = join(f.root, "fake.log");
  Object.assign(process.env, { ESSPI_CLAUDE_BIN: wrapper, FAKE_LOG: log, FAKE_ESSPI: BIN, FAKE_RESOLVE: JSON.stringify({ "app.txt": MERGED_OK }) });
  preflight(true);
  return { f, store, t, prov, log };
}
type H = ReturnType<typeof boot>;
const task = (h: H): Task => h.store.task(h.t.id);
type Run = { argv: string[]; cwd: string; role: string; token?: string };
const all = (h: H): Run[] => (existsSync(h.log) ? readFileSync(h.log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const runs = (h: H): Run[] => all(h).filter((x) => x.role);                              // the agent runs
const canaries = (h: H): Run[] => all(h).filter((x) => !x.role);                         // the hook canary: no agent, one Bash call
const remoteTip = (h: H): string => sh(h.f.work, "ls-remote", "--heads", "origin", h.t.branch).split("\t")[0] ?? "";

function toPublishedWithConflict(h: H): void {
  const { store, t } = h;
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nChange app.txt line one.\nAcceptance: it differs.");
  planSubmit(store, t.team, join(t.runDir, "plan.md"), ["app.txt"]);
  assert.ok(recordDecision(store, { team: t.team, type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "app.txt", "MINE1\nline2\nline3\n");
  advance(store, t.team, "VERIFYING");
  assert.equal(verifyRecord(store, t.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  reportPrepare(store, t.team, { title: "Add header", bodyFile: join(t.runDir, "body.md") });
  assert.ok(recordDecision(store, { team: t.team, type: "pr", decision: "approve" }).ok);
  assert.equal(publish(store, t.team).created, true);
  tick(store, scheduled);
  advanceOrigin(h.f, "app.txt", "THEIRS1\nline2\nline3\n", "target change");
  tick(store, scheduled);
  assert.equal(task(h).conflictJob!.state, "queued");
}
const waitFor = async (cond: () => boolean, ms = 40_000): Promise<void> => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 100)); } };

test("doctor: the preflight asks the CLI itself, spends nothing, and says what is wrong", () => {
  const h = boot();
  const ok = preflight(true);
  assert.equal(ok.ok, true, ok.problems.join("; "));
  assert.ok(ok.info.some((l) => /no separate API key is needed/.test(l)));
  assert.ok(ok.info.some((l) => /plugin is enabled/.test(l)));
  assert.equal(runs(h).length, 0, "no model run");
  process.env.FAKE_LOGGED_IN = "0";
  const bad = preflight(true);
  assert.equal(bad.ok, false); assert.match(bad.problems.join(" "), /not logged in/);
  process.env.ESSPI_CLAUDE_BIN = join(h.f.root, "nope");
  assert.match(preflight(true).problems.join(" "), /not found/);
  delete process.env.FAKE_LOGGED_IN;
});

test("the chain: Development Agent resolves, the ENGINE checks and commits, Verification re-verifies, the report is prepared, and it stops at the developer's PR Creation Approval with nothing pushed", () => {
  const h = boot(); toPublishedWithConflict(h);
  const remote = remoteTip(h), oldHead = headSha(h.t.worktree);
  const msg = runJob(h.store, "1");
  assert.match(msg, /report ready for PR Creation Approval/);
  const t = task(h);
  assert.equal(t.state, "WAITING_PR_CREATION_APPROVAL"); assert.equal(t.verification?.passed, true); assert.ok(t.report);
  assert.equal(t.conflictJob!.state, "resolved"); assert.equal(t.conflictJob!.lease, undefined, "the lease is released");
  assert.equal(remoteTip(h), remote, "nothing was pushed"); assert.equal(h.prov.created.length, 1);
  assert.equal(sh(h.t.worktree, "show", "-s", "--format=%P", "HEAD").split(" ")[0], oldHead);
  assert.ok(isClean(h.t.worktree));
  const r = runs(h);
  assert.equal(r.length, 2, "exactly one Development run and one Verification run");
  assert.deepEqual(r.map((x) => x.role), ["esspi-ai-dev:development", "esspi-ai-dev:verification"]);
  for (const x of r) {
    assert.equal(x.cwd, h.t.worktree);
    assert.ok(x.argv.includes("-p")); assert.ok(!x.argv.includes("--dangerously-skip-permissions")); assert.ok(!x.argv.includes("--bare"));
    assert.equal(x.argv[x.argv.indexOf("--permission-mode") + 1], "acceptEdits");
    assert.equal(x.argv[x.argv.indexOf("--max-budget-usd") + 1], "2");
    assert.equal(x.argv[x.argv.indexOf("--output-format") + 1], "json");
    assert.ok(x.token && x.token.length >= 8, "the worker carries its lease token");
    assert.match(x.argv[x.argv.indexOf("--allowedTools") + 1]!, /Edit/);
  }
  assert.equal(r[0]!.token, r[1]!.token, "one lease for the whole chain");
  assert.equal(t.conflictJob!.runs!.length, 2);
  // the developer approves; the existing PR is updated, not a new one
  assert.ok(recordDecision(h.store, { team: "1", type: "pr", decision: "approve" }).ok);
  assert.equal(publish(h.store, "1").created, false); assert.equal(h.prov.created.length, 1);
  assert.equal(remoteTip(h), headSha(h.t.worktree));
});

test("configurable limits reach the CLI: budget, model, tools, timeout", () => {
  const h = boot({ conflicts: { dispatch: "headless", autoMinor: true, headless: { maxBudgetUsd: 0.5, model: "claude-haiku-5-5", allowedTools: ["Read", "Edit"], timeoutMinutes: 3 } } });
  toPublishedWithConflict(h);
  runJob(h.store, "1");
  const x = runs(h)[0]!;
  assert.equal(x.argv[x.argv.indexOf("--max-budget-usd") + 1], "0.5");
  assert.equal(x.argv[x.argv.indexOf("--model") + 1], "claude-haiku-5-5");
  assert.equal(x.argv[x.argv.indexOf("--allowedTools") + 1], "Read,Edit");
});

test("a resolution the engine rejects is not committed: the worker switches to a proposal and stops at Revision Approval", () => {
  const h = boot(); toPublishedWithConflict(h);
  process.env.FAKE_RESOLVE = JSON.stringify({ "app.txt": "THEIRS1\nline2\nline3\n" });       // took one side wholesale
  const head = headSha(h.t.worktree);
  const msg = runJob(h.store, "1");
  assert.match(msg, /proposal/);
  assert.equal(headSha(h.t.worktree), head); assert.ok(isClean(h.t.worktree));
  assert.equal(task(h).conflictJob!.state, "proposed"); assert.equal(task(h).state, "WAITING_REVISION_APPROVAL");
  assert.equal(task(h).conflictJob!.lease, undefined);
  assert.equal(runs(h).length, 2, "one resolve attempt, one proposal; no verification of anything");
  assert.ok(!runs(h).some((x) => x.role.endsWith("verification")));
});

test("without the developer's authorization even a headless worker only writes a proposal", () => {
  const h = boot({ conflicts: { dispatch: "headless", autoMinor: false } }); toPublishedWithConflict(h);
  const msg = runJob(h.store, "1");
  assert.match(msg, /proposal/);
  assert.equal(task(h).conflictJob!.state, "proposed"); assert.equal(task(h).state, "WAITING_REVISION_APPROVAL");
  assert.equal(runs(h).length, 1); assert.ok(isClean(h.t.worktree));
});

test("a failing run is retried a bounded number of times, leaves the branch untouched, then goes to the developer", () => {
  const h = boot({ maxRepairAttempts: 2 }); toPublishedWithConflict(h);
  process.env.FAKE_MODE = "fail";
  const head = headSha(h.t.worktree);
  assert.match(runJob(h.store, "1"), /resolve failed/);
  assert.equal(task(h).conflictJob!.state, "queued"); assert.equal(task(h).conflictJob!.attempts, 1);
  assert.equal(headSha(h.t.worktree), head); assert.ok(isClean(h.t.worktree)); assert.equal(task(h).state, "WAITING_CI");
  assert.match(runJob(h.store, "1"), /resolve failed/);
  assert.equal(task(h).conflictJob!.state, "needs-approval"); assert.equal(task(h).conflictJob!.attempts, 2);
  const notes = (h.store.read().notifications ?? []).filter((n) => /Headless conflict resolution failed/.test(n.text));
  assert.equal(notes.length, 2, "one notice per failed attempt, not per poll");
  assert.equal(runs(h).length, 2);
});

test("dispatch starts ONE worker per job, never a second while it runs, never for a team that is not at a safe checkpoint, never in queue mode", async () => {
  const h = boot(); toPublishedWithConflict(h);
  // not at a checkpoint: nothing
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "DEVELOPING"; });
  assert.deepEqual(dispatchHeadless(h.store), []);
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "WAITING_CI"; });
  process.env.FAKE_MODE = "slow";
  const first = dispatchHeadless(h.store);
  assert.equal(first.length, 1); assert.match(first[0]!, /started a headless conflict worker/);
  assert.deepEqual(dispatchHeadless(h.store), [], "the same job is not dispatched twice");
  // while the worker runs: a second worker and an interactive session are both refused, every monitor cycle changes nothing
  await waitFor(() => !!task(h).conflictJob?.lease);
  assert.equal(task(h).conflictJob!.lease!.mode, "headless");
  assert.match(runJob(h.store, "1"), /Nothing started/);
  assert.equal(beginJob(h.store, "1", { mode: "interactive" }).phase, "busy");
  for (let i = 0; i < 3; i++) { tick(h.store, scheduled); assert.deepEqual(dispatchHeadless(h.store), []); }
  assert.equal(task(h).conflictJob!.state, "running");
  await waitFor(() => task(h).state === "WAITING_PR_CREATION_APPROVAL");
  assert.equal(runs(h).length, 2, "one Development and one Verification run in total");
  assert.deepEqual(dispatchHeadless(h.store), [], "a resolved job is never dispatched again");
  assert.equal(task(h).conflictJob!.state, "resolved");
  // queue mode: no worker at all
  const q = boot({ conflicts: { dispatch: "queue", autoMinor: true } }); toPublishedWithConflict(q);
  assert.deepEqual(dispatchHeadless(q.store), []);
  assert.equal(runs(q).length, 0);
});

test("a restarted monitor or recovered session sees the finished job and dispatches nothing again", async () => {
  const h = boot(); toPublishedWithConflict(h);
  assert.equal(dispatchHeadless(h.store).length, 1);
  await waitFor(() => task(h).state === "WAITING_PR_CREATION_APPROVAL");
  // a restarted monitor / recovered session sees the same state and starts nothing
  const again = openStore(h.f.work);
  assert.deepEqual(dispatchHeadless(again), []);
  assert.equal(runs(h).length, 2);
});

test("hooks are PROVED before any job work: one cheap canary per worker run, with the same plugin folder, and nothing else is started if the guard did not run", () => {
  const h = boot(); toPublishedWithConflict(h);
  runJob(h.store, "1");
  assert.equal(canaries(h).length, 1, "one canary per worker run");
  const c = canaries(h)[0]!;
  assert.ok(c.argv.includes("--plugin-dir")); assert.equal(c.argv[c.argv.indexOf("--allowedTools") + 1], "Bash"); assert.equal(c.argv[c.argv.indexOf("--max-budget-usd") + 1], "0.1");
  assert.ok(!c.argv.includes("--agent"), "no agent: the cheapest possible run");
  for (const x of runs(h)) assert.equal(x.argv[x.argv.indexOf("--plugin-dir") + 1], join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "engine", ".."), "the worker runs the coordinator's own plugin folder");
  // hooks that do not load: the worker stops before it touches anything
  const bad = boot(); toPublishedWithConflict(bad);
  process.env.FAKE_HOOKS = "off";
  const head = headSha(bad.t.worktree);
  const msg = runJob(bad.store, "1");
  assert.match(msg, /Headless worker stopped.*hooks did not run/);
  assert.equal(runs(bad).length, 0, "no Development or Verification run"); assert.equal(canaries(bad).length, 1);
  assert.equal(headSha(bad.t.worktree), head); assert.ok(isClean(bad.t.worktree));
  assert.equal(task(bad).state, "WAITING_CI"); assert.equal(task(bad).conflictJob!.state, "needs-approval"); assert.equal(task(bad).conflictJob!.lease, undefined);
  assert.ok((bad.store.read().notifications ?? []).some((n) => /NOT started: .*hooks did not run/.test(n.text)));
  assert.deepEqual(dispatchHeadless(bad.store), [], "and it is never dispatched again: no repeated spending");
  assert.equal(beginJobPhase(bad), "propose", "the developer's session takes the proposal path");
});

test("a worker whose guard stops running mid-chain is not trusted: its run counts as a failure, nothing is committed", () => {
  const h = boot(); toPublishedWithConflict(h);
  process.env.FAKE_HOOKS = "canary-only";
  const head = headSha(h.t.worktree);
  assert.match(runJob(h.store, "1"), /resolve failed: the guard hooks did not run/);
  assert.equal(headSha(h.t.worktree), head); assert.ok(isClean(h.t.worktree));
  assert.equal(task(h).conflictJob!.state, "queued"); assert.equal(task(h).conflictJob!.attempts, 1);
});

test("the budget cap and the attempt limit are enforced: every run carries the cap, retries stop at maxRepairAttempts, and nothing is dispatched after that", () => {
  const h = boot({ conflicts: { dispatch: "headless", autoMinor: true, headless: { maxBudgetUsd: 0.25 } }, maxRepairAttempts: 1 }); toPublishedWithConflict(h);
  process.env.FAKE_MODE = "fail";
  runJob(h.store, "1");
  assert.equal(task(h).conflictJob!.state, "needs-approval");
  for (const x of runs(h)) assert.equal(x.argv[x.argv.indexOf("--max-budget-usd") + 1], "0.25");
  // one proposal attempt is still allowed after the resolve attempts; once those are used up the developer decides and no worker is started
  h.store.mutate((s) => { delete s.tasks[h.t.id]!.conflictJob!.dispatchedAt; s.tasks[h.t.id]!.conflictJob!.attempts = 2; });
  assert.deepEqual(dispatchHeadless(h.store), [], "attempts exhausted: no worker");
});
import { beginJob as beginJobFn } from "../plugins/esspi-ai-dev/engine/conflictjob.ts";
const beginJobPhase = (h: H): string => beginJobFn(h.store, "1", { mode: "interactive" }).phase;
