// Beta.17 Phase 4: the cleanup of a COMPLETED ticket and the automatic retirement of its Live Monitor. Cleanup starts only after the provider-confirmed merge and every gate; history is
// archived BEFORE any view is retired; the final summary stays for ticket.summarySeconds; only that ticket's own views go (never another ticket's, an independent team's or a newer task's);
// a lead session returns to READY FOR NEXT TASK and shows the next ticket's monitor by itself; slots are reusable at once; a crash in the middle is finished by the next pass.
// Offline: real engine, real Git, the Beta.13 fake host; no model, no network, no launcher.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { releaseSlot } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { authorizeCli } from "../plugins/esspi-ai-dev/engine/callerauth.ts";
import { startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { heartbeatFile, issueSpec, reportLaunch } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { indexFile, retireView, taskForCwd, viewDirOf, writeStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { outcomeFile } from "../plugins/esspi-ai-dev/engine/outcome.ts";
import { handoffChild, startTicket } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { integrateReady } from "../plugins/esspi-ai-dev/engine/ticketauto.ts";
import { cleanupGate, cleanupIdOf, cleanupPass, cleanupPending, cleanupText } from "../plugins/esspi-ai-dev/engine/ticketcleanup.ts";
import { layout, readView } from "../plugins/esspi-ai-dev/statusline/esspi-statusline.mjs";
import { completeOnce, fakeClaude, integrateAll, publish, scene, startSessions, startWork, toPrApproval, TWO } from "./e2e-world.ts";
import { mergeOnHost } from "./completion-world.ts";
import { git, live, refused, reset, sessionIn, setConfig } from "./ticket-helpers.ts";

const AREAS = ["api", "ui", "data", "auth"];
const split = (n: number): any => {
  const kids = AREAS.slice(0, n).map((k, i) => ({ key: k, title: `${k} area`, summary: `Owns the ${k} area.`, ownership: [`src/${k}/**`], dependsOn: [], criteria: [`C${i + 1}`] }));
  return { v: 1, ticketId: "ABC-123", criteria: kids.map((_, i) => `C${i + 1}`), children: kids, integrationOrder: kids.map((k) => k.key), rationale: `${n} independent areas with disjoint files, built in parallel.` };
};
type W = ReturnType<typeof live>;
const rv = (i: unknown, env: unknown, now?: number): any => readView(i, env as never, now);
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const lead = (w: { store: W["store"]; lead: { id: string } }) => w.store.read().tasks[w.lead.id]!;
const cleanup = (w: { store: W["store"]; lead: { id: string } }) => lead(w).ticket!.cleanup;
const viewOf = (w: { store: W["store"] }, id: string): string => viewDirOf(w.store.ctx.stateDir, id);
const hasView = (w: { store: W["store"] }, id: string): boolean => existsSync(join(viewOf(w, id), "stages.json"));
const index = (): Record<string, any> => JSON.parse(readFileSync(indexFile(), "utf8"));

/** Every worker finishes, hands off and is integrated (by the engine's own automatic passes). The lead is still DEVELOPING afterwards. */
function integrateEverything(w: W): void {
  for (const c of w.kids()) w.work(c.ticket!.key!, { [`src/${c.ticket!.key}/f1.ts`]: `export const ${c.ticket!.key}1 = 1;\n` });
  for (let i = 0; i < 8 && w.kids().some((c) => c.state !== "INTEGRATED"); i++) {
    for (const c of w.kids()) if (c.state === "VERIFYING") { w.verified(c.team); handoffChild(w.store, c.team); }
    integrateReady(w.store, "T1");
  }
  assert.deepEqual(w.kids().map((c) => c.state), w.kids().map(() => "INTEGRATED"));
}
/** What the monitor's merge detection leaves behind: the lead COMPLETED from a provider-confirmed merge, its slot released. */
function merged(w: { store: W["store"]; lead: { id: string } }, at = new Date().toISOString()): void {
  w.store.mutate((s) => {
    const l = s.tasks[w.lead.id]!; l.state = "COMPLETED"; l.updatedAt = at;
    l.pr = { number: 7, url: "https://example.test/pr/7", state: "MERGED", mergedAt: at } as never;
    l.verification = { codeId: "c", headSha: "h", passed: true, requiredCount: 1, at, checks: [], findings: [], hash: "x" } as never;
    releaseSlot(s, l);
  });
}
/** A finished ticket, ready for its cleanup. */
function finished(opts: Parameters<typeof live>[0] = {}): W { const w = live({ proposal: split(2), ...opts }); integrateEverything(w); merged(w); return w; }

// ------------------------------------------------------------------------------------------------------------------ the real path: hosted merge -> tick -> cleanup
test("the REAL path: the provider-confirmed merge completes the ticket, the same monitor tick starts its cleanup, and the gates it checked are the engine's own records", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store } = sc; const L = sc.lead;
    startWork(sc); startSessions(sc); integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc); publish(store, "T1");
    assert.equal(L().state, "WAITING_CI"); assert.equal(cleanupPass(store).length, 0, "an open PR (waiting for CI, review or merge) never starts a cleanup");
    assert.equal(L().ticket!.cleanup, undefined); assert.match(cleanupText(store, "T1"), /has not started/);
    mergeOnHost(sc.h, sc.x); const pr = L().pr!; sc.prov.prs.set(pr.number!, { number: pr.number!, url: pr.url!, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" } as never);
    tick(store, { force: true });
    assert.equal(L().state, "COMPLETED"); const c = L().ticket!.cleanup!;
    assert.equal(c.status, "SUMMARY", "started by the same monitor tick that saw the merge"); assert.equal(c.ticketId, "ABC-123"); assert.equal(c.leadTaskId, L().id); assert.equal(c.id, cleanupIdOf(L()));
    assert.equal(cleanupGate(store.read(), L()).ok, true); assert.deepEqual(c.workers.map((x) => x.key).sort(), ["api", "ui"]);
    const r = cleanupPass(store, { nowMs: Date.now() + 16_000 }); assert.equal(r[0]!.status, "RETIRED");
    assert.equal(hasView(sc, L().id), false); for (const k of sc.kids()) assert.equal(hasView(sc, k.id), false);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the trigger
test("cleanup starts ONLY after the provider-confirmed merge with every gate passed: an unmerged, unverified, unintegrated or unvalidated ticket is never cleaned up", () => {
  try {
    const w = live({ proposal: split(2) }); integrateEverything(w);
    assert.equal(cleanupPass(w.store).length, 0, "the lead is still DEVELOPING: nothing to clean up"); assert.match(cleanupText(w.store, "T1"), /the ticket lead is DEVELOPING, not COMPLETED/);
    // an open PR: waiting for merge
    w.store.mutate((s) => { const l = s.tasks[w.lead.id]!; l.state = "WAITING_HUMAN_MERGE"; l.pr = { number: 7, url: "u", state: "OPEN" } as never; });
    assert.equal(cleanupPass(w.store).length, 0); assert.equal(cleanup(w), undefined);
    // COMPLETED without the provider's evidence of a merge, without a passed verification, with an unvalidated completion, with a worker not integrated: each is refused, nothing is retired
    const at = new Date().toISOString();
    w.store.mutate((s) => { const l = s.tasks[w.lead.id]!; l.state = "COMPLETED"; l.updatedAt = at; });
    const why = (): string => { const r = cleanupPass(w.store); assert.equal(r.length, 1); assert.equal(r[0]!.status, "WAITING"); assert.equal(cleanup(w), undefined, "no record is made while a gate is open"); return r[0]!.note ?? ""; };
    assert.match(why(), /has not confirmed that the parent PR is merged/);
    w.store.mutate((s) => { s.tasks[w.lead.id]!.pr = { number: 7, url: "u", state: "MERGED", mergedAt: at } as never; });
    assert.match(why(), /final verification has not passed/);
    w.store.mutate((s) => { s.tasks[w.lead.id]!.verification = { codeId: "c", headSha: "h", passed: true, requiredCount: 1, at, checks: [], findings: [], hash: "x" } as never; s.tasks[w.lead.id]!.completion = { state: "begun" } as never; });
    assert.match(why(), /completion is not validated/);
    w.store.mutate((s) => { s.tasks[w.lead.id]!.completion = undefined; s.tasks[w.kids()[1]!.id]!.state = "DONE_CHILD"; });
    assert.match(why(), /team \d is DONE_CHILD, not INTEGRATED/);
    w.store.mutate((s) => { s.tasks[w.kids()[1]!.id]!.state = "INTEGRATED"; s.tasks[w.lead.id]!.ticket!.integrations = s.tasks[w.lead.id]!.ticket!.integrations!.slice(0, 1); });
    assert.match(why(), /has no integration record/);
    for (const k of [w.lead, ...w.kids()]) assert.equal(hasView(w, k.id), true, "nothing was retired while a gate was open");
    // all gates met: it starts
    w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.integrations = w.store.read().tasks[w.lead.id]!.ticket!.integrations!.concat([{ child: w.kids()[1]!.id, childHead: "a", parentBefore: "b", parentAfter: "a", at }]); });
    assert.equal(cleanupGate(w.store.read(), lead(w)).ok, true);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ archive, summary, retirement
test("history is archived BEFORE anything is retired; the final summary stays for 15 s; then only this ticket's views go, and nothing the developer owns is touched", () => {
  try {
    const w = finished(); const t0 = Date.now(); const ws = w.kids();
    const before = JSON.stringify({ a: w.store.read().approvals, d: w.store.read().delegations, i: lead(w).ticket!.integrations, l: w.store.read().launches });
    const branches = git(w.f.work, "branch", "--list").split("\n").map((x) => x.replace(/^[*+ ]+/, "")).sort();
    const r1 = cleanupPass(w.store, { nowMs: t0 }); assert.equal(r1[0]!.status, "SUMMARY"); const c = cleanup(w)!;
    assert.equal(Date.parse(c.summaryUntil) - t0, 15_000, "ticket.summarySeconds defaults to 15");
    // archived first: outcomes of every member, the ticket's final report and metrics
    for (const m of [lead(w), ...ws]) assert.ok(existsSync(outcomeFile(w.store.ctx.stateDir, m.id)), `outcome of ${m.team}`);
    const fin = JSON.parse(readFileSync(join(w.store.ctx.stateDir, "tasks", w.lead.id, "ticket-final.json"), "utf8")); assert.equal(fin.ticketId, "ABC-123"); assert.equal(fin.pr.state, "MERGED"); assert.equal(fin.report.workers.length, 2);
    // the summary window: 14.9 s later everything is still on screen
    assert.equal(cleanupPass(w.store, { nowMs: t0 + 14_900 })[0]!.status, "SUMMARY"); for (const m of [lead(w), ...ws]) assert.equal(hasView(w, m.id), true);
    assert.equal(JSON.parse(readFileSync(join(viewOf(w, w.lead.id), "stages.json"), "utf8")).final.until, c.summaryUntil, "the renderer is told when the summary ends");
    // then: retired
    assert.equal(cleanupPass(w.store, { nowMs: t0 + 15_000 })[0]!.status, "RETIRED"); const done = cleanup(w)!;
    assert.deepEqual([...done.retired].sort(), [w.lead.id, ...ws.map((k) => k.id)].sort()); assert.ok(done.retiredAt);
    for (const m of [lead(w), ...ws]) { assert.equal(existsSync(viewOf(w, m.id)), false, `${m.team}: view folder gone`); assert.ok(existsSync(outcomeFile(w.store.ctx.stateDir, m.id)), "its history is kept"); }
    const idx = index(); assert.ok(idx[w.lead.worktree].ready, "the lead's session keeps a ready marker"); for (const k of ws) assert.equal(idx[k.worktree], undefined, "a worker's entry is gone");
    assert.equal(taskForCwd(w.lead.worktree), null, "a retired view names no task: hooks no longer attribute anything to it");
    // nothing of the developer's was touched; no record, approval, delegation, integration or launch was lost
    for (const m of [lead(w), ...ws]) assert.ok(existsSync(m.worktree), `${m.team}: worktree kept`);
    assert.deepEqual(git(w.f.work, "branch", "--list").split("\n").map((x) => x.replace(/^[*+ ]+/, "")).sort(), branches, "no branch was deleted");
    assert.equal(JSON.stringify({ a: w.store.read().approvals, d: w.store.read().delegations, i: lead(w).ticket!.integrations, l: w.store.read().launches }), before);
    assert.equal(Object.keys(w.store.read().tasks).length >= 3, true);
    // idempotent; a later state change does not bring the view back
    const rev = w.store.read().rev; assert.deepEqual(cleanupPass(w.store, { nowMs: t0 + 99_000 }), []); assert.equal(w.store.read().rev, rev);
    w.store.mutate((s) => { s.tasks[w.lead.id]!.blockedReason = undefined; s.notifications = s.notifications ?? []; });
    for (const m of [lead(w), ...ws]) assert.equal(existsSync(viewOf(w, m.id)), false, "a retired view is not rebuilt");
    assert.match(cleanupText(w.store, "T1"), /cleanup RETIRED.*Branches, worktrees and project files were not touched/s);
  } finally { reset(); }
});

test("the lead's session shows READY FOR NEXT TASK once the summary window has passed (even before the engine's pass) and after retirement; a worker's session shows nothing", () => {
  try {
    const w = finished(); const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 }); const until = Date.parse(cleanup(w)!.summaryUntil);
    const inLead = { cwd: w.lead.worktree, workspace: { current_dir: w.lead.worktree } }; const inWorker = { cwd: w.kids()[0]!.worktree };
    const show = (v: unknown, now: number, mode: "detailed" | "compact" = "detailed"): string => strip(layout(v as never, { width: 100, height: 40, mode, now, color: false }).join("\n"));
    const v0 = rv(inLead, process.env, until - 1000); assert.ok(v0.stages, "inside the window: the final summary"); assert.match(show(v0, until - 1000), /COMPLETED/); assert.doesNotMatch(show(v0, until - 1000), /READY FOR NEXT TASK/);
    const v1 = rv(inLead, process.env, until); assert.ok(v1.ready && !v1.stages, "the window passed, though no engine pass ran yet");
    assert.match(show(v1, until), /READY FOR NEXT TASK/); assert.match(show(v1, until, "compact"), /READY FOR NEXT TASK/); assert.match(show(v1, until), /Previous task completed: ABC-123/);
    assert.equal(rv(inWorker, process.env, until), null, "a worker's session has no 'next task' and is never pointed at another task");
    assert.equal(rv(inWorker, process.env, until - 1000)?.stages.state, "INTEGRATED", "its own final summary shows inside the window");
    // after the engine retired the views the lead's session still shows the same, and the worker's shows nothing
    cleanupPass(w.store, { nowMs: until }); const v2 = rv(inLead, process.env, until + 5000); assert.ok(v2.ready); assert.match(show(v2, until), /READY FOR NEXT TASK/); assert.equal(rv(inWorker, process.env, until + 5000), null);
  } finally { reset(); }
});

test("ticket.summarySeconds and ticket.retireMonitor are honoured: a longer window, and with retireMonitor off the final views simply stay (history is still archived)", () => {
  try {
    const w = live({ proposal: split(2) }); setConfig(w.store, { ticket: { summarySeconds: 40 } }); integrateEverything(w); merged(w); const t0 = Date.now();
    cleanupPass(w.store, { nowMs: t0 }); assert.equal(Date.parse(cleanup(w)!.summaryUntil) - t0, 40_000);
    assert.equal(cleanupPass(w.store, { nowMs: t0 + 39_000 })[0]!.status, "SUMMARY"); assert.equal(cleanupPass(w.store, { nowMs: t0 + 40_000 })[0]!.status, "RETIRED");
    const k = live({ proposal: split(2) }); setConfig(k.store, { ticket: { retireMonitor: false } }); integrateEverything(k); merged(k);
    assert.equal(cleanupPass(k.store, { nowMs: Date.now() })[0]!.status, "KEPT"); assert.equal(cleanup(k)!.status, "KEPT"); assert.ok(existsSync(join(k.store.ctx.stateDir, "tasks", k.lead.id, "ticket-final.json")), "archived anyway");
    assert.equal(cleanupPass(k.store, { nowMs: Date.now() + 3_600_000 }).length, 0); assert.equal(hasView(k, k.lead.id), true, "the final view stays");
    assert.equal(JSON.parse(readFileSync(join(viewOf(k, k.lead.id), "stages.json"), "utf8")).final.until, undefined, "and the renderer is not told to hide it");
    assert.ok(rv({ cwd: k.lead.worktree }, process.env, Date.now() + 3_600_000).stages, "an hour later it still shows the completed ticket");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ concurrent tickets, new tasks, delayed cleanup
test("concurrent tickets and independent teams keep their monitors; the NEXT ticket of the same lead slot is shown automatically; a delayed cleanup of the old ticket cannot touch it", () => {
  try {
    const w = live({ proposal: split(2), independent: 1 }); const ind = w.independent[0]!;
    const fileB = join(w.f.root, "DEF-456.md"); writeFileSync(fileB, "# Another ticket\nSomething else entirely.\n"); const B = startTicket(w.store, { file: fileB, id: "DEF-456" }).lead;
    assert.equal(B.team, "T2"); writeStages(w.store.ctx.stateDir, w.store.read().tasks[B.id]!); writeStages(w.store.ctx.stateDir, w.store.read().tasks[ind.id]!);
    integrateEverything(w); merged(w); const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 }); cleanupPass(w.store, { nowMs: t0 + 15_000 });
    assert.equal(cleanup(w)!.status, "RETIRED");
    assert.equal(hasView(w, B.id), true, "the other ticket's monitor is untouched"); assert.equal(hasView(w, ind.id), true, "so is the independent team's");
    assert.ok(index()[B.worktree] && !index()[B.worktree].ready && index()[ind.worktree], "and their index entries");
    assert.equal(rv({ cwd: B.worktree }, process.env, t0 + 20_000).stages.taskId, B.id); assert.equal(rv({ cwd: ind.worktree }, process.env, t0 + 20_000).stages.taskId, ind.id);
    // the NEXT ticket takes the freed lead slot: the old lead's session shows ITS monitor, by itself
    const fileC = join(w.f.root, "GHI-789.md"); writeFileSync(fileC, "# Third ticket\nThe next piece of work.\n"); const C = startTicket(w.store, { file: fileC, id: "GHI-789" }).lead;
    assert.equal(C.team, "T1", "the lead slot was released at completion and is reused"); writeStages(w.store.ctx.stateDir, w.store.read().tasks[C.id]!);
    const seen = rv({ cwd: w.lead.worktree }, process.env, Date.now() + 1000); assert.equal(seen.stages.taskId, C.id, "the session that finished the old ticket now shows the new one"); assert.equal(seen.stages.team, "T1");
    // a delayed / repeated cleanup of the OLD ticket (its record rewound to RETIRING, as after a crash) cannot affect the new one
    w.store.mutate((s) => { const c = s.tasks[w.lead.id]!.ticket!.cleanup!; c.status = "RETIRING"; c.retired = []; });
    const r = cleanupPass(w.store, { nowMs: Date.now() + 60_000 }); assert.equal(r.length, 1); assert.equal(r[0]!.lead, w.lead.id); assert.equal(cleanup(w)!.status, "RETIRED");
    assert.equal(hasView(w, C.id), true, "the new ticket's view is untouched"); assert.ok(index()[C.worktree] && !index()[C.worktree].ready);
    assert.equal(hasView(w, B.id), true); assert.equal(hasView(w, ind.id), true);
    // and the retirement of one task never removes an index entry that names ANOTHER task (a folder a newer task took over)
    const probe = w.store.read().tasks[w.lead.id]!; const idx = index(); idx[probe.worktree] = { stateDir: w.store.ctx.stateDir, taskId: C.id, at: new Date().toISOString(), team: "T1" }; writeFileSync(indexFile(), JSON.stringify(idx));
    retireView(w.store.ctx.stateDir, probe, { ready: true }); assert.equal(index()[probe.worktree].taskId, C.id, "left alone"); assert.equal(index()[probe.worktree].ready, undefined);
    retireView(w.store.ctx.stateDir, probe); assert.equal(index()[probe.worktree].taskId, C.id, "a plain retirement leaves it as well");
  } finally { reset(); }
});

test("a record that is not this ticket's own is never acted on", () => {
  try {
    const w = finished(); cleanupPass(w.store, { nowMs: Date.now() });
    w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.cleanup!.id = "0".repeat(24); });
    const r = cleanupPass(w.store, { nowMs: Date.now() + 60_000 }); assert.equal(r[0]!.status, "SKIPPED"); assert.equal(cleanup(w)!.status, "SUMMARY");
    for (const m of [lead(w), ...w.kids()]) assert.equal(hasView(w, m.id), true);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ interruption
test("a pass that stops half way is finished by the next one: views already retired stay retired, nothing is done twice, and nothing is lost", () => {
  try {
    const w = finished(); const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 }); const ws = w.kids();
    // the crash: RETIRING was recorded, the first worker's view went, the rest did not
    w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.cleanup!.status = "RETIRING"; });
    retireView(w.store.ctx.stateDir, w.store.read().tasks[ws[0]!.id]!);
    assert.equal(hasView(w, ws[0]!.id), false); assert.equal(hasView(w, w.lead.id), true);
    assert.equal(cleanupPending(w.store.read(), t0 + 1000), true, "while it is due the watcher counts it as work");
    const r = cleanupPass(w.store, { nowMs: t0 + 20_000 }); assert.equal(r[0]!.status, "RETIRED");
    for (const m of [lead(w), ...ws]) assert.equal(hasView(w, m.id), false);
    assert.deepEqual([...cleanup(w)!.retired].sort(), [w.lead.id, ...ws.map((k) => k.id)].sort()); assert.ok(index()[w.lead.worktree].ready);
    // a crash before the record was written: the archive is simply made again and the record appears once
    const v = finished(); const a = cleanupPass(v.store, { nowMs: Date.now() }); const b = cleanupPass(v.store, { nowMs: Date.now() });
    assert.equal(a[0]!.status, "SUMMARY"); assert.equal(b[0]!.status, "SUMMARY"); assert.equal(b[0]!.changed, false, "the second pass changed nothing"); assert.equal(v.store.read().tasks[v.lead.id]!.ticket!.cleanup!.id, cleanupIdOf(v.store.read().tasks[v.lead.id]!));
  } finally { reset(); }
});

test("a cleanup never keeps the watcher alive: it counts as work only inside its summary window plus a short grace, and never after", () => {
  try {
    const w = finished(); const t0 = Date.now();
    assert.equal(cleanupPending(w.store.read(), t0), true, "just completed with every gate met: due");
    cleanupPass(w.store, { nowMs: t0 }); assert.equal(cleanupPending(w.store.read(), t0 + 10_000), true);
    assert.equal(cleanupPending(w.store.read(), t0 + 15_000 + 119_000), true, "bounded grace");
    assert.equal(cleanupPending(w.store.read(), t0 + 15_000 + 121_000), false, "beyond it the next esspi command finishes the rest; the watcher does not wait");
    cleanupPass(w.store, { nowMs: t0 + 16_000 }); assert.equal(cleanupPending(w.store.read(), t0 + 17_000), false, "finished: nothing is pending");
    const open = live({ proposal: split(2) }); assert.equal(cleanupPending(open.store.read(), Date.now()), false, "an open ticket has no cleanup");
    const old = live({ proposal: split(2) }); integrateEverything(old); merged(old, new Date(Date.now() - 3 * 24 * 3600_000).toISOString());
    assert.equal(cleanupPending(old.store.read(), Date.now()), false, "a ticket completed long ago is not due"); assert.equal(cleanupPass(old.store)[0]!.status, "SKIPPED"); assert.equal(hasView(old, old.lead.id), true, "left exactly as it was");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ slots, sessions, terminals
test("team slots are reusable the moment a worker is integrated and the ticket completes (no launcher, no closed terminal needed); an old worker session has no authority over the new task", () => {
  try {
    const w = finished(); const api = w.kids().find((c) => c.ticket!.key === "api")!; const oldWt = api.worktree;
    assert.equal(w.store.read().teams[api.team]!.activeTaskId, null, "the worker's slot is free before any cleanup");
    // reuse it at once, with the old session's terminal still open
    const next = startTeam(w.store, { team: api.team, title: "A new, unrelated task" }); assert.notEqual(next.id, api.id); assert.equal(w.store.read().teams[api.team]!.activeTaskId, next.id);
    // the old session (still open in the old worktree) is bound to ITS task, which has ended: it cannot act for the slot's new task, by name or otherwise
    for (const args of [["handoff", `team${api.team}`], ["sync-child", `team${api.team}`]]) refused(() => authorizeCli(w.store, "ticket", args, { cwd: oldWt, platform: sessionIn(oldWt) }), "CALLER_NOT_AUTHENTICATED", /has ended \(INTEGRATED\)/);
    refused(() => authorizeCli(w.store, "ticket", ["handoff", `team${api.team}`], { cwd: next.worktree, platform: sessionIn(oldWt) }), "CALLER_NOT_AUTHENTICATED", /belongs to ticket worker team/);
    // and the cleanup of the finished ticket neither waits for nor disturbs the new task
    const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 }); cleanupPass(w.store, { nowMs: t0 + 15_000 }); assert.equal(cleanup(w)!.status, "RETIRED");
    assert.equal(w.store.read().teams[api.team]!.activeTaskId, next.id); assert.ok(existsSync(next.worktree));
  } finally { reset(); }
});

test("each worker's terminal is recorded by the ids it was launched with; the manual fallback is said plainly, and a missing launcher blocks nothing", () => {
  try {
    const w = live({ proposal: split(2) }); const claude = fakeClaude(w.f.root);
    for (const c of w.kids()) { const cur = w.store.read().launches![c.id]!.current; issueSpec(w.store, cur.requestId, { claudePath: claude }); reportLaunch(w.store, cur.requestId, "ok"); }
    integrateEverything(w); merged(w); const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 });
    const launches = w.store.read().launches!; const c = cleanup(w)!;
    for (const x of c.workers) { const L = launches[x.taskId]!.current; assert.deepEqual(x.launches, [{ requestId: L.requestId, sessionId: L.sessionId, generation: 1 }], "bound to the immutable launch and session ids"); assert.equal(x.terminal, "MANUAL"); assert.match(x.note ?? "", /cannot close terminals: close it yourself/); }
    assert.equal(cleanupPass(w.store, { nowMs: t0 + 15_000 })[0]!.status, "RETIRED", "the missing launcher did not hold anything back"); assert.match(cleanupText(w.store, "T1"), /terminal: MANUAL/);
    // a launcher that reports version 0.4.0: the terminals are prepared for it (Phase 5 closes them)
    const v = live({ proposal: split(2) }); for (const k of v.kids()) { const cur = v.store.read().launches![k.id]!.current; issueSpec(v.store, cur.requestId, { claudePath: fakeClaude(v.f.root) }); reportLaunch(v.store, cur.requestId, "ok"); }
    mkdirSync(join(v.store.ctx.stateDir, ".."), { recursive: true }); mkdirSync(join(heartbeatFile(), ".."), { recursive: true }); writeFileSync(heartbeatFile(), JSON.stringify({ version: "0.4.0", capabilities: ["launch1", "close1"], at: new Date().toISOString() }));
    integrateEverything(v); merged(v); cleanupPass(v.store, { nowMs: Date.now() }); assert.deepEqual(cleanup(v)!.workers.map((x) => x.terminal), ["PENDING", "PENDING"]);
    // closeWorkerTerminals off: kept; a worker that never had a launcher terminal: none is claimed
    const o = live({ proposal: split(2) }); setConfig(o.store, { ticket: { closeWorkerTerminals: false } }); for (const k of o.kids().slice(0, 1)) { const cur = o.store.read().launches![k.id]!.current; issueSpec(o.store, cur.requestId, { claudePath: fakeClaude(o.f.root) }); reportLaunch(o.store, cur.requestId, "ok"); }
    integrateEverything(o); merged(o); cleanupPass(o.store, { nowMs: Date.now() }); assert.deepEqual(cleanup(o)!.workers.map((x) => x.terminal).sort(), ["KEPT", "NOT_OURS"]);
  } finally { reset(); rmHeartbeat(); }
});
function rmHeartbeat(): void { try { writeFileSync(heartbeatFile(), "{}"); } catch { /* none */ } }

// ------------------------------------------------------------------------------------------------------------------ re-verification after an automatic sync
test("a worker ESSPI brought up to date and that must verify again is identified everywhere, with the exact next step; the lead's monitor says who it waits on", () => {
  try {
    const w = live({ proposal: split(2) }); w.work("ui", { "src/ui/f1.ts": "export const ui = 1;\n" });                              // ui handed off
    w.work("api", { "src/api/f1.ts": "export const api = 1;\n" }); const r = integrateReady(w.store, "T1"); assert.equal(r.synced[0]!.reverify, true);
    const ui = w.child("ui"); assert.equal(ui.state, "VERIFYING");
    const st = JSON.parse(readFileSync(join(viewOf(w, ui.id), "stages.json"), "utf8")); const verify = st.stages.find((s: any) => s.id === "verify");
    assert.equal(verify.detail, "Re-verify after auto-sync"); assert.match(st.next, new RegExp(`verify it again, then run: esspi ticket handoff team${ui.team}$`));
    const tv = JSON.parse(readFileSync(join(viewOf(w, ui.id), "ticket.json"), "utf8")); assert.equal(tv.workers.find((x: any) => x.key === "ui").status, "reverify");
    const ls = JSON.parse(readFileSync(join(viewOf(w, w.lead.id), "stages.json"), "utf8")); assert.match(ls.stages.find((s: any) => s.id === "integrate").detail, new RegExp(`re-verifying`));
    const show = (v: unknown): string => strip(layout(v as never, { width: 110, height: 40, mode: "detailed", now: Date.now(), color: false }).join("\n"));
    const wv = rv({ cwd: ui.worktree }, process.env); assert.match(show(wv), new RegExp(`Next: ESSPI brought this branch up to date: verify it again, then run: esspi ticket handoff team${ui.team}`));
    const lv = rv({ cwd: w.lead.worktree }, process.env); assert.match(show(lv), /re-verify after sync/);
    // once it verified and handed off, the notice is gone
    w.verified(ui.team); handoffChild(w.store, ui.team);
    const st2 = JSON.parse(readFileSync(join(viewOf(w, ui.id), "stages.json"), "utf8")); assert.equal(st2.next, undefined);
  } finally { reset(); }
});
