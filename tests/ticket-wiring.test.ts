// Beta.14 Phase 3: the places where tickets meet the rest of the product. Session registration at SessionStart, the editor view, the monitor, and independent
// teams working beside a ticket without ever being touched by it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { handleSessionStart } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { setPlatformOverride } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { allRecords, sessionsDir, verifySession } from "../plugins/esspi-ai-dev/engine/sessions.ts";
import { activateTicket } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { computeDesired } from "../plugins/esspi-ai-dev/engine/workspace.ts";
import { makeFixture, PLUGIN } from "./helpers.ts";
import { reset, sessionIn, ticket } from "./ticket-helpers.ts";

test("SessionStart registers the session in a repository ESSPI is already used in, and never touches a repository it is not", () => {
  try {
    const f = makeFixture(); const store = openStore(f.work); setPlatformOverride(sessionIn(f.work));
    handleSessionStart({ cwd: f.work, session_id: "abc" });
    assert.equal(existsSync(store.ctx.stateDir), false, "opening Claude Code in a project that never used ESSPI creates nothing");
    startTeam(store, { team: "1", title: "First" });                                                    // now it is an ESSPI repository
    assert.equal(existsSync(sessionsDir(store)), false);
    handleSessionStart({ cwd: f.work, session_id: "abc" });
    const [rec] = allRecords(store); assert.ok(rec); assert.equal(rec!.pid, 9001); assert.equal(rec!.sessionId, "abc");
    assert.equal(verifySession(store, { pid: 9001, cwd: f.work, startTime: "1", cmd: ["claude"] }).ok, true, "and it verifies against the real engine files");
    handleSessionStart({ cwd: f.work, session_id: "abc" }); assert.equal(allRecords(store).length, 1, "idempotent: a resumed or repeated start refreshes the same record");
  } finally { reset(); }
});

test("SessionStart on a platform that cannot identify sessions registers nothing and does not fail; independent teams are unaffected", () => {
  const f = makeFixture(); const store = openStore(f.work);
  startTeam(store, { team: "1", title: "First" });
  setPlatformOverride({ id: "x", supported: false, diagnostic: () => "not here", listSessions: () => ({ ok: false, why: "not here" }), owningSession: () => ({ ok: false, why: "not here" }), isAlive: () => "unknown" });
  try { assert.doesNotThrow(() => handleSessionStart({ cwd: f.work })); assert.deepEqual(allRecords(store), []); assert.equal(store.read().tasks[Object.keys(store.read().tasks)[0]!]!.state, "INITIALIZING"); } finally { reset(); }
});

test("the editor view lists tickets first, then teams by number, and labels a lead as a ticket (Number('T1') is never used to order anything)", () => {
  try {
    const w = ticket({ independent: 2 }); w.submit(); w.approve(); activateTicket(w.store, "T1");
    const names = computeDesired(w.store, { schema: 1, managed: {}, hidden: [] }).entries.map((e) => e.name);
    assert.match(names[0]!, /Main$/); assert.match(names[1]!, /^Ticket T1 — /); assert.deepEqual(names.slice(2).map((n) => /^Team (\d+)/.exec(n)![1]), ["1", "2", "3", "4"]);
  } finally { reset(); }
});

test("the monitor treats a worker as part of its ticket: no target sync, merge simulation or conflict job of its own; independent teams are still monitored", () => {
  try {
    const w = ticket({ independent: 1 }); w.submit(); w.approve(); activateTicket(w.store, "T1");
    const before = JSON.stringify(w.kids().map((c) => c.sync));
    const r = tick(w.store, { force: true }); assert.ok(r.ran);
    for (const c of w.kids()) { assert.equal(c.mergeCheck, undefined); assert.equal(c.conflictJob, undefined); }
    assert.equal(JSON.stringify(w.kids().map((c) => c.sync)), before, "a worker's sync state is not rewritten by target movement");
    assert.ok(w.store.read().tasks[w.independent[0]!.id]!.sync, "an independent team is still evaluated as before");
  } finally { reset(); }
});

test("independent teams coexist with a collaborative ticket under schema 2: their own plan, approval and slots are untouched by it", () => {
  try {
    const w = ticket({ independent: 2 }); w.submit(); w.approve(); activateTicket(w.store, "T1");
    const s = w.store.read(); assert.equal(s.schema, 2);
    for (const t of w.independent) { const x = s.tasks[t.id]!; assert.equal(x.ticket, undefined); assert.equal(x.team, t.team); assert.equal(x.branch, t.branch); assert.equal(x.worktree, t.worktree); assert.equal(s.teams[t.team]!.activeTaskId, t.id); }
    assert.equal((s.delegations ?? []).filter((d) => w.independent.some((t) => t.id === d.childTaskId)).length, 0, "no delegation names an independent team");
  } finally { reset(); }
});

test("every engine module the hooks and the CLI start from loads ON ITS OWN: the new state-layer imports created no import cycle that depends on load order", () => {
  // The first import decides the evaluation order of a cycle; a cycle that only works when something else was imported first breaks exactly one hook or command.
  const entries = ["state", "workflow", "delegate", "approval", "approvalcore", "coordinator", "completion", "hooks", "guard", "shellguard", "monitor", "ticket", "sessions", "compat", "capability", "platform", "watcher", "cli", "livemon", "delegation", "workerscope", "role", "mailbox", "liveness", "launch", "ticketview", "hookmail", "messaging", "ticketconfig", "claudebin", "sessionpolicy", "parentlock", "ticketmetrics", "ticketreport"];
  for (const m of entries) {
    const url = pathToFileURL(join(PLUGIN, "engine", `${m}.ts`)).href;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`], { encoding: "utf8", env: { ...process.env, ESSPI_NO_WATCHER: "1" } });
    assert.equal(r.status, 0, `${m}.ts on its own: ${r.stderr.split("\n").find((l) => /Error/.test(l)) ?? r.stderr.slice(0, 300)}`);
  }
});
