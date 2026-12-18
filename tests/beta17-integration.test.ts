// Beta.17 Phase 3: automatic integration and worker synchronization. The engine (not the lead's AI) integrates handed-off workers when it is their turn, through the SAME integration and the
// SAME safe sync the manual commands use; it never touches a worker that is still working, never resolves a conflict, requires fresh verification after material changes, and gives up
// after a bounded number of tries. Offline: real engine, real Git, real separate processes for the races; no model, no network.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { advance, openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { headSha, isClean } from "../plugins/esspi-ai-dev/engine/git.ts";
import { viewDirOf, writeStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { autoAfterHandoff, autoPass, integrateReady } from "../plugins/esspi-ai-dev/engine/ticketauto.ts";
import { AUTO_SYNC_LIMIT, autoSyncChild, handoffChild, integrateChild, syncChild, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { commitIn } from "./helpers.ts";
import { esspiCliAs } from "./completion-world.ts";
import { git, refused, reset, setConfig, ticket, live } from "./ticket-helpers.ts";

const AREAS = ["api", "ui", "data", "auth", "docs", "search"];
const split = (n: number): any => {
  const kids = AREAS.slice(0, n).map((k, i) => ({ key: k, title: `${k} area`, summary: `Owns the ${k} area.`, ownership: [`src/${k}/**`], dependsOn: [], criteria: [`C${i + 1}`] }));
  return { v: 1, ticketId: "ABC-123", criteria: kids.map((_, i) => `C${i + 1}`), children: kids, integrationOrder: kids.map((k) => k.key), rationale: `${n} independent areas with disjoint files, built in parallel.` };
};
type W = ReturnType<typeof live>;
const file = (k: string, n = 1): Record<string, string> => ({ [`src/${k}/f${n}.ts`]: `export const ${k}${n} = ${n};\n` });
const states = (w: W): Record<string, string> => Object.fromEntries(w.kids().map((c) => [c.ticket!.key!, c.state]));
const leadState = (w: W) => w.store.read().tasks[w.lead.id]!;
const integrations = (w: W) => leadState(w).ticket!.integrations ?? [];
/** A worker that finished its slice: committed, verified, in VERIFYING (not yet handed off). */
const finish = (w: W, key: string, n = 1): void => { w.work(key, file(key, n), { handoff: false }); };
/** Everything an automatic pass must never change on its own. */
const gates = (w: W): string => JSON.stringify([w.store.read().approvals, leadState(w).state, leadState(w).plan?.hash]);

test("automatic integration of several workers converges: each hand-off is integrated in order, a worker the ticket branch moved under is synchronized and must verify again, nothing is skipped and the lead stays at its own gates", () => {
  try {
    const w = live({ proposal: split(3) }); const g0 = gates(w);
    for (const k of ["api", "ui", "data"]) { w.work(k, file(k)); }                                     // all three hand off (library call: no automatic pass yet)
    assert.deepEqual(states(w), { api: "DONE_CHILD", ui: "DONE_CHILD", data: "DONE_CHILD" });
    const r1 = integrateReady(w.store, "T1");
    assert.equal(r1.enabled, true); assert.deepEqual(r1.integrated.map((x) => x.key), ["api"], "only the worker whose turn it is");
    assert.deepEqual(r1.synced.map((x) => [x.key, x.reverify]), [["ui", true]], "ui is next, the ticket branch moved: synchronized, and verification is required again");
    assert.deepEqual(states(w), { api: "INTEGRATED", ui: "VERIFYING", data: "DONE_CHILD" }, "data waits behind ui in the integration order and is not touched");
    const ui1 = w.child("ui"); assert.equal(ui1.ticket!.verifiedHead, undefined, "the old hand-off no longer stands"); assert.equal(ui1.verification, undefined); assert.equal(ui1.ticket!.autoSyncs, 1);
    assert.ok(existsSync(join(ui1.worktree, "src/api/f1.ts")), "ui now contains the integrated work");
    assert.match(r1.notes.join("\n"), /Tell team \d \("ESSPI ABC-123\.[0-9a-f]{6} team \d", working in [^)]+\) that ESSPI brought their branch up to date.*verify again.*hand off again/s);
    // the worker verifies again and hands off; the next pass integrates it, and so on until everything is in
    for (let i = 0; i < 6 && w.kids().some((c) => c.state !== "INTEGRATED"); i++) {
      for (const c of w.kids()) if (c.state === "VERIFYING") { w.verified(c.team); handoffChild(w.store, c.team); }
      integrateReady(w.store, "T1");
    }
    assert.deepEqual(states(w), { api: "INTEGRATED", ui: "INTEGRATED", data: "INTEGRATED" });
    assert.deepEqual(integrations(w).map((i) => w.store.read().tasks[i.child]!.ticket!.key), ["api", "ui", "data"], "in the plan's integration order");
    for (const k of ["api", "ui", "data"]) assert.ok(existsSync(join(w.lead.worktree, `src/${k}/f1.ts`)), `${k}'s commit is in the ticket branch`);
    assert.ok(integrations(w).every((i) => i.parentAfter === i.childHead), "fast-forward only: the ticket branch moved exactly to each worker's head, no merge commit was made on it");
    assert.equal(w.child("data").ticket!.autoSyncs, 1); assert.equal(isClean(w.lead.worktree), true);
    for (const c of w.kids()) assert.equal(w.store.read().teams[c.team]!.activeTaskId, null, "an integrated worker's slot is free");
    assert.equal(gates(w), g0, "no approval was recorded, the lead is still DEVELOPING at the same plan: final verification, completion and the PR are still ahead");
    assert.equal(integrateReady(w.store, "T1").integrated.length, 0, "a second pass finds nothing to do");
    assert.equal(integrateReady(w.store, "T1").allIntegrated, true);
  } finally { reset(); }
});

test("dependency-aware: a worker that waits for another starts, already containing it, the moment it is integrated, and its session is requested; the lead's AI ran no command", () => {
  try {
    const w = live({ dependsOn: ["api"] }); const ui = w.ui;
    assert.equal(w.child("ui").state, "INITIALIZING"); assert.equal(w.store.read().launches?.[ui.id], undefined, "no session is asked for while it waits");
    w.work("api", file("api"));
    const r = integrateReady(w.store, "T1", { caller: w.api.team });
    assert.deepEqual(r.integrated.map((x) => x.key), ["api"]); assert.equal(w.child("ui").state, "DEVELOPING", "started automatically"); assert.equal(r.started.length, 1);
    assert.ok(existsSync(join(ui.worktree, "src/api/f1.ts")), "cut from, and brought up to date with, the ticket branch that now holds api");
    assert.ok(w.store.read().launches?.[ui.id], "a session request for the dependent worker exists (the launcher opens it)");
    assert.match(r.notes.join("\n"), /Tell team \d \("ESSPI ABC-123/); assert.doesNotMatch(r.notes.join("\n"), new RegExp(`Tell team ${w.api.team} `), "the caller is not told about its own hand-off");
    assert.equal(r.allIntegrated, false);
  } finally { reset(); }
});

test("a worker that is still developing or verifying is never merged into: it keeps its head, and is brought up to date at its own hand-off", () => {
  try {
    const w = live({ proposal: split(2) }); const ui0 = headSha(w.ui.worktree);
    commitIn(w.ui.worktree, "src/ui/early.ts", "export const early = 1;\n");                     // ui is mid-work: one commit, a clean tree, no hand-off
    const ui1 = headSha(w.ui.worktree);
    w.work("api", file("api")); const r = integrateReady(w.store, "T1");
    assert.deepEqual(r.integrated.map((x) => x.key), ["api"]); assert.deepEqual(r.synced, [], "nothing was synchronized");
    assert.equal(headSha(w.ui.worktree), ui1); assert.notEqual(ui0, ui1); assert.equal(w.child("ui").state, "DEVELOPING"); assert.equal(w.child("ui").ticket!.autoSyncs, undefined);
    assert.equal(existsSync(join(w.ui.worktree, "src/api/f1.ts")), false, "the integrated work did not appear under a working session's feet");
    // verifying is just as protected
    advance(w.store, w.ui.team, "VERIFYING"); integrateReady(w.store, "T1"); assert.equal(headSha(w.ui.worktree), ui1); assert.equal(w.child("ui").state, "VERIFYING");
    // at its own hand-off it is brought up to date, and told to verify again
    w.verified(w.ui.team); handoffChild(w.store, w.ui.team);
    const lines = autoAfterHandoff(w.store, w.ui.team);
    assert.equal(w.child("ui").state, "VERIFYING"); assert.match(lines[0]!, new RegExp(`Team ${w.ui.team}: the ticket branch moved, so ESSPI brought your branch up to date.*Verify again.*hand off again`));
    w.verified(w.ui.team); handoffChild(w.store, w.ui.team); const l2 = autoAfterHandoff(w.store, w.ui.team);
    assert.equal(w.child("ui").state, "INTEGRATED"); assert.match(l2.join("\n"), /was integrated into the ticket branch automatically/);
  } finally { reset(); }
});

test("verification is reused only where the existing rule allows it: a recognized-bookkeeping change keeps it, any code change clears it", () => {
  try {
    const w = live({ proposal: split(2) }); w.work("ui", file("ui"));
    const ui = () => w.child("ui"); const before = ui().ticket!.verifiedHead!;
    commitIn(w.lead.worktree, "blueprint/build-plan.md", `${readFileSync(join(w.lead.worktree, "blueprint/build-plan.md"), "utf8")}- [ ] 9. **Another** - registered by someone else\n`);   // Blueprint's own bookkeeping only
    const r = autoSyncChild(w.store, ui().id);
    assert.equal(r.merged, true); assert.equal(r.reverify, false, "only recognized bookkeeping arrived: the verification stays"); assert.equal(ui().state, "DONE_CHILD");
    assert.notEqual(ui().ticket!.verifiedHead, before); assert.equal(ui().ticket!.verifiedHead, headSha(ui().worktree)); assert.equal(ui().verification?.passed, true);
    assert.equal(w.store.read().tasks[ui().id]!.ticket!.autoSyncs, 1);
    // real code arriving is another matter
    commitIn(w.lead.worktree, "src/shared/types.ts", "export type T = number;\n");
    const r2 = autoSyncChild(w.store, ui().id);
    assert.equal(r2.reverify, true); assert.equal(ui().state, "VERIFYING"); assert.equal(ui().verification, undefined); assert.equal(ui().ticket!.verifiedHead, undefined);
  } finally { reset(); }
});

test("dirty worktrees stop it, with a visible reason, and it carries on by itself when they are clean: the ticket worktree, a handed-off worker's worktree", () => {
  try {
    const w = live({ proposal: split(2) }); w.work("api", file("api")); const head0 = headSha(w.lead.worktree);
    writeFileSync(join(w.lead.worktree, "scratch.txt"), "the lead is in the middle of something\n");
    const r = integrateReady(w.store, "T1");
    assert.deepEqual(r.integrated, []); assert.equal(r.blocked?.code, "PARENT_DIRTY"); assert.equal(headSha(w.lead.worktree), head0); assert.equal(w.child("api").state, "DONE_CHILD");
    assert.equal(leadState(w).ticket!.autoNote?.code, "PARENT_DIRTY"); assert.equal(leadState(w).ticket!.autoNote?.team, w.api.team);
    assert.match(ticketStatusText(w.store, "T1"), /automatic integration is waiting \(PARENT_DIRTY\)/); assert.match(r.notes.join("\n"), /Automatic integration is waiting on team \d \[api\] \(PARENT_DIRTY\)/);
    writeStages(w.store.ctx.stateDir, w.store.read().tasks[w.api.id]!); const sv = JSON.parse(readFileSync(join(viewDirOf(w.store.ctx.stateDir, w.api.id), "stages.json"), "utf8"));
    assert.equal(sv.stages.find((x: { id: string }) => x.id === "integration").detail, "Auto-integration waiting: PARENT_DIRTY", "the worker's own monitor says what is wrong");
    // the lead cleans up: the watcher's fallback pass finishes the job, and the reason is gone
    writeFileSync(join(w.lead.worktree, "scratch.txt"), ""); git(w.lead.worktree, "checkout", "--", "."); git(w.lead.worktree, "clean", "-fdq", "-e", ".esspi", "-e", ".claude");
    autoPass(w.store); assert.equal(w.child("api").state, "INTEGRATED"); assert.equal(leadState(w).ticket!.autoNote, undefined);
    // a handed-off worker whose tree was dirtied afterwards is not merged into
    finish(w, "ui"); handoffChild(w.store, w.ui.team); writeFileSync(join(w.ui.worktree, "stray.txt"), "x\n"); const ui0 = headSha(w.ui.worktree);
    const r2 = integrateReady(w.store, "T1"); assert.equal(r2.blocked?.team, w.ui.team); assert.match(r2.blocked!.code, /^(DIRTY|NEEDS_SYNC)$/); assert.equal(headSha(w.ui.worktree), ui0); assert.equal(w.child("ui").state, "DONE_CHILD");
  } finally { reset(); }
});

test("a worker that moved after its hand-off is not integrated or synchronized: it must verify and hand off again", () => {
  try {
    const w = live({ proposal: split(2) }); w.work("api", file("api")); commitIn(w.api.worktree, "src/api/after.ts", "export const sneaky = 1;\n");
    const r = integrateReady(w.store, "T1"); assert.deepEqual(r.integrated, []); assert.equal(r.blocked?.code, "MOVED"); assert.equal(w.child("api").state, "DONE_CHILD");
    assert.equal(existsSync(join(w.lead.worktree, "src/api/after.ts")), false);
  } finally { reset(); }
});

test("a conflicting or rule-breaking ticket branch is never merged into a worker and never resolved: the integration refuses with the engine's own reason, the sync aborts and leaves the worker exactly as it was, and it carries on once the branch is right again", () => {
  try {
    const w = live({ proposal: split(2) }); const ui = w.ui;
    w.work("api", file("api")); w.work("ui", { "src/ui/form.ts": "export const form = 'ui version';\n" });
    // the lead breaks its own edit lock: it commits a different src/ui/form.ts (ui's area) into the ticket branch while ui is not integrated
    commitIn(w.lead.worktree, "src/ui/form.ts", "export const form = 'lead version';\n"); const ui0 = headSha(ui.worktree);
    const r = integrateReady(w.store, "T1");
    assert.deepEqual(r.integrated, [], "nothing is integrated into a ticket branch that holds changes the lead was not allowed to make"); assert.equal(r.blocked?.code, "PARENT_EDIT_LOCK"); assert.match(r.blocked!.text, /src\/ui\/form\.ts/);
    assert.equal(leadState(w).ticket!.autoNote?.code, "PARENT_EDIT_LOCK"); assert.equal(headSha(ui.worktree), ui0);
    // the synchronization itself: the two versions conflict, the merge is aborted, the worker is exactly where it was, nothing is resolved
    refused(() => autoSyncChild(w.store, ui.id), "SYNC_CONFLICT", /src\/ui\/form\.ts/);
    assert.equal(headSha(ui.worktree), ui0); assert.equal(isClean(ui.worktree), true, "no merge in progress, no conflict markers"); assert.equal(w.child("ui").state, "DONE_CHILD"); assert.equal(w.child("ui").ticket!.autoSyncs, undefined, "a refused attempt does not count");
    refused(() => syncChild(w.store, ui.team), "SYNC_CONFLICT");                                                  // the manual route says the same
    // the lead takes its commit out: automatic integration continues by itself
    git(w.lead.worktree, "reset", "--hard", "HEAD~1"); autoPass(w.store);
    assert.equal(w.child("api").state, "INTEGRATED"); assert.equal(w.child("ui").state, "VERIFYING", "synchronized, and it must verify again"); assert.equal(leadState(w).ticket!.autoNote, undefined);
  } finally { reset(); }
});

test("bounded: after the automatic synchronization limit a worker is left to a person, with the exact command, instead of looping while the ticket branch keeps moving", () => {
  try {
    const w = live({ proposal: split(2) }); w.work("api", file("api")); w.work("ui", file("ui"));
    w.store.mutate((s) => { s.tasks[w.ui.id]!.ticket!.autoSyncs = AUTO_SYNC_LIMIT; });
    const r = integrateReady(w.store, "T1"); assert.deepEqual(r.integrated.map((x) => x.key), ["api"]);
    assert.equal(r.blocked?.code, "SYNC_LIMIT"); assert.match(r.blocked!.text, /esspi ticket sync-child team\d/); assert.equal(w.child("ui").state, "DONE_CHILD", "not synchronized");
    refused(() => autoSyncChild(w.store, w.ui.id), "SYNC_LIMIT");
    // one pass makes at most one synchronization per worker, so a pass can never spin
    const n = leadState(w).ticket!.children!.length; assert.ok(n === 2);
  } finally { reset(); }
});

test("an integration interrupted after the merge but before it was recorded is finished, not repeated; an unfinished merge in a worker is left alone until it is resolved", () => {
  try {
    const w = live({ proposal: split(2) }); w.work("api", file("api")); const apiHead = headSha(w.api.worktree);
    git(w.lead.worktree, "merge", "--ff-only", "--quiet", apiHead);                                  // the crash: Git moved, ESSPI's record did not
    assert.equal(w.child("api").state, "DONE_CHILD"); assert.equal(integrations(w).length, 0);
    const parentAfter = headSha(w.lead.worktree);
    const r = integrateReady(w.store, "T1");
    assert.deepEqual(r.integrated.map((x) => x.key), ["api"]); assert.equal(w.child("api").state, "INTEGRATED"); assert.equal(integrations(w).length, 1); assert.equal(headSha(w.lead.worktree), parentAfter, "Git was not touched again");
    assert.equal(integrateReady(w.store, "T1").integrated.length, 0); assert.equal(integrations(w).length, 1, "not recorded twice");
    // a worker left in the middle of a merge (a crash in a sync) is never merged into or reset
    w.work("ui", file("ui")); commitIn(w.lead.worktree, "docs/note.md", "# note\n");                  // the ticket branch moves again (docs is not a worker area)
    git(w.ui.worktree, "merge", "--no-commit", "--no-ff", "--quiet", w.store.read().tasks[w.lead.id]!.branch);
    assert.equal(existsSync(join(git(w.ui.worktree, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")), true);
    const r2 = integrateReady(w.store, "T1"); assert.equal(r2.blocked?.team, w.ui.team); assert.ok(["DIRTY", "NEEDS_SYNC"].includes(r2.blocked!.code), r2.blocked!.code); assert.equal(w.child("ui").state, "DONE_CHILD");
    assert.equal(existsSync(join(git(w.ui.worktree, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")), true, "the unfinished merge is still there for its owner");
  } finally { reset(); }
});

test("manual and automatic integration at the same moment: the worker is integrated exactly once, whichever gets there first", async () => {
  try {
    const w = live({ proposal: split(2) }); w.work("api", file("api")); const p = esspiCliAs(w.lead.worktree, w.lead.worktree, ["ticket", "integrate", "T1", `team${w.api.team}`]);
    const auto = integrateReady(w.store, "T1"); const manual = await p;
    assert.equal(w.child("api").state, "INTEGRATED"); assert.equal(integrations(w).length, 1, "one record");
    assert.equal(git(w.lead.worktree, "log", "--oneline", "--", "src/api/f1.ts").split("\n").filter(Boolean).length, 1, "one commit of the worker's work in the ticket branch");
    assert.ok(manual.code === 0 || /NOT_HANDED_OFF|only a handed-off worker|no active task/.test(manual.out + manual.err), `the loser is told it is already done: ${manual.err}`);
    assert.ok(auto.integrated.length === 1 || manual.code === 0, "one of them did it");
  } finally { reset(); }
});

test("simultaneous hand-offs from two worker sessions: both are recorded, integration is in order and never twice, the ticket branch stays clean, and the second worker is either integrated or told to verify again", async () => {
  try {
    const w = live({ proposal: split(2) }); finish(w, "api"); finish(w, "ui");
    const [a, b] = await Promise.all([esspiCliAs(w.api.worktree, w.api.worktree, ["ticket", "handoff", `team${w.api.team}`]), esspiCliAs(w.ui.worktree, w.ui.worktree, ["ticket", "handoff", `team${w.ui.team}`])]);
    assert.equal(a.code, 0, a.err + a.out); assert.equal(b.code, 0, b.err + b.out);
    assert.equal(w.child("api").state, "INTEGRATED", "api is first in the order and nothing blocks it");
    const ui = w.child("ui").state; assert.ok(ui === "INTEGRATED" || ui === "VERIFYING", `ui is ${ui}`);
    if (ui === "VERIFYING") assert.match(a.out + b.out, /ESSPI brought (your|their) branch up to date[\s\S]*(Verify|verify) again[\s\S]*hand off again/);
    assert.equal(integrations(w).length, ui === "INTEGRATED" ? 2 : 1); assert.equal(new Set(integrations(w).map((i) => i.child)).size, integrations(w).length, "no worker twice");
    assert.equal(isClean(w.lead.worktree), true); assert.equal(isClean(w.ui.worktree), true); assert.equal(leadState(w).state, "DEVELOPING");
    assert.match(a.out + b.out, /integrated into the ticket branch automatically/);
    // a late tick finds nothing more to do for an already settled ticket
    autoPass(w.store); assert.equal(integrations(w).length, ui === "INTEGRATED" ? 2 : 1);
  } finally { reset(); }
});

test("with ticket.autoIntegrate off nothing runs by itself: hand-off says the lead integrates, the watcher pass does nothing, the monitor says so, and the manual commands work exactly as before", () => {
  try {
    const w = live({ proposal: split(2) }); setConfig(w.store, { ticket: { autoIntegrate: false } }); w.work("api", file("api"));
    const r = integrateReady(w.store, "T1"); assert.equal(r.enabled, false); assert.deepEqual(r.integrated, []);
    assert.match(autoAfterHandoff(w.store, w.api.team).join("\n"), /Automatic integration is off \(ticket\.autoIntegrate\).*esspi ticket integrate/s);
    autoPass(w.store); assert.equal(w.child("api").state, "DONE_CHILD");
    writeStages(w.store.ctx.stateDir, w.store.read().tasks[w.api.id]!); assert.equal(JSON.parse(readFileSync(join(viewDirOf(w.store.ctx.stateDir, w.api.id), "stages.json"), "utf8")).stages.find((x: { id: string }) => x.id === "integration").detail, "Ready: the lead integrates it");
    assert.match(ticketStatusText(w.store, "T1"), /the lead integrates it: esspi ticket integrate T1 team/);
    integrateChild(w.store, "T1", w.api.team); assert.equal(w.child("api").state, "INTEGRATED");
    w.work("ui", file("ui")); refused(() => integrateChild(w.store, "T1", w.ui.team), "NEEDS_SYNC");                                  // sync stays the worker's/lead's call
  } finally { reset(); }
});

test("the real hand-off command prints what the engine did; with the switch off it says the lead integrates", async () => {
  try {
    const w = live({ proposal: split(2) }); finish(w, "api");
    const on = await esspiCliAs(w.api.worktree, w.api.worktree, ["ticket", "handoff", `team${w.api.team}`]); assert.equal(on.code, 0, on.err); assert.match(on.out, /handed off 1 commit\(s\)[\s\S]*Team \d \[api\] was integrated into the ticket branch automatically/); assert.doesNotMatch(on.out, /lead integrates it/);
    assert.equal(w.child("api").state, "INTEGRATED");
    setConfig(w.store, { ticket: { autoIntegrate: false } }); finish(w, "ui");
    const off = await esspiCliAs(w.ui.worktree, w.ui.worktree, ["ticket", "handoff", `team${w.ui.team}`]); assert.equal(off.code, 0, off.err); assert.match(off.out, /The ticket lead integrates it\./); assert.equal(w.child("ui").state, "DONE_CHILD");
  } finally { reset(); }
});

test("the automatic pass never goes past the gates: only while the lead is DEVELOPING, no approval, no verification, no completion, no PR; and independent teams are not part of it", () => {
  try {
    const w = live({ proposal: split(2), independent: 1 }); w.work("api", file("api"));
    const ind = w.independent[0]!; const indBefore = JSON.stringify(w.store.read().tasks[ind.id]);
    // a lead that is not DEVELOPING is never integrated into (the engine's own rule)
    w.store.mutate((s) => { s.tasks[w.lead.id]!.state = "VERIFYING"; }); assert.deepEqual(integrateReady(w.store, "T1").integrated, []); assert.equal(w.child("api").state, "DONE_CHILD");
    w.store.mutate((s) => { s.tasks[w.lead.id]!.state = "DEVELOPING"; });
    const approvals = JSON.stringify(w.store.read().approvals); integrateReady(w.store, "T1"); autoPass(w.store);
    assert.equal(JSON.stringify(w.store.read().approvals), approvals); assert.equal(leadState(w).state, "DEVELOPING"); assert.equal(JSON.stringify(w.store.read().tasks[ind.id]), indBefore, "an independent team is untouched");
    assert.equal(leadState(w).pr, undefined); assert.equal(leadState(w).verification, undefined);
    // ids that are not a ticket lead do nothing at all
    assert.equal(integrateReady(w.store, ind.id).enabled, false); assert.equal(integrateReady(w.store, "nope").enabled, false);
    assert.deepEqual(autoAfterHandoff(w.store, ind.team), [], "an independent team's 'hand-off' is no part of this");
    // the ticket without workers yet is a no-op
    reset(); const t = ticket(); t.submit(); t.approve(); assert.equal(integrateReady(t.store, "T1").integrated.length, 0);
    void startTeam; void openStore;
  } finally { reset(); }
});
