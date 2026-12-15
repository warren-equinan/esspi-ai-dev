// Automatic monitoring: the background watcher, its honest ACTIVE/INACTIVE report, automatic sync after a merge, and notifications. No slash commands involved.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { openStore, planSubmit, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { ambient, handleSessionStart } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { procInfo } from "../plugins/esspi-ai-dev/engine/preview.ts";
import { ensureWatcher, monitorStatus, stopWatcher } from "../plugins/esspi-ai-dev/engine/watcher.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { BIN, advanceOrigin, commitIn, fakeProvider, hostedAs, makeFixture } from "./helpers.ts";

const watchers: number[] = [];
after(() => { for (const p of watchers) { try { process.kill(p); } catch { /* already gone */ } } });

function boot(config?: object) {
  const f = makeFixture(); hostedAs(f, "git@github.com:acme/site.git");
  const store = openStore(f.work);
  if (config) { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(config)); }
  const prov = fakeProvider(); setProviderOverride(prov);
  return { f, store, prov };
}
function planned(store: Store, n: string, title: string, approve: boolean) {
  const t = startTeam(store, { team: n, title });
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it test-first. Acceptance: renders.");
  planSubmit(store, n, join(t.runDir, "plan.md"), [`${title}.tsx`]);
  if (approve) recordDecision(store, { team: n, type: "plan", decision: "approve" });
  return store.task(t.id);
}
const withEnv = <T>(env: Record<string, string | undefined>, fn: () => T): T => {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
const sleep = (ms: number): void => { spawnSync(process.execPath, ["-e", `setTimeout(()=>{}, ${ms})`]); };
const until = (cond: () => boolean, ms = 8000): boolean => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; sleep(150); } return cond(); };

test("monitoring says plainly whether it is active, and why not: idle, disabled, not running", () => {
  const { f, store } = boot();
  assert.match(monitorStatus(store).line, /not applicable|idle/);
  planned(store, "1", "Header", false);
  const off = monitorStatus(store);                                                                      // tests run with ESSPI_NO_WATCHER=1
  assert.equal(off.active, false); assert.match(off.line, /INACTIVE \(disabled by ESSPI_NO_WATCHER=1\)/); assert.match(off.line, /only noticed when an esspi command or Claude session runs/);
  assert.equal(ensureWatcher(store).active, false);                                                      // disabled means it is not started behind your back
  assert.equal(store.read().monitor.watcher, undefined);
  withEnv({ ESSPI_NO_WATCHER: undefined }, () => {
    const cfg = boot({ monitorWatcher: false }); planned(cfg.store, "1", "Header", false);
    assert.match(monitorStatus(cfg.store).line, /disabled in the ESSPI config/);
    const notRunning = boot(); planned(notRunning.store, "1", "Header", false);
    assert.match(monitorStatus(notRunning.store).line, /INACTIVE \(background watcher is not running\)/);
  });
  // the same sentence reaches the CLI and the session start, with no slash command
  process.env.ESSPI_STATE_HOME = f.stateHome;                                                            // (the extra fixtures above pointed it elsewhere)
  const cli = spawnSync(process.execPath, [BIN, "status", "all", "--no-refresh"], { cwd: store.ctx.repoRoot, encoding: "utf8", env: process.env });
  assert.match(cli.stdout, /Monitoring: INACTIVE/, cli.stderr);
  assert.match(handleSessionStart({ cwd: store.ctx.repoRoot }).additionalContext ?? "", /Monitoring: INACTIVE/);
});

test("the background watcher: starts by itself, one per repository, heartbeats, can be stopped, and reports INACTIVE when it is gone", () => {
  const { store } = boot();
  planned(store, "1", "Header", false);
  withEnv({ ESSPI_NO_WATCHER: undefined, ESSPI_WATCH_INTERVAL_MS: "400" }, () => {
    const st = ensureWatcher(store);
    assert.equal(st.active, true, st.line);
    const w = store.read().monitor.watcher!; watchers.push(w.pid);
    assert.match(st.line, /ACTIVE \(background watcher pid \d+/);
    assert.equal(procInfo(w.pid).alive, true);
    const hb1 = store.read().monitor.watcher!.heartbeatAt;
    assert.ok(until(() => store.read().monitor.watcher!.heartbeatAt !== hb1), "heartbeat must advance");
    assert.equal(ensureWatcher(store).line.includes(`pid ${w.pid}`), true);                              // no second watcher
    // a second daemon started by hand yields to the healthy one
    const dup = spawnSync(process.execPath, [BIN, "monitor", "--daemon"], { cwd: store.ctx.repoRoot, encoding: "utf8", timeout: 15000, env: process.env });
    assert.equal(dup.status, 0); assert.equal(store.read().monitor.watcher!.pid, w.pid);
    stopWatcher(store);
    assert.ok(until(() => !procInfo(w.pid).alive), "the watcher exits after being stopped");
    assert.match(monitorStatus(store).line, /INACTIVE/);
    // a crashed watcher (pid gone, heartbeat stale) is reported INACTIVE too, and restarts on the next call
    const again = ensureWatcher(store); const pid2 = store.read().monitor.watcher!.pid; watchers.push(pid2);
    assert.equal(again.active, true); assert.notEqual(pid2, w.pid);
    // crash it while it sleeps between polls (right after a heartbeat), never while it holds the state lock: a lock left by a dead owner is only recovered after its lease expires
    const hb2 = store.read().monitor.watcher!.heartbeatAt;
    assert.ok(until(() => store.read().monitor.watcher!.heartbeatAt !== hb2), "heartbeat advances");
    process.kill(pid2);
    assert.ok(until(() => !procInfo(pid2).alive));
    assert.match(monitorStatus(store).line, /INACTIVE/);
    stopWatcher(store);
  });
});

test("the watcher notices a moved target by itself and exits when no team is active", () => {
  const { f, store } = boot();
  const t = planned(store, "1", "Header", false);
  withEnv({ ESSPI_NO_WATCHER: undefined, ESSPI_WATCH_INTERVAL_MS: "300" }, () => {
    ensureWatcher(store); const pid = store.read().monitor.watcher!.pid; watchers.push(pid);
    assert.ok(until(() => store.read().monitor.lastTickAt !== undefined), "it polls");
    advanceOrigin(f, "other.txt", "someone else merged\n");
    assert.ok(until(() => (store.read().notifications ?? []).some((n) => /moved to/.test(n.text))), "it notices a target change and notifies");
    recordDecision(store, { team: "1", type: "plan", decision: "reject" });                                 // the only team ends
    assert.equal(store.task(t.id).state, "CANCELLED");
    assert.ok(until(() => !procInfo(pid).alive, 12000), "no active team: the watcher goes away by itself");
  });
});

test("after a merge, teams that are idle at a safe checkpoint are synchronized automatically; busy teams are told and handled at their checkpoint; everyone is notified once", () => {
  const { f, store } = boot();
  const idle = planned(store, "1", "Header", false);                                                      // plan awaits approval: idle, clean worktree
  const busy = planned(store, "2", "Footer", true);                                                       // developing
  assert.equal(busy.state, "DEVELOPING");
  tick(store, { force: true });                                                                           // first poll records the target
  const head0 = (n: Store) => n.read().tasks[idle.id]!.sync.state;
  assert.equal(head0(store), "UP_TO_DATE");
  advanceOrigin(f, "merged-by-someone.txt", "a teammate's PR landed\n");
  const r = tick(store, { force: true });
  assert.ok(r.changes.some((c) => /moved to/.test(c)));
  assert.equal(store.task(idle.id).sync.state, "VERIFYING");                                              // merged cleanly, nobody had to type anything
  assert.ok(r.changes.some((c) => /team 1: synchronized automatically/.test(c)));
  assert.equal(store.task(busy.id).sync.state, "STALE");                                                  // never touched while a developer agent works
  assert.ok(r.changes.some((c) => /team 2: .*synchronized at its next safe checkpoint/.test(c)));
  const notes = store.read().notifications!;
  assert.ok(notes.some((n) => n.team === "1" && /synchronized automatically/.test(n.text)));
  assert.ok(notes.some((n) => n.team === "2" && /next safe checkpoint/.test(n.text)));
  // delivered once per reader: the developer's own session sees all, a team session only its own, and nobody twice
  withEnv({ ESSPI_NO_WATCHER: "1" }, () => {
    const mine = ambient(busy.worktree).additionalContext ?? "";
    assert.match(mine, /team 2:/); assert.doesNotMatch(mine, /team 1:/);
    assert.equal(ambient(busy.worktree).additionalContext, undefined);
    const main = ambient(store.ctx.repoRoot).additionalContext ?? "";
    assert.match(main, /team 1:.*synchronized automatically/);
    assert.equal(ambient(store.ctx.repoRoot).additionalContext, undefined);
  });
});

test("a conflict found during automatic sync is a warning to the developer; nothing is changed or resolved", () => {
  const { f, store } = boot();
  const idle = planned(store, "1", "Header", false);
  commitIn(idle.worktree, "app.txt", "line1\nours\nline3\n");                                            // (code on the branch; plan still awaiting approval)
  tick(store, { force: true });
  advanceOrigin(f, "app.txt", "line1\ntheirs\nline3\n");
  const r = tick(store, { force: true });
  assert.ok(r.changes.some((c) => /team 1: CONFLICT/.test(c)), r.changes.join(" | "));
  assert.equal(store.task(idle.id).sync.state, "CONFLICT");
  assert.ok(store.read().notifications!.some((n) => n.level === "warn" && /CONFLICT/.test(n.text)));
  assert.match(readFileSync(join(idle.worktree, "app.txt"), "utf8"), /ours/);                          // our file was left exactly as it was
});

test("a merge confirmed by GitHub completes the task and tells the other teams", () => {
  const { store, prov } = boot();
  const a = planned(store, "1", "Header", false); const b = planned(store, "2", "Footer", false);
  store.mutate((s) => { const t = s.tasks[a.id]!; t.state = "WAITING_HUMAN_MERGE"; t.pr = { number: 7, url: "https://example.test/pull/7", state: "OPEN", ci: "PASSING" }; });
  prov.prs.set(7, { number: 7, url: "https://example.test/pull/7", state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" });
  const r = tick(store, { force: true });
  assert.equal(store.task(a.id).state, "COMPLETED");
  assert.ok(r.changes.some((c) => /team 1: PR #7 MERGED/.test(c)));
  assert.ok((store.read().notifications ?? []).some((n) => /MERGED/.test(n.text)));
  assert.equal(store.task(b.id).state, "WAITING_PLAN_APPROVAL");                                           // the other team was not disturbed
});
