// Beta.14 Phase 6: the ticket report and the ticket metrics. Every figure is computed from recorded facts (state timelines, mailbox, events, Git, linked transcripts); the tests build
// synthetic timelines so wall-clock and cumulative time, parallelism and waiting are exact numbers, and they check that nothing is estimated when nothing was measured.
// No model is started and nothing is paid for.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { computeMetrics } from "../plugins/esspi-ai-dev/engine/metrics.ts";
import { reportPrepare, advance } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { ackMail, armWaiter, confirmWake, deliver, sendMail, waitStep } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { activateTicket, handoffChild, integrateChild, syncChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { computeTicketMetrics, formatTicketMetrics, lengthOf, maxOverlap, stayIntervals, unionOf } from "../plugins/esspi-ai-dev/engine/ticketmetrics.ts";
import { collectTicketReport, ticketReportText } from "../plugins/esspi-ai-dev/engine/ticketreport.ts";
import type { State, TaskState } from "../plugins/esspi-ai-dev/engine/types.ts";
import { commitIn } from "./helpers.ts";
import { live, sec } from "./mail-helpers.ts";
import { git, refused, reset, ticket } from "./ticket-helpers.ts";

const T0 = Date.parse("2026-12-17T00:00:00.000Z"); const min = (n: number): number => T0 + n * 60_000; const iso = (n: number): string => new Date(min(n)).toISOString();
type Step = [TaskState, number];
/** Replace a task's recorded timeline (and its created/updated times and state) with exact minutes from T0. */
function timeline(w: { store: ReturnType<typeof ticket>["store"] }, id: string, steps: Step[], end?: number): void {
  w.store.mutate((s: State) => { const t = s.tasks[id]!; t.history = steps.map(([state, m]) => ({ state, at: iso(m) })); t.state = steps[steps.length - 1]![0]; t.createdAt = iso(steps[0]![1]); t.updatedAt = iso(end ?? steps[steps.length - 1]![1]); });
}
const parallel = () => {
  const w = live();
  timeline(w, w.lead.id, [["INITIALIZING", 0], ["PLANNING", 0], ["WAITING_PLAN_APPROVAL", 5], ["DEVELOPING", 15], ["VERIFYING", 80]]);
  timeline(w, w.api.id, [["INITIALIZING", 15], ["DEVELOPING", 16], ["VERIFYING", 46], ["DONE_CHILD", 50], ["INTEGRATED", 55]]);
  timeline(w, w.ui.id, [["INITIALIZING", 15], ["DEVELOPING", 20], ["VERIFYING", 70], ["DONE_CHILD", 72], ["INTEGRATED", 75]]);
  return w;
};
const NOW = iso(90);
const metrics = (w: ReturnType<typeof live>, now = NOW) => computeTicketMetrics(w.store, w.store.read().tasks[w.lead.id]!, now);
const near = (a: number, b: number, why: string): void => assert.ok(Math.abs(a - b) < 0.5, `${why}: ${a} vs ${b}`);
const sh = (cwd: string, command: string): string => decide({ tool_name: "Bash", tool_input: { command }, cwd } as never).decision;

// ------------------------------------------------------------------------------------------------------------------ metrics: the arithmetic
test("interval arithmetic: union, length and the peak overlap are exact; a stay ends at the next entry of the timeline", () => {
  const iv = (a: number, b: number) => ({ from: min(a), to: min(b) });
  assert.deepEqual(unionOf([iv(20, 70), iv(16, 46), iv(80, 90)]), [iv(16, 70), iv(80, 90)]); assert.equal(lengthOf(unionOf([iv(16, 46), iv(20, 70)])), 54 * 60);
  assert.equal(maxOverlap([[iv(0, 10)], [iv(5, 15)], [iv(10, 20)]]), 2, "touching at an instant is not overlap"); assert.equal(maxOverlap([]), 0); assert.equal(maxOverlap([[iv(0, 1)]]), 1);
  const w = parallel(); const api = w.store.read().tasks[w.api.id]!;
  assert.deepEqual(stayIntervals(api, ["DEVELOPING"], min(99)), [iv(16, 46)]); assert.deepEqual(stayIntervals(api, ["INTEGRATED"], min(99)), [iv(55, 99)], "the last entry runs to the given end");
  reset();
});

test("parallel workers: wall-clock is the UNION of their time, cumulative is the SUM, parallelism is the ratio; the lead's time is never added to a worker's and vice versa", () => {
  try {
    const w = parallel(); const m = metrics(w);
    near(m.wallClock.totalSeconds, 90 * 60, "total ticket duration"); near(m.wallClock.planningSeconds, 5 * 60, "planning"); near(m.wallClock.humanApprovalWaitSeconds, 10 * 60, "human approval waiting");
    near(m.wallClock.workerExecutionSeconds, 54 * 60, "union of 16..46 and 20..70"); near(m.cumulative.workerExecutionSeconds, 80 * 60, "30 + 50");
    near(m.cumulative.parallelism!, 80 / 54, "parallelism = cumulative / wall-clock execution");
    near(m.wallClock.workerVerificationSeconds, 6 * 60, "verification 46..50 and 70..72 do not overlap"); near(m.cumulative.workerVerificationSeconds, 6 * 60, "4 + 2");
    near(m.wallClock.integratedVerificationSeconds, 10 * 60, "the lead's own verification of the integrated whole (80..90)");
    near(m.wallClock.handoffToIntegratedSeconds, 8 * 60, "waiting to be integrated 50..55 and 72..75"); assert.equal(m.workers.assigned, 2); assert.equal(m.workers.integrated, 2); assert.equal(m.workers.maxConcurrent, 2);
    // no double counting: the lead's DEVELOPING time (15..80 = 65 min) is in neither worker figure, and the workers' 80 cumulative minutes are in no lead figure
    assert.ok(m.wallClock.workerExecutionSeconds < 65 * 60 + 1); assert.equal(m.wallClock.planningSeconds + m.wallClock.humanApprovalWaitSeconds + m.wallClock.integratedVerificationSeconds < m.wallClock.totalSeconds, true);
    assert.ok(m.cumulative.workerExecutionSeconds > m.wallClock.totalSeconds - 15 * 60, "cumulative worker time may exceed the clock: that is what parallel means");
    const text = formatTicketMetrics(m); assert.match(text, /WALL CLOCK[^\n]*union of their intervals/); assert.match(text, /CUMULATIVE[^\n]*never in here/); assert.match(text, /parallelism 1\.48x/);
    // deterministic: the same facts and the same instant give the same bytes, and computing metrics changes no state
    const rev = w.store.read().rev; assert.equal(JSON.stringify(metrics(w)), JSON.stringify(m)); assert.equal(formatTicketMetrics(metrics(w)), text); assert.equal(w.store.read().rev, rev, "read-only");
  } finally { reset(); }
});

test("a worker that waits for another is dependency waiting, not execution; a worker without dependencies is startup; a sequential ticket has parallelism 1", () => {
  try {
    const w = live({ ...{} }); const dep = ticket({ dependsOn: ["api"] }); dep.submit(); dep.approve(); activateTicket(dep.store, "T1"); const api = dep.child("api"), ui = dep.child("ui");
    timeline(dep, dep.lead.id, [["INITIALIZING", 0], ["PLANNING", 0], ["WAITING_PLAN_APPROVAL", 5], ["DEVELOPING", 15]]);
    timeline(dep, api.id, [["INITIALIZING", 15], ["DEVELOPING", 16], ["VERIFYING", 46], ["DONE_CHILD", 50], ["INTEGRATED", 55]]);
    timeline(dep, ui.id, [["INITIALIZING", 15], ["DEVELOPING", 56], ["VERIFYING", 70], ["DONE_CHILD", 72], ["INTEGRATED", 80]]);
    const m = computeTicketMetrics(dep.store, dep.store.read().tasks[dep.lead.id]!, iso(90)); const a = m.workers.perWorker.find((x) => x.key === "api")!, u = m.workers.perWorker.find((x) => x.key === "ui")!;
    near(u.dependencyWaitSeconds, 41 * 60, "ui waited for api 15..56"); assert.deepEqual(u.dependsOn, ["api"]); near(a.dependencyWaitSeconds, 0, "api depends on nothing"); near(a.startupSeconds, 1 * 60, "api only started up");
    near(m.cumulative.dependencyWaitSeconds, 41 * 60, "only real dependency waiting is counted"); assert.equal(m.workers.maxConcurrent, 1, "api's span ends (50) before ui's starts (56)");
    near(m.wallClock.workerExecutionSeconds, 44 * 60, "30 + 14, no overlap"); near(m.cumulative.parallelism!, 1, "no parallel gain, and it says so");
    void w;
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ metrics: messages, wake-ups, integration events
test("message, wake-up and rate-limit counts come from the mailbox; handed-to-Claude-Code is not model receipt; acknowledged counts only actionable messages the recipient acknowledged", () => {
  try {
    const w = live(); const to = `team${w.ui.team}`; const post = (kind: string, body: string): string => sendMail(w.store, w.api.worktree, { to, kind, body }).id;
    const now = Date.now(); const token = armWaiter(w.store, w.ui.id, "sess", sec(3600));
    const b1 = post("blocker", "first blocker"); const st = waitStep(w.store, w.ui.id, token, now); assert.equal(st.kind, "deliver"); if (st.kind === "deliver") confirmWake(w.store, w.ui.id, st.token);
    const b2 = post("blocker", "second blocker, inside the wake-up interval"); const st2 = waitStep(w.store, w.ui.id, token, now + sec(10)); assert.equal(st2.kind, "wait", "held back by the rate limit; the message stays queued");
    post("progress", "routine"); deliver(w.store, w.ui.id, "tool"); ackMail(w.store, w.ui.worktree, [b1]);
    const m = metrics(w);
    assert.equal(m.messages.total, 3); assert.deepEqual(m.messages.byKind, { blocker: 2, progress: 1 }); assert.equal(m.messages.actionable, 2);
    assert.equal(m.messages.automaticWakeUps, 1, "exactly the wake-up that was delivered and confirmed"); assert.equal(m.messages.rateLimitedWakeUps, 1, "the second blocker was held back once"); void b2;
    assert.equal(m.messages.acknowledged, 1, "b1 was acknowledged by its recipient; b2 was not"); assert.ok(m.messages.handedToClaudeCode >= 1);
    const again = metrics(w); assert.equal(again.messages.rateLimitedWakeUps, 1, "asking again does not count the same held-back message twice");
    for (let i = 0; i < 3; i++) waitStep(w.store, w.ui.id, token, now + sec(20 + i)); assert.equal(metrics(w).messages.rateLimitedWakeUps, 1, "a waiter polling the same held-back message is not a new event");
    const text = formatTicketMetrics(m); assert.match(text, /handed to Claude Code \(hook output written; NOT proof that a model read it\)/); assert.doesNotMatch(text, /exactly[- ]once|guaranteed|received by the model/i);
  } finally { reset(); }
});

test("integration retries, conflicts and refusals are counted from the engine's own events: a refused-then-repeated integration is a retry, a refusal is never a success", () => {
  try {
    const w = live(); const api = w.api, ui = w.ui;
    w.work("api", { "src/api/a.ts": "1" }); w.work("ui", { "src/ui/u.ts": "1" });
    refused(() => integrateChild(w.store, "T1", ui.team), "ORDER");                                    // out of order
    integrateChild(w.store, "T1", api.team);
    refused(() => integrateChild(w.store, "T1", ui.team), "NEEDS_SYNC");                               // the ticket branch moved: sync, verify again, hand off again
    syncChild(w.store, ui.team); w.verified(ui.team); handoffChild(w.store, ui.team);
    integrateChild(w.store, "T1", ui.team);
    const m = metrics(w, new Date().toISOString());
    assert.equal(m.integration.integrations, 2); assert.equal(m.integration.refusedByCode.ORDER, 1); assert.equal(m.integration.refusedByCode.NEEDS_SYNC, 1);
    assert.ok(m.integration.retries >= 1, "NEEDS_SYNC and the sync that followed are the retry"); assert.equal(m.integration.conflicts, 0); assert.equal(m.integration.scopeViolations, 0);
    // a conflict the engine recorded is counted as one (the mailbox kind and the refusal code both count)
    w.store.event("integration-refused", { team: "T1", task: ui.id, ticket: "ABC-123", code: "SYNC_CONFLICT" });
    assert.equal(metrics(w, new Date().toISOString()).integration.conflicts, 1);
    // scope violations at hand-off or integration are counted by what was refused, not by what a worker claimed
    w.store.event("handoff-refused", { team: ui.team, task: ui.id, ticket: "ABC-123", code: "OUT_OF_SCOPE" }); assert.equal(metrics(w, new Date().toISOString()).integration.scopeViolations, 1);
    // another ticket's events never leak into this ticket's figures
    w.store.event("integration-refused", { team: "T9", task: "T-other", ticket: "XYZ-9", code: "NEEDS_SYNC" }); assert.equal(metrics(w, new Date().toISOString()).integration.refusedByCode.NEEDS_SYNC, 1);
  } finally { reset(); }
});

test("session records: starts, resumes, pauses and unexpected ends are counted from the launch records and the timelines, per worker and in total", () => {
  try {
    const w = parallel();
    w.store.mutate((s: State) => {
      const L = s.launches![w.api.id]!; L.current = { ...L.current, mode: "resume", generation: 2, status: "confirmed" }; L.previous = [{ ...L.current, mode: "start", generation: 1, status: "confirmed", liveness: { class: "unexpected", at: iso(30), note: "ended" } as never }];
      const t = s.tasks[w.api.id]!; t.history = [...t.history!.slice(0, 3), { state: "PAUSED", at: iso(47) }, { state: "VERIFYING", at: iso(48) }, ...t.history!.slice(3)];
    });
    const m = metrics(w); const a = m.workers.perWorker.find((x) => x.key === "api")!;
    assert.equal(a.sessionStarts, 1); assert.equal(a.sessionResumes, 1); assert.equal(a.unexpectedSessionEnds, 1); assert.equal(a.pausedTransitions, 1);
    assert.equal(m.sessions.starts >= 1 && m.sessions.resumes === 1 && m.sessions.pausedTransitions === 1 && m.sessions.unexpectedEnds === 1, true);
    // the engine's own pause for an unrestricted session is a separate, named count
    w.store.event("session-unrestricted", { task: w.ui.id, team: w.ui.team, why: "test" }); assert.equal(metrics(w).sessions.unrestrictedPauses, 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ metrics: tokens and what is NOT estimated
test("tokens are reported only from linked transcripts: none linked means n/a (never a guess), some linked means PARTIAL, a transcript linked to two tasks counts once; no savings, no manual-effort estimate", () => {
  try {
    const w = parallel(); const lines = (...rows: Array<[string, number, number]>): string => rows.map(([id, i, o]) => JSON.stringify({ type: "assistant", message: { id, model: "m", usage: { input_tokens: i, output_tokens: o, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })).join("\n") + "\n";
    const none = metrics(w); assert.equal(none.tokens.measured, false); assert.equal(none.tokens.total, null); assert.equal(none.tokens.complete, false); assert.match(none.tokens.note, /not available[\s\S]*Nothing is estimated/);
    const text = formatTicketMetrics(none); assert.match(text, /tokens: n\/a/); assert.match(text, /cost: n\/a \(not estimated\)/); assert.match(text, /no estimate of manual effort or of tokens saved/);
    assert.doesNotMatch(text, /saved \d|you saved|hours saved|% faster|equivalent to \d/i, "no invented benefit");
    // one transcript for the lead, one for the api worker, and the SAME file also linked to the ui worker
    const dir = join(w.f.root, "tr"); mkdirSync(dir, { recursive: true }); const lead = join(dir, "lead.jsonl"), api = join(dir, "api.jsonl");
    writeFileSync(lead, lines(["a", 100, 10], ["b", 200, 20])); writeFileSync(api, lines(["c", 1000, 100]));
    w.store.event("session", { task: w.lead.id, session: "s-lead", transcript: lead }); w.store.event("session", { task: w.api.id, session: "s-api", transcript: api }); w.store.event("session", { task: w.ui.id, session: "s-api2", transcript: api });
    const part = metrics(w); assert.equal(part.tokens.measured, true); assert.equal(part.tokens.complete, false, "the ui worker's only transcript was already counted for the api worker: no second count, and no pretending it is complete");
    assert.equal(part.tokens.total!.input, 1300); assert.equal(part.tokens.total!.output, 130); assert.match(part.tokens.note, /PARTIAL/);
    assert.equal(part.tokens.byTask.find((t) => t.taskId === w.ui.id)!.total, null); assert.match(formatTicketMetrics(part), /PARTIAL[\s\S]*n\/a \(no linked session\)/);
    const ui = join(dir, "ui.jsonl"); writeFileSync(ui, lines(["d", 50, 5])); w.store.event("session", { task: w.ui.id, session: "s-ui", transcript: ui });
    const all = metrics(w); assert.equal(all.tokens.complete, true); assert.equal(all.tokens.total!.input, 1350); assert.match(all.tokens.note, /every task \(de-duplicated\)/);
  } finally { reset(); }
});

test("independent teams keep their metrics: computeMetrics is the Beta.13 function and a ticket's tasks are not mixed into a team's figures by the ticket code", () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!;
    const at = iso(5); const task = () => w.store.read().tasks[ind.id]!; const before = JSON.stringify(computeMetrics(w.store, task(), at)); metrics(w); ticketReportText(w.store, "T1"); assert.equal(JSON.stringify(computeMetrics(w.store, task(), at)), before, "building a ticket report and ticket metrics changed nothing about a team");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the ticket report
test("the ticket report: ticket, lead, approved plan, workers and what they own, stages, verification, scope, integration, approvals, Blueprint /complete and PR status, from the engine and Git", () => {
  try {
    const w = live(); const api = w.api; w.work("api", { "src/api/a.ts": "export const a = 1;\n" });
    const text = ticketReportText(w.store, "T1");
    for (const must of ["# Ticket report: ABC-123", "Ticket ABC-123: ABC-123: Add the checkout form", "Lead T1", "### Approved plan and delegation", "APPROVED", "integration order: api > ui", "### Workers", `team ${api.team} [api]`, `team ${w.ui.team} [ui]`, "owns src/api/**", "read-only src/shared/**", "stages:", "DEVELOPING", "verification: PASSED (1 required check(s), 0 failed, 0 finding(s))", "within the delegated scope, 1 commit(s)", "hand-off: 1 commit(s)", "integration: not yet", "verification: none recorded", "### Integrated verification and the lead's edit lock", "### Communication", "### Human approvals, Blueprint completion, pull request", "plan approve (current)", "Blueprint /complete: not started", "pull request: none yet"]) assert.ok(text.includes(must), `missing: ${must}\n${text}`);
    assert.doesNotMatch(text, /exactly[- ]once|guaranteed delivery/i);
    integrateChild(w.store, "T1", api.team); const after = ticketReportText(w.store, "T1"); assert.match(after, /integration: into the ticket branch [0-9a-f]+ -> [0-9a-f]+/); assert.match(after, /team \d+ \[api\][^\n]*INTEGRATED/);
    // JSON: the same facts, machine readable, the heads from Git
    const j = JSON.parse(ticketReportText(w.store, "T1", { json: true })); const lead = w.store.read().tasks[w.lead.id]!;
    assert.equal(j.ticketId, "ABC-123"); assert.equal(j.lead.team, "T1"); assert.equal(j.lead.head, git(lead.worktree, "rev-parse", "HEAD")); assert.equal(j.workers.length, 2);
    const jw = j.workers.find((x: any) => x.key === "api"); assert.equal(jw.state, "INTEGRATED"); assert.equal(jw.scope.ok, true); assert.equal(jw.integration.parentAfter, git(lead.worktree, "rev-parse", "HEAD")); assert.equal(jw.head, git(w.api.worktree, "rev-parse", "HEAD"));
    assert.deepEqual(jw.ownership, ["src/api/**"]); assert.equal(j.plan.approved, true); assert.equal(j.completion.blueprint, "not started"); assert.equal(j.completion.prState, "none");
  } finally { reset(); }
});

test("scope is re-checked from Git when the report is written: a commit the worker added after hand-off, or uncommitted work, shows as a violation whatever the worker said", () => {
  try {
    const w = live(); w.work("api", { "src/api/a.ts": "1" });
    assert.equal(collectTicketReport(w.store, w.store.read().tasks[w.lead.id]!).workers.find((x) => x.key === "api")!.scope.ok, true);
    commitIn(w.api.worktree, "src/ui/stolen.ts", "outside the delegation");                              // a shell the guard did not see
    const r = collectTicketReport(w.store, w.store.read().tasks[w.lead.id]!); const a = r.workers.find((x) => x.key === "api")!;
    assert.equal(a.scope.ok, false); assert.ok(a.scope.violations.some((v) => /src\/ui\/stolen\.ts/.test(v)), a.scope.violations.join("|")); assert.match(ticketReportText(w.store, "T1"), /VIOLATIONS[\s\S]*src\/ui\/stolen\.ts/);
    mkdirSync(join(w.ui.worktree, "src/ui"), { recursive: true }); writeFileSync(join(w.ui.worktree, "src/api-leak.ts"), "x");
    assert.equal(collectTicketReport(w.store, w.store.read().tasks[w.lead.id]!).workers.find((x) => x.key === "ui")!.scope.ok, false, "an uncommitted file outside the area counts too");
  } finally { reset(); }
});

test("the lead's lock violations, stale integrated verification and a missing approval are all in the report; mail text and other tickets' data are not", () => {
  try {
    const w = live(); const MARK = "ZZ-SECRET-MARKER-9f3a"; sendMail(w.store, w.api.worktree, { to: `team${w.ui.team}`, kind: "blocker", body: `please do not leak ${MARK}` });
    commitIn(w.lead.worktree, "src/ui/lead.ts", "x");
    const text = ticketReportText(w.store, "T1"); assert.match(text, /violations found in Git: commit [0-9a-f]+: src\/ui\/lead\.ts/); assert.ok(!text.includes(MARK)); assert.ok(!ticketReportText(w.store, "T1", { json: true }).includes(MARK), "message bodies are never reproduced");
    assert.match(text, /mail sent \d+, received \d+, unread \d+/, "only counts");
    const r = collectTicketReport(w.store, w.store.read().tasks[w.lead.id]!); assert.equal(r.integrated.lockViolations.length, 1); assert.equal(r.integrated.lockedAreas, 2);
    assert.match(ticketReportText(w.store, "T9"), /not a ticket lead/); assert.match(ticketReportText(w.store, "team1"), /not a ticket lead/);
  } finally { reset(); }
});

test("the worker report: one worker's stages, checks, scope, sessions and mail counts; by team number, key or task id; an unknown worker lists the real ones", () => {
  try {
    const w = live(); w.work("api", { "src/api/a.ts": "1" });
    for (const id of [`team${w.api.team}`, w.api.team, "api", w.api.id]) { const t = ticketReportText(w.store, "T1", { worker: id }); assert.match(t, /# Worker report: team \d+ \[api\] of ticket ABC-123/, id); assert.match(t, /check \[passed\] \(required\) unit tests/); assert.match(t, /scope check/); assert.doesNotMatch(t, /\[ui\]/); }
    const j = JSON.parse(ticketReportText(w.store, "T1", { worker: "api", json: true })); assert.equal(j.worker.key, "api"); assert.equal(j.worker.verification.passed, true); assert.equal(j.worker.verification.checks[0].name, "unit tests");
    assert.match(ticketReportText(w.store, "T1", { worker: "nope" }), /has no worker 'nope'\. Workers: team\d+ \[api\], team\d+ \[ui\]/);
  } finally { reset(); }
});

test("the lead's FINAL report (report-prepare) carries the 'Collaborative ticket' section built from the same facts as the ticket report", () => {
  try {
    const w = live({ independent: 1 }); w.work("api", { "src/api/a.ts": "1" }); w.work("ui", { "src/ui/u.ts": "1" });
    integrateChild(w.store, "T1", w.api.team); syncChild(w.store, w.ui.team); w.verified(w.ui.team); handoffChild(w.store, w.ui.team); integrateChild(w.store, "T1", w.ui.team);
    advance(w.store, "T1", "VERIFYING"); w.verified("T1"); const lead = w.store.read().tasks[w.lead.id]!;
    writeFileSync(join(lead.runDir, "body.md"), "Adds the checkout form.\n"); const r = reportPrepare(w.store, "T1", { title: "Add the checkout form", bodyFile: join(lead.runDir, "body.md") });
    const text = readFileSync(r.reportFile, "utf8");
    assert.match(text, /## Collaborative ticket/); assert.match(text, /### Workers[\s\S]*\[api\][\s\S]*\[ui\]/); assert.match(text, /Blueprint \/complete:/); assert.match(text, /### Human approvals, Blueprint completion, pull request/);
    assert.ok(text.includes(collectTicketReport(w.store, w.store.read().tasks[w.lead.id]!).workers[0]!.branch), "the section names the workers' real branches");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ who may ask
test("the shell guard: the lead and the developer may run report/metrics for a ticket and print the lead's restart command; workers and independent teams may not", () => {
  try {
    const w = live({ independent: 1 }); const ind = w.independent[0]!; const root = w.f.work;
    for (const c of ["esspi report T1", "esspi report T1 --json", "esspi report T1 --worker api", "esspi metrics T1", "esspi ticket lead-command T1"]) {
      assert.equal(sh(w.lead.worktree, c), "allow", `lead: ${c}`); assert.equal(sh(root, c), "allow", `developer: ${c}`);
      assert.equal(sh(w.api.worktree, c), "deny", `worker: ${c}`); assert.equal(sh(ind.worktree, c), "deny", `independent team: ${c}`);
    }
    // unchanged for everyone else's own things
    assert.equal(sh(ind.worktree, "esspi metrics team" + ind.team), "allow"); assert.equal(sh(ind.worktree, "esspi report team" + ind.team), "allow"); assert.equal(sh(w.api.worktree, "esspi ticket status"), "allow");
    assert.equal(sh(w.lead.worktree, "esspi ticket lead-command T9"), "deny", "another ticket's lead is not this lead");
  } finally { reset(); }
});
