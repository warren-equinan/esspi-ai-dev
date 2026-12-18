// Beta.17 Phase 2: adaptive, parallel-first Automatic Ticket Delegation. The AI orchestrator decides how many workers a ticket needs; this deterministic code only validates, counts and
// executes: the ceiling (ticket.maxTeams, default 6, 1-8) is a MAXIMUM never a target, a single worker must be explained, slots are validated before the person approves and rechecked
// atomically at activation, and an approved split is never changed silently. Offline: real engine, real Git, real separate processes where concurrency matters; no model, no network.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { cancel, openStore, planSubmit, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { validateProposal } from "../plugins/esspi-ai-dev/engine/delegation.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { viewDirOf, writeStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { activateTicket, retryWaitingActivations, startTicket, ticketCapacity } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { capacityText, readSlotWait, slotWaitFile } from "../plugins/esspi-ai-dev/engine/ticketcapacity.ts";
import { normalizeTicket, TICKET_LIMITS } from "../plugins/esspi-ai-dev/engine/ticketconfig.ts";
import { DEFAULT_CONFIG } from "../plugins/esspi-ai-dev/engine/types.ts";
import { BIN, makeFixture } from "./helpers.ts";
import { PLAN_FILES, proposal, refused, reset, setConfig, ticket } from "./ticket-helpers.ts";

const AREAS = ["api", "data", "ui", "auth", "docs", "search", "mail", "jobs", "ops"];
/** An n-worker split with disjoint ownership; `chain` makes every later worker wait for the first. */
const split = (n: number, o: { chain?: boolean; ticketId?: string; rationale?: string } = {}): any => {
  const kids = AREAS.slice(0, n).map((k, i) => ({ key: k, title: `${k} area`, summary: `Owns the ${k} area end to end.`, ownership: [`src/${k}/**`], dependsOn: o.chain && i > 0 ? [AREAS[0]!] : [], criteria: [`C${i + 1}`] }));
  return { v: 1, ticketId: o.ticketId ?? "ABC-123", criteria: kids.map((_, i) => `C${i + 1}`), children: kids, integrationOrder: kids.map((k) => k.key), rationale: o.rationale ?? `${n} workers: ${n} independent areas with disjoint files and no shared interface, so they run in parallel.` };
};
const holders = (w: ReturnType<typeof ticket>): Array<[string, string]> => Object.values(w.store.read().tasks).filter((t) => /^\d+$/.test(t.team) && !["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"].includes(t.state)).map((t) => [t.team, t.id] as [string, string]);
const stateText = (w: ReturnType<typeof ticket>): string => JSON.stringify(w.store.read());
const cli = (cwd: string, ...args: string[]): string => execFileSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env } });

test("config: the ticket block has the Beta.17 defaults (six workers, a ceiling), clamps 1-8, and a bad value never switches a safety limit off", () => {
  assert.deepEqual(DEFAULT_CONFIG.ticket, { maxTeams: 6, autoIntegrate: true, closeWorkerTerminals: true, retireMonitor: true, summarySeconds: 15 });
  assert.deepEqual(normalizeTicket(undefined), DEFAULT_CONFIG.ticket); assert.deepEqual(normalizeTicket("x"), DEFAULT_CONFIG.ticket); assert.deepEqual(normalizeTicket([1, 2]), DEFAULT_CONFIG.ticket);
  assert.equal(normalizeTicket({ maxTeams: 8 }).maxTeams, 8); assert.equal(normalizeTicket({ maxTeams: 1 }).maxTeams, 1);
  assert.equal(normalizeTicket({ maxTeams: 9 }).maxTeams, 8, "above the range clamps down"); assert.equal(normalizeTicket({ maxTeams: 0 }).maxTeams, 1, "below clamps up"); assert.equal(normalizeTicket({ maxTeams: -3 }).maxTeams, 1);
  assert.equal(normalizeTicket({ maxTeams: "4" }).maxTeams, 4); assert.equal(normalizeTicket({ maxTeams: "many" }).maxTeams, 6); assert.equal(normalizeTicket({ maxTeams: 2.9 }).maxTeams, 2);
  assert.deepEqual(TICKET_LIMITS.maxTeams, [1, 8]);
  // the switches are real booleans or the default stands; a string "false" is not a decision
  const off = normalizeTicket({ autoIntegrate: false, closeWorkerTerminals: false, retireMonitor: false });
  assert.deepEqual([off.autoIntegrate, off.closeWorkerTerminals, off.retireMonitor], [false, false, false]);
  const bad = normalizeTicket({ autoIntegrate: "false", closeWorkerTerminals: 0, retireMonitor: null }); assert.deepEqual([bad.autoIntegrate, bad.closeWorkerTerminals, bad.retireMonitor], [true, true, true]);
  assert.equal(normalizeTicket({ summarySeconds: 30 }).summarySeconds, 30); assert.equal(normalizeTicket({ summarySeconds: 1 }).summarySeconds, TICKET_LIMITS.summarySeconds[0]); assert.equal(normalizeTicket({ summarySeconds: 99999 }).summarySeconds, TICKET_LIMITS.summarySeconds[1]); assert.equal(normalizeTicket({ summarySeconds: "x" }).summarySeconds, 15);
});

test("allocation: four, five and six workers start at once on the lowest free slots, each with its own worktree, branch and delegation; independent teams keep theirs", () => {
  try {
    for (const n of [4, 5, 6]) {
      const w = ticket({ proposal: split(n) }); w.submit(); w.approve(); activateTicket(w.store, "T1");
      const kids = w.kids(); assert.equal(kids.length, n, `${n} workers, no more`);
      assert.deepEqual(kids.map((k) => k.team), AREAS.slice(0, n).map((_, i) => String(i + 1)), "the lowest free numbered slots, in the split's order");
      assert.equal(new Set(kids.map((k) => k.worktree)).size, n); assert.equal(new Set(kids.map((k) => k.branch)).size, n);
      assert.ok(kids.every((k) => k.state === "DEVELOPING"), "independent workers all start together");
      const ds = (w.store.read().delegations ?? []).filter((d) => d.status === "active"); assert.equal(ds.length, n); assert.equal(new Set(ds.map((d) => d.childTeam)).size, n);
      assert.equal(holders(w).length, n, "every slot holds exactly one task");
      reset();
    }
    // independent teams 1 and 3 stay put; the split takes the next free slots around them
    const w = ticket({ proposal: split(4), independent: 3 }); cancel(w.store, "2"); w.submit(); w.approve(); activateTicket(w.store, "T1");
    assert.deepEqual(w.kids().map((k) => k.team), ["2", "4", "5", "6"]);
    assert.equal(w.store.read().teams["1"]!.activeTaskId, w.independent[0]!.id); assert.equal(w.store.read().teams["3"]!.activeTaskId, w.independent[2]!.id);
  } finally { reset(); }
});

test("the ceiling is a maximum, not a target: a two-worker plan under a ceiling of six creates exactly two workers; above the ceiling is refused; configurable 1-8 and lowered per ticket", () => {
  try {
    let w = ticket(); w.submit(); w.approve(); activateTicket(w.store, "T1"); assert.equal(w.kids().length, 2, "two independent areas: two workers, not six"); assert.equal(holders(w).length, 2); reset();
    w = ticket(); refused(() => w.submit(split(7)), "DELEGATION_INVALID", /exceed the limit of 6/); reset();
    w = ticket(); setConfig(w.store, { ticket: { maxTeams: 8 } }); w.submit(split(8)); w.approve(); activateTicket(w.store, "T1"); assert.equal(w.kids().length, 8, "up to eight when configured"); reset();
    w = ticket(); setConfig(w.store, { ticket: { maxTeams: 3 } }); refused(() => w.submit(split(4)), "DELEGATION_INVALID", /exceed the limit of 3/); w.submit(split(3)); reset();
    w = ticket(); setConfig(w.store, { ticket: { maxTeams: 99 } }); refused(() => w.submit(split(9)), "DELEGATION_INVALID", /limit of 8/); reset();
    // this ticket's own lower ceiling (esspi ticket start --max-teams) wins; it is never raised above the repository's
    w = ticket(); w.store.mutate((s) => { s.tasks[w.lead.id]!.ticket!.maxTeams = 4; }); refused(() => w.submit(split(5)), "DELEGATION_INVALID", /limit of 4/); w.submit(split(4));
    assert.equal(ticketCapacity(w.store, "T1").ticketMax, 4);
  } finally { reset(); }
});

test("a single worker is explained in the plan: no split needs 'Single worker: <reason>', a one-worker delegation is still refused, and a split needs its rationale", () => {
  try {
    const w = ticket(); const dir = w.lead.runDir; const plan = join(dir, "plan.one.md");
    writeFileSync(plan, "# Ticket plan\nOne change.\nAcceptance: C1.\n");
    refused(() => planSubmit(w.store, w.lead.team, plan, PLAN_FILES), "SINGLE_WORKER_UNEXPLAINED", /why ONE worker is enough/);
    writeFileSync(plan, "# Ticket plan\nOne change.\nSingle worker: short\nAcceptance: C1.\n"); refused(() => planSubmit(w.store, w.lead.team, plan, PLAN_FILES), "SINGLE_WORKER_UNEXPLAINED");
    writeFileSync(plan, "# Ticket plan\nOne change.\n- **Single worker:** one cohesive edit in src/billing; the files are shared, so the areas are not independent.\nAcceptance: C1.\n"); planSubmit(w.store, w.lead.team, plan, PLAN_FILES);
    assert.equal(w.store.read().tasks[w.lead.id]!.plan!.version, 1, "accepted with the explanation (markdown emphasis and a bullet are fine)");
  } finally { reset(); }
  try {
    // a delegation of ONE worker is no delegation (an ordinary team task): the answer is the single-worker line, not a one-child split
    const w = ticket(); const one = split(2); one.children = [one.children[0]]; one.integrationOrder = ["api"]; one.criteria = ["C1"]; refused(() => w.submit(one), "DELEGATION_INVALID", /one worker is an ordinary team task/);
    // a split without reasoning is refused before the person is asked
    const bare = split(2); delete bare.rationale; refused(() => w.submit(bare), "RATIONALE_MISSING", /rationale/);
    refused(() => w.submit(split(2, { rationale: "because" })), "RATIONALE_MISSING"); assert.equal(w.store.read().tasks[w.lead.id]!.plan, undefined, "nothing was submitted");
    w.submit(split(2)); assert.equal(w.store.read().tasks[w.lead.id]!.plan!.version, 1);
  } finally { reset(); }
});

test("the plan the person approves shows: worker count and ceiling, the reasoning, each worker's responsibility and file ownership, shared interfaces, what runs in parallel, and the integration order; the reasoning is part of the approved hash", () => {
  try {
    const p = (r: string): any => { const x = proposal({ dependsOn: ["api"] }); x.rationale = r; x.children[0].summary = "Owns the checkout endpoint and its validation."; return x; };
    const w = ticket(); w.submit(p("Two workers: the API and the UI own disjoint files; the UI needs the API's response shape, so it starts after it is integrated."), "v1");
    const text = readFileSync(join(w.lead.runDir, "plan.v1.md"), "utf8");
    for (const re of [/Recommended workers: 2 \(ceiling 6: a ceiling, not a target\)/, /integrated in this order: api -> ui/, /Why this many: Two workers: the API and the UI own disjoint files/, /Parallel work: api start together; then ui start after their dependencies are integrated/,
      /Shared interfaces \(read-only for every worker; the lead owns them\): src\/shared\/types\.ts/, /\[api\] API endpoint — Owns the checkout endpoint and its validation\.: may change src\/api\/\*\*; read-only src\/shared\/\*\*; no dependencies; criteria C1/, /\[ui\] UI form: may change src\/ui\/\*\*, tests\/ui\/\*\*; depends on api \(starts after it is integrated\); criteria C2/, /Delegation proposal \(sha256\): [0-9a-f]{64}/]) assert.match(text, re);
    // the reasoning is part of the hashed proposal named in the text the person approves: change only the reasoning and the hash (and so the approval it needs) changes
    const ctx = { maxTeams: 6, planFiles: PLAN_FILES }; const a = validateProposal(p("Reasoning one: the two areas are disjoint and run in parallel."), ctx), b = validateProposal(p("Reasoning two: the two areas are disjoint and run in parallel."), ctx);
    assert.ok(a.ok && b.ok); assert.notEqual(a.ok && a.hash, b.ok && b.hash);
    const shown = validateProposal(p("Two workers: the API and the UI own disjoint files; the UI needs the API's response shape, so it starts after it is integrated."), ctx); assert.ok(shown.ok);
    assert.ok(text.includes(`Delegation proposal (sha256): ${shown.ok ? shown.hash : ""}`), "the approved text names the exact proposal, reasoning included");
    // two independent starts are described as starting together
    const w2 = ticket(); w2.submit(); assert.match(readFileSync(join(w2.lead.runDir, "plan.v1.md"), "utf8"), /Parallel work: api, ui start together\./);
  } finally { reset(); }
});

test("capacity is read-only and counts what is really free: independent teams, other tickets' workers and the repository ceiling all reduce it; an activated ticket needs no new slots", () => {
  try {
    const w = ticket({ proposal: split(3) }); const before = stateText(w);
    let r = ticketCapacity(w.store); assert.equal(r.configuredMax, 6); assert.equal(r.usable, 6); assert.equal(r.limitedBy, "none"); assert.equal(r.freeSlots[0], "1"); assert.equal(r.repoCeiling, null);
    assert.equal(stateText(w), before, "reading capacity changes nothing"); assert.equal(existsSync(slotWaitFile(w.store.ctx.stateDir, w.lead.id)), false);
    // independent teams occupy their slots
    for (const n of ["1", "2", "5"]) startTeam(w.store, { team: n, title: `Indep ${n}` });
    r = ticketCapacity(w.store); assert.deepEqual(r.freeSlots.slice(0, 4), ["3", "4", "6", "7"]); assert.deepEqual(r.occupied.map((o) => [o.team, o.kind]), [["1", "independent team"], ["2", "independent team"], ["5", "independent team"]]);
    // the repository-wide ceiling limits usable below the ticket's own
    setConfig(w.store, { maxActiveTeams: 5 }); r = ticketCapacity(w.store, "T1"); assert.equal(r.headroom, 2); assert.equal(r.usable, 2); assert.equal(r.limitedBy, "maxActiveTeams"); assert.equal(r.ticket!.lead, "T1");
    setConfig(w.store, { maxActiveTeams: 99 }); setConfig(w.store, { maxActiveTeams: 6 }); assert.equal(ticketCapacity(w.store).usable, 3);
    const txt = capacityText(ticketCapacity(w.store, "T1")); assert.match(txt, /Ceiling: 6 worker\(s\).*a ceiling, not a target/); assert.match(txt, /A plan may name up to 3 worker\(s\) now \(limited by the repository ceiling\)/); assert.match(txt, /Never create a worker just to use a slot/);
    // once activated the ticket holds its slots, and another ticket's workers are listed as such
    setConfig(w.store, {}); w.submit(split(3)); w.approve(); activateTicket(w.store, "T1");
    r = ticketCapacity(w.store, "T1"); assert.equal(r.ticket!.activated, true); assert.equal(r.ticket!.heldWorkers, 3); assert.equal(r.usable, 0); assert.equal(r.limitedBy, "already activated");
    assert.deepEqual(r.occupied.filter((o) => o.kind === "ticket worker").map((o) => [o.team, o.ticket]), [["3", "ABC-123"], ["4", "ABC-123"], ["6", "ABC-123"]]);
    refused(() => ticketCapacity(w.store, "1"), "NOT_A_LEAD"); refused(() => ticketCapacity(w.store, "T9"), /./);
  } finally { reset(); }
});

test("capacity through the real command line: JSON and text, read-only, and the guard lets every role read it (it reserves nothing)", () => {
  try {
    const w = ticket({ proposal: split(2), independent: 1 }); w.submit(); w.approve(); activateTicket(w.store, "T1"); const before = stateText(w);
    const j = JSON.parse(cli(w.f.work, "ticket", "capacity", "--json")); assert.equal(j.configuredMax, 6); assert.equal(j.usable, 6); assert.deepEqual(j.freeSlots.slice(0, 2), ["4", "5"]); assert.equal(j.occupied.length, 3);
    const t = JSON.parse(cli(w.f.work, "ticket", "capacity", "T1", "--json")); assert.equal(t.ticket.activated, true); assert.equal(t.usable, 0);
    assert.match(cli(w.f.work, "ticket", "capacity"), /Worker capacity for a new ticket/); assert.match(cli(w.f.work, "ticket", "capacity", "T1"), /already activated/);
    assert.equal(stateText(w), before, "the command changed nothing");
    const sh = (cwd: string, c: string): string => decide({ tool_name: "Bash", tool_input: { command: c }, cwd } as never).decision;
    const api = w.child("api"); const ind = w.independent[0]!;
    for (const cwd of [w.lead.worktree, api.worktree, ind.worktree]) { assert.equal(sh(cwd, "esspi ticket capacity"), "allow", cwd); assert.equal(sh(cwd, "esspi ticket capacity T1"), "allow", cwd); }
    assert.equal(sh(w.lead.worktree, "esspi ticket capacity T1 --json"), "allow");
  } finally { reset(); }
});

test("plan-submit validates the slots BEFORE the person is asked to approve: too few free slots refuses the plan with the number that fits; enough lets it through", () => {
  try {
    const w = ticket({ proposal: split(2), independent: 4 }); setConfig(w.store, { maxActiveTeams: 5 });
    refused(() => w.submit(), "NO_FREE_SLOTS", /names 2 workers, and only 1 numbered team slot is free now under the repository ceiling/); assert.equal(w.store.read().tasks[w.lead.id]!.plan, undefined, "nothing was submitted");
    refused(() => w.submit(), "NO_FREE_SLOTS", /esspi ticket capacity T1/);
    setConfig(w.store, { maxActiveTeams: 6 }); w.submit(); assert.equal(w.store.read().tasks[w.lead.id]!.plan!.version, 1);
  } finally { reset(); }
  try {
    // nothing fits at all: the same refusal, with the count
    const w = ticket({ proposal: split(2), independent: 4 }); setConfig(w.store, { maxActiveTeams: 4 });
    refused(() => w.submit(), "NO_FREE_SLOTS", /only 0 numbered team slots are free now.*Single worker/s);
  } finally { reset(); }
});

test("activation rechecks the slots atomically: an approved split that finds too few waits UNCHANGED (nothing created, plan and approval untouched), is shown as waiting, and starts by itself when slots free up", () => {
  try {
    const w = ticket({ proposal: split(3), independent: 2 }); setConfig(w.store, { maxActiveTeams: 5 }); w.submit(); w.approve();
    const lead = () => w.store.read().tasks[w.lead.id]!; const planBefore = JSON.stringify(lead().plan); const apprBefore = JSON.stringify(w.store.read().approvals); const fileBefore = readFileSync(join(w.lead.runDir, "delegation.json"), "utf8");
    setConfig(w.store, { maxActiveTeams: 4 });                                              // between approval and activation another team took the room
    const snap = JSON.stringify([w.store.read().tasks, w.store.read().teams, w.store.read().delegations]);
    refused(() => activateTicket(w.store, "T1"), "NO_FREE_SLOTS", /needs 3 free numbered team slots, and 2 are free now.*Nothing was created or changed.*approved plan is untouched.*new Plan Approval/s);
    assert.equal(JSON.stringify([w.store.read().tasks, w.store.read().teams, w.store.read().delegations]), snap, "no worker, no slot, no delegation");
    assert.equal(JSON.stringify(lead().plan), planBefore); assert.equal(JSON.stringify(w.store.read().approvals), apprBefore); assert.equal(readFileSync(join(w.lead.runDir, "delegation.json"), "utf8"), fileBefore, "the approved split was not altered");
    assert.deepEqual(readSlotWait(w.store.ctx.stateDir, w.lead.id) && { needed: readSlotWait(w.store.ctx.stateDir, w.lead.id)!.needed, free: readSlotWait(w.store.ctx.stateDir, w.lead.id)!.free }, { needed: 3, free: 2 });
    // the monitor says so
    writeStages(w.store.ctx.stateDir, lead()); const sv = JSON.parse(readFileSync(join(viewDirOf(w.store.ctx.stateDir, w.lead.id), "stages.json"), "utf8"));
    assert.equal(sv.stages.find((x: { id: string }) => x.id === "delegate").detail, "Waiting for slots (2/3 free)");
    // still short: the watcher's retry does nothing
    assert.deepEqual(retryWaitingActivations(w.store), []); assert.equal(w.kids().length, 0);
    // room appears: the SAME split starts
    setConfig(w.store, { maxActiveTeams: 5 }); assert.deepEqual(retryWaitingActivations(w.store), ["T1"]);
    assert.equal(w.kids().length, 3); assert.equal(lead().ticket!.proposalHash, w.store.read().delegations![0]!.proposalHash); assert.equal(JSON.stringify(lead().plan), planBefore, "same plan, same approval");
    assert.equal(readSlotWait(w.store.ctx.stateDir, w.lead.id), null, "the waiting note is gone"); assert.deepEqual(retryWaitingActivations(w.store), [], "nothing left to retry");
  } finally { reset(); }
});

test("a waiting split is never silently changed: if delegation.json differs from what was approved, the retry refuses and creates nothing", () => {
  try {
    const w = ticket({ proposal: split(3), independent: 2 }); setConfig(w.store, { maxActiveTeams: 5 }); w.submit(); w.approve(); setConfig(w.store, { maxActiveTeams: 4 });
    refused(() => activateTicket(w.store, "T1"), "NO_FREE_SLOTS");
    writeFileSync(join(w.lead.runDir, "delegation.json"), JSON.stringify(split(2), null, 2));                // the lead (or anyone) trims the split after approval
    setConfig(w.store, { maxActiveTeams: 9 });
    assert.deepEqual(retryWaitingActivations(w.store), [], "the retry did not start a different split"); assert.equal(w.kids().length, 0); assert.deepEqual(w.store.read().delegations ?? [], []);
    refused(() => activateTicket(w.store, "T1"), /./);                                                         // a changed proposal is not the approved one
    assert.equal(w.kids().length, 0);
  } finally { reset(); }
});

test("concurrent slot allocation: two tickets activating at the same moment in separate processes never share a slot; exactly the slots that exist are handed out, the other split waits whole", async () => {
  try {
    const w = ticket({ proposal: split(4) }); setConfig(w.store, { maxActiveTeams: 6 }); w.submit(); w.approve();
    // a second ticket in the same repository, approved too (needs its own ticket id, lead T2 and a different set of owned paths)
    const tf2 = join(w.f.root, "ABC-200.md"); writeFileSync(tf2, "# Second ticket\nCriteria: C1 something. C2 else. C3 third. C4 fourth.\n");
    const s2 = startTicket(w.store, { file: tf2 }); const p2 = split(4, { ticketId: "ABC-200" }); for (const c of p2.children) c.ownership = [`src/two-${c.key}/**`];
    writeFileSync(join(s2.lead.runDir, "delegation.json"), JSON.stringify(p2, null, 2)); writeFileSync(join(s2.lead.runDir, "plan.md"), "# Ticket plan 2\nFour independent areas.\nAcceptance: C1 C2 C3 C4.\n");
    planSubmit(w.store, s2.lead.team, join(s2.lead.runDir, "plan.md"), PLAN_FILES); recordDecision(w.store, { team: s2.lead.team, type: "plan", decision: "approve" });
    const run = (lead: string): Promise<{ code: number | null; out: string }> => new Promise((res) => { const p = spawn(process.execPath, [BIN, "ticket", "activate", lead], { cwd: w.f.work, env: { ...process.env } }); let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (code) => res({ code, out })); });
    const [a, b] = await Promise.all([run("T1"), run("T2")]);
    const codes = [a.code, b.code].sort(); assert.deepEqual(codes, [0, 1], `exactly one activation fits under a ceiling of 6 (got ${a.code}: ${a.out.slice(0, 160)} | ${b.code}: ${b.out.slice(0, 160)})`);
    const loser = a.code === 0 ? b : a; const loserLead = a.code === 0 ? "T2" : "T1"; assert.match(loser.out, /NO_FREE_SLOTS|free numbered team slots/);
    const s = openStore(w.f.work).read(); const active = Object.values(s.tasks).filter((t) => /^\d+$/.test(t.team) && !["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"].includes(t.state));
    assert.equal(active.length, 4, "the winner's four workers, nothing of the loser"); assert.equal(new Set(active.map((t) => t.team)).size, 4, "no two workers share a slot");
    assert.deepEqual(active.map((t) => t.team).sort(), ["1", "2", "3", "4"]); for (const t of active) assert.equal(s.teams[t.team]!.activeTaskId, t.id);
    const lost = Object.values(s.tasks).find((t) => t.team === loserLead)!; assert.deepEqual(lost.ticket!.children ?? [], [], "the waiting split created nothing");
    assert.equal((s.delegations ?? []).filter((d) => d.parentTaskId === lost.id).length, 0); assert.ok(readSlotWait(w.store.ctx.stateDir, lost.id), "and is marked as waiting");
  } finally { reset(); }
});

test("independent teams and simultaneous tickets are unaffected by the new defaults: a lone team still starts on its slot, and a ticket's workers never take it", () => {
  try {
    const f = makeFixture(); const store = openStore(f.work); const t3 = startTeam(store, { team: "3", title: "Independent three" });
    assert.equal(t3.team, "3"); assert.equal(store.config().ticket.maxTeams, 6);
    const w = ticket({ world: { f, store }, proposal: split(4) }); w.submit(); w.approve(); activateTicket(store, "T1");
    assert.deepEqual(w.kids().map((k) => k.team), ["1", "2", "4", "5"]); assert.equal(store.read().teams["3"]!.activeTaskId, t3.id);
  } finally { reset(); }
});
