// Beta.14 Phase 3: the collaborative ticket lifecycle on real Git. Start, plan, approval, activation (slots + records + delegations in one write, worktrees after),
// worker hand-off, fast-forward-only integration, the lead's own verification, and independent teams running beside it all.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, planSubmit } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { hashOf } from "../plugins/esspi-ai-dev/engine/delegation.ts";
import { activateTicket, handoffChild, integrateChild, startTicket, syncChild, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { git, proposal, refused, reset, ticket } from "./ticket-helpers.ts";

// ------------------------------------------------------------------------------------------------------------------ start
test("ticket start: a lead identity, the ticket copied and hashed, schema 3 activated, this session registered, independent teams untouched", () => {
  try {
    const w = ticket({ independent: 2 }); const s = w.store.read();
    assert.equal(w.lead.team, "T1"); assert.equal(s.schema, 3); assert.ok(s.migration); assert.equal(w.started.ticketId, "ABC-123");
    assert.equal(w.lead.ticket!.role, "parent"); assert.match(w.lead.ticket!.ticketSha256!, /^[0-9a-f]{64}$/); assert.ok(readFileSync(w.lead.ticket!.ticketFile!, "utf8").includes("checkout form"));
    assert.match(w.lead.worktree, /ticketT1-/); assert.equal(existsSync(w.lead.worktree), true); assert.equal(s.teams.T1!.activeTaskId, w.lead.id);
    assert.deepEqual(Object.keys(s.teams).sort(), ["1", "2", "T1"], "the lead is a separate identity beside the numbered teams");
    assert.equal(s.tasks[w.independent[0]!.id]!.state, "INITIALIZING"); assert.equal(s.tasks[w.independent[1]!.id]!.ticket, undefined);
    assert.match(w.started.registered, /registered/);
    // a second ticket gets the next lead identity; the numbered slots are not consumed by leads
    const tf2 = join(w.f.root, "ABC-124.md"); writeFileSync(tf2, "# Another\nSomething else entirely.\n");
    assert.equal(startTicket(w.store, { file: tf2, id: "ABC-124", title: "Second" }).lead.team, "T2");
    refused(() => startTicket(w.store, { file: join(w.f.root, "nope.md") }), "NO_FILE");
    refused(() => startTicket(w.store, { file: tf2, id: "bad id!" }), "BAD_TICKET");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the whole path
test("activation: one write reserves free slots, creates the worker records and issues the delegations; worktrees follow; independent teams keep their slots", () => {
  try {
    const w = ticket({ independent: 2 }); w.submit();
    refused(() => activateTicket(w.store, "T1"), "NOT_APPROVED", /DEVELOPING/);                         // nothing is approved yet
    assert.equal(w.approve().ok, true); assert.equal(w.store.read().tasks[w.lead.id]!.state, "DEVELOPING");
    const r = activateTicket(w.store, "T1"); const s = w.store.read();
    assert.deepEqual(r.children.map((c) => c.team), ["3", "4"], "slots 1 and 2 hold independent teams and are never taken");
    for (const c of w.kids()) { assert.equal(c.ticket!.pending, false); assert.equal(existsSync(c.worktree), true); assert.match(c.branch, /^worker\/abc-123\/team[34]-/); assert.equal(git(c.worktree, "rev-parse", "--abbrev-ref", "HEAD"), c.branch); assert.equal(git(c.worktree, "rev-parse", "HEAD"), c.ticket!.forkSha); }
    assert.equal(w.child("api").state, "DEVELOPING", "no dependencies: started at once"); assert.equal(w.child("ui").state, "DEVELOPING");
    assert.equal((s.delegations ?? []).filter((d) => d.status === "active").length, 2); assert.equal(s.tasks[w.lead.id]!.ticket!.proposalHash, hashOf(proposal()));
    assert.equal(s.teams["1"]!.activeTaskId, w.independent[0]!.id); assert.equal(s.teams["2"]!.activeTaskId, w.independent[1]!.id);
    assert.equal(s.approvals.filter((a) => a.approver.startsWith("engine:")).length, 0, "no approval was created by the engine");
    assert.equal(activateTicket(w.store, "T1").children.length, 2, "repeating is safe"); assert.equal(w.store.read().delegations!.length, 2, "and issues nothing new");
    assert.match(ticketStatusText(w.store), /Ticket ABC-123/);
  } finally { reset(); }
});

test("a worker: hand-off, then fast-forward integration into the ticket branch, in order, and the lead verifies only when everything is integrated", () => {
  try {
    const w = ticket(); w.submit(); w.approve(); activateTicket(w.store, "T1");
    const lead = () => w.store.read().tasks[w.lead.id]!; const A = w.child("api").team, U = w.child("ui").team;
    refused(() => advance(w.store, "T1", "VERIFYING"), "GATE_CHILDREN", /Not integrated yet/);
    const h = w.work("api", { "src/api/a.ts": "export const a = 1;\n" }); assert.equal(h!.commits, 1); assert.deepEqual(h!.changed, ["src/api/a.ts"]);
    assert.equal(w.child("api").state, "DONE_CHILD"); assert.equal(w.child("api").ticket!.verifiedHead, git(w.child("api").worktree, "rev-parse", "HEAD"));
    refused(() => integrateChild(w.store, "T1", U), "NOT_HANDED_OFF");                                  // ui has not finished
    const before = git(lead().worktree, "rev-parse", "HEAD");
    const i = integrateChild(w.store, "T1", A);
    assert.equal(i.parentBefore, before); assert.equal(git(lead().worktree, "rev-parse", "HEAD"), w.child("api").ticket!.verifiedHead, "fast-forward: the ticket branch IS the worker's head"); assert.equal(i.already, false);
    assert.equal(w.child("api").state, "INTEGRATED"); assert.equal(w.store.read().teams[A]!.activeTaskId, null, "its slot is free again"); assert.equal(lead().ticket!.integrations!.length, 1);
    assert.equal(w.store.read().delegations!.filter((d) => d.status === "active").length, 1, "an integrated worker's authority ended");
    refused(() => advance(w.store, "T1", "VERIFYING"), "GATE_CHILDREN");
    // the second worker was cut BEFORE api was integrated: the ticket branch moved, so it must catch up first
    w.work("ui", { "src/ui/form.ts": "export const f = 1;\n" });
    refused(() => integrateChild(w.store, "T1", U), "NEEDS_SYNC", /sync-child/);
    assert.equal(syncChild(w.store, U).merged, true); assert.equal(w.child("ui").state, "VERIFYING", "new code since the hand-off: verify and hand off again");
    refused(() => handoffChild(w.store, U), "NOT_VERIFIED");
    w.verified(U); handoffChild(w.store, U);
    integrateChild(w.store, "T1", U);
    assert.equal(git(lead().worktree, "rev-parse", "HEAD"), git(w.child("ui").worktree, "rev-parse", "HEAD"));
    advance(w.store, "T1", "VERIFYING"); assert.equal(lead().state, "VERIFYING", "every worker integrated: the lead may verify the whole");
    assert.equal(existsSync(join(lead().worktree, "src/api/a.ts")) && existsSync(join(lead().worktree, "src/ui/form.ts")), true);
  } finally { reset(); }
});

test("a worker that depends on another waits for it, is brought up to date when it is integrated, and only then starts", () => {
  try {
    const w = ticket({ dependsOn: ["api"] }); w.submit(); w.approve(); activateTicket(w.store, "T1");
    assert.equal(w.child("api").state, "DEVELOPING"); assert.equal(w.child("ui").state, "INITIALIZING", "waiting: cut from the ticket commit, not started");
    refused(() => advance(w.store, w.child("ui").team, "VERIFYING"), /./);                            // not a state it can be in yet
    w.work("api", { "src/api/a.ts": "export const a = 1;\n" }); integrateChild(w.store, "T1", w.child("api").team);
    const ui = w.child("ui"); assert.equal(ui.state, "DEVELOPING", "started by the integration of its dependency");
    assert.equal(existsSync(join(ui.worktree, "src/api/a.ts")), true, "and it already sees the dependency's code");
    assert.equal(git(ui.worktree, "rev-parse", "HEAD"), git(w.store.read().tasks[w.lead.id]!.worktree, "rev-parse", "HEAD"));
    w.work("ui", { "src/ui/form.ts": "export const f = 1;\n" }); integrateChild(w.store, "T1", ui.team);                // fast-forward straight away: it contains the ticket branch already
    assert.deepEqual(w.kids().map((c) => c.state), ["INTEGRATED", "INTEGRATED"]);
  } finally { reset(); }
});

test("plan-submit writes the delegation block itself: the person approves a text that lists every worker and names the exact proposal; nothing the agent says about it counts", () => {
  try {
    const w = ticket(); const lead = () => w.store.read().tasks[w.lead.id]!; const FILES = ["src/**", "tests/**", "docs/**"];
    const back = (): void => { recordDecision(w.store, { team: "T1", type: "plan", decision: "revise", feedback: "again" }); };   // a plan awaiting a decision is reopened by the person asking for a revision
    w.submit(); const text = readFileSync(lead().plan!.file, "utf8");
    assert.match(text, /## Delegation \(computed by ESSPI from delegation\.json\)/); assert.match(text, /\[api\] API endpoint: may change src\/api\/\*\*; read-only src\/shared\/\*\*/); assert.match(text, /\[ui\] UI form: may change src\/ui\/\*\*, tests\/ui\/\*\*/);
    assert.match(text, /Workers never run Blueprint's \/complete/); assert.ok(text.includes(`Delegation proposal (sha256): ${hashOf(proposal())}`));
    // an agent that writes its OWN (wrong) hash line cannot get it approved: it is replaced by the one computed from the file
    const forged = "0".repeat(64); writeFileSync(join(w.lead.runDir, "plan.forged.md"), `# Plan\nDo the work.\nDelegation proposal (sha256): ${forged}\n`);
    back(); planSubmit(w.store, "T1", join(w.lead.runDir, "plan.forged.md"), FILES); const t2 = readFileSync(lead().plan!.file, "utf8");
    assert.equal(t2.includes(forged), false); assert.equal((t2.match(/Delegation proposal \(sha256\)/g) ?? []).length, 1); assert.ok(t2.includes(hashOf(proposal())));
    // a proposal that is not valid stops the plan before anything is submitted (and says why)
    const bad = proposal(); bad.children[0].ownership = ["blueprint/**"]; writeFileSync(join(w.lead.runDir, "delegation.json"), JSON.stringify(bad));
    const version = lead().plan!.version; back();
    refused(() => planSubmit(w.store, "T1", join(w.lead.runDir, "plan.forged.md"), FILES), "DELEGATION_INVALID", /blueprint/i); assert.equal(lead().plan!.version, version, "nothing was submitted");
    writeFileSync(join(w.lead.runDir, "delegation.json"), "{ not json"); refused(() => planSubmit(w.store, "T1", join(w.lead.runDir, "plan.forged.md"), FILES), "BAD_PROPOSAL");
    writeFileSync(join(w.lead.runDir, "delegation.json"), JSON.stringify({ ...proposal(), ticketId: "OTHER-1" })); refused(() => planSubmit(w.store, "T1", join(w.lead.runDir, "plan.forged.md"), FILES), "DELEGATION_INVALID", /OTHER-1/);
  } finally { reset(); }
});

test("delegation.json edited AFTER the person approved the plan is not what was approved: activation refuses and nothing is created", () => {
  try {
    const w = ticket(); w.submit(); w.approve();
    const edited = proposal(); edited.children[0].ownership = ["src/api/**", "src/ui/**"]; edited.children[1].ownership = ["tests/ui/**"];       // the same keys, a different split
    writeFileSync(join(w.lead.runDir, "delegation.json"), JSON.stringify(edited));
    refused(() => activateTicket(w.store, "T1"), "DELEGATION_REFUSED", /does not name this split/);
    assert.deepEqual(w.kids(), []); assert.equal((w.store.read().delegations ?? []).length, 0); assert.deepEqual(Object.keys(w.store.read().teams), ["T1"], "no slot was reserved");
  } finally { reset(); }
});
