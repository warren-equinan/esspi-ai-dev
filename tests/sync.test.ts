import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import {
  advance, conflictPropose, openStore, planSubmit, reportPrepare, setProviderOverride, startTeam, syncComplete, syncTask, verifyRecord,
} from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { git, isClean, simulateMerge } from "../plugins/esspi-ai-dev/engine/git.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, fakeProvider, hostedAs, makeFixture, sh } from "./helpers.ts";

const PASS = { checks: [{ name: "unit", required: true, status: "passed" as const }], findings: [] };

function boot(teams = ["1"]) {
  const f = makeFixture();
  const store = openStore(f.work);
  const tasks = teams.map((n) => startTeam(store, { team: n, title: `Task ${n}` }));
  const prov = fakeProvider();
  setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, tasks, prov };
}
const approvePlan = (store: Store, t: Task) => {
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nChange app.txt line one. Acceptance: it differs.");
  planSubmit(store, t.team, join(t.runDir, "plan.md"), ["app.txt"]);
  recordDecision(store, { team: t.team, type: "plan", decision: "approve" });
};

test("monitor: PR merged on GitHub (incl. squash) completes ONLY with provider evidence, frees the team; other teams unaffected", () => {
  const { store, tasks, prov } = boot(["1", "2"]);
  const [t1, t2] = tasks as [Task, Task];
  store.mutate((s) => { s.tasks[t1.id]!.pr = { number: 7, url: "u", state: "OPEN" }; s.tasks[t1.id]!.state = "WAITING_HUMAN_MERGE"; });
  prov.prs.set(7, { number: 7, state: "OPEN", ci: "PASSING", reviewDecision: "APPROVED" });
  tick(store, { force: true });
  assert.equal(store.task(t1.id).state, "WAITING_HUMAN_MERGE");                       // open PR is not complete
  prov.prs.set(7, { number: 7, state: "MERGED", mergedAt: "2026-12-03T00:00:00Z", mergeCommit: "abc" });
  const r = tick(store, { force: true });
  assert.ok(r.changes.some((c) => /MERGED/.test(c)));
  assert.equal(store.task(t1.id).state, "COMPLETED");
  assert.equal(store.read().teams["1"]!.activeTaskId, null);
  assert.equal(store.task(t2.id).state, "INITIALIZING");
});

test("monitor: CLOSED-unmerged is not complete; UNKNOWN/offline provider is unknown, never clean or merged", () => {
  const { store, tasks, prov } = boot(["1", "2"]);
  const [t1, t2] = tasks as [Task, Task];
  store.mutate((s) => { s.tasks[t1.id]!.pr = { number: 7, state: "OPEN" }; s.tasks[t1.id]!.state = "WAITING_CI"; s.tasks[t2.id]!.pr = { number: 8, state: "OPEN" }; s.tasks[t2.id]!.state = "WAITING_CI"; });
  prov.prs.set(7, { number: 7, state: "CLOSED", mergedAt: null });
  prov.offline = false;
  tick(store, { force: true });
  assert.equal(store.task(t1.id).state, "BLOCKED");
  assert.match(store.task(t1.id).blockedReason!, /without merge/);
  prov.offline = true;
  tick(store, { force: true });
  assert.equal(store.task(t2.id).pr?.state, "UNKNOWN");
  assert.equal(store.task(t2.id).state, "WAITING_CI");
});

test("monitor: offline git remote -> stale/unknown with backoff, nothing changes; recovers and reconciles missed target moves", () => {
  const { f, store, tasks } = boot(["1"]);
  const t = tasks[0]!;
  const good = sh(f.work, "remote", "get-url", "origin");
  tick(store, { force: true });
  sh(f.work, "remote", "set-url", "origin", join(f.root, "gone.git"));
  const off = tick(store, { force: true });
  assert.equal(off.offline, true);
  assert.ok(store.read().monitor.failures >= 1);
  assert.equal(store.task(t.id).state, "INITIALIZING");
  sh(f.work, "remote", "set-url", "origin", good);
  advanceOrigin(f, "x.txt", "while offline\n");
  const on = tick(store, { force: true });
  assert.ok(on.changes.some((c) => /moved/.test(c)));
  assert.equal(store.task(t.id).sync.state, "STALE");
});

test("monitor: target move events are deduplicated by ref+sha; unrelated-PR target updates still mark teams stale", () => {
  const { f, store } = boot(["1", "2"]);
  tick(store, { force: true });
  advanceOrigin(f, "y.txt", "unrelated PR merged\n");
  assert.ok(tick(store, { force: true }).changes.some((c) => /moved/.test(c)));
  const again = tick(store, { force: true });
  assert.equal(again.changes.filter((c) => /moved/.test(c)).length, 0);
  const s = store.read();
  assert.deepEqual(Object.values(s.tasks).map((t) => t.sync.state), ["STALE", "STALE"]);
});

test("clean sync: merge simulation does not touch the worktree; sync merges target in (no rebase), invalidates approval, requires re-verification", () => {
  const { f, store, tasks } = boot();
  const t = tasks[0]!;
  approvePlan(store, t);
  commitIn(t.worktree, "feature.txt", "mine\n");
  advance(store, "1", "VERIFYING");
  verifyRecord(store, "1", PASS);
  writeFileSync(join(t.runDir, "b.md"), "body");
  reportPrepare(store, "1", { title: "T", bodyFile: join(t.runDir, "b.md") });
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  store.mutate((s) => { s.tasks[t.id]!.state = "WAITING_PR_CREATION_APPROVAL"; });   // developer is still reviewing; approval pending publish
  const head = sh(t.worktree, "rev-parse", "HEAD");
  advanceOrigin(f, "other.txt", "elsewhere\n");
  git(f.work, ["fetch", "-q", "origin"]);
  const sim = simulateMerge(store.ctx.repoRoot, "origin/main", t.branch);
  assert.equal(sim.status, "clean");
  assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head); assert.ok(isClean(t.worktree));   // simulation left it alone
  const r = syncTask(store, "1");
  assert.equal(r.result, "SYNCED");
  const after = store.task(t.id);
  assert.equal(after.state, "VERIFYING"); assert.equal(after.report, undefined); assert.equal(after.verification, undefined);
  assert.ok(existsSync(join(t.worktree, "other.txt")) && existsSync(join(t.worktree, "feature.txt")));
  assert.equal(sh(t.worktree, "rev-list", "--merges", "--count", "HEAD"), "1");               // merge commit, not a rebase
});

test("sync defers while an agent is working, and blocks (without discarding anything) on uncommitted edits", () => {
  const { f, store, tasks } = boot();
  const t = tasks[0]!;
  approvePlan(store, t);                                                                          // DEVELOPING
  advanceOrigin(f, "other.txt", "x\n");
  assert.equal(syncTask(store, "1").result, "DEFERRED");
  store.mutate((s) => { s.tasks[t.id]!.state = "PAUSED"; s.tasks[t.id]!.resumeTo = "DEVELOPING"; });
  writeFileSync(join(t.worktree, "wip.txt"), "unsaved agent work\n");
  const r = syncTask(store, "1");
  assert.equal(r.result, "BLOCKED");
  assert.equal(readFileSync(join(t.worktree, "wip.txt"), "utf8"), "unsaved agent work\n");
});

test("conflict path: simulated without touching files, proposal needs approval tied to base/head; stale proposals die when the target moves", () => {
  const { f, store, tasks } = boot();
  const t = tasks[0]!;
  approvePlan(store, t);
  commitIn(t.worktree, "app.txt", "MINE1\nline2\nline3\n");
  store.mutate((s) => { s.tasks[t.id]!.state = "PAUSED"; s.tasks[t.id]!.resumeTo = "DEVELOPING"; });  // safe checkpoint
  advanceOrigin(f, "app.txt", "THEIRS1\nline2\nline3\n");
  const head = sh(t.worktree, "rev-parse", "HEAD");
  const r = syncTask(store, "1");
  assert.equal(r.result, "CONFLICT"); assert.match(r.detail, /app\.txt/);
  assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head); assert.ok(isClean(t.worktree));
  assert.equal(readFileSync(join(t.worktree, "app.txt"), "utf8"), "MINE1\nline2\nline3\n");           // nothing changed in the worktree
  writeFileSync(join(t.runDir, "c.md"), "# Resolution\nKeep both: THEIRS1 header then MINE1 note. Risk: low. Tests: rerun unit.");
  conflictPropose(store, "1", join(t.runDir, "c.md"));
  assert.equal(store.task(t.id).sync.state, "WAITING_CONFLICT_APPROVAL");
  // A merge before approval is refused by the guard
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "git merge origin/main" }, cwd: t.worktree }).decision, "deny");
  // Target moves again: the proposal is stale and its approval can no longer be given
  advanceOrigin(f, "more.txt", "newer\n", "later work");
  tick(store, { force: true });
  assert.equal(store.task(t.id).sync.state, "STALE");
  assert.equal(store.task(t.id).conflict, undefined);
  assert.match(recordDecision(store, { team: "1", type: "conflicts", decision: "approve" }).message, /not waiting/);
});

test("approved conflict resolution: merge allowed only now, markers rejected, then re-verification required", () => {
  const { f, store, tasks } = boot();
  const t = tasks[0]!;
  approvePlan(store, t);
  commitIn(t.worktree, "app.txt", "MINE1\nline2\nline3\n");
  store.mutate((s) => { s.tasks[t.id]!.state = "PAUSED"; s.tasks[t.id]!.resumeTo = "DEVELOPING"; });
  advanceOrigin(f, "app.txt", "THEIRS1\nline2\nline3\n");
  assert.equal(syncTask(store, "1").result, "CONFLICT");
  writeFileSync(join(t.runDir, "c.md"), "# Resolution\nCombine both lines. Risk low. Test plan: unit tests.");
  conflictPropose(store, "1", join(t.runDir, "c.md"));
  assert.ok(recordDecision(store, { team: "1", type: "conflicts", decision: "approve" }).ok);
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "git merge origin/main" }, cwd: t.worktree }).decision, "allow");
  git(t.worktree, ["merge", "--no-edit", "origin/main"]);                                              // leaves conflict markers
  assert.throws(() => syncComplete(store, "1"), /Commit the resolution|markers/);
  writeFileSync(join(t.worktree, "app.txt"), "THEIRS1 + MINE1\nline2\nline3\n");
  sh(t.worktree, "add", "-A"); sh(t.worktree, "commit", "-q", "--no-edit");
  const done = syncComplete(store, "1");
  assert.equal(done.result, "SYNCED");
  assert.equal(store.task(t.id).sync.state, "VERIFYING");
  assert.equal(store.task(t.id).state, "PAUSED");                  // stays at its checkpoint; development resumes, verification is still required before any report
  assert.equal(store.task(t.id).verification, undefined);
  assert.equal(store.task(t.id).report, undefined);
});
