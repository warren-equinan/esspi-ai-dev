// Beta.14 Phases 2 and 3, moved to schema 3 in Beta.15: the move to schema 3 and the strict way back, and the session registry that decides whether the move is safe.
// Pre-flight (verified engine identity, never a version string), backup, atomicity, concurrency (registration vs migration), recovery, idempotence, platform
// limits, and independent teams throughout.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { backupNameFor, backupPathOf, checkMigrationSafe, downgradeVerified, upgradeForTickets, type SessionLister, type SessionProbe } from "../plugins/esspi-ai-dev/engine/compat.ts";
import { currentIdentity, digestOf, type EngineIdentity } from "../plugins/esspi-ai-dev/engine/capability.ts";
import { setPlatformOverride, unsupportedPlatform, type Platform } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { allRecords, pruneStale, readRecord, registerSession, sessionsDir, sessionsLock, verifySession } from "../plugins/esspi-ai-dev/engine/sessions.ts";
import { advance, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { claimChildSlot, pickChildSlots } from "../plugins/esspi-ai-dev/engine/delegate.ts";
import { commitIn, fakeProvider, makeFixture, PLUGIN } from "./helpers.ts";

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const NONE: SessionLister = () => ({ ok: true, procs: [] });
const probe = (o: Partial<SessionProbe> = {}): SessionProbe => ({ pid: 4000, cwd: "/", startTime: "100", cmd: ["claude"], ...o });
const procs = (...p: Array<Partial<SessionProbe>>): SessionLister => () => ({ ok: true, procs: p.map((x, i) => probe({ pid: 4000 + i, ...x })) });
const blocked = (fn: () => unknown, re: RegExp): void => assert.throws(fn, (e: any) => e.code === "MIGRATION_BLOCKED" && re.test(String(e.message)), `expected MIGRATION_BLOCKED matching ${re}`);
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);
const execGit = (cwd: string, args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" });

/** A platform whose process table is exactly `ps`, and whose "owning session" for any process is `owner`. */
const fakePlatform = (ps: SessionProbe[], owner: SessionProbe | null = ps[0] ?? null): Platform => ({
  id: "fake", supported: true, diagnostic: () => "",
  listSessions: () => ({ ok: true, procs: ps }),
  owningSession: () => (owner ? { ok: true, session: owner } : { ok: false, why: "no Claude Code session was found among this process's ancestors" }),
  isAlive: (pid, start) => ps.some((p) => p.pid === pid && p.startTime === start),
});
/** What the engine's SessionStart hook does for one session: write its registration, claiming the given engine identity. */
const register = (store: ReturnType<typeof openStore>, p: SessionProbe, identity: EngineIdentity = currentIdentity(), others: SessionProbe[] = []) => registerSession(store, { platform: fakePlatform([p, ...others], p), identity });
/** A plugin folder as a session would have loaded it: capable (has the capability marker) or an older one (no such file, or a file without the marker). */
function pluginTree(kind: "capable" | "beta14" | "old-no-file" | "old-no-marker" = "capable", version = "0.1.0-beta.14"): string {
  const root = mkdtempSync(join(tmpdir(), "esspi-plugin-"));
  mkdirSync(join(root, "engine"), { recursive: true }); mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(join(root, "engine", "state.ts"), "export const SCHEMA = 1;\n"); writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "esspi-ai-dev", version }));
  if (kind === "capable") writeFileSync(join(root, "engine", "capability.ts"), "export const SCHEMA2_CAPABLE = true;\nexport const SCHEMA3_CAPABLE = true;\n");
  if (kind === "beta14") writeFileSync(join(root, "engine", "capability.ts"), "export const SCHEMA2_CAPABLE = true;\n");               // what Beta.14 really ships: the schema 2 marker only
  if (kind === "old-no-marker") writeFileSync(join(root, "engine", "capability.ts"), "export const SCHEMA2_CAPABLE = false;\n");
  return root;
}
const identityFor = (root: string, over: Partial<EngineIdentity> = {}): EngineIdentity => ({ root, digest: digestOf(root) ?? "0".repeat(64), capabilities: ["schema2", "schema3", "ticket1"], version: "0.1.0-beta.14", ...over });

function world() {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Header" }); const t2 = startTeam(store, { team: "2", title: "Footer" });
  return { f, store, t1, t2, bytes: () => readFileSync(store.stateFile) };
}

// ------------------------------------------------------------------------------------------------------------------ pre-flight
test("pre-flight: a session that cannot be shown to run Beta.15 blocks the move, and NOTHING changes", () => {
  const { f, store, t1, bytes } = world(); const before = bytes();
  const cases: Array<[string, SessionLister, RegExp]> = [
    ["an unregistered session in the checkout", procs({ cwd: f.work }), /never registered with this repository, so it may be an older ESSPI version/],
    ["an unregistered session in a team worktree", procs({ cwd: t1.worktree }), /never registered/],
    ["an unregistered session in a SUBFOLDER", procs({ cwd: join(f.work, "src") }), /never registered/],
    ["sessions cannot be listed", () => ({ ok: false, why: "no /proc here" }), /cannot establish which sessions are running: no \/proc here/],
  ];
  for (const [why, lister, re] of cases) { blocked(() => upgradeForTickets(store, { lister }), re); assert.deepEqual(bytes(), before, `${why}: state is byte-identical`); assert.equal(store.read().schema, 1, why); }
  assert.deepEqual(files(store.ctx.stateDir).filter((n) => n.includes("pre-schema3")), [], "and no backup was left behind by a blocked attempt");
  const message = checkMigrationSafe(store, procs({ cwd: f.work }, { cwd: t1.worktree })).message;
  assert.match(message, /2 sessions or processes/); assert.match(message, /Finish or stop those sessions/); assert.match(message, /independent teams are not changed/);
});

test("pre-flight: a registered session whose engine files verify is accepted; sessions elsewhere are none of our business", () => {
  const { f, store, t1 } = world();
  register(store, probe({ cwd: f.work })); assert.equal(checkMigrationSafe(store, procs({ cwd: f.work })).ok, true, "registered, engine verifies against the real plugin files");
  register(store, probe({ cwd: t1.worktree, pid: 4001 }), currentIdentity(), [probe({ cwd: f.work })]); assert.equal(checkMigrationSafe(store, procs({ cwd: f.work }, { cwd: t1.worktree })).ok, true, "two registered sessions");
  assert.equal(checkMigrationSafe(store, procs({ cwd: "/somewhere/else" }, { cwd: join(f.root, "other-project") })).ok, true);
  assert.equal(checkMigrationSafe(store, procs({ cwd: f.root })).ok, true, "a session in the PARENT of the checkout is not inside the repository");
});

test("pre-flight verifies the ACTUAL engine, never a version string: forged, older, edited, moved and malformed registrations all block", () => {
  const { f, store } = world(); const inRepo = (o: Partial<SessionProbe> = {}) => probe({ cwd: f.work, ...o });
  const refuse = (p: SessionProbe, re: RegExp, why: string): void => { const r = checkMigrationSafe(store, () => ({ ok: true, procs: [p] })); assert.equal(r.ok, false, why); assert.match(r.blockers[0]!, re, why); };
  // 1. an older plugin that CLAIMS to be Beta.99 and to support schema 3: its files carry no marker
  const old = pluginTree("old-no-marker", "0.1.0-beta.13"); register(store, inRepo(), identityFor(old, { version: "0.1.0-beta.99" }));
  refuse(inRepo(), /does not carry the collaborative-state capability/, "a lying version string");
  // 2. an older plugin with no capability file at all (what Beta.13 looks like on disk)
  const none = pluginTree("old-no-file"); register(store, inRepo(), identityFor(none)); refuse(inRepo(), /no longer has the capability file/, "Beta.13 layout");
  // 3. a genuinely capable plugin passes even though its version STRING says Beta.13: the string is never what is checked
  const real = pluginTree("capable", "0.1.0-beta.13"); register(store, inRepo(), identityFor(real, { version: "0.1.0-beta.13" })); assert.equal(checkMigrationSafe(store, () => ({ ok: true, procs: [inRepo()] })).ok, true, "capability comes from the files");
  // 4. the plugin folder was edited after the session registered: not the engine that registered
  writeFileSync(join(real, "engine", "state.ts"), "export const SCHEMA = 'changed';\n"); refuse(inRepo(), /changed since this session started/, "files changed under a running session");
  // 5. folder removed (plugin updated or uninstalled under it)
  register(store, inRepo(), identityFor(pluginTree())); const gone = readRecord(store, 4000)!.engine.root; execFileSync("rm", ["-rf", gone]); refuse(inRepo(), /no longer has the capability file/, "plugin folder gone");
  // 6. a registration that does not claim schema 3, a malformed digest, and a record that is not even JSON
  register(store, inRepo(), identityFor(pluginTree(), { capabilities: ["ticket1"] })); refuse(inRepo(), /does not claim collaborative-state support/, "no schema2 capability");
  register(store, inRepo(), identityFor(pluginTree(), { digest: "short" })); refuse(inRepo(), /malformed/, "bad digest");
  writeFileSync(join(sessionsDir(store), "4000.json"), "{ not json"); refuse(inRepo(), /never registered/, "garbage record"); assert.equal(readRecord(store, 4000), null);
  writeFileSync(join(sessionsDir(store), "4000.json"), JSON.stringify({ v: 1, pid: 9999, startTime: "100", engine: currentIdentity() })); refuse(inRepo(), /never registered/, "record whose pid field disagrees with its file name");
  // 6b. a genuine Beta.14 session (its own files and its own honest registration: schema 2 only) is exactly what must block the move to schema 3, and so is a Beta.14 tree that claims schema 3
  const b14 = pluginTree("beta14"); register(store, inRepo(), identityFor(b14, { capabilities: ["schema2", "ticket1"] })); refuse(inRepo(), /Beta\.14 or older: it does not understand the Beta\.15 ticket state/, "an honest Beta.14 session");
  register(store, inRepo(), identityFor(b14)); refuse(inRepo(), /does not carry the Beta\.15 ticket-state capability/, "a Beta.14 tree claiming schema 3 is judged by its files");
  // 7. a registration from an earlier process that had the same pid
  register(store, inRepo()); refuse(inRepo({ startTime: "999" }), /earlier process that used the same id/, "pid reuse");
  // every refusal left the repository exactly as it was
  assert.equal(store.read().schema, 1);
});

test("pre-flight: a developer's own linked worktree elsewhere counts as part of the repository", () => {
  const { f, store } = world(); const elsewhere = join(f.root, "my-own-worktree");
  execGit(f.work, ["worktree", "add", "-q", "-b", "mine", elsewhere]);
  blocked(() => upgradeForTickets(store, { lister: procs({ cwd: elsewhere }) }), /never registered/);
  assert.equal(upgradeForTickets(store, { lister: NONE }), true);
});

test("pre-flight: a running background monitor must carry a verifiable engine identity; an older, stopped or dead one is handled safely", () => {
  const { store } = world();
  const w = (extra: object) => store.mutate((s) => { s.monitor.watcher = { pid: process.pid, startedAt: "t", heartbeatAt: "t", intervalSeconds: 15, ...extra }; });
  w({});                                                                                                  // alive, started by an older engine: no identity recorded
  blocked(() => upgradeForTickets(store, { lister: NONE }), /background monitor .* cannot be shown to run Beta\.15: it was started by an older ESSPI version/);
  w({ engine: identityFor(pluginTree("old-no-marker")) }); blocked(() => upgradeForTickets(store, { lister: NONE }), /background monitor .* does not carry the collaborative-state capability/);
  w({ engine: currentIdentity() }); assert.equal(checkMigrationSafe(store, NONE).ok, true, "a Beta.15 monitor with a verifiable identity");
  w({}); store.mutate((s) => { s.monitor.watcher!.stoppedAt = "now"; }); assert.equal(checkMigrationSafe(store, NONE).ok, true, "a stopped watcher");
  store.mutate((s) => { delete s.monitor.watcher!.stoppedAt; s.monitor.watcher!.pid = 2 ** 22 + 12345; }); assert.equal(checkMigrationSafe(store, NONE).ok, true, "a watcher whose process is gone");
});

test("pre-flight reads the real process table without failing (Linux): this very test process is not a Claude session", () => {
  const { store } = world();
  const r = checkMigrationSafe(store);                                                                    // the real platform adapter
  assert.ok(typeof r.ok === "boolean" && Array.isArray(r.blockers));
  assert.ok(!r.blockers.some((b) => b.includes(`process ${process.pid},`)), "the test runner itself is not mistaken for a session");
});

// ------------------------------------------------------------------------------------------------------------------ the move itself
test("upgrade: byte-exact content-addressed backup, one atomic state write, every record preserved, idempotent", () => {
  const { store, t1, t2, bytes } = world(); const before = bytes(); const parsedBefore = JSON.parse(before.toString("utf8"));
  assert.equal(upgradeForTickets(store, { lister: NONE }), true);
  const s = store.read(); const m = s.migration!;
  assert.equal(s.schema, 3); assert.equal(m.toSchema, 3); assert.equal(m.fromRev, parsedBefore.rev); assert.equal(m.backup, backupNameFor(before)); assert.match(m.backup, /^state\.pre-schema3\.[0-9a-f]{16}\.json\.bak$/); assert.equal(m.backupSha256, sha(before));
  assert.deepEqual(readFileSync(backupPathOf(store, m.backup)), before, "the backup is byte-for-byte the schema-1 file");
  assert.equal(s.rev, parsedBefore.rev + 1);
  const { schema: _a, rev: _b, migration: _c, ...rest } = s as any; const { schema: _d, rev: _e, ...old } = parsedBefore; assert.deepEqual(rest, old, "teams, tasks, approvals, monitor and everything else are exactly as they were");
  assert.deepEqual(Object.keys(s.teams), ["1", "2"]); assert.equal(s.tasks[t1.id]!.worktree, t1.worktree); assert.equal(s.tasks[t2.id]!.branch, t2.branch);
  // idempotent: again and again changes nothing and writes no second backup
  const afterFirst = bytes(); for (let i = 0; i < 3; i++) assert.equal(upgradeForTickets(store, { lister: NONE }), false);
  assert.deepEqual(bytes(), afterFirst, "no rewrite at all, not even a rev bump"); assert.equal(files(store.ctx.stateDir).filter((n) => n.startsWith("state.pre-schema3")).length, 1);
  assert.equal(upgradeForTickets(store, { lister: () => ({ ok: false, why: "x" }) }), false, "an already-schema-2 repository does not need the pre-flight again");
  const ev = readFileSync(store.eventsFile, "utf8"); assert.match(ev, /"kind":"state-schema-3"/);
});

test("upgrade: a repository with no state file yet upgrades cleanly (nothing to back up)", () => {
  const f = makeFixture(); const store = openStore(f.work);
  assert.equal(existsSync(store.stateFile), false);
  assert.equal(upgradeForTickets(store, { lister: NONE }), true);
  assert.equal(store.read().schema, 3); assert.equal(store.read().migration!.backupSha256, sha(""));
});

test("recovery: a crash after the backup was written (before the state was) is finished by the next attempt, with the same backup", () => {
  const { store, bytes } = world(); const before = bytes();
  writeFileSync(backupPathOf(store, backupNameFor(before)), before);                                      // what an interrupted attempt leaves behind
  writeFileSync(join(store.ctx.stateDir, "state.pre-schema3.deadbeef00000000.json.bak.123.tmp"), "half a backup");   // and a leftover temp file
  assert.equal(upgradeForTickets(store, { lister: NONE }), true);
  assert.equal(store.read().schema, 3); assert.equal(store.read().migration!.backup, backupNameFor(before));
  assert.equal(files(store.ctx.stateDir).filter((n) => /^state\.pre-schema3\.[0-9a-f]{16}\.json\.bak$/.test(n)).length, 1, "still exactly one backup");
});

test("recovery: a backup whose content does not match is never trusted or overwritten; the move stops and nothing changes", () => {
  const { store, bytes } = world(); const before = bytes(); const file = backupPathOf(store, backupNameFor(before));
  writeFileSync(file, "someone else's file");
  blocked(() => upgradeForTickets(store, { lister: NONE }), /exists but its content differs/);
  assert.equal(readFileSync(file, "utf8"), "someone else's file", "left alone"); assert.deepEqual(bytes(), before); assert.equal(store.read().schema, 1);
});

test("a failure inside the locked write leaves the state exactly as it was (atomic): the lock is released and the next attempt works", () => {
  const { store, bytes } = world(); const before = bytes();
  assert.throws(() => store.mutate(() => { throw new Error("crash"); }));
  assert.deepEqual(bytes(), before);
  assert.equal(upgradeForTickets(store, { lister: NONE }), true);
  assert.equal(existsSync(store.lockFile), false, "no lock left behind");
});

// ------------------------------------------------------------------------------------------------------------------ concurrency
test("concurrent engine processes: three upgraders and two writers at once end with schema 3, ONE backup, and not a single lost write", async () => {
  const { f, store } = world();
  const runner = join(mkdtempSync(join(tmpdir(), "esspi-race-")), "race.mjs");
  const engine = (m: string): string => pathToFileURL(join(PLUGIN, "engine", `${m}.ts`)).href;
  writeFileSync(runner, `
const [, , cwd, role, n] = process.argv;
const { openStore } = await import(${JSON.stringify(engine("coordinator"))});
const { upgradeForTickets } = await import(${JSON.stringify(engine("compat"))});
const store = openStore(cwd);
if (role === "upgrade") process.stdout.write(JSON.stringify({ upgraded: upgradeForTickets(store, { lister: () => ({ ok: true, procs: [] }) }) }) + "\\n");
else { for (let i = 0; i < Number(n); i++) store.mutate((s) => { (s.notifications ??= []).push({ id: process.pid + "-" + i, at: "t", level: "info", text: "x" }); }); process.stdout.write(JSON.stringify({ wrote: Number(n) }) + "\\n"); }
`);
  const run = (role: string, n = 0): Promise<{ code: number | null; out: string; err: string }> => new Promise((res) => {
    const c = spawn(process.execPath, [runner, f.work, role, String(n)], { env: process.env }); let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { err += d; }); c.on("close", (code) => res({ code, out, err }));
  });
  const results = await Promise.all([run("upgrade"), run("write", 15), run("upgrade"), run("write", 15), run("upgrade")]);
  for (const r of results) assert.equal(r.code, 0, `${r.err}\n${r.out}`);
  const upgraded = results.filter((r) => /"upgraded":true/.test(r.out)).length; assert.equal(upgraded, 1, "exactly one process performed the move");
  const s = store.read(); assert.equal(s.schema, 3); assert.equal(s.notifications!.length, 30, "no write was lost to the move or to each other");
  assert.equal(new Set(s.notifications!.map((x) => x.id)).size, 30);
  const backups = files(store.ctx.stateDir).filter((n) => /^state\.pre-schema3\.[0-9a-f]{16}\.json\.bak$/.test(n)); assert.equal(backups.length, 1);
  const backup = readFileSync(join(store.ctx.stateDir, backups[0]!)); assert.equal(sha(backup), s.migration!.backupSha256, "the backup is the state at the moment of the move");
  const snap = JSON.parse(backup.toString("utf8")); assert.equal(snap.schema, 1); assert.equal(snap.rev, s.migration!.fromRev); assert.deepEqual(Object.keys(snap.teams), ["1", "2"]);
  assert.ok((snap.notifications ?? []).length <= 30);
  assert.deepEqual(files(store.ctx.stateDir).filter((n) => n.endsWith(".tmp")), [], "no temp files left");
});

// ------------------------------------------------------------------------------------------------------------------ the way back (never automatic)
test("downgrade: never happens by itself; refuses while anything live or unknown remains; otherwise archives history first and keeps every independent record", () => {
  const { store, t1, t2 } = world(); upgradeForTickets(store, { lister: NONE });
  assert.equal(store.read().schema, 3, "stays schema 3 with no ticket data at all: nothing downgrades it merely because no ticket is running");
  store.mutate((s) => { s.tasks.TL = { ...structuredClone(s.tasks[t1.id]!), id: "TL", team: "T1", state: "DEVELOPING", ticket: { role: "parent", ticketId: "ABC-1", children: [] } }; s.teams.T1 = { id: "T1", activeTaskId: "TL" }; });
  const r = downgradeVerified(store); assert.equal(r.done, false); assert.ok(r.blockers!.some((b) => /collaborative task TL .* is DEVELOPING/.test(b)) && r.blockers!.some((b) => /ticket lead T1 still holds TL/.test(b)));
  assert.equal(store.read().schema, 3);
  store.mutate((s) => { s.tasks.TL!.state = "COMPLETED"; s.teams.T1!.activeTaskId = null; (s as any).launches = [{ id: "l1" }]; });
  assert.ok(downgradeVerified(store).blockers!.some((b) => /'launches' data is present/.test(b)), "data this function cannot archive blocks the downgrade");
  store.mutate((s) => { delete (s as any).launches; s.tasks.TL!.ticket = { role: "weird" as never, ticketId: "x" }; });
  assert.ok(downgradeVerified(store).blockers!.some((b) => /unknown kind/.test(b)));
  store.mutate((s) => { s.tasks.TL!.ticket = { role: "parent", ticketId: "ABC-1", children: [] }; s.tasks[t2.id]!.state = "SOMETHING_NEW" as never; });
  assert.ok(downgradeVerified(store).blockers!.some((b) => /state SOMETHING_NEW, which Beta\.13 does not know/.test(b)), "an independent record Beta.13 could not read blocks it too");
  store.mutate((s) => { s.tasks[t2.id]!.state = "PLANNING"; });
  { const raw = JSON.parse(readFileSync(store.stateFile, "utf8")); raw.delegations = [{ id: "d9", status: "active", childTaskId: "c" }]; writeFileSync(store.stateFile, JSON.stringify(raw)); }   // injected beneath the write path (a normal write would end it)
  assert.ok(downgradeVerified(store).blockers!.some((b) => /delegation d9 .* still active/.test(b)));
  store.mutate((s) => { (s as any).delegations = [{ id: "d9", status: "revoked", childTaskId: "c" }]; });
  const independentBefore = JSON.stringify([store.read().tasks[t1.id], store.read().tasks[t2.id], store.read().approvals, store.read().teams["1"], store.read().teams["2"]]);
  const done = downgradeVerified(store); assert.equal(done.done, true, JSON.stringify(done));
  const s = store.read(); assert.equal(s.schema, 1); assert.equal(s.delegations, undefined); assert.equal(s.migration, undefined); assert.equal(s.tasks.TL, undefined); assert.equal(s.teams.T1, undefined);
  assert.equal(JSON.stringify([s.tasks[t1.id], s.tasks[t2.id], s.approvals, s.teams["1"], s.teams["2"]]), independentBefore, "independent teams, approvals and slots are untouched");
  const archive = JSON.parse(readFileSync(join(store.ctx.stateDir, "ticket-history", done.archive!), "utf8")); assert.equal(archive.tasks[0].id, "TL"); assert.equal(archive.delegations[0].id, "d9"); assert.ok(archive.teamSlots.T1);
  assert.equal(downgradeVerified(store).reason, "already schema 1");
  assert.ok(files(store.ctx.stateDir).some((n) => n.startsWith("state.pre-schema3.")), "the original backup is kept");
});

// ------------------------------------------------------------------------------------------------------------------ independent teams, before, during and after
test("independent teams run the whole path (plan, approval, verification, report, PR approval, push + PR) across the move to schema 3, beside ticket records", () => {
  const f = makeFixture(); const store = openStore(f.work); const prov = fakeProvider(); setProviderOverride(prov);
  const t1 = startTeam(store, { team: "1", title: "Develop the header" }); const t2 = startTeam(store, { team: "2", title: "Footer" });
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const plan = (team: string, runDir: string, file: string) => { writeFileSync(join(runDir, "plan.md"), "# Plan\nImplement it via TDD.\nAcceptance: renders."); planSubmit(store, team, join(runDir, "plan.md"), [file]); assert.ok(recordDecision(store, { team, type: "plan", decision: "approve" }).ok); };
  plan("1", t1.runDir, "header.tsx");                                                                     // under schema 1
  assert.equal(store.read().schema, 1);
  upgradeForTickets(store, { lister: NONE });                                                             // ticket data arrives while team 1 is mid-flight
  store.mutate((s) => { s.tasks.TL = { ...structuredClone(s.tasks[t1.id]!), id: "TL", team: "T1", state: "DEVELOPING", ticket: { role: "parent", ticketId: "ABC-1", children: [] } }; s.teams.T1 = { id: "T1", activeTaskId: "TL" }; });
  assert.equal(store.read().schema, 3);
  const approvalsBefore = store.read().approvals.length;
  commitIn(t1.worktree, "header.tsx", "export const Header = 1;\n"); advance(store, "1", "VERIFYING");
  assert.equal(verifyRecord(store, "1", { checks: [{ name: "unit tests", required: true, status: "passed", evidence: "12 passed" }], findings: [] }).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t1.runDir, "body.md"), "Adds the header.\n");
  const r = reportPrepare(store, "1", { title: "Add header", bodyFile: join(t1.runDir, "body.md") });
  assert.equal(store.task(t1.id).state, "WAITING_PR_CREATION_APPROVAL");
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) }).ok);
  assert.equal(publish(store, "1").created, true); assert.equal(prov.created.length, 1); assert.equal(store.task(t1.id).state, "WAITING_CI");
  assert.equal(store.read().approvals.length, approvalsBefore + 1, "approvals are recorded exactly as before");
  assert.equal(store.read().schema, 3, "and every one of those writes kept schema 3");
  // the second independent team (started before the move) is still its own team beside the ticket's records, and is untouched by team 1's publication
  assert.equal(store.read().teams["2"]!.activeTaskId, t2.id); assert.equal(store.read().tasks[t2.id]!.state, "INITIALIZING"); assert.equal(store.read().tasks.TL!.state, "DEVELOPING");
  assert.throws(() => startTeam(store, { team: "T1", title: "Not a team" }), /./, "a ticket lead id still cannot be started as a development team");
});

test("a ticket never takes an occupied independent slot, however many children it wants", () => {
  const { store, t1, t2 } = world(); upgradeForTickets(store, { lister: NONE });
  const s = store.read();
  assert.deepEqual(pickChildSlots(s, 3), ["3", "4", "5"], "independent teams 1 and 2 keep their slots; the ticket gets the next free ones");
  assert.throws(() => store.mutate((x) => { claimChildSlot(x, "1", "T-x"); }), (e: any) => e.code === "SLOT_OCCUPIED");
  assert.throws(() => store.mutate((x) => { claimChildSlot(x, "2", "T-x"); }), (e: any) => e.code === "SLOT_OCCUPIED");
  assert.equal(store.read().teams["1"]!.activeTaskId, t1.id); assert.equal(store.read().teams["2"]!.activeTaskId, t2.id);
  // an independent team started AFTER a ticket claimed 3 and 4 is told the slot is busy, exactly as for any occupied slot
  store.mutate((x) => { x.tasks["T-20261217-c3"] = { ...structuredClone(x.tasks[t1.id]!), id: "T-20261217-c3", team: "3", state: "DEVELOPING", ticket: { role: "child", ticketId: "A", parent: "p", key: "k" } }; claimChildSlot(x, "3", "T-20261217-c3"); });
  assert.throws(() => startTeam(store, { team: "3", title: "Another" }), /./);
  assert.deepEqual(pickChildSlots(store.read(), 1), ["4"]);
});

test("independent teams under schema 1 are untouched by ticket code that is never activated: no ticket module changes a Beta.13-shaped state", () => {
  const { store, bytes } = world(); const before = bytes();
  store.read(); store.config(); pickChildSlots(store.read(), 2);
  assert.deepEqual(bytes(), before, "reading, configuring and planning slots write nothing");
  assert.equal(store.read().schema, 1); assert.equal(store.read().delegations, undefined);
  mkdirSync(join(store.ctx.stateDir, "sessions"), { recursive: true });
});

// ------------------------------------------------------------------------------------------------------------------ the session registry
test("registration: one record per session, keyed by pid and start time, refreshed in place; the state itself is never touched", () => {
  const { f, store, bytes } = world(); const before = bytes();
  const a = probe({ cwd: f.work, pid: 5001, startTime: "10" }); const b = probe({ cwd: f.work, pid: 5002, startTime: "20" });
  assert.deepEqual(registerSession(store, { platform: fakePlatform([a, b], a), sessionId: "s".repeat(200) }), { registered: true, pid: 5001 });
  assert.deepEqual(registerSession(store, { platform: fakePlatform([a, b], b) }), { registered: true, pid: 5002 });
  assert.deepEqual(registerSession(store, { platform: fakePlatform([a, b], a), sessionId: "s".repeat(200) }), { registered: true, pid: 5001 }, "idempotent");
  assert.deepEqual(allRecords(store).map((r) => r.pid).sort(), [5001, 5002]);
  const r = readRecord(store, 5001)!; assert.equal(r.startTime, "10"); assert.equal(r.cwd, f.work); assert.equal(r.sessionId!.length, 80, "bounded"); assert.equal(r.engine.root, currentIdentity().root); assert.ok(r.engine.capabilities.includes("schema3"));
  assert.equal(verifySession(store, a).ok, true);
  assert.deepEqual(bytes(), before, "registration never writes state.json and never takes the state lock");
  assert.deepEqual(files(sessionsDir(store)).filter((n) => n.endsWith(".tmp")), []);
  // not inside a Claude session at all (a script run by hand): nothing is written, and that is not an error
  const none = registerSession(store, { platform: fakePlatform([a], null) }); assert.equal(none.registered, false); assert.match((none as any).why, /no Claude Code session/);
});

test("stale registrations: a terminated session, a reused process id and an interrupted-then-resumed session; unknown never deletes", () => {
  const { f, store } = world(); const mine = (pid: number, startTime: string) => probe({ cwd: f.work, pid, startTime });
  const dead = mine(6001, "1"), reused = mine(6002, "2"), alive = mine(6003, "3");
  for (const p of [dead, reused, alive]) register(store, p, currentIdentity(), [dead, reused, alive].filter((x) => x !== p));
  assert.deepEqual(allRecords(store).map((r) => r.pid).sort(), [6001, 6002, 6003]);
  // the process table cannot be read: NOTHING is deleted (unknown is not "gone")
  assert.deepEqual(pruneStale(store, { ...fakePlatform([]), listSessions: () => ({ ok: false, why: "no /proc" }) }), []); assert.equal(allRecords(store).length, 3);
  // 6001 terminated, 6002's pid now belongs to a different process, 6003 is still running
  const gone = pruneStale(store, fakePlatform([mine(6002, "999"), alive])); assert.deepEqual(gone.sort(), ["6001.json", "6002.json"]); assert.deepEqual(allRecords(store).map((r) => r.pid), [6003]);
  // an interrupted session resumed: the old process is gone, the resumed one (new pid) registers afresh, and only it counts
  const resumed = mine(6010, "50"); register(store, resumed, currentIdentity(), [alive]);
  assert.deepEqual(pruneStale(store, fakePlatform([resumed])).sort(), ["6003.json"], "the earlier session is gone, the resumed one stands");
  assert.equal(verifySession(store, resumed).ok, true);
  writeFileSync(join(sessionsDir(store), "6999.json.123.tmp"), "half a record"); pruneStale(store, fakePlatform([resumed])); assert.deepEqual(files(sessionsDir(store)), ["6010.json"], "a crashed writer's temp file is cleaned too");
});

test("the move prunes dead registrations first, and a dead session never blocks it", () => {
  const { f, store } = world(); register(store, probe({ cwd: f.work, pid: 6101, startTime: "1" }), identityFor(pluginTree("old-no-marker")));   // a stale record with a bad identity, whose process is gone
  assert.equal(upgradeForTickets(store, { lister: NONE }), true); assert.deepEqual(allRecords(store), [], "its registration was pruned under the same lock");
  assert.equal(store.read().schema, 3);
});

// ------------------------------------------------------------------------------------------------------------------ platforms
test("ticket mode on a platform that cannot list sessions: a clear diagnostic, no migration, and independent teams carry on exactly as before", () => {
  const { f, store, t1, bytes } = world();
  try {
    for (const os of ["native Windows", "macOS"]) {
      setPlatformOverride(unsupportedPlatform(os)); const snap = bytes();
      const r = registerSession(store); assert.equal(r.registered, false); assert.match((r as any).why, new RegExp(`not available on ${os}`)); assert.match((r as any).why, /Independent teams .* work as usual/);
      assert.equal(existsSync(sessionsDir(store)), false, "nothing was written");
      blocked(() => upgradeForTickets(store), new RegExp(`cannot establish which sessions are running: Collaborative ticket mode is not available on ${os}`));
      assert.match(checkMigrationSafe(store).message, /independent teams are not changed/);
      assert.deepEqual(bytes(), snap, "state untouched");
      // the independent flow is unaffected
      const t = startTeam(store, { team: String(3 + (os === "macOS" ? 1 : 0)), title: `Team on ${os}` }); assert.equal(store.read().tasks[t.id]!.state, "INITIALIZING");
      if (os === "macOS") { writeFileSync(join(t1.runDir, "plan.md"), "# Plan\nImplement it via TDD.\nAcceptance: renders."); assert.ok(planSubmit(store, "1", join(t1.runDir, "plan.md"), ["a.ts"]).hash); }
    }
    assert.equal(store.read().schema, 1);
  } finally { setPlatformOverride(null); }
  assert.ok(f.work);
});

// ------------------------------------------------------------------------------------------------------------------ registration vs migration, across processes
const raceRunner = (): string => {
  const runner = join(mkdtempSync(join(tmpdir(), "esspi-reg-")), "reg.mjs");
  const engine = (m: string): string => pathToFileURL(join(PLUGIN, "engine", `${m}.ts`)).href;
  writeFileSync(runner, `
import { writeSync } from "node:fs";
const [, , cwd, role, arg] = process.argv;
const { openStore } = await import(${JSON.stringify(engine("coordinator"))});
const { upgradeForTickets } = await import(${JSON.stringify(engine("compat"))});
const { registerSession, sessionsLock } = await import(${JSON.stringify(engine("sessions"))});
const { withLock } = await import(${JSON.stringify(engine("fsx"))});
const { currentIdentity } = await import(${JSON.stringify(engine("capability"))});
const store = openStore(cwd);
const me = { pid: 7001, cwd, startTime: "42", cmd: ["claude"] };
const platform = { id: "fake", supported: true, diagnostic: () => "", listSessions: () => ({ ok: true, procs: [me] }), owningSession: () => ({ ok: true, session: me }), isAlive: () => true };
const out = (o) => writeSync(1, JSON.stringify({ ...o, t: Date.now() }) + "\\n");
if (role === "register") out({ registered: registerSession(store, { platform, identity: currentIdentity() }).registered });
else if (role === "upgrade") { try { out({ upgraded: upgradeForTickets(store, { lister: platform.listSessions }) }); } catch (e) { out({ blocked: e.code }); } }
else if (role === "hold") withLock(sessionsLock(store), () => { writeSync(1, "held\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(arg)); out({ released: true }); });
`);
  return runner;
};
type Run = { code: number | null; out: string; err: string; json: any; child: ReturnType<typeof spawn> };
const launch = (runner: string, cwd: string, role: string, arg = ""): Run => {
  const child = spawn(process.execPath, [runner, cwd, role, arg], { env: process.env }); const run = { code: null as number | null, out: "", err: "", json: null as any, child } as Run;
  child.stdout.on("data", (d) => { run.out += d; }); child.stderr.on("data", (d) => { run.err += d; });
  return run;
};
const finished = (r: Run): Promise<Run> => new Promise((res) => { const done = () => { const line = r.out.split("\n").filter((l) => l.startsWith("{")).pop(); r.json = line ? JSON.parse(line) : null; res(r); }; if (r.child.exitCode !== null) done(); else r.child.on("close", (code) => { r.code = code; done(); }); });

test("a session registering while the move runs: either order is safe, nothing is half-judged, and the move never succeeds without the registration it relied on", async () => {
  const runner = raceRunner();
  for (let trial = 0; trial < 5; trial++) {
    const { f, store } = world();
    const runs = [launch(runner, f.work, "upgrade"), launch(runner, f.work, "register"), launch(runner, f.work, "upgrade")];
    for (const r of await Promise.all(runs.map(finished))) assert.equal(r.code, 0, `${r.err}\n${r.out}`);
    const [u1, reg, u2] = runs.map((r) => r.json);
    assert.equal(reg.registered, true);
    for (const u of [u1, u2]) assert.ok(u.upgraded === true || u.upgraded === false || u.blocked === "MIGRATION_BLOCKED", JSON.stringify(u));
    const moved = [u1, u2].filter((u) => u.upgraded === true).length; assert.ok(moved <= 1, "at most one process performed the move");
    const record = readRecord(store, 7001); assert.ok(record, "the registration landed whole (atomic write)"); assert.deepEqual(files(sessionsDir(store)).filter((n) => n.endsWith(".tmp")), []);
    if (store.read().schema === 3) assert.equal(moved + [u1, u2].filter((u) => u.upgraded === false).length >= 1, true, "schema 3 only through a completed move");
    // whatever happened first, the retry that follows a registration succeeds (an upgrade that lost the race is simply asked again)
    const me = probe({ cwd: f.work, pid: 7001, startTime: "42" });
    const final = upgradeForTickets(store, { lister: () => ({ ok: true, procs: [me] }) }); assert.equal(final, moved === 0, "exactly one move in total, early or late");
    assert.equal(store.read().schema, 3); assert.equal(files(store.ctx.stateDir).filter((n) => /^state\.pre-schema3\.[0-9a-f]{16}\.json\.bak$/.test(n)).length, 1);
  }
});

test("registration and the move share one lock: while it is held, neither makes progress, and both finish afterwards", async () => {
  const runner = raceRunner(); const { f, store } = world();
  const hold = launch(runner, f.work, "hold", "900");
  await new Promise<void>((res) => { const t = setInterval(() => { if (hold.out.includes("held")) { clearInterval(t); res(); } }, 10); });
  assert.equal(existsSync(store.lockPath("sessions")), true, "the lock is really held");
  const reg = launch(runner, f.work, "register"), up = launch(runner, f.work, "upgrade");
  const [h, r, u] = await Promise.all([finished(hold), finished(reg), finished(up)]);
  for (const x of [h, r, u]) assert.equal(x.code, 0, x.err);
  assert.ok(r.json.t >= h.json.t, "registration completed only after the lock was released"); assert.ok(u.json.t >= h.json.t, "so did the move");
  assert.equal(r.json.registered, true); assert.ok(readRecord(store, 7001));
  assert.ok(u.json.upgraded === true || u.json.blocked === "MIGRATION_BLOCKED", "and the move gave a definite answer, never a half-state");
  assert.equal(existsSync(store.lockPath("sessions")), false, "no lock left behind"); assert.equal(sessionsLock(store), store.lockPath("sessions"));
});
