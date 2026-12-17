// Beta.13: the mandatory completion precheck and the Beta.12 state written before it existed.
//
// A completion record written by Beta.12 has no `precheckRequired` marker and no stamp (the fields did not exist). Only such a record, whose /complete was already running when the
// engine was upgraded, may be recorded without a stamp (every other rule still applies, and the exemption is logged). Every record the Beta.13 engine claims or starts carries the marker,
// so for a NEW task a missing stamp (a commit made around the guard, a lost or cleared stamp) is a failed completion, never an excuse.
// The "Beta.12 state" below is produced by taking a state the engine wrote and removing exactly the optional fields Beta.13 added; no real Beta.12 state file is committed to this repository.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { beginCompletion, completePrecheck, completionStatus, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { completeRepair } from "../plugins/esspi-ai-dev/engine/repair.ts";
import { publish } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { sh } from "./helpers.ts";
import { code, commitDecision, denyReason, esspiCli, stageComplete, task, teams, type H, type T } from "./completion-world.ts";

/** The state as Beta.12 wrote it: none of the fields added in Beta.13 (plan.deps, deps, and the completion's precheckRequired, precheck, repairs, targetSeen). */
function asBeta12(h: H, x: T): void {
  h.store.mutate((s) => {
    const t = s.tasks[x.t.id]!;
    if (t.plan) delete t.plan.deps;
    delete t.deps; delete t.repairLog;
    if (t.completion) { delete t.completion.precheckRequired; delete t.completion.precheck; delete t.completion.repairs; delete t.completion.targetSeen; }
  });
}
const events = (h: H): Array<Record<string, unknown>> => readFileSync(h.store.eventsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const rawCommit = (h: H, x: T) => sh(task(h, x).worktree, "commit", "-q", "-m", `feat: ${x.title}`);

test("a genuine Beta.12 completion (started and committed before the upgrade, no marker, no stamp) is still recorded by the unchanged strict rules, and the exemption is logged", () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  const b = beginCompletion(h.store, "1");                                                  // Beta.12: lease taken, /complete runs...
  stageComplete(h, x); rawCommit(h, x);                                                      // ...and its work commit is made (Beta.12 had no precheck and no commit gate)
  asBeta12(h, x);                                                                            // the engine is upgraded: the record is exactly what Beta.12 wrote
  const rec = task(h, x).completion!;
  assert.equal(rec.precheckRequired, undefined); assert.equal(rec.precheck, undefined);
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
  assert.equal(events(h).filter((e) => e.kind === "completion-without-precheck" && e.legacy === true).length, 1, "the exemption is visible in the events");
  assert.equal(publish(h.store, "1").created, true);
  assert.equal(task(h, x).state, "WAITING_CI");
});

test("the exemption is only about the missing stamp: a Beta.12 record whose commit breaks any other rule is refused exactly as before", () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  const b = beginCompletion(h.store, "1");
  stageComplete(h, x, { spec: "# tampered\n" }); rawCommit(h, x);                           // an archive that does not match the approved spec
  asBeta12(h, x);
  assert.ok(["COMPLETION_FAILED", "COMPLETION_MATERIAL"].includes(code(() => recordCompletion(h.store, "1", b.token)) ?? ""));
  assert.equal(task(h, x).state === "COMPLETING" || task(h, x).state === "PROPOSING_REVISIONS", true);
  assert.equal(h.prov.created.length, 0);
});

test("a NEW Beta.13 task never bypasses the precheck: a commit made around the guard (no stamp) is a failed completion, nothing is pushed, and the record says why", () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  const b = beginCompletion(h.store, "1");
  assert.equal(task(h, x).completion!.precheckRequired, true, "every record this engine claims carries the marker");
  stageComplete(h, x);
  assert.match(denyReason(commitDecision(h, x)), /complete-precheck/, "the guard refuses the commit with no stamp");
  rawCommit(h, x);                                                                           // the guard bypassed (a person at a terminal, a tool outside the hook)
  assert.equal(code(() => recordCompletion(h.store, "1", b.token)), "COMPLETION_FAILED");
  const t = task(h, x);
  assert.equal(t.state, "COMPLETING"); assert.equal(t.completion!.state, "claimed"); assert.equal(t.completion!.failure?.kind, "shape");
  assert.match(t.completion!.failure!.reason, /without a passing 'esspi complete-precheck'/);
  assert.equal(code(() => publish(h.store, "1")), "NOT_APPROVED"); assert.equal(h.prov.created.length, 0);
  assert.equal(events(h).filter((e) => e.kind === "completion-without-precheck").length, 0, "no exemption was granted or logged");
  // the way out is the existing one: a typed, developer-approved repair (read-only plan shown here), then /complete again
  const plan = completeRepair(h.store, "1", { plan: true });
  assert.deepEqual(plan.problems, [], plan.detail);
});

test("a lost or cleared stamp never excuses the commit either: the marker, not the stamp, decides", () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  const b = beginCompletion(h.store, "1"); stageComplete(h, x);
  assert.equal(completePrecheck(h.store, "1", b.token).ok, true);
  assert.equal(commitDecision(h, x).decision, "allow");
  h.store.mutate((s) => { delete s.tasks[x.t.id]!.completion!.precheck; });                    // the stamp disappears (a state edit, a bug, a restore from a backup)
  assert.match(denyReason(commitDecision(h, x)), /has not checked what this commit will contain/);
  rawCommit(h, x);
  assert.equal(code(() => recordCompletion(h.store, "1", b.token)), "COMPLETION_FAILED");
  assert.equal(task(h, x).completion!.precheckRequired, true);
});

test("a Beta.12 record whose /complete has NOT started yet is upgraded at the next begin: from then on it is a Beta.13 run", () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  asBeta12(h, x);                                                                            // claimed under Beta.12, nothing run yet
  assert.equal(task(h, x).completion!.precheckRequired, undefined);
  const b = beginCompletion(h.store, "1");
  assert.equal(task(h, x).completion!.precheckRequired, true);
  stageComplete(h, x); rawCommit(h, x);
  assert.equal(code(() => recordCompletion(h.store, "1", b.token)), "COMPLETION_FAILED");
});

test("for a Beta.12 record the commit guard still demands the precheck before any NEW commit: the exemption covers commits that already exist, not new ones", () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  const b = beginCompletion(h.store, "1"); stageComplete(h, x);                              // staged, not yet committed, when the engine is upgraded
  asBeta12(h, x);
  assert.match(denyReason(commitDecision(h, x)), /complete-precheck/);
  assert.equal(completePrecheck(h.store, "1", b.token).ok, true);
  assert.equal(commitDecision(h, x).decision, "allow");
  rawCommit(h, x);
  assert.equal(recordCompletion(h.store, "1", b.token).next, "PUBLISHING");
  assert.equal(task(h, x).completion!.precheckRequired, undefined, "a legacy record is not silently converted at record time");
});

test("a Beta.12-shaped state (none of the fields Beta.13 added) loads and answers status commands in a real process", async () => {
  const { h, xs } = teams(1); const x = xs[0]!;
  asBeta12(h, x);
  const st = await esspiCli(h.f.work, ["status"]); assert.equal(st.code, 0, st.err + st.out);
  const cs = await esspiCli(h.f.work, ["complete-status", "team1"]); assert.equal(cs.code, 0, cs.err + cs.out);
  assert.equal(completionStatus(h.store, task(h, x)).kind, "none");
});
