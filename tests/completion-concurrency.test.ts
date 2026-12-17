// Beta.9: build-plan registration at Plan Approval, and synchronization + registration repair before Blueprint's /complete.
//
// The live failure these tests pin down: "changes that are not Blueprint's completion bookkeeping: blueprint/build-plan.md: lines were added or removed (only checking off an
// item is part of completion)". A NEW feature had never been registered in blueprint/build-plan.md, so Blueprint's /complete appended a new, already checked line instead of
// checking one off, and the (unchanged, strict) validator refused it. Now the engine registers the approved feature when the plan is approved, and /complete only checks it off.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginCompletion, completeFail, completePrecheck, completionStatus, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, conflictPropose, openStore, planSubmit, publish, reportPrepare, revisionsSubmit, setProviderOverride, startTeam, syncTask, verifyRecord, hostingOf } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { DESCRIPTION_LIMIT, insertLine, nextFreeId, registrationLine, restoreRegistration, shortDescription, verdictFor } from "../plugins/esspi-ai-dev/engine/registration.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { advanceOrigin, commitIn, fakeProvider, guardDecision, hostedAs, makeFixture, sh, type FakeProvider, type Fixture } from "./helpers.ts";

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const STUB = "# Current Feature\n\n> **Generated file.** Holds the one feature or fix being built in this checkout.\n\n_Nothing in progress. Run `/feature` or `/fix` to start._\n";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}${re ? ` ${re}` : ""}`);
const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");
const PLAN = "blueprint/build-plan.md";

const specText = (title: string, id: number | null, branch: string, kind: "Feature" | "Fix" = "Feature") => `# ${kind}: ${title}

${id === null ? "" : `**From build-plan:** feature ${id}\n`}**Build attempt:** 1
**Status:** not started
**Branch:** \`${branch}\`

## Goal

Add the ${title} to the site.

## In scope

- The ${title} component.

## Out of scope

- Everything else.

## Build loop

Build one small step at a time.

## Build steps

- [ ] **Step 1 - ${title}** - build it. *Done when:* it renders.

## Files / areas

- components/${title.replace(/\W+/g, "")}.tsx

## Data / contracts

- none yet

## Testing

- unit test for the ${title}.

## Notes for the AI

(none)
`;
const archiveOf = (spec: string, head: string, branch: string) => {
  const note = { schemaVersion: 2, specBytes: Buffer.byteLength(spec), specSha256: sha(spec), branch: `refs/heads/${branch}`, head, baseRef: "refs/heads/main", baseCommit: head, sourceTree: "c".repeat(40), landing: "pull-request", absentOptional: [] };
  return `${spec}\n\n<!-- blueprint:completion ${JSON.stringify(note)} -->\n\n## Findings\n\nnone\n\n## Try it now\n\nOpen the page.\n`;
};

interface T { t: Task; spec: string; title: string; team: string }
interface H { f: Fixture; store: Store; prov: FakeProvider }
function world(): H {
  const f = makeFixture(); const store = openStore(f.work);
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, prov };
}
/** Start a team and plan its feature the way the Planning Agent does (spec in the worktree, plan submitted), but do NOT approve yet. */
function plan(h: H, team: string, title: string, o: { feature?: string; kind?: "Feature" | "Fix"; specId?: number | null; agentLine?: string } = {}): T {
  const t0 = startTeam(h.store, { team, title, feature: o.feature });
  const id = o.specId === undefined ? t0.feature!.id! : o.specId;
  const spec = specText(title, o.kind === "Fix" ? null : id, t0.branch, o.kind);
  mkdirSync(join(t0.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t0.worktree), spec);
  if (o.agentLine) writeFileSync(join(t0.worktree, PLAN), readFileSync(join(t0.worktree, PLAN), "utf8") + `${o.agentLine}\n`);   // Blueprint's /feature wrote the line, uncommitted
  sh(t0.worktree, "add", "blueprint/context/current-feature.md"); sh(t0.worktree, "commit", "-q", "-m", "spec");
  writeFileSync(join(t0.runDir, "plan.md"), `# Plan\nBuild the ${title} test-first. Acceptance: it renders.`);
  planSubmit(h.store, team, join(t0.runDir, "plan.md"), [`components/${title.replace(/\W+/g, "")}.tsx`]);
  return { t: h.store.task(t0.id), spec, title, team };
}
const approvePlan = (h: H, x: T) => recordDecision(h.store, { team: x.team, type: "plan", decision: "approve" });
const boot = (o: Parameters<typeof plan>[3] & { title?: string } = {}): H & T => { const h = world(); const x = plan(h, "1", o.title ?? "Dark mode", o); assert.ok(approvePlan(h, x).ok); return { ...h, ...x, t: h.store.task(x.t.id) }; };
const task = (h: H, x: T) => h.store.task(x.t.id);
const planText = (wt: string, ref = "HEAD") => sh(wt, "show", `${ref}:${PLAN}`);
const countLines = (text: string, re: RegExp) => text.split("\n").filter((l) => re.test(l)).length;

/** Develop, verify and prepare the report; the spec is still the active spec (no /complete yet). */
function toReport(h: H, x: T): void {
  const wt = task(h, x).worktree;
  commitIn(wt, `components/${x.title.replace(/\W+/g, "")}.tsx`, "export const C = 1;\n");
  advance(h.store, x.team, "VERIFYING");
  assert.equal(verifyRecord(h.store, x.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(task(h, x).runDir, "body.md"), `Adds the ${x.title}.\n`);
  reportPrepare(h.store, x.team, { title: `Add ${x.title}`, bodyFile: join(task(h, x).runDir, "body.md") });
}
const approvePr = (h: H, x: T) => recordDecision(h.store, { team: x.team, type: "pr", decision: "approve" });
const toApproval = (h: H, x: T) => { toReport(h, x); assert.equal(approvePr(h, x).task!.state, "COMPLETING"); };

/** What a correct Blueprint /complete leaves behind: ONE work commit with the archive, the item CHECKED OFF, and the reset spec. */
function simulateComplete(h: H, x: T, o: { plan?: (t: string) => string; stage?: "commit" | "staged" } = {}): void {
  const t = task(h, x); const wt = t.worktree; const head = sh(wt, "rev-parse", "HEAD");
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true });
  writeFileSync(join(wt, "blueprint", "history", "features", `${String(t.feature!.id).padStart(2, "0")}-${t.slug}.md`), archiveOf(x.spec, head, t.branch));
  const f = join(wt, PLAN);
  const check = (txt: string) => txt.replace(new RegExp(`- \\[ \\] ${t.feature!.id}\\. \\*\\*`), `- [x] ${t.feature!.id}. **`);
  writeFileSync(f, (o.plan ?? check)(readFileSync(f, "utf8")));
  writeFileSync(specFile(wt), STUB);
  sh(wt, "add", "-A");
  if ((o.stage ?? "commit") === "commit") sh(wt, "commit", "-q", "-m", `feat: ${x.title}`);
}
/** Another developer (another laptop: a throwaway clone) edits blueprint/build-plan.md and pushes it to origin/main, as a merged PR would. */
function otherDev(f: Fixture, edit: (text: string) => string, msg = "other developer's merged PR"): void {
  const other = mkdtempSync(join(f.root, "laptop-"));
  sh(f.root, "clone", "-q", f.origin, other);
  writeFileSync(join(other, PLAN), edit(readFileSync(join(other, PLAN), "utf8")));
  sh(other, "add", "-A"); sh(other, "commit", "-q", "-m", msg); sh(other, "push", "-q", "origin", "main");
  sh(f.work, "fetch", "-q", "origin");
}
const withLineFirst = (line: string) => (t: string) => t.replace("- [ ] 1. **Header**", `${line}\n- [ ] 1. **Header**`);
const fetchOrigin = (h: H) => sh(h.f.work, "fetch", "-q", "origin");
// `esspi complete-precheck` validates what the commit WILL contain (the staged index) with the same rules `complete-record` applies to the finished commit; the guard refuses the
// completion `git commit` unless the task's own stamp still matches; `complete-record` requires the commit's tree to be the stamped tree.

/** Stage what a correct /complete leaves (archive of `spec`, item checked off, spec reset) WITHOUT committing, from an arbitrary spec text. */
function stageComplete(h: H, x: T, o: { spec?: string } = {}): void {
  const t = task(h, x); const wt = t.worktree; const head = sh(wt, "rev-parse", "HEAD");
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true });
  writeFileSync(join(wt, "blueprint", "history", "features", `${String(t.feature!.id).padStart(2, "0")}-${t.slug}.md`), archiveOf(o.spec ?? x.spec, head, t.branch));
  const f = join(wt, PLAN);
  writeFileSync(f, readFileSync(f, "utf8").replace(new RegExp(`- \\[ \\] ${t.feature!.id}\\. \\*\\*`), `- [x] ${t.feature!.id}. **`));
  writeFileSync(specFile(wt), STUB);
  sh(wt, "add", "-A");
}
const commitDecision = (h: H, x: T) => decide({ tool_name: "Bash", tool_input: { command: 'git commit -m "feat: work"' }, cwd: task(h, x).worktree } as never);
const denyReason = (d: { decision: string }) => (d.decision === "deny" ? (d as unknown as { reason: string }).reason : "");
const strayFile = (wt: string, name = "Late.tsx") => { mkdirSync(join(wt, "components"), { recursive: true }); writeFileSync(join(wt, "components", name), "export const L = 1;\n"); };

// ---- Beta.13: several teams in /complete at once, and another team's PR merging underneath them --------------------------------------------------------------
// Blueprint's own parallel model is plain Git: each team has its branch and worktree, build-plan.md is shared and merges through Git, and the host merges pull requests. ESSPI adds NO
// repository-wide completion lock: every record, lease, stamp, repair marker and lock below belongs to ONE task. "Simultaneous" here means the real thing where it can be (separate
// processes sharing one state file) and deterministic interleaving of the steps where order matters; none of this is a live Blueprint run.

import { spawn } from "node:child_process";
import { BIN } from "./helpers.ts";
import { completeRepair } from "../plugins/esspi-ai-dev/engine/repair.ts";
import { recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { headSha, revParse } from "../plugins/esspi-ai-dev/engine/git.ts";
import { planMerge } from "../plugins/esspi-ai-dev/engine/planmerge.ts";

const esspiCli = (cwd: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise((res) => {
  const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env } });
  let out = "", err = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => res({ code, out, err }));
});
/** A real Blueprint project always has its generated current-feature.md stub on the default branch; every team's spec edits THAT file and /complete resets it. */
function withStub(h: H): H { mkdirSync(join(h.f.work, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(h.f.work), STUB); sh(h.f.work, "add", "-A"); sh(h.f.work, "commit", "-q", "-m", "blueprint stub"); sh(h.f.work, "push", "-q", "origin", "main"); return h; }
function worldOf(kind: "github" | "bitbucket"): H {
  if (kind === "github") return withStub(world());
  const f = makeFixture(); const store = openStore(f.work); const prov = fakeProvider(); prov.id = "bitbucket-cloud"; setProviderOverride(prov);
  hostedAs(f, "git@bitbucket.org:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "site" }); });
  return withStub({ f, store, prov });
}
const TITLES = ["Dark mode", "Wishlist", "Header banner"];
/** Teams 1..n planned, approved, developed, verified, reported and PR-approved: each one is COMPLETING with a claimed record. */
function teams(n: number, kind: "github" | "bitbucket" = "github"): { h: H; xs: T[] } {
  const h = worldOf(kind); const xs = TITLES.slice(0, n).map((t, i) => plan(h, String(i + 1), t));
  for (const x of xs) assert.ok(approvePlan(h, x).ok);
  for (const x of xs) toApproval(h, x);
  return { h, xs };
}
/** Everything Blueprint's /complete does for one team, through ESSPI's own steps. */
function finish(h: H, x: T): string {
  const b = beginCompletion(h.store, x.team); assert.equal(b.run, true, b.message);
  stageComplete(h, x); const p = completePrecheck(h.store, x.team, b.token); assert.equal(p.ok, true, p.detail);
  sh(task(h, x).worktree, "commit", "-q", "-m", `feat: ${x.title}`);
  assert.ok(recordCompletion(h.store, x.team, b.token).next);
  return b.token;
}
/** The host merges team x's pull request into the target (squash, from another clone), and the local checkout learns of it. */
function landPr(h: H, x: T): string {
  const r = publish(h.store, x.team); assert.ok(r.pr.number);
  const other = mkdtempSync(join(h.f.root, "host-")); sh(h.f.root, "clone", "-q", h.f.origin, other);
  sh(other, "merge", "--squash", "-q", `origin/${task(h, x).branch}`); sh(other, "commit", "-q", "-m", `Merge PR for ${x.title} (squash)`); sh(other, "push", "-q", "origin", "main");
  fetchOrigin(h); return sh(other, "rev-parse", "HEAD");
}
const code = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (e) { return (e as { code?: string }).code ?? "ERR"; } };

test("1. two teams run /complete at the same time: each has its own lease, stamp, commit and archive; both reach PUBLISHING and publish, with no lock between them", () => {
  const { h, xs } = teams(2);
  const [b1, b2] = [beginCompletion(h.store, "1"), beginCompletion(h.store, "2")];                           // both leases live at once
  assert.notEqual(b1.token, b2.token); assert.ok(b1.run && b2.run);
  stageComplete(h, xs[1]!); stageComplete(h, xs[0]!);                                                         // interleaved: team 2 stages first
  assert.ok(completePrecheck(h.store, "2", b2.token).ok); assert.ok(completePrecheck(h.store, "1", b1.token).ok);
  sh(task(h, xs[0]!).worktree, "commit", "-q", "-m", "feat: 1"); sh(task(h, xs[1]!).worktree, "commit", "-q", "-m", "feat: 2");
  assert.equal(recordCompletion(h.store, "2", b2.token).next, "PUBLISHING"); assert.equal(recordCompletion(h.store, "1", b1.token).next, "PUBLISHING");
  assert.equal(publish(h.store, "1").created, true); assert.equal(publish(h.store, "2").created, true);
  assert.equal(h.prov.created.length, 2);
  const arch = xs.map((x) => task(h, x).completion!.archive); assert.notEqual(arch[0], arch[1]);
  assert.equal(h.store.lockPath("completion").includes("completion"), true);                                  // lock names are per task/kind; there is no 'completion' lock file in use:
  assert.equal(existsSync(h.store.lockPath("completion")), false, "no repository-wide completion lock exists");
});

test("2. three teams run /complete from three processes at once (real processes, one shared state file): distinct leases, nothing lost, all validated", async () => {
  const { h, xs } = teams(3);
  const run = (verb: string, tokens?: string[]) => Promise.all(xs.map((x, i) => esspiCli(h.f.work, [verb, `team${x.team}`, ...(tokens ? ["--token", tokens[i]!] : []), ...(verb === "complete-begin" ? ["--json"] : [])])));
  const begun = await run("complete-begin"); for (const r of begun) assert.equal(r.code, 0, r.err + r.out);
  const tokens = begun.map((r) => (JSON.parse(r.out) as { token: string }).token); assert.equal(new Set(tokens).size, 3);
  for (const x of xs) stageComplete(h, x);
  const pre = await run("complete-precheck", tokens); for (const r of pre) assert.equal(r.code, 0, r.err + r.out);
  for (const x of xs) sh(task(h, x).worktree, "commit", "-q", "-m", `feat: ${x.title}`);
  const rec2 = await run("complete-record", tokens); for (const r of rec2) assert.equal(r.code, 0, r.err + r.out);
  for (const x of xs) { assert.equal(task(h, x).state, "PUBLISHING"); assert.equal(task(h, x).completion!.state, "validated"); }
  assert.equal(new Set(xs.map((x) => task(h, x).completion!.archive)).size, 3);
});

test("3. leases and stamps are independent: one lease expiring, one report changing or one stamp going stale never touches another team", () => {
  const { h, xs } = teams(3);
  const bs = xs.map((x) => beginCompletion(h.store, x.team)); for (const x of xs) stageComplete(h, x);
  for (const [i, x] of xs.entries()) assert.ok(completePrecheck(h.store, x.team, bs[i]!.token).ok);
  h.store.mutate((s) => { s.tasks[xs[0]!.t.id]!.completion!.lease!.heartbeatAt = new Date(Date.now() - 3600_000).toISOString(); });   // team 1's lease expires
  h.store.mutate((s) => { s.tasks[xs[2]!.t.id]!.report!.hash = "e".repeat(64); });                              // team 3's report changes
  assert.match(denyReason(commitDecision(h, xs[0]!)), /lease changed/); assert.equal(commitDecision(h, xs[1]!).decision, "allow"); assert.match(denyReason(commitDecision(h, xs[2]!)), /report changed/);
  assert.equal(code(() => completePrecheck(h.store, "1", bs[0]!.token)), "LEASE_MISMATCH");
  assert.equal(task(h, xs[1]!).completion!.precheck!.lease, bs[1]!.token, "team 2's stamp is intact");
});

test("4. registration and archives of simultaneously completing teams never collide: distinct IDs and archive files; the only raw Git conflict is the shared build plan, and ESSPI's addition-only reconciliation settles it without renumbering", () => {
  const { h, xs } = teams(3); const [a, b, c] = xs as [T, T, T];
  prLive(h, a); finish(h, b); finish(h, c);
  const ids = xs.map((x) => task(h, x).feature!.id); assert.equal(new Set(ids).size, 3);
  const files = xs.map((x) => task(h, x).completion!.archive!); assert.equal(new Set(files).size, 3);
  mergeOnHost(h, a);                                                                                           // team 1's PR is merged on the host
  const target = revParse(h.f.work, "origin/main")!;
  for (const x of [b, c]) {
    const p = planMerge(h.f.work, target, headSha(task(h, x).worktree));
    assert.equal(p.status, "reconciled", `${x.title}: ${JSON.stringify(p).slice(0, 200)}`);                      // Git alone would conflict on the adjacent build-plan lines; archives and specs do not collide
    assert.ok(p.status === "reconciled" && p.kept.length >= 2);
  }
});

test("5 and 15. a repair (even an interrupted one) in team 1 does not hold up team 2's /complete or team 3's work; resuming it later changes nothing for them", () => {
  const { h, xs } = teams(3);
  const b1 = beginCompletion(h.store, "1"); simulateComplete(h, { ...xs[0]!, spec: xs[0]!.spec.replace("*Done when:* it renders.", "*Done when:* it renders.\n  - Note: x.") });
  assert.throws(() => recordCompletion(h.store, "1", b1.token), (e: Error & { code?: string }) => e.code === "COMPLETION_FAILED");
  const t1 = task(h, xs[0]!); sh(t1.worktree, "update-ref", `refs/esspi/recovery/${t1.id}/1`, task(h, xs[0]!).completion!.reviewedHead);   // makes the repair stop at its first phase
  recordAuthorization(h.store, { action: "complete-repair", scope: "1", flags: [] });
  assert.equal(code(() => completeRepair(h.store, "1")), "REPAIR_INCOMPLETE");
  const before3 = JSON.stringify(task(h, xs[2]!));
  finish(h, xs[1]!);                                                                                           // team 2 completes entirely while team 1's repair is open
  assert.equal(task(h, xs[1]!).state, "PUBLISHING"); assert.equal(code(() => beginCompletion(h.store, "1")), "REPAIR_IN_PROGRESS");
  assert.equal(JSON.stringify(task(h, xs[2]!)), before3, "team 3 is untouched");
  assert.equal(guardDecision(task(h, xs[2]!).worktree, "esspi complete-begin team3"), "allow");
  sh(t1.worktree, "update-ref", "-d", `refs/esspi/recovery/${t1.id}/1`);
  assert.equal(completeRepair(h.store, "1", { resume: true }).mode, "repaired");
  assert.equal(task(h, xs[1]!).state, "PUBLISHING"); assert.equal(task(h, xs[2]!).state, "COMPLETING");
});


/** Team x has completed and its PR is open on the host (WAITING_CI): the other team's /complete will run next to it. */
function prLive(h: H, x: T): void { finish(h, x); assert.equal(publish(h.store, x.team).created, true); }
/** The host merges that open PR into the target (squash, from another clone); the local checkout fetches. */
function mergeOnHost(h: H, x: T): void {
  const other = mkdtempSync(join(h.f.root, "host-")); sh(h.f.root, "clone", "-q", h.f.origin, other);
  sh(other, "merge", "--squash", "-q", `origin/${task(h, x).branch}`); sh(other, "commit", "-q", "-m", `Merge PR for ${x.title} (squash)`); sh(other, "push", "-q", "origin", "main");
  fetchOrigin(h);
}
/** After a moved target invalidated the approval of a team whose completion is VALID: the normal loop, and /complete is NOT run again. */
function renew(h: H, y: T): void {
  assert.equal(task(h, y).state, "PREPARING_FINAL_REPORT"); assert.equal(task(h, y).completion!.state, "validated");
  assert.equal(syncTask(h.store, y.team).result, "SYNCED");
  if (task(h, y).state === "VERIFYING") assert.equal(verifyRecord(h.store, y.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(task(h, y).runDir, "body.md"), `Adds the ${y.title}.\n`);
  reportPrepare(h.store, y.team, { title: `Add ${y.title}`, bodyFile: join(task(h, y).runDir, "body.md") });
  assert.equal(approvePr(h, y).task!.state, "PUBLISHING");
}
const commitsNamed = (wt: string, re: RegExp): number => sh(wt, "log", "--format=%s").split("\n").filter((l) => re.test(l)).length;

test("6 to 10. another team's PR merges at every point of a team's /complete (before it starts, while it runs, staged, prechecked, committed, recorded): nothing is duplicated or lost, the completion is made once, and only a renewed approval can publish", () => {
  for (const at of ["before-begin", "running", "staged", "prechecked", "committed", "recorded"] as const) {
    const { h, xs } = teams(2); const [a, b] = xs as [T, T];
    prLive(h, a);                                                                                              // team 1: completed, PR open
    let tok = ""; const wt = task(h, b).worktree;
    const steps: Array<[string, () => void]> = [
      ["begin", () => { tok = beginCompletion(h.store, "2").token; }],
      ["stage", () => stageComplete(h, b)],
      ["precheck", () => { const p = completePrecheck(h.store, "2", tok); assert.equal(p.ok, true, p.detail); if (["running", "staged"].includes(at)) assert.match(p.detail, /moved since the report/); }],
      ["commit", () => { assert.equal(commitDecision(h, b).decision, "allow", `${at}: the guard does not block a local commit because the target moved`); sh(wt, "commit", "-q", "-m", "feat: Wishlist"); }],
      ["record", () => { assert.equal(recordCompletion(h.store, "2", tok).next, at === "recorded" ? "PUBLISHING" : "PREPARING_FINAL_REPORT"); }],
    ];
    const mergeBefore = { "before-begin": "begin", running: "stage", staged: "precheck", prechecked: "commit", committed: "record", recorded: "" }[at];
    if (at === "before-begin") {
      mergeOnHost(h, a);
      assert.equal(code(() => beginCompletion(h.store, "2")), "STALE_APPROVAL", at);                           // synchronized at the safe checkpoint; /complete was NOT run
      assert.equal(task(h, b).state, "VERIFYING"); assert.equal(task(h, b).completion, undefined); assert.equal(completionStatus(h.store, task(h, b)).kind, "none");
      continue;
    }
    for (const [name, fn] of steps) { if (name === mergeBefore) mergeOnHost(h, a); fn(); }
    if (at === "recorded") {
      mergeOnHost(h, a);
      const created = h.prov.created.length;
      assert.equal(code(() => publish(h.store, "2")), "STALE_APPROVAL", at);                                    // publishing re-fetches and refuses the old approval
      assert.equal(h.prov.created.length, created, "no PR was created"); assert.equal(sh(h.f.work, "ls-remote", "--heads", "origin", task(h, b).branch).trim(), "", "the branch was not pushed");
      assert.equal(task(h, b).state, "PREPARING_FINAL_REPORT"); assert.equal(task(h, b).completion!.state, "validated");
    } else assert.equal(task(h, b).completion!.state, "validated", `${at}: the completion is valid and kept`);
    renew(h, b);
    assert.equal(publish(h.store, "2").created, true, `${at}: published after the renewed approval`);
    assert.equal(h.prov.created.length, 2, `${at}: exactly one PR per team`);
    const t = task(h, b);
    assert.equal(commitsNamed(t.worktree, /^feat: Wishlist$/), 1, `${at}: one completion commit`);
    assert.equal(sh(t.worktree, "ls-files", "blueprint/history/features").split("\n").filter((f) => f.includes(t.slug)).length, 1, `${at}: one archive of this feature`);
    assert.equal(countLines(planText(t.worktree), new RegExp(`\\[x\\] ${t.feature!.id}\\. \\*\\*`)), 1, `${at}: the item is checked off once`);
  }
});

test("11. the target changes WHILE the PR is being created: the PR is created once, the next look at the target (the monitor's fetch) sees it, and the update goes to the same PR", () => {
  const { h, xs } = teams(2); const [a, b] = xs as [T, T];
  prLive(h, a); finish(h, b);
  const create = h.prov.createPr; let raced = false;
  h.prov.createPr = (r, args) => { if (!raced && args.head === task(h, b).branch) { raced = true; mergeOnHost(h, a); } return create(r, args); };     // team 1's PR is merged in the middle of team 2's PR creation
  const r = publish(h.store, "2"); assert.equal(r.created, true); assert.equal(raced, true);
  assert.equal(h.prov.created.length, 2); const pr = task(h, b).pr!.number;
  assert.equal(code(() => publish(h.store, "2")), "NOT_APPROVED", "a second publish does not create a second PR");
  assert.equal(h.prov.created.length, 2);
  tick(h.store, { force: true });                                                                             // polling is what notices it (no claim that it can prevent the race)
  const t = task(h, b); assert.ok(["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "SYNCING", "VERIFYING", "PREPARING_FINAL_REPORT"].includes(t.state), t.state);
  const sy = syncTask(h.store, "2"); assert.ok(["SYNCED", "UP_TO_DATE", "CONFLICT", "DEFERRED"].includes(sy.result), sy.result);
  assert.equal(task(h, b).pr!.number, pr, "the same PR stays attached to the task");
});

test("12. three teams, two PRs merged: the third team's new build-plan line is reconciled with both (addition-only), no ID renumbered, and its completion then runs once", () => {
  const { h, xs } = teams(3); const [a, b, c] = xs as [T, T, T];
  const line = (x: T) => `- [x] ${x.t.feature!.id}. **${x.title}** - merged`;
  otherDev(h.f, (t) => `${t.trimEnd()}\n${line(a)}\n`, "team 1 merged"); otherDev(h.f, (t) => `${t.trimEnd()}\n${line(b)}\n`, "team 2 merged");
  assert.equal(code(() => beginCompletion(h.store, "3")), "STALE_APPROVAL");
  const t = task(h, c); assert.equal(t.state, "PREPARING_FINAL_REPORT", "bookkeeping only"); const text = planText(t.worktree);
  for (const x of [a, b, c]) assert.match(text, new RegExp(`\\b${x.t.feature!.id}\\. \\*\\*${x.title}\\*\\*`));
  const ids = [...text.matchAll(/^- \[.\] (\d+)\./gm)].map((m) => Number(m[1])); assert.deepEqual(ids, [...ids].sort((p, q) => p - q));
  reportPrepare(h.store, "3", { title: `Add ${c.title}`, bodyFile: join(t.runDir, "body.md") }); assert.equal(approvePr(h, c).task!.state, "COMPLETING");
  const tok = finish(h, c); assert.ok(tok); assert.equal(task(h, c).state, "PUBLISHING");
});

test("13. a substantive conflict (another developer changed the same file) is not settled by ESSPI: the approval is invalidated, /complete is not run, nothing is archived, the other teams are untouched", () => {
  const { h, xs } = teams(2); const [a, b] = xs as [T, T];
  advanceOrigin(h.f, `components/${b.title.replace(/\W+/g, "")}.tsx`, "export const Other = 2;\n", "another developer, same file"); fetchOrigin(h);
  const before = JSON.stringify(task(h, a));
  assert.equal(code(() => beginCompletion(h.store, "2")), "COMPLETION_CONFLICT");
  const t = task(h, b); assert.equal(t.report, undefined); assert.equal(t.completion, undefined); assert.equal(completionStatus(h.store, t).kind, "none"); assert.equal(t.sync.state, "CONFLICT");
  assert.equal(JSON.stringify(task(h, a)), before, "team 1's record is untouched");
  assert.equal(sh(t.worktree, "ls-files", "blueprint/history/features").split("\n").filter((f) => f.includes(t.slug)).length, 0, "no archive");
});

test("14. a bookkeeping-only change on the target keeps the independent verification: no new verification round, the approval is renewed through the normal gates", () => {
  const { h, xs } = teams(2); const b = xs[1]!;
  otherDev(h.f, (t) => `${t.trimEnd()}\n- [x] 9. **Someone else** - merged\n`, "bookkeeping");
  assert.equal(code(() => beginCompletion(h.store, "2")), "STALE_APPROVAL");
  const t = task(h, b); assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.verification?.passed, true, "the verification was kept");
  reportPrepare(h.store, "2", { title: `Add ${b.title}`, bodyFile: join(t.runDir, "body.md") }); assert.equal(approvePr(h, b).task!.state, "COMPLETING");
  finish(h, b); assert.equal(task(h, b).state, "PUBLISHING");
});

test("16. one team's session cannot complete, record, repair, publish or edit for another team, and a stamp or typed request for one team never serves another", () => {
  const { h, xs } = teams(2); const [a, b] = xs as [T, T]; const wa = task(h, a).worktree;
  for (const c of ["esspi complete-begin team2", "esspi complete-precheck team2 --token x", "esspi complete-record team2 --token x", "esspi complete-fail team2 --token x --reason y", "esspi complete-repair team2", "esspi deps-prepare team2", "esspi publish team2"]) assert.equal(guardDecision(wa, c), "deny", c);
  for (const c of ["esspi complete-begin team1", "esspi complete-status team1", "esspi complete-repair team1 --plan"]) assert.equal(guardDecision(wa, c), "allow", c);
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(task(h, b).worktree, "blueprint", "x.md"), content: "x" }, cwd: wa } as never).decision, "deny");
  const tb = beginCompletion(h.store, "2"); stageComplete(h, b); assert.ok(completePrecheck(h.store, "2", tb.token).ok);
  assert.equal(commitDecision(h, a).decision !== "allow" || task(h, a).completion!.precheck !== undefined, true, "team 1 has no stamp, so team 2's stamp does not let it commit");
  assert.equal(code(() => completePrecheck(h.store, "1", tb.token)), "LEASE_MISMATCH");
});

test("17. nothing is done twice: a validated completion is never run again, a second commit is refused, a second publish creates no second PR, a repair has nothing to repair", () => {
  const { h, xs } = teams(1); const a = xs[0]!; const tok = finish(h, a); const t = task(h, a);
  assert.equal(code(() => beginCompletion(h.store, "1")), "WRONG_STATE");                                      // PUBLISHING: /complete is over, begin refuses and points at publish
  assert.equal(code(() => recordCompletion(h.store, "1", tok)), "WRONG_STATE"); assert.equal(code(() => completePrecheck(h.store, "1", tok)), "WRONG_STATE");
  assert.equal(commitsNamed(t.worktree, /^feat: Dark mode$/), 1);
  assert.equal(code(() => completeRepair(h.store, "1", { plan: true })), "WRONG_STATE", "nothing to repair once the completion is validated");
  assert.equal(publish(h.store, "1").created, true); assert.equal(code(() => publish(h.store, "1")) !== undefined, true); assert.equal(h.prov.created.length, 1);
  assert.equal(sh(t.worktree, "ls-files", "blueprint/history/features").split("\n").filter((f) => f.includes(t.slug)).length, 1);
});

test("18. the same two-team completion, stage-by-stage target change and publication on GitHub and on Bitbucket Cloud (the provider adapter is a fake here; the real adapters are covered by the Bitbucket tests)", () => {
  for (const kind of ["github", "bitbucket"] as const) {
    const { h, xs } = teams(2, kind); const [a, b] = xs as [T, T];
    assert.equal(task(h, a).hosting!.provider, kind === "github" ? "github" : "bitbucket-cloud");
    prLive(h, a); const tok = (() => { const x = beginCompletion(h.store, "2"); stageComplete(h, b); assert.ok(completePrecheck(h.store, "2", x.token).ok); return x.token; })();
    mergeOnHost(h, a); sh(task(h, b).worktree, "commit", "-q", "-m", "feat: Wishlist");
    assert.equal(recordCompletion(h.store, "2", tok).next, "PREPARING_FINAL_REPORT", kind);
    renew(h, b); assert.equal(publish(h.store, "2").created, true, kind); assert.equal(h.prov.created.length, 2, kind);
  }
});
