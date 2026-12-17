// Beta.14 Phase 1: compatibility with Beta.13 state, and what happens when an OLDER plugin opens a state that holds ticket data.
// The Beta.13 engine under test is the real one, extracted from the release commit and run as a separate process (skipped, with the reason, when that commit is not in this clone).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { backupPathOf, downgradeVerified, hasTicketData, upgradeForTickets, type SessionLister } from "../plugins/esspi-ai-dev/engine/compat.ts";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { resolveRepo } from "../plugins/esspi-ai-dev/engine/paths.ts";
import { DEFAULT_CONFIG } from "../plugins/esspi-ai-dev/engine/types.ts";
import { MAILBOX_LIMITS, TICKET_LIMITS } from "../plugins/esspi-ai-dev/engine/ticketconfig.ts";
import { makeFixture, PLUGIN } from "./helpers.ts";

const BETA13_COMMIT = "13a8674d0f0cda2a2979b8379fa00cbae9dc58a8";
const REPO = join(PLUGIN, "..", "..");

/** The Beta.13 plugin tree, extracted once; null when the commit is not available here. */
let oldDir: string | null | undefined;
function beta13(): string | null {
  if (oldDir !== undefined) return oldDir;
  try {
    execFileSync("git", ["-C", REPO, "cat-file", "-e", `${BETA13_COMMIT}^{commit}`], { stdio: "ignore" });
    const dir = mkdtempSync(join(tmpdir(), "esspi-beta13-"));
    execFileSync("sh", ["-c", `git -C "${REPO}" archive ${BETA13_COMMIT} plugins/esspi-ai-dev | tar -x -C "${dir}"`], { stdio: "ignore" });
    oldDir = join(dir, "plugins", "esspi-ai-dev");
  } catch { oldDir = null; }
  return oldDir;
}

const RUNNER = join(mkdtempSync(join(tmpdir(), "esspi-runner-")), "run.mjs");
writeFileSync(RUNNER, `
import { pathToFileURL } from "node:url";
const [, , engineDir, mode, cwd, extra] = process.argv;
const imp = (n) => import(pathToFileURL(engineDir + "/engine/" + n + ".ts").href);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
try {
  if (mode === "start") { const c = await imp("coordinator"); const store = c.openStore(cwd); for (const [team, title] of [["1", "Header"], ["2", "Footer"]]) c.startTeam(store, { team, title }); out({ ok: true }); }
  else if (mode === "read" || mode === "mutate") {
    const { Store } = await imp("state"); const { resolveRepo } = await imp("paths"); const store = new Store(resolveRepo(cwd));
    if (mode === "mutate") store.mutate(() => undefined);
    const s = store.read(); out({ ok: true, schema: s.schema, teams: Object.keys(s.teams), tasks: Object.keys(s.tasks).length, rev: s.rev });
  }
  else if (mode === "guard") { const g = await imp("guard"); out({ ok: true, ...g.decide({ tool_name: extra, tool_input: extra === "Bash" ? { command: "git status" } : { file_path: cwd + "/x.txt", content: "x" }, cwd }) }); }
} catch (e) { out({ ok: false, code: e.code, message: String(e.message).slice(0, 300) }); }
`);
const old = (mode: string, cwd: string, extra = ""): Record<string, unknown> => {
  const dir = beta13()!;
  const r = spawnSync(process.execPath, [RUNNER, dir, mode, cwd, extra], { encoding: "utf8", env: { ...process.env }, timeout: 120_000 });
  const line = r.stdout.trim().split("\n").pop() ?? "";
  try { return JSON.parse(line) as Record<string, unknown>; } catch { throw new Error(`Beta.13 runner failed (${mode}): ${r.stderr.slice(0, 400)} ${r.stdout.slice(0, 200)}`); }
};
const NO_SESSIONS: SessionLister = () => ({ ok: true, procs: [] });
const skip = (): string | false => (beta13() ? false : `the Beta.13 release commit ${BETA13_COMMIT.slice(0, 7)} is not available in this clone`);

// ----------------------------------------------------------------------------------------------------------------- Beta.13 state under Beta.14
test("Beta.13-written state: Beta.14 reads it identically, guards its worktrees, and rewrites it with only `rev` changed; Beta.13 then reads the result", { skip: skip() }, () => {
  const f = makeFixture();
  assert.deepEqual(old("start", f.work), { ok: true });
  const store = new Store(resolveRepo(f.work));
  const bytes = readFileSync(store.stateFile, "utf8"); const before = JSON.parse(bytes);
  assert.equal(before.schema, 1); assert.deepEqual(Object.keys(before.teams), ["1", "2"]);
  assert.deepEqual(store.read(), before, "Beta.14 reads a Beta.13 state without interpretation or loss");
  const t1 = Object.values(before.tasks as Record<string, { team: string; worktree: string; state: string }>).find((t) => t.team === "1")!;
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: t1.worktree }).decision, "allow", "Beta.14's guard works on Beta.13's task records");
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(t1.worktree, "x.txt"), content: "x" }, cwd: t1.worktree }).decision, "deny", "and enforces the same rule (no code before an approved plan)");
  store.mutate(() => undefined);
  const after = JSON.parse(readFileSync(store.stateFile, "utf8"));
  assert.equal(after.rev, before.rev + 1); assert.deepEqual({ ...after, rev: 0 }, { ...before, rev: 0 }, "a Beta.14 rewrite adds, removes and reorders nothing");
  assert.equal(after.schema, 1, "no ticket data means the state stays at schema 1: Beta.13 keeps working in this repository");
  const o = old("mutate", f.work);
  assert.equal(o.ok, true); assert.equal(o.schema, 1); assert.deepEqual(o.teams, ["1", "2"]);
  assert.deepEqual(JSON.parse(readFileSync(store.stateFile, "utf8")).tasks, before.tasks, "Beta.13 rewriting it back leaves every task record as it was");
});

test("Beta.14 teams started by Beta.14 are indistinguishable from Beta.13's (same worktree names, branches, slots)", { skip: skip() }, () => {
  const a = makeFixture(); old("start", a.work); const sa = new Store(resolveRepo(a.work)).read();
  const b = makeFixture(); const store = openStore(b.work); startTeam(store, { team: "1", title: "Header" }); startTeam(store, { team: "2", title: "Footer" }); const sb = store.read();
  const shape = (s: typeof sa) => ({ schema: s.schema, teams: Object.keys(s.teams), tasks: Object.values(s.tasks).map((t) => ({ team: t.team, state: t.state, keys: Object.keys(t).sort(), wt: t.worktree.split("/").pop()!.replace(/-[0-9a-f]{8}$/, ""), branch: t.branch })) });
  assert.deepEqual(shape(sb), shape(sa));
});

// ----------------------------------------------------------------------------------------------------------------- the risk, and the mechanism
function withLead(store: Store): void {
  store.mutate((s) => {
    const base = Object.values(s.tasks)[0]!;
    const id = "T-20261217-deadbeef";
    (s.tasks as Record<string, unknown>)[id] = { ...structuredClone(base), id, team: "T1", ticket: { role: "parent", children: [] } };
    s.teams.T1 = { id: "T1", activeTaskId: id };
    Object.assign(s, { delegations: [{ id: "d1" }], mailbox: { messages: [] } });
  });
}

test("THE RISK: if ticket data stayed in a schema-1 state, Beta.13 would open it without complaint and show the lead as a team", { skip: skip() }, () => {
  const f = makeFixture(); old("start", f.work);
  const store = new Store(resolveRepo(f.work)); withLead(store);
  assert.equal(store.read().schema, 1);
  const o = old("mutate", f.work);                                                  // Beta.13 even REWRITES it
  assert.equal(o.ok, true, "Beta.13 accepts schema 1 whatever it contains");
  assert.deepEqual(o.teams, ["1", "2", "T1"], "the ticket lead is simply another team to Beta.13");
  assert.ok(hasTicketData(store.read()));
});

test("THE MECHANISM: upgradeForTickets moves the state to schema 2 with a one-time byte-exact backup; Beta.13 then refuses it and its guard fails closed; Beta.14 still reads it", { skip: skip() }, () => {
  const f = makeFixture(); old("start", f.work);
  const store = new Store(resolveRepo(f.work)); const bytes = readFileSync(store.stateFile, "utf8");
  assert.equal(upgradeForTickets(store, { lister: NO_SESSIONS }), true);
  const m = store.read().migration!; const backup = backupPathOf(store, m.backup);
  assert.equal(readFileSync(backup, "utf8"), bytes, "the backup is the exact Beta.13 file");
  assert.equal(store.read().schema, 2);
  assert.equal(upgradeForTickets(store, { lister: NO_SESSIONS }), false, "idempotent");
  assert.equal(readFileSync(backup, "utf8"), bytes, "the backup is never overwritten");
  const r = old("read", f.work); assert.equal(r.ok, false); assert.equal(r.code, "CORRUPT_STATE"); assert.match(String(r.message), /schema 2/);
  const mu = old("mutate", f.work); assert.equal(mu.ok, false, "Beta.13 cannot rewrite a schema-2 state");
  const t1 = Object.values(store.read().tasks).find((t) => t.team === "1")!;
  for (const tool of ["Write", "Bash"]) { const g = old("guard", t1.worktree, tool); assert.equal(g.decision, "deny", `Beta.13 guard: ${tool}`); assert.match(String(g.reason), /failing closed/); }
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: t1.worktree }).decision, "allow", "Beta.14 keeps working in the same repository");
  assert.equal(JSON.parse(readFileSync(store.stateFile, "utf8")).tasks[t1.id].team, "1", "no record was altered by the upgrade");
});

test("the way back is never automatic and never lossy: refused while anything collaborative is live; when verified, history is archived byte-exact and Beta.13 works again", { skip: skip() }, () => {
  const f = makeFixture(); old("start", f.work);
  const store = new Store(resolveRepo(f.work)); upgradeForTickets(store, { lister: NO_SESSIONS }); withLead(store);
  const r1 = downgradeVerified(store);
  assert.equal(r1.done, false); assert.ok(r1.blockers!.some((b) => /T-20261217-deadbeef/.test(b)), "the live lead task is named");
  assert.equal(store.read().schema, 2); assert.equal(old("read", f.work).ok, false);
  store.mutate((s) => { s.tasks["T-20261217-deadbeef"]!.state = "COMPLETED"; s.teams.T1!.activeTaskId = null; });
  const r2 = downgradeVerified(store);
  assert.equal(r2.done, false); assert.ok(r2.blockers!.some((b) => /mailbox/.test(b)), "mailbox data cannot be archived by this function, so it blocks");
  store.mutate((s) => { delete (s as unknown as Record<string, unknown>).mailbox; });
  { const raw = JSON.parse(readFileSync(store.stateFile, "utf8")); raw.delegations = [{ id: "d1", status: "active", childTaskId: "x" }]; writeFileSync(store.stateFile, JSON.stringify(raw)); }   // beneath the write path: a normal write would end an unsigned delegation
  assert.ok(downgradeVerified(store).blockers!.some((b) => /d1/.test(b)), "an active delegation blocks");
  store.mutate((s) => { (s as unknown as Record<string, unknown>).delegations = [{ id: "d1", status: "revoked", childTaskId: "x" }]; });
  const done = downgradeVerified(store);
  assert.equal(done.done, true);
  const archive = JSON.parse(readFileSync(join(store.ctx.stateDir, "ticket-history", done.archive!), "utf8"));
  assert.equal(archive.tasks[0].id, "T-20261217-deadbeef", "the finished ticket task survives in the archive"); assert.equal(archive.delegations[0].id, "d1");
  assert.equal(store.read().schema, 1);
  const o = old("mutate", f.work); assert.equal(o.ok, true); assert.deepEqual(o.teams, ["1", "2"]);
  assert.equal(downgradeVerified(store).reason, "already schema 1");
});

test("hasTicketData sees each kind of ticket record and nothing else", () => {
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  const s = () => structuredClone(store.read());
  assert.equal(hasTicketData(s()), false);
  for (const patch of [(x: any) => { x.teams.T1 = { id: "T1", activeTaskId: null }; }, (x: any) => { (Object.values(x.tasks)[0] as any).ticket = { role: "child" }; }, (x: any) => { x.delegations = [{}]; }, (x: any) => { x.mailbox = { a: 1 }; }, (x: any) => { x.launches = [{}]; }, (x: any) => { x.tickets = { T1: {} }; }]) { const x = s(); patch(x); assert.equal(hasTicketData(x), true); }
  for (const patch of [(x: any) => { x.delegations = []; }, (x: any) => { x.mailbox = {}; }]) { const x = s(); patch(x); assert.equal(hasTicketData(x), false); }
});

test("a state schema nobody knows is still refused by Beta.14", () => {
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  const s = JSON.parse(readFileSync(store.stateFile, "utf8")); s.schema = 3; writeFileSync(store.stateFile, JSON.stringify(s));
  assert.throws(() => store.read(), /Unsupported state schema 3/);
});

// ----------------------------------------------------------------------------------------------------------------- configuration
test("config: ticket and mailbox limits have safe defaults, are configurable, and bad values clamp instead of disabling a limit", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const c0 = store.config();
  assert.deepEqual(c0.ticket, { maxTeams: 3, requireMessagingDeny: true }); assert.deepEqual(c0.mailbox, DEFAULT_CONFIG.mailbox); assert.equal(c0.maxActiveTeams, undefined, "no repository-wide ceiling by default (Beta.13 behaviour)");
  assert.deepEqual(c0.mailbox, { wakeIntervalSeconds: 300, maxWakesPerSession: 6, maxMessageBytes: 2048, maxQueuedMessages: 100 });
  mkdirSync(store.ctx.stateDir, { recursive: true });
  const write = (o: unknown) => writeFileSync(store.configFile, JSON.stringify(o));
  write({ ticket: { maxTeams: 5 }, mailbox: { wakeIntervalSeconds: 120, maxWakesPerSession: 2, maxMessageBytes: 4096, maxQueuedMessages: 20 }, maxActiveTeams: 6 });
  const c1 = store.config();
  assert.deepEqual(c1.ticket, { maxTeams: 5, requireMessagingDeny: true }); assert.deepEqual(c1.mailbox, { wakeIntervalSeconds: 120, maxWakesPerSession: 2, maxMessageBytes: 4096, maxQueuedMessages: 20 }); assert.equal(c1.maxActiveTeams, 6);
  write({ ticket: { maxTeams: 99 }, mailbox: { wakeIntervalSeconds: 1, maxWakesPerSession: 1000, maxMessageBytes: 5, maxQueuedMessages: 1e9 } });
  const c2 = store.config(); assert.equal(c2.ticket.maxTeams, TICKET_LIMITS.maxTeams[1]);
  assert.deepEqual(c2.mailbox, { wakeIntervalSeconds: MAILBOX_LIMITS.wakeIntervalSeconds[0], maxWakesPerSession: MAILBOX_LIMITS.maxWakesPerSession[1], maxMessageBytes: MAILBOX_LIMITS.maxMessageBytes[0], maxQueuedMessages: MAILBOX_LIMITS.maxQueuedMessages[1] });
  write({ ticket: { maxTeams: 0 }, mailbox: { maxWakesPerSession: 0 } });
  const c3 = store.config(); assert.equal(c3.ticket.maxTeams, 1, "below the range clamps up: a ticket always has at least one worker"); assert.equal(c3.mailbox.maxWakesPerSession, 0, "0 is a valid choice: automatic wake-up off, next-interaction delivery stays");
  write({ ticket: "x", mailbox: 7, maxActiveTeams: "many" });
  let c = store.config(); assert.equal(c.ticket.maxTeams, 3); assert.deepEqual(c.mailbox, DEFAULT_CONFIG.mailbox); assert.equal(c.maxActiveTeams, undefined, "a bad ceiling means no ceiling");
  write({ ticket: { maxTeams: "abc" }, mailbox: { wakeIntervalSeconds: null, maxMessageBytes: -5, maxWakesPerSession: 1.9 } });
  c = store.config(); assert.equal(c.ticket.maxTeams, 3); assert.equal(c.mailbox.wakeIntervalSeconds, 300); assert.equal(c.mailbox.maxMessageBytes, 256, "a negative size clamps to the smallest allowed, never to 'unlimited'"); assert.equal(c.mailbox.maxWakesPerSession, 1);
  write({ ticket: null, mailbox: [], maxActiveTeams: false });
  c = store.config(); assert.equal(c.ticket.maxTeams, 3); assert.deepEqual(c.mailbox, DEFAULT_CONFIG.mailbox); assert.equal(c.maxActiveTeams, undefined);
  write({ maxActiveTeams: 0 }); assert.equal(store.config().maxActiveTeams, 1, "a ceiling is at least 1");
  write({ pollIntervalSeconds: 30, protectedBranches: ["main"] }); const c4 = store.config(); assert.equal(c4.pollIntervalSeconds, 30); assert.deepEqual(c4.mailbox, DEFAULT_CONFIG.mailbox, "every Beta.13 setting is read exactly as before");
});

test("config: ticket.requireMessagingDeny is ON by default; only the boolean false opts out, anything else keeps the safe default (on), and it never affects the worker ceiling", () => {
  const f = makeFixture(); const store = openStore(f.work); mkdirSync(store.ctx.stateDir, { recursive: true });
  const write = (o: unknown) => writeFileSync(store.configFile, JSON.stringify(o));
  write({ ticket: { requireMessagingDeny: true, maxTeams: 2 } }); assert.deepEqual(store.config().ticket, { maxTeams: 2, requireMessagingDeny: true });
  write({ ticket: { requireMessagingDeny: false, maxTeams: 2 } }); assert.deepEqual(store.config().ticket, { maxTeams: 2, requireMessagingDeny: false }, "the one explicit opt-out");
  for (const v of ["false", 0, "no", null, [], {}, undefined]) { write({ ticket: { requireMessagingDeny: v } }); assert.equal(store.config().ticket.requireMessagingDeny, true, String(JSON.stringify(v))); assert.equal(store.config().ticket.maxTeams, 3); }
});
