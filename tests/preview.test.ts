import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, cancel, cleanup, openStore, planSubmit, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { groupMembers, killPreview, portFree, previewStatus, probe, procInfo, startPreview, stopOwnedPreview, stopPreview } from "../plugins/esspi-ai-dev/engine/preview.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { commitIn, makeFixture, sh } from "./helpers.ts";

const STUB = `const http=require('http');const a=process.argv;
const port=Number(a[a.indexOf('--port')+1]);const host=a[a.indexOf('--hostname')+1];
require('fs').writeFileSync('env-dump.json',JSON.stringify({keys:Object.keys(process.env),host,port,argv:a.slice(2)}));
console.log('stub dev server starting');
if(process.env.STUB_MODE==='exit'){console.error('boom: cannot compile');process.exit(3)}
if(process.env.STUB_MODE==='hang'){setInterval(()=>{},1000)}else{http.createServer((q,r)=>r.end('ok')).listen(port,host)}
`;
const PASS = { checks: [{ name: "unit", required: true, status: "passed" as const, evidence: "ok" }], findings: [] };
// Hermetic ports: previews are tested in a block of free high ports, so whatever else runs on the machine (a developer's own servers on 3001...) cannot break the tests.
const P = ((): number => { for (let i = 0; i < 200; i++) { const b = 20000 + Math.floor(Math.random() * 20000); if ([0, 1, 2, 3, 4, 5].every((k) => portFree(b + k))) return b; } throw new Error("no free port block for the preview tests"); })();
const live: Store[] = [];
const stopAll = () => { for (const s of live) for (const t of Object.values(s.read().tasks)) stopOwnedPreview(t); live.length = 0; };
afterEach(stopAll);
after(stopAll);

function nextFixture(pkgOverride?: object) {
  const f = makeFixture();
  writeFileSync(join(f.work, "package.json"), JSON.stringify(pkgOverride ?? { name: "site", scripts: { dev: "node server.js", test: "echo ok" }, dependencies: { next: "15.0.0" } }));
  writeFileSync(join(f.work, "server.js"), STUB);
  writeFileSync(join(f.work, ".gitignore"), "node_modules/\n.next/\nenv-dump.json\n.env*\n");
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "next stub"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); live.push(store);
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ previewPortStart: P }));
  return { f, store };
}
function verifiedTeam(store: Store, team: string, title: string, deps = true): Task {
  const t = startTeam(store, { team, title });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it with tests first. Acceptance: renders.");
  planSubmit(store, team, join(t.runDir, "plan.md"), ["x.tsx"]);
  recordDecision(store, { team, type: "plan", decision: "approve" });
  commitIn(t.worktree, `${title.replace(/\W/g, "")}.tsx`, "export default 1;\n");
  advance(store, team, "VERIFYING");
  assert.equal(verifyRecord(store, team, PASS).next, "PREPARING_FINAL_REPORT");
  if (deps) mkdirSync(join(t.worktree, "node_modules"), { recursive: true });
  return store.task(t.id);
}
const approvalsOf = (s: Store) => s.read().approvals.length;

test("verified preview: ready URL on localhost, no branch switch, no approval, no workflow change; repeat reuses; stop leaves the team alone", () => {
  const { store } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  const branchBefore = sh(t.worktree, "rev-parse", "--abbrev-ref", "HEAD");
  const approvals = approvalsOf(store);
  const r = startPreview(store, "1");
  assert.equal(r.preview.state, "READY"); assert.equal(r.preview.url, `http://127.0.0.1:${P}`); assert.equal(r.preview.mode, "verified");
  assert.equal(probe(P), 200);
  const dump = JSON.parse(readFileSync(join(t.worktree, "env-dump.json"), "utf8"));
  assert.equal(dump.host, "127.0.0.1"); assert.deepEqual(dump.argv.slice(-4), ["--port", String(P), "--hostname", "127.0.0.1"]);  // localhost only
  assert.equal(sh(t.worktree, "rev-parse", "--abbrev-ref", "HEAD"), branchBefore);                                           // no branch switch
  assert.equal(store.task(t.id).state, "PREPARING_FINAL_REPORT");                                                           // preview is not a workflow stage
  assert.equal(approvalsOf(store), approvals);                                                                              // ...and not an approval
  const again = startPreview(store, "1");
  assert.equal(again.reused, true); assert.equal(again.preview.pid, r.preview.pid);                                         // no duplicate server
  assert.equal(previewStatus(store, "1")[0]!.preview.state, "READY");
  const stopped = stopPreview(store, "1");
  assert.equal(store.task(t.id).preview?.state, "STOPPED", `stop was refused: ${stopped.detail} (recorded start: ${JSON.stringify(store.task(t.id).preview?.pidStart)})`); assert.equal(store.task(t.id).state, "PREPARING_FINAL_REPORT");
  assert.equal(probe(P), null); assert.ok(portFree(P));
});

test("team 1 and team 3 previews run at once on distinct ports while team 2 keeps developing untouched", () => {
  const { store } = nextFixture();
  const t1 = verifiedTeam(store, "1", "Header");
  const t2 = startTeam(store, { team: "2", title: "Footer" });
  const t3 = verifiedTeam(store, "3", "Hero");
  const a = startPreview(store, "1"), b = startPreview(store, "3");
  assert.notEqual(a.preview.port, b.preview.port);
  assert.equal(probe(a.preview.port!), 200); assert.equal(probe(b.preview.port!), 200);
  assert.equal(store.task(t2.id).state, "INITIALIZING"); assert.equal(store.task(t2.id).preview, undefined);               // team 2 not disturbed, no preview auto-started
  assert.notEqual(t1.worktree, t3.worktree);
  assert.match(readFileSync(join(t1.worktree, "env-dump.json"), "utf8"), new RegExp(String(P))); assert.match(readFileSync(join(t3.worktree, "env-dump.json"), "utf8"), new RegExp(String(P + 1)));
});

test("unverified work: refused by default; --live is allowed but loudly labelled unstable and never presented as verified", () => {
  const { store } = nextFixture();
  const t = startTeam(store, { team: "1", title: "Header" });
  mkdirSync(join(t.worktree, "node_modules"));
  assert.throws(() => startPreview(store, "1"), /not passed verification/);
  const r = startPreview(store, "1", { live: true });
  assert.equal(r.preview.mode, "live"); assert.match(r.messages.join("\n"), /NOT been verified|UNSTABLE|LIVE PREVIEW/);
  assert.equal(store.task(t.id).verification, undefined);
  assert.equal(store.task(t.id).state, "INITIALIZING");
});

test("stale preview: code changed after start => STALE; a new verified preview needs re-verification first", () => {
  const { store } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  startPreview(store, "1");
  writeFileSync(join(t.worktree, "Header.tsx"), "export default 2; // changed after verification\n");
  assert.equal(previewStatus(store, "1")[0]!.preview.state, "STALE");
  assert.throws(() => startPreview(store, "1"), /changed after it was verified/);
  assert.equal(probe(P), 200);                                                                                           // old server untouched until the developer decides
});

test("port occupied by an unrelated process: skipped, never killed; an explicit busy --port is refused", async () => {
  const { store } = nextFixture();
  verifiedTeam(store, "1", "Header");
  const other = spawn(process.execPath, ["-e", `require('http').createServer((q,r)=>r.end('mine')).listen(${P},'127.0.0.1');setInterval(()=>{},1000)`], { stdio: "ignore" });
  try {
    for (let i = 0; i < 150 && probe(P) !== 200; i++) await new Promise((r) => setTimeout(r, 100)); // wait until it is genuinely serving, not just "a while"
    assert.equal(probe(P), 200, "the unrelated server must be up before the test starts");
    assert.equal(startPreview(store, "1").preview.port, P + 1);
    assert.throws(() => startPreview(store, "1", { port: P, live: true }), /./);                                           // (a healthy one exists; either error is fine)
    stopPreview(store, "1");
    assert.throws(() => startPreview(store, "1", { port: P }), new RegExp(`Port ${P} is in use`));
    assert.ok(procInfo(other.pid!).alive, "the unrelated process must survive");
  } finally { other.kill("SIGKILL"); }
});

test("failed startup is reported with the log, never as a running server", () => {
  const { store } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  process.env.STUB_MODE = "exit";
  try { assert.throws(() => startPreview(store, "1"), /failed to start[\s\S]*boom: cannot compile/); } finally { delete process.env.STUB_MODE; }
  const p = store.task(t.id).preview!;
  assert.equal(p.state, "FAILED");
  assert.ok(portFree(P));
});

test("readiness timeout: process that never listens is killed and reported FAILED", () => {
  const { store, f } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  mkdirSync(store.ctx.stateDir, { recursive: true });
  writeFileSync(join(store.ctx.stateDir, "config.json"), JSON.stringify({ previewReadyTimeoutSeconds: 2 }));
  process.env.STUB_MODE = "hang";
  try { assert.throws(() => startPreview(store, "1"), /Not ready after 2s/); } finally { delete process.env.STUB_MODE; }
  assert.equal(store.task(t.id).preview?.state, "FAILED");
  assert.ok(!procInfo(store.task(t.id).preview!.pid!).alive);
  void f;
});

test("missing dependencies are never auto-installed; unsupported frameworks and missing dev script give manual instructions", () => {
  const { store } = nextFixture();
  verifiedTeam(store, "1", "Header", false);
  assert.throws(() => startPreview(store, "1"), /never installs packages on its own[\s\S]*--install/);
  const g = nextFixture({ name: "x", scripts: { dev: "node server.js" }, dependencies: { express: "4" } });
  verifiedTeam(g.store, "1", "Header");
  assert.throws(() => startPreview(g.store, "1"), /Unrecognized framework[\s\S]*Manual fallback[\s\S]*git worktree list/);
  const h = nextFixture({ name: "x", scripts: { build: "x" }, dependencies: { next: "15" } });
  verifiedTeam(h.store, "1", "Header");
  assert.throws(() => startPreview(h.store, "1"), /No 'dev' script/);
});

test("production-looking endpoints block the preview (names only, never values); explicit flag proceeds with a warning", () => {
  const { store } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  writeFileSync(join(t.worktree, ".env.local"), "NEXT_PUBLIC_API=https://api.production.example.com/v1\nSECRET_VALUE=hunter2-should-never-appear\n");
  let msg = "";
  try { startPreview(store, "1"); } catch (e) { msg = (e as Error).message; }
  assert.match(msg, /PRODUCTION endpoints: \.env\.local:NEXT_PUBLIC_API/);
  assert.doesNotMatch(msg, /hunter2|production\.example/);
  const r = startPreview(store, "1", { allowSharedServices: true });
  assert.equal(r.preview.state, "READY"); assert.match(r.preview.warnings!.join(" "), /NEXT_PUBLIC_API/);
});

test("secrets from the developer's shell never reach the dev server or its log", () => {
  const { store } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  process.env.MY_API_TOKEN = "tok-s3cr3t-value"; process.env.GITHUB_TOKEN = "ghp_neverpass"; process.env.HARMLESS = "fine";
  try { startPreview(store, "1"); } finally { delete process.env.MY_API_TOKEN; delete process.env.GITHUB_TOKEN; delete process.env.HARMLESS; }
  const keys: string[] = JSON.parse(readFileSync(join(t.worktree, "env-dump.json"), "utf8")).keys;
  assert.ok(!keys.includes("MY_API_TOKEN") && !keys.includes("GITHUB_TOKEN")); assert.ok(keys.includes("HARMLESS"));
  assert.doesNotMatch(readFileSync(store.task(t.id).preview!.log!, "utf8"), /s3cr3t|ghp_/);
});

test("ownership: stop kills only the process we started; a reused pid is never touched; dead processes are reconciled after a 'restart'", () => {
  const { store } = nextFixture();
  const t = verifiedTeam(store, "1", "Header");
  const bystander = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
  try {
    const rec = { ...store.task(t.id).preview, state: "READY" as const, mode: "verified" as const, pid: bystander.pid, pidStart: "Thu Jan  1 00:00:00 1970" };
    const k = killPreview(rec);
    assert.equal(k.stopped, false); assert.match(k.detail, /no longer the preview we started/);
    assert.ok(procInfo(bystander.pid!).alive, "bystander must survive");
    const r = startPreview(store, "1");
    process.kill(-r.preview.pid!, "SIGKILL");                                                                                 // simulate a crash / machine restart
    for (let i = 0; i < 30 && procInfo(r.preview.pid!).alive; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    const st = previewStatus(store, "1")[0]!.preview;
    assert.equal(st.state, "STOPPED"); assert.match(st.note ?? "", /no longer running/);
  } finally { try { process.kill(-bystander.pid!, "SIGKILL"); } catch { /* gone */ } }
});

test("cancel and cleanup stop the owned server before touching the worktree; the preview limit is enforced; agents cannot start previews", () => {
  const { store } = nextFixture();
  const t1 = verifiedTeam(store, "1", "Header");
  startPreview(store, "1");
  cancel(store, "1");
  assert.equal(store.task(t1.id).preview?.state, "STOPPED"); assert.equal(probe(P), null);
  assert.ok(existsSync(t1.worktree));
  assert.equal(cleanup(store, t1.id).removed, true);
  writeFileSync(join(store.ctx.stateDir, "config.json"), JSON.stringify({ maxPreviews: 1, previewPortStart: P }));
  verifiedTeam(store, "2", "Footer"); verifiedTeam(store, "3", "Hero");
  startPreview(store, "2");
  assert.throws(() => startPreview(store, "3"), /limit 1/);
  const wt = store.read().tasks[Object.keys(store.read().tasks).find((k) => store.read().tasks[k]!.team === "3")!]!.worktree;
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "esspi preview start team3" }, cwd: wt, agent_type: "esspi-ai-dev:development" }).decision, "deny");
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "esspi preview status all" }, cwd: store.ctx.repoRoot }).decision, "allow");
});

test("regression: a dev server orphaned when its launcher dies is still stopped (the whole process group is cleared)", () => {
  const root = spawn("sh", ["-c", "sleep 120 & sleep 120"], { detached: true, stdio: "ignore" });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  const rec = { state: "READY" as const, mode: "verified" as const, pid: root.pid, pidStart: procInfo(root.pid!).start };
  assert.ok(groupMembers(root.pid!).length >= 2, "launcher + child");
  process.kill(root.pid!, "SIGKILL");                                                      // launcher dies; its child is orphaned in the group
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  assert.ok(groupMembers(root.pid!).length >= 1, "orphan survives the launcher");
  const k = killPreview(rec);
  assert.equal(k.stopped, true);
  assert.equal(groupMembers(root.pid!).length, 0);
});

test("regression: a process is recognised by its kernel start time, not the wall clock, so ESSPI can always stop its own preview (older ps-format records still work; a different process never matches)", () => {
  const proc = spawn("sh", ["-c", "sleep 120"], { detached: true, stdio: "ignore" });
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    const a = procInfo(proc.pid!);
    assert.ok(a.alive && a.start);
    if (process.platform === "linux") assert.match(a.start!, /^ticks:\d+$/, "Linux identity comes from /proc, which a clock adjustment cannot change");
    for (let i = 0; i < 20; i++) assert.equal(procInfo(proc.pid!).start, a.start, "the identity is stable");
    // An older record (made with `ps -o lstart`) is still understood...
    const legacy = spawnSync("ps", ["-o", "lstart=", "-p", String(proc.pid)], { encoding: "utf8" }).stdout.trim();
    const wrong = killPreview({ state: "READY", mode: "verified", pid: proc.pid, pidStart: "Thu Jan  1 00:00:00 1970" } as never);
    assert.equal(wrong.stopped, false, "a start time that does not match is never trusted"); assert.ok(procInfo(proc.pid!).alive, "and the process is left alone");
    const k = killPreview({ state: "READY", mode: "verified", pid: proc.pid, pidStart: legacy } as never);
    assert.equal(k.stopped, true, k.detail); assert.equal(groupMembers(proc.pid!).length, 0);
  } finally { try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* gone */ } }
});
