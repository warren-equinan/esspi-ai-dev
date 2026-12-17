// Beta.14 Phase 7, scenarios A and D: independent teams on their own, and independent teams working at the same time as a collaborative ticket. SIMULATED: models, hosts and Blueprint's
// /complete (the engine's own completion steps run and the files a correct /complete leaves are written). Real: Git, state, hooks, guard, monitor, provider code paths of the fake hosts.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { advance, publish, reportPrepare, startTeam, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { computeMetrics } from "../plugins/esspi-ai-dev/engine/metrics.ts";
import { computeTicketMetrics } from "../plugins/esspi-ai-dev/engine/ticketmetrics.ts";
import { approvePlan, commitsNamed, finish, mergeOnHost, PASS, task, teams, toApproval } from "./completion-world.ts";
import { completeOnce, humanApprove, integrateAll, scene, startSessions, startWork, TWO } from "./e2e-world.ts";
import { sh } from "./helpers.ts";
import { join } from "node:path";
import { parentLockViolations } from "../plugins/esspi-ai-dev/engine/parentlock.ts";
import { refused, reset } from "./ticket-helpers.ts";

const heads = (f: { work: string }): string[] => sh(f.work, "ls-remote", "--heads", "origin").split("\n").filter(Boolean).map((l) => l.split("\t")[1]!.replace("refs/heads/", "")).filter((b) => b !== "main");

// ------------------------------------------------------------------------------------------------------------------ A. independent development
for (const kind of ["github", "bitbucket"] as const) {
  test(`A. ${kind}: two independent teams develop side by side, each with its own approvals, its own Blueprint completion and its own PR; no ticket state ever appears`, () => {
    try {
      const { h, xs } = teams(2, kind); const [a, b] = xs as [typeof xs[0], typeof xs[0]];
      assert.equal(h.store.read().schema, 1, "ticket mode is never switched on by independent teams"); assert.equal(h.store.read().launches, undefined); assert.equal(h.store.read().mailbox, undefined);
      assert.deepEqual([task(h, a!).state, task(h, b!).state], ["COMPLETING", "COMPLETING"]);
      const ta = finish(h, a!), tb = finish(h, b!); assert.notEqual(ta, tb, "each team has its own completion claim");
      const pa = publish(h.store, a!.team), pb = publish(h.store, b!.team); assert.notEqual(pa.pr.number, pb.pr.number); assert.equal(h.prov.created.length, 2, "one PR each");
      assert.deepEqual(heads(h.f).sort(), [task(h, a!).branch, task(h, b!).branch].sort());
      assert.equal(commitsNamed(task(h, a!).worktree, /^feat: /), 1); assert.equal(commitsNamed(task(h, b!).worktree, /^feat: /), 1);
      assert.equal(h.store.read().approvals.filter((x) => x.decision === "approve").length, 4, "a plan and a PR approval per team, typed by a person");
      mergeOnHost(h, a!); const pr = task(h, a!).pr!; h.prov.prs.set(pr.number!, { number: pr.number!, url: pr.url!, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" });   // a human merges team a's PR (b's would now conflict on the shared build plan, which is the Beta.13 conflict machinery, not tested here)
      tick(h.store, { force: true }); assert.deepEqual([task(h, a!).state, task(h, b!).state], ["COMPLETED", "WAITING_CI"], "one merge completes one team and leaves the other waiting");
      assert.equal(h.store.read().schema, 1); assert.equal(typeof computeMetrics(h.store, task(h, a!), new Date().toISOString()).tokens, "object", "an independent team's metrics are the Beta.13 ones");
    } finally { reset(); }
  });
}

// ------------------------------------------------------------------------------------------------------------------ D. mixed development
test("D. an independent team and a collaborative ticket run at the same time: the team completes, publishes and is merged while workers are still developing; nothing crosses; the ticket then follows the moved target by the ordinary flow", () => {
  try {
    const sc = scene("github", { proposal: TWO, independent: ["Dark mode"] }); const { h, store, f } = sc; const x1 = sc.ind[0]!; const lead = sc.lead;
    assert.ok(approvePlan(h, x1).ok); startWork(sc); startSessions(sc);
    const workerStates = () => sc.kids().map((c) => c.state); assert.deepEqual(workerStates(), ["DEVELOPING", "DEVELOPING"]);
    // the independent team goes the whole way, including its OWN Blueprint completion and PR, while the workers are active
    toApproval(h, x1); finish(h, x1); const p1 = publish(store, x1.team); assert.equal(p1.created, true);
    assert.deepEqual(heads(f), [task(h, x1).branch], "only the independent team's branch is published; no worker branch, no ticket branch");
    assert.deepEqual(workerStates(), ["DEVELOPING", "DEVELOPING"], "the workers were not disturbed"); assert.equal(store.read().delegations!.filter((d) => d.status === "active").length, 2, "and their authority is intact");
    assert.equal(lead().state, "DEVELOPING"); assert.equal(sc.kids().every((c) => store.read().launches![c.id]!.current.status === "confirmed"), true);
    mergeOnHost(h, x1); const pr1 = task(h, x1).pr!; sc.prov.prs.set(pr1.number!, { number: pr1.number!, url: pr1.url!, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" });
    tick(store, { force: true }); assert.equal(task(h, x1).state, "COMPLETED");
    assert.equal(lead().sync.state, "STALE", "the merge moved the target: the ticket's own sync state says so"); assert.deepEqual(sc.kids().map((c) => c.sync.state), ["UP_TO_DATE", "UP_TO_DATE"], "a worker is never judged against the target, only against the ticket branch");
    assert.equal(syncTask(store, "T1").result, "DEFERRED", "the lead is not synced under its workers' feet");
    // no cross-ticket state: approvals belong to exactly one task each, and the team's slot is free while the workers' slots are not
    for (const a of store.read().approvals) assert.ok([x1.t.id, lead().id].includes(a.taskId), `approval ${a.type} belongs to a task of this scene`);
    assert.equal(store.read().approvals.filter((a) => a.taskId === x1.t.id && a.type === "plan").length, 1); assert.equal(store.read().approvals.filter((a) => a.taskId === lead().id && a.type === "plan").length, 1);
    const next = startTeam(store, { team: "1", title: "Next independent" }); assert.equal(next.team, "1", "the freed independent slot is reusable"); refused(() => startTeam(store, { team: sc.kids()[0]!.team, title: "Squatter" }), "TEAM_BUSY");
    // the ticket finishes: integration, verification, then the ordinary sync at the safe checkpoint, a fresh verification and report, ONE approval, ONE /complete, ONE PR
    integrateAll(sc, ["api", "ui"]); advance(store, "T1", "VERIFYING"); assert.equal(verifyRecord(store, "T1", PASS).next, "PREPARING_FINAL_REPORT");
    assert.equal(syncTask(store, "T1").result, "SYNCED", "at the safe checkpoint the moved target is merged into the ticket branch"); assert.deepEqual(parentLockViolations(store.read(), lead()), [], "an authorised sync is not the lead's edit of a worker's area");
    assert.equal(lead().state, "VERIFYING", "the merged target is new code: the earlier verification no longer matches, so the whole ticket is verified again"); assert.equal(verifyRecord(store, "T1", PASS).next, "PREPARING_FINAL_REPORT");
    const body = join(lead().runDir, "body.md"); writeFileSync(body, "Adds the checkout form.\n"); reportPrepare(store, "T1", { title: "Add the checkout form", bodyFile: body }); humanApprove(sc, "T1", "pr"); assert.equal(lead().state, "COMPLETING");
    completeOnce(sc); assert.equal(commitsNamed(lead().worktree, /^feat: /), 1, "one Blueprint completion for the ticket (and one, separately, for the independent team)"); assert.equal(commitsNamed(task(h, x1).worktree, /^feat: /), 1);
    const p2 = publish(store, "T1"); assert.equal(p2.created, true); assert.equal(sc.prov.created.length, 2, "two PRs in all: the team's and the ticket's"); assert.deepEqual(heads(f).sort(), [task(h, x1).branch, lead().branch].sort());
    assert.equal(sc.prov.created[1]!.head, lead().branch); assert.notEqual(task(h, x1).pr!.number, lead().pr!.number);
    // each task's approvals belong to it alone, and the ticket's metrics count only the ticket's own workers
    const mt = computeTicketMetrics(store, lead()); assert.equal(mt.workers.assigned, 2); assert.equal(mt.integration.integrations, 2);
  } finally { reset(); }
});
