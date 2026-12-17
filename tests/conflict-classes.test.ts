// Beta.13, improvement 6: ONE conflict vocabulary. A minor conflict that is not authorized for automatic resolution is never described as plain "minor"; substantive and
// unclassified conflicts say they need the developer; every surface (sync result, monitor note, status line, job line, begin message) uses the same four classes.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginJob, CONFLICT_CLASS_TEXT, conflictClass, conflictLabel, conflictText, ensureJob, jobLine } from "../plugins/esspi-ai-dev/engine/conflictjob.ts";
import { advance, openStore, planSubmit, setProviderOverride, startTeam, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import type { ConflictJob, MergeCheck, Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, fakeProvider, hostedAs, makeFixture } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const scheduled = { force: true, scheduled: true } as const;
const job = (over: Partial<ConflictJob>): ConflictJob => ({ key: "k", targetSha: "a".repeat(40), headSha: "b".repeat(40), files: ["app.txt"], kind: "minor", reasons: [], state: "queued", attempts: 0, createdAt: "t", updatedAt: "t", ...over });

test("conflictClass: four classes, derived from the engine's classification AND the developer's authorization (never stored, so a config change shows at once)", () => {
  assert.equal(conflictClass(job({ kind: "minor", auto: true })), "minor-auto");
  assert.equal(conflictClass(job({ kind: "minor", auto: false })), "minor-needs-decision");
  assert.equal(conflictClass(job({ kind: "minor" })), "minor-needs-decision", "a Beta.12 job with no recorded authorization is described conservatively");
  assert.equal(conflictClass(job({ kind: "minor", auto: true, state: "needs-approval" })), "minor-needs-decision", "automatic resolution was tried or refused: it is the developer's now");
  assert.equal(conflictClass(job({ kind: "substantive", auto: true })), "substantive");
  assert.equal(conflictClass(job({ kind: "substantive", unclassified: true, auto: true })), "unclassified");
  assert.equal(conflictClass(job({ kind: "minor", unclassified: true, auto: true })), "unclassified", "an unclassified conflict is never treated as minor");
  assert.equal(new Set(Object.values(CONFLICT_CLASS_TEXT)).size, 4);
});

test("labels: minor says whether it is automatic, substantive carries the engine's reason, and a Beta.12 job record (no new fields) renders without error", () => {
  const task = { team: "1", targetRef: "origin/main" } as Task;
  assert.equal(conflictLabel(job({ auto: true })), "minor, automatic");
  assert.equal(conflictLabel(job({ auto: false })), "minor, your decision");
  assert.equal(conflictLabel(job({ kind: "substantive", reasons: ["package.json is a manifest"] })), "substantive (package.json is a manifest)");
  assert.equal(conflictLabel(job({ unclassified: true })), "unclassified");
  assert.match(conflictText(task, job({ auto: true })), /: minor: ESSPI resolves it automatically, as you authorized$/);
  assert.match(conflictText(task, job({ auto: false })), /: minor, but automatic resolution is not authorized \(or did not succeed\): it needs your decision$/);
  assert.match(conflictText(task, job({ kind: "substantive", reasons: ["package.json is a manifest"] })), /: substantive: it needs your decision \(package\.json is a manifest\)$/);
  const old = job({}); delete (old as Partial<ConflictJob>).auto; delete (old as Partial<ConflictJob>).unclassified;
  assert.match(jobLine({ conflictJob: old } as Task) ?? "", /conflict job QUEUED \(minor, your decision, 1 file\(s\)/);
});

test("ensureJob: a merge check with no classification becomes an UNCLASSIFIED job that needs the developer, with a reason; the authorization is recorded and refreshed", () => {
  const t = { id: "T1", team: "1", targetRef: "origin/main" } as Task;
  const check = (over: Partial<MergeCheck>): MergeCheck => ({ targetSha: "c".repeat(40), headSha: "d".repeat(40), status: "conflict", files: ["x.ts"], at: "t", ...over });
  assert.equal(ensureJob(t, check({}), true), "created");
  assert.equal(t.conflictJob!.unclassified, true); assert.equal(conflictClass(t.conflictJob!), "unclassified");
  assert.match(t.conflictJob!.reasons[0]!, /could not classify/);
  const t2 = { id: "T2", team: "2", targetRef: "origin/main" } as Task;
  ensureJob(t2, check({ kind: "minor", reasons: [] }), false);
  assert.equal(conflictClass(t2.conflictJob!), "minor-needs-decision");
  assert.equal(ensureJob(t2, check({ kind: "minor", reasons: [] }), true), "same");
  assert.equal(conflictClass(t2.conflictJob!), "minor-auto", "the same job shows the developer's current authorization");
});

function boot(config?: object) {
  const f = makeFixture(); const store = openStore(f.work);
  if (config) { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(config)); }
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  setProviderOverride(fakeProvider()); hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nChange app.txt line one.\nAcceptance: it differs.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["app.txt"]); recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  commitIn(t.worktree, "app.txt", "MINE1\nline2\nline3\n");
  advance(store, "1", "VERIFYING"); verifyRecord(store, "1", PASS);                       // PREPARING_FINAL_REPORT: a state in which a synchronization runs now (DEVELOPING and VERIFYING defer it)
  advanceOrigin(f, "app.txt", "THEIRS1\nline2\nline3\n", "target change");
  return { f, store, t };
}

test("end to end, NOT authorized: sync result, monitor note, job line and begin message all say the minor conflict needs the developer's decision", () => {
  const { store, t } = boot();
  tick(store, scheduled);                                                                  // the monitor finds it first and announces it once
  const note = (store.read().notifications ?? []).find((n) => /CONFLICT/.test(n.text));
  assert.ok(note, "the monitor announced the conflict"); assert.match(note.text, /not authorized/);
  assert.match(jobLine(store.task(t.id)) ?? "", /minor, your decision/);
  const b = beginJob(store, "1", { mode: "interactive" });
  const r = syncTask(store, "1");                                                          // ...and a manual sync reports the same class for the same job
  assert.equal(r.result, "CONFLICT");
  assert.match(r.detail, /This conflict is minor, but automatic resolution is not authorized \(or did not succeed\): it needs your decision\./);
  assert.equal(b.phase, "propose", b.message); assert.match(b.message, /^This conflict is minor, but automatic resolution is not authorized/); assert.doesNotMatch(b.message, /it is not a minor conflict/);
});

test("end to end, AUTHORIZED (conflicts.autoMinor): the same conflict is described as automatic", () => {
  const { store, t } = boot({ conflicts: { autoMinor: true } });
  const r = syncTask(store, "1");
  assert.equal(r.result, "CONFLICT");
  assert.match(r.detail, /This conflict is minor: ESSPI resolves it automatically, as you authorized\./);
  assert.match(jobLine(store.task(t.id)) ?? "", /minor, automatic/);
});
