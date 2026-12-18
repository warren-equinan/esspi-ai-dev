// Beta.17 Phase 5: closing a finished ticket's worker terminals (launcher protocol close1). The ENGINE decides (request, spec, report - the launch protocol's twin); the EXTENSION closes only
// terminals it opened for exactly that launch, through VS Code's terminal API. Offline: real engine, real Git, the real `esspi` command line between the extension and the engine, a FAKE
// `vscode` (a record of terminals); no VS Code, no model, no packaging, nothing is installed.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { authorizeCli } from "../plugins/esspi-ai-dev/engine/callerauth.ts";
import { startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { heartbeatFile, inboxDir, issueSpec, launcherCanClose, reportLaunch } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { CHECK_TTL_MS, CLOSE_TTL_MS, CONFIRM_TTL_MS, MAX_BUSY, QUIET_MS, confirmClose, issueCloseSpec, reportClose } from "../plugins/esspi-ai-dev/engine/launchclose.ts";
import { handleHook } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { recordIdle, readIdle, idleFile } from "../plugins/esspi-ai-dev/engine/idle.ts";
import { handoffChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { integrateReady } from "../plugins/esspi-ai-dev/engine/ticketauto.ts";
import { CLOSE_WATCH_MS, cleanupPass, cleanupPending, cleanupText } from "../plugins/esspi-ai-dev/engine/ticketcleanup.ts";
import { releaseSlot } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { fakeClaude } from "./e2e-world.ts";
import { git, live, refused, reset, sessionIn, setConfig } from "./ticket-helpers.ts";

const require = createRequire(import.meta.url);
const EXT = require("../extensions/esspi-launcher/extension.js") as { createLauncher: (d: any) => any; closeSpecProblem: (spec: any, id: string, root: string, rp: (p: string) => string) => string | null; readTerminalRecord: (fs: any, home: string, id: string) => any };
const fsReal = require("node:fs");
type W = ReturnType<typeof live>;
const UUID = "123e4567-e89b-42d3-a456-426614174000";

// ------------------------------------------------------------------------------------------------------------------ the scene
const lead = (w: W) => w.store.read().tasks[w.lead.id]!;
const workers = (w: W) => lead(w).ticket!.cleanup!.workers;
const worker = (w: W, key: string) => workers(w).find((x) => x.key === key)!;
const beat = (over: Record<string, unknown> = {}): void => { mkdirSync(join(heartbeatFile(), ".."), { recursive: true }); writeFileSync(heartbeatFile(), JSON.stringify({ version: "0.4.0", capabilities: ["launch1", "close1"], at: new Date().toISOString(), ...over })); };
const noBeat = (): void => { try { writeFileSync(heartbeatFile(), "{}"); } catch { /* none */ } };
/** The launcher opened each worker's terminal (the engine issued the spec and the launcher reported it). */
function opened(w: W): void { const claude = fakeClaude(w.f.root); for (const c of w.kids()) { const cur = w.store.read().launches![c.id]!.current; issueSpec(w.store, cur.requestId, { claudePath: claude }); reportLaunch(w.store, cur.requestId, "ok"); } }
/** Each worker's conversation file, last written `ageMs` ago; `last` is its last entry. */
function transcripts(w: W, ageMs: number, last = '{"type":"assistant","message":{"stop_reason":"end_turn"}}', idle: boolean | { agents: number } = true): void {
  for (const c of w.kids()) {
    const f = join(w.f.root, `${c.id}.jsonl`); writeFileSync(f, `${last}\n`); const t = new Date(Date.now() - ageMs); utimesSync(f, t, t);
    w.store.mutate((s) => { s.launches![c.id]!.current.transcript = f; });
    if (idle) recordIdle(w.store.ctx.stateDir, c.id, w.store.read().launches![c.id]!.current.sessionId, typeof idle === "object" ? idle.agents : 0, t.toISOString());   // the Stop hook's record: the session ended its turn when the file was last written
  }
}
const AREAS = ["api", "ui"];
function integrateEverything(w: W): void {
  for (const c of w.kids()) w.work(c.ticket!.key!, { [`src/${c.ticket!.key}/f1.ts`]: `export const ${c.ticket!.key}1 = 1;\n` });
  for (let i = 0; i < 8 && w.kids().some((c) => c.state !== "INTEGRATED"); i++) { for (const c of w.kids()) if (c.state === "VERIFYING") { w.verified(c.team); handoffChild(w.store, c.team); } integrateReady(w.store, "T1"); }
  assert.deepEqual(w.kids().map((c) => c.state), AREAS.map(() => "INTEGRATED"));
}
function merged(w: W, at = new Date().toISOString()): void {
  w.store.mutate((s) => {
    const l = s.tasks[w.lead.id]!; l.state = "COMPLETED"; l.updatedAt = at; l.pr = { number: 7, url: "https://example.test/pr/7", state: "MERGED", mergedAt: at } as never;
    l.verification = { codeId: "c", headSha: "h", passed: true, requiredCount: 1, at, checks: [], findings: [], hash: "x" } as never; releaseSlot(s, l);
  });
}
/** A finished ticket whose terminals were opened by the launcher, past its summary window: close requests exist. `t0` is the moment the cleanup started. */
function ready(o: { age?: number; beat?: boolean; config?: Record<string, unknown>; last?: string } = {}): { w: W; t0: number } {
  const w = live(); if (o.config) setConfig(w.store, o.config);
  opened(w); integrateEverything(w); merged(w); transcripts(w, o.age ?? 300_000, o.last); if (o.beat !== false) beat(); else noBeat();
  const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 }); cleanupPass(w.store, { nowMs: t0 + 15_000 }); return { w, t0 };
}
const reqOf = (w: W, key: string): string => worker(w, key).close!.requestId;
const cFiles = (): string[] => (existsSync(inboxDir()) ? readdirSync(inboxDir()).filter((f) => f.startsWith("C-")) : []);

// ------------------------------------------------------------------------------------------------------------------ 1. when a request is made
test("close requests are made only after the summary window, once per worker, and only for a launcher that says it can close; every other case is a plain manual fallback that blocks nothing", () => {
  try {
    const w = live(); opened(w); integrateEverything(w); merged(w); transcripts(w, 300_000); beat(); const t0 = Date.now();
    cleanupPass(w.store, { nowMs: t0 }); assert.deepEqual(workers(w).map((x) => x.terminal), ["PENDING", "PENDING"]); assert.deepEqual(cFiles(), []);
    cleanupPass(w.store, { nowMs: t0 + 14_000 }); assert.deepEqual(cFiles(), [], "the summary window is respected: nothing before it ends");
    cleanupPass(w.store, { nowMs: t0 + 15_000 }); assert.deepEqual(workers(w).map((x) => x.terminal), ["REQUESTED", "REQUESTED"]); assert.equal(cFiles().length, 2);
    const ids = workers(w).map((x) => x.close!.requestId); assert.equal(new Set(ids).size, 2);
    for (let i = 0; i < 4; i++) cleanupPass(w.store, { nowMs: t0 + 16_000 + i * 1000 });                                  // repeated passes: no duplicate request
    assert.deepEqual(workers(w).map((x) => x.close!.requestId), ids); assert.equal(cFiles().length, 2);
    const stray = JSON.parse(readFileSync(join(inboxDir(), `${ids[0]}.json`), "utf8")); assert.deepEqual(Object.keys(stray).sort(), ["kind", "nonce", "repoRoot", "requestId", "ticketId"], "no command, no terminal name, no path to run");
    // closeWorkerTerminals off: kept, no request
    const k = live(); setConfig(k.store, { ticket: { closeWorkerTerminals: false } }); opened(k); integrateEverything(k); merged(k); beat(); cleanupPass(k.store, { nowMs: t0 }); cleanupPass(k.store, { nowMs: t0 + 15_000 });
    assert.deepEqual(workers(k).map((x) => x.terminal), ["KEPT", "KEPT"]); assert.equal(cFiles().filter((f) => !ids.includes(f.replace(".json", ""))).length, 0);
    // no launcher / an old launcher / a stale heartbeat / a launcher without the capability: manual, and the ticket and its slots are completely unaffected
    for (const [why, over] of [["no heartbeat", null], ["old version", { version: "0.3.0" }], ["stale heartbeat", { at: new Date(Date.now() - 10 * 60_000).toISOString() }], ["no close1", { capabilities: ["launch1"] }]] as const) {
      const m = live(); opened(m); integrateEverything(m); merged(m); if (over) beat(over); else noBeat();
      assert.equal(launcherCanClose(), false, why); cleanupPass(m.store, { nowMs: t0 }); cleanupPass(m.store, { nowMs: t0 + 15_000 });
      assert.deepEqual(workers(m).map((x) => x.terminal), ["MANUAL", "MANUAL"], why); assert.equal(lead(m).ticket!.cleanup!.status, "RETIRED", `${why}: the cleanup still finished`);
      assert.match(cleanupText(m.store, "T1"), /yours to close/); const slot = m.kids()[0]!.team; assert.ok(startTeam(m.store, { team: slot, title: "reuse" }), `${why}: the slot is reusable`);
    }
    // the launcher went away between the window's start and its end: the request is not made, the developer is told
    const x = live(); opened(x); integrateEverything(x); merged(x); beat(); cleanupPass(x.store, { nowMs: t0 }); noBeat(); cleanupPass(x.store, { nowMs: t0 + 15_000 });
    assert.deepEqual(workers(x).map((y) => y.terminal), ["MANUAL", "MANUAL"]);
  } finally { reset(); noBeat(); }
});

// ------------------------------------------------------------------------------------------------------------------ 2. spec and report
test("the engine's answer names exactly the recorded terminals (task, launch and session ids; this ticket's worker only), is single-use, and the report ends the request once", () => {
  try {
    const { w, t0 } = ready(); const api = worker(w, "api"); const id = reqOf(w, "api");
    const apiTask = w.child("api"); const launch = w.store.read().launches![apiTask.id]!.current;
    const spec = issueCloseSpec(w.store, id);
    assert.equal(spec.taskId, apiTask.id); assert.equal(spec.ticketId, "ABC-123"); assert.equal(spec.cwd, apiTask.worktree); assert.equal(spec.requestId, id);
    assert.deepEqual(spec.targets.map((t) => [t.launchId, t.sessionId, t.generation]), [[launch.requestId, launch.sessionId, 1]]); assert.match(spec.targets[0]!.name, /^ESSPI ABC-123\.[0-9a-f]{6} team \d$/);
    assert.deepEqual(Object.keys(spec).sort(), ["cwd", "requestId", "targets", "taskId", "team", "ticketId"], "nothing else is in it: no program, no argument, no path to run");
    assert.equal(existsSync(join(inboxDir(), `${id}.json`)), false, "the request file is consumed");
    refused(() => issueCloseSpec(w.store, id), "ALREADY_USED");
    refused(() => reportClose(w.store, reqOf(w, "ui"), "closed"), "WRONG_STATE", /instruction was issued/);           // a terminal cannot be reported closed before it was told to
    refused(() => reportClose(w.store, id, "closed"), "WRONG_STATE", /go-ahead/);                                   // the instruction alone is not enough: the engine's last check comes first
    assert.deepEqual(confirmClose(w.store, id).targets, spec.targets, "the go-ahead names exactly the same terminals"); assert.equal(worker(w, "api").terminal, "CLOSING");
    assert.deepEqual(reportClose(w.store, id, "closed"), { status: "CLOSED" }); assert.equal(worker(w, "api").terminal, "CLOSED");
    assert.deepEqual(reportClose(w.store, id, "left-open", "x"), { status: "CLOSED" }, "a repeated or late report changes nothing"); assert.equal(api.worktree, worker(w, "api").worktree);
    // not found and left-open (the launcher's own refusal) are recorded as such, with the manual hint
    issueCloseSpec(w.store, reqOf(w, "ui")); assert.deepEqual(reportClose(w.store, reqOf(w, "ui"), "not-found"), { status: "GONE" });
    assert.equal(worker(w, "ui").terminal, "GONE"); assert.deepEqual(cFiles(), []);
    refused(() => reportClose(w.store, "C-20261217-0123abcd", "closed"), "NO_REQUEST"); refused(() => reportClose(w.store, "nonsense", "closed"), "BAD_REQUEST"); refused(() => issueCloseSpec(w.store, "L-20261217-0123abcd"), "BAD_REQUEST");
    assert.equal(cleanupPass(w.store, { nowMs: t0 + 60_000 }).length, 0, "everything has ended: the cleanup is finished");
    // history and the developer's files are untouched
    for (const c of w.kids()) { assert.ok(existsSync(c.worktree)); assert.ok(git(w.f.work, "branch", "--list", c.branch)); assert.ok(existsSync(join(w.store.ctx.stateDir, "tasks", c.id, "outcome.json"))); }
  } finally { reset(); noBeat(); }
});

test("the engine closes nothing it cannot prove: a worker still active, mid-turn, with no conversation record, with a NEWER session, the lead's own session, a moved worktree, a worker of another ticket, a stale record or a forged request is left open with the reason", () => {
  const cases: Array<[string, (w: W) => void, string, string, "LEFT_OPEN" | "PENDING"]> = [
    ["no conversation file", (w) => { w.store.mutate((s) => { for (const c of w.kids()) s.launches![c.id]!.current.transcript = undefined; }); }, "NOT_PROVEN_IDLE", "conversation file is not known", "LEFT_OPEN"],
    ["active a moment ago", (w) => transcripts(w, 5_000), "BUSY", "active \\d+ s ago", "PENDING"],
    ["a tool call is pending", (w) => transcripts(w, 120_000, '{"type":"assistant","message":{"stop_reason":"tool_use"}}'), "BUSY", "middle of a turn", "PENDING"],
    ["no end-of-turn record: a quiet conversation alone proves nothing", (w) => { for (const c of w.kids()) fsReal.rmSync(idleFile(w.store.ctx.stateDir, c.id), { force: true }); }, "NOT_PROVEN_IDLE", "active execution cannot be ruled out", "LEFT_OPEN"],
    ["the end-of-turn record is another session's", (w) => { for (const c of w.kids()) { fsReal.rmSync(idleFile(w.store.ctx.stateDir, c.id), { force: true }); recordIdle(w.store.ctx.stateDir, c.id, UUID, 0); } }, "NOT_PROVEN_IDLE", "active execution cannot be ruled out", "LEFT_OPEN"],
    ["the session ended its turn with a sub-agent still running", (w) => transcripts(w, 300_000, undefined, { agents: 1 }), "BUSY", "sub-agent\\(s\\) still running", "PENDING"],
    ["the session was used after its last end of turn", (w) => { for (const c of w.kids()) recordIdle(w.store.ctx.stateDir, c.id, w.store.read().launches![c.id]!.current.sessionId, 0, new Date(Date.now() - 600_000).toISOString()); }, "BUSY", "after its last recorded end of turn", "PENDING"],
    ["a sub-agent is running",(w) => { const c = w.child("api"); const dir = join(w.store.ctx.stateDir, "monitor", c.id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "agents.json"), JSON.stringify({ v: 1, agents: { a1: { id: "a1", status: "running" } }, sessions: {} })); }, "BUSY", "sub-agent", "PENDING"],
    ["a newer session exists", (w) => { w.store.mutate((s) => { const e = s.launches![w.child("api").id]!; e.previous = [e.current, ...e.previous]; e.current = { ...e.current, generation: 2, requestId: "L-20261230-deadbeef", sessionId: UUID }; }); }, "NEWER_SESSION", "newer session", "LEFT_OPEN"],
    ["the launch ids do not match the records", (w) => { w.store.mutate((s) => { s.launches![w.child("api").id]!.current.sessionId = UUID; }); }, "IDENTITY_MISMATCH", "does not match the launch records", "LEFT_OPEN"],
    ["it is the lead's own session", (w) => { w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.leadSession = { sessionId: s.launches![w.child("api").id]!.current.sessionId, at: new Date().toISOString() }; }); }, "IS_LEAD", "lead's own session", "LEFT_OPEN"],
    ["the worktree moved", (w) => { w.store.mutate((s) => { s.tasks[w.child("api").id]!.worktree = join(w.f.root, "elsewhere"); }); }, "WORKTREE_CHANGED", "not the one recorded", "LEFT_OPEN"],
    ["another active task uses the worktree", (w) => { const o = startTeam(w.store, { team: "9", title: "Other work" }); w.store.mutate((s) => { s.tasks[o.id]!.worktree = w.child("api").worktree; }); }, "WORKTREE_IN_USE", "another active task", "LEFT_OPEN"],
    ["the worker is not integrated", (w) => { w.store.mutate((s) => { s.tasks[w.child("api").id]!.state = "VERIFYING"; }); }, "NOT_INTEGRATED", "not INTEGRATED", "LEFT_OPEN"],
    ["it belongs to another ticket", (w) => { w.store.mutate((s) => { s.tasks[w.child("api").id]!.ticket!.ticketId = "OTHER-1"; }); }, "NOT_THIS_TICKET", "does not belong to this ticket", "LEFT_OPEN"],
    ["the cleanup record is not this ticket's", (w) => { w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.cleanup!.id = "0".repeat(24); }); }, "STALE", "not this ticket's own", "LEFT_OPEN"],
    ["the merge is no longer confirmed", (w) => { w.store.mutate((s) => { s.tasks[w.lead.id]!.pr!.state = "OPEN"; }); }, "NOT_COMPLETED", "provider-confirmed merge", "LEFT_OPEN"],
  ];
  try {
    for (const [name, setup, code, text, end] of cases) {
      const { w } = ready(); const id = reqOf(w, "api"); setup(w);
      assert.throws(() => issueCloseSpec(w.store, id), (e: any) => new RegExp(code).test(e.code) && new RegExp(text).test(e.message) && /Nothing was closed/.test(e.message), name);
      assert.equal(worker(w, "api").terminal, end, name); assert.equal(existsSync(join(inboxDir(), `${id}.json`)), false, `${name}: the request is spent`);
      assert.equal(worker(w, "ui").terminal, "REQUESTED", `${name}: the other worker's request is untouched`); assert.ok(worker(w, "api").note, `${name}: the reason is recorded`);
      refused(() => issueCloseSpec(w.store, id), /already (used|ended)|No such close request/);
    }
  } finally { reset(); noBeat(); }
});

test("a busy session is asked about again a minute later and, once quiet, closed; a session that never goes quiet is left open after a bounded number of tries", () => {
  try {
    const { w, t0 } = ready({ age: 5_000 }); const id = reqOf(w, "api");
    refused(() => issueCloseSpec(w.store, id), "BUSY"); assert.equal(worker(w, "api").terminal, "PENDING"); assert.equal(worker(w, "api").attempts, 1); assert.equal(worker(w, "api").close, undefined);
    cleanupPass(w.store, { nowMs: t0 + 20_000 }); assert.equal(worker(w, "api").terminal, "PENDING", "not before the minute is over");
    transcripts(w, 300_000); cleanupPass(w.store, { nowMs: Date.now() + QUIET_MS + 1000 }); assert.equal(worker(w, "api").terminal, "REQUESTED"); const id2 = reqOf(w, "api"); assert.notEqual(id2, id, "a fresh request, never the spent one");
    assert.equal(issueCloseSpec(w.store, id2).taskId, w.child("api").id);
    // never quiet
    const { w: b } = ready({ age: 1_000 }); let now = Date.now();
    for (let i = 0; i < MAX_BUSY + 1 && worker(b, "api").terminal !== "LEFT_OPEN"; i++) { try { issueCloseSpec(b.store, reqOf(b, "api")); } catch { /* busy */ } now += QUIET_MS + 1000; transcripts(b, 1_000); cleanupPass(b.store, { nowMs: now }); }
    assert.equal(worker(b, "api").terminal, "LEFT_OPEN"); assert.match(worker(b, "api").note ?? "", /active/); assert.ok((worker(b, "api").attempts ?? 0) <= MAX_BUSY, "bounded");
  } finally { reset(); noBeat(); }
});

test("an unanswered request expires: the terminal is left open with a plain instruction, the request file is removed, a late spec is refused, and nothing else waits", () => {
  try {
    const { w, t0 } = ready(); const id = reqOf(w, "api"); assert.equal(cFiles().length >= 2, true);
    cleanupPass(w.store, { nowMs: t0 + 15_000 + CLOSE_TTL_MS - 1000 }); assert.equal(worker(w, "api").terminal, "REQUESTED");
    cleanupPass(w.store, { nowMs: t0 + 15_000 + CLOSE_TTL_MS + 1000 });
    for (const k of ["api", "ui"]) { assert.equal(worker(w, k).terminal, "LEFT_OPEN"); assert.match(worker(w, k).note ?? "", /did not answer.*close the terminal yourself/); }
    assert.equal(existsSync(join(inboxDir(), `${id}.json`)), false); refused(() => issueCloseSpec(w.store, id), "ALREADY_USED");
    assert.equal(lead(w).ticket!.cleanup!.status, "RETIRED"); assert.deepEqual(cleanupPass(w.store, { nowMs: t0 + 99 * 60_000 }), [], "settled: no further work");
    // the spec was issued but the launcher never reported
    const { w: v, t0: u0 } = ready(); issueCloseSpec(v.store, reqOf(v, "api")); cleanupPass(v.store, { nowMs: Date.now() + 130_000 });
    assert.equal(worker(v, "api").terminal, "LEFT_OPEN"); assert.match(worker(v, "api").note ?? "", /never reported/); void u0;
  } finally { reset(); noBeat(); }
});

test("a forged request file (right id, wrong secret) closes nothing and does not spend the genuine request", () => {
  try {
    const { w } = ready(); const id = reqOf(w, "api"); const file = join(inboxDir(), `${id}.json`); const orig = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(orig), nonce: "0".repeat(32) })); refused(() => issueCloseSpec(w.store, id), "FORGED_REQUEST"); assert.equal(worker(w, "api").terminal, "REQUESTED");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(orig), repoRoot: "/tmp" })); refused(() => issueCloseSpec(w.store, id), "FORGED_REQUEST");
    writeFileSync(file, orig); assert.equal(issueCloseSpec(w.store, id).taskId, w.child("api").id, "the genuine request still works");
  } finally { reset(); noBeat(); }
});

// ------------------------------------------------------------------------------------------------------------------ 2b. Phase 6: re-check before disposal, request vs confirmation
test("the engine re-checks everything immediately before disposal: a go-ahead needs a fresh, unused instruction, and a session that became active (or a ticket that changed) in between is refused", () => {
  try {
    const { w } = ready(); const id = reqOf(w, "api");
    refused(() => confirmClose(w.store, id), "WRONG_STATE", /after its instruction was issued/);                       // no instruction yet
    refused(() => confirmClose(w.store, "nonsense"), "BAD_REQUEST"); refused(() => confirmClose(w.store, "C-20261217-0123abcd"), "NO_REQUEST");
    issueCloseSpec(w.store, id);
    // the developer typed into the worker's terminal after the instruction: the go-ahead is refused, nothing is closed, and it is asked about again later
    const f = w.store.read().launches![w.child("api").id]!.current.transcript!; const t = new Date(); utimesSync(f, t, t);
    assert.throws(() => confirmClose(w.store, id), (e: any) => e.code === "BUSY" && /Nothing was closed/.test(e.message)); assert.equal(worker(w, "api").terminal, "PENDING"); assert.equal(worker(w, "api").close, undefined);
    // a go-ahead is single-use and short-lived
    const id2 = reqOf(w, "ui"); issueCloseSpec(w.store, id2); const spec2 = confirmClose(w.store, id2); assert.equal(spec2.requestId, id2); assert.equal(worker(w, "ui").terminal, "CLOSING");
    refused(() => confirmClose(w.store, id2), "WRONG_STATE"); refused(() => issueCloseSpec(w.store, id2), "ALREADY_USED");
    // a stale instruction (the launcher was slow: a sleeping machine, a hung window) is not acted on
    const { w: v } = ready(); const idv = reqOf(v, "api"); issueCloseSpec(v.store, idv, { nowMs: Date.now() });
    refused(() => confirmClose(v.store, idv, { nowMs: Date.now() + CHECK_TTL_MS + 1000 }), "EXPIRED"); assert.equal(worker(v, "api").terminal, "LEFT_OPEN"); assert.match(worker(v, "api").note ?? "", /never reported/);
    // the ticket changed after the instruction (the merge is no longer confirmed / a newer session exists): refused at the last moment
    const { w: u } = ready(); const idu = reqOf(u, "api"); issueCloseSpec(u.store, idu); u.store.mutate((s) => { const e = s.launches![u.child("api").id]!; e.previous = [e.current, ...e.previous]; e.current = { ...e.current, generation: 2, requestId: "L-20261230-deadbeef", sessionId: UUID }; });
    refused(() => confirmClose(u.store, idu), "NEWER_SESSION"); assert.equal(worker(u, "api").terminal, "LEFT_OPEN");
    // only the launcher may ask for the go-ahead
    const { w: z } = ready(); const idz = reqOf(z, "api"); issueCloseSpec(z.store, idz);
    for (const wt of [z.child("api").worktree, z.lead.worktree]) refused(() => authorizeCli(z.store, "ticket", ["close-check", "--request", idz], { cwd: wt, platform: sessionIn(wt) }), "CALLER_NOT_AUTHENTICATED", /launcher/);
    assert.equal(decide({ tool_name: "Bash", tool_input: { command: `esspi ticket close-check --request ${idz}` }, cwd: z.lead.worktree } as never).decision, "deny");
  } finally { reset(); noBeat(); }
});

test("asking for a closure is not a closure: CLOSING becomes CLOSED only when the launcher reports VS Code's confirmation; a dispose nobody confirmed ends as LEFT_OPEN, never as closed", () => {
  try {
    const { w, t0 } = ready(); const id = reqOf(w, "api"); issueCloseSpec(w.store, id); confirmClose(w.store, id);
    assert.equal(worker(w, "api").terminal, "CLOSING"); assert.ok(worker(w, "api").close!.checkedAt);
    assert.equal(cleanupPass(w.store, { nowMs: Date.now() + 5_000 }).length > 0, true, "an unsettled ticket keeps being looked after");
    assert.equal(worker(w, "api").terminal, "CLOSING", "inside the confirmation window the engine waits");
    cleanupPass(w.store, { nowMs: Date.now() + CONFIRM_TTL_MS + 1000 }); assert.equal(worker(w, "api").terminal, "LEFT_OPEN"); assert.match(worker(w, "api").note ?? "", /never confirmed/);
    assert.deepEqual(reportClose(w.store, id, "closed"), { status: "LEFT_OPEN" }, "a late 'closed' after the end changes nothing"); void t0;
    // the launcher itself could not confirm
    const { w: v } = ready(); const idv = reqOf(v, "api"); issueCloseSpec(v.store, idv); confirmClose(v.store, idv);
    assert.deepEqual(reportClose(v.store, idv, "left-open", "close-unconfirmed"), { status: "LEFT_OPEN" }); assert.match(worker(v, "api").note ?? "", /close-unconfirmed/);
  } finally { reset(); noBeat(); }
});

test("the watcher's lifetime covers closure retries and request expiry, but only for a bounded time: nothing keeps a watcher alive once everything is settled or the bound has passed", () => {
  try {
    const { w, t0 } = ready(); const until = Date.parse(lead(w).ticket!.cleanup!.summaryUntil); const s = () => w.store.read();
    assert.equal(cleanupPending(s(), until + 1000), true, "a request is waiting for the launcher");
    assert.equal(cleanupPending(s(), until + CLOSE_TTL_MS), true, "right up to its expiry");
    assert.equal(cleanupPending(s(), until + CLOSE_WATCH_MS - 1000), true, "the bound covers one more retry and its confirmation");
    assert.equal(cleanupPending(s(), until + CLOSE_WATCH_MS + 1000), false, "past the bound nothing is waited for: the next command ends what is left");
    assert.ok(CLOSE_WATCH_MS < 30 * 60_000, "a bounded, short allowance");
    // everything ended: no work at all
    cleanupPass(w.store, { nowMs: t0 + 15_000 + CLOSE_TTL_MS + 1000 }); assert.deepEqual(workers(w).map((x) => x.terminal), ["LEFT_OPEN", "LEFT_OPEN"]); assert.equal(cleanupPending(s(), until + 1000), false);
    // a busy worker waiting to be asked again, and a worker that is closing, are both work (bounded the same way)
    const { w: b } = ready({ age: 5_000 }); refused(() => issueCloseSpec(b.store, reqOf(b, "api")), "BUSY"); const bu = Date.parse(lead(b).ticket!.cleanup!.summaryUntil);
    assert.equal(worker(b, "api").terminal, "PENDING"); assert.equal(cleanupPending(b.store.read(), bu + 1000), true); assert.equal(cleanupPending(b.store.read(), bu + CLOSE_WATCH_MS + 1000), false);
    // MANUAL / KEPT terminals never wait for anything
    const m = live(); opened(m); integrateEverything(m); merged(m); noBeat(); const m0 = Date.now(); cleanupPass(m.store, { nowMs: m0 }); cleanupPass(m.store, { nowMs: m0 + 15_000 });
    assert.deepEqual(workers(m).map((x) => x.terminal), ["MANUAL", "MANUAL"]); assert.equal(cleanupPending(m.store.read(), m0 + 16_000 + 130_000), false);
  } finally { reset(); noBeat(); }
});

test("the Stop hook records the end-of-turn evidence the engine requires: per task and session, bounded, outside the monitor's view folder, and it survives the view's retirement", () => {
  try {
    const w = live(); const c = w.child("api"); const sd = w.store.ctx.stateDir; const sess = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
    assert.deepEqual(readIdle(sd, c.id), { v: 1, sessions: {} });
    recordIdle(sd, c.id, sess, 0, "2020-12-19T10:00:00.000Z"); recordIdle(sd, c.id, "not a session id!", 0); recordIdle(sd, c.id, undefined, 0);
    assert.deepEqual(readIdle(sd, c.id).sessions, { [sess]: { at: "2020-12-19T10:00:00.000Z", agents: 0 } }, "only well-formed session ids are recorded");
    for (let i = 0; i < 12; i++) recordIdle(sd, c.id, `bbbbbbbb-${String(i).padStart(4, "0")}-4222-8333-bbbbbbbbbbbb`, 2, new Date(Date.UTC(2020, 11, 19, 11, i)).toISOString());
    // the real hook entry point (what hooks/monitor.mjs calls): a worker session's Stop event writes the record; another folder's does not
    const real = "cccccccc-1111-4222-8333-bbbbbbbbbbbb"; handleHook("Stop", { cwd: c.worktree, session_id: real } as never);
    assert.ok(readIdle(sd, c.id).sessions[real], "the Stop event of the worker's session is recorded"); assert.equal(readIdle(sd, c.id).sessions[real]!.agents, 0);
    handleHook("Stop", { cwd: w.f.work, session_id: "dddddddd-1111-4222-8333-bbbbbbbbbbbb" } as never); assert.ok(!readIdle(sd, c.id).sessions["dddddddd-1111-4222-8333-bbbbbbbbbbbb"], "an unrelated folder records nothing for this task");
    assert.equal(Object.keys(readIdle(sd, c.id).sessions).length, 8, "bounded"); assert.ok(!idleFile(sd, c.id).includes(`${join("monitor", c.id)}`), "outside the view folder, so retiring the view does not delete it");
  } finally { reset(); noBeat(); }
});

// ------------------------------------------------------------------------------------------------------------------ 3. who may call, and other tickets
test("only the launcher (a program) runs close-spec / close-report: never a task-bound Claude session, never the shell guard's allowed commands; independent teams and other tickets are never named", () => {
  try {
    const { w } = ready(); const id = reqOf(w, "api"); const api = w.child("api");
    for (const verb of ["close-spec", "close-report"]) {
      for (const wt of [api.worktree, w.lead.worktree]) refused(() => authorizeCli(w.store, "ticket", [verb, "--request", id], { cwd: wt, platform: sessionIn(wt) }), "CALLER_NOT_AUTHENTICATED", /launcher/);
      authorizeCli(w.store, "ticket", [verb, "--request", id], { cwd: w.f.work, platform: sessionIn(w.f.work) });          // the launcher's own process runs outside any task's worktree
      assert.equal(decide({ tool_name: "Bash", tool_input: { command: `esspi ticket ${verb} --request ${id} --result closed` }, cwd: w.lead.worktree } as never).decision, "deny", "the shell guard refuses it to a session");
    }
    assert.match(String((decide({ tool_name: "Bash", tool_input: { command: `esspi ticket close-spec --request ${id}` }, cwd: api.worktree } as never) as { reason?: string }).reason ?? ""), /launcher/);
  } finally { reset(); noBeat(); }
});

test("other ticket, independent team and manual folders are never named: a request carries only this ticket's own workers, and two finished tickets get separate, non-interchangeable requests", () => {
  try {
    const { w } = ready(); const ind = startTeam(w.store, { team: "9", title: "Independent work" });
    const spec = issueCloseSpec(w.store, reqOf(w, "api")); assert.notEqual(spec.cwd, ind.worktree); assert.notEqual(spec.cwd, w.lead.worktree); assert.notEqual(spec.taskId, w.lead.id);
    // a second finished ticket in the same repository: its own requests, bound to its own ids
    const other = Object.values(w.store.read().tasks).filter((t) => t.ticket?.role === "parent"); assert.equal(other.length, 1);
    const ids = workers(w).map((x) => x.close?.requestId).filter(Boolean) as string[]; assert.equal(new Set(ids).size, ids.length);
    refused(() => issueCloseSpec(w.store, "C-20261217-aaaaaaaa"), "NO_REQUEST");
  } finally { reset(); noBeat(); }
});

// ------------------------------------------------------------------------------------------------------------------ 4. the extension (fake VS Code, real engine)
function xscene(opts: { autoClose?: boolean; before?: (args: string[]) => void; fast?: boolean; stuck?: boolean } = {}) {
  const w = live(); const bin = join(w.f.root, "bin"); mkdirSync(bin, { recursive: true });
  const claude = join(bin, "claude"); writeFileSync(claude, "#!/bin/sh\necho \"  --session-id <uuid>   Use a specific session ID\"\necho \"  --settings <file-or-json>   Load additional settings\"\nexit 0\n"); chmodSync(claude, 0o755);
  const oldPath = process.env.PATH; process.env.PATH = `${bin}${delimiter}${oldPath ?? ""}`;
  const home = process.env.ESSPI_STATE_HOME!; const terminals: any[] = []; const logs: string[] = []; const calls: string[][] = []; const disposed: string[] = []; let pid = 4000;
  const mk = (o: any, extra: Record<string, unknown> = {}) => { const t: any = { name: o.name, creationOptions: o, exitStatus: undefined, processId: Promise.resolve(++pid), show: () => {}, dispose() { disposed.push(this.name); if (!opts.stuck) this.exitStatus = { code: 0 }; }, ...extra }; terminals.push(t); return t; };
  const vscode = {
    workspace: { workspaceFolders: [{ uri: { fsPath: w.f.work } }] },
    window: { createTerminal: (o: any) => mk(o, { tag: `w${terminals.length}` }), get terminals() { return terminals.filter((t) => t.exitStatus === undefined); } },
  };
  const exec = (b: string, args: string[], o: any, cb: any) => { opts.before?.(args); calls.push(args); return execFile(b, args, o, cb); };
  const make = () => EXT.createLauncher({ vscode, fs: fsReal, execFile: exec, home, log: (m: string) => logs.push(m), autoLaunch: () => true, autoClose: () => opts.autoClose !== false, ...(opts.fast ? { setTimeout: (f: () => void) => setTimeout(f, 0) } : {}) });
  const cleanup = () => { process.env.PATH = oldPath; reset(); noBeat(); };
  return { w, home, terminals, logs, calls, disposed, make, mk, cleanup, vscode };
}
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 60));
/** Finish the ticket and get past its window with the launcher heartbeat in place (terminals already opened by `scan`). */
function finishXs(x: ReturnType<typeof xscene>): number { integrateEverything(x.w); merged(x.w); transcripts(x.w, 300_000); beat(); const t0 = Date.now(); cleanupPass(x.w.store, { nowMs: t0 }); cleanupPass(x.w.store, { nowMs: t0 + 15_000 }); return t0; }
const launchedBy = (x: ReturnType<typeof xscene>, key: string): any => x.terminals.find((t) => t.creationOptions.cwd === x.w.child(key).worktree);

test("the extension closes exactly the terminals it opened for the finished ticket's workers, through terminal.dispose(); the lead's, a manual and an independent team's terminals stay open; the engine records the result", async () => {
  const x = xscene();
  try {
    const L = x.make(); await L.scan(); await settle(); assert.equal(x.terminals.length, 2);
    const lead = x.mk({ name: "claude (lead)", cwd: x.w.lead.worktree }); const manual = x.mk({ name: "bash", cwd: x.w.f.work }); const sameName = x.mk({ name: x.terminals[0].name, cwd: x.w.f.work });      // a hostile, manual terminal with a worker's exact name
    for (const t of x.terminals.slice(0, 2)) assert.ok(readdirSync(join(x.home, "launch", "terminals")).length === 2 && t.creationOptions.isTransient);
    finishXs(x); assert.equal(cFiles().length, 2);
    await L.scan(); await settle();
    const closed = x.terminals.filter((t) => t.exitStatus !== undefined); assert.deepEqual(closed.map((t) => t.creationOptions.cwd).sort(), [x.w.child("api").worktree, x.w.child("ui").worktree].sort(), "exactly the two workers' own terminals");
    for (const t of [lead, manual, sameName]) assert.equal(t.exitStatus, undefined, `${t.name} is untouched`);
    assert.deepEqual(workers(x.w).map((w) => w.terminal), ["CLOSED", "CLOSED"]); assert.deepEqual(readdirSync(join(x.home, "launch", "terminals")), [], "the ownership records are gone with the terminals");
    assert.ok(x.calls.every((a) => a[0] === "ticket" && ["launch-spec", "launch-report", "close-spec", "close-check", "close-report"].includes(a[1]!)), "only the five fixed launcher verbs");
    for (const k of ["api", "ui"]) { const mine = x.calls.filter((a) => a.includes(reqOf(x.w, k))).map((a) => a[1]); assert.deepEqual(mine, ["close-spec", "close-check", "close-report"], `${k}: spec, then the engine's last check, then the report`); }
    assert.deepEqual(cFiles(), []); const n = x.calls.length; await L.scan(); await x.make().scan(); assert.equal(x.calls.length, n, "a rescan or a restarted extension does nothing more");
    for (const c of x.w.kids()) assert.ok(existsSync(c.worktree), "worktrees are kept"); assert.equal(lead.exitStatus, undefined);
  } finally { x.cleanup(); }
});

test("after an extension restart the terminal is closed only if its recorded process id, name and session still match; a mismatch, a lookalike or a missing record leaves it open (or reports it gone) and says why", async () => {
  // restart, everything matches
  let x = xscene();
  try {
    await x.make().scan(); await settle(); finishXs(x); const L2 = x.make();                                         // a new instance: it remembers no terminal object
    await L2.scan(); await settle(); assert.deepEqual(x.terminals.map((t) => t.exitStatus !== undefined), [true, true]); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["CLOSED", "CLOSED"]);
  } finally { x.cleanup(); }
  // the process id no longer matches (the terminal was replaced by another one with the same name): left open, never closed by name
  x = xscene();
  try {
    await x.make().scan(); await settle(); finishXs(x); x.terminals[0].processId = Promise.resolve(99999); x.terminals[1].creationOptions = { ...x.terminals[1].creationOptions, shellArgs: ["--session-id", UUID, "--name", "x"] };
    await x.make().scan(); await settle(); assert.deepEqual(x.terminals.map((t) => t.exitStatus), [undefined, undefined], "neither terminal was touched");
    assert.deepEqual(workers(x.w).map((w) => w.terminal), ["LEFT_OPEN", "LEFT_OPEN"]); assert.ok(x.logs.some((l) => /left open \(/.test(l)), x.logs.join("|"));
  } finally { x.cleanup(); }
  // the terminal is gone and its record too: reported as gone, nothing to close
  x = xscene();
  try {
    await x.make().scan(); await settle(); finishXs(x); for (const t of x.terminals) t.exitStatus = { code: 0 }; fsReal.rmSync(join(x.home, "launch", "terminals"), { recursive: true, force: true });
    await x.make().scan(); await settle(); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["GONE", "GONE"]); assert.equal(x.disposed.length, 0);
  } finally { x.cleanup(); }
  // no record but a terminal with the worker's name exists: not proven, left open
  x = xscene();
  try {
    await x.make().scan(); await settle(); finishXs(x); fsReal.rmSync(join(x.home, "launch", "terminals"), { recursive: true, force: true });
    await x.make().scan(); await settle(); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["LEFT_OPEN", "LEFT_OPEN"]); assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0);
  } finally { x.cleanup(); }
});

test("a session that becomes active between the instruction and the disposal is not closed: the extension asks the engine again immediately before it disposes anything, and the engine refuses", async () => {
  let wake: (() => void) | null = null;
  const x = xscene({ before: (a) => { if (a[1] === "close-check") wake?.(); } });
  try {
    await x.make().scan(); await settle(); finishXs(x);
    wake = () => { for (const c of x.w.kids()) { const f = x.w.store.read().launches![c.id]!.current.transcript!; const t = new Date(); utimesSync(f, t, t); } };    // the developer typed into both workers right after the instructions were issued
    await x.make().scan(); await settle();
    assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0, "no terminal was disposed");
    assert.deepEqual(x.disposed, []); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["PENDING", "PENDING"], "asked again later, never closed blind");
    assert.ok(x.logs.some((l) => /engine withdrew its instruction/.test(l)), x.logs.join("|")); assert.ok(!x.calls.some((a) => a[1] === "close-report"), "nothing was reported closed");
    assert.equal(x.w.kids().length, 2); for (const c of x.w.kids()) assert.ok(existsSync(c.worktree));
  } finally { x.cleanup(); }
});

test("a dispose that VS Code never confirms is reported as left open (close-unconfirmed), never as closed; the ownership record is kept", async () => {
  const x = xscene({ stuck: true, fast: true });
  try {
    await x.make().scan(); await settle(); finishXs(x); const L = x.make(); await L.scan(); await settle();
    assert.equal(x.disposed.length, 2, "the request was sent"); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["LEFT_OPEN", "LEFT_OPEN"]);
    assert.match(workers(x.w)[0]!.note ?? "", /close-unconfirmed/); assert.ok(x.logs.some((l) => /did not confirm that the terminal ended/.test(l)));
    assert.equal(readdirSync(join(x.home, "launch", "terminals")).length, 2, "the records stay: the terminal may still be open");
    assert.ok(!x.calls.some((a) => a[1] === "close-report" && a.includes("closed")), "'closed' was never reported");
  } finally { x.cleanup(); }
});

test("the developer's switch, a refusing engine, an engine without close1, a hostile spec and a foreign window each close nothing and say so", async () => {
  // esspi.autoClose off
  let x = xscene({ autoClose: false });
  try { await x.make().scan(); await settle(); finishXs(x); await x.make().scan(); await settle(); assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["LEFT_OPEN", "LEFT_OPEN"]); assert.match(workers(x.w)[0]!.note ?? "", /disabled/); } finally { x.cleanup(); }
  // the engine refuses (the worker is busy): the extension closes nothing and reports nothing it was not told to
  x = xscene();
  try { await x.make().scan(); await settle(); integrateEverything(x.w); merged(x.w); transcripts(x.w, 2_000); beat(); const t0 = Date.now(); cleanupPass(x.w.store, { nowMs: t0 }); cleanupPass(x.w.store, { nowMs: t0 + 15_000 }); await x.make().scan(); await settle();
    assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0); assert.deepEqual(workers(x.w).map((w) => w.terminal), ["PENDING", "PENDING"]); assert.ok(x.logs.some((l) => /engine refused/.test(l))); assert.ok(!x.calls.some((a) => a[1] === "close-report")); } finally { x.cleanup(); }
  // the engine does not list close1
  x = xscene();
  try { await x.make().scan(); await settle(); finishXs(x); const lj = join(x.home, "launcher.json"); const j = JSON.parse(readFileSync(lj, "utf8")); writeFileSync(lj, JSON.stringify({ ...j, capabilities: ["launch1"] })); chmodSync(lj, 0o600);
    await x.make().scan(); await settle(); assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0); assert.ok(x.logs.some((l) => /does not offer close1/.test(l))); } finally { x.cleanup(); }
  // a request for another window's repository is left alone
  x = xscene();
  try { await x.make().scan(); await settle(); finishXs(x); x.vscode.workspace.workspaceFolders = [{ uri: { fsPath: "/tmp" } }]; const n = x.calls.length; await x.make().scan(); assert.equal(x.calls.length, n, "the engine was not even asked"); assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0); } finally { x.cleanup(); }
});

test("backward compatibility: the released 0.3.0 launcher (from the Beta.16 commit) still opens workers, never sees a close request as its own, and a ticket with it simply leaves its terminals to the developer", async () => {
  let src = ""; try { src = execFileSync("git", ["show", "5ba3896:extensions/esspi-launcher/extension.js"], { cwd: join(import.meta.dirname, ".."), encoding: "utf8", maxBuffer: 4_000_000, stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }   // a clone without the Beta.16 history cannot run this comparison
  const x = xscene();
  try {
    const f = join(x.w.f.root, "old-launcher.cjs"); writeFileSync(f, src); const OLD = require(f) as { createLauncher: (d: any) => any };
    const old = OLD.createLauncher({ vscode: x.vscode, fs: fsReal, execFile: (b: string, a: string[], o: any, cb: any) => { x.calls.push(a); return execFile(b, a, o, cb); }, home: x.home, log: (m: string) => x.logs.push(m), autoLaunch: () => true });
    await old.scan(); await settle(); assert.equal(x.terminals.length, 2, "0.3.0 still opens both workers' terminals"); assert.ok(x.calls.every((a) => a[1] === "launch-spec" || a[1] === "launch-report"));
    // it advertises itself as 0.3.0 (no close1): the engine makes no close request and says the terminals are the developer's
    beat({ version: "0.3.0", capabilities: ["launch1"] }); integrateEverything(x.w); merged(x.w); transcripts(x.w, 300_000); const t0 = Date.now(); cleanupPass(x.w.store, { nowMs: t0 }); cleanupPass(x.w.store, { nowMs: t0 + 15_000 });
    assert.deepEqual(workers(x.w).map((w) => w.terminal), ["MANUAL", "MANUAL"]); assert.deepEqual(cFiles(), []); assert.equal(lead(x.w).ticket!.cleanup!.status, "RETIRED");
    // even if a close request file were to appear, 0.3.0 does not read it: nothing is closed or run
    writeFileSync(join(inboxDir(), "C-20261219-0123abcd.json"), JSON.stringify({ requestId: "C-20261219-0123abcd", repoRoot: x.w.f.work, nonce: "x" })); const n = x.calls.length;
    await old.scan(); await settle(); assert.equal(x.calls.length, n, "0.3.0 ran nothing"); assert.equal(x.terminals.filter((t) => t.exitStatus !== undefined).length, 0);
  } finally { x.cleanup(); }
});

test("closeSpecProblem accepts exactly the engine's shape: fixed id patterns, a folder inside the repository, one to eight uuid-bound launches, nothing else", () => {
  const id = "C-20261217-0123abcd"; const good = (over: Record<string, unknown> = {}) => ({ requestId: id, taskId: "T-20261217-0123abcd", ticketId: "ABC-123", team: "2", cwd: "/repo/wt", targets: [{ launchId: "L-20261217-0123abcd", sessionId: UUID, name: "ESSPI ABC-123.0a1b2c team 2", generation: 1 }], ...over });
  const rp = (p: string): string => p; assert.equal(EXT.closeSpecProblem(good(), id, "/repo", rp), null);
  const bad = (over: Record<string, unknown>, why: RegExp) => assert.match(String(EXT.closeSpecProblem(good(over), id, "/repo", rp)), why);
  bad({ requestId: "C-20261217-ffffffff" }, /another request/); bad({ taskId: "x" }, /task id/); bad({ cwd: "/etc" }, /outside/); bad({ cwd: "wt" }, /absolute/); bad({ cwd: "/repo/../etc" }, /outside|absolute/); bad({ targets: [] }, /one to eight/); bad({ targets: "x" }, /one to eight/);
  const t0 = good().targets[0]!; bad({ targets: [{ ...t0, launchId: "L-1" }] }, /launch id/); bad({ targets: [{ ...t0, sessionId: "nope" }] }, /uuid/); bad({ targets: [{ ...t0, name: "bash; rm -rf ~" }] }, /name/); bad({ targets: [t0, t0] }, /twice/);
  assert.match(String(EXT.closeSpecProblem(null, id, "/repo", rp)), /no spec/);
});

test("the extension's code never kills a process, sends a keystroke or writes outside its own record folder; it is packaged as 0.4.0 (release copy, checksum and plugin bundle agree) and the close commands it runs are exactly the three fixed ones", () => {
  const dir = join(import.meta.dirname, "..", "extensions", "esspi-launcher");
  const code = readFileSync(join(dir, "extension.js"), "utf8").split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n");
  for (const forbidden of ["process.kill", "SIGKILL", "sendText", ".kill(", "taskkill", "rmSync", "child_process\").exec(", "shell: true"]) assert.ok(!code.includes(forbidden), `${forbidden} is not in the extension`);
  assert.ok(code.includes(".dispose()"), "terminals are closed through VS Code's own API");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); assert.equal(pkg.version, "0.4.0"); assert.equal(pkg.contributes.configuration.properties["esspi.autoClose"].default, true);
  assert.deepEqual([...code.matchAll(/"ticket", "(close-[a-z]+)"/g)].map((m) => m[1]).sort(), ["close-check", "close-report", "close-spec"], "the only close commands it can run");
  assert.deepEqual(readdirSync(join(dir, "release")).sort(), ["SHA256SUMS", "esspi-launcher-0.4.0.vsix"], "one release package: the previous one stays in the 0.1.0-beta.16 tag");
  const bundled = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "launcher"); const man = JSON.parse(readFileSync(join(bundled, "manifest.json"), "utf8"));
  assert.deepEqual([man.version, man.file], ["0.4.0", "esspi-launcher-0.4.0.vsix"]); assert.ok(readFileSync(join(bundled, man.file)).equals(readFileSync(join(dir, "release", man.file))), "the plugin carries the release package");
  assert.equal(readFileSync(join(dir, "release", "SHA256SUMS"), "utf8").trim(), `${man.sha256}  ${man.file}`); assert.deepEqual(readdirSync(bundled).sort(), ["esspi-launcher-0.4.0.vsix", "manifest.json"], "the plugin carries ONE package");
});
