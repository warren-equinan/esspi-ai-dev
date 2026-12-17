// Beta.9: build-plan registration at Plan Approval, and synchronization + registration repair before Blueprint's /complete.
//
// The live failure these tests pin down: "changes that are not Blueprint's completion bookkeeping: blueprint/build-plan.md: lines were added or removed (only checking off an
// item is part of completion)". A NEW feature had never been registered in blueprint/build-plan.md, so Blueprint's /complete appended a new, already checked line instead of
// checking one off, and the (unchanged, strict) validator refused it. Now the engine registers the approved feature when the plan is approved, and /complete only checks it off.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginCompletion, completeFail, completePrecheck, completionStatus, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, conflictPropose, openStore, planSubmit, publish, reportPrepare, revisionsSubmit, setProviderOverride, startTeam, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { depsCheck, depsPrepare, frozenInstall, inspectDeps, planDeps } from "../plugins/esspi-ai-dev/engine/deps.ts";
import { tryLock } from "../plugins/esspi-ai-dev/engine/fsx.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { DESCRIPTION_LIMIT, insertLine, nextFreeId, registrationLine, restoreRegistration, shortDescription, verdictFor } from "../plugins/esspi-ai-dev/engine/registration.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { commitIn, fakeProvider, guardDecision, hostedAs, makeFixture, sh, type FakeProvider, type Fixture } from "./helpers.ts";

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

// ---- Beta.13: dependency readiness (npm, pnpm, yarn, bun; every other stack is detect-only) ------------------------------------------------------------------------

const PKG = JSON.stringify({ name: "site", scripts: { dev: "next dev", postinstall: "echo hi" }, dependencies: { react: "1.0.0", "left-pad": "1.0.0" }, devDependencies: {} }, null, 2);
const NPM_LOCK = '{"lockfileVersion":3,"packages":{}}\n';

/** Plan a feature the way registration.test does, with project files (package.json, a lockfile) committed first, as a real project would have them. */
function planNode(h: H, team: string, title: string, files: Record<string, string>, o: { planFiles?: string[]; depsScripts?: string; remove?: string[] } = {}): T {
  const t0 = startTeam(h.store, { team, title });
  const spec = specText(title, t0.feature!.id!, t0.branch);
  mkdirSync(join(t0.worktree, "blueprint", "context"), { recursive: true }); writeFileSync(specFile(t0.worktree), spec);
  for (const f of o.remove ?? []) rmSync(join(t0.worktree, f), { force: true });
  for (const [f, c] of Object.entries(files)) { mkdirSync(join(t0.worktree, f, ".."), { recursive: true }); writeFileSync(join(t0.worktree, f), c); }
  sh(t0.worktree, "add", "-A"); sh(t0.worktree, "commit", "-q", "-m", "spec and manifests");
  writeFileSync(join(t0.runDir, "plan.md"), `# Plan\nBuild the ${title} test-first. Acceptance: it renders.`);
  planSubmit(h.store, team, join(t0.runDir, "plan.md"), o.planFiles ?? [`components/${title.replace(/\W+/g, "")}.tsx`], { depsScripts: o.depsScripts });
  return { t: h.store.task(t0.id), spec, title, team };
}

/** Fake package managers on PATH: they record what they were asked to do and create node_modules, so no test touches the network. */
function fakePm(h: H): { log: string; lines: () => string[]; restore: () => void } {
  const bin = join(h.f.root, "fakebin"); mkdirSync(bin, { recursive: true });
  const log = join(h.f.root, "pm.log");
  for (const pm of ["npm", "pnpm", "yarn", "bun"]) {
    writeFileSync(join(bin, pm), `#!/bin/sh\necho "${pm} $* | cwd=$PWD | ignore=$npm_config_ignore_scripts" >> "${log}"\n[ -n "$FAKE_PM_FAIL" ] && exit 1\nmkdir -p node_modules/react node_modules/left-pad\nexit 0\n`, { mode: 0o755 });
  }
  const old = process.env.PATH; process.env.PATH = `${bin}:${old}`; delete process.env.FAKE_PM_FAIL;
  process.env.FAKE_PM_LOG = log;
  return { log, lines: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []), restore: () => { process.env.PATH = old; delete process.env.FAKE_PM_FAIL; delete process.env.FAKE_PM_LOG; } };
}

test("the plan describes the install ESSPI would run (and is hashed with it); a project with no manifest gets no block; a different stack is detect-only", () => {
  const h = world();
  const a = planNode(h, "1", "Dark mode", { "package.json": PKG, "package-lock.json": NPM_LOCK });
  const text = readFileSync(task(h, a).plan!.file, "utf8");
  assert.match(text, /## Dependencies \(authorized by approving this plan\)/); assert.match(text, /`npm ci --ignore-scripts`/); assert.match(text, /install scripts are OFF \(the project defines postinstall/); assert.match(text, /never at 'esspi start'/);
  const withScripts = planNode(h, "2", "Wishlist", { "package.json": PKG, "package-lock.json": NPM_LOCK }, { depsScripts: "prisma generate runs in postinstall" });
  assert.match(readFileSync(task(h, withScripts).plan!.file, "utf8"), /`npm ci`[\s\S]*install scripts are ON because this plan says they are needed: prisma generate/);
  assert.notEqual(task(h, a).plan!.hash, task(h, withScripts).plan!.hash);
  const plain = planNode(h, "3", "Header", {});                                    // a package.json with no lockfile: nothing to install, and the plan SAYS so (never silent)
  assert.equal(task(h, plain).plan!.deps!.installable, false); assert.equal(task(h, plain).plan!.deps!.noLockfile, true);
  assert.match(readFileSync(task(h, plain).plan!.file, "utf8"), /## Dependencies[\s\S]*WARNING: package\.json has no lockfile[\s\S]*will NOT install anything and will NOT generate a lockfile/);
  assert.equal(planDeps({ worktree: mkdtempSync(join(h.f.root, "empty-")) } as Task), null, "no manifest and no other stack: no deps record at all");
  const h2 = world();
  const php = planNode(h2, "1", "Shop", { "composer.json": "{}" }, { remove: ["package.json"] });
  assert.match(readFileSync(task(h2, php).plan!.file, "utf8"), /PHP \(composer\) detected: ESSPI checks and reports only/); assert.equal(task(h2, php).plan!.deps!.installable, false);
});

test("each package manager's own frozen install, scripts off unless the plan said otherwise; no lockfile or conflicting lockfiles install nothing", () => {
  const dir = (files: Record<string, string>) => { const d = mkdtempSync(join(world().f.root, "p-")); for (const [f, c] of Object.entries(files)) writeFileSync(join(d, f), c); return d; };
  const cases: Array<[Record<string, string>, string, string]> = [
    [{ "package-lock.json": NPM_LOCK }, "npm", "ci --ignore-scripts"],
    [{ "pnpm-lock.yaml": "lockfileVersion: 9\n" }, "pnpm", "install --frozen-lockfile --ignore-scripts"],
    [{ "yarn.lock": "# yarn lockfile v1\n" }, "yarn", "install --frozen-lockfile --ignore-scripts"],
    [{ "yarn.lock": "__metadata:\n  version: 8\n" }, "yarn", "install --immutable --mode=skip-build"],
    [{ "bun.lock": "{}" }, "bun", "install --frozen-lockfile --ignore-scripts"],
    [{ "bun.lockb": "x" }, "bun", "install --frozen-lockfile --ignore-scripts"],
  ];
  for (const [lock, pm, args] of cases) {
    const d = dir({ "package.json": PKG, ...lock }); const i = inspectDeps(d);
    assert.equal(i.pm, pm); assert.equal(i.problems.length, 0, JSON.stringify(i.problems)); assert.equal(i.nodeModules, "missing");
    const c = frozenInstall(d, i.pm!, false); assert.equal(`${c.cmd} ${c.args.join(" ")}`, `${pm} ${args}`);
    assert.ok(!frozenInstall(d, i.pm!, true).args.some((a) => /ignore-scripts|skip-build/.test(a)), "scripts on: the flag is gone");
  }
  assert.match(inspectDeps(dir({ "package.json": PKG })).problems.join(), /no lockfile/);
  assert.match(inspectDeps(dir({ "package.json": PKG, "package-lock.json": NPM_LOCK, "yarn.lock": "x" })).problems.join(), /several lockfiles/);
  const decided = inspectDeps(dir({ "package.json": JSON.stringify({ ...JSON.parse(PKG), packageManager: "yarn@1.22.0" }), "package-lock.json": NPM_LOCK, "yarn.lock": "x" }));
  assert.equal(decided.pm, "yarn"); assert.equal(decided.problems.length, 0);
  assert.match(inspectDeps(dir({ "package.json": JSON.stringify({ ...JSON.parse(PKG), packageManager: "pnpm@9.0.0" }), "package-lock.json": NPM_LOCK })).problems.join(), /packageManager pnpm but the lockfile is package-lock\.json/);
});

test("nothing is installed at start or before approval; after approval deps-prepare runs the one planned frozen install in the team's own worktree, once", () => {
  const h = world(); const pm = fakePm(h);
  try {
    const a = planNode(h, "1", "Dark mode", { "package.json": PKG, "package-lock.json": NPM_LOCK });
    assert.deepEqual(pm.lines(), [], "start and plan-submit installed nothing"); assert.equal(existsSync(join(task(h, a).worktree, "node_modules")), false);
    assert.equal(depsCheck(h.store, "1").ok, false); assert.match(depsCheck(h.store, "1").detail, /node_modules NOT installed[\s\S]*After plan approval run: esspi deps-prepare team1/);
    throwsCode(() => depsPrepare(h.store, "1"), "NOT_APPROVED");
    assert.ok(approvePlan(h, a).ok);
    const r = depsPrepare(h.store, "1");
    assert.equal(r.ok, true, r.detail);
    assert.deepEqual(pm.lines(), [`npm ci --ignore-scripts | cwd=${realpathSync(task(h, a).worktree)} | ignore=true`]);
    assert.equal(inspectDeps(task(h, a).worktree).nodeModules, "ok"); assert.equal(depsCheck(h.store, "1").ok, true);
    assert.equal(task(h, a).deps!.command, "npm ci --ignore-scripts"); assert.equal(task(h, a).deps!.scripts, false);
    assert.match(depsPrepare(h.store, "1").detail, /already present/); assert.equal(pm.lines().length, 1, "idempotent: the second call ran nothing");
  } finally { pm.restore(); }
});

test("scripts run only when the approved plan said so; a lockfile edited after approval, a plan without the block, another stack, a missing lockfile and a failing install all refuse cleanly", () => {
  const h = world(); const pm = fakePm(h);
  try {
    const on = planNode(h, "1", "Dark mode", { "package.json": PKG, "package-lock.json": NPM_LOCK }, { depsScripts: "postinstall generates the client" });
    assert.ok(approvePlan(h, on).ok); assert.equal(depsPrepare(h.store, "1").ok, true);
    assert.match(pm.lines()[0]!, /^npm ci \| cwd=.* \| ignore=$/, "scripts ON: neither the flag nor the environment switch");
    // the lockfile changed after approval and is not one of the plan's files
    const b = planNode(h, "2", "Wishlist", { "package.json": PKG, "package-lock.json": NPM_LOCK }); assert.ok(approvePlan(h, b).ok);
    writeFileSync(join(task(h, b).worktree, "package-lock.json"), '{"lockfileVersion":3,"packages":{"x":{}}}\n');
    throwsCode(() => depsPrepare(h.store, "2"), "DEPS_MISMATCH", /changed after the plan was approved/);
    // ... unless the plan listed it
    const c = planNode(h, "3", "Header", { "package.json": PKG, "package-lock.json": NPM_LOCK }, { planFiles: ["package-lock.json", "package.json"] }); assert.ok(approvePlan(h, c).ok);
    writeFileSync(join(task(h, c).worktree, "package-lock.json"), '{"lockfileVersion":3,"packages":{"x":{}}}\n');
    assert.equal(depsPrepare(h.store, "3").ok, true);
    // an install that fails reports it and records nothing
    const before = pm.lines().length;
    const d = world(); const pm2 = fakePm(d); process.env.FAKE_PM_FAIL = "1";
    const e = planNode(d, "1", "Nav", { "package.json": PKG, "package-lock.json": NPM_LOCK }); assert.ok(approvePlan(d, e).ok);
    throwsCode(() => depsPrepare(d.store, "1"), "INSTALL_FAILED"); assert.equal(task(d, e).deps, undefined); pm2.restore(); void before;
    // Beta.12-style plan without the block; no lockfile; PHP
    const f = world(); const pm3 = fakePm(f);
    const g = planNode(f, "1", "Old", { "package.json": PKG, "package-lock.json": NPM_LOCK }); assert.ok(approvePlan(f, g).ok);
    f.store.mutate((s) => { s.tasks[g.t.id]!.plan!.deps = undefined; });
    throwsCode(() => depsPrepare(f.store, "1"), "NO_DEPS_PLAN", /install them yourself/);
    const k = world(); const pm4 = fakePm(k);
    const nolock = planNode(k, "1", "Nolock", { "package.json": PKG }); assert.ok(approvePlan(k, nolock).ok);
    throwsCode(() => depsPrepare(k.store, "1"), "DEPS_NOT_AUTHORIZED", /no lockfile/);
    const m = world(); const pm5 = fakePm(m);
    const php = planNode(m, "1", "Shop", { "composer.json": "{}" }, { remove: ["package.json"] }); assert.ok(approvePlan(m, php).ok);
    throwsCode(() => depsPrepare(m.store, "1"), "DEPS_NOT_AUTHORIZED", /installs nothing for this stack/);
    assert.deepEqual([pm3.lines(), pm4.lines(), pm5.lines()], [[], [], []], "none of those ran a package manager"); pm3.restore(); pm4.restore(); pm5.restore();
  } finally { pm.restore(); }
});

test("a node_modules that is a symlink (into another team's worktree or the main checkout) is refused and never written through; the other team is untouched", () => {
  const h = world(); const pm = fakePm(h);
  try {
    const a = planNode(h, "1", "Dark mode", { "package.json": PKG, "package-lock.json": NPM_LOCK }); const b = planNode(h, "2", "Wishlist", { "package.json": PKG, "package-lock.json": NPM_LOCK });
    assert.ok(approvePlan(h, a).ok); assert.ok(approvePlan(h, b).ok);
    assert.equal(depsPrepare(h.store, "2").ok, true);                                        // team 2 has real dependencies
    const theirs = join(task(h, b).worktree, "node_modules"); const mark = join(theirs, "react", "mark.txt"); writeFileSync(mark, "team 2");
    symlinkSync(theirs, join(task(h, a).worktree, "node_modules"));                          // team 1's node_modules points at team 2's
    assert.equal(inspectDeps(task(h, a).worktree).nodeModules, "symlink"); assert.match(depsCheck(h.store, "1").detail, /SYMLINK/);
    const calls = pm.lines().length;
    throwsCode(() => depsPrepare(h.store, "1"), "DEPS_UNSAFE", /symbolic link/);
    assert.equal(pm.lines().length, calls, "no package manager ran"); assert.equal(readFileSync(mark, "utf8"), "team 2");
    rmSync(join(task(h, a).worktree, "node_modules"));                                       // the developer removes the link: now team 1 installs its own
    assert.equal(depsPrepare(h.store, "1").ok, true); assert.notEqual(realpathSync(join(task(h, a).worktree, "node_modules")), realpathSync(theirs));
    // main checkout
    mkdirSync(join(h.f.work, "node_modules"), { recursive: true });
    const c = planNode(h, "3", "Header", { "package.json": PKG, "package-lock.json": NPM_LOCK }); assert.ok(approvePlan(h, c).ok);
    symlinkSync(join(h.f.work, "node_modules"), join(task(h, c).worktree, "node_modules"));
    throwsCode(() => depsPrepare(h.store, "3"), "DEPS_UNSAFE");
  } finally { pm.restore(); }
});

test("three teams prepare dependencies independently: own worktree each, no repository-wide lock, one team's busy install never blocks another, and agents cannot cross teams", () => {
  const h = world(); const pm = fakePm(h);
  try {
    const xs = ["1", "2", "3"].map((n, i) => planNode(h, n, ["Dark mode", "Wishlist", "Header"][i]!, { "package.json": PKG, "package-lock.json": NPM_LOCK }));
    for (const x of xs) assert.ok(approvePlan(h, x).ok);
    // team 1's install is "in progress" (its own lock held): teams 2 and 3 are not affected, team 1 itself is told it is busy
    const lock1 = h.store.lockPath(`deps-${xs[0]!.t.id}`);
    const inside = tryLock(lock1, () => ({ two: depsPrepare(h.store, "2"), three: depsPrepare(h.store, "3"), one: (() => { try { depsPrepare(h.store, "1"); return "ran"; } catch (e) { return (e as { code?: string }).code; } })() }));
    assert.equal(inside!.two.ok, true); assert.equal(inside!.three.ok, true); assert.equal(inside!.one, "DEPS_BUSY");
    assert.equal(depsPrepare(h.store, "1").ok, true);
    const cwds = pm.lines().map((l) => /cwd=(\S+)/.exec(l)![1]!);
    assert.deepEqual([...cwds].sort(), xs.map((x) => realpathSync(task(h, x).worktree)).sort(), "each install ran in exactly its own worktree");
    for (const x of xs) assert.equal(inspectDeps(task(h, x).worktree).nodeModules, "ok");
    // guard: a session acts only on its own team
    const wt1 = task(h, xs[0]!).worktree;
    assert.equal(guardDecision(wt1, "esspi deps-prepare team1"), "allow"); assert.equal(guardDecision(wt1, "esspi deps-prepare team2"), "deny"); assert.equal(guardDecision(wt1, "esspi deps-check team3"), "deny");
  } finally { pm.restore(); }
});

test("a Node project with no lockfile is never silently 'ready': the plan, deps-check and deps-prepare all warn; no package manager runs and no lockfile is created", () => {
  const h = world(); const pm = fakePm(h);
  try {
    const a = planNode(h, "1", "Nolock", { "package.json": PKG }); assert.ok(approvePlan(h, a).ok);
    const wt = task(h, a).worktree;
    // the plan the developer approves carries the warning
    assert.match(readFileSync(task(h, a).plan!.file, "utf8"), /WARNING: package\.json has no lockfile \(package-lock\.json, pnpm-lock\.yaml, yarn\.lock, bun\.lock or bun\.lockb\)/);
    // deps-check: not ready, with the warning
    const missing = depsCheck(h.store, "1");
    assert.equal(missing.ok, false); assert.match(missing.detail, /WARNING: package\.json has no lockfile/); assert.match(missing.detail, /Not ready: node_modules is missing or incomplete and ESSPI will not install without a lockfile/);
    // even a node_modules the developer installed by hand is UNVERIFIED, not "Ready"
    mkdirSync(join(wt, "node_modules", "react"), { recursive: true }); mkdirSync(join(wt, "node_modules", "left-pad"), { recursive: true });
    const present = depsCheck(h.store, "1");
    assert.equal(present.ok, false, "present but unpinned is not ready"); assert.match(present.detail, /UNVERIFIED/); assert.doesNotMatch(present.detail, /^Ready\.$/m);
    // deps-prepare refuses with the same warning, and says it will not create a lockfile
    throwsCode(() => depsPrepare(h.store, "1"), "DEPS_NOT_AUTHORIZED", /WARNING: package\.json has no lockfile[\s\S]*will NOT generate a lockfile/);
    // nothing was generated
    for (const f of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"]) assert.equal(existsSync(join(wt, f)), false, `${f} must not exist`);
    assert.deepEqual(pm.lines(), [], "no package manager was run");
  } finally { pm.restore(); }
});
