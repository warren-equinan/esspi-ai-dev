// Beta.14 Phase 7: the Phase 6 report and metrics, validated on the COMPLETE simulated lifecycle (a real ticket run through resume, mail, a refused integration, /complete, publishing and a
// recognised merge) with the recorded timelines then set to exact minutes, so the durations that must stay apart are exact numbers: the total elapsed time of the ticket, the active worker
// wall-clock time (the UNION of the workers' intervals), the cumulative worker time (their SUM), and planning, approval waiting, dependency waiting, integration and external waiting.
// Nothing here measures a model: tokens are n/a unless a transcript is linked, and nothing estimates savings.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { issueSpec, confirmSession, reportLaunch, requestLaunch, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { armWaiter, confirmWake, sendMail, waitStep } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { sessionIn, proposal, refused, reset } from "./ticket-helpers.ts";
import { setPlatformOverride } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { integrateChild, syncChild, handoffChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { computeTicketMetrics, formatTicketMetrics } from "../plugins/esspi-ai-dev/engine/ticketmetrics.ts";
import { ticketReportText } from "../plugins/esspi-ai-dev/engine/ticketreport.ts";
import { computeMetrics } from "../plugins/esspi-ai-dev/engine/metrics.ts";
import type { State, TaskState } from "../plugins/esspi-ai-dev/engine/types.ts";
import { completeOnce, fakeClaude, FILES, integrateAll, publish, scene, startSessions, startWork, toPrApproval, TWO, type Scene } from "./e2e-world.ts";
import { sec } from "./mail-helpers.ts";

const T0 = Date.parse("2026-12-17T00:00:00.000Z"); const min = (n: number): number => T0 + n * 60_000; const iso = (n: number): string => new Date(min(n)).toISOString();
type Step = [TaskState, number];
function timeline(sc: Scene, id: string, steps: Step[], end?: number): void {
  sc.store.mutate((s: State) => { const t = s.tasks[id]!; t.history = steps.map(([state, m]) => ({ state, at: iso(m) })); t.state = steps[steps.length - 1]![0]; t.createdAt = iso(steps[0]![1]); t.updatedAt = iso(end ?? steps[steps.length - 1]![1]); });
}
const near = (a: number, b: number, why: string): void => assert.ok(Math.abs(a - b) < 0.5, `${why}: ${a} vs ${b}`);
const metrics = (sc: Scene, at = iso(300)) => computeTicketMetrics(sc.store, sc.lead(), at);

test("the whole simulated lifecycle, then exact minutes: total elapsed, union of worker intervals, cumulative worker time, planning, approval waiting, external waiting and integration are all different numbers", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store, f } = sc; startWork(sc); startSessions(sc); const api = () => sc.child("api"), ui = () => sc.child("ui");
    // an interruption and a resume of the api worker's session (real launch records)
    const tp = join(f.root, "api.jsonl"); writeFileSync(tp, "{}\n"); confirmSession(store, api().id, store.read().launches![api().id]!.current.sessionId, tp); setPlatformOverride(sessionIn(f.work));
    const r = requestLaunch(store, api().id); assert.equal(r.mode, "resume"); const spec = issueSpec(store, store.read().launches![api().id]!.current.requestId, { claudePath: fakeClaude(f.root) }); reportLaunch(store, spec.requestId, "ok"); ticketSessionStart(store, api().worktree, { session_id: spec.sessionId, transcript_path: tp });
    // one automatic wake-up of the ui worker, one message held back by the rate limit
    const to = `team${ui().team}`; const tok = armWaiter(store, ui().id, "sess", sec(3600)); const now = Date.now();
    sendMail(store, api().worktree, { to, kind: "blocker", body: "first blocker" }); const st = waitStep(store, ui().id, tok, now); assert.equal(st.kind, "deliver"); if (st.kind === "deliver") confirmWake(store, ui().id, st.token);
    sendMail(store, api().worktree, { to, kind: "blocker", body: "second blocker, inside the interval" }); assert.equal(waitStep(store, ui().id, tok, now + sec(10)).kind, "wait");
    // integration with one refused-then-repeated step (the ticket branch moved under ui)
    sc.work("api", FILES.api!); sc.work("ui", FILES.ui!); integrateChild(store, "T1", api().team); refused(() => integrateChild(store, "T1", ui().team), "NEEDS_SYNC");
    syncChild(store, ui().team); sc.verified(ui().team); handoffChild(store, ui().team); integrateChild(store, "T1", ui().team);
    toPrApproval(sc); completeOnce(sc); publish(store, "T1"); const pr = sc.lead().pr!;
    sc.prov.prs.set(pr.number!, { number: pr.number!, url: pr.url!, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" } as never); tick(store, { force: true }); assert.equal(sc.lead().state, "COMPLETED");
    // counts that come from what really happened
    const live = metrics(sc, new Date().toISOString());
    assert.equal(live.workers.assigned, 2); assert.equal(live.workers.integrated, 2); assert.equal(live.sessions.resumes, 1, "one resume of the interrupted worker"); assert.ok(live.sessions.starts >= 2);
    assert.equal(live.messages.automaticWakeUps, 1); assert.equal(live.messages.rateLimitedWakeUps, 1); assert.equal(live.integration.integrations, 2); assert.equal(live.integration.refusedByCode.NEEDS_SYNC, 1); assert.ok(live.integration.retries >= 1);
    assert.equal(live.finished, true); assert.equal(live.outcome.leadState, "COMPLETED"); assert.equal(live.outcome.pullRequest?.number, pr.number, "the one PR, and its outcome"); assert.equal(sc.prov.created.length, 1);
    // exact minutes now: total 200; planning 5; approval waiting 10 (plan) + 5 (PR creation); workers overlap 20..46 (api 16..46, ui 20..70)
    timeline(sc, sc.lead().id, [["INITIALIZING", 0], ["PLANNING", 0], ["WAITING_PLAN_APPROVAL", 5], ["DEVELOPING", 15], ["VERIFYING", 80], ["PREPARING_FINAL_REPORT", 90], ["WAITING_PR_CREATION_APPROVAL", 95], ["COMPLETING", 100], ["PUBLISHING", 110], ["WAITING_CI", 115], ["COMPLETED", 200]], 200);
    timeline(sc, api().id, [["INITIALIZING", 15], ["DEVELOPING", 16], ["VERIFYING", 46], ["DONE_CHILD", 50], ["INTEGRATED", 55]]);
    timeline(sc, ui().id, [["INITIALIZING", 15], ["DEVELOPING", 20], ["VERIFYING", 70], ["DONE_CHILD", 72], ["INTEGRATED", 75]]);
    const m = metrics(sc, iso(200));
    near(m.wallClock.totalSeconds, 200 * 60, "TOTAL ticket elapsed duration (start to end of the ticket)"); near(m.wallClock.workerExecutionSeconds, 54 * 60, "ACTIVE worker wall-clock: the union of 16..46 and 20..70");
    near(m.cumulative.workerExecutionSeconds, 80 * 60, "CUMULATIVE worker execution: 30 + 50"); near(m.wallClock.planningSeconds, 5 * 60, "planning"); near(m.wallClock.humanApprovalWaitSeconds, 15 * 60, "approval waiting: plan 5..15 and PR creation 95..100");
    near(m.wallClock.externalWaitSeconds, 85 * 60, "external waiting (CI / review / merge)"); near(m.wallClock.handoffToIntegratedSeconds, 8 * 60, "hand-off to integrated: 50..55 and 72..75"); near(m.wallClock.integratedVerificationSeconds, 10 * 60, "the lead's verification of the integrated whole: 80..90");
    for (const [a, b, what] of [[m.wallClock.totalSeconds, m.wallClock.workerExecutionSeconds, "total vs union"], [m.wallClock.workerExecutionSeconds, m.cumulative.workerExecutionSeconds, "union vs cumulative"], [m.wallClock.totalSeconds, m.cumulative.workerExecutionSeconds, "total vs cumulative"]] as const) assert.notEqual(a, b, `${what} are different numbers`);
    assert.ok(m.cumulative.workerExecutionSeconds > m.wallClock.workerExecutionSeconds, "parallel work: the sum is more than the clock"); near(m.cumulative.parallelism!, 80 / 54, "parallelism = cumulative / union");
    assert.ok(m.wallClock.workerExecutionSeconds < m.wallClock.totalSeconds / 3, "the union of the worker intervals is NOT the ticket's duration"); assert.equal(m.workers.maxConcurrent, 2);
    // the text keeps the two meanings apart in words, says tokens are not measured, and invents no benefit
    const text = formatTicketMetrics(m); assert.match(text, /WALL CLOCK[^\n]*union of their intervals/); assert.match(text, /CUMULATIVE[^\n]*never in here/); assert.match(text, /tokens: n\/a/); assert.match(text, /cost: n\/a \(not estimated\)/);
    assert.doesNotMatch(text, /saved \d|you saved|hours saved|% faster|equivalent to \d/i); assert.equal(m.tokens.measured, false); assert.equal(m.tokens.total, null);
    // the report of the same ticket tells the same facts, from the engine and Git
    const rep = ticketReportText(store, "T1"); assert.match(rep, /# Ticket report: ABC-123/); assert.match(rep, /team \d+ \[api\][^\n]*INTEGRATED/); assert.match(rep, /team \d+ \[ui\][^\n]*INTEGRATED/);
    const json = JSON.parse(ticketReportText(store, "T1", { json: true })); assert.equal(JSON.stringify(json).includes("first blocker"), false, "mail text is not copied into the report");
    // reading changes nothing and is the same twice
    const rev = store.read().rev; assert.equal(JSON.stringify(metrics(sc, iso(200))), JSON.stringify(m)); ticketReportText(store, "T1"); assert.equal(store.read().rev, rev);
  } finally { reset(); }
});

test("dependency waiting is its own figure: a worker that waits for another is not 'executing', and the ticket's independent teams keep the Beta.13 metrics untouched", () => {
  try {
    const sc = scene("github", { proposal: proposal({ dependsOn: ["api"] }), independent: ["Dark mode"] }); const { store } = sc; startWork(sc); startSessions(sc); const api = () => sc.child("api"), ui = () => sc.child("ui");
    assert.equal(ui().state, "INITIALIZING", "ui waits for api"); const team = sc.ind[0]!; const before = JSON.stringify(computeMetrics(store, store.read().tasks[team.t.id]!, iso(5)));
    integrateAll(sc, ["api", "ui"]);
    timeline(sc, sc.lead().id, [["INITIALIZING", 0], ["PLANNING", 0], ["WAITING_PLAN_APPROVAL", 5], ["DEVELOPING", 15], ["VERIFYING", 90]]);
    timeline(sc, api().id, [["INITIALIZING", 15], ["DEVELOPING", 16], ["VERIFYING", 46], ["DONE_CHILD", 50], ["INTEGRATED", 55]]);
    timeline(sc, ui().id, [["INITIALIZING", 15], ["DEVELOPING", 56], ["VERIFYING", 70], ["DONE_CHILD", 72], ["INTEGRATED", 80]]);
    const m = metrics(sc, iso(100)); const u = m.workers.perWorker.find((x) => x.key === "ui")!, a = m.workers.perWorker.find((x) => x.key === "api")!;
    near(u.dependencyWaitSeconds, 41 * 60, "ui waited for api from 15 to 56"); near(a.dependencyWaitSeconds, 0, "api depends on nothing"); near(a.startupSeconds, 60, "api only started up");
    near(m.cumulative.dependencyWaitSeconds, 41 * 60, "the cumulative figure counts only real dependency waiting"); near(m.wallClock.workerExecutionSeconds, 44 * 60, "30 + 14: no overlap, so union and sum agree and parallelism is 1"); near(m.cumulative.parallelism!, 1, "no parallel gain, and it says so");
    near(m.wallClock.totalSeconds, 100 * 60, "the total is still the whole ticket"); assert.equal(JSON.stringify(computeMetrics(store, store.read().tasks[team.t.id]!, iso(5))), before, "the independent team's metrics are what they were");
  } finally { reset(); }
});
