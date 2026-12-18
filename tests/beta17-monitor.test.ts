// Beta.17 Phase 1: the Live Monitor is role-specific. A ticket worker shows only the stages a worker performs, a ticket lead the whole collaborative workflow, an independent team its
// unchanged team workflow. Every status is derived from recorded facts; nothing is "done" on the strength of a state name alone. Offline: real engine, real Git, no model.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, planSubmit, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { deriveStages, viewDirOf, type StageView, type StagesFile, type TicketCtx } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { handoffChild, integrateChild, startTicket, syncChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { layout } from "../plugins/esspi-ai-dev/statusline/esspi-statusline.mjs";
import { makeFixture } from "./helpers.ts";
import { live, PLAN_FILES, reset, ticket } from "./ticket-helpers.ts";

type W = ReturnType<typeof live>;
const stagesOf = (w: { store: W["store"] }, taskId: string): StagesFile => JSON.parse(readFileSync(join(viewDirOf(w.store.ctx.stateDir, taskId), "stages.json"), "utf8"));
const byId = (st: StageView[], id: string): StageView => st.find((s) => s.id === id)!;
const ids = (st: StageView[]): string[] => st.map((s) => s.id);
const WORKER_IDS = ["wDelegation", "dev", "verify", "handoff", "integration"];
const NOW = Date.parse("2026-12-09T10:03:28.000Z");
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

/** deriveStages for a worker or lead as writeStages would call it, from the live state (and an optional edit of the task, to test what a state name alone does NOT prove). */
function derive(w: W, taskId: string, edit: (t: Task) => void = () => {}): StageView[] {
  const s = JSON.parse(JSON.stringify(w.store.read())) as ReturnType<W["store"]["read"]>; const t = s.tasks[taskId]!; edit(t);
  const lead = t.ticket!.role === "parent" ? t : s.tasks[t.ticket!.parent!]!;
  const ctx: TicketCtx = { role: t.ticket!.role === "parent" ? "lead" : "worker", parent: lead, children: (lead.ticket!.children ?? []).map((id) => s.tasks[id]!), delegations: (s.delegations ?? []).filter((d) => d.parentTaskId === lead.id), hasProposal: true };
  return deriveStages(t, [], {}, new Date().toISOString(), undefined, ctx);
}

test("a worker shows ONLY worker stages, and each moves on recorded evidence: delegation, development, verification, hand-off, integration", () => {
  try {
    const w = live({ dependsOn: ["api"] });
    // the worker that can start: delegated, developing; the one that waits for it: delegated, development waiting for its dependency
    let api = stagesOf(w, w.api.id).stages; let ui = stagesOf(w, w.ui.id).stages;
    assert.deepEqual(ids(api), WORKER_IDS); assert.deepEqual(ids(ui), WORKER_IDS);
    for (const parentOnly of ["planApproval", "plan", "scout", "preview", "prApproval", "blueprint", "prCreate", "merge", "complete", "advanced"]) assert.ok(!ids(api).includes(parentOnly), `${parentOnly} is a lead stage`);
    assert.equal(byId(api, "wDelegation").status, "done"); assert.equal(byId(api, "dev").status, "running"); assert.equal(byId(api, "verify").status, "pending");
    assert.equal(byId(ui, "wDelegation").status, "done"); assert.equal(byId(ui, "dev").status, "pending"); assert.match(byId(ui, "dev").detail ?? "", /Waiting for api/);
    // verified but not yet handed off
    w.work("api", { "src/api/a.ts": "export const a = 1;\n" }, { handoff: false });
    api = stagesOf(w, w.api.id).stages;
    assert.equal(byId(api, "dev").status, "done"); assert.equal(byId(api, "verify").status, "running"); assert.equal(byId(api, "handoff").status, "running"); assert.match(byId(api, "handoff").detail ?? "", /Verified, handing off/);
    // handed off: verification and hand-off are done; integration waits for the lead (it is not an approval)
    handoffChild(w.store, w.api.team);
    api = stagesOf(w, w.api.id).stages;
    assert.deepEqual(api.map((s) => s.status), ["done", "done", "done", "done", "awaiting"], JSON.stringify(api.map((s) => [s.id, s.status, s.detail])));
    assert.match(byId(api, "handoff").detail ?? "", /Head [0-9a-f]{7}/); assert.equal(byId(api, "integration").detail, "Integrating automatically"); assert.equal(stagesOf(w, w.api.id).pending, undefined, "a worker never waits for the developer");
    // integrated: every stage is done, with the integration record as the evidence, and the dependent worker may start
    integrateChild(w.store, "T1", w.api.team);
    const fin = stagesOf(w, w.api.id);
    assert.deepEqual(fin.stages.map((s) => s.status), ["done", "done", "done", "done", "done"]); assert.equal(fin.state, "INTEGRATED"); assert.equal(fin.final?.ok, true); assert.match(fin.final?.text ?? "", /integrated/i);
    assert.ok(fin.stages.every((s) => s.status !== "pending"), "nothing is left showing Pending once the worker is integrated");
    ui = stagesOf(w, w.ui.id).stages; assert.equal(byId(ui, "dev").status, "running", "the dependent worker started when its dependency was integrated");
  } finally { reset(); }
});

test("EVIDENCE: a state name alone is never enough: INTEGRATED without the lead's integration record is not shown as integrated; a re-verify after a sync reopens verification and hand-off", () => {
  try {
    const w = live(); w.work("api", { "src/api/a.ts": "export const a = 1;\n" });
    const done = derive(w, w.api.id);
    assert.equal(byId(done, "integration").status, "awaiting");
    // INTEGRATED claimed with no record in the lead's ticket state: the integration stage is not done
    const forged = derive(w, w.api.id, (t) => { t.state = "INTEGRATED"; });
    assert.notEqual(byId(forged, "integration").status, "done"); assert.equal(byId(forged, "integration").detail, "No integration record");
    // a verification record that is missing is not "done" either
    const unverified = derive(w, w.api.id, (t) => { t.state = "INTEGRATED"; t.verification = undefined; t.ticket!.verifiedHead = undefined; });
    assert.notEqual(byId(unverified, "verify").status, "done"); assert.notEqual(byId(unverified, "handoff").status, "done");
    // after a sync the code changed: back to VERIFYING, the verified head cleared: verification runs again and the hand-off is open again
    const resync = derive(w, w.api.id, (t) => { t.state = "VERIFYING"; t.verification = undefined; t.ticket!.verifiedHead = undefined; });
    assert.equal(byId(resync, "verify").status, "running"); assert.equal(byId(resync, "verify").detail, "Re-verify after sync"); assert.equal(byId(resync, "handoff").status, "pending"); assert.equal(byId(resync, "integration").status, "pending");
  } finally { reset(); }
});

test("a paused or cancelled worker shows where it stopped, not Pending everywhere and not Done", () => {
  try {
    const w = live();
    const paused = derive(w, w.api.id, (t) => { t.resumeTo = "DEVELOPING"; t.state = "PAUSED"; });
    assert.equal(byId(paused, "dev").status, "interrupted"); assert.equal(byId(paused, "dev").detail, "Paused");
    const gone = derive(w, w.api.id, (t) => { t.state = "CANCELLED"; });
    assert.equal(byId(gone, "dev").status, "failed"); assert.equal(byId(gone, "dev").detail, "Cancelled");
  } finally { reset(); }
});

test("the lead shows the whole collaborative workflow and follows the workers: delegation, parallel development, hand-off and integration, then the lead's own stages", () => {
  try {
    const w = live();
    let lead = stagesOf(w, w.lead.id).stages;
    assert.deepEqual(ids(lead), ["scout", "plan", "planApproval", "delegate", "parallel", "integrate", "verify", "advanced", "preview", "prApproval", "blueprint", "prCreate", "merge", "complete"]);
    assert.equal(byId(lead, "plan").label, "Requirements & Planning"); assert.equal(byId(lead, "verify").label, "Final Verification");
    assert.equal(byId(lead, "planApproval").status, "done"); assert.equal(byId(lead, "delegate").status, "done"); assert.equal(byId(lead, "delegate").detail, "2 workers");
    assert.equal(byId(lead, "parallel").status, "running"); assert.equal(byId(lead, "parallel").detail, "0/2 handed off"); assert.equal(byId(lead, "integrate").status, "pending");
    w.work("api", { "src/api/a.ts": "export const a = 1;\n" });
    lead = stagesOf(w, w.lead.id).stages;
    assert.equal(byId(lead, "parallel").detail, "1/2 handed off"); assert.equal(byId(lead, "integrate").status, "running"); assert.equal(byId(lead, "integrate").detail, "0/2 integrated");
    w.work("ui", { "src/ui/u.ts": "export const u = 1;\n" }); integrateChild(w.store, "T1", w.api.team);
    syncChild(w.store, w.ui.team); w.verified(w.ui.team); handoffChild(w.store, w.ui.team); integrateChild(w.store, "T1", w.ui.team);
    lead = stagesOf(w, w.lead.id).stages;
    assert.equal(byId(lead, "parallel").status, "done"); assert.equal(byId(lead, "parallel").detail, "2/2 handed off"); assert.equal(byId(lead, "integrate").status, "done"); assert.equal(byId(lead, "integrate").detail, "2/2 integrated");
    assert.equal(byId(lead, "verify").status, "pending", "final verification of the integrated result has not run yet");
  } finally { reset(); }
});

test("the lead of a ticket with no split shows Worker Delegation as skipped (single worker) once the plan exists, and keeps its Development Agent stage", () => {
  try {
    const t = ticket(); const dir = t.lead.runDir;
    writeFileSync(join(dir, "plan.md"), "# Ticket plan\nOne small change, no split.\nSingle worker: one small change in one file; there is nothing independent to run in parallel.\nAcceptance: C1.\n"); planSubmit(t.store, t.lead.team, join(dir, "plan.md"), PLAN_FILES);
    const s = stagesOf(t, t.lead.id).stages;
    assert.deepEqual(ids(s).slice(0, 6), ["scout", "plan", "planApproval", "delegate", "dev", "verify"]);
    assert.equal(byId(s, "delegate").status, "skipped"); assert.equal(byId(s, "delegate").detail, "Single worker"); assert.ok(!ids(s).includes("parallel"));
    assert.equal(stagesOf(t, t.lead.id).pending?.label, "Plan Approval", "the genuine developer approval is still shown");
  } finally { reset(); }
});

test("AWAITING DEV APPROVAL stays on the lead (the plan, the PR) and never appears on a worker", () => {
  try {
    const t = ticket(); t.submit();
    assert.equal(stagesOf(t, t.lead.id).pending?.label, "Plan Approval"); assert.equal(byId(stagesOf(t, t.lead.id).stages, "planApproval").status, "awaiting");
    t.approve();
    const w = live();
    assert.equal(stagesOf(w, w.lead.id).pending, undefined, "no approval is owed while the workers develop");
    for (const k of [w.api, w.ui]) { const v = stagesOf(w, k.id); assert.equal(v.pending, undefined); assert.ok(!v.stages.some((s) => s.status === "awaiting"), "a worker awaits no developer"); }
  } finally { reset(); }
});

test("independent teams are unchanged: the same stages as before, no ticket stage or relabel, whatever tickets run beside them", () => {
  try {
    const f = makeFixture(); const store = openStore(f.work); const team = startTeam(store, { team: "1", title: "Independent header" });
    const before = stagesOf({ store }, team.id).stages;
    assert.deepEqual(ids(before), ["scout", "plan", "planApproval", "dev", "verify", "advanced", "preview", "prApproval", "blueprint", "prCreate", "merge", "complete"]);
    assert.equal(byId(before, "plan").label, "Planning Agent"); assert.equal(byId(before, "verify").label, "Verification Agent");
    // with a ticket in the same repository the independent team's view is still byte for byte its own
    const tf = join(f.root, "ABC-124.md"); writeFileSync(tf, "# Another thing\nCriteria: C1 it works.\n"); startTicket(store, { file: tf });
    const after = stagesOf({ store }, team.id).stages;
    assert.deepEqual(after, before);
    // and deriveStages without a ticket context is exactly the old function
    const t = store.task(team.id); assert.deepEqual(deriveStages(t, [], {}, new Date().toISOString()), deriveStages(t, [], {}, new Date().toISOString(), undefined, undefined));
  } finally { reset(); }
});

test("the status line draws a worker with its own stages (no Plan Approval, no PR) and an integrated worker as INTEGRATED, with the ticket and team identity intact", () => {
  try {
    const w = live(); w.work("api", { "src/api/a.ts": "export const a = 1;\n" }); integrateChild(w.store, "T1", w.api.team);
    const dir = viewDirOf(w.store.ctx.stateDir, w.api.id);
    const stages = JSON.parse(readFileSync(join(dir, "stages.json"), "utf8")); const ticketView = JSON.parse(readFileSync(join(dir, "ticket.json"), "utf8"));
    const text = strip(layout({ stages, activity: { text: "Idle", at: new Date(NOW).toISOString() }, tokens: { task: { input: 2000, cacheRead: 0, cacheCreate: 0, output: 1000 } }, ticket: ticketView, input: {} } as never, { width: 110, height: 45, mode: "detailed", now: NOW, color: false }).join("\n"));
    assert.match(text, /INTEGRATED/); assert.match(text, /TEAM 1 · ticket ABC-123/); assert.match(text, /Task Delegation/); assert.match(text, /Parent Integration/);
    assert.doesNotMatch(text, /Plan Approval|PR Creation Approval|Blueprint Completion|Awaiting Merge/);
    assert.doesNotMatch(text, /Pending/, "an integrated worker has nothing pending");
    assert.match(text, /2\.0k|2,000|tokens/i);
    const compact = strip(layout({ stages, activity: null, tokens: null, ticket: ticketView, input: {} } as never, { width: 90, height: 6, mode: "compact", now: NOW, color: false }).join("\n"));
    assert.ok(compact.length > 0);
  } finally { reset(); }
});
