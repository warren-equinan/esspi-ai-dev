// Beta.14 Phase 7: the whole collaborative-ticket lifecycle, end to end, on real Git repositories with the real engine, real state files, the real hook entry point for typed approvals and the
// Beta.13 fake hosting providers. SIMULATED: the models (the test performs what the agents are told to do), the host (a fake provider), Blueprint's /complete (the engine's own steps are run
// and the files a correct /complete leaves are written; this does NOT show that the real Blueprint /complete works on an integrated ticket branch, which stays a live-validation item).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hashOf } from "../plugins/esspi-ai-dev/engine/delegation.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { ackMail, inboxText, sendMail } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { collectTicketReport, ticketReportText } from "../plugins/esspi-ai-dev/engine/ticketreport.ts";
import { computeTicketMetrics, formatTicketMetrics } from "../plugins/esspi-ai-dev/engine/ticketmetrics.ts";
import { activateTicket, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { mergeOnHost, specFile, task, commitsNamed, PLAN } from "./completion-world.ts";
import { completeOnce, develop, humanApprove, integrateAll, publish, scene, startSessions, startWork, THREE, toPrApproval, TWO, FILES } from "./e2e-world.ts";
import { sh } from "./helpers.ts";
import { reset } from "./ticket-helpers.ts";

const heads = (f: { work: string }): string[] => sh(f.work, "ls-remote", "--heads", "origin").split("\n").filter(Boolean).map((l) => l.split("\t")[1]!.replace("refs/heads/", ""));

for (const kind of ["github", "bitbucket"] as const) {
  test(`${kind} (simulated provider): a two-worker ticket from the ticket file to a merged PR, in the 22 steps of the plan`, () => {
    try {
      const sc = scene(kind, { proposal: TWO }); const { store, f, h } = sc; const lead = sc.lead;
      // 1-3. started from a ticket file; analysed; ONE parent Blueprint specification; a delegation proposal beside it
      assert.equal(lead().team, "T1"); assert.equal(lead().ticket!.role, "parent"); assert.equal(lead().ticket!.ticketId, "ABC-123"); assert.match(readFileSync(lead().ticket!.ticketFile!, "utf8"), /checkout form/);
      assert.equal(readFileSync(specFile(lead().worktree), "utf8"), sc.spec, "ONE specification, in the parent's worktree");
      // 4-5. the proposal hash is bound to the plan; ONE consolidated human approval, typed through the real hook
      sc.submit(); assert.ok(readFileSync(lead().plan!.file, "utf8").includes(`Delegation proposal (sha256): ${hashOf(TWO)}`));
      assert.equal(lead().state, "WAITING_PLAN_APPROVAL"); assert.equal((store.read().delegations ?? []).length, 0, "no authority exists before the approval"); assert.equal(sc.kids().length, 0, "and no worker");
      humanApprove(sc, "T1", "plan");
      const approvals = store.read().approvals.filter((a) => a.taskId === lead().id);
      assert.equal(approvals.filter((a) => a.type === "plan" && a.decision === "approve").length, 1, "ONE consolidated approval for the whole ticket"); assert.equal(approvals.some((a) => /^engine:/.test(a.approver)), false, "a person approved it, not the engine");
      assert.equal(lead().state, "DEVELOPING");
      // 6-8. slots, isolated branches and worktrees, engine-signed delegations (each bound to the approved plan)
      assert.equal(sc.kids().length, 0, "nothing exists until activation"); const r = activateTicket(store, "T1");
      assert.deepEqual(r.children.map((c: { team: string }) => c.team), ["1", "2"]); const kids = sc.kids();
      for (const c of kids) { assert.match(c.branch, /^worker\/abc-123\/team\d-/); assert.notEqual(c.branch, lead().branch); assert.equal(sh(c.worktree, "rev-parse", "--abbrev-ref", "HEAD"), c.branch); assert.notEqual(c.worktree, lead().worktree); }
      const d = store.read().delegations!.filter((x) => x.status === "active"); assert.equal(d.length, 2); assert.ok(d.every((x) => x.parentPlanHash === lead().plan!.hash && x.proposalHash === hashOf(TWO)), "bound to the approved plan and split");
      // 9-10. authorised interactive launch requests, then each worker's brief at its SessionStart
      assert.deepEqual(Object.values(store.read().launches!).map((l) => l.current.status), ["requested", "requested"]);
      const briefs = startSessions(sc); assert.deepEqual(Object.keys(briefs).sort(), ["api", "ui"]);
      assert.match(briefs.api!, /ESSPI TICKET WORKER BRIEF[\s\S]*MAY change only these paths:\n  - src\/api\/\*\*/); assert.match(briefs.ui!, /src\/ui\/\*\*[\s\S]*tests\/ui\/\*\*/); assert.doesNotMatch(briefs.api!, /checkout form/, "no ticket text in a brief");
      assert.deepEqual(Object.values(store.read().launches!).map((l) => l.current.status), ["confirmed", "confirmed"]);
      // 11-12. simulated development and verification; a ticket-scoped mailbox message and its acknowledgement
      const api = sc.child("api"), ui = sc.child("ui");
      const m = sendMail(store, api.worktree, { to: `team${ui.team}`, kind: "contract", body: "The endpoint returns {ok:boolean}." }); assert.ok(m.id);
      assert.match(inboxText(store, ui.worktree), /returns \{ok:boolean\}/); ackMail(store, ui.worktree, [m.id]);
      develop(sc, "api"); develop(sc, "ui");
      // 13-14. hand-off, and the scope judged from real Git
      for (const c of sc.kids()) { assert.equal(c.state, "DONE_CHILD"); assert.equal(c.ticket!.verifiedHead, sh(c.worktree, "rev-parse", "HEAD")); }
      const rep = collectTicketReport(store, lead()); assert.ok(rep.workers.every((w) => w.scope.checked && w.scope.ok === true && w.handoff), "scope re-checked from Git for both workers");
      assert.ok((store.read().mailbox!.messages).some((x) => x.to.taskId === lead().id && x.kind === "handoff-notice"), "the engine told the lead; nobody polled");
      // 15-16. integrate verified commits in order; integrated verification of the whole
      integrateAll(sc, ["api", "ui"]); assert.deepEqual(sc.kids().map((c) => c.state), ["INTEGRATED", "INTEGRATED"]); assert.equal(lead().ticket!.integrations!.length, 2);
      assert.deepEqual(store.read().delegations!.filter((x) => x.status === "active"), [], "an integrated worker's authority ended");
      // 17-18. the final report, and the developer's typed PR Creation Approval
      const rp = toPrApproval(sc); assert.match(readFileSync(lead().report!.file, "utf8"), /## Collaborative ticket[\s\S]*### Workers[\s\S]*\[api\][\s\S]*\[ui\]/); assert.ok(rp.hash);
      assert.equal(lead().plan!.preview?.required, false, "this fixture has no dev command, so no preview is required (a required preview is exercised in its own test)");
      assert.equal(store.read().approvals.filter((a) => a.taskId === lead().id && a.type === "pr" && a.decision === "approve").length, 1);
      // 19. Blueprint's /complete (SIMULATED) exactly once: one work commit, one archive, one checked item
      assert.equal(heads(f).filter((x) => /^worker\//.test(x)).length, 0, "nothing was pushed before the approval and the publish");
      completeOnce(sc); const wt = lead().worktree;
      assert.equal(commitsNamed(wt, /^feat: /), 1, "one /complete work commit for the whole ticket"); assert.equal(readdirSync(join(wt, "blueprint", "history", "features")).length, 1, "one archive");
      assert.equal(readFileSync(join(wt, PLAN), "utf8").split("\n").filter((l) => /^- \[x\] \d+\. \*\*/.test(l)).length, 2, "the shipped item and exactly one new checked item");
      assert.equal(lead().completion!.state, "validated");
      // 20. publish: ONE parent branch, ONE PR; the workers' branches stay local; the target is untouched; a second publish adds nothing
      const mainBefore = sh(f.work, "rev-parse", "origin/main");
      const out = publish(store, "T1"); assert.equal(out.created, true); assert.equal(sc.prov.created.length, 1); assert.equal(sc.prov.created[0]!.head, lead().branch); assert.equal(lead().state, "WAITING_CI");
      assert.deepEqual(heads(f).filter((x) => x !== "main"), [lead().branch], "only the parent branch is on the remote"); for (const c of sc.kids()) assert.equal(sh(f.work, "ls-remote", "--heads", "origin", c.branch), "", `${c.branch} stays local`);
      assert.equal(sh(f.work, "ls-remote", "origin", "refs/heads/main").split("\t")[0], mainBefore, "ESSPI merged nothing into the target");
      assert.throws(() => publish(store, "T1"), /PR Creation Approval first/, "a second publish is refused, not repeated"); assert.equal(sc.prov.created.length, 1, "no second PR");
      // 21. the monitor follows the PR and recognises the human merge
      tick(store, { force: true }); assert.equal(lead().state, "WAITING_CI", "an open PR is not a merge");
      mergeOnHost(h, sc.x); const pr = lead().pr!; sc.prov.prs.set(pr.number!, { number: pr.number!, url: pr.url!, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" });
      tick(store, { force: true }); assert.equal(lead().state, "COMPLETED");
      // 22. history, report and metrics survive
      const text = ticketReportText(store, "T1"); assert.match(text, /Blueprint \/complete: [^\n]*validated|Blueprint \/complete: [^\n]*COMPLETED|Blueprint \/complete: [^\n]*done/i); assert.match(text, /pull request: #\d+ MERGED/);
      const mt = computeTicketMetrics(store, lead()); assert.equal(mt.finished, true); assert.equal(mt.outcome.pullRequest?.state, "MERGED"); assert.equal(mt.workers.integrated, 2); assert.ok(formatTicketMetrics(mt).includes("pull request #"));
      assert.match(ticketStatusText(store, "T1"), /No open tickets/, "a finished ticket is no longer open; its report and metrics remain"); assert.ok((lead().history ?? []).some((s) => s.state === "COMPLETING") && lead().history!.at(-1)!.state === "COMPLETED");
      assert.equal(task(h, sc.x).id, lead().id);
    } finally { reset(); }
  });
}
void FILES; void THREE; void commitsNamed;
