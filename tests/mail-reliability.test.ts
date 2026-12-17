// Beta.14 Phase 5: the review of Phase 4's delivery and acknowledgment mechanism. The finding that drove it: Phase 4 recorded a message as SHOWN before the text was handed to the
// session, so a process that died in between lost that display for good for routine mail (recorded as acknowledged at once) and for the part of a long message that was never
// seen. Delivery is now two-phase (attempt, hand-over, commit). These tests interrupt it at every point, with real separate processes where the point is a process dying.
// What is claimed: AT-LEAST-ONCE display, durable and restart-safe. Never exactly-once.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { hookContext } from "../plugins/esspi-ai-dev/engine/hookmail.ts";
import { ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { ackMail, attemptIn, commitIn, deliver, deliverVia, INFLIGHT_SECONDS, inboxText, sendMail, unreadCount } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { refused, reset } from "./ticket-helpers.ts";
import { live, sec, setConfig } from "./mail-helpers.ts";

type W = ReturnType<typeof live>;
const to = (w: W) => `team${w.ui.team}`;
const post = (w: W, kind: string, body: string): string => sendMail(w.store, w.api.worktree, { to: to(w), kind, body }).id;
const msg = (w: W, id: string) => w.store.read().mailbox!.messages.find((m) => m.id === id)!;
const HOOKS = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "hooks");
const stale = (w: W): void => { w.store.mutate((s) => { const f = s.mailbox!.inflight?.[w.ui.id]; if (f) f.at = new Date(Date.now() - sec(INFLIGHT_SECONDS + 5)).toISOString(); }); };
/** A node preload that changes what the hook's own stdout hand-over does: "die" = the write succeeds and the process is killed at once; "epipe" = the write fails. */
function preload(mode: "die" | "epipe"): string {
  const f = join(mkdtempSync(join(tmpdir(), "pre-")), "preload.mjs");
  writeFileSync(f, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const real = fs.writeSync;
fs.writeSync = (fd, ...a) => { if (fd !== 1) return real(fd, ...a); ${mode === "die" ? "const n = real(fd, ...a); process.kill(process.pid, 'SIGKILL'); return n;" : "const e = new Error('EPIPE'); e.code = 'EPIPE'; throw e;"} };
syncBuiltinESMExports();\n`);
  return f;
}
const hook = (w: W, pre?: string, event = "PreToolUse") => spawnSync(process.execPath, [...(pre ? ["--import", pre] : []), join(HOOKS, "ticket-mail.mjs"), event], { input: JSON.stringify({ cwd: w.ui.worktree, session_id: "11111111-1111-4111-8111-111111111111", hook_event_name: event }), encoding: "utf8", env: process.env });

// ------------------------------------------------------------------------------------------------------------------ interruption between recording and emitting
test("a hand-over that fails records nothing: actionable, routine and long messages are all still there and come back whole, in order", () => {
  try {
    const w = live(); setConfig(w.store, { mailbox: { maxMessageBytes: 700 } });
    const routine = post(w, "status", "Tests are running."); const action = post(w, "blocker", "I need the shared type."); const long = post(w, "finding", `${"alpha ".repeat(300)}END`);
    const before = JSON.stringify(w.store.read().mailbox!.messages.map((m) => [m.id, m.status, m.offset, m.deliveries]));
    assert.throws(() => deliverVia(w.store, w.ui.id, "prompt", () => { throw new Error("the pipe was closed"); }), /pipe was closed/);
    assert.equal(JSON.stringify(w.store.read().mailbox!.messages.map((m) => [m.id, m.status, m.offset, m.deliveries])), before, "no message changed: nothing was recorded as shown");
    assert.equal(unreadCount(w.store.read(), w.ui.id), 3);
    stale(w);                                                                                      // (or simply: the window for the lost attempt has passed)
    const seen: string[] = []; let guard = 0;
    for (; guard < 12; guard++) { const d = deliverVia(w.store, w.ui.id, "prompt", (t) => seen.push(t)); if (!d) break; }
    const all = seen.join("\n");
    for (const id of [routine, action, long]) assert.ok(all.includes(id), `${id} was shown`);
    assert.ok(all.indexOf(routine) < all.indexOf(action) && all.indexOf(action) < all.indexOf(long), "in send order");
    const shownBytes = [...all.matchAll(/^\| (alpha )*(alpha|END)?\s*$/gm)].length; assert.ok(shownBytes > 0);
    assert.ok(all.includes("END"), "the whole long body arrived, every part of it, though the first attempt was lost");
    assert.equal(msg(w, routine).status, "acked", "routine mail is acknowledged only once it has really been shown"); assert.equal(msg(w, action).status, "delivered");
  } finally { reset(); }
});

test("a hook process killed right after it wrote its output (a real process): the message was NOT recorded as shown, so the next hook shows it again; the id makes the repeat recognisable", () => {
  try {
    const w = live(); const id = post(w, "blocker", "real kill, between the write and the record");
    const killed = hook(w, preload("die"));
    assert.equal(killed.signal, "SIGKILL", "the process really died"); assert.match(killed.stdout, new RegExp(id), "...after the text had been handed over");
    assert.equal(msg(w, id).status, "queued", "but it was not yet recorded");
    assert.equal(hook(w).stdout, "", "a second hook inside the in-flight window is not given the same text (no double display while the first is still being handed over)");
    stale(w);
    const again = hook(w); assert.equal(again.status, 0); assert.match(again.stdout, new RegExp(id), "shown again: at-least-once, never lost");
    assert.equal(msg(w, id).status, "delivered"); assert.equal(msg(w, id).deliveries, 1, "counted once, when it was recorded");
    assert.equal(hook(w).stdout, "", "now it is recorded, and nothing repeats");
    ackMail(w.store, w.ui.worktree, [id]); assert.equal(msg(w, id).status, "acked");
  } finally { reset(); }
});

test("a hand-over that cannot write (a closed pipe, a real process) exits quietly and records nothing", () => {
  try {
    const w = live(); const id = post(w, "conflict", "the output pipe is gone");
    const r = hook(w, preload("epipe")); assert.equal(r.status, 0, "a hook never fails the session"); assert.equal(r.stdout, "");
    assert.equal(msg(w, id).status, "queued"); assert.equal(unreadCount(w.store.read(), w.ui.id), 1);
    stale(w); assert.match(hook(w).stdout, new RegExp(id));
  } finally { reset(); }
});

test("the waiter killed after it wrote the wake (a real process): the message is still queued and the session gets it at its next interaction", async () => {
  try {
    const w = live();
    const pre = join(mkdtempSync(join(tmpdir(), "pre-")), "p.mjs");
    writeFileSync(pre, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; const real = fs.writeSync; fs.writeSync = (fd, ...a) => { const n = real(fd, ...a); if (fd === 2) process.kill(process.pid, "SIGKILL"); return n; }; syncBuiltinESMExports();\n`);
    const child = spawn(process.execPath, ["--import", pre, join(HOOKS, "ticket-wake.mjs")], { env: process.env, stdio: ["pipe", "ignore", "pipe"] });
    let err = ""; child.stderr!.on("data", (d) => { err += String(d); });
    const exit = new Promise<[number | null, string | null]>((res) => child.on("close", (c, sig) => res([c, sig])));
    child.stdin!.end(JSON.stringify({ cwd: w.ui.worktree, session_id: "11111111-1111-4111-8111-111111111111", hook_event_name: "Stop" }));
    const kill = setTimeout(() => child.kill("SIGKILL"), 25_000);
    for (let i = 0; i < 100 && !openStore(w.f.work).read().mailbox?.wake[w.ui.id]?.waiter; i++) await new Promise((r) => setTimeout(r, 100));
    const m = post(w, "blocker", "wake, then die before recording");
    const [, sig] = await exit; clearTimeout(kill);
    assert.equal(sig, "SIGKILL"); assert.match(err, new RegExp(m), "the wake text had been written");
    assert.equal(msg(w, m).status, "queued", "not recorded as shown");
    assert.equal(openStore(w.f.work).read().mailbox!.wake[w.ui.id]!.count, 1, "the wake was counted: a crash can cost a wake, never grant one");
    stale(w); assert.match(hookContext("PreToolUse", { cwd: w.ui.worktree }), new RegExp(m), "the next tool call shows it");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ duplicates, restarts, acknowledgment
test("two hooks at the same moment are not both given the same messages; the second is told nothing until the first attempt is recorded or has expired", () => {
  try {
    const w = live(); const id = post(w, "blocker", "only one of two concurrent hooks may show this");
    const cfg = w.store.config().mailbox; const t = w.store.read().tasks[w.ui.id]!; const now = Date.now();
    const first = w.store.mutate((s) => attemptIn(s, cfg, t, "tool", now));
    const second = w.store.mutate((s) => attemptIn(s, cfg, t, "tool", now + sec(1)));
    assert.ok(first && first.ids.includes(id)); assert.equal(second, null);
    assert.equal(w.store.mutate((s) => commitIn(s, w.ui.id, "wrong-token", now)), false, "a commit needs the attempt's own token");
    assert.equal(w.store.mutate((s) => commitIn(s, w.ui.id, first!.token, now)), true); assert.equal(msg(w, id).status, "delivered");
    assert.equal(w.store.mutate((s) => commitIn(s, w.ui.id, first!.token, now)), false, "a commit is applied once");
  } finally { reset(); }
});

test("an attempt that expired is replaced; the first attempt's late commit does nothing and cannot undo or double-count the second", () => {
  try {
    const w = live(); const id = post(w, "blocker", "late commit"); const cfg = w.store.config().mailbox; const t = () => w.store.read().tasks[w.ui.id]!; const now = Date.now();
    const a1 = w.store.mutate((s) => attemptIn(s, cfg, t(), "tool", now))!;
    const a2 = w.store.mutate((s) => attemptIn(s, cfg, t(), "tool", now + sec(INFLIGHT_SECONDS + 1)))!; assert.notEqual(a1.token, a2.token);
    assert.equal(w.store.mutate((s) => commitIn(s, w.ui.id, a1.token, now)), false);
    assert.equal(w.store.mutate((s) => commitIn(s, w.ui.id, a2.token, now)), true);
    assert.equal(msg(w, id).deliveries, 1, "shown twice, counted once");
  } finally { reset(); }
});

test("acknowledgment is distinct from delivery: a queued message cannot be acknowledged, a shown one can, and an id only the handed-over text carries proves it was shown", () => {
  try {
    const w = live(); const id = post(w, "blocker", "ack rules");
    refused(() => ackMail(w.store, w.ui.worktree, [id]), "NOT_DELIVERED");
    const cfg = w.store.config().mailbox; const t = w.store.read().tasks[w.ui.id]!;
    const a = w.store.mutate((s) => attemptIn(s, cfg, t, "tool", Date.now()))!;                     // handed over, and the process died before it could record that
    assert.equal(msg(w, id).status, "queued");
    const r = ackMail(w.store, w.ui.worktree, [id]); assert.deepEqual(r.acked, [id]);                // the recipient names the id: it can only have read it
    assert.equal(msg(w, id).status, "acked"); assert.equal(msg(w, id).deliveries, 1);
    assert.equal(w.store.mutate((s) => commitIn(s, w.ui.id, a.token, Date.now())), false, "the attempt was consumed by the acknowledgment");
    assert.equal(hookContext("UserPromptSubmit", { cwd: w.ui.worktree }), "", "and nothing repeats");
    refused(() => ackMail(w.store, w.ui.worktree, ["M-20990101-deadbeef"]), "NO_MESSAGE");
  } finally { reset(); }
});

test("persistent de-duplication: after a restart the same message is still recognised as a duplicate, while it is unfinished, and a resend after it was acknowledged is a new message", () => {
  try {
    const w = live(); const id = post(w, "contract", "The endpoint returns {ok:boolean}.");
    const restarted = openStore(w.f.work);
    const dup = sendMail(restarted, w.api.worktree, { to: to(w), kind: "contract", body: "The endpoint returns {ok:boolean}." }); assert.equal(dup.duplicate, true); assert.equal(dup.id, id);
    assert.equal(restarted.read().mailbox!.messages.length, 1);
    deliver(restarted, w.ui.id, "tool"); ackMail(restarted, w.ui.worktree, [id]);
    const again = sendMail(openStore(w.f.work), w.api.worktree, { to: to(w), kind: "contract", body: "The endpoint returns {ok:boolean}." }); assert.equal(again.duplicate, false, "a finished message is history: saying it again is a new message");
  } finally { reset(); }
});

test("rate-limited and oversized messages stay recoverable through an interrupted part: the offset moves only when a part was handed over", () => {
  try {
    const w = live(); setConfig(w.store, { mailbox: { maxMessageBytes: 500 } });
    const body = Array.from({ length: 40 }, (_, i) => `line ${String(i).padStart(2, "0")} ${"x".repeat(40)}`).join("\n");
    const id = post(w, "finding", body);
    const seen: string[] = [];
    assert.throws(() => deliverVia(w.store, w.ui.id, "tool", () => { throw new Error("lost part 1"); }));
    assert.equal(msg(w, id).offset, 0, "the lost part did not advance the position"); stale(w);
    deliverVia(w.store, w.ui.id, "tool", (t) => seen.push(t)); const o1 = msg(w, id).offset; assert.ok(o1 > 0 && o1 < Buffer.byteLength(body));
    assert.throws(() => deliverVia(w.store, w.ui.id, "tool", () => { throw new Error("lost part 2"); }));
    assert.equal(msg(w, id).offset, o1); stale(w);
    for (let i = 0; i < 40 && msg(w, id).status === "queued"; i++) deliverVia(w.store, w.ui.id, "tool", (t) => seen.push(t));
    const text = seen.join("\n"); for (let i = 0; i < 40; i++) assert.ok(text.includes(`line ${String(i).padStart(2, "0")} `), `line ${i} arrived exactly where it belongs`);
    assert.equal(msg(w, id).status, "delivered"); assert.equal(msg(w, id).deliveries, 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the SessionStart cap
test("SessionStart never records mail as shown that it did not print: the mail gets exactly the room the brief leaves, and with no room it waits", () => {
  try {
    const w = live(); setConfig(w.store, { mailbox: { maxMessageBytes: 9000 } });
    const a = post(w, "finding", `${"first note ".repeat(500)}`); post(w, "finding", `${"second note ".repeat(500)}`);
    const printed: string[] = [];
    const text = ticketSessionStart(w.store, w.ui.worktree, { session_id: "11111111-1111-4111-8111-111111111111" }, (t) => printed.push(t));
    assert.equal(printed.length, 1); assert.equal(printed[0], text); assert.ok(text.length <= 9_900, `within the hook cap: ${text.length}`);
    for (const m of w.store.read().mailbox!.messages.filter((x) => x.offset > 0)) {
      const range = new RegExp(`${m.id}[^\\n]*bytes (\\d+)-${m.offset} of`); const whole = text.includes(`--- end ${m.id}.`) && !new RegExp(`${m.id}[^\\n]*bytes`).test(text);
      assert.ok(whole || range.test(text), `${m.id}: recorded up to byte ${m.offset}, and exactly that much was printed`);
    }
    assert.ok(msg(w, a).offset > 0);
  } finally { reset(); }
});

test("`esspi mail inbox` and every hook tier use the same two-phase path, so no delivery is recorded unless it was written", () => {
  try {
    const w = live(); const id = post(w, "dependency-request", "please expose the type"); stale(w);
    assert.throws(() => inboxText(w.store, w.ui.worktree, () => { throw new Error("stdout closed"); }), /stdout closed/);
    assert.equal(msg(w, id).status, "queued");
    assert.match(inboxText(w.store, w.ui.worktree, () => {}), new RegExp(id)); assert.equal(msg(w, id).status, "delivered");
  } finally { reset(); }
});
