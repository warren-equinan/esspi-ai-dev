// Worktree health, safe recovery and checkpoint archives.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, cancel, openStore, planSubmit, reportPrepare, resume, setProviderOverride, startTeam, stop, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { formatRecover, recoverTask, worktreeHealth } from "../plugins/esspi-ai-dev/engine/recover.ts";
import { archiveDirOf, restoreRunDir } from "../plugins/esspi-ai-dev/engine/rundir.ts";
import { BIN, commitIn, fakeProvider, makeFixture, sh } from "./helpers.ts";

const PASS = { checks: [{ name: "unit", required: true, status: "passed" as const }], findings: [] };
const PLAN = "# Plan\nBuild the header test-first. Acceptance: renders.";

function boot() {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Header" }); const t2 = startTeam(store, { team: "2", title: "Footer" });
  writeFileSync(join(t.runDir, "plan.md"), PLAN); planSubmit(store, "1", join(t.runDir, "plan.md"), ["h.ts"]);        // checkpoint: plan.md archived
  recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  commitIn(t.worktree, "header.ts", "export const h = 1;\n");                                                         // committed work
  return { f, store, t, t2 };
}
const gone = (f: { work: string }, t: { worktree: string }, how: "rm" | "git") => { if (how === "rm") rmSync(t.worktree, { recursive: true, force: true }); else sh(f.work, "worktree", "remove", "--force", t.worktree); };

test("health: a healthy worktree is OK; a hand-removed one is diagnosed (with the stale git registration when rm -rf was used)", () => {
  const { f, store, t } = boot();
  assert.deepEqual(worktreeHealth(store, store.task(t.id)).problems, []);
  gone(f, t, "rm");
  assert.deepEqual(worktreeHealth(store, store.task(t.id)).problems.map((p) => p.code), ["WORKTREE_MISSING", "STALE_REGISTRATION"]);
  const g = boot(); gone(g.f, g.t, "git");
  assert.deepEqual(worktreeHealth(g.store, g.store.task(g.t.id)).problems.map((p) => p.code), ["WORKTREE_MISSING"]);
});

test("operations on a missing worktree give a clear message naming the recovery command (never a raw git error); stop and cancel still work", () => {
  const { f, store, t } = boot();
  gone(f, t, "rm");
  for (const op of [() => syncTask(store, "1"), () => advance(store, "1", "VERIFYING"), () => planSubmit(store, "1", "/x/plan.md")]) assert.throws(op, /worktree is missing[\s\S]*esspi recover team1/);
  assert.equal(stop(store, "1").state, "PAUSED");
  assert.throws(() => resume(store, "1"), /esspi recover team1/);
  assert.equal(cancel(store, "1").task.state, "CANCELLED", "cancel is always possible");
});

test("recover (rm -rf case): worktree rebuilt from the branch, committed work back, archived run files back, task PAUSED, approval still valid, other team untouched", () => {
  const { f, store, t, t2 } = boot();
  writeFileSync(join(t.worktree, "uncommitted.ts"), "lost\n");                                   // never committed
  gone(f, t, "rm");
  const r = recoverTask(store, "1");
  assert.equal(r.action, "recovered");
  assert.equal(readFileSync(join(t.worktree, "header.ts"), "utf8"), "export const h = 1;\n");   // committed work is back
  assert.ok(!existsSync(join(t.worktree, "uncommitted.ts")));                                    // honestly gone...
  assert.ok(r.unrecoverable.some((u) => /uncommitted changes/.test(u)), "...and reported as unrecoverable");
  assert.ok(readFileSync(join(t.runDir, "plan.md"), "utf8").startsWith(PLAN));                           // from the checkpoint taken at plan-submit
  assert.deepEqual([...r.restored].sort(), ["history-context.md", "plan.md"]);        // Beta.10: the related-history context is a run file too
  assert.match(formatRecover(r), /checkpoint taken at/);
  const task = store.task(t.id);
  assert.equal(task.state, "PAUSED"); assert.equal(task.resumeTo, "DEVELOPING");
  assert.equal(worktreeHealth(store, task).ok, true);
  assert.equal(store.task(t2.id).state, "INITIALIZING", "the other team was not touched");
  assert.equal(resume(store, "1").state, "DEVELOPING", "the plan approval (bound to the plan hash) is still valid: no re-approval needed");
  assert.equal(sh(t.worktree, "rev-parse", "--abbrev-ref", "HEAD"), t.branch);
  assert.equal(sh(f.work, "worktree", "list").split("\n").length, 3);                           // main + 2 teams, no duplicates
});

test("recover (git worktree remove --force case) works the same way", () => {
  const { f, store, t } = boot(); gone(f, t, "git");
  assert.equal(recoverTask(store, "1").action, "recovered");
  assert.ok(existsSync(join(t.worktree, "header.ts")));
});

test("dry run changes NOTHING and lists exactly what would happen", () => {
  const { f, store, t } = boot(); gone(f, t, "rm");
  const before = readFileSync(store.stateFile, "utf8");
  const r = recoverTask(store, "1", { dryRun: true });
  assert.equal(r.action, "dry-run"); assert.ok(r.steps.every((s) => s.startsWith("would:")));
  assert.match(r.steps.join("\n"), /git worktree add .* \(existing branch, no force\)/);
  assert.ok(!existsSync(t.worktree)); assert.equal(readFileSync(store.stateFile, "utf8"), before);
});

test("verification is kept only if the restored code is exactly what was verified; otherwise it is discarded and resume goes back to VERIFYING", () => {
  const a = boot();                                                                                // verified code is entirely committed
  advance(a.store, "1", "VERIFYING"); verifyRecord(a.store, "1", PASS);
  gone(a.f, a.t, "rm"); recoverTask(a.store, "1");
  assert.ok(a.store.task(a.t.id).verification, "same code => verification stands");
  const b = boot();                                                                                // verified WITH an uncommitted file that cannot come back
  writeFileSync(join(b.t.worktree, "wip.ts"), "export const wip = 1;\n");
  advance(b.store, "1", "VERIFYING"); verifyRecord(b.store, "1", PASS);
  gone(b.f, b.t, "rm"); const r = recoverTask(b.store, "1");
  const task = b.store.task(b.t.id);
  assert.equal(task.verification, undefined); assert.equal(task.report, undefined);
  assert.equal(task.resumeTo, "VERIFYING"); assert.match(r.notes.join(" "), /differs from what was verified/);
});

test("never forces or overwrites: an unrelated folder at the path, or a worktree on another branch, is refused and left exactly as found", () => {
  const a = boot(); gone(a.f, a.t, "git"); mkdirSync(a.t.worktree, { recursive: true }); writeFileSync(join(a.t.worktree, "mine.txt"), "developer's own folder\n");
  const r = recoverTask(a.store, "1");
  assert.equal(r.action, "refused"); assert.equal(readFileSync(join(a.t.worktree, "mine.txt"), "utf8"), "developer's own folder\n");
  const b = boot(); sh(b.t.worktree, "switch", "-q", "-c", "someone-elses-branch");
  const r2 = recoverTask(b.store, "1");
  assert.equal(r2.action, "refused"); assert.match(r2.notes.join(" "), /will not switch branches/);
  assert.equal(sh(b.t.worktree, "rev-parse", "--abbrev-ref", "HEAD"), "someone-elses-branch");
});

test("restore never overwrites an existing run file", () => {
  const { store, t } = boot();
  writeFileSync(join(t.runDir, "plan.md"), "NEWER local content");
  const r = restoreRunDir(store, store.task(t.id));
  assert.deepEqual(r.restored, []); assert.deepEqual([...r.keptExisting].sort(), ["history-context.md", "plan.md"]);
  assert.equal(readFileSync(join(t.runDir, "plan.md"), "utf8"), "NEWER local content");
});

test("branch handling: gone locally but pushed => recreated from the remote; gone everywhere => BLOCKED with nothing created", () => {
  const a = boot(); sh(a.t.worktree, "push", "-q", "origin", `${a.t.branch}:${a.t.branch}`); sh(a.f.work, "fetch", "-q", "origin");
  rmSync(a.t.worktree, { recursive: true, force: true }); sh(a.f.work, "worktree", "prune"); sh(a.f.work, "branch", "-D", a.t.branch);
  const r = recoverTask(a.store, "1");
  assert.equal(r.action, "recovered"); assert.ok(existsSync(join(a.t.worktree, "header.ts")), "committed work came back from origin");
  const b = boot(); rmSync(b.t.worktree, { recursive: true, force: true }); sh(b.f.work, "worktree", "prune"); sh(b.f.work, "branch", "-D", b.t.branch);
  const r2 = recoverTask(b.store, "1");
  assert.equal(r2.action, "blocked"); assert.ok(!existsSync(b.t.worktree)); assert.equal(b.store.task(b.t.id).state, "BLOCKED");
  assert.match(r2.notes.join(" "), /archived plan/); assert.ok(r2.unrecoverable.some((u) => /committed work/.test(u)));
});

test("concurrency: two terminals recover the same team at once => exactly one rebuilds, the other finds it healthy; no duplicate worktrees", async () => {
  const { f, store, t } = boot(); gone(f, t, "rm");
  const run = () => new Promise<{ code: number | null; out: string }>((res) => { const p = spawn(process.execPath, [BIN, "recover", "team1"], { cwd: f.work, env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } }); let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", (code) => res({ code, out })); });
  const [a, b] = await Promise.all([run(), run()]);
  assert.deepEqual([a.code, b.code], [0, 0]);
  assert.equal([a.out, b.out].filter((o) => /RECOVERED/.test(o)).length, 1); assert.equal([a.out, b.out].filter((o) => /nothing to recover/.test(o)).length, 1);
  assert.equal(sh(f.work, "worktree", "list").split("\n").length, 3); assert.equal(store.task(t.id).state, "PAUSED");
});

test("checkpoints: stop, each approval request and cancel snapshot the run folder atomically; later files are reported as lost, not invented", () => {
  const { f, store, t } = boot();
  const arch = archiveDirOf(store, store.task(t.id));
  assert.ok(existsSync(join(arch, "plan.md")) && existsSync(join(arch, ".archive-meta.json")), "plan-submit checkpointed");
  writeFileSync(join(t.runDir, "scout.md"), "findings"); stop(store, "1");
  assert.equal(readFileSync(join(arch, "scout.md"), "utf8"), "findings", "stop checkpointed");
  assert.ok(!readdirSync(join(arch, "..")).some((n) => n.includes(".tmp-")), "no half-written archive left behind");
  resume(store, "1"); writeFileSync(join(t.runDir, "after-checkpoint.md"), "written after the last checkpoint");
  gone(f, t, "rm"); const r = recoverTask(store, "1");
  assert.ok(existsSync(join(t.runDir, "scout.md"))); assert.ok(!existsSync(join(t.runDir, "after-checkpoint.md")));
  assert.match(r.notes.join(" "), /anything created in the run folder after that is gone/);
});

test("completion (provider-confirmed merge) checkpoints the run folder before the task is released", () => {
  const { store, t } = boot(); const prov = fakeProvider(); setProviderOverride(prov);
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "o", repo: "r" }); const x = s.tasks[t.id]!; x.pr = { number: 7, state: "OPEN" }; x.state = "WAITING_HUMAN_MERGE"; });
  writeFileSync(join(t.runDir, "final-notes.md"), "keep me");
  prov.prs.set(7, { number: 7, state: "MERGED", mergedAt: "2026-12-03T00:00:00Z", mergeCommit: "abc" });
  tick(store, { force: true });
  assert.equal(store.task(t.id).state, "COMPLETED");
  assert.equal(readFileSync(join(archiveDirOf(store, store.task(t.id)), "final-notes.md"), "utf8"), "keep me");
});

test("guard: recover is for the orchestrator session only; doctor is read-only", () => {
  const { f, t } = boot();
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "esspi recover team1" }, cwd: f.work }).decision, "allow");
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "esspi recover team1" }, cwd: f.work, agent_type: "esspi-ai-dev:development" }).decision, "deny");
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "esspi doctor all" }, cwd: t.worktree, agent_type: "esspi-ai-dev:verification" }).decision, "allow");
  void reportPrepare;
});
