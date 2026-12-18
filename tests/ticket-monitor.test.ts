// Beta.14 Phase 4: the Live Monitor's ticket view. What is projected (ticket.json: counts and states only), who may see what, and how the existing renderer draws it in the
// detailed and compact modes. Independent teams must look and behave exactly as before.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cancel, openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { viewDirOf } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { buildTicketView, type TicketView } from "../plugins/esspi-ai-dev/engine/ticketview.ts";
import { startTicket } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { layout } from "../plugins/esspi-ai-dev/statusline/esspi-statusline.mjs";
import { makeFixture } from "./helpers.ts";
import { reset } from "./ticket-helpers.ts";
import { live } from "./ticket-helpers.ts";

type W = ReturnType<typeof live>;
const NOW = Date.parse("2026-12-09T10:03:28.000Z");
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const viewFile = (w: { store: W["store"] }, taskId: string): string => join(viewDirOf(w.store.ctx.stateDir, taskId), "ticket.json");
const tv = (w: W, taskId: string): TicketView & { sig?: string } => JSON.parse(readFileSync(viewFile(w, taskId), "utf8"));
const MARK = "ZXQ-UNIQUE-BODY-MARKER-7731";

// ------------------------------------------------------------------------------------------------------------------ the projection
test("the lead's view lists every worker with stage, session and dependency state; a worker's view carries the same ticket's rows", () => {
  try {
    const w = live({ dependsOn: ["api"] });
    const lead = tv(w, w.lead.id);
    assert.equal(lead.role, "lead"); assert.equal(lead.ticketId, "ABC-123"); assert.equal(lead.self.team, "T1");
    assert.deepEqual(lead.progress, { integrated: 0, total: 2 });
    assert.deepEqual(lead.workers.map((r) => r.key), ["api", "ui"]);
    const ui = lead.workers.find((r) => r.key === "ui")!;
    assert.deepEqual(ui.deps.map((d) => d.key), ["api"]); assert.notEqual(ui.deps[0]!.state, "INTEGRATED");
    assert.ok(["waiting", "worktree-pending"].includes(ui.status), `a worker whose dependency is not integrated is not shown as running: ${ui.status}`);
    const mine = tv(w, w.ui.id); assert.equal(mine.role, "worker"); assert.equal(mine.self.key, "ui"); assert.equal(mine.lead.team, "T1");
    assert.deepEqual(mine.workers.map((r) => r.key), ["api", "ui"]);
    // progress: a worker that handed off is counted, an integrated one would be counted as progress
    w.work("api", { "src/api/a.ts": "export const a = 1;\n" });
    const after = tv(w, w.lead.id); assert.equal(after.handedOff, 1); assert.equal(after.workers.find((r) => r.key === "api")!.status, "handed-off");
  } finally { reset(); }
});

/** Beta.14 history in the state: a queued mailbox message whose text must never reach a view. */
function seedLegacy(w: W): void { w.store.mutate((s) => { (s as unknown as Record<string, unknown>).mailbox = { messages: [{ id: "M-1", ticketId: "ABC-123", kind: "finding", body: `${MARK} password=hunter2 token sk-abcdefghijklmnop`, status: "queued", to: { taskId: w.ui.id }, from: { taskId: w.api.id } }], wake: {} }; }); }

test("the view has no mail, unread or wake fields (Beta.15 has no ESSPI mailbox), even when Beta.14 history is in the state", () => {
  try {
    const w = live(); seedLegacy(w);
    for (const id of [w.lead.id, w.ui.id]) { const v = tv(w, id) as unknown as Record<string, unknown>; assert.equal(v.mail, undefined); for (const r of (v.workers as Array<Record<string, unknown>>)) for (const k of ["unread", "actionable", "wake", "wakesUsed", "wakesMax"]) assert.equal(r[k], undefined, `${k} is gone`); }
    const built = buildTicketView(w.store, w.store.read(), w.store.read().tasks[w.lead.id]!) as unknown as Record<string, unknown>; assert.equal(built.mail, undefined);
  } finally { reset(); }
});

test("the view holds states and counts only: no message text anywhere in the monitor folder, no other ticket's data, no path or credential", () => {
  try {
    const w = live();
    seedLegacy(w); w.store.mutate(() => { /* a commit, so every view is rebuilt with the history present */ });
    const two = startTicket(w.store, { file: (() => { const f = join(w.f.root, "ABC-124.md"); writeFileSync(f, "# Second ticket\nUnrelated.\n"); return f; })(), id: "ABC-124", title: "Second" }).lead;
    for (const id of [w.lead.id, w.api.id, w.ui.id, two.id]) {
      const dir = viewDirOf(w.store.ctx.stateDir, id); if (!existsSync(dir)) continue;
      for (const n of readdirSync(dir)) { const text = readFileSync(join(dir, n), "utf8"); assert.ok(!text.includes(MARK) && !/hunter2|sk-abcdef/.test(text), `${n} of ${id} must not hold message text`); }
    }
    const raw = readFileSync(viewFile(w, w.ui.id), "utf8");
    assert.ok(!raw.includes("ABC-124") && !raw.includes(two.id), "nothing of the other ticket");
    assert.ok(!raw.includes(w.f.work) && !raw.includes(w.ui.worktree) && !raw.includes(w.store.ctx.stateDir), "no filesystem path");
    const other = two.id; const otherView = existsSync(viewFile(w, other)) ? JSON.parse(readFileSync(viewFile(w, other), "utf8")) as TicketView : null;
    if (otherView) { assert.equal(otherView.ticketId, "ABC-124"); assert.equal(otherView.workers.length, 0); assert.ok(!JSON.stringify(otherView).includes("api")); }
  } finally { reset(); }
});

test("ticket.json is rewritten only when it changed, follows the state, and an ended worker shows as ended; nothing throws", () => {
  try {
    const w = live(); const file = viewFile(w, w.lead.id);
    const a = readFileSync(file, "utf8"); w.store.mutate(() => { /* a commit that changes nothing visible */ });
    assert.equal(readFileSync(file, "utf8"), a, "unchanged view: file untouched");
    cancel(w.store, w.api.team);
    assert.equal(tv(w, w.lead.id).workers.find((r) => r.key === "api")!.status, "ended");
    const built = buildTicketView(w.store, w.store.read(), w.store.read().tasks[w.lead.id]!); assert.ok(built);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ independent teams
test("an independent team has no ticket view, and buildTicketView answers null for it", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Plain" });
  assert.equal(existsSync(join(viewDirOf(store.ctx.stateDir, t.id), "ticket.json")), false);
  assert.equal(buildTicketView(store, store.read(), store.read().tasks[t.id]!), null);
});

// ------------------------------------------------------------------------------------------------------------------ the renderer
const stage = (id: string, label: string, status: string, extra: object = {}) => ({ id, label, status, ...extra });
const stagesFile = (team: string) => ({
  v: 1, taskId: "t", team, title: "Add the checkout form", branch: "feature/checkout", state: "DEVELOPING", createdAt: "2026-12-09T10:00:00.000Z",
  stages: [stage("scout", "Code Scout", "skipped", { detail: "Not used" }), stage("plan", "Planning Agent", "done", { ms: 94000, timed: true }), stage("planApproval", "Plan Approval", "done", { detail: "Approved" }), stage("dev", "Development Agent", "running", { ms: 154000, timed: true, since: "2026-12-09T10:03:28.000Z" }),
    stage("verify", "Verification Agent", "pending", { detail: "Pending" }), stage("advanced", "Advanced Review", "conditional", { detail: "Conditional" }), stage("preview", "Local Preview", "pending", { detail: "Pending" }),
    stage("prApproval", "PR Creation Approval", "pending", { detail: "Pending" }), stage("prCreate", "PR Creation", "pending", { detail: "Pending" }), stage("merge", "Awaiting Merge", "pending", { detail: "Pending" }), stage("complete", "Task Completion", "pending", { detail: "Pending" })],
});
const row = (key: string, over: object = {}) => ({ team: "2", key, title: `Worker ${key}`, stage: "DEVELOPING", status: "running", session: "running", deps: [], integrated: false, ...over });
const ticketView = (role: "lead" | "worker", over: object = {}) => ({
  v: 1, ticketId: "ABC-123", role, self: { team: role === "lead" ? "T1" : "2", ...(role === "worker" ? { key: "api" } : {}) }, lead: { team: "T1", state: "DEVELOPING" }, progress: { integrated: 1, total: 3 }, handedOff: 1,
  workers: [row("api", { integrated: true, status: "integrated", session: "none" }), row("ui"), row("docs", { status: "waiting", session: "none", deps: [{ key: "ui", state: "DEVELOPING" }] })], ...over,
});
const view = (ticket?: object) => ({ stages: stagesFile("1"), activity: { text: "Editing Form.tsx", at: "2026-12-09T10:03:25.000Z" }, tokens: { task: { input: 2000, cacheRead: 20000, cacheCreate: 1000, output: 1820 } }, ...(ticket ? { ticket } : {}), input: {} });
const draw = (v: object, o: { width?: number; height?: number; mode?: "detailed" | "compact" } = {}) => layout(v as never, { width: o.width ?? 110, height: o.height ?? 45, mode: o.mode ?? "detailed", now: NOW, color: false });

test("renderer: the ticket header, progress and dependency waits are drawn from ticket.json, with no mail badge", () => {
  const lead = strip(draw(view(ticketView("lead"))).join("\n"));
  assert.match(lead, /ESSPI AI-DEV \| TICKET 1/); assert.match(lead, /1\/3 integrated/);
  for (const k of ["api", "ui", "docs"]) assert.ok(lead.includes(k), k);
  assert.doesNotMatch(lead, /✉|wake/i, "no mail badge: there is no ESSPI mailbox"); assert.match(lead, /waiting for dependencies \(ui\)/);
  const worker = strip(draw(view(ticketView("worker"))).join("\n"));
  assert.match(worker, /TEAM 1 · ticket ABC-123/); assert.match(worker, /lead T1/);
});

test("renderer: an interrupted session is labelled, and a view written by Beta.14 (with its mail fields) draws without any mail badge", () => {
  const t = ticketView("lead", { mail: { unread: 5, actionable: 2, wake: "exhausted", wakesUsed: 6, wakesMax: 6 }, workers: [row("api", { unread: 3, actionable: 3, wake: "exhausted", wakesUsed: 6, wakesMax: 6 }), row("ui", { status: "interrupted", session: "recoverable", note: "session ended before the work was handed off" })] });
  const text = strip(draw(view(t)).join("\n"));
  assert.match(text, /interrupted/i); assert.doesNotMatch(text, /wakes used up|✉/);
});

test("renderer: every height up to the terminal's fits (never more lines than rows, never wider than asked), in both modes", () => {
  const v = view(ticketView("lead"));
  for (const h of [8, 12, 16, 20, 26, 32, 45]) for (const w of [60, 80, 110]) {
    const out = draw(v, { height: h, width: w }); assert.ok(out.length <= h, `detailed ${w}x${h}: ${out.length} lines`);
    for (const l of out) assert.ok([...l].length <= w, `too wide at ${w}x${h}: ${l}`);
  }
  const compact = draw(v, { mode: "compact", height: 6 }); assert.ok(compact.length <= 6); assert.ok(compact.length >= 1);
  assert.match(strip(compact.join("\n")), /ticket|T1|1\/3/i, "the compact line carries the ticket badge");
  for (const l of compact) assert.ok([...l].length <= 110);
});

test("renderer: an independent team's view is byte-identical with and without the ticket machinery, and hostile text in the view cannot drive the terminal", () => {
  const plain = draw(view()).join("\n"); const again = draw({ ...view(), ticket: null }).join("\n");
  assert.equal(again, plain, "no ticket block: the layout does not change at all");
  assert.ok(!/ticket/i.test(strip(plain).replace(/Task: Add the checkout form/, "")), "an independent team shows no ticket wording");
  const evil = ticketView("lead", { ticketId: "ABC\x1b[31m-1\x1b]0;pwn\x07", workers: [row("api\x1b[2J", { title: "x\x1b[31mred", note: "\x1b[2Jboom" })] });
  const raw = layout(view(evil) as never, { width: 100, height: 40, mode: "detailed", now: NOW, color: true }).join("\n");
  assert.ok(!/\x1b\[2J|\x1b\]0;/.test(raw), "control sequences from the view are stripped");
  for (const mode of ["detailed", "compact"] as const) assert.ok(draw(view(), { mode }).length >= 1);
});
