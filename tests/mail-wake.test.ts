// Beta.14 Phase 4: when a session is told about mail, and when it is NOT woken. The wake-up policy (actionable only, once per interval, a per-session budget that delays but never
// discards), the waiter's lifecycle, the next-interaction fallback, restarts, and the real hook scripts run as separate processes.
// No model, no keystrokes, no polling by a model: the waiter is plain code and the "session" here is a function that records what it was handed.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { hookContext } from "../plugins/esspi-ai-dev/engine/hookmail.ts";
import { armWaiter, confirmWake, deliver, memberMail, runWaiter, sendMail, unreadActionable, unreadCount, wakeVerdict, waitStep, type WaiterIO } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { reset } from "./ticket-helpers.ts";
import { live, sec, setConfig } from "./mail-helpers.ts";

type W = ReturnType<typeof live>;
const to = (w: W) => `team${w.ui.team}`;
const post = (w: W, kind: string, body: string): string => sendMail(w.store, w.api.worktree, { to: to(w), kind, body }).id;
/** One waiter decision, with the hand-over done (a wake that reached the session is confirmed, as the hook script does after writing it). */
const wstep = (w: W, token: string, nowMs: number) => { const st = waitStep(w.store, w.ui.id, token, nowMs); if (st.kind === "deliver") confirmWake(w.store, w.ui.id, st.token); return st; };
const msgs = (w: W) => w.store.read().mailbox?.messages ?? [];
const HOOKS = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "hooks");

// ------------------------------------------------------------------------------------------------------------------ the policy
test("only an actionable message that has not been shown can wake a session; routine progress and reminders never do", () => {
  try {
    const w = live(); const cfg = w.store.config().mailbox; const t = () => w.store.read().tasks[w.ui.id]!; const now = Date.now();
    assert.equal(wakeVerdict(w.store.read(), cfg, t(), now).action, "none");
    post(w, "progress", "Endpoint skeleton done."); post(w, "status", "Tests running.");
    assert.equal(wakeVerdict(w.store.read(), cfg, t(), now).action, "none", "routine updates stay deterministic: shown at the next interaction, never a model turn");
    post(w, "blocker", "I cannot continue without your type.");
    assert.equal(wakeVerdict(w.store.read(), cfg, t(), now).action, "wake");
    deliver(w.store, w.ui.id, "tool");
    assert.equal(wakeVerdict(w.store.read(), cfg, t(), now + sec(9999)).action, "none", "already shown: no second wake for the same message, however long it stays unacknowledged (no wake-up loop)");
    assert.equal(memberMail(w.store.read(), cfg, t(), now).wake, "idle");
  } finally { reset(); }
});

test("one wake per interval: a second actionable message waits in the queue and is delivered at the next permitted moment, nothing is dropped", () => {
  try {
    const w = live(); const T0 = Date.now(); const token = armWaiter(w.store, w.ui.id, "sess", sec(3600));
    const m1 = post(w, "blocker", "first"); const s1 = wstep(w, token, T0); assert.equal(s1.kind, "deliver"); assert.match((s1 as { text: string }).text, new RegExp(m1));
    const m2 = post(w, "conflict", "second, a moment later");
    const s2 = wstep(w, token, T0 + sec(10)); assert.equal(s2.kind, "wait"); assert.equal((s2 as { untilMs: number }).untilMs, T0 + sec(300), "the default interval is five minutes");
    assert.equal(msgs(w).find((m) => m.id === m2)!.status, "queued", "still queued, not lost");
    assert.equal(memberMail(w.store.read(), w.store.config().mailbox, w.store.read().tasks[w.ui.id]!, T0 + sec(10)).wake, "rate-limited");
    assert.equal(wstep(w, token, T0 + sec(299)).kind, "wait");
    const s3 = wstep(w, token, T0 + sec(301)); assert.equal(s3.kind, "deliver"); assert.match((s3 as { text: string }).text, new RegExp(m2));
    assert.equal(w.store.read().mailbox!.wake[w.ui.id]!.count, 2);
    // the tool-call tier is not rate limited: it is not a wake-up (the session is already running)
    post(w, "finding", "third"); assert.ok(deliver(w.store, w.ui.id, "tool"), "an active session still hears it at its next tool call, inside the wake interval");
  } finally { reset(); }
});

test("the per-session wake budget: when it is used up the session is escalated ONCE, further messages stay queued and unread, and the next interaction still delivers them", () => {
  try {
    const w = live(); setConfig(w.store, { mailbox: { maxWakesPerSession: 2, wakeIntervalSeconds: 30 } });
    const T0 = Date.now(); const token = armWaiter(w.store, w.ui.id, "sess", sec(36000)); const woke: number[] = [];
    for (let i = 0; i < 2; i++) { post(w, "blocker", `message ${i}`); assert.equal(wstep(w, token, T0 + sec(100 * (i + 1))).kind, "deliver"); woke.push(i); }
    const m3 = post(w, "conflict", "third: no wake-up left for this one");
    const step = wstep(w, token, T0 + sec(400)); assert.equal(step.kind, "stop"); assert.match((step as { why: string }).why, /used up/);
    assert.equal(wstep(w, token, T0 + sec(500)).kind, "stop", "and it stays stopped");
    assert.equal(msgs(w).filter((m) => m.kind === "escalation-notice").length, 1, "the ticket lead is told exactly once");
    assert.equal(msgs(w).find((m) => m.id === m3)!.status, "queued"); assert.equal(unreadActionable(w.store.read(), w.ui.id) >= 1, true, "still unread, and the monitor can say so");
    const mm = memberMail(w.store.read(), w.store.config().mailbox, w.store.read().tasks[w.ui.id]!, T0 + sec(500)); assert.equal(mm.wake, "exhausted"); assert.equal(mm.wakesUsed, 2); assert.equal(mm.wakesMax, 2);
    const d = hookContext("PreToolUse", { cwd: w.ui.worktree })!; assert.match(d, new RegExp(m3), "next-interaction delivery works with the wake budget gone");
    assert.equal(msgs(w).find((m) => m.id === m3)!.status, "delivered");
    // a ticket lead hears that its worker ran out
    assert.match(hookContext("UserPromptSubmit", { cwd: w.lead.worktree }), /used all 2 automatic wake-ups/);
  } finally { reset(); }
});

test("automatic wake-up can be switched off (0): nothing wakes, every message is still delivered at the session's own next interaction", () => {
  try {
    const w = live(); setConfig(w.store, { mailbox: { maxWakesPerSession: 0 } });
    const token = armWaiter(w.store, w.ui.id, "sess", sec(3600)); const id = post(w, "blocker", "needs you");
    const st = wstep(w, token, Date.now()); assert.equal(st.kind, "stop"); assert.match((st as { why: string }).why, /switched off/);
    assert.equal(memberMail(w.store.read(), w.store.config().mailbox, w.store.read().tasks[w.ui.id]!).wake, "off");
    assert.match(hookContext("UserPromptSubmit", { cwd: w.ui.worktree }), new RegExp(id));
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the waiter
test("waiter lifecycle: a newer waiter replaces an older one, an expired waiter stops, a finished task stops it; mail is untouched in every case", () => {
  try {
    const w = live(); const T0 = Date.now(); const a = armWaiter(w.store, w.ui.id, "s", sec(3600)); const b = armWaiter(w.store, w.ui.id, "s", sec(3600));
    assert.match((waitStep(w.store, w.ui.id, a, T0) as { why: string }).why, /replaced/); assert.equal(waitStep(w.store, w.ui.id, b, T0).kind, "wait");
    const c = armWaiter(w.store, w.ui.id, "s", 1000); const id = post(w, "blocker", "x");
    assert.match((waitStep(w.store, w.ui.id, c, T0 + sec(5)) as { why: string }).why, /expired/, "a waiter that outlived its timeout does nothing");
    assert.equal(msgs(w).find((m) => m.id === id)!.status, "queued", "the message is not touched by a dead waiter");
    assert.ok(deliver(w.store, w.ui.id, "prompt"), "and the session's next prompt delivers it");
    const rev = w.store.read().rev; waitStep(w.store, w.ui.id, b, T0); waitStep(w.store, w.ui.id, b, T0); assert.equal(w.store.read().rev, rev, "an idle waiter reads only: it does not rewrite the state every time it looks");
  } finally { reset(); }
});

test("runWaiter end to end with a fake clock: it sleeps, wakes on the first actionable message, honours the interval for the next, and ends at its timeout without waking anyone", async () => {
  try {
    const w = live(); let clock = Date.now(); let n = 0; const trace: string[] = [];
    const io = (script: () => void): WaiterIO => ({ now: () => clock, ttlMs: sec(3600), pollMs: sec(15), sleep: async (ms) => { clock += ms; trace.push(`sleep ${Math.round(ms / 1000)}s`); script(); } });
    const r1 = await runWaiter(w.store, w.ui.id, "s1", io(() => { if (n++ === 1) post(w, "blocker", "first"); }));                // nothing at first; a message arrives during the second sleep
    assert.equal(r1.exit, 2); assert.match(r1.text!, /\[esspi mailbox\]/); assert.match(r1.text!, /NOT from the developer/);
    const t1 = clock; n = 0; post(w, "conflict", "second, right away");
    const r2 = await runWaiter(w.store, w.ui.id, "s1", io(() => {}));
    assert.equal(r2.exit, 2); assert.ok(clock - t1 >= sec(299), `the second wake waited for the interval (${Math.round((clock - t1) / 1000)}s)`);
    assert.equal(w.store.read().mailbox!.wake[w.ui.id]!.count, 2);
    // nothing to say, ever: the waiter ends at its timeout and has woken nobody
    const quiet = io(() => {}); const r3 = await runWaiter(w.store, w.ui.id, "s1", { ...quiet, ttlMs: sec(60) });
    assert.equal(r3.exit, 0); assert.match(r3.why, /expired/); assert.equal(w.store.read().mailbox!.wake[w.ui.id]!.count, 2, "no wake without a message");
    assert.ok(trace.length > 3);
  } finally { reset(); }
});

test("restarts and interrupted wake-ups: counts and times are in state; a wake that was chosen but never reached the session recorded nothing as shown, so the message is shown again, not lost", async () => {
  try {
    const w = live(); const T0 = Date.now(); const token = armWaiter(w.store, w.ui.id, "s", sec(3600)); const id = post(w, "blocker", "wake me");
    const step = waitStep(w.store, w.ui.id, token, T0); assert.equal(step.kind, "deliver");                                              // the process then dies before printing: the text is simply never seen
    const again = openStore(w.f.work);                                                                                                       // a restart
    assert.equal(again.read().mailbox!.wake[w.ui.id]!.count, 1, "the wake is counted (a crash can cost a wake, never grant one)"); assert.equal(again.read().mailbox!.wake[w.ui.id]!.lastAt, new Date(T0).toISOString());
    post(w, "conflict", "second");
    const t2 = armWaiter(again, w.ui.id, "s", sec(3600)); assert.equal(waitStep(again, w.ui.id, t2, T0 + sec(60)).kind, "wait", "the interval survives the restart");
    assert.equal(msgs(w).find((m) => m.id === id)!.status, "queued", "nothing was recorded as shown: the hand-over never completed");
    assert.equal(deliver(again, w.ui.id, "tool"), null, "while the attempt is fresh nobody is given the same text twice");
    again.mutate((s) => { s.mailbox!.inflight![w.ui.id]!.at = new Date(Date.now() - sec(120)).toISOString(); });
    const d = deliver(again, w.ui.id, "tool")!; assert.match(d.text, new RegExp(id)); assert.doesNotMatch(d.text, /shown before/, "it really was never shown, so it is not a reminder");
    assert.equal(msgs(w).find((m) => m.id === id)!.status, "delivered");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the hook tiers
test("hook tiers: tool calls carry actionable mail only, prompts carry everything, sub-agents and non-members get nothing and consume nothing", () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!;
    post(w, "status", "routine note");
    assert.equal(hookContext("PreToolUse", { cwd: w.ui.worktree }), "", "a tool call does not carry routine mail");
    const id = post(w, "blocker", "actionable one");
    assert.equal(hookContext("PreToolUse", { cwd: w.ui.worktree, agent_id: "sub-1" }), "", "a sub-agent must not swallow the team's mail");
    assert.equal(hookContext("PreToolUse", { cwd: w.f.work }), ""); assert.equal(hookContext("PreToolUse", { cwd: ind.worktree }), ""); assert.equal(hookContext("UserPromptSubmit", { cwd: ind.worktree }), "");
    assert.equal(unreadCount(w.store.read(), w.ui.id), 2, "none of that consumed anything");
    const t = hookContext("PreToolUse", { cwd: w.ui.worktree }); assert.match(t, new RegExp(id)); assert.doesNotMatch(t, /routine note/);
    const p = hookContext("UserPromptSubmit", { cwd: w.ui.worktree }); assert.match(p, /routine note/);
    assert.equal(hookContext("PreToolUse", { cwd: w.ui.worktree }), "", "and nothing is shown twice");
    assert.match(hookContext("SessionStart", { cwd: w.ui.worktree, session_id: "11111111-1111-4111-8111-111111111111" }), /ESSPI TICKET WORKER BRIEF/);
    assert.equal(hookContext("SessionStart", { cwd: ind.worktree, session_id: "11111111-1111-4111-8111-111111111111" }), "", "an independent team's session hears nothing from ticket mode");
  } finally { reset(); }
});

test("the real hook scripts, as separate processes: a cheap exit when nothing waits, mail as hook context when something does, and a waiter that wakes a session", async () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!; const home = process.env.ESSPI_STATE_HOME!;
    assert.ok(existsSync(join(home, "monitor-index.json")), "the index the hooks consult exists");
    const run = (script: string, cwd: string, event?: string) => spawnSync("node", [join(HOOKS, script), ...(event ? [event] : [])], { input: JSON.stringify({ cwd, session_id: "11111111-1111-4111-8111-111111111111", hook_event_name: event }), encoding: "utf8", env: process.env, timeout: 30_000 });
    const quiet = run("ticket-mail.mjs", w.ui.worktree, "PreToolUse"); assert.equal(quiet.status, 0); assert.equal(quiet.stdout, "", "nothing waiting: no output");
    const id = post(w, "blocker", "real process delivery");
    const signal = join(w.store.ctx.stateDir, "mail", `${w.ui.id}.unread`); assert.ok(existsSync(signal), "the one-stat signal file says something waits"); assert.equal(JSON.parse(readFileSync(signal, "utf8")).n, 1);
    const out = run("ticket-mail.mjs", w.ui.worktree, "PreToolUse"); assert.equal(out.status, 0);
    const j = JSON.parse(out.stdout); assert.equal(j.hookSpecificOutput.hookEventName, "PreToolUse"); assert.match(j.hookSpecificOutput.additionalContext, new RegExp(id)); assert.match(j.hookSpecificOutput.additionalContext, /NOT from the developer/);
    assert.equal(existsSync(signal), false, "delivered: the signal is gone"); assert.equal(run("ticket-mail.mjs", w.ui.worktree, "PreToolUse").stdout, "");
    assert.equal(run("ticket-mail.mjs", ind.worktree, "PreToolUse").stdout, "", "an independent team's hooks are silent");
    assert.equal(run("ticket-mail.mjs", w.ui.worktree, "SessionEnd").stdout, "", "unknown events are ignored");
    // the waiter: an independent team's session leaves at once; a worker's waits, then wakes with exit code 2 and the message on stderr
    const t0 = Date.now(); const indRun = run("ticket-wake.mjs", ind.worktree); assert.equal(indRun.status, 0); assert.ok(Date.now() - t0 < 20_000);
    const child = spawn("node", [join(HOOKS, "ticket-wake.mjs")], { env: process.env, stdio: ["pipe", "ignore", "pipe"] });
    let err = ""; child.stderr.on("data", (d) => { err += String(d); });
    const exit = new Promise<number | null>((res) => child.on("close", (c) => res(c)));
    child.stdin.end(JSON.stringify({ cwd: w.ui.worktree, session_id: "11111111-1111-4111-8111-111111111111", hook_event_name: "Stop" }));
    const kill = setTimeout(() => child.kill("SIGKILL"), 25_000);
    for (let i = 0; i < 100 && !openStore(w.f.work).read().mailbox?.wake[w.ui.id]?.waiter; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(openStore(w.f.work).read().mailbox?.wake[w.ui.id]?.waiter, "the waiter armed itself");
    const woke = post(w, "conflict", "wake the idle session");
    const code = await exit; clearTimeout(kill);
    assert.equal(code, 2, "exit code 2 is what wakes an idle session"); assert.match(err, new RegExp(woke)); assert.match(err, /\[esspi mailbox\]/);
    assert.equal(openStore(w.f.work).read().mailbox!.wake[w.ui.id]!.count, 1);
  } finally { reset(); }
});
