// Beta.14 Phase 3 negatives: what a ticket worker, an independent team, a sub-agent or a stale plan must NOT be able to do, judged against real Git and the real guard.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isApproved, recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, cancel, publish, planSubmit, reportPrepare, startTeam, syncTask } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { revokeDelegation, verifyDelegation } from "../plugins/esspi-ai-dev/engine/delegate.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { activateTicket, handoffChild, integrateChild, syncChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { commitIn } from "./helpers.ts";
import { git, proposal, refused, reset, ticket } from "./ticket-helpers.ts";

const started = (opts: Parameters<typeof ticket>[0] = {}) => { const w = ticket(opts); w.submit(); w.approve(); activateTicket(w.store, "T1"); return w; };
const sh = (cwd: string, command: string, agent?: string): string => decide({ tool_name: "Bash", tool_input: { command }, cwd, ...(agent ? { agent_type: agent } : {}) } as never).decision;
const file = (cwd: string, tool: string, path: string): string => decide({ tool_name: tool, tool_input: { file_path: path, content: "x", old_string: "a", new_string: "b" }, cwd }).decision;

// ------------------------------------------------------------------------------------------------------------------ Blueprint belongs to the lead
test("a worker can never run any part of the ticket's ONE Blueprint lifecycle; an independent team is not affected by that rule", () => {
  try {
    const w = started({ independent: 1 }); const c = w.child("api"); const ind = w.independent[0]!;
    const bar = (fn: () => unknown, _what: string): void => refused(() => fn(), "CHILD_NOT_ALLOWED", /ticket lead|Blueprint's \/complete/);
    writeFileSync(join(c.runDir, "plan.md"), "# Plan\nA worker must not write its own plan.\n");
    bar(() => planSubmit(w.store, c.team, join(c.runDir, "plan.md"), ["src/api/a.ts"]), "plan-submit");
    bar(() => reportPrepare(w.store, c.team, { title: "x", bodyFile: join(c.runDir, "plan.md") }), "report-prepare");
    bar(() => publish(w.store, c.team), "publish");
    bar(() => beginCompletion(w.store, c.team), "complete-begin");
    bar(() => syncTask(w.store, c.team), "sync");
    // the message names the right way out
    assert.throws(() => beginCompletion(w.store, c.team), /esspi ticket handoff team/);
    // an independent team keeps every one of those operations: the refusal is about the ROLE, never about the command
    const notRole = (fn: () => unknown): void => { try { fn(); } catch (e) { assert.notEqual((e as { code?: string }).code, "CHILD_NOT_ALLOWED"); } };
    notRole(() => beginCompletion(w.store, ind.team)); notRole(() => publish(w.store, ind.team)); notRole(() => syncTask(w.store, ind.team));
    writeFileSync(join(ind.runDir, "plan.md"), "# Plan\nImplement it via TDD.\nAcceptance: renders."); assert.ok(planSubmit(w.store, ind.team, join(ind.runDir, "plan.md"), ["a.ts"]).hash, "an independent team still submits its own plan");
    // a worker cannot reach the PR states even by a forced transition: the table has no edge, and a worker's verification never produces a report
    refused(() => advance(w.store, c.team, "WAITING_CI"), /./);
  } finally { reset(); }
});

test("guard: a worker edits only what its delegation owns, never Blueprint's files, never a read-only contract file, never another worker's area", () => {
  try {
    const w = started(); const api = w.child("api"), ui = w.child("ui");
    const p = (c: typeof api, rel: string): string => join(c.worktree, rel);
    for (const tool of ["Write", "Edit"]) {
      assert.equal(file(api.worktree, tool, p(api, "src/api/handler.ts")), "allow", `${tool}: its own area`);
      assert.equal(file(api.worktree, tool, p(api, "src/ui/form.ts")), "deny", `${tool}: another worker's area`);
      assert.equal(file(api.worktree, tool, p(api, "src/shared/types.ts")), "deny", `${tool}: a read-only contract file`);
      assert.equal(file(api.worktree, tool, p(api, "blueprint/build-plan.md")), "deny", `${tool}: the shared build plan`);
      assert.equal(file(api.worktree, tool, p(api, "blueprint/current-feature.md")), "deny", `${tool}: the specification`);
      assert.equal(file(api.worktree, tool, p(api, ".claude/settings.json")), "deny", `${tool}: Claude's own folder`);
      assert.equal(file(api.worktree, tool, p(api, "package.json")), "deny", `${tool}: a file nobody was given`);
      assert.equal(file(api.worktree, tool, p(api, "src/api/../ui/form.ts")), "deny", `${tool}: a path that climbs out of the owned area`);
      assert.equal(file(ui.worktree, tool, p(api, "src/api/handler.ts")), "deny", `${tool}: one worker in another's worktree`);
    }
    { const v = decide({ tool_name: "Write", tool_input: { file_path: p(api, "src/shared/types.ts"), content: "x" }, cwd: api.worktree }); assert.match(JSON.stringify(v), /read-only contract/); }
    // the lead keeps its own worktree; a worker's run folder is its own
    assert.equal(file(api.worktree, "Write", join(api.runDir, "notes.md")), "allow");
    assert.equal(file(w.lead.worktree, "Write", join(w.lead.worktree, "docs/overview.md")), "allow", "the lead is not bound by a worker's scope");
  } finally { reset(); }
});

test("guard: ticket commands are bound to the identity that runs them; sub-agents, independent teams and other workers are refused", () => {
  try {
    const w = started({ independent: 1 }); const api = w.child("api"), ui = w.child("ui"), ind = w.independent[0]!;
    // the lead
    assert.equal(sh(w.lead.worktree, `esspi ticket integrate T1 ${api.team}`), "allow"); assert.equal(sh(w.lead.worktree, "esspi ticket activate T1"), "allow");
    assert.equal(sh(w.lead.worktree, "esspi ticket integrate T2 3"), "deny", "another lead's ticket"); assert.equal(sh(w.lead.worktree, `esspi ticket handoff team${api.team}`), "deny", "a lead does not hand off for a worker");
    // a worker may hand off and sync ITSELF only, and may not run anything of the lead's
    assert.equal(sh(api.worktree, `esspi ticket handoff team${api.team}`), "allow"); assert.equal(sh(api.worktree, `esspi ticket sync-child team${api.team}`), "allow");
    assert.equal(sh(api.worktree, `esspi ticket handoff team${ui.team}`), "deny", "naming another worker"); assert.equal(sh(api.worktree, `esspi ticket handoff T1`), "deny", "naming the lead");
    assert.equal(sh(api.worktree, `esspi ticket integrate T1 ${api.team}`), "deny", "a worker cannot integrate itself"); assert.equal(sh(api.worktree, "esspi ticket activate T1"), "deny");
    assert.equal(sh(api.worktree, "esspi ticket start ABC-9.md"), "deny", "a ticket starts from the developer's checkout");
    // an independent team has no part in tickets
    for (const v of [`esspi ticket handoff team${api.team}`, `esspi ticket handoff team${ind.team}`, "esspi ticket integrate T1 1", "esspi ticket activate T1", "esspi ticket sync-child team1"]) assert.equal(sh(ind.worktree, v), "deny", v);
    // sub-agents never run ticket commands, from any worktree
    for (const [cwd, v] of [[api.worktree, `esspi ticket handoff team${api.team}`], [w.lead.worktree, `esspi ticket integrate T1 ${api.team}`], [w.lead.worktree, "esspi ticket activate T1"]] as const) assert.equal(sh(cwd, v, "esspi-ai-dev:development"), "deny", `${v} by a sub-agent`);
    assert.equal(sh(api.worktree, "esspi ticket status"), "allow", "reading status is open");
    assert.equal(sh(api.worktree, "esspi ticket nonsense"), "deny");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ what Git says, not what the worker says
test("hand-off judges the worker's commits against its delegation: other areas, Blueprint files, read-only files, links, uncommitted work, and nothing at all", () => {
  try {
    const w = started(); const api = w.child("api");
    const attempt = (files: Record<string, string>, re: RegExp, undo = true): void => {
      for (const [p, t] of Object.entries(files)) commitIn(api.worktree, p, t);
      if (api.state && w.store.read().tasks[api.id]!.state === "DEVELOPING") advance(w.store, api.team, "VERIFYING");
      w.verified(api.team);
      refused(() => handoffChild(w.store, api.team), "OUT_OF_SCOPE", re);
      assert.equal(w.store.read().tasks[api.id]!.state, "VERIFYING", "nothing changed"); assert.equal(w.store.read().tasks[api.id]!.ticket!.verifiedHead, undefined);
      if (undo) git(api.worktree, "reset", "--hard", "-q", api.ticket!.forkSha!);
    };
    refused(() => handoffChild(w.store, api.team), "WRONG_STATE");                                      // still DEVELOPING
    attempt({ "src/api/ok.ts": "1", "src/ui/steal.ts": "2" }, /src\/ui\/steal\.ts.*does not own/);
    attempt({ "blueprint/build-plan.md": "# plan changed by a worker" }, /blueprint\/build-plan\.md/);
    attempt({ "src/shared/types.ts": "export type X = 1;" }, /read-only for this worker/);
    attempt({ "src/api/ok2.ts": "1", ".claude/settings.json": "{}" }, /\.claude\/settings\.json/);
    // a link inside owned territory
    mkdirSync(join(api.worktree, "src/api"), { recursive: true }); symlinkSync("/etc/passwd", join(api.worktree, "src/api/link.ts")); git(api.worktree, "add", "-A"); git(api.worktree, "commit", "-q", "-m", "link");
    w.verified(api.team); refused(() => handoffChild(w.store, api.team), "OUT_OF_SCOPE", /symbolic link/); git(api.worktree, "reset", "--hard", "-q", api.ticket!.forkSha!);
    // uncommitted work, then nothing to hand off, then the good case
    commitIn(api.worktree, "src/api/good.ts", "export const g = 1;\n"); writeFileSync(join(api.worktree, "src/api/loose.ts"), "uncommitted"); w.verified(api.team);
    refused(() => handoffChild(w.store, api.team), "DIRTY"); git(api.worktree, "clean", "-fdq");
    git(api.worktree, "reset", "--hard", "-q", api.ticket!.forkSha!); w.verified(api.team); refused(() => handoffChild(w.store, api.team), "NOTHING_TO_HAND_OFF", /no commits of its own/);
    commitIn(api.worktree, "src/api/good.ts", "export const g = 1;\n"); refused(() => handoffChild(w.store, api.team), "STALE_VERIFICATION", /Verify it again/); w.verified(api.team);
    assert.equal(handoffChild(w.store, api.team).commits, 1);
  } finally { reset(); }
});

test("integration trusts Git and the engine's record, never the worker: a moved branch, a forged hand-off, a dirty or moved or rewritten ticket branch", () => {
  try {
    const w = started(); const A = w.child("api").team, U = w.child("ui").team; const lead = () => w.store.read().tasks[w.lead.id]!;
    w.work("api", { "src/api/a.ts": "1" });
    // 1. the worker moves its branch after hand-off (an extra commit, even an in-scope one)
    commitIn(w.child("api").worktree, "src/api/b.ts", "2"); refused(() => integrateChild(w.store, "T1", A), "MOVED", /verified and handed off again/);
    git(w.child("api").worktree, "reset", "--hard", "-q", "HEAD~1");
    // 2. a forged record: the state says the head is something else
    w.store.mutate((s) => { s.tasks[w.child("api").id]!.ticket!.verifiedHead = "f".repeat(40); }); refused(() => integrateChild(w.store, "T1", A), "MOVED");
    w.store.mutate((s) => { s.tasks[w.child("api").id]!.ticket!.verifiedHead = git(w.child("api").worktree, "rev-parse", "HEAD"); });
    // 3. the ticket branch has uncommitted work
    writeFileSync(join(lead().worktree, "docs-draft.md"), "draft"); refused(() => integrateChild(w.store, "T1", A), "PARENT_DIRTY"); git(lead().worktree, "clean", "-fdq");
    // 4. a worker's hand-off is forged into existence without commits being judged: scope is checked again at integration
    w.work("ui", { "src/ui/f.ts": "1" }, { handoff: true });
    refused(() => integrateChild(w.store, "T1", U), "ORDER", /api must be integrated first/);                // the proposal's integration order is enforced by the engine
    git(w.child("api").worktree, "checkout", "-q", "-b", "other"); refused(() => integrateChild(w.store, "T1", A), "WORKTREE_MISMATCH"); git(w.child("api").worktree, "checkout", "-q", w.child("api").branch);
    // 5. the lead commits something of its own: the worker no longer contains the ticket branch, so it is not fast-forwardable (and no merge is made here)
    commitIn(lead().worktree, "docs/lead-note.md", "lead's own commit"); const parentHead = git(lead().worktree, "rev-parse", "HEAD");
    refused(() => integrateChild(w.store, "T1", A), "NEEDS_SYNC"); assert.equal(git(lead().worktree, "rev-parse", "HEAD"), parentHead, "the ticket branch is untouched by a refusal");
    // 6. after the sync, verify again, hand off, integrate; then history rewritten under an integration is detected
    syncChild(w.store, A); w.verified(A); handoffChild(w.store, A); integrateChild(w.store, "T1", A);
    git(lead().worktree, "reset", "--hard", "-q", "HEAD~1");
    syncChild(w.store, U); w.verified(U); handoffChild(w.store, U);
    refused(() => integrateChild(w.store, "T1", U), "PARENT_REWRITTEN", /history was rewritten/);
  } finally { reset(); }
});

test("a crash between the merge and the state write is finished by running integrate again; nothing is merged twice", () => {
  try {
    const w = started(); const A = w.child("api").team; w.work("api", { "src/api/a.ts": "1" });
    const head = git(w.child("api").worktree, "rev-parse", "HEAD");
    git(w.store.read().tasks[w.lead.id]!.worktree, "merge", "--ff-only", "-q", head);                    // the merge happened; the engine died before recording it
    assert.equal(w.child("api").state, "DONE_CHILD");
    const r = integrateChild(w.store, "T1", A); assert.equal(r.already, true); assert.equal(w.child("api").state, "INTEGRATED");
    assert.equal(git(w.store.read().tasks[w.lead.id]!.worktree, "rev-list", "--count", `${w.child("api").ticket!.forkSha}..HEAD`), "1");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ authority follows the approved plan
test("a changed parent plan ends every worker's authority and stops the workers; the SAME split approved again restores it; a different split is refused", () => {
  try {
    const w = started(); const api = () => w.child("api"), ui = () => w.child("ui");
    w.work("api", { "src/api/a.ts": "1" });
    const d0 = w.store.read().delegations!.map((d) => d.id);
    w.submit(undefined, "v2");                                                                          // the lead resubmits: the previous approval no longer matches
    assert.ok(w.store.read().delegations!.filter((d) => d.status === "active").length === 0, "no authority survives a changed plan");
    assert.equal(api().state, "PAUSED"); assert.equal(ui().state, "PAUSED"); assert.match(api().blockedReason ?? "", /Paused by ESSPI/);
    assert.equal(verifyDelegation(w.store, w.store.read(), api().id).ok, false);
    refused(() => integrateChild(w.store, "T1", api().team), "WRONG_STATE", /lead is DEVELOPING/); refused(() => handoffChild(w.store, ui().team), "WRONG_STATE");
    assert.equal(file(ui().worktree, "Write", join(ui().worktree, "src/ui/x.ts")), "deny", "a paused worker cannot edit");
    refused(() => activateTicket(w.store, "T1"), "NOT_APPROVED");                                       // the new plan is not approved yet
    assert.equal(w.approve().ok, true);
    activateTicket(w.store, "T1");
    assert.equal(api().state, "DONE_CHILD", "the worker is back exactly where it stopped"); assert.equal(ui().state, "DEVELOPING");
    const live = w.store.read().delegations!.filter((d) => d.status === "active"); assert.equal(live.length, 2); assert.ok(live.every((d) => !d0.includes(d.id)), "fresh records, not the old ones revived");
    assert.equal(file(ui().worktree, "Write", join(ui().worktree, "src/ui/x.ts")), "allow");
    integrateChild(w.store, "T1", api().team); assert.equal(api().state, "INTEGRATED");
    // a DIFFERENT split can never be slipped in after workers exist
    const changed = proposal(); changed.children[1].ownership = ["src/ui/**", "tests/ui/**", "docs/ui/**"];
    w.submit(changed, "v3"); w.approve();
    refused(() => activateTicket(w.store, "T1"), "SPLIT_CHANGED", /cancel this ticket/);
    assert.equal(w.store.read().delegations!.filter((d) => d.status === "active").length, 0);
  } finally { reset(); }
});

test("a revoked delegation stays revoked: the worker stops, cannot hand off, and only a NEW approval of the plan brings authority back", () => {
  try {
    const w = started(); const api = () => w.child("api");
    assert.equal(revokeDelegation(w.store, api().id, "the person stopped this worker"), true);
    assert.equal(api().state, "PAUSED"); assert.equal(verifyDelegation(w.store, w.store.read(), api().id).ok, false);
    assert.equal(file(api().worktree, "Write", join(api().worktree, "src/api/a.ts")), "deny"); refused(() => handoffChild(w.store, api().team), "WRONG_STATE");
    refused(() => advance(w.store, api().team, "VERIFYING"), /./);
    // asking the engine again under the SAME approval gets nothing
    refused(() => activateTicket(w.store, "T1"), "DELEGATION_REFUSED", /revoked/);
    assert.equal(api().state, "PAUSED");
    // a person approving the plan again is what restores it
    w.submit(undefined, "v2"); assert.equal(w.approve().ok, true); activateTicket(w.store, "T1");
    assert.equal(api().state, "DEVELOPING"); assert.equal(verifyDelegation(w.store, w.store.read(), api().id).ok, true);
  } finally { reset(); }
});

test("engine authority is not a human approval: a worker has no plan to approve, and no delegation or hook-less path produces an approval", () => {
  try {
    const w = started(); const c = w.child("api"); const before = w.store.read().approvals.length;
    const r = recordDecision(w.store, { team: c.team, type: "plan", decision: "approve" }); assert.equal(r.ok, false, "there is nothing for a person to approve on a worker");
    for (const type of ["revisions", "pr", "conflicts"] as const) { const x = (() => { try { return recordDecision(w.store, { team: c.team, type, decision: "approve" }).ok; } catch { return false; } })(); assert.equal(x, false, type); }
    assert.equal(w.store.read().approvals.length, before, "nothing was recorded");
    assert.equal(isApproved(w.store.read(), w.store.read().tasks[c.id]!, "plan", "x".repeat(64), w.store), false);
    assert.equal(w.store.read().approvals.some((a) => /^engine:/.test(a.approver)), false);
    // a typed approval of the lead's plan goes through the same hook as for any team, with the lead's own identity
    const out = handlePrompt({ prompt: "/esspi-ai-dev:coordinator T1 approve pr", cwd: w.f.work });
    assert.match(out.additionalContext ?? "", /NOT recorded/, "the lead is not waiting for a PR approval, so none is recorded");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ identity, slots, recovery
test("team slots: an independent team cannot take a worker's slot, a split that does not fit takes nothing, and a cancelled worker frees its slot", () => {
  try {
    const w = ticket({ independent: 1 }); w.submit(); w.approve();
    // fill the numbered slots so the split (two workers) cannot fit under a repository ceiling of 3
    w.store.mutate((s) => { void s; }); const cfg = join(w.store.ctx.stateDir, "config.json"); writeFileSync(cfg, JSON.stringify({ maxActiveTeams: 2 }));
    const before = JSON.stringify(w.store.read().tasks) + JSON.stringify(w.store.read().teams);
    refused(() => activateTicket(w.store, "T1"), "NO_FREE_SLOTS", /ceiling/);
    assert.equal(JSON.stringify(w.store.read().tasks) + JSON.stringify(w.store.read().teams), before, "a split that does not fit created nothing");
    assert.deepEqual(w.store.read().delegations ?? [], []);
    writeFileSync(cfg, JSON.stringify({}));
    activateTicket(w.store, "T1"); const a = w.child("api"), u = w.child("ui");
    assert.deepEqual([a.team, u.team], ["2", "3"]);
    refused(() => startTeam(w.store, { team: a.team, title: "Squatter" }), "TEAM_BUSY");
    assert.equal(startTeam(w.store, { team: "4", title: "Next independent" }).team, "4", "an independent team takes the next FREE slot");
    refused(() => startTeam(w.store, { team: "T1", title: "x" }), "BAD_TEAM"); refused(() => startTeam(w.store, { team: "T9", title: "x" }), "BAD_TEAM");
    cancel(w.store, a.team); assert.equal(w.store.read().teams[a.team]!.activeTaskId, null); assert.equal(w.store.read().delegations!.find((d) => d.childTaskId === a.id)!.status, "revoked");
    assert.equal(startTeam(w.store, { team: a.team, title: "Reuses the freed slot" }).team, a.team);
  } finally { reset(); }
});

test("a crash after the reservation and before the worktrees leaves records that the next activation finishes; a branch that is not ours is never adopted", () => {
  try {
    const w = started(); const a = w.child("api");
    // what a crash right after the one state write looks like: the worktree is gone and the record says it is still pending
    git(w.f.work, "worktree", "remove", "--force", a.worktree); w.store.mutate((s) => { s.tasks[a.id]!.ticket!.pending = true; s.tasks[a.id]!.state = "INITIALIZING"; });
    assert.equal(existsSync(a.worktree), false);
    activateTicket(w.store, "T1");
    assert.equal(existsSync(a.worktree), true); assert.equal(w.child("api").ticket!.pending, false); assert.equal(git(a.worktree, "rev-parse", "--abbrev-ref", "HEAD"), a.branch);
    assert.equal(w.child("api").state, "DEVELOPING"); assert.equal(w.store.read().delegations!.length, 2, "no second set of delegations");
    // a branch of that name that does not descend from the ticket commit is refused rather than adopted
    git(w.f.work, "worktree", "remove", "--force", a.worktree); git(w.f.work, "branch", "-D", a.branch); git(w.f.work, "branch", a.branch, git(w.f.work, "commit-tree", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "-m", "unrelated"));   // a commit that is not on the ticket branch
    w.store.mutate((s) => { s.tasks[a.id]!.ticket!.pending = true; });
    refused(() => activateTicket(w.store, "T1"), "BRANCH_EXISTS", /not reused/);
  } finally { reset(); }
});

test("cancelling the ticket lead ends the whole ticket: every worker is cancelled, every delegation ends, every slot is free, branches are kept", () => {
  try {
    const w = started(); const a = w.child("api"), u = w.child("ui");
    cancel(w.store, "T1");
    const s = w.store.read();
    assert.equal(s.tasks[a.id]!.state, "CANCELLED"); assert.equal(s.tasks[u.id]!.state, "CANCELLED"); assert.equal(s.tasks[w.lead.id]!.state, "CANCELLED");
    assert.ok((s.delegations ?? []).every((d) => d.status !== "active")); assert.equal(s.teams[a.team]!.activeTaskId, null); assert.equal(s.teams.T1!.activeTaskId, null);
    assert.equal(existsSync(a.worktree), true, "worktrees are kept"); assert.match(git(w.f.work, "branch", "--list", a.branch), /worker\//);
  } finally { reset(); }
});

test("the approval hook accepts a ticket lead's identity (T<n>) as well as a team number, and keeps rejecting lookalikes", () => {
  try {
    const w = ticket(); w.submit();
    const typed = (p: string): string => handlePrompt({ prompt: p, cwd: w.f.work }).additionalContext ?? "";
    assert.match(typed("/esspi-ai-dev:coordinator T1 approve plan"), /DEVELOPER DECISION RECORDED/);
    assert.equal(w.store.read().tasks[w.lead.id]!.state, "DEVELOPING"); assert.equal(w.store.read().approvals[w.store.read().approvals.length - 1]!.team, "T1");
    const approvalsNow = w.store.read().approvals.length;
    for (const odd of ["TX", "T", "T1x", "TT1"]) assert.doesNotMatch(typed(`/esspi-ai-dev:coordinator ${odd} approve plan`), /DECISION RECORDED|Decision NOT recorded/, `${odd}: not an identity, so it is not even treated as an approval attempt`);
    assert.equal(w.store.read().approvals.length, approvalsNow);
    assert.match(typed("/esspi-ai-dev:coordinator t2 approve plan"), /NOT recorded/, "an unknown lead is refused, not mapped to a team");
  } finally { reset(); }
});
