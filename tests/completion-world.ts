// Shared fixtures for the Beta.13 completion tests: teams planned, approved and COMPLETING on a fake host, the Blueprint stub, and helpers that perform what Blueprint's /complete leaves behind.
// Not a test file. (Copied from completion-concurrency.test.ts, which keeps its own copy.)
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

export const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
export const STUB = "# Current Feature\n\n> **Generated file.** Holds the one feature or fix being built in this checkout.\n\n_Nothing in progress. Run `/feature` or `/fix` to start._\n";
export const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}${re ? ` ${re}` : ""}`);
export const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");
export const PLAN = "blueprint/build-plan.md";

export const specText = (title: string, id: number | null, branch: string, kind: "Feature" | "Fix" = "Feature") => `# ${kind}: ${title}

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
export const archiveOf = (spec: string, head: string, branch: string) => {
  const note = { schemaVersion: 2, specBytes: Buffer.byteLength(spec), specSha256: sha(spec), branch: `refs/heads/${branch}`, head, baseRef: "refs/heads/main", baseCommit: head, sourceTree: "c".repeat(40), landing: "pull-request", absentOptional: [] };
  return `${spec}\n\n<!-- blueprint:completion ${JSON.stringify(note)} -->\n\n## Findings\n\nnone\n\n## Try it now\n\nOpen the page.\n`;
};

export interface T { t: Task; spec: string; title: string; team: string }
export interface H { f: Fixture; store: Store; prov: FakeProvider }
export function world(): H {
  const f = makeFixture(); const store = openStore(f.work);
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, prov };
}
/** Start a team and plan its feature the way the Planning Agent does (spec in the worktree, plan submitted), but do NOT approve yet. */
export function plan(h: H, team: string, title: string, o: { feature?: string; kind?: "Feature" | "Fix"; specId?: number | null; agentLine?: string } = {}): T {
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
export const approvePlan = (h: H, x: T) => recordDecision(h.store, { team: x.team, type: "plan", decision: "approve" });
export const boot = (o: Parameters<typeof plan>[3] & { title?: string } = {}): H & T => { const h = world(); const x = plan(h, "1", o.title ?? "Dark mode", o); assert.ok(approvePlan(h, x).ok); return { ...h, ...x, t: h.store.task(x.t.id) }; };
export const task = (h: H, x: T) => h.store.task(x.t.id);
export const planText = (wt: string, ref = "HEAD") => sh(wt, "show", `${ref}:${PLAN}`);
export const countLines = (text: string, re: RegExp) => text.split("\n").filter((l) => re.test(l)).length;

/** Develop, verify and prepare the report; the spec is still the active spec (no /complete yet). */
export function toReport(h: H, x: T): void {
  const wt = task(h, x).worktree;
  commitIn(wt, `components/${x.title.replace(/\W+/g, "")}.tsx`, "export const C = 1;\n");
  advance(h.store, x.team, "VERIFYING");
  assert.equal(verifyRecord(h.store, x.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(task(h, x).runDir, "body.md"), `Adds the ${x.title}.\n`);
  reportPrepare(h.store, x.team, { title: `Add ${x.title}`, bodyFile: join(task(h, x).runDir, "body.md") });
}
export const approvePr = (h: H, x: T) => recordDecision(h.store, { team: x.team, type: "pr", decision: "approve" });
export const toApproval = (h: H, x: T) => { toReport(h, x); assert.equal(approvePr(h, x).task!.state, "COMPLETING"); };

/** What a correct Blueprint /complete leaves behind: ONE work commit with the archive, the item CHECKED OFF, and the reset spec. */
export function simulateComplete(h: H, x: T, o: { plan?: (t: string) => string; stage?: "commit" | "staged" } = {}): void {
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
export function otherDev(f: Fixture, edit: (text: string) => string, msg = "other developer's merged PR"): void {
  const other = mkdtempSync(join(f.root, "laptop-"));
  sh(f.root, "clone", "-q", f.origin, other);
  writeFileSync(join(other, PLAN), edit(readFileSync(join(other, PLAN), "utf8")));
  sh(other, "add", "-A"); sh(other, "commit", "-q", "-m", msg); sh(other, "push", "-q", "origin", "main");
  sh(f.work, "fetch", "-q", "origin");
}
export const withLineFirst = (line: string) => (t: string) => t.replace("- [ ] 1. **Header**", `${line}\n- [ ] 1. **Header**`);
export const fetchOrigin = (h: H) => sh(h.f.work, "fetch", "-q", "origin");
// `esspi complete-precheck` validates what the commit WILL contain (the staged index) with the same rules `complete-record` applies to the finished commit; the guard refuses the
// completion `git commit` unless the task's own stamp still matches; `complete-record` requires the commit's tree to be the stamped tree.

/** Stage what a correct /complete leaves (archive of `spec`, item checked off, spec reset) WITHOUT committing, from an arbitrary spec text. */
export function stageComplete(h: H, x: T, o: { spec?: string } = {}): void {
  const t = task(h, x); const wt = t.worktree; const head = sh(wt, "rev-parse", "HEAD");
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true });
  writeFileSync(join(wt, "blueprint", "history", "features", `${String(t.feature!.id).padStart(2, "0")}-${t.slug}.md`), archiveOf(o.spec ?? x.spec, head, t.branch));
  const f = join(wt, PLAN);
  writeFileSync(f, readFileSync(f, "utf8").replace(new RegExp(`- \\[ \\] ${t.feature!.id}\\. \\*\\*`), `- [x] ${t.feature!.id}. **`));
  writeFileSync(specFile(wt), STUB);
  sh(wt, "add", "-A");
}
export const commitDecision = (h: H, x: T) => decide({ tool_name: "Bash", tool_input: { command: 'git commit -m "feat: work"' }, cwd: task(h, x).worktree } as never);
export const denyReason = (d: { decision: string }) => (d.decision === "deny" ? (d as unknown as { reason: string }).reason : "");
export const strayFile = (wt: string, name = "Late.tsx") => { mkdirSync(join(wt, "components"), { recursive: true }); writeFileSync(join(wt, "components", name), "export const L = 1;\n"); };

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

export const esspiCli = (cwd: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise((res) => {
  const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env } });
  let out = "", err = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => res({ code, out, err }));
});
/** The same real command, run as the Claude Code session of the ticket member whose worktree is `sessionCwd` ("-": no session). See cli-as.mjs. */
export const esspiCliAs = (sessionCwd: string, cwd: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> => new Promise((res) => {
  const p = spawn(process.execPath, [join(import.meta.dirname, "cli-as.mjs"), sessionCwd, ...args], { cwd, env: { ...process.env } });
  let out = "", err = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  p.on("close", (code) => res({ code, out, err }));
});
/** A real Blueprint project always has its generated current-feature.md stub on the default branch; every team's spec edits THAT file and /complete resets it. */
export function withStub(h: H): H { mkdirSync(join(h.f.work, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(h.f.work), STUB); sh(h.f.work, "add", "-A"); sh(h.f.work, "commit", "-q", "-m", "blueprint stub"); sh(h.f.work, "push", "-q", "origin", "main"); return h; }
export function worldOf(kind: "github" | "bitbucket"): H {
  if (kind === "github") return withStub(world());
  const f = makeFixture(); const store = openStore(f.work); const prov = fakeProvider(); prov.id = "bitbucket-cloud"; setProviderOverride(prov);
  hostedAs(f, "git@bitbucket.org:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "site" }); });
  return withStub({ f, store, prov });
}
export const TITLES = ["Dark mode", "Wishlist", "Header banner"];
/** Teams 1..n planned, approved, developed, verified, reported and PR-approved: each one is COMPLETING with a claimed record. */
export function teams(n: number, kind: "github" | "bitbucket" = "github"): { h: H; xs: T[] } {
  const h = worldOf(kind); const xs = TITLES.slice(0, n).map((t, i) => plan(h, String(i + 1), t));
  for (const x of xs) assert.ok(approvePlan(h, x).ok);
  for (const x of xs) toApproval(h, x);
  return { h, xs };
}
/** Everything Blueprint's /complete does for one team, through ESSPI's own steps. */
export function finish(h: H, x: T): string {
  const b = beginCompletion(h.store, x.team); assert.equal(b.run, true, b.message);
  stageComplete(h, x); const p = completePrecheck(h.store, x.team, b.token); assert.equal(p.ok, true, p.detail);
  sh(task(h, x).worktree, "commit", "-q", "-m", `feat: ${x.title}`);
  assert.ok(recordCompletion(h.store, x.team, b.token).next);
  return b.token;
}
/** The host merges team x's pull request into the target (squash, from another clone), and the local checkout learns of it. */
export function landPr(h: H, x: T): string {
  const r = publish(h.store, x.team); assert.ok(r.pr.number);
  const other = mkdtempSync(join(h.f.root, "host-")); sh(h.f.root, "clone", "-q", h.f.origin, other);
  sh(other, "merge", "--squash", "-q", `origin/${task(h, x).branch}`); sh(other, "commit", "-q", "-m", `Merge PR for ${x.title} (squash)`); sh(other, "push", "-q", "origin", "main");
  fetchOrigin(h); return sh(other, "rev-parse", "HEAD");
}
export const code = (fn: () => unknown): string | undefined => { try { fn(); return undefined; } catch (e) { return (e as { code?: string }).code ?? "ERR"; } };

/** Team x has completed and its PR is open on the host (WAITING_CI): the other team's /complete will run next to it. */
export function prLive(h: H, x: T): void { finish(h, x); assert.equal(publish(h.store, x.team).created, true); }
/** The host merges that open PR into the target (squash, from another clone); the local checkout fetches. */
export function mergeOnHost(h: H, x: T): void {
  const other = mkdtempSync(join(h.f.root, "host-")); sh(h.f.root, "clone", "-q", h.f.origin, other);
  sh(other, "merge", "--squash", "-q", `origin/${task(h, x).branch}`); sh(other, "commit", "-q", "-m", `Merge PR for ${x.title} (squash)`); sh(other, "push", "-q", "origin", "main");
  fetchOrigin(h);
}
/** After a moved target invalidated the approval of a team whose completion is VALID: the normal loop, and /complete is NOT run again. */
export function renew(h: H, y: T): void {
  assert.equal(task(h, y).state, "PREPARING_FINAL_REPORT"); assert.equal(task(h, y).completion!.state, "validated");
  assert.equal(syncTask(h.store, y.team).result, "SYNCED");
  if (task(h, y).state === "VERIFYING") assert.equal(verifyRecord(h.store, y.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(task(h, y).runDir, "body.md"), `Adds the ${y.title}.\n`);
  reportPrepare(h.store, y.team, { title: `Add ${y.title}`, bodyFile: join(task(h, y).runDir, "body.md") });
  assert.equal(approvePr(h, y).task!.state, "PUBLISHING");
}
export const commitsNamed = (wt: string, re: RegExp): number => sh(wt, "log", "--format=%s").split("\n").filter((l) => re.test(l)).length;
