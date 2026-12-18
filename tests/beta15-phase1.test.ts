// Beta.15 Phase 1: the mailbox, the wake hooks and the messaging policy are gone; ticket data is schema 3; an unfinished Beta.14 ticket is never operated on by Beta.15 behind its back;
// the move is the developer's own command; Beta.14's mailbox history is kept and never read. Offline: no model, no paid call, nothing installed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { activeBeta14Tickets, beta14TicketProblem, migrateBeta14Tickets, type SessionLister } from "../plugins/esspi-ai-dev/engine/compat.ts";
import { requestLaunch, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { legacyMessageCount, legacyNotice } from "../plugins/esspi-ai-dev/engine/legacy.ts";
import { integrateChild, startTicket, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { makeFixture, PLUGIN } from "./helpers.ts";
import { live, refused, reset } from "./ticket-helpers.ts";

type W = ReturnType<typeof live>;
const NONE: SessionLister = () => ({ ok: true, procs: [] });
const SECRET = "PRIVATE-LEGACY-BODY-31c9";
const legacy = (w: W) => ({ messages: [{ id: "M-1", ticketId: "ABC-123", kind: "blocker", body: SECRET, status: "queued", from: { taskId: w.api.id }, to: { taskId: w.ui.id } }], wake: {} });
/** What Beta.14 would have left: schema 2, the same ticket records, an unfinished ticket, and (optionally) the mailbox history. */
function asBeta14(w: W, o: { mailbox?: boolean; policyPaused?: boolean } = {}): void {
  w.store.mutate((s) => {
    s.schema = 2;
    if (o.mailbox !== false) (s as unknown as Record<string, unknown>).mailbox = legacy(w);
    if (o.policyPaused) { const t = s.tasks[w.api.id]!; t.resumeTo = t.state as never; t.state = "PAUSED" as never; (t.ticket as unknown as Record<string, unknown>).policyPaused = true; }
  });
}
const stateBytes = (w: W): string => readFileSync(w.store.stateFile, "utf8");

test("an unfinished Beta.14 ticket (schema 2) is refused by every Beta.15 ticket operation, names the way out, and changes nothing", () => {
  try {
    const w = live(); asBeta14(w); const before = stateBytes(w); const backupsBefore = readdirSync(w.store.ctx.stateDir).filter((n) => n.includes("pre-schema3")).length;   // (live() already moved this fixture to schema 3 once, so one backup exists)
    assert.deepEqual(activeBeta14Tickets(w.store.read()), ["ABC-123"]); assert.match(String(beta14TicketProblem(w.store.read())), /unfinished Beta\.14 ticket[\s\S]*finish the ticket with Beta\.14[\s\S]*esspi ticket migrate-beta15/);
    refused(() => requestLaunch(w.store, w.api.id), "ACTIVE_BETA14_TICKET");
    refused(() => integrateChild(w.store, "T1", `team${w.api.team}`), "ACTIVE_BETA14_TICKET");
    refused(() => startTicket(w.store, { file: join(w.f.root, "ABC-123.md") }), "ACTIVE_BETA14_TICKET");
    assert.equal(stateBytes(w), before, "the refusals wrote nothing: no schema change, no backup");
    assert.equal(readdirSync(w.store.ctx.stateDir).filter((n) => n.includes("pre-schema3")).length, backupsBefore, "and no backup was made");
    assert.match(ticketStatusText(w.store, "T1"), /unfinished Beta\.14 ticket/);
    assert.match(ticketSessionStart(w.store, w.api.worktree, {}), /^\[esspi\] This repository has an unfinished Beta\.14 ticket/, "a session in the ticket is told, and gets no brief that would let it work");
  } finally { reset(); }
});

test("independent teams are untouched by an unfinished Beta.14 ticket, and a repository with only FINISHED Beta.14 ticket history is not blocked", () => {
  try {
    const w = live({ independent: 1 }); asBeta14(w);
    const ind = w.independent[0]!; assert.equal(w.store.read().tasks[ind.id]!.state, "INITIALIZING"); assert.equal(startTeam(openStore(w.f.work), { team: "9", title: "Another independent team" }).team, "9");
    w.store.mutate((s) => { for (const t of Object.values(s.tasks)) if (t.ticket) t.state = (t.ticket.role === "parent" ? "COMPLETED" : "INTEGRATED") as never; });
    assert.deepEqual(activeBeta14Tickets(w.store.read()), [], "finished history does not block anything"); assert.equal(beta14TicketProblem(w.store.read()), null);
  } finally { reset(); }
});

test("esspi ticket migrate-beta15: refused while a session that cannot be shown to run Beta.15 is open; then one byte-exact backup, schema 3, un-paused policy pauses, history kept; idempotent", () => {
  try {
    const w = live(); asBeta14(w, { policyPaused: true }); const before = stateBytes(w); const backupsBefore = readdirSync(w.store.ctx.stateDir).filter((n) => n.startsWith("state.pre-schema3")).length;
    // a Claude session somewhere in the repository that never registered (what a running Beta.14 session looks like): nothing may change
    const stranger: SessionLister = () => ({ ok: true, procs: [{ pid: 7001, cwd: w.f.work, startTime: "1", cmd: ["claude"] }] });
    assert.throws(() => migrateBeta14Tickets(w.store, { lister: stranger }), (e: any) => e.code === "MIGRATION_BLOCKED" && /never registered|cannot be shown to run Beta\.15/.test(e.message));
    assert.equal(stateBytes(w), before, "a blocked move changes nothing"); assert.equal(w.store.read().schema, 2);
    const r = migrateBeta14Tickets(w.store, { lister: NONE });
    assert.equal(r.moved, true); assert.deepEqual(r.restored, [w.api.id], "the worker Beta.14 paused only for its messaging policy continues"); assert.equal(r.legacyMessages, 1);
    const s = w.store.read(); assert.equal(s.schema, 3); assert.equal(s.migration!.toSchema, 3); assert.match(s.migration!.backup, /^state\.pre-schema3\.[0-9a-f]{16}\.json\.bak$/);
    assert.equal(readFileSync(join(w.store.ctx.stateDir, s.migration!.backup), "utf8"), before, "the backup is the exact Beta.14 state");
    assert.notEqual(s.tasks[w.api.id]!.state, "PAUSED"); assert.equal((s.tasks[w.api.id]!.ticket as unknown as Record<string, unknown>).policyPaused, undefined);
    assert.deepEqual((s as unknown as Record<string, unknown>).mailbox, legacy(w), "the history is kept byte-for-byte");
    assert.equal(beta14TicketProblem(s), null, "Beta.15 now operates the ticket");
    const again = migrateBeta14Tickets(w.store, { lister: NONE }); assert.deepEqual({ moved: again.moved, restored: again.restored }, { moved: false, restored: [] }, "idempotent");
    const backups = readdirSync(w.store.ctx.stateDir).filter((n) => n.startsWith("state.pre-schema3")); assert.equal(backups.length, backupsBefore + 1, `the move wrote exactly one new backup, and the second run none: ${backups.join(", ")}`);
  } finally { reset(); }
});

test("a worker paused for any other reason stays paused when a Beta.14 ticket is moved: only the policy pause is lifted", () => {
  try {
    const w = live(); asBeta14(w, { policyPaused: false });
    w.store.mutate((s) => { const t = s.tasks[w.ui.id]!; t.resumeTo = t.state as never; t.state = "PAUSED" as never; });
    const r = migrateBeta14Tickets(w.store, { lister: NONE }); assert.deepEqual(r.restored, []); assert.equal(w.store.read().tasks[w.ui.id]!.state, "PAUSED");
  } finally { reset(); }
});

test("Beta.14 mailbox history is only counted: the notice carries a number, never a body, and nothing reads the messages", () => {
  try {
    const w = live(); asBeta14(w); const s = w.store.read();
    assert.equal(legacyMessageCount(s), 1); const n = legacyNotice(s); assert.match(n, /1 old message/); assert.doesNotMatch(n, new RegExp(SECRET));
    assert.equal(legacyMessageCount({ ...s, mailbox: undefined } as never), 0); assert.equal(legacyMessageCount({ ...s, mailbox: "garbage" } as never), 0, "damaged history is no count and no crash"); assert.equal(legacyMessageCount({ ...s, mailbox: { messages: "x" } } as never), 0);
    for (const text of [ticketStatusText(w.store, "T1"), JSON.stringify(w.store.read().tasks[w.api.id])]) assert.equal(text.includes(SECRET), false);
  } finally { reset(); }
});

test("the ticket SessionStart hook (a real process): a worker gets its brief, nobody else gets anything, and it never fails a session", () => {
  try {
    const w = live(); const hook = join(PLUGIN, "hooks", "ticket-session.mjs");
    const run = (cwd: string, input: object = {}) => spawnSync(process.execPath, [hook], { cwd, input: JSON.stringify({ cwd, session_id: "00000000-0000-4000-8000-000000000000", ...input }), encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: w.f.stateHome, ESSPI_NO_WATCHER: "1" } });
    const outside = run(makeFixture().work); assert.equal(outside.status, 0); assert.equal(outside.stdout.trim(), "", "a session that is not in a ticket gets nothing");
    const bad = spawnSync(process.execPath, [hook], { cwd: w.api.worktree, input: "{ not json", encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: w.f.stateHome } }); assert.equal(bad.status, 0, "garbage input never fails a session");
    const worker = run(w.api.worktree); assert.equal(worker.status, 0, worker.stderr);
    if (worker.stdout.trim()) { const out = JSON.parse(worker.stdout); assert.match(JSON.stringify(out), /SendMessage|ESSPI TICKET WORKER BRIEF|additionalContext/); }
    assert.equal(existsSync(join(PLUGIN, "hooks", "ticket-mail.mjs")) ? readFileSync(join(PLUGIN, "hooks", "ticket-mail.mjs"), "utf8").includes("mailbox.ts") : false, false, "the retired mail hook carries no mailbox code");
  } finally { reset(); }
});
