// Beta.14 Phase 8: restarting the ticket LEAD's session with the messaging policy, judged by the engine alone (the VS Code side is in launcher-extension.test.ts).
// What is proven here OFFLINE: the engine's checks, the one fixed command line it issues, what stays untouched, and that no session is ever ended or duplicated.
// What is NOT proven here (and is claimed nowhere): that Claude Code really resumes a conversation under the same session id and shows it to SessionStart. The engine records the
// answer at runtime (identity "preserved" / "changed"); the real answer is a release-blocking item of the live validation plan.
// "Claude" is a table of fake processes and a fake `claude` script that is never started; no model is called.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { findConversation, inboxDir, issueSpec, launchLead, leadSessionName, manualCommand, openLead, reportLaunch, requestLeadLaunch, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { POLICY_JSON, setMessagingOverride, type MessagingStatus } from "../plugins/esspi-ai-dev/engine/messaging.ts";
import { setPlatformOverride, type Platform, type SessionProbe } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { activateTicket } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { makeFixture } from "./helpers.ts";
import { refused, reset, sessionIn, ticket } from "./ticket-helpers.ts";
import { live, setConfig } from "./mail-helpers.ts";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";

type W = ReturnType<typeof ticket>;
const SID = "123e4567-e89b-42d3-a456-426614174000";
const OTHER = "223e4567-e89b-42d3-a456-426614174111";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const lvl = (level: MessagingStatus["level"]): (() => MessagingStatus) => () => ({ level, detail: `test level ${level}`, ...(level === "none" || level === "hook" ? { remedy: "deny both tools in your settings" } : {}) });
const proc = (pid: number, cwd: string, argv: string[], startTime = String(pid)): SessionProbe => ({ pid, cwd, startTime, cmd: argv.slice(0, 3), argv });
const table = (w: W, procs: () => SessionProbe[] | "unreadable"): Platform => ({ ...sessionIn(w.f.work), listSessions: () => { const p = procs(); return p === "unreadable" ? { ok: false, why: "the process table cannot be read" } : { ok: true, procs: p }; } });
const fakeClaude = (w: W): string => { const d = join(w.f.root, "bin"); mkdirSync(d, { recursive: true }); const p = join(d, "claude"); writeFileSync(p, "#!/bin/sh\necho \"  --session-id <uuid>   Use a specific session ID\"\necho \"  --settings <file-or-json>   Load additional settings\"\nexit 0\n"); chmodSync(p, 0o755); return p; };
/** A Claude Code home that holds the conversation of `sid` (a read-only fixture; the engine only ever looks). */
const claudeHomeWith = (w: W, sid: string | null): string => { const h = mkdtempSync(join(tmpdir(), "esspi-chome-")); const d = join(h, "projects", "-some-project"); mkdirSync(d, { recursive: true }); if (sid) writeFileSync(join(d, `${sid}.jsonl`), "{}\n"); void w; return h; };
const cur = (w: W) => w.store.read().launches?.[w.lead.id]?.current;
const sh = (cwd: string, command: string, agent?: string): string => decide({ tool_name: "Bash", tool_input: { command }, cwd, ...(agent ? { agent_type: agent } : {}) } as never).decision;
/** The lead's session as ESSPI recorded it: id, and the process (pid + start time) the hooks saw. */
const known = (w: W, o: { sid?: string; pid?: number; startTime?: string } = {}): void => w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.leadSession = { sessionId: o.sid ?? SID, ...(o.pid ? { pid: o.pid, startTime: o.startTime } : {}), at: new Date().toISOString() }; });
const frozen = (w: W): string => { const s = w.store.read(); return JSON.stringify({ tasks: s.tasks, approvals: s.approvals ?? null, schema: s.schema }, (k, v) => (k === "leadSession" || k === "messaging" ? undefined : v)); };

// ------------------------------------------------------------------------------------------------------------------ who may be restarted, and when it is not needed
test("a restart is only for an OPEN ticket lead of a repository in ticket mode; independent teams and plain repositories get a plain refusal and no state", () => {
  try {
    setMessagingOverride(lvl("session"));
    const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Plain team" });
    refused(() => requestLeadLaunch(store, undefined, { platform: sessionIn(f.work) }), "NOT_A_LEAD", /No ticket is open/); refused(() => requestLeadLaunch(store, t.id, { platform: sessionIn(f.work) }), "NOT_A_LEAD");
    assert.equal(store.read().schema, 1); assert.equal(store.read().launches, undefined, "nothing was written for an independent team");
    const w = live({ independent: 1 }); setPlatformOverride(table(w, () => []));
    refused(() => requestLeadLaunch(w.store, "T9"), "NOT_A_LEAD"); refused(() => requestLeadLaunch(w.store, w.independent[0]!.team), "NOT_A_LEAD"); refused(() => requestLeadLaunch(w.store, `team${w.api.team}`), "NOT_A_LEAD", /not an open ticket lead/);
    assert.equal(openLead(w.store.read(), undefined).id, w.lead.id, "the only open lead is the default");
    assert.equal(w.store.read().launches?.[w.lead.id], undefined);
  } finally { setMessagingOverride(null); reset(); }
});

test("no restart when none is needed: the developer's own settings already deny both tools, or the repository switched requireMessagingDeny off; and never when no restriction can be applied", () => {
  try {
    const w = live(); setPlatformOverride(table(w, () => [])); known(w); const home = claudeHomeWith(w, SID);
    setMessagingOverride(lvl("settings")); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: home }), "NOT_NEEDED", /already restricted/);
    setMessagingOverride(lvl("session")); setConfig(w.store, { ticket: { requireMessagingDeny: false } }); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: home }), "NOT_NEEDED", /requireMessagingDeny is off/);
    setConfig(w.store, { ticket: { requireMessagingDeny: true } });
    setMessagingOverride(lvl("hook")); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: home }), "MESSAGING_UNRESTRICTED");
    setMessagingOverride(lvl("none")); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: home }), "MESSAGING_UNRESTRICTED");
    assert.equal(cur(w), undefined, "a refusal leaves no request behind");
  } finally { setMessagingOverride(null); reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ resume: only what ESSPI has seen, only when it exists
test("resume needs the session id ESSPI itself observed AND its conversation on disk; ESSPI never guesses (no --continue, no latest session); --fresh is the explicit alternative", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); setPlatformOverride(table(w, () => []));
    refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: claudeHomeWith(w, SID) }), "NOTHING_TO_RESUME", /never guesses/);                      // no id seen
    known(w); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: claudeHomeWith(w, null) }), "NOTHING_TO_RESUME", /cannot find its conversation/); // id seen, conversation gone
    refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: claudeHomeWith(w, OTHER) }), "NOTHING_TO_RESUME", /cannot find its conversation/);
    known(w, { sid: "not-a-uuid" }); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: claudeHomeWith(w, SID) }), "NOTHING_TO_RESUME", /never guesses/);
    assert.equal(cur(w), undefined);
    const r = requestLeadLaunch(w.store, "T1", { fresh: true }); assert.equal(r.mode, "start"); assert.match(r.sessionId!, UUID); assert.notEqual(r.sessionId, SID, "--fresh is a new conversation with a new id");
    assert.equal(cur(w)!.role, "lead"); assert.equal(cur(w)!.mode, "start");
  } finally { setMessagingOverride(null); reset(); }
});

test("findConversation is a read-only look: it needs a well-formed id, finds the file by that id only, and never writes into Claude Code's folders", () => {
  const h = mkdtempSync(join(tmpdir(), "esspi-chome-")); const d = join(h, "projects", "-p"); mkdirSync(d, { recursive: true }); writeFileSync(join(d, `${SID}.jsonl`), "{}\n");
  const before = JSON.stringify([readdirSync(h), readdirSync(d)]);
  assert.equal(findConversation(SID, h), join(d, `${SID}.jsonl`)); assert.equal(findConversation(OTHER, h), null); assert.equal(findConversation(undefined, h), null);
  for (const bad of ["../../etc/passwd", `${SID}/../x`, "*", "", "123"]) assert.equal(findConversation(bad, h), null, bad);
  assert.equal(findConversation(SID, join(h, "missing")), null);
  assert.equal(JSON.stringify([readdirSync(h), readdirSync(d)]), before, "nothing was created or removed");
});

// ------------------------------------------------------------------------------------------------------------------ never a second session, never ending one
test("a session that is still running is never replaced: by its id, by its worktree, by the process ESSPI recorded, by a registered session; an unreadable table is a refusal; a recycled pid is not a session", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w, { pid: 4100, startTime: "T-4100" }); const home = claudeHomeWith(w, SID); let procs: SessionProbe[] | "unreadable" = []; setPlatformOverride(table(w, () => procs));
    const ask = () => requestLeadLaunch(w.store, "T1", { claudeHome: home });
    procs = [proc(5001, "/elsewhere", ["claude", "--resume", SID, "--name", "x"])]; refused(ask, "DUPLICATE_SESSION", /ESSPI never ends a session/);
    procs = [proc(5002, join(w.lead.worktree, "src"), ["claude"])]; refused(ask, "DUPLICATE_SESSION");                                      // opened by hand in the lead's worktree
    procs = [proc(4100, "/elsewhere", ["claude"], "T-4100")]; refused(ask, "DUPLICATE_SESSION", /lead's own Claude Code session is still running/); // the recorded process
    procs = [proc(4100, "/elsewhere", ["claude"], "recycled-pid-new-process")]; assert.doesNotThrow(ask, "the same pid with another start time is somebody else's process");
    w.store.mutate((s) => { delete s.launches![w.lead.id]; });
    const reg = join(w.store.ctx.stateDir, "sessions"); mkdirSync(reg, { recursive: true });
    writeFileSync(join(reg, "7777.json"), JSON.stringify({ v: 1, pid: 7777, startTime: "7777", sessionId: SID, cwd: "/elsewhere", engine: { root: "/gone", digest: "0".repeat(64), capabilities: ["schema2"], version: "x" }, at: new Date().toISOString() }));
    procs = [proc(7777, "/elsewhere", ["claude"])]; refused(ask, "DUPLICATE_SESSION", /still running/);
    procs = [proc(7777, "/elsewhere", ["claude"], "other")]; assert.doesNotThrow(ask, "a registry record of a recycled pid is evidence of nothing");
    w.store.mutate((s) => { delete s.launches![w.lead.id]; });
    procs = "unreadable"; refused(ask, "LIVENESS_UNKNOWN", /never started on an unknown answer/); assert.equal(cur(w), undefined);
    procs = [proc(5003, w.api.worktree, ["claude"])]; assert.doesNotThrow(ask, "a session in a WORKER's worktree is not the lead's");
  } finally { setMessagingOverride(null); reset(); }
});

test("the answer step re-checks the live process table: a session that appeared after the request still blocks the spec, and the request is not spent by the refusal", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w); const claude = fakeClaude(w); const home = claudeHomeWith(w, SID); let procs: SessionProbe[] | "unreadable" = []; setPlatformOverride(table(w, () => procs));
    const r = requestLeadLaunch(w.store, "T1", { claudeHome: home });
    procs = [proc(6001, "/elsewhere", ["claude", "--resume", SID])]; refused(() => issueSpec(w.store, r.requestId!, { claudePath: claude }), "DUPLICATE_SESSION");
    procs = "unreadable"; refused(() => issueSpec(w.store, r.requestId!, { claudePath: claude }), "LIVENESS_UNKNOWN"); assert.equal(cur(w)!.status, "requested");
    procs = []; assert.doesNotThrow(() => issueSpec(w.store, r.requestId!, { claudePath: claude })); assert.equal(cur(w)!.status, "spec-issued");
  } finally { setMessagingOverride(null); reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the request, the spec, the nonce
test("request -> spec: the request file names no command; the spec is ONE fixed command line (resume of the SAME id, a name, the policy, NO prompt, no permission flag); the nonce is spent; replay, forgery and expiry get nothing", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w); const claude = fakeClaude(w); const home = claudeHomeWith(w, SID); setPlatformOverride(table(w, () => []));
    const r = requestLeadLaunch(w.store, "T1", { claudeHome: home }); const c = cur(w)!;
    assert.equal(r.mode, "resume"); assert.equal(r.sessionId, SID); assert.equal(c.role, "lead"); assert.equal(c.key, "lead"); assert.equal(c.taskId, w.lead.id); assert.equal(c.status, "requested");
    const raw = readFileSync(join(inboxDir(), `${c.requestId}.json`), "utf8"); const f = JSON.parse(raw);
    assert.deepEqual(Object.keys(f).sort(), ["childTaskId", "nonce", "repoRoot", "requestId", "ticketId"], "the same five fields as a worker's request, nothing to run"); assert.doesNotMatch(raw, /claude|--|\/bin\//);
    assert.equal(readFileSync(w.store.stateFile, "utf8").includes(f.nonce), false, "state keeps only the hash");
    assert.equal(requestLeadLaunch(w.store, "T1", { claudeHome: home }).reused, true, "asking again while the request waits is idempotent");
    // forged nonce: the genuine request survives
    const good = raw; writeFileSync(join(inboxDir(), `${c.requestId}.json`), JSON.stringify({ ...f, nonce: "0".repeat(32) })); refused(() => issueSpec(w.store, c.requestId, { claudePath: claude }), "FORGED_REQUEST"); assert.equal(cur(w)!.status, "requested");
    writeFileSync(join(inboxDir(), `${c.requestId}.json`), good);
    const spec = issueSpec(w.store, c.requestId, { claudePath: claude });
    assert.deepEqual(spec.shellArgs, ["--resume", SID, "--name", leadSessionName("ABC-123", w.lead.team), "--settings", POLICY_JSON], "six arguments: no prompt, so a resumed conversation waits for the developer");
    assert.equal(spec.role, "lead"); assert.equal(spec.cwd, w.lead.worktree); assert.equal(spec.shellPath, claude); assert.equal(spec.taskId, w.lead.id); assert.equal(spec.mode, "resume");
    assert.doesNotMatch(spec.shellArgs.join(" ").replace(POLICY_JSON, ""), /permission|dangerously|--plugin-dir|--allowedTools|--model|--continue|--fork-session|--setting-sources/i, "the developer's permission mode and rules are not touched, and the conversation is not forked");
    assert.equal(cur(w)!.status, "spec-issued"); refused(() => issueSpec(w.store, c.requestId, { claudePath: claude }), "ALREADY_USED"); refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: home }), "LAUNCH_PENDING");
    assert.deepEqual(reportLaunch(w.store, c.requestId, "ok"), { status: "launched" });
    // expiry
    w.store.mutate((s) => { delete s.launches![w.lead.id]; });
    const r2 = requestLeadLaunch(w.store, "T1", { claudeHome: home, nowMs: Date.now() - 20 * 60_000 }); refused(() => issueSpec(w.store, r2.requestId!, { claudePath: claude }), "EXPIRED");
    // a lead without --settings support cannot be restarted with the policy: refused rather than a restart that changes nothing
    const old = join(w.f.root, "oldbin"); mkdirSync(old, { recursive: true }); const oc = join(old, "claude"); writeFileSync(oc, "#!/bin/sh\necho \"  --session-id <uuid>\"\nexit 0\n"); chmodSync(oc, 0o755);
    const r3 = requestLeadLaunch(w.store, "T1", { claudeHome: home }); refused(() => issueSpec(w.store, r3.requestId!, { claudePath: oc }), "MESSAGING_UNRESTRICTED");
    assert.equal(cur(w)!.status, "requested", "the refusal did not spend the request");
  } finally { setMessagingOverride(null); reset(); }
});

test("--manual prints the same single command, quoted; --fresh starts a NEW conversation with a new id and says so", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w); const home = claudeHomeWith(w, SID); setPlatformOverride(table(w, () => []));
    const claude = fakeClaude(w); const oldPath = process.env.PATH; process.env.PATH = `${join(w.f.root, "bin")}:${oldPath}`; void home; void claude;
    try {
    const r = launchLead(w.store, "T1", { fresh: true, manual: true });
    assert.match(r.command!, /^cd '[^']+' && '[^']*claude' '--session-id' '[0-9a-f-]{36}' '--name' 'ESSPI ABC-123 lead T1' '--settings' '/); assert.doesNotMatch(r.command!, /--resume/);
    assert.equal(cur(w)!.mode, "start"); assert.equal(cur(w)!.status, "spec-issued");
    } finally { process.env.PATH = oldPath; }
    const spec = { requestId: "L-20261217-0123abcd", cwd: "/tmp/it's here", shellPath: "/usr/bin/claude", shellArgs: ["--resume", SID, "--name", "n"], name: "n", sessionId: SID, generation: 1, mode: "resume" as const, team: "T1", taskId: w.lead.id, role: "lead" as const };
    assert.match(manualCommand(spec), /^cd '\/tmp\/it'\\''s here' && '\/usr\/bin\/claude' '--resume'/);
  } finally { setMessagingOverride(null); reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ nothing about the ticket changes; identity is RECORDED, never assumed
test("a restart changes the process only: tasks, plan hash, approvals and ticket state are byte-for-byte what they were; the new session records its id and whether the conversation id came back", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w); const claude = fakeClaude(w); const home = claudeHomeWith(w, SID); setPlatformOverride(table(w, () => []));
    const before = frozen(w); const approvalsBefore = JSON.stringify(w.store.read().approvals ?? null);
    const r = requestLeadLaunch(w.store, "T1", { claudeHome: home }); issueSpec(w.store, r.requestId!, { claudePath: claude }); reportLaunch(w.store, r.requestId!, "ok");
    // the resumed session starts: it carries the id ESSPI asked for
    const note = ticketSessionStart(w.store, w.lead.worktree, { session_id: SID, transcript_path: join(home, "projects", "-some-project", `${SID}.jsonl`) }, undefined, sessionIn(w.lead.worktree));
    assert.match(note, /You are the ticket lead T1/); assert.match(note, /resumed the conversation ESSPI asked for \(the same session id\)/); assert.match(note, /plan, the approvals and the ticket state are unchanged/);
    const c = cur(w)!; assert.equal(c.status, "confirmed"); assert.equal(c.identity, "preserved"); assert.equal(c.observedSessionId, undefined);
    const lead = w.store.read().tasks[w.lead.id]!; assert.equal(lead.ticket!.leadSession!.sessionId, SID); assert.equal(lead.ticket!.messaging!.level, "session", "judged from the REAL command line of the new session");
    assert.equal(frozen(w), before, "nothing but the lead-session and messaging records differs"); assert.equal(JSON.stringify(w.store.read().approvals ?? null), approvalsBefore, "no approval was written or consumed");
    assert.equal(w.store.read().schema, 2);
  } finally { setMessagingOverride(null); reset(); }
});

test("if Claude Code answers with a DIFFERENT session id, ESSPI says so loudly, records identity 'changed', and still claims nothing about it being the same conversation", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w); const claude = fakeClaude(w); const home = claudeHomeWith(w, SID); setPlatformOverride(table(w, () => []));
    const r = requestLeadLaunch(w.store, "T1", { claudeHome: home }); issueSpec(w.store, r.requestId!, { claudePath: claude }); reportLaunch(w.store, r.requestId!, "ok");
    const note = ticketSessionStart(w.store, w.lead.worktree, { session_id: OTHER }, undefined, sessionIn(w.lead.worktree));
    assert.match(note, /WARNING: ESSPI asked to resume session/); assert.match(note, /cannot claim it is the same conversation/);
    const c = cur(w)!; assert.equal(c.identity, "changed"); assert.equal(c.observedSessionId, OTHER); assert.equal(w.store.read().tasks[w.lead.id]!.ticket!.leadSession!.sessionId, OTHER, "the lead is whoever really runs now");
    // a lead session that ESSPI did not launch changes no launch record
    w.store.mutate((s) => { s.launches![w.lead.id]!.current.status = "failed"; }); ticketSessionStart(w.store, w.lead.worktree, { session_id: SID }, undefined, sessionIn(w.lead.worktree)); assert.equal(cur(w)!.status, "failed");
  } finally { setMessagingOverride(null); reset(); }
});

test("the whole story: an unrestricted lead is refused at activation, restarts restricted without a new plan approval, and activation then succeeds; the approvals are exactly the ones the developer gave", () => {
  try {
    const w = ticket(); w.submit(); w.approve(); const claude = fakeClaude(w); const home = claudeHomeWith(w, SID);
    const approvalsAtStart = JSON.stringify(w.store.read().approvals ?? null);
    setPlatformOverride(sessionIn(w.f.work, [], { argv: ["claude"] }));                                                                         // the developer's session: no --settings
    refused(() => activateTicket(w.store, "T1"), "LEAD_UNRESTRICTED", /lead-launch T1/);
    assert.equal(JSON.stringify(w.store.read().approvals ?? null), approvalsAtStart, "the refusal asked for no new approval");
    known(w); setPlatformOverride(table(w, () => [])); setMessagingOverride(lvl("session"));                                                  // the restart is requested from a plain terminal
    const r = requestLeadLaunch(w.store, "T1", { claudeHome: home }); issueSpec(w.store, r.requestId!, { claudePath: claude }); reportLaunch(w.store, r.requestId!, "ok");
    setMessagingOverride(null); setPlatformOverride(sessionIn(w.f.work));                                                                                                  // the restarted session has the policy on its command line
    ticketSessionStart(w.store, w.lead.worktree, { session_id: SID }, undefined, sessionIn(w.lead.worktree));
    assert.doesNotThrow(() => activateTicket(w.store, "T1")); assert.equal(JSON.stringify(w.store.read().approvals ?? null), approvalsAtStart, "the plan approval given before the restart still stands");
    assert.ok(Object.keys(w.store.read().launches ?? {}).some((k) => k !== w.lead.id), "workers were activated and launch requests created");
  } finally { setMessagingOverride(null); reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ who may run it
test("shell guard: lead-launch is the developer's command (a terminal of their own, or the VS Code command); no Claude Code session, lead or worker or sub-agent, may run it", () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!;
    for (const cwd of [w.lead.worktree, w.api.worktree, ind.worktree, w.f.work]) for (const c of ["esspi ticket lead-launch", "esspi ticket lead-launch T1", "esspi ticket lead-launch T1 --manual", "esspi ticket lead-launch --fresh"]) {
      assert.equal(sh(cwd, c), "deny", `${c} from ${cwd}`); assert.equal(sh(cwd, c, "development"), "deny", `${c} from a sub-agent in ${cwd}`);
    }
    assert.match(String((decide({ tool_name: "Bash", tool_input: { command: "esspi ticket lead-launch T1" }, cwd: w.lead.worktree } as never) as { reason?: string }).reason ?? ""), /terminal of your own|VS Code command/);
  } finally { reset(); }
});

void recordDecision;

test("a terminal that was opened a moment ago but whose session has not shown itself yet blocks a second restart; after the window, or once the session has confirmed and ended, a later restart is allowed", () => {
  try {
    setMessagingOverride(lvl("session")); const w = live(); known(w); const claude = fakeClaude(w); const home = claudeHomeWith(w, SID); setPlatformOverride(table(w, () => []));
    const r = requestLeadLaunch(w.store, "T1", { claudeHome: home }); issueSpec(w.store, r.requestId!, { claudePath: claude }); reportLaunch(w.store, r.requestId!, "ok");
    refused(() => requestLeadLaunch(w.store, "T1", { claudeHome: home }), "LAUNCH_PENDING", /has not started yet/);
    assert.equal(cur(w)!.requestId, r.requestId, "the pending launch is untouched");
    const later = Date.parse(cur(w)!.reportedAt!) + 3 * 60_000; assert.doesNotThrow(() => requestLeadLaunch(w.store, "T1", { claudeHome: home, nowMs: later }), "after the window a vanished terminal can be retried");
    // the session started (SessionStart confirms it) and was later closed by the developer: another restart is an ordinary one
    w.store.mutate((s) => { delete s.launches![w.lead.id]; });
    const r2 = requestLeadLaunch(w.store, "T1", { claudeHome: home }); issueSpec(w.store, r2.requestId!, { claudePath: claude }); reportLaunch(w.store, r2.requestId!, "ok");
    ticketSessionStart(w.store, w.lead.worktree, { session_id: SID }, undefined, sessionIn(w.lead.worktree)); assert.equal(cur(w)!.status, "confirmed");
    const r3 = requestLeadLaunch(w.store, "T1", { claudeHome: home }); assert.equal(cur(w)!.generation, 2); assert.notEqual(r3.requestId, r2.requestId);
  } finally { setMessagingOverride(null); reset(); }
});
