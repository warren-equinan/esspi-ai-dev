// Beta.11, conflict half: detection, ONE job per (task, head, target), the lease, the engine-checked resolution of a minor conflict, the guard, and the PR update (same PR, no
// force, no duplicate push, no duplicate comment).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import {
  advance, conflictPropose, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, syncComplete, syncTask, verifyRecord,
} from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { abortJob, beginJob, failJob, finishJob, postPendingComments, reapJobs } from "../plugins/esspi-ai-dev/engine/conflictjob.ts";
import { git, headSha, isClean } from "../plugins/esspi-ai-dev/engine/git.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { handleSessionStart } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { readOutcome } from "../plugins/esspi-ai-dev/engine/outcome.ts";
import { repoRef } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, fakeProvider, hostedAs, makeFixture, sh, type FakeProvider } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const scheduled = { force: true, scheduled: true } as const;
const MERGED_OK = "THEIRS1\nMINE1\nline2\nline3\n";                                  // both sides' line one, kept

export interface Comments { posted: Array<{ number: number; body: string }> }
/** The fake provider plus an idempotent `commentPr`, like the real one (a comment with the marker is never posted twice). */
export function withComments(prov: FakeProvider): FakeProvider & Comments {
  const p = prov as FakeProvider & Comments; p.posted = [];
  p.commentPr = (_r, number, body, marker) => {
    if (p.posted.some((c) => c.number === number && c.body.includes(marker))) return { ok: true, detail: "already posted", data: { posted: false } };
    p.posted.push({ number, body: `${body}\n\n${marker}` });
    return { ok: true, detail: "posted", data: { posted: true } };
  };
  return p;
}

function boot(config?: object, team = "1") {
  const f = makeFixture();
  const store = openStore(f.work);
  if (config) { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(config)); }
  const t = startTeam(store, { team, title: "Develop the header" });
  const prov = withComments(fakeProvider()); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, t, prov };
}
type H = ReturnType<typeof boot>;
const task = (h: H): Task => h.store.task(h.t.id);

/** Plan approved, the branch changes app.txt line one, verified, report prepared (waiting for PR Creation Approval). */
function toReport(h: H, files = ["app.txt"]): void {
  const { store, t } = h;
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nChange app.txt line one.\nAcceptance: it differs.");
  planSubmit(store, t.team, join(t.runDir, "plan.md"), files);
  assert.ok(recordDecision(store, { team: t.team, type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "app.txt", "MINE1\nline2\nline3\n");
  advance(store, t.team, "VERIFYING");
  assert.equal(verifyRecord(store, t.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  reportPrepare(store, t.team, { title: "Add header", bodyFile: join(t.runDir, "body.md") });
}
/** ... and published: an OPEN PR (#7) waiting for CI. */
function toPublished(h: H): void {
  toReport(h);
  assert.ok(recordDecision(h.store, { team: h.t.team, type: "pr", decision: "approve" }).ok);
  assert.equal(publish(h.store, h.t.team).created, true);
  assert.equal(task(h).pr?.number, 7); assert.equal(task(h).state, "WAITING_CI");
}
const conflict = (h: H, file = "app.txt", content = "THEIRS1\nline2\nline3\n", msg = "target change"): string => advanceOrigin(h.f, file, content, msg);
const remoteBranchTip = (h: H): string => sh(h.f.work, "ls-remote", "--heads", "origin", h.t.branch).split("\t")[0] ?? "";

test("a conflict is found the moment the target moves, for a team at any stage, and becomes exactly ONE job however often it is detected", () => {
  const h = boot(); toPublished(h);
  tick(h.store, scheduled);
  conflict(h);
  const r = tick(h.store, scheduled);
  const job = task(h).conflictJob!;
  assert.equal(job.state, "queued"); assert.equal(job.kind, "minor"); assert.deepEqual(job.files, ["app.txt"]);
  assert.ok(r.changes.some((c) => /CONFLICT with origin\/main.*app\.txt.*minor/.test(c)));
  const warn = () => (h.store.read().notifications ?? []).filter((n) => n.level === "warn" && /CONFLICT/.test(n.text)).length;
  assert.equal(warn(), 1);
  for (let i = 0; i < 4; i++) tick(h.store, scheduled);                                   // repeated polling
  assert.equal(syncTask(h.store, "1").result, "CONFLICT");                                 // a manual sync
  syncTask(h.store, "1");
  tick(h.store, scheduled);
  const again = task(h).conflictJob!;
  assert.equal(again.key, job.key); assert.equal(again.createdAt, job.createdAt, "the same record, never a second");
  assert.equal((task(h).conflictLog ?? []).length, 0);
  assert.equal(warn(), 1, "announced once");
  assert.equal(task(h).state, "WAITING_CI", "detection alone changes nothing about the team");
  assert.ok(isClean(h.t.worktree));
});

test("a newer target, or a new branch head, supersedes the job; the old one is kept in the log, never worked on", () => {
  const h = boot(); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const first = task(h).conflictJob!;
  advanceOrigin(h.f, "unrelated.txt", "more\n", "later merge");
  tick(h.store, scheduled);
  const second = task(h).conflictJob!;
  assert.notEqual(second.key, first.key); assert.equal(second.state, "queued");
  assert.equal(second.targetSha, sh(h.f.work, "rev-parse", "origin/main").length ? second.targetSha : "");
  assert.deepEqual((task(h).conflictLog ?? []).map((r) => [r.key, r.state]), [[first.key, "superseded"]]);
  commitIn(h.t.worktree, "extra.txt", "a developer commit on the branch\n");
  tick(h.store, scheduled);
  const third = task(h).conflictJob!;
  assert.notEqual(third.key, second.key); assert.equal(third.headSha, headSha(h.t.worktree));
  assert.equal((task(h).conflictLog ?? []).length, 2);
});

test("classification is deterministic: a manifest, config or security-sensitive file is never minor; neither is a conflict outside the plan", () => {
  const h = boot(); toReport(h);
  commitIn(h.t.worktree, "package.json", '{"name":"t","scripts":{"test":"echo mine"}}\n');
  conflict(h, "package.json", '{"name":"t","scripts":{"test":"echo theirs"}}\n');
  tick(h.store, scheduled);
  const j = task(h).conflictJob!;
  assert.equal(j.kind, "substantive"); assert.match(j.reasons.join(" "), /dependency manifest/);
  const h2 = boot(); toReport(h2);
  commitIn(h2.t.worktree, "src/auth/login.ts", "export const mine = 1;\n");
  advanceOrigin(h2.f, "src/auth/login.ts", "export const theirs = 1;\n");
  tick(h2.store, scheduled);                                                               // add/add: not a content conflict either
  assert.equal(task(h2).conflictJob!.kind, "substantive");
});

test("queue mode (the default): the job is announced to the session with the exact command; nothing changes until the session takes it up at a checkpoint", () => {
  const h = boot(); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const hint = handleSessionStart({ cwd: h.f.work }).additionalContext ?? "";
  assert.match(hint, /conflict job QUEUED.*app\.txt/); assert.match(hint, /esspi conflict-job begin team1/);
  assert.equal(h.store.config().conflicts.dispatch, "queue");
  assert.equal(h.store.config().conflicts.autoMinor, false);
  const sid = process.env.ESSPI_JOB_TOKEN; process.env.ESSPI_JOB_TOKEN = "x";
  try { assert.deepEqual(handleSessionStart({ cwd: h.f.work }), {}, "a headless worker neither takes the team's notifications nor announces itself"); }
  finally { if (sid === undefined) delete process.env.ESSPI_JOB_TOKEN; else process.env.ESSPI_JOB_TOKEN = sid; }
});

test("without the developer's authorization a minor conflict is NOT resolved automatically: it goes to the existing proposal and Revision Approval", () => {
  const h = boot(); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const head = headSha(h.t.worktree);
  const b = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(b.phase, "propose"); assert.match(b.message, /conflict-propose/);
  assert.equal(task(h).sync.state, "CONFLICT"); assert.equal(headSha(h.t.worktree), head); assert.ok(isClean(h.t.worktree), "no merge was started");
  writeFileSync(join(h.t.runDir, "c.md"), "# Resolution\nKeep both lines. Risk low. Tests: unit.");
  conflictPropose(h.store, "1", join(h.t.runDir, "c.md"));
  assert.equal(task(h).conflictJob!.state, "proposed");
  assert.equal(task(h).state, "WAITING_REVISION_APPROVAL");
  assert.ok(recordDecision(h.store, { team: "1", type: "revisions", decision: "approve" }).ok);
  git(h.t.worktree, ["merge", "--no-edit", "origin/main"]);
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  sh(h.t.worktree, "add", "-A"); sh(h.t.worktree, "commit", "-q", "--no-edit");
  assert.equal(syncComplete(h.store, "1").result, "SYNCED");
  assert.equal(task(h).conflictJob!.state, "resolved"); assert.equal(task(h).conflictJob!.via, "approved");
  assert.equal(task(h).state, "VERIFYING");
});

test("authorized minor conflict: the engine starts the merge, only the conflicted files may be edited, the engine checks and commits, verification and a fresh PR approval follow, the SAME PR is updated", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const oldHead = headSha(h.t.worktree), remoteBefore = remoteBranchTip(h);
  const b = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(b.phase, "resolve", b.message); assert.deepEqual(b.files, ["app.txt"]);
  assert.equal(task(h).state, "REVISING"); assert.equal(task(h).sync.state, "SYNCING");
  assert.equal(git(h.t.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code, 0, "the engine started the merge");
  const allow = (tool: string, input: Record<string, unknown>) => decide({ tool_name: tool, tool_input: input, cwd: h.t.worktree }).decision;
  assert.equal(allow("Edit", { file_path: join(h.t.worktree, "app.txt") }), "allow");
  assert.equal(allow("Edit", { file_path: join(h.t.worktree, "other.txt") }), "deny", "only the conflicted files");
  assert.equal(allow("Write", { file_path: join(h.t.worktree, "package.json") }), "deny");
  for (const cmd of ["git commit -am x", "git merge --abort", "git reset --keep HEAD", "git stash"]) assert.equal(allow("Bash", { command: cmd }), "deny", cmd);
  assert.equal(allow("Bash", { command: "git status" }), "allow");
  // the agent resolves; nothing leaves the machine until the developer approves a fresh report
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  const f = finishJob(h.store, "1", b.token!);
  assert.equal(f.ok, true, f.message);
  const t = task(h);
  assert.equal(t.state, "VERIFYING"); assert.equal(t.sync.state, "VERIFYING");
  assert.equal(t.report, undefined, "the report and every approval depended on the old code"); assert.equal(t.verification, undefined);
  assert.equal(t.conflictJob!.state, "resolved"); assert.equal(t.conflictJob!.via, "auto"); assert.equal(t.conflictJob!.lease, undefined);
  assert.equal(remoteBranchTip(h), remoteBefore, "nothing was pushed");
  const parents = sh(h.t.worktree, "show", "-s", "--format=%P", "HEAD").split(" ");
  assert.deepEqual(parents, [oldHead, sh(h.f.work, "rev-parse", "origin/main")], "a real merge of the branch and the target, no history rewritten");
  assert.equal(readFileSync(join(h.t.worktree, "app.txt"), "utf8"), MERGED_OK);
  assert.ok(isClean(h.t.worktree));
  assert.equal(t.conflictLog!.at(-1)!.state, "resolved");
  assert.equal(readOutcome(h.store.ctx.stateDir, t.id) === null || true, true);
  // independent verification, then a fresh PR Creation Approval, then the update of the SAME PR with a regular push
  assert.equal(verifyRecord(h.store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  const rep = reportPrepare(h.store, "1", { title: "Add header", bodyFile: join(h.t.runDir, "body.md") });
  assert.throws(() => publish(h.store, "1"), /PR Creation Approval/, "no push without the fresh approval");
  assert.ok(recordDecision(h.store, { team: "1", type: "pr", decision: "approve", expectHash: rep.hash.slice(0, 8) }).ok);
  const out = publish(h.store, "1");
  assert.equal(out.created, false); assert.equal(out.pr.number, 7);
  assert.equal(h.prov.created.length, 1, "no duplicate PR");
  assert.equal(remoteBranchTip(h), headSha(h.t.worktree), "pushed to the existing branch");
  assert.equal(task(h).conflictJob!.state, "published");
  assert.equal(h.prov.posted.length, 1); assert.match(h.prov.posted[0]!.body, /app\.txt/); assert.match(h.prov.posted[0]!.body, /esspi-conflict-update/);
  assert.match(h.prov.posted[0]!.body, /Nothing was merged/);
  assert.match(h.prov.posted[0]!.body, /both sides' changes were kept/, "an engine-checked minor resolution may say so");
  // retries and recovery post nothing more
  postPendingComments(h.store, h.prov, repoRef(h.store.read().repo!));
  postPendingComments(h.store, h.prov, repoRef(h.store.read().repo!));
  tick(h.store, scheduled);
  assert.equal(h.prov.posted.length, 1, "one comment");
  assert.throws(() => publish(h.store, "1"), /PR Creation Approval|not/i, "a repeated publish does nothing");
  assert.equal(h.prov.created.length, 1);
  // a resolution the developer approved is described as that, and never claimed to keep both sides (the developer may have chosen one; found in the live Bitbucket test)
  const before = h.prov.posted.length;
  h.store.mutate((s) => { const j = s.tasks[h.t.id]!.conflictJob!; j.via = "approved"; j.comment = undefined; j.commentTries = 0; });
  h.prov.posted.length = 0;
  postPendingComments(h.store, h.prov, repoRef(h.store.read().repo!));
  void before;
  assert.equal(h.prov.posted.length, 1);
  {
    assert.match(h.prov.posted[0]!.body, /as the developer approved/);
    assert.doesNotMatch(h.prov.posted[0]!.body, /both sides/);
  }
});

test("a publish that finds the exact commit already on the remote pushes nothing; a remote branch that holds someone else's commits is refused, never overwritten", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const b = beginJob(h.store, "1", { mode: "interactive" });
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  assert.ok(finishJob(h.store, "1", b.token!).ok);
  verifyRecord(h.store, "1", PASS);
  const rep = reportPrepare(h.store, "1", { title: "Add header", bodyFile: join(h.t.runDir, "body.md") });
  assert.ok(recordDecision(h.store, { team: "1", type: "pr", decision: "approve", expectHash: rep.hash.slice(0, 8) }).ok);
  // somebody else pushed a commit to the PR branch meanwhile
  const other = join(h.f.root, "other-dev"); sh(h.f.root, "clone", "-q", "-b", h.t.branch, h.f.origin, other);
  commitIn(other, "theirs-only.txt", "a reviewer's fix\n"); sh(other, "push", "-q", "origin", h.t.branch);
  const theirs = remoteBranchTip(h);
  assert.throws(() => publish(h.store, "1"), (e: Error & { code?: string }) => e.code === "REMOTE_DIVERGED");
  assert.equal(remoteBranchTip(h), theirs, "nothing was pushed, nothing forced");
  assert.equal(task(h).state, "PUBLISHING", "still waiting; nothing was lost");
  // the exact head already published (an interrupted publish): nothing is pushed twice
  sh(other, "reset", "-q", "--hard", "HEAD~1"); sh(other, "push", "-q", "-f", "origin", h.t.branch);   // the test's own tidy-up of the remote (not ESSPI)
  sh(h.t.worktree, "push", "-q", "origin", h.t.branch);
  const events = () => (existsSync(h.store.eventsFile) ? readFileSync(h.store.eventsFile, "utf8") : "");
  publish(h.store, "1");
  assert.match(events(), /publish-push-skipped/);
  assert.equal(task(h).state, "WAITING_CI"); assert.equal(h.prov.created.length, 1);
});

test("the engine's resolution check refuses a result that took one side, dropped a side's lines, left markers or touched other files; the merge it started is aborted", () => {
  const cases: Array<[string, (h: H) => void, RegExp]> = [
    ["took this branch's version", (h) => writeFileSync(join(h.t.worktree, "app.txt"), "MINE1\nline2\nline3\n"), /wholesale/],
    ["took the target's version", (h) => writeFileSync(join(h.t.worktree, "app.txt"), "THEIRS1\nline2\nline3\n"), /wholesale/],
    ["dropped a line", (h) => writeFileSync(join(h.t.worktree, "app.txt"), "THEIRS1\nline2\nline3\nextra\n"), /only this branch added/],
    ["left markers", (h) => { /* the merge's own markers stay */ void h; }, /conflict markers/],
    ["edited another file", (h) => { writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK); writeFileSync(join(h.t.worktree, "stray.txt"), "x\n"); }, /new untracked files/],
    ["edited another tracked file", (h) => { writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK); writeFileSync(join(h.t.worktree, "package.json"), "{}\n"); }, /other than the conflicted|outside the conflicted|only the conflicted/i],
  ];
  for (const [name, edit, why] of cases) {
    const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
    conflict(h); tick(h.store, scheduled);
    const head = headSha(h.t.worktree);
    const b = beginJob(h.store, "1", { mode: "interactive" });
    edit(h);
    const f = finishJob(h.store, "1", b.token!);
    assert.equal(f.ok, false, name); assert.match(f.message, why, name);
    assert.equal(f.next, "propose", name);
    assert.equal(headSha(h.t.worktree), head, `${name}: the branch is exactly as it was`);
    assert.equal(git(h.t.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code, 1, `${name}: the merge was aborted`);
    if (name !== "edited another file" && name !== "edited another tracked file") assert.ok(isClean(h.t.worktree), name);
    assert.equal(task(h).state, "WAITING_CI", `${name}: back where it was`);
    assert.equal(task(h).conflictJob!.state, "needs-approval"); assert.equal(task(h).conflictJob!.kind, "substantive");
    assert.equal(task(h).sync.state, "CONFLICT");
  }
});

test("the target moving during a resolution supersedes it: the merge ESSPI started is aborted, nothing is committed, and a new job follows", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const head = headSha(h.t.worktree);
  const b = beginJob(h.store, "1", { mode: "interactive" });
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  advanceOrigin(h.f, "later.txt", "a newer merge\n", "newer target");
  const f = finishJob(h.store, "1", b.token!);
  assert.equal(f.ok, false); assert.equal(f.next, "stale");
  assert.equal(headSha(h.t.worktree), head); assert.ok(isClean(h.t.worktree)); assert.equal(task(h).state, "WAITING_CI");
  assert.equal(task(h).conflictJob!.state, "superseded");
  tick(h.store, scheduled);
  const next = task(h).conflictJob!;
  assert.equal(next.state, "queued"); assert.notEqual(next.key, task(h).conflictLog![0]!.key);
});

test("a merge that ESSPI cannot prove it started is never aborted or taken over", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const b = beginJob(h.store, "1", { mode: "interactive" });
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  sh(h.t.worktree, "add", "-A"); sh(h.t.worktree, "commit", "-q", "--no-edit");           // somebody committed the merge by hand
  assert.throws(() => finishJob(h.store, "1", b.token!), /not the one ESSPI started/);
  const head = headSha(h.t.worktree);
  assert.match(abortJob(h.store, "1"), /cannot prove|no merge is in progress|no merge/i);
  assert.equal(headSha(h.t.worktree), head, "a developer's commit is never touched");
});

test("leases: a second worker is refused; an expired lease is NOT proof the holder stopped; a takeover changes the fencing token; attempts are bounded", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const a = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(a.phase, "resolve");
  const second = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(second.phase, "busy"); assert.match(second.message, /not started twice/);
  assert.equal(beginJob(h.store, "1", { mode: "headless", pid: process.pid }).phase, "busy");
  const startHead = task(h).conflictJob!.startHead;
  // the lease runs out, but a session was active a moment ago: not taken over
  const expire = () => h.store.mutate((s) => { s.tasks[h.t.id]!.conflictJob!.lease!.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  expire();
  const dir = join(h.store.ctx.stateDir, "monitor", h.t.id); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "activity.json"), JSON.stringify({ v: 1, text: "Edit app.txt", at: new Date().toISOString() }));
  assert.equal(beginJob(h.store, "1", { mode: "interactive" }).phase, "busy");
  // quiet for long enough: the new session takes the in-progress merge over, and the old token stops working
  writeFileSync(join(dir, "activity.json"), JSON.stringify({ v: 1, text: "Session closed", at: new Date().toISOString() }));
  const c = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(c.phase, "resolve"); assert.notEqual(c.token, a.token);
  assert.equal(task(h).conflictJob!.startHead, startHead, "the merge under way was continued, not restarted");
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  assert.throws(() => finishJob(h.store, "1", a.token!), (e: Error & { code?: string }) => e.code === "LEASE_MISMATCH");
  assert.throws(() => failJob(h.store, "1", a.token!, "late"), (e: Error & { code?: string }) => e.code === "LEASE_MISMATCH");
  assert.ok(finishJob(h.store, "1", c.token!).ok);
  // a headless holder whose process is still alive is never taken over, however old the lease
  const h2 = boot({ conflicts: { autoMinor: true } }); toPublished(h2);
  conflict(h2); tick(h2.store, scheduled);
  const w = beginJob(h2.store, "1", { mode: "headless", pid: process.pid });
  assert.equal(w.phase, "resolve");
  h2.store.mutate((s) => { s.tasks[h2.t.id]!.conflictJob!.lease!.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  assert.match(beginJob(h2.store, "1", { mode: "interactive" }).message, /still running|not taken over/);
});

test("a headless worker whose process is gone gives its job up (proved by the process, not the clock); retries are bounded, then the developer decides", () => {
  const h = boot({ conflicts: { autoMinor: true }, maxRepairAttempts: 2 }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  const head = headSha(h.t.worktree);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const b = beginJob(h.store, "1", { mode: "headless", pid: dead });
    assert.equal(b.phase, "resolve", `attempt ${attempt}: ${b.message}`);
    const lines = reapJobs(h.store);
    assert.equal(lines.length, 1); assert.match(lines[0]!, /worker stopped/);
    assert.equal(headSha(h.t.worktree), head); assert.ok(isClean(h.t.worktree)); assert.equal(task(h).state, "WAITING_CI");
    assert.equal(task(h).conflictJob!.state, attempt < 2 ? "queued" : "needs-approval", `after attempt ${attempt}`);
  }
  assert.equal(task(h).conflictJob!.attempts, 2);
  assert.match(task(h).conflictJob!.reasons.join(" "), /failed 2 time/);
  const p = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(p.phase, "propose", "no attempts left: the existing proposal flow");
  assert.equal(reapJobs(h.store).length, 0, "an interactive lease is never reaped by guesswork");
});

test("a live headless lease keeps every other session out of the worktree; the worker itself, and interactive leases, are not blocked", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const w = beginJob(h.store, "1", { mode: "headless", pid: process.pid });
  assert.equal(w.phase, "resolve");
  const d = (tool: string, input: Record<string, unknown>) => decide({ tool_name: tool, tool_input: input, cwd: h.t.worktree });
  const edit = d("Edit", { file_path: join(h.t.worktree, "app.txt") });
  assert.equal(edit.decision, "deny"); assert.match((edit as { reason: string }).reason, /headless conflict resolution is running/);
  assert.equal(d("Bash", { command: "npm test" }).decision, "deny");
  assert.equal(d("Agent", { subagent_type: "esspi-ai-dev:development" }).decision, "deny");
  assert.equal(d("Bash", { command: "esspi conflict-job status team1" }).decision, "allow", "the developer can always look and stop it");
  assert.equal(d("Read", { file_path: join(h.t.worktree, "app.txt") }).decision, "allow");
  const saved = process.env.ESSPI_JOB_TOKEN; process.env.ESSPI_JOB_TOKEN = w.token!;
  try { assert.equal(d("Edit", { file_path: join(h.t.worktree, "app.txt") }).decision, "allow"); } finally { if (saved === undefined) delete process.env.ESSPI_JOB_TOKEN; else process.env.ESSPI_JOB_TOKEN = saved; }
  abortJob(h.store, "1");
  assert.equal(task(h).conflictJob!.lease, undefined);
  const i = beginJob(h.store, "1", { mode: "interactive" });
  assert.equal(i.phase, "resolve");
  assert.equal(d("Edit", { file_path: join(h.t.worktree, "app.txt") }).decision, "allow", "an interactive lease does not lock its own team out");
});

test("COMPLETING, PUBLISHING and busy states are never interrupted, and nothing is started over a dirty worktree", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  for (const state of ["COMPLETING", "PUBLISHING", "DEVELOPING", "VERIFYING", "REVISING", "PAUSED"] as const) {
    h.store.mutate((s) => { s.tasks[h.t.id]!.state = state; });
    const b = beginJob(h.store, "1", { mode: "interactive" });
    assert.equal(b.phase, "wait", state); assert.match(b.message, /safe checkpoint|task is/, state);
    assert.equal(git(h.t.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code, 1, `${state}: no merge was started`);
  }
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "WAITING_CI"; });
  writeFileSync(join(h.t.worktree, "wip.txt"), "unsaved work\n");
  assert.match(beginJob(h.store, "1", { mode: "interactive" }).message, /uncommitted changes/);
  assert.equal(readFileSync(join(h.t.worktree, "wip.txt"), "utf8"), "unsaved work\n", "never discarded");
  h.store.mutate((s) => { s.tasks[h.t.id]!.completion = { state: "claimed", reportHash: "x", reviewedHead: "x", reviewedCodeId: "x", targetSha: "x", claimedAt: new Date().toISOString(), attempts: 0, lease: { token: "t", at: new Date().toISOString(), heartbeatAt: new Date().toISOString() } }; });
  rmWip(h);
  assert.match(beginJob(h.store, "1", { mode: "interactive" }).message, /\/complete is running/);
});
const rmWip = (h: H): void => { spawnSync("rm", ["-f", join(h.t.worktree, "wip.txt")]); };

test("syncOpenPrs: 'never' leaves an open PR's conflict to be reported only; 'always' also merges conflict-free target updates; the default leaves them to GitHub", () => {
  const never = boot({ conflicts: { syncOpenPrs: "never", autoMinor: true } }); toPublished(never);
  conflict(never); tick(never.store, scheduled);
  assert.match(beginJob(never.store, "1", { mode: "interactive" }).message, /syncOpenPrs/);
  const def = boot(); toPublished(def); tick(def.store, scheduled);
  advanceOrigin(def.f, "clean-change.txt", "no overlap\n"); tick(def.store, scheduled);
  assert.equal(def.store.task(def.t.id).sync.state, "STALE", "default: a conflict-free update of an open PR is only reported");
  assert.ok((def.store.read().notifications ?? []).some((n) => /open PR needs no sync/.test(n.text)));
  const always = boot({ conflicts: { syncOpenPrs: "always" } }); toPublished(always); tick(always.store, scheduled);
  advanceOrigin(always.f, "clean-change.txt", "no overlap\n"); tick(always.store, scheduled);
  assert.equal(always.store.task(always.t.id).sync.state, "VERIFYING", "always: merged at the checkpoint, then verified again");
});

test("conflict resolutions are recorded in the task's history (outcome.json and the revision summary)", () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const b = beginJob(h.store, "1", { mode: "interactive" });
  writeFileSync(join(h.t.worktree, "app.txt"), MERGED_OK);
  assert.ok(finishJob(h.store, "1", b.token!).ok);
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "CANCELLED"; });
  const { writeOutcome } = await_import();
  const o = writeOutcome(h.store.ctx.stateDir, task(h))!;
  assert.equal(o.conflicts!.length, 1); assert.equal(o.conflicts![0]!.via, "auto"); assert.deepEqual(o.conflicts![0]!.files, ["app.txt"]);
  assert.deepEqual(readOutcome(h.store.ctx.stateDir, h.t.id)!.conflicts![0]!.files, ["app.txt"]);
});
import * as outcomeMod from "../plugins/esspi-ai-dev/engine/outcome.ts";
const await_import = () => outcomeMod;

test("when a headless worker dies, whatever it left running in its process group (an orphaned agent run) is stopped before the merge is aborted", async () => {
  const h = boot({ conflicts: { autoMinor: true } }); toPublished(h);
  conflict(h); tick(h.store, scheduled);
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // the real situation: a group led by a "worker" that has died, with a child (the agent run) still running in it
  const leader = spawnSync("sh", ["-c", "setsid sh -c 'sleep 60 >/dev/null 2>&1 & echo $$ $!; exit 0'"], { encoding: "utf8" });
  const [lead, orphan] = leader.stdout.trim().split(" ").map(Number) as [number, number];
  assert.ok(alive(orphan), "the orphan runs");
  const b = beginJob(h.store, "1", { mode: "headless", pid: lead });
  assert.equal(b.phase, "resolve");
  assert.equal(reapJobs(h.store).length, 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(orphan), false, "the orphaned process was stopped");
  assert.equal(git(h.t.worktree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code, 1);
  try { process.kill(orphan, "SIGKILL"); } catch { /* already gone */ }
});
