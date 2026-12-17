// Beta.14 Phase 6: the ticket lead's edit lock while workers are active. Three lines (file guard, commit gate, Git-authoritative judgement at integration), all deterministic and
// all guardrails against drift, NOT operating-system isolation: the third line exists because the first two cannot see a write made by a shell the guard did not recognise.
// Real repositories, real worktrees, the real guard; the "agents" are this file calling the same functions the hooks call.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { lockedAreas, parentLockViolations, pathLockProblem } from "../plugins/esspi-ai-dev/engine/parentlock.ts";
import { activateTicket, handoffChild, integrateChild, syncChild, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { commitIn } from "./helpers.ts";
import { git, refused, reset, ticket } from "./ticket-helpers.ts";

const started = (opts: Parameters<typeof ticket>[0] = {}) => { const w = ticket(opts); w.submit(); w.approve(); activateTicket(w.store, "T1"); return w; };
const edit = (cwd: string, tool: string, path: string): { decision: string; text: string } => { const v = decide({ tool_name: tool, tool_input: { file_path: path, content: "x", old_string: "a", new_string: "b" }, cwd } as never); return { decision: v.decision, text: JSON.stringify(v) }; };
const sh = (cwd: string, command: string): string => decide({ tool_name: "Bash", tool_input: { command }, cwd } as never).decision;
const dirty = (wt: string, rel: string, text = "uncommitted\n"): void => { mkdirSync(join(wt, rel, ".."), { recursive: true }); writeFileSync(join(wt, rel), text); };
const lead = (w: ReturnType<typeof started>) => w.store.read().tasks[w.lead.id]!;

// ------------------------------------------------------------------------------------------------------------------ line 1: the file guard
test("while workers are active the lead cannot edit a worker's area, a read-only contract or the specification; files nobody owns stay open; an independent team is not touched", () => {
  try {
    const w = started({ independent: 1 }); const L = lead(w); const wt = L.worktree; const ind = w.independent[0]!; const p = (rel: string): string => join(wt, rel);
    for (const tool of ["Write", "Edit"]) {
      const a = edit(wt, tool, p("src/api/handler.ts")); assert.equal(a.decision, "deny", `${tool}: the api worker's area`); assert.match(a.text, /belongs to worker team \d+ \[api\]/); assert.match(a.text, /integrate its work first|re-plan|esspi mail/);
      assert.equal(edit(wt, tool, p("src/ui/form.ts")).decision, "deny", `${tool}: the ui worker's area`);
      assert.equal(edit(wt, tool, p("tests/ui/form.test.ts")).decision, "deny", `${tool}: a second owned pattern`);
      assert.match(edit(wt, tool, p("src/shared/types.ts")).text, /read-only contract/, `${tool}: the split's contract`);
      assert.match(edit(wt, tool, p("blueprint/current-feature.md")).text, /approved specification/, `${tool}: the specification`);
      assert.equal(edit(wt, tool, p("blueprint/build-plan.md")).decision, "deny", `${tool}: Blueprint's bookkeeping`);
      assert.equal(edit(wt, tool, p("src/other/../api/handler.ts")).decision, "deny", `${tool}: a path that climbs back into an owned area`);
      assert.equal(edit(wt, tool, p("docs/overview.md")).decision, "allow", `${tool}: a file no worker owns`); assert.equal(edit(wt, tool, p("README.md")).decision, "allow"); assert.equal(edit(wt, tool, p("src/other/util.ts")).decision, "allow");
      assert.doesNotMatch(edit(ind.worktree, tool, join(ind.worktree, "src/api/handler.ts")).text, /belongs to worker team|read-only contract of this ticket|approved specification and Blueprint's bookkeeping/, `${tool}: an independent team is never refused for the ticket's lock (whatever else Beta.13 decides)`);
    }
    assert.equal(edit(w.child("api").worktree, "Write", join(w.child("api").worktree, "src/api/handler.ts")).decision, "allow", "the worker keeps its own area");
    assert.match(ticketStatusText(w.store, "T1"), /lead edit lock: 2 worker area\(s\) frozen/);
    // the same table, as the pure function the guard and the integration check share
    const areas = lockedAreas(w.store.read(), L); assert.deepEqual(areas.map((a) => a.key).sort(), ["api", "ui"]);
    assert.equal(pathLockProblem(areas, "src/api/x.ts") === null, false); assert.equal(pathLockProblem(areas, "docs/x.md"), null); assert.equal(pathLockProblem([], "blueprint/x.md"), null, "no active worker, no lock");
  } finally { reset(); }
});

test("the lock follows the workers: an integrated worker's area (and the contracts and the specification once nobody is left) is released; the lead's edits in the planning states are not judged by it", () => {
  try {
    const w = started(); const wt = lead(w).worktree; const p = (rel: string): string => join(wt, rel); const api = w.child("api"), ui = w.child("ui");
    w.work("api", { "src/api/a.ts": "1" }); w.work("ui", { "src/ui/u.ts": "1" }); integrateChild(w.store, "T1", api.team);     // both handed off; integrated one after the other, in order
    assert.equal(edit(wt, "Write", p("src/api/b.ts")).decision, "allow", "the integrated worker's area is the lead's again");
    assert.equal(edit(wt, "Write", p("src/ui/b.ts")).decision, "deny", "the other worker is still active");
    assert.equal(edit(wt, "Write", p("blueprint/current-feature.md")).decision, "deny", "the specification stays frozen while ANY worker is active");
    assert.match(edit(wt, "Write", p("src/shared/types.ts")).text, /read-only contract/, "the contract stays frozen: the ui worker still relies on it");
    // an ended worker releases its area too, and the specification is released with the last one
    syncChild(w.store, ui.team); w.verified(ui.team); handoffChild(w.store, ui.team); integrateChild(w.store, "T1", ui.team);    // the ordinary way: the ui worker takes in the ticket branch, is verified again and handed off again
    for (const rel of ["src/ui/c.ts", "src/shared/types.ts", "blueprint/current-feature.md", "blueprint/build-plan.md"]) assert.equal(edit(wt, "Write", p(rel)).decision, "allow", rel);
    assert.deepEqual(lockedAreas(w.store.read(), lead(w)), []); assert.doesNotMatch(ticketStatusText(w.store, "T1"), /lead edit lock: \d+ worker area/);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ line 2: the commit gate
test("the shell refuses `git commit` while the lead's tree holds a change to a locked path, and says which; a tree with only free files commits", () => {
  try {
    const w = started(); const wt = lead(w).worktree;
    dirty(wt, "docs/notes.md"); assert.equal(sh(wt, 'git commit -am "notes"'), "allow", "only files nobody owns");
    dirty(wt, "src/ui/sneaky.ts"); const v = decide({ tool_name: "Bash", tool_input: { command: 'git commit -am "x"' }, cwd: wt } as never);
    assert.equal(v.decision, "deny"); assert.match(JSON.stringify(v), /src\/ui\/sneaky\.ts[\s\S]*team \d+ \[ui\]|team \d+ \[ui\][\s\S]*src\/ui\/sneaky\.ts/);
    assert.equal(sh(wt, 'git status'), "allow", "reading is never blocked");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ line 3: Git decides at integration
test("integration judges the ticket branch from Git: a commit the lead made inside a worker's area, the contract or the specification is refused, naming the commit and the path", () => {
  try {
    const w = started(); const L = lead(w); const wt = L.worktree; const api = w.child("api");
    w.work("api", { "src/api/a.ts": "1" });                                                                      // the worker hands off; the lead then writes where it must not
    const base = git(wt, "rev-parse", "HEAD");
    commitIn(wt, "src/ui/lead.ts", "lead wrote the ui worker's file");                                            // made by a shell the guard did not see: Git still knows
    const bad = git(wt, "rev-parse", "--short=10", "HEAD");
    const v = parentLockViolations(w.store.read(), lead(w)); assert.equal(v.length, 1); assert.match(v[0]!, new RegExp(`commit ${bad}`)); assert.match(v[0]!, /src\/ui\/lead\.ts[\s\S]*team \d+ \[ui\]/);
    refused(() => integrateChild(w.store, "T1", api.team), "PARENT_EDIT_LOCK", /nothing was integrated[\s\S]*src\/ui\/lead\.ts[\s\S]*git reset --hard/);
    assert.equal(w.child("api").state, "DONE_CHILD", "nothing was integrated"); assert.equal(git(wt, "rev-parse", "--short=10", "HEAD"), bad, "the branch was not moved by the refusal");
    assert.match(ticketStatusText(w.store, "T1"), /src\/ui\/lead\.ts/, "the status shows the same verdict before anyone tries to integrate");
    git(wt, "reset", "--hard", "-q", base);                                                                     // take the commit out of the branch
    assert.deepEqual(parentLockViolations(w.store.read(), lead(w)), []); integrateChild(w.store, "T1", api.team); assert.equal(w.child("api").state, "INTEGRATED", "authorized integration works once the branch is clean");
  } finally { reset(); }
});

test("a commit in the specification is a violation too (a change to the plan is a NEW plan with a new approval); an uncommitted locked change is refused as well", () => {
  try {
    const w = started(); const wt = lead(w).worktree; const api = w.child("api"); w.work("api", { "src/api/a.ts": "1" });
    commitIn(wt, "blueprint/current-feature.md", "# silently changed\n");
    refused(() => integrateChild(w.store, "T1", api.team), "PARENT_EDIT_LOCK", /blueprint\/current-feature\.md[\s\S]*approved specification/);
    git(wt, "reset", "--hard", "-q", "HEAD~1"); assert.deepEqual(parentLockViolations(w.store.read(), lead(w)), []);
    dirty(wt, "src/ui/half-done.ts"); assert.match(parentLockViolations(w.store.read(), lead(w)).join("\n"), /uncommitted: src\/ui\/half-done\.ts/);
    refused(() => integrateChild(w.store, "T1", api.team), "PARENT_DIRTY");                                       // the Beta.14 rule that came first: integrate from a clean branch
  } finally { reset(); }
});

test("a commit is judged against what was locked WHEN it was made: after a worker is integrated its area is free, and the engine's own integration commits are never the lead's", () => {
  try {
    const w = started(); const wt = lead(w).worktree; const api = w.child("api"), ui = w.child("ui");
    w.work("api", { "src/api/a.ts": "1" }); integrateChild(w.store, "T1", api.team);
    assert.deepEqual(parentLockViolations(w.store.read(), lead(w)), [], "the worker's own commits, merged by the engine, are authorized operations");
    commitIn(wt, "src/api/lead-fix.ts", "the lead fixes something in the now-integrated area");
    assert.deepEqual(parentLockViolations(w.store.read(), lead(w)), [], "made after the worker was integrated: allowed");
    commitIn(wt, "docs/lead.md", "free file"); assert.deepEqual(parentLockViolations(w.store.read(), lead(w)), []);
    commitIn(wt, "src/ui/too-early.ts", "ui worker is still active"); assert.equal(parentLockViolations(w.store.read(), lead(w)).length, 1);
    // integrating the rest is refused for the lock (checked before anything about the moved branch), and the first commit stays legitimate
    w.work("ui", { "src/ui/u.ts": "1" }, { handoff: false }); const refusal = (() => { try { integrateChild(w.store, "T1", ui.team); return null; } catch (e: any) { return e.code as string; } })();
    assert.ok(refusal === "PARENT_EDIT_LOCK" || refusal === "NOT_HANDED_OFF", String(refusal));
  } finally { reset(); }
});

test("finishing the record of a merge the engine already made is not blocked by the lock (a crash between the merge and the state write)", () => {
  try {
    const w = started(); const A = w.child("api").team; w.work("api", { "src/api/a.ts": "1" }); const wt = lead(w).worktree;
    git(wt, "merge", "--ff-only", "-q", git(w.child("api").worktree, "rev-parse", "HEAD"));
    assert.equal(integrateChild(w.store, "T1", A).already, true); assert.equal(w.child("api").state, "INTEGRATED");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ what the lock does not touch
test("independent teams are never locked, and a ticket's lock never reaches another ticket's or team's files", () => {
  try {
    const w = started({ independent: 2 }); const [a, b] = w.independent;
    for (const t of [a!, b!]) {
      for (const rel of ["src/api/x.ts", "src/ui/y.ts", "src/shared/types.ts", "blueprint/current-feature.md"]) assert.doesNotMatch(edit(t.worktree, "Write", join(t.worktree, rel)).text, /belongs to worker team|read-only contract of this ticket|approved specification and Blueprint's bookkeeping/, rel);
      dirty(t.worktree, "src/ui/y.ts"); assert.doesNotMatch(JSON.stringify(decide({ tool_name: "Bash", tool_input: { command: 'git commit -am "x"' }, cwd: t.worktree } as never)), /belongs to worker team|\[ui\]|\[api\]/, "the commit gate of a team knows nothing of a ticket's areas");
    }
    assert.deepEqual(lockedAreas(w.store.read(), w.store.read().tasks[a!.id]!), [], "a non-lead has no areas");
  } finally { reset(); }
});
