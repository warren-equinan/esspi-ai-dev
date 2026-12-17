// Beta.14 Phase 6: the native-messaging policy of a collaborative ticket, as ENFORCED on real sessions. What is verified is the session's own command line (read from the process
// table through the platform adapter, faked here), never a promise; the developer's settings files are only ever read; independent teams never meet any of it.
// No model is started and nothing is paid for: the "claude" programs are tiny shell scripts that print help text, and a "session" is a probe record.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { pauseWorker } from "../plugins/esspi-ai-dev/engine/delegate.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { issueSpec, requestLaunch, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { POLICY_JSON, restrictedCommand, sessionRestriction, setMessagingOverride, type MessagingStatus } from "../plugins/esspi-ai-dev/engine/messaging.ts";
import { enforceWorkerSession } from "../plugins/esspi-ai-dev/engine/sessionpolicy.ts";
import { activateTicket, leadCommand, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { setPlatformOverride } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { live, setConfig } from "./mail-helpers.ts";
import { refused, reset, sessionIn, ticket } from "./ticket-helpers.ts";

const lvl = (level: MessagingStatus["level"]) => (): MessagingStatus => ({ level, detail: `test level ${level}`, remedy: "do the thing" });
const tmp = mkdtempSync(join(tmpdir(), "esspi-policy-"));
const write = (name: string, body: unknown): string => { const f = join(tmp, name); writeFileSync(f, typeof body === "string" ? body : JSON.stringify(body)); return f; };
const claudeBin = (name: string, help: string): string => { const d = join(tmp, name); mkdirSync(d, { recursive: true }); const f = join(d, "claude"); writeFileSync(f, `#!/bin/sh\necho "${help}"\n`); chmodSync(f, 0o755); return f; };
const MODERN = claudeBin("modern", "  --session-id <uuid>  --settings <file-or-json>"); const OLD = claudeBin("old", "  --session-id <uuid>");
const deny = (...tools: string[]) => JSON.stringify({ permissions: { deny: tools } });

// ------------------------------------------------------------------------------------------------------------------ what counts as "restricted", judged from a real command line
test("a session is restricted only when ITS OWN command line (or the developer's own settings) denies BOTH tools outright; anything else is unverified, never trusted", () => {
  const R = (argv: string[] | undefined, files: string[] = []) => sessionRestriction(argv, tmp, { settingsFiles: files }).level;
  assert.equal(R(["claude", "--settings", POLICY_JSON]), "session", "the exact policy ESSPI passes");
  assert.equal(R(["claude", `--settings=${POLICY_JSON}`]), "session", "--name=value form");
  assert.equal(R(["claude", "--resume", "x", "--name", "n", "--settings", deny("Read", "SendMessage", "ListAgents", "WebFetch")]), "session", "a superset still denies both");
  assert.equal(R(["claude", "--settings", write("abs.json", { permissions: { deny: ["SendMessage", "ListAgents"] } })]), "session", "an absolute settings file the command line names");
  assert.equal(R(["claude", "--disallowedTools", "SendMessage", "ListAgents"]), "session", "--disallowedTools, space separated");
  assert.equal(R(["claude", "--disallowed-tools", "SendMessage,ListAgents"]), "session", "--disallowed-tools, comma separated");
  // negatives: each is a way a session could LOOK restricted and not be
  assert.equal(R(["claude", "--settings", deny("SendMessage")]), "unverified", "one tool of two");
  assert.equal(R(["claude", "--settings", deny("ListAgents")]), "unverified");
  assert.equal(R(["claude", "--settings", deny("SendMessage(*foo*)", "ListAgents(bar)")]), "unverified", "a rule with an argument pattern is narrower than a deny");
  assert.equal(R(["claude", "--settings", JSON.stringify({ permissions: { allow: ["SendMessage", "ListAgents"] } })]), "unverified", "an ALLOW list is not a deny list");
  assert.equal(R(["claude", "--settings", JSON.stringify({ permissions: { ask: ["SendMessage", "ListAgents"] } })]), "unverified", "ask is not deny");
  assert.equal(R(["claude", "--settings", "{not json"]), "unverified", "a malformed value");
  assert.equal(R(["claude", "--settings", "relative/settings.json"]), "unverified", "a relative path could name anything depending on the working folder");
  assert.equal(R(["claude", "--settings", join(tmp, "missing.json")]), "unverified", "a file that does not exist");
  assert.equal(R(["claude", "--disallowedTools", "SendMessage"]), "unverified");
  assert.equal(R(["claude", "-p", "SendMessage ListAgents"]), "unverified", "the words appearing somewhere in the command line mean nothing");
  assert.equal(R(["claude"]), "unverified", "a plain session"); assert.equal(R([]), "unverified"); assert.equal(R(undefined), "unverified", "an unreadable command line is never 'restricted'");
  // the developer's own settings (every session, not only this one)
  const both = write("dev-both.json", { permissions: { deny: ["SendMessage", "ListAgents"] } }); const one = write("dev-one.json", { permissions: { deny: ["SendMessage"] } });
  assert.equal(R(["claude"], [both]), "settings"); assert.equal(R(["claude"], [one]), "unverified"); assert.equal(R(["claude"], [one, write("dev-two.json", { permissions: { deny: ["ListAgents"] } })]), "settings", "across files");
  // a deny added on the command line is only ever ADDED to the developer's rules: ESSPI's policy text has no allow, no ask, no mode, no hooks, nothing that could weaken another rule
  assert.deepEqual(JSON.parse(POLICY_JSON), { permissions: { deny: ["SendMessage", "ListAgents"] } });
});

test("ESSPI never writes the developer's settings: the files it reads are byte-identical afterwards, and the restart command is a launch option, not a settings edit", () => {
  const targets = [join(homedir(), ".claude", "settings.json"), join(homedir(), ".claude.json")].filter((f) => existsSync(f));
  const before = targets.map((f) => [readFileSync(f, "utf8"), statSync(f).mtimeMs] as const);
  const f1 = write("keep.json", { permissions: { deny: ["SendMessage"], allow: ["Bash(git status)"] }, model: "x" }); const text = readFileSync(f1, "utf8");
  sessionRestriction(["claude"], tmp, { settingsFiles: [f1, ...targets] });
  try { const w = ticket(); w.submit(); w.approve(); setPlatformOverride(sessionIn(w.f.work, [], { argv: ["claude"] })); setConfig(w.store, {}); refused(() => activateTicket(w.store, "T1"), "LEAD_UNRESTRICTED"); leadCommand(w.store, "T1"); } finally { reset(); }
  assert.equal(readFileSync(f1, "utf8"), text, "a file ESSPI was asked to inspect is untouched");
  targets.forEach((f, i) => { assert.equal(readFileSync(f, "utf8"), before[i]![0], `${f} is untouched`); assert.equal(statSync(f).mtimeMs, before[i]![1], `${f} was not even rewritten`); });
  const cmd = restrictedCommand("/work/tree", "123e4567-e89b-42d3-a456-426614174000");
  assert.match(cmd, /^cd '?\/work\/tree'? && claude --resume 123e4567-e89b-42d3-a456-426614174000 --settings /); assert.ok(cmd.includes(POLICY_JSON));
  assert.doesNotMatch(cmd, /dangerously|--permission-mode|bypass|--allowedTools|settings\.json/i, "no bypass flag, no permission mode, no allow rule, no settings file edit");
  assert.match(restrictedCommand("/work/tree"), /claude --continue --settings /, "without a known session id the most recent conversation of that folder is continued");
});

// ------------------------------------------------------------------------------------------------------------------ the worker's launch
test("a worker is launched with the deny policy as ONE added option: no permission mode, no bypass flag, no allow rule, and only when this claude offers --settings", () => {
  try {
    const w = live(); setMessagingOverride(null);
    const a = w.store.read().launches![w.api.id]!.current;
    const spec = issueSpec(w.store, a.requestId, { claudePath: MODERN });
    assert.equal(spec.shellArgs.length, 7); assert.deepEqual(spec.shellArgs.slice(0, 4), ["--session-id", a.sessionId, "--name", `ESSPI ABC-123 team ${w.api.team}`]); assert.deepEqual(spec.shellArgs.slice(4, 6), ["--settings", POLICY_JSON]);
    assert.match(spec.shellArgs[6]!, /^Begin your ESSPI ticket task /);
    assert.doesNotMatch(spec.shellArgs.join(" ").replace(POLICY_JSON, ""), /permission|dangerously|bypass|allowedTools|disallowedTools|plugin-dir|--model|setting-sources/i);
    assert.ok(/^[0-9a-f]{64}$/.test(w.store.read().launches![w.api.id]!.current.policy?.sha256 ?? ""), "the policy the session was started with is recorded as a hash");
    // an older claude without --settings, with the developer's own deny rule in force: the flag is NOT added (it would be an unknown option), and the settings carry the policy
    const u = w.store.read().launches![w.ui.id]!.current; setMessagingOverride(lvl("settings"));
    const old = issueSpec(w.store, u.requestId, { claudePath: OLD }); assert.equal(old.shellArgs.length, 5, "no --settings flag for a claude that does not have one"); assert.ok(!old.shellArgs.includes("--settings"));
  } finally { setMessagingOverride(null); reset(); }
});

test("with the guard as the only protection a worker is not launched by default; the explicit opt-out launches it, and the opt-out is shown with a warning", () => {
  try {
    const w = live(); setMessagingOverride(lvl("hook"));
    refused(() => requestLaunch(w.store, w.ui.id), "MESSAGING_UNRESTRICTED", /requireMessagingDeny/);
    const u = w.store.read().launches![w.api.id]!.current; refused(() => issueSpec(w.store, u.requestId, { claudePath: OLD }), "MESSAGING_UNRESTRICTED");
    assert.equal(w.store.read().launches![w.api.id]!.current.status, "requested", "the single-use request was not spent by the refusal");
    setConfig(w.store, { ticket: { requireMessagingDeny: false } });
    assert.equal(issueSpec(w.store, u.requestId, { claudePath: OLD }).taskId, w.api.id, "the opt-out accepts the guard-only level");
    const text = ticketStatusText(w.store, "T1"); assert.match(text, /WARNING: ticket\.requireMessagingDeny is OFF/); assert.match(text, /guard only/);
  } finally { setMessagingOverride(null); reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ an unrestricted worker session is stopped; a restricted one takes over
test("an unrestricted worker session is PAUSED by the engine and can edit nothing; a later restricted session resumes exactly it; a worker paused for another reason is never resumed by this rule", () => {
  try {
    const w = live(); const wt = w.api.worktree; const api = () => w.store.read().tasks[w.api.id]!; const ui = () => w.store.read().tasks[w.ui.id]!;
    const bare = sessionIn(wt, [], { argv: ["claude"] }); const policy = sessionIn(wt, [], { argv: ["claude", "--settings", POLICY_JSON] });
    const delegationsBefore = w.store.read().delegations!.map((d) => d.status); const approvalsBefore = JSON.stringify(w.store.read().approvals ?? null);
    const before = api().state; assert.ok(["DEVELOPING", "INITIALIZING"].includes(before), before);
    const edit = (c: { worktree: string }) => decide({ tool_name: "Write", tool_input: { file_path: join(c.worktree, "src/api/handler.ts"), content: "x" }, cwd: c.worktree } as never).decision;
    const o = enforceWorkerSession(w.store, w.api.id, "11111111-1111-4111-8111-111111111111", bare);
    assert.equal(o.level, "unverified"); assert.equal(o.paused, true); assert.match(o.notice!, /PAUSED[\s\S]*Change nothing[\s\S]*esspi ticket resume T1 team/);
    assert.equal(api().state, "PAUSED"); assert.equal(api().ticket!.policyPaused, true); assert.equal(api().ticket!.messaging!.level, "unverified"); assert.equal(api().resumeTo, before);
    assert.equal(edit(w.api), "deny", "a paused worker's edits are refused by the guard that already exists");
    assert.match(readFileSync(w.store.eventsFile, "utf8"), /"kind":"session-unrestricted"/);
    const again = enforceWorkerSession(w.store, w.api.id, undefined, bare); assert.equal(again.paused, true); assert.equal(api().state, "PAUSED", "a second unrestricted start changes nothing");
    // the session that proves the restriction takes it over: resumed where it stopped, told so by the ENGINE (a notice, not an approval)
    const ok = enforceWorkerSession(w.store, w.api.id, "22222222-2222-4222-8222-222222222222", policy);
    assert.equal(ok.resumed, true); assert.equal(api().state, before); assert.equal(api().ticket!.policyPaused, false); assert.equal(api().ticket!.messaging!.level, "session"); assert.equal(api().blockedReason, undefined);
    assert.ok((w.store.read().mailbox?.messages ?? []).some((m) => m.to.taskId === w.api.id && m.kind === "resume" && /restricted from native messaging/.test(m.body ?? "")), "the engine's resume notice is in the worker's mailbox");
    assert.deepEqual(w.store.read().delegations!.map((d) => d.status), delegationsBefore, "no delegation changed"); assert.equal(JSON.stringify(w.store.read().approvals ?? null), approvalsBefore, "no approval was written");
    // a worker paused for ANOTHER reason (the lead's decision, a plan change) stays paused whatever session starts
    w.store.mutate((s) => { pauseWorker(s, w.ui.id, "the lead asked for it"); }); assert.equal(ui().state, "PAUSED");
    enforceWorkerSession(w.store, w.ui.id, undefined, bare); assert.equal(ui().ticket!.policyPaused ?? false, false, "this rule did not take ownership of someone else's pause");
    const r2 = enforceWorkerSession(w.store, w.ui.id, undefined, policy); assert.equal(r2.resumed, false); assert.equal(ui().state, "PAUSED", "a restricted session does not resume a pause it did not cause");
  } finally { reset(); }
});

test("the SessionStart brief carries the pause notice; with the explicit opt-out nothing is paused and the session is warned", () => {
  try {
    const w = live(); const bare = sessionIn(w.api.worktree, [], { argv: ["claude"] });
    const text = ticketSessionStart(w.store, w.api.worktree, { session_id: "11111111-1111-4111-8111-111111111111" }, undefined, bare);
    assert.match(text, /PAUSED: this session is not restricted/); assert.equal(w.store.read().tasks[w.api.id]!.state, "PAUSED");
    setConfig(w.store, { ticket: { requireMessagingDeny: false } });
    const t2 = ticketSessionStart(w.store, w.ui.worktree, { session_id: "33333333-3333-4333-8333-333333333333" }, undefined, sessionIn(w.ui.worktree, [], { argv: ["claude"] }));
    assert.match(t2, /WARNING: this session is NOT restricted/); assert.notEqual(w.store.read().tasks[w.ui.id]!.state, "PAUSED", "the opt-out pauses nothing");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the lead
test("the lead's own session is judged at activation: unrestricted is refused with the exact restart command and nothing is created; restricted passes; the explicit opt-out passes with a warning", () => {
  try {
    const w = ticket(); w.submit(); w.approve(); setPlatformOverride(sessionIn(w.f.work, [], { argv: ["claude"] }));
    const others = (): string => { const s = w.store.read(); const { [w.lead.id]: _lead, ...rest } = s.tasks; return JSON.stringify(rest) + JSON.stringify(s.teams) + JSON.stringify(s.delegations ?? []) + JSON.stringify(s.launches ?? {}); };
    const before = others();
    let msg = ""; try { activateTicket(w.store, "T1"); assert.fail("must refuse"); } catch (e: any) { assert.equal(e.code, "LEAD_UNRESTRICTED"); msg = String(e.message); }
    assert.match(msg, /cannot add the rule to this running session/); assert.ok(msg.includes(POLICY_JSON)); assert.match(msg, /claude --(resume|continue) /); assert.match(msg, /esspi ticket activate T1 again/); assert.match(msg, /requireMessagingDeny/);
    assert.equal(others(), before, "a refused activation creates no worker, no slot, no delegation and no launch request");
    assert.equal(w.kids().length, 0); assert.equal(w.store.read().tasks[w.lead.id]!.ticket!.messaging!.level, "unverified", "the only thing recorded is what was seen about the lead's own session");
    const lc = leadCommand(w.store, "T1"); assert.ok(lc.includes(w.lead.worktree)); assert.ok(lc.includes(POLICY_JSON));
    setPlatformOverride(sessionIn(w.f.work, [], { argv: ["claude", "--settings", POLICY_JSON] })); activateTicket(w.store, "T1");
    assert.equal(w.store.read().tasks[w.lead.id]!.ticket!.messaging!.level, "session"); assert.equal(w.kids().length, 2);
    assert.match(ticketStatusText(w.store, "T1"), /lead session: restricted \(session\)/);
  } finally { reset(); }
  try {
    const w = ticket(); w.submit(); w.approve(); setPlatformOverride(sessionIn(w.f.work, [], { argv: ["claude"] })); setConfig(w.store, { ticket: { requireMessagingDeny: false } });
    activateTicket(w.store, "T1"); assert.equal(w.kids().length, 2); const t = ticketStatusText(w.store, "T1");
    assert.match(t, /WARNING: ticket\.requireMessagingDeny is OFF/); assert.match(t, /lead session: NOT RESTRICTED/); assert.equal(w.store.read().tasks[w.lead.id]!.ticket!.messaging!.level, "unverified");
  } finally { reset(); }
});

test("an unreadable process table never counts as restricted: the lead is refused, not trusted", () => {
  try {
    const w = ticket(); w.submit(); w.approve();
    setPlatformOverride({ id: "fake", supported: true, diagnostic: () => "", listSessions: () => ({ ok: false, why: "no /proc" }), owningSession: () => ({ ok: false, why: "no /proc" }), isAlive: () => true });
    refused(() => activateTicket(w.store, "T1"), "LEAD_UNRESTRICTED");
    setPlatformOverride({ id: "none", supported: false, diagnostic: () => "unsupported", listSessions: () => ({ ok: false, why: "unsupported" }), owningSession: () => ({ ok: false, why: "unsupported" }), isAlive: () => true });
    refused(() => activateTicket(w.store, "T1"), "LEAD_UNRESTRICTED");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ independent teams
test("independent teams never meet the session policy: no pause, no record, no refusal, whatever their command line; their native tools are as in Beta.13", () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!; const bare = sessionIn(ind.worktree, [], { argv: ["claude"] });
    const o = enforceWorkerSession(w.store, ind.id, "44444444-4444-4444-8444-444444444444", bare); assert.equal(o.paused, false); assert.equal(o.resumed, false);
    assert.equal(w.store.read().tasks[ind.id]!.state, ind.state); assert.equal(w.store.read().tasks[ind.id]!.ticket, undefined);
    assert.doesNotMatch(ticketSessionStart(w.store, ind.worktree, { session_id: "44444444-4444-4444-8444-444444444444" }, undefined, bare), /PAUSED|restricted from/);
    setConfig(w.store, { ticket: { requireMessagingDeny: true } }); setMessagingOverride(lvl("none"));
    const t = startTeam(w.store, { team: "4", title: "Another independent" }); assert.equal(t.team, "4", "starting an independent team is not gated by the policy");
    for (const tool of ["SendMessage", "ListAgents"]) assert.equal(decide({ tool_name: tool, tool_input: {}, cwd: ind.worktree } as never).decision, "allow", `${tool} is the independent team's own business`);
  } finally { setMessagingOverride(null); reset(); }
});
