// Beta.14 Phase 4: the interactive launch path, judged by the engine alone (the VS Code side is in launcher-extension.test.ts). Request -> single-use spec -> report -> confirmation by
// the session's own SessionStart, duplicate prevention from process liveness, how a vanished session is classified, resume, and who may run which command.
// "Claude" here is a table of fake processes; nothing is started and no model is called.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { revokeDelegation } from "../plugins/esspi-ai-dev/engine/delegate.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { buildBrief, confirmSession, inboxDir, issueSpec, launchTicket, manualCommand, refreshLiveness, reportLaunch, requestLaunch, requestReadyLaunches, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { POLICY_JSON } from "../plugins/esspi-ai-dev/engine/messaging.ts";
import { mailStatusText } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { setPlatformOverride, unsupportedPlatform, type Platform, type SessionProbe } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { makeFixture } from "./helpers.ts";
import { refused, reset, sessionIn } from "./ticket-helpers.ts";
import { live } from "./mail-helpers.ts";

type W = ReturnType<typeof live>;
const proc = (pid: number, cwd: string, argv: string[]): SessionProbe => ({ pid, cwd, startTime: String(pid), cmd: argv.slice(0, 3), argv });
/** A platform whose process table is whatever the test says it is right now. */
const table = (w: W, procs: () => SessionProbe[] | "unreadable"): Platform => ({ ...sessionIn(w.f.work), listSessions: () => { const p = procs(); return p === "unreadable" ? { ok: false, why: "the process table cannot be read" } : { ok: true, procs: p }; } });
const c0policy = (a: string[]): string | undefined => a[a.indexOf("--settings") + 1];
const fakeClaude = (w: W): string => { const d = join(w.f.root, "bin"); mkdirSync(d, { recursive: true }); const p = join(d, "claude"); writeFileSync(p, "#!/bin/sh\necho \"  --session-id <uuid>   Use a specific session ID\"\necho \"  --settings <file-or-json>   Load additional settings\"\nexit 0\n"); chmodSync(p, 0o755); return p; };
const cur = (w: W, id: string) => w.store.read().launches![id]!.current;
const sh = (cwd: string, command: string, agent?: string): string => decide({ tool_name: "Bash", tool_input: { command }, cwd, ...(agent ? { agent_type: agent } : {}) } as never).decision;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// ------------------------------------------------------------------------------------------------------------------ request
test("activation asks for ONE session per ready worker; the request file holds no command and no ticket text; the nonce is never kept in state", () => {
  try {
    const w = live({ independent: 1 }); const s = w.store.read(); const ind = w.independent[0]!;
    assert.deepEqual(Object.keys(s.launches!).sort(), [w.api.id, w.ui.id].sort(), "workers only: not the lead, not the independent team");
    for (const t of [w.api, w.ui]) {
      const c = cur(w, t.id); assert.equal(c.status, "requested"); assert.equal(c.mode, "start"); assert.equal(c.generation, 1); assert.match(c.sessionId, UUID); assert.match(c.nonceHash, /^[0-9a-f]{64}$/);
      assert.ok(Date.parse(c.expiresAt) - Date.now() <= 10 * 60_000 && Date.parse(c.expiresAt) > Date.now());
      const raw = readFileSync(join(inboxDir(), `${c.requestId}.json`), "utf8"); const f = JSON.parse(raw);
      assert.deepEqual(Object.keys(f).sort(), ["childTaskId", "nonce", "repoRoot", "requestId", "ticketId"], "five fields, nothing to run");
      assert.equal(f.childTaskId, t.id); assert.doesNotMatch(raw, /checkout form|claude|\/bin\/|--/, "no ticket text, no program, no flags");
      assert.equal(readFileSync(w.store.stateFile, "utf8").includes(f.nonce), false, "state keeps only the hash");
    }
    assert.equal(s.launches![ind.id], undefined);
    const info = JSON.parse(readFileSync(join(process.env.ESSPI_STATE_HOME!, "launcher.json"), "utf8")); assert.match(info.esspi, /plugins\/esspi-ai-dev\/bin\/esspi$/);
    // asking again is idempotent while the request waits
    const again = requestLaunch(w.store, w.api.id); assert.equal(again.reused, true); assert.equal(again.requestId, cur(w, w.api.id).requestId);
  } finally { reset(); }
});

test("the spec: one fixed command line, no permission or settings flags, the nonce is spent by the answer, and forged, replayed, expired or malformed requests get nothing", () => {
  try {
    const w = live(); const claude = fakeClaude(w); const c = cur(w, w.api.id);
    const spec = issueSpec(w.store, c.requestId, { claudePath: claude });
    assert.deepEqual(spec.shellArgs, ["--session-id", c.sessionId, "--name", `ESSPI ABC-123 team ${w.api.team}`, "--settings", POLICY_JSON, `Begin your ESSPI ticket task ${w.api.id}: follow the worker brief ESSPI gave you at session start.`]);
    assert.equal(spec.cwd, w.api.worktree); assert.equal(spec.shellPath, claude); assert.deepEqual(Object.keys(spec).sort(), ["cwd", "generation", "mode", "name", "requestId", "sessionId", "shellArgs", "shellPath", "taskId", "team"]);
    assert.doesNotMatch(spec.shellArgs.join(" ").replace(POLICY_JSON, ""), /permission|dangerously|--plugin-dir|--model|--allowedTools|--setting-sources/i, "no permission mode, no bypass flag, no allow rule: the developer's own permission settings are never touched (the only option is the ADDED deny policy)");
    assert.equal(c0policy(spec.shellArgs), POLICY_JSON, "the policy is the fixed inline JSON, so there is no settings file to tamper with"); assert.deepEqual(JSON.parse(POLICY_JSON), { permissions: { deny: ["SendMessage", "ListAgents"] } });
    assert.equal(cur(w, w.api.id).status, "spec-issued"); assert.equal(existsSync(join(inboxDir(), `${c.requestId}.json`)), false, "the request file is consumed");
    refused(() => issueSpec(w.store, c.requestId, { claudePath: claude }), "ALREADY_USED");                                              // a replay
    refused(() => requestLaunch(w.store, w.api.id), "LAUNCH_PENDING");                                                                    // and a second launch while this one is being carried out
    assert.match(readFileSync(join(w.api.runDir, "brief.md"), "utf8"), /src\/api\/\*\*/, "the long form of the brief is in the worker's run folder");
    // forged nonce: the file is not what the engine wrote, and the genuine request is NOT spent by the attempt
    const u = cur(w, w.ui.id); const file = join(inboxDir(), `${u.requestId}.json`); const good = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(good), nonce: "0".repeat(32) })); refused(() => issueSpec(w.store, u.requestId, { claudePath: claude }), "FORGED_REQUEST"); assert.equal(cur(w, w.ui.id).status, "requested");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(good), repoRoot: "/tmp/elsewhere" })); refused(() => issueSpec(w.store, u.requestId, { claudePath: claude }), "FORGED_REQUEST");
    writeFileSync(file, good); const r = requestLaunch(w.store, w.ui.id); assert.equal(r.reused, true, "an intact request is reused");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(good), nonce: "f".repeat(32) })); const fresh = requestLaunch(w.store, w.ui.id); assert.equal(fresh.reused, undefined, "a tampered file is never reused: a fresh request replaces it"); assert.notEqual(fresh.requestId, u.requestId);
    assert.equal(cur(w, w.ui.id).generation, 2);
    refused(() => issueSpec(w.store, u.requestId, { claudePath: claude }), "NO_REQUEST");                              // the replaced request is gone for good
    // expiry, bad ids, unknown ids
    const f2 = cur(w, w.ui.id); refused(() => issueSpec(w.store, f2.requestId, { claudePath: claude, nowMs: Date.parse(f2.expiresAt) + 1 }), "EXPIRED"); assert.equal(cur(w, w.ui.id).status, "superseded");
    for (const bad of ["../../etc/passwd", "L-1", "", "L-20261217-ZZZZZZZZ", "x".repeat(300)]) refused(() => issueSpec(w.store, bad, { claudePath: claude }), "BAD_REQUEST");
    refused(() => issueSpec(w.store, "L-20261217-deadbeef", { claudePath: claude }), "NO_REQUEST");
    refused(() => issueSpec(w.store, requestLaunch(w.store, w.ui.id).requestId!, { claudePath: null }), "NO_CLAUDE");
  } finally { reset(); }
});

test("the launcher's report is a hint (ok or failed, with a code-shaped reason); only the session's own SessionStart, carrying the id the engine chose, confirms a launch", () => {
  try {
    const w = live(); const claude = fakeClaude(w); const c = cur(w, w.api.id); const spec = issueSpec(w.store, c.requestId, { claudePath: claude });
    refused(() => reportLaunch(w.store, c.requestId, "maybe"), "BAD_ARGS"); refused(() => reportLaunch(w.store, "L-20261217-deadbeef", "ok"), "NO_REQUEST"); refused(() => reportLaunch(w.store, cur(w, w.ui.id).requestId, "ok"), "WRONG_STATE");
    assert.deepEqual(reportLaunch(w.store, c.requestId, "ok"), { status: "launched" }); assert.deepEqual(reportLaunch(w.store, c.requestId, "failed", "late"), { status: "launched" }, "a repeated or late report changes nothing");
    assert.equal(confirmSession(w.store, w.api.id, "99999999-9999-4999-8999-999999999999", "/x"), false, "another session id confirms nothing");
    assert.equal(confirmSession(w.store, w.api.id, cur(w, w.ui.id).sessionId, "/x"), false, "and neither does another worker's id"); assert.equal(confirmSession(w.store, w.api.id, "not-a-uuid", "/x"), false);
    assert.equal(cur(w, w.api.id).status, "launched");
    const tp = join(w.f.root, "transcript.jsonl"); writeFileSync(tp, "{}\n");
    assert.equal(confirmSession(w.store, w.api.id, spec.sessionId, tp), true); assert.equal(cur(w, w.api.id).status, "confirmed"); assert.equal(cur(w, w.api.id).transcript, tp);
    // a failed launch is recorded with a sanitised reason and is not retried by itself
    const u = cur(w, w.ui.id); issueSpec(w.store, u.requestId, { claudePath: claude }); reportLaunch(w.store, u.requestId, "failed", "rm -rf / ; echo");
    assert.equal(cur(w, w.ui.id).status, "failed"); assert.equal(cur(w, w.ui.id).reason, "launcher-failed");
    assert.deepEqual(requestReadyLaunches(w.store, w.lead.id), [], "no worker with a record is launched again by itself");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ duplicates and liveness
test("duplicate prevention: a running session for the worker (by id OR by its working directory), an unreadable process table and an unsupported platform all refuse to launch", () => {
  try {
    const w = live(); const claude = fakeClaude(w); const sid = cur(w, w.api.id).sessionId; let procs: SessionProbe[] | "unreadable" = [];
    setPlatformOverride(table(w, () => procs));
    procs = [proc(4242, "/somewhere/else", ["claude", "--session-id", sid, "--name", "x"])];
    refused(() => requestLaunch(w.store, w.api.id), "DUPLICATE_SESSION"); refused(() => issueSpec(w.store, cur(w, w.api.id).requestId, { claudePath: claude }), "DUPLICATE_SESSION");
    assert.equal(cur(w, w.api.id).status, "requested", "a refusal does not spend the request");
    procs = [proc(4243, join(w.api.worktree, "src"), ["claude"])];                                                                         // a session the developer opened by hand in the worktree
    refused(() => requestLaunch(w.store, w.api.id), "DUPLICATE_SESSION", /already has a running session/);
    procs = [proc(4244, w.f.work, ["claude", "--resume", sid])]; refused(() => requestLaunch(w.store, w.api.id), "DUPLICATE_SESSION");   // a resumed one
    procs = [proc(4245, w.ui.worktree, ["claude"])]; assert.doesNotThrow(() => requestLaunch(w.store, w.api.id), "a session in ANOTHER worker's worktree is not this worker's");
    procs = "unreadable"; refused(() => requestLaunch(w.store, w.api.id), "LIVENESS_UNKNOWN", /never started on an unknown answer/); refused(() => issueSpec(w.store, cur(w, w.api.id).requestId, { claudePath: claude }), "LIVENESS_UNKNOWN");
    setPlatformOverride(unsupportedPlatform("native Windows")); refused(() => requestLaunch(w.store, w.api.id), "TICKET_UNAVAILABLE", /Independent teams \(\/esspi-ai-dev:team\) work as usual/);
    procs = []; setPlatformOverride(table(w, () => procs)); assert.doesNotThrow(() => issueSpec(w.store, cur(w, w.api.id).requestId, { claudePath: claude }));
  } finally { reset(); }
});

test("stale registrations and recycled process ids never count as a running session", () => {
  try {
    const w = live(); const sid = cur(w, w.api.id).sessionId; const sessions = join(w.store.ctx.stateDir, "sessions"); mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "9999.json"), JSON.stringify({ v: 1, pid: 9999, startTime: "1", sessionId: sid, cwd: w.api.worktree, engine: { root: "/gone", digest: "0".repeat(64), capabilities: ["schema2"], version: "x" }, at: "2020-01-01T00:00:00.000Z" }));
    setPlatformOverride(table(w, () => [proc(9999, "/elsewhere", ["claude", "--session-id", "00000000-0000-4000-8000-000000000000"])]));    // pid 9999 is now somebody ELSE's session
    assert.doesNotThrow(() => requestLaunch(w.store, w.api.id), "a registry record for a dead or recycled process is evidence of nothing");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ how a session ended, and resume
test("classification: running, expected, recoverable, unexpected, not-started, unknown (unknown is never dead); the verdict is stored only when it changes", () => {
  try {
    const w = live(); const claude = fakeClaude(w); let procs: SessionProbe[] | "unreadable" = []; const plat = table(w, () => procs); setPlatformOverride(plat);
    const sid = (t: { id: string }) => cur(w, t.id).sessionId; const klass = (t: { id: string }) => cur(w, t.id).liveness?.class;
    // api: launched and confirmed with a transcript; ui: never confirmed
    const a = cur(w, w.api.id); issueSpec(w.store, a.requestId, { claudePath: claude }); reportLaunch(w.store, a.requestId, "ok");
    const tp = join(w.f.root, "api.jsonl"); writeFileSync(tp, "{}\n"); confirmSession(w.store, w.api.id, sid(w.api), tp);
    procs = [proc(5001, w.api.worktree, ["claude", "--session-id", sid(w.api)])]; refreshLiveness(w.store, w.lead.id, plat); assert.equal(klass(w.api), "running");
    procs = []; refreshLiveness(w.store, w.lead.id, plat); assert.equal(klass(w.api), "recoverable"); assert.equal(klass(w.ui), "not-started", "its launch was requested but no session ever started");
    const rev = w.store.read().rev; refreshLiveness(w.store, w.lead.id, plat); assert.equal(w.store.read().rev, rev, "nothing changed, nothing written");
    writeFileSync(tp + ".gone", ""); w.store.mutate((s) => { s.launches![w.api.id]!.current.transcript = join(w.f.root, "missing.jsonl"); });
    refreshLiveness(w.store, w.lead.id, plat); assert.equal(klass(w.api), "unexpected", "the session is gone and so is its conversation");
    procs = "unreadable"; refreshLiveness(w.store, w.lead.id, plat); assert.equal(klass(w.api), "unknown"); assert.match(cur(w, w.api.id).liveness!.note!, /nothing will be launched or resumed/);
    procs = []; w.work("api", { "src/api/a.ts": "export const a = 1;\n" }); refreshLiveness(w.store, w.lead.id, plat);
    assert.equal(w.store.read().tasks[w.api.id]!.state, "DONE_CHILD"); assert.equal(klass(w.api), "expected", "handed off: the session ending is normal");
  } finally { reset(); }
});

test("resume: only for a confirmed session whose conversation exists, with the same id and a new generation; otherwise a NEW session; never on an unknown answer, never by itself", () => {
  try {
    const w = live(); const claude = fakeClaude(w); setPlatformOverride(table(w, () => []));
    const a = cur(w, w.api.id); issueSpec(w.store, a.requestId, { claudePath: claude }); reportLaunch(w.store, a.requestId, "ok");
    refused(() => requestLaunch(w.store, w.api.id, { mode: "resume" }), "NOTHING_TO_RESUME", /conversation that can be resumed/);
    const tp = join(w.f.root, "api.jsonl"); writeFileSync(tp, "{}\n"); confirmSession(w.store, w.api.id, a.sessionId, tp);
    const r = requestLaunch(w.store, w.api.id); assert.equal(r.mode, "resume", "the default after an interruption with a conversation is to resume"); const b = cur(w, w.api.id);
    assert.equal(b.sessionId, a.sessionId); assert.equal(b.generation, 2); assert.equal(w.store.read().launches![w.api.id]!.previous.length, 1);
    const spec = issueSpec(w.store, b.requestId, { claudePath: claude }); assert.deepEqual(spec.shellArgs.slice(0, 2), ["--resume", a.sessionId]); assert.equal(spec.mode, "resume");
    // no conversation left: a brand-new session, new id
    reportLaunch(w.store, b.requestId, "ok"); w.store.mutate((s) => { const c = s.launches![w.api.id]!.current; c.status = "confirmed"; c.transcript = join(w.f.root, "none.jsonl"); });
    const n = requestLaunch(w.store, w.api.id); assert.equal(n.mode, "start"); assert.notEqual(cur(w, w.api.id).sessionId, a.sessionId); assert.equal(cur(w, w.api.id).generation, 3);
    // the manual path prints the same command, quoted
    const cmd = manualCommand({ ...spec, cwd: "/tmp/it's here" }); assert.match(cmd, /^cd '\/tmp\/it'\\''s here' && '/); assert.match(cmd, /'--resume'/);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ who may run what
test("shell guard: launch is the lead's (or the developer's), launch-spec and launch-report belong to the launcher alone, and mail has no way to name a sender", () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!; const id = cur(w, w.api.id).requestId; const peer = `team${w.ui.team}`;
    assert.equal(sh(w.lead.worktree, "esspi ticket launch T1"), "allow"); assert.equal(sh(w.f.work, "esspi ticket launch T1 --manual"), "allow"); assert.equal(sh(w.lead.worktree, `esspi ticket resume T1 team${w.api.team}`), "allow");
    for (const cwd of [w.api.worktree, ind.worktree]) assert.equal(sh(cwd, "esspi ticket launch T1"), "deny", "a worker or an independent team never starts sessions");
    assert.equal(sh(w.lead.worktree, "esspi ticket launch T1", "development"), "deny"); assert.equal(sh(w.lead.worktree, "esspi ticket launch T2"), "deny", "another lead");
    for (const cwd of [w.lead.worktree, w.api.worktree, w.f.work, ind.worktree]) for (const c of [`esspi ticket launch-spec --request ${id}`, `esspi ticket launch-report --request ${id} --result ok`]) assert.equal(sh(cwd, c), "deny", `${c} from ${cwd}`);
    assert.equal(sh(w.api.worktree, `esspi mail send ${peer} --kind blocker --body "need the type"`), "allow"); assert.equal(sh(w.api.worktree, "esspi mail inbox"), "allow"); assert.equal(sh(w.api.worktree, "esspi mail ack M-20261217-aaaaaaaa"), "allow");
    assert.equal(sh(w.lead.worktree, `esspi mail send ${peer} --kind finding --body hi`), "allow");
    for (const c of [`esspi mail send ${peer} --from team${w.lead.team} --kind blocker --body x`, `esspi mail send ${peer} --as T1 --kind blocker --body x`, `esspi mail send ${peer} --sender T1 --kind blocker --body x`, "esspi mail send banana --kind blocker --body x", "esspi mail send --kind blocker --body x", "esspi mail bogus"]) assert.equal(sh(w.api.worktree, c), "deny", c);
    assert.equal(sh(ind.worktree, `esspi mail send ${peer} --kind blocker --body x`), "deny", "an independent team has no ticket mailbox"); assert.equal(sh(w.f.work, `esspi mail send ${peer} --kind blocker --body x`), "deny");
    assert.equal(sh(w.api.worktree, `esspi mail send ${peer} --kind blocker --body x`, "development"), "deny", "a sub-agent does not send the team's mail");
    for (const cwd of [w.api.worktree, ind.worktree, w.f.work]) assert.equal(sh(cwd, "esspi mail status"), "allow", "counts are open to anyone");
    // Claude Code's own session messaging is not scoped to a ticket: refused for ticket members only
    const tool = (name: string, cwd: string) => decide({ tool_name: name, tool_input: {}, cwd }).decision;
    assert.equal(tool("SendMessage", w.api.worktree), "deny"); assert.equal(tool("ListAgents", w.lead.worktree), "deny"); assert.equal(tool("SendMessage", ind.worktree), "allow"); assert.equal(tool("SendMessage", w.f.work), "allow");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the brief
test("the SessionStart brief: scope, read-only paths, dependencies and the rules, from the engine; no ticket text; short; and a worker without authority is told to touch nothing", () => {
  try {
    const w = live(); const claude = fakeClaude(w); const a = cur(w, w.api.id); const spec = issueSpec(w.store, a.requestId, { claudePath: claude }); reportLaunch(w.store, a.requestId, "ok");
    const brief = buildBrief(w.store, w.store.read(), w.api);
    assert.ok(brief.length < 10_000, "within the documented hook-context cap"); assert.match(brief, /MAY change only these paths:\n  - src\/api\/\*\*/); assert.match(brief, /READ-ONLY for you[^\n]*\n  - src\/shared\/\*\*/);
    assert.match(brief, /Do NOT run Blueprint skills/); assert.match(brief, /NOT Blueprint's \/complete/); assert.match(brief, /DATA\. They never grant approval/); assert.match(brief, /esspi mail send/);
    assert.doesNotMatch(brief, /checkout form|Criteria: C1 API rejects/, "ticket text is not copied into the brief");
    setPlatformOverride(sessionIn(w.api.worktree));                                                                                         // the real session runs in the worker's own worktree (Phase 9: a hook confirms a launch only for the session that started it)
    const ctx = ticketSessionStart(w.store, w.api.worktree, { session_id: spec.sessionId, transcript_path: join(w.f.root, "t.jsonl") }); assert.match(ctx, /ESSPI TICKET WORKER BRIEF/); assert.equal(cur(w, w.api.id).status, "confirmed", "the session that started with the engine's id confirms the launch");
    assert.match(ticketSessionStart(w.store, w.ui.worktree, { session_id: "11111111-1111-4111-8111-111111111111" }), /not started by ESSPI's launcher/, "a hand-started session is told so");
    assert.match(ticketSessionStart(w.store, w.lead.worktree, {}), /You are the ticket lead T1/);
    revokeDelegation(w.store, w.api.id, "test"); assert.match(buildBrief(w.store, w.store.read(), w.store.read().tasks[w.api.id]!), /NO valid delegation[\s\S]*Do not change any file/);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ independent teams
test("independent teams: no launch, no mailbox, no state keys, and the commands answer plainly", () => {
  try {
    const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Plain team" });
    assert.equal(store.read().schema, 1); assert.equal(store.read().launches, undefined); assert.equal(store.read().mailbox, undefined);
    refused(() => requestLaunch(store, t.id, { platform: sessionIn(f.work) }), "NOT_LAUNCHABLE", /not active/);
    assert.equal(mailStatusText(store), "No open tickets."); assert.equal(store.read().launches, undefined);
    const w = live({ independent: 1 }); refused(() => launchTicket(w.store, "T1", w.independent[0]!.team), "NOT_YOUR_WORKER");
    refused(() => launchTicket(w.store, "T9", undefined), "NOT_A_LEAD"); refused(() => launchTicket(w.store, "T1", undefined, { mode: "resume" }), "BAD_ARGS");
  } finally { reset(); }
});
