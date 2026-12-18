// Beta.7: one consolidated, resumable, idempotent setup (install / adopt / overview / verify / landing in ONE pull request), judged from the COMMITTED target, with safe automatic cleanup.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { withLock } from "../plugins/esspi-ai-dev/engine/fsx.ts";
import { recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { connectRepo, openStore, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { cleanupSetup } from "../plugins/esspi-ai-dev/engine/setup-cleanup.ts";
import { buildBrief, formatSetupPlan, finishSetup, planSetup, prepareSetup, recordVerifyException, SETUP_BRANCH, setupBlockers, setupReady, setupWaiting } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";
import { discover, formatReport } from "../plugins/esspi-ai-dev/scripts/setup-project.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { commitIn, fakeProvider, hostedAs, makeFixture, sh, type Fixture } from "./helpers.ts";

const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}`);
const restore: Array<() => void> = [];
afterEach(() => { setProviderOverride(null); delete process.env.FAKE_NPX_MODE; delete process.env.ESSPI_SETUP_LOCK_WAIT_MS; while (restore.length) restore.pop()!(); });

/** A fake `npx` that behaves like create-ai-blueprint@1.17.0: install (refuses an existing AGENTS.md, appends @AGENTS.md to an existing CLAUDE.md), update, status --json. */
function fakeNpx(): { dir: string; calls: () => string[]; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "fake-npx-"));
  writeFileSync(join(dir, "npx"), `#!/bin/sh
echo "$@" >> "${dir}/calls"
mode="$FAKE_NPX_MODE"
case "$*" in
  "--yes create-ai-blueprint@1.17.0 --yes --claude") kind=install;;
  "--yes create-ai-blueprint@1.17.0 update --yes") kind=update;;
  "--yes create-ai-blueprint@1.17.0 status --json --target "*) kind=status;;
  *) echo "unexpected args: $*" >&2; exit 9;;
esac
[ "$mode" = fail ] && { echo boom >&2; exit 1; }
if [ $kind = install ]; then
  if [ -e AGENTS.md ]; then echo "AGENTS.md already exists; refusing (use --force)" >&2; exit 2; fi
  mkdir -p .claude/skills/feature .claude/skills/adopt .claude/skills/onboard .claude/skills/overview .claude/skills/ci blueprint/.state blueprint/context
  for s in feature adopt onboard overview ci; do echo "skill $s" > .claude/skills/$s/SKILL.md; done
  printf '# Agents\\n\\n<!-- blueprint:onboarding-required -->\\nFor a standard Next.js project.\\n' > AGENTS.md
  if [ -e CLAUDE.md ]; then printf '\\n@AGENTS.md\\n' >> CLAUDE.md; else printf '@AGENTS.md\\n' > CLAUDE.md; fi
  echo '{"schemaVersion":1,"git":{"landing":"local-merge","featureBranchPrefix":"feature/"}}' > blueprint/config.json
  echo '{"version":"1.17.0"}' > blueprint/.state/manifest.json
  printf '# Build Plan\\n\\n- [ ] 1. **Feature one** - description\\n- [ ] 2. **Feature two** - description\\n' > blueprint/build-plan.md
  printf '# Project Overview\\n\\n_Not generated yet._\\n' > blueprint/context/project-overview.md
fi
if [ $kind = update ]; then mkdir -p .claude/skills/feature blueprint/.state; echo "skill v1.17" > .claude/skills/feature/SKILL.md; echo '{"version":"1.17.0"}' > blueprint/.state/manifest.json; fi
if [ $kind = status ]; then
  [ "$mode" = nostatus ] && exit 1
  if grep -q "blueprint:onboarding-required" AGENTS.md 2>/dev/null; then echo '{"health":"attention","onboarding":{"state":"needed"}}'; else echo '{"health":"ok","onboarding":{"state":"complete"}}'; fi
fi
exit 0
`);
  chmodSync(join(dir, "npx"), 0o755);
  const saved = process.env.PATH; process.env.PATH = `${dir}:${saved}`;
  const r = () => { process.env.PATH = saved; };
  restore.push(r);
  return { dir, calls: () => (existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : []), restore: r };
}

const PLAIN_APP = { "package.json": '{"name":"shop","description":"A small shop","scripts":{"test":"echo ok","lint":"echo lint"}}\n' };
function srcFiles(n: number): Record<string, string> { const o: Record<string, string> = {}; for (let i = 0; i < n; i++) o[`src/m${i}.ts`] = `export const v${i} = ${i};\n`; return o; }

/** A repo whose origin/main has NO Blueprint (plus the given committed files); returns the store connected to a fake GitHub. */
function project(files: Record<string, string> = {}, opts: { noPackage?: boolean } = {}): { f: Fixture; store: Store } {
  const f = makeFixture();
  sh(f.work, "rm", "-rq", "blueprint"); if (opts.noPackage) sh(f.work, "rm", "-q", "package.json");
  for (const [p, t] of Object.entries(files)) { mkdirSync(join(f.work, p, ".."), { recursive: true }); writeFileSync(join(f.work, p), t); }
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "project without blueprint"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); connectRepo(store);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store };
}
const approve = (f: Fixture, id: string) => assert.match(handlePrompt({ prompt: `/esspi-ai-dev:setup approve ${id}`, cwd: f.work }).additionalContext ?? "", /RECORDED/);
const wtOf = (store: Store) => join(store.ctx.worktreesDir, "setup-landing");
const AGENTS_DONE = "# Agents\n\nBuild: `npm run build`\nVerify: npm test\n";
/** What the Setup Agent's /onboard or /adopt leaves behind: AGENTS.md tuned (marker gone) with one Verify command. */
function agentFinishes(wt: string, agents = AGENTS_DONE) { writeFileSync(join(wt, "AGENTS.md"), agents); }
function mergeOnOrigin(f: Fixture, how: "merge" | "squash" | "rebase", branch = SETUP_BRANCH): string {
  const c = mkdtempSync(join(f.root, "merge-")); sh(f.root, "clone", "-q", f.origin, c);
  if (how === "merge") sh(c, "merge", "-q", "--no-edit", `origin/${branch}`);
  else if (how === "squash") { sh(c, "merge", "-q", "--squash", `origin/${branch}`); sh(c, "commit", "-qm", "squash"); }
  else { sh(c, "checkout", "-q", "-b", "tmp", `origin/${branch}`); sh(c, "rebase", "-q", "origin/main"); sh(c, "checkout", "-q", "main"); sh(c, "merge", "-q", "--ff-only", "tmp"); }
  sh(c, "push", "-q", "origin", "main"); return sh(c, "rev-parse", "HEAD");
}
const markMerged = (prov: ReturnType<typeof fakeProvider>, n: number, headSha: string, baseRef = "main") => { prov.prs.set(n, { number: n, url: `https://example.test/pull/${n}`, state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", headSha, baseRef }); };

/** Prepare + simulate the agent + finish for the plain fresh project. Returns the published PR. */
function fullSetup(f: Fixture, store: Store, prov: ReturnType<typeof fakeProvider>) {
  const plan = planSetup(store); approve(f, plan.built.id);
  const p = prepareSetup(store); agentFinishes(p.worktree);
  return { plan, prepared: p, fin: finishSetup(store), prov };
}

// ---- assessment ---------------------------------------------------------------------------------------------------------------------------------

test("a fresh project: the plan comes from the COMMITTED target (an uncommitted local install does not count), is proposed once with an id, and needs the developer's typed approval", () => {
  restore.push(fakeNpx().restore);
  const { f, store } = project(PLAIN_APP);
  mkdirSync(join(f.work, "blueprint"), { recursive: true }); writeFileSync(join(f.work, "blueprint", "config.json"), '{"git":{"landing":"pull-request"}}\n');   // local, uncommitted
  mkdirSync(join(f.work, ".claude", "skills", "feature"), { recursive: true }); writeFileSync(join(f.work, ".claude", "skills", "feature", "SKILL.md"), "x");
  const plan = planSetup(store);
  assert.equal(plan.state, "awaiting-approval");
  assert.deepEqual([plan.built.scope.install, plan.built.scope.adoption, plan.built.scope.verify], [true, "onboard", "ci"]);
  const text = formatSetupPlan(plan);
  assert.match(text, /Awaiting Developer Approval \(Setup Approval\)/); assert.match(text, /not on origin\/main \(a local, uncommitted install does not count/); assert.match(text, new RegExp(`approve ${plan.built.id}`));
  assert.match(text, /--claude/); assert.match(text, /never --force/);
  assert.deepEqual(setupBlockers(plan), [], "waiting for the developer's approval is not a blocker (exit code 0, not 2)");
  assert.equal(setupReady(plan), false, "...and it is not READY either");
  assert.match(setupWaiting(plan)?.message ?? "", /Awaiting Developer Approval: Setup Approval.*approve/);
  throwsCode(() => prepareSetup(store), "NEEDS_YOUR_REQUEST", new RegExp(`approve ${plan.built.id}`));
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: ["hash:deadbeef"] });
  throwsCode(() => prepareSetup(store), "NEEDS_YOUR_REQUEST");                          // a request for a different proposal does nothing
  assert.equal(existsSync(wtOf(store)), false, "nothing was created without approval");
});

test("the plan id depends on WHAT will be done, not on the commit it starts from: an unrelated commit keeps it, a different scope changes it", () => {
  const { f, store } = project(PLAIN_APP);
  const id = planSetup(store).built.id;
  advance(f, "docs.md", "hello\n");
  assert.equal(planSetup(store).built.id, id, "an unrelated commit does not invalidate the approval");
  advance(f, ".esspi-ai-dev.json", '{"version":1,"verify":{"exception":"no automated checks exist yet"}}\n');
  assert.notEqual(planSetup(store).built.id, id, "a different scope needs a new approval");
});
function advance(f: Fixture, path: string, text: string) { const c = mkdtempSync(join(f.root, "adv-")); sh(f.root, "clone", "-q", f.origin, c); mkdirSync(join(c, path, ".."), { recursive: true }); writeFileSync(join(c, path), text); sh(c, "add", "-A"); sh(c, "commit", "-qm", `add ${path}`); sh(c, "push", "-q", "origin", "main"); }

// ---- the whole flow: fresh project --------------------------------------------------------------------------------------------------------------

test("fresh project end to end: install (Claude adapter only, pinned) -> brief with pre-answers -> agent steps -> ONE PR -> merge -> READY; no roadmap is invented and free-title teams start", () => {
  const npx = fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const { f, store } = project(PLAIN_APP);
  const plan = planSetup(store); approve(f, plan.built.id);
  const mainBefore = sh(f.origin, "rev-parse", "main");
  const p = prepareSetup(store);
  assert.deepEqual(npx.calls(), ["--yes create-ai-blueprint@1.17.0 --yes --claude"], "pinned, only the Claude adapter, never --force, never @latest");
  assert.match(p.brief, /\/onboard/); assert.match(p.brief, /Work ONLY in:/); assert.match(p.brief, /never run git commit\/push/); assert.doesNotMatch(p.brief, /\/adopt \(/);
  assert.match(p.brief, /Verify: none/); assert.match(p.brief, /\/ci/);
  const asAgent = (tool: string, input: Record<string, unknown>) => decide({ tool_name: tool, tool_input: input, cwd: f.work, agent_type: "esspi-ai-dev:setup" }).decision;
  assert.equal(asAgent("Write", { file_path: join(p.worktree, "AGENTS.md"), content: "x" }), "allow", "the Setup Agent can work in the setup worktree");
  assert.equal(asAgent("Bash", { command: "git push origin main" }), "deny", "and still cannot publish");
  assert.equal(planSetup(store).state, "setup-required");
  throwsCode(() => finishSetup(store), "SETUP_INCOMPLETE", /onboarding/);              // the agent has not finished: nothing is published
  assert.equal(sh(f.origin, "branch", "--list", SETUP_BRANCH), "");
  agentFinishes(p.worktree);
  const r = finishSetup(store);
  assert.equal(r.created, true); assert.deepEqual(prov.created.map((c) => [c.head, c.base]), [[SETUP_BRANCH, "main"]]);
  assert.equal(sh(f.origin, "rev-parse", "main"), mainBefore, "nothing was pushed to the target");
  assert.ok(r.changed.includes("AGENTS.md") && r.changed.includes("blueprint/config.json") && r.changed.includes("CLAUDE.md"));
  assert.equal(JSON.parse(sh(f.origin, "show", `${SETUP_BRANCH}:blueprint/config.json`)).git.landing, "pull-request");
  assert.equal(planSetup(store).state, "awaiting-merge");
  assert.ok(r.warnings.some((w) => /no \.github\/workflows/.test(w)), "a missing CI workflow is only a warning");
  const mc = mergeOnOrigin(f, "squash"); markMerged(prov, r.pr.number, sh(f.origin, "rev-parse", SETUP_BRANCH));
  assert.match(cleanupSetup(store).detail, /removed the setup worktree/);
  const ready = planSetup(store);
  assert.equal(ready.state, "warning"); assert.deepEqual(setupBlockers(ready), []);       // required all satisfied; warnings (CI, roadmap) do not block
  assert.match(formatSetupPlan(ready), /no roadmap yet: that is fine, teams can start from a free task title/);
  assert.ok(mc);
  sh(f.work, "fetch", "-q", "origin"); sh(f.work, "merge", "-q", "--ff-only", "origin/main");
  const t = startTeam(store, { team: "1", title: "Anything I want to build" });          // build-plan readiness never blocks a free title
  assert.equal(t.branch, "feature/anything-i-want-to-build");
  assert.doesNotMatch(readFileSync(join(f.work, "blueprint", "build-plan.md"), "utf8").replace(/Feature (one|two)/g, ""), /Anything/, "ESSPI wrote no roadmap entries");
});

test("an existing code project is adopted, not onboarded; the brief carries the pre-answers and says never to ask for a roadmap", () => {
  fakeNpx(); setProviderOverride(fakeProvider());
  const { f, store } = project({ ...PLAIN_APP, ...srcFiles(5) });
  const plan = planSetup(store);
  assert.deepEqual([plan.built.scope.adoption, plan.built.scope.overview], ["adopt", true]); approve(f, plan.built.id);
  const p = prepareSetup(store);
  assert.match(p.brief, /\/adopt \(\.claude\/skills\/adopt\/SKILL\.md\)/); assert.match(p.brief, /visibility = commit the Blueprint files/); assert.match(p.brief, /Do NOT ask for a roadmap/);
  assert.match(p.brief, /Never write roadmap items to make a check pass/); assert.match(p.brief, /stack: .*node|stack: unknown/);
  assert.match(p.brief, /A small shop/);                                                       // facts come from the repository, so nothing is asked twice
});

// ---- existing CLAUDE.md / AGENTS.md -----------------------------------------------------------------------------------------------------------

test("existing AGENTS.md and CLAUDE.md are preserved byte for byte; the installer is never run with --force", () => {
  const npx = fakeNpx(); setProviderOverride(fakeProvider());
  const mine = "# My agents file\n\nBuild: `make`\nVerify: make check\nCoding standard: 2 spaces.\n";
  const { f, store } = project({ ...PLAIN_APP, "AGENTS.md": mine, "CLAUDE.md": "# Claude notes\nBe terse.\n" });
  const plan = planSetup(store);
  assert.equal(plan.built.scope.adoption, null, "an AGENTS.md without Blueprint's marker is a completed onboarding; /adopt is not run over it");
  assert.equal(plan.built.scope.verify, "ci", "its Verify command is respected and kept; only the missing CI is proposed, for that command");
  assert.match(buildBrief(plan.built.a!, plan.built.scope, "/wt", []), /Verify command \(make check\)/);
  approve(f, plan.built.id);
  const p = prepareSetup(store);
  assert.equal(readFileSync(join(p.worktree, "AGENTS.md"), "utf8"), mine, "restored exactly after the installer");
  assert.match(readFileSync(join(p.worktree, "CLAUDE.md"), "utf8"), /^# Claude notes\nBe terse\.\n[\s\S]*@AGENTS\.md/);
  assert.ok(npx.calls().every((c) => !c.includes("--force") && !c.includes("@latest")));
  const r = finishSetup(store); assert.ok(!r.changed.includes("AGENTS.md"), "the developer's file is not even part of the PR");
  assert.deepEqual(r.warnings.filter((w) => /existing line/.test(w)), []);
});

test("setup refuses to delete, empty or gut the developer's own files (and warns about smaller edits)", () => {
  fakeNpx(); setProviderOverride(fakeProvider());
  const mine = "# Mine\nline a\nline b\nline c\nline d\nVerify: npm test\n";
  const { f, store } = project({ ...PLAIN_APP, "AGENTS.md": mine });
  approve(f, planSetup(store).built.id); const p = prepareSetup(store);
  const agents = join(p.worktree, "AGENTS.md");
  writeFileSync(agents, "# Replaced\nVerify: npm test\n");                                    // lost most of the original lines
  throwsCode(() => finishSetup(store), "OWN_FILES", /loses \d+ of its 6 existing lines/);
  writeFileSync(agents, ""); throwsCode(() => finishSetup(store), "OWN_FILES", /emptied/);
  sh(p.worktree, "rm", "-f", "AGENTS.md"); throwsCode(() => finishSetup(store), "OWN_FILES", /DELETED/);
  assert.equal(sh(f.origin, "branch", "--list", SETUP_BRANCH), "", "nothing was pushed");
  writeFileSync(agents, mine.replace("line a", "line A")); const r = finishSetup(store);        // a small edit is allowed but surfaced
  assert.ok(r.warnings.some((w) => /AGENTS\.md: 1 existing line/.test(w)));
});

// ---- partially configured / fully configured --------------------------------------------------------------------------------------------------

function configured(extra: Record<string, string> = {}, landing = "pull-request"): { f: Fixture; store: Store } {
  return project({ ...PLAIN_APP, "AGENTS.md": AGENTS_DONE, "blueprint/config.json": `${JSON.stringify({ schemaVersion: 1, git: { landing, featureBranchPrefix: "feature/" } }, null, 2)}\n`, "blueprint/.state/manifest.json": '{"version":"1.17.0"}\n',
    "blueprint/build-plan.md": "# Build Plan\n\n- [ ] 1. **Header** - h\n", ...extra });
}

test("a fully configured project is READY (no proposal, nothing to do); missing CI and an old-but-compatible version are warnings only", () => {
  const { store } = configured({ "blueprint/context/project-overview.md": "# Project Overview\n\nreal overview\n" });
  const plan = planSetup(store); assert.equal(plan.state, "warning"); assert.deepEqual(setupBlockers(plan), []);
  assert.equal(plan.built.empty, false, "CI is missing, so the (optional) CI proposal exists"); assert.equal(plan.built.scope.verify, "ci"); assert.ok(plan.optional.length > 0);
  assert.match(formatSetupPlan(plan), /no \.github\/workflows file: pull requests get no automatic check \(not blocking\)/);
  assert.match(formatSetupPlan(plan), /optional, needs your approval/);
  throwsCode(() => prepareSetup(store), "NEEDS_YOUR_REQUEST");                                 // the proposal is never applied without the developer's typed approval
  const full = configured({ "blueprint/context/project-overview.md": "real\n", ".github/workflows/verify.yml": "name: Verify\n", "blueprint/.state/manifest.json": '{"version":"1.15.0"}\n' });
  const p2 = planSetup(full.store); assert.equal(p2.built.empty, true); assert.notEqual(p2.state, "setup-required");
});

test("a partially configured project gets ONLY what is missing: landing/Verify/overview are proposed individually, nothing else", () => {
  fakeNpx();
  const a = configured({}, "local-merge");                                                    // landing missing; overview missing but the plans are real
  const pa = planSetup(a.store);
  assert.deepEqual([pa.built.scope.install, pa.built.scope.update, pa.built.scope.config, pa.built.scope.adoption, pa.built.scope.overview, pa.built.scope.verify], [false, false, true, null, true, "ci"], "Verify exists, CI does not: CI is proposed for it");
  const b = project({ ...PLAIN_APP, "AGENTS.md": "# Agents\n\n<!-- blueprint:onboarding-required -->\n", "blueprint/config.json": '{"git":{"landing":"pull-request"}}\n', "blueprint/.state/manifest.json": '{"version":"1.17.0"}\n' });
  const pb = planSetup(b.store); assert.deepEqual([pb.built.scope.install, pb.built.scope.config, pb.built.scope.adoption], [false, false, "onboard"]);
  assert.match(formatSetupPlan(pb), /Blueprint onboarding complete[^\n]*marker/);
  const c = project({ ...PLAIN_APP, "AGENTS.md": "# Agents\nBuild it.\n", "blueprint/config.json": '{"git":{"landing":"pull-request"}}\n', "blueprint/.state/manifest.json": '{"version":"1.17.0"}\n' });
  assert.equal(planSetup(c.store).built.scope.verify, "ci", "a Verify command is missing and package.json has checks to reuse");
  const d = project({ "AGENTS.md": "# Agents\n", "blueprint/config.json": '{"git":{"landing":"pull-request"}}\n', "blueprint/.state/manifest.json": '{"version":"1.17.0"}\n' }, { noPackage: true });
  assert.equal(planSetup(d.store).built.scope.verify, "exception", "nothing meaningful to verify: a documented exception is the only honest answer");
});

test("documented verification exception: recorded by esspi (not hand-edited), committed with the PR, accepted as Verify", () => {
  fakeNpx(); setProviderOverride(fakeProvider());
  const { f, store } = project({ "AGENTS.md": "# Agents\n", "blueprint/config.json": '{"git":{"landing":"pull-request"}}\n', "blueprint/.state/manifest.json": '{"version":"1.17.0"}\n' }, { noPackage: true });
  const plan = planSetup(store); assert.equal(plan.built.scope.verify, "exception"); approve(f, plan.built.id);
  const p = prepareSetup(store); assert.match(p.brief, /esspi setup-exception/);
  throwsCode(() => finishSetup(store), "NO_CHANGE");                                           // nothing recorded yet
  throwsCode(() => recordVerifyException(store, "short"), "BAD_ARGS");
  recordVerifyException(store, "A static brochure site; there is nothing to execute.");
  const r = finishSetup(store); assert.deepEqual(r.changed, [".esspi-ai-dev.json"]);
  assert.equal(JSON.parse(sh(f.origin, "show", `${SETUP_BRANCH}:.esspi-ai-dev.json`)).verify.exception, "A static brochure site; there is nothing to execute.");
});

// ---- interruption, resume, concurrency ---------------------------------------------------------------------------------------------------------

test("an interrupted setup resumes from its checkpoint: no new approval, no second install, nothing overwritten", () => {
  const npx = fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const { f, store } = project(PLAIN_APP);
  const plan = planSetup(store); approve(f, plan.built.id);
  process.env.FAKE_NPX_MODE = "fail";
  throwsCode(() => prepareSetup(store), "INSTALL_FAILED", /nothing was committed or pushed/);
  assert.equal(store.read().setup?.phase, "prepared", "the checkpoint was recorded before anything ran");
  delete process.env.FAKE_NPX_MODE;
  const p = prepareSetup(store);                                                              // resumes with the SAME approval (the failed run did not discard it)
  assert.equal(p.resumed, true); assert.equal(npx.calls().filter((c) => /--claude/.test(c)).length, 2, "the failed attempt and the retry; never a third");
  writeFileSync(join(p.worktree, "agent-note.txt"), "x"); agentFinishes(p.worktree);
  const again = prepareSetup(store);                                                          // a repeat call is idempotent and touches nothing
  assert.equal(again.resumed, true); assert.equal(npx.calls().filter((c) => /--claude/.test(c)).length, 2);
  assert.equal(readFileSync(join(p.worktree, "AGENTS.md"), "utf8"), AGENTS_DONE, "the agent's work survived the resume");
  throwsCode(() => finishSetup(store), "UNEXPECTED_CHANGES", /agent-note\.txt/);              // and finish still enforces the allow-list
  sh(p.worktree, "reset", "-q"); rmSync(join(p.worktree, "agent-note.txt"));
  const r = finishSetup(store); assert.equal(r.already, false);
  assert.equal(finishSetup(store).already, true, "finishing twice returns the same PR; no second PR");
  assert.equal(prov.created.length, 1);
});

test("a push/PR failure leaves a local commit; finish resumes without re-running anything", () => {
  fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const { f, store } = project(PLAIN_APP);
  approve(f, planSetup(store).built.id); const p = prepareSetup(store); agentFinishes(p.worktree);
  sh(f.origin, "config", "receive.denyDeleteCurrent", "ignore");
  const hook = join(f.origin, "hooks", "pre-receive"); writeFileSync(hook, "#!/bin/sh\nexit 1\n"); chmodSync(hook, 0o755);
  throwsCode(() => finishSetup(store), "PUSH_FAILED");
  assert.equal(store.read().setup?.phase, "prepared");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  const r = finishSetup(store); assert.equal(r.created, true); assert.equal(sh(p.worktree, "log", "--format=%s", `origin/main..HEAD`).split("\n").length, 1, "exactly one setup commit");
});

test("concurrent setup requests: one at a time; the second waits or is told, and a repeat after the first changes nothing", () => {
  const npx = fakeNpx(); setProviderOverride(fakeProvider());
  const { f, store } = project(PLAIN_APP);
  approve(f, planSetup(store).built.id);
  process.env.ESSPI_SETUP_LOCK_WAIT_MS = "300";
  withLock(store.lockPath("setup"), () => { throwsCode(() => prepareSetup(store), "SETUP_BUSY", /one setup at a time/); throwsCode(() => finishSetup(store), "SETUP_BUSY"); }, { leaseMs: 60_000 });
  assert.equal(npx.calls().length, 0, "the busy attempt did nothing");
  withLock(store.lockPath("setup"), () => { assert.equal(cleanupSetup(store).action, "none"); }, { leaseMs: 60_000 });        // cleanup never waits for a running setup
  prepareSetup(store);
  const n = npx.calls().length;
  const second = prepareSetup(store); assert.equal(second.resumed, true); assert.equal(npx.calls().length, n);
});

// ---- the target changes after approval ---------------------------------------------------------------------------------------------------------

test("target changed after approval, SAME scope: setup carries on from the new base (rebased) without asking again", () => {
  fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const { f, store } = project(PLAIN_APP);
  approve(f, planSetup(store).built.id); const p = prepareSetup(store); agentFinishes(p.worktree);
  advance(f, "unrelated.md", "someone else's work\n");
  const r = finishSetup(store);
  assert.equal(r.rebased, true);
  assert.equal(sh(p.worktree, "merge-base", "HEAD", "origin/main"), sh(p.worktree, "rev-parse", "origin/main"), "the setup commit sits on the moved target");
  assert.equal(sh(f.origin, "show", `${SETUP_BRANCH}:unrelated.md`), "someone else's work");
});

test("target changed after approval, DIFFERENT scope: renewed approval is required, naming the new proposal; the old approval is not reused", () => {
  fakeNpx(); setProviderOverride(fakeProvider());
  const { f, store } = project(PLAIN_APP);
  const old = planSetup(store).built.id; approve(f, old); const p = prepareSetup(store); agentFinishes(p.worktree);
  advance(f, ".esspi-ai-dev.json", '{"version":1,"verify":{"exception":"documented elsewhere on the target"}}\n');
  const now = planSetup(store).built.id; assert.notEqual(now, old);
  throwsCode(() => finishSetup(store), "NEEDS_YOUR_REQUEST", new RegExp(`approve ${now}`));
  assert.equal(sh(f.origin, "branch", "--list", SETUP_BRANCH), "", "nothing was pushed");
  approve(f, now);
  const r = finishSetup(store); assert.equal(r.created, true); assert.equal(store.read().setup?.approvedId, planSetup(store).built.repoId);
  // the same applies when a prepared setup is resumed
  const g = project(PLAIN_APP); fakeNpx(); setProviderOverride(fakeProvider());
  approve(g.f, planSetup(g.store).built.id); prepareSetup(g.store);
  advance(g.f, ".esspi-ai-dev.json", '{"version":1,"verify":{"exception":"documented elsewhere on the target"}}\n');
  throwsCode(() => prepareSetup(g.store), "NEEDS_YOUR_REQUEST", /scope of the setup changed/);
});

test("when the committed target already has the Blueprint files (another PR landed it), setup proposes only what is still missing", () => {
  const { f, store } = project(PLAIN_APP);
  const before = planSetup(store).built.scope; assert.equal(before.install, true);
  advance(f, "blueprint/.state/manifest.json", '{"version":"1.17.0"}\n'); advance(f, "blueprint/config.json", '{"git":{"landing":"pull-request"}}\n');
  const after = planSetup(store).built.scope; assert.deepEqual([after.install, after.config], [false, false]);
});

// ---- cleanup ------------------------------------------------------------------------------------------------------------------------------------

function published(): { f: Fixture; store: Store; prov: ReturnType<typeof fakeProvider>; wt: string; head: string; n: number } {
  fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const { f, store } = project(PLAIN_APP);
  const { prepared, fin } = fullSetup(f, store, prov);
  return { f, store, prov, wt: prepared.worktree, head: sh(prepared.worktree, "rev-parse", "HEAD"), n: fin.pr.number };
}

for (const how of ["merge", "squash", "rebase"] as const) {
  test(`cleanup after a ${how} merge into the expected branch: worktree and local branch are removed, the remote branch and the developer's checkout are left alone`, () => {
    const x = published();
    assert.equal(cleanupSetup(x.store).action, "kept", "an OPEN PR keeps everything"); assert.ok(existsSync(x.wt));
    if (how === "rebase") advance(x.f, "moved.md", "main moved while the PR was open\n");     // otherwise a "rebase" is just a fast-forward
    mergeOnOrigin(x.f, how); markMerged(x.prov, x.n, x.head);
    sh(x.f.work, "fetch", "-q", "origin");
    const contained = ((): boolean => { try { sh(x.f.work, "merge-base", "--is-ancestor", x.head, "origin/main"); return true; } catch { return false; } })();
    assert.equal(contained, how === "merge", "squash and rebase merges leave the branch tip outside the target's history: ancestry cannot be the proof");
    const c = cleanupSetup(x.store); assert.equal(c.action, "cleaned", c.detail);
    assert.equal(existsSync(x.wt), false); assert.equal(sh(x.f.work, "branch", "--list", SETUP_BRANCH), "");
    assert.notEqual(sh(x.f.origin, "branch", "--list", SETUP_BRANCH), "", "the remote branch is GitHub's to delete");
    assert.equal(x.store.read().setup?.phase, "cleaned");
    assert.equal(cleanupSetup(x.store).action, "none", "idempotent");
  });
}

test("cleanup refuses when the PR merged into a DIFFERENT branch, is closed, or its state is unknown; everything is kept", () => {
  const x = published();
  markMerged(x.prov, x.n, x.head, "develop");
  const w = cleanupSetup(x.store); assert.equal(w.action, "kept"); assert.match(w.detail, /merged into develop, not the expected main/); assert.ok(existsSync(x.wt));
  x.prov.prs.set(x.n, { number: x.n, url: "u", state: "CLOSED" }); assert.match(cleanupSetup(x.store).detail, /CLOSED, not merged/); assert.ok(existsSync(x.wt));
  x.prov.offline = true; assert.match(cleanupSetup(x.store).detail, /state unknown/); assert.ok(existsSync(x.wt));
  // a new setup run is refused while the previous PR is closed: it never overwrites the kept branch
  x.prov.offline = false; x.prov.prs.set(x.n, { number: x.n, url: "u", state: "CLOSED" });
  advance(x.f, ".esspi-ai-dev.json", '{"version":1,"verify":{"exception":"a documented reason here"}}\n');
  approve(x.f, planSetup(x.store).built.id); throwsCode(() => prepareSetup(x.store), "SETUP_PR_PENDING", /kept untouched/);
});

test("cleanup never removes uncommitted or unpublished work: untracked file, edited file, or an extra local commit keep everything", () => {
  const a = published(); mergeOnOrigin(a.f, "squash"); markMerged(a.prov, a.n, a.head);
  writeFileSync(join(a.wt, "notes.txt"), "mine"); const k1 = cleanupSetup(a.store); assert.equal(k1.action, "kept"); assert.match(k1.detail, /uncommitted or untracked/); assert.ok(existsSync(join(a.wt, "notes.txt")));
  rmOne(join(a.wt, "notes.txt")); writeFileSync(join(a.wt, "AGENTS.md"), "edited\n"); assert.equal(cleanupSetup(a.store).action, "kept");
  sh(a.wt, "checkout", "-q", "--", "AGENTS.md");
  commitIn(a.wt, "late.txt", "unpublished\n", "late commit"); const k2 = cleanupSetup(a.store);
  assert.equal(k2.action, "kept"); assert.match(k2.detail, /not part of the merged PR/); assert.ok(existsSync(a.wt)); assert.notEqual(sh(a.f.work, "branch", "--list", SETUP_BRANCH), "");
});
function rmOne(p: string) { sh(join(p, ".."), "clean", "-fq", "--", p.split("/").pop()!); }

test("cleanup is driven by the monitor tick, leaves every team worktree alone, and a later setup run can start", () => {
  const x = published();
  advance(x.f, "base.md", "b\n"); sh(x.f.work, "pull", "-q", "--ff-only", "origin", "main");
  mergeOnOrigin(x.f, "merge"); markMerged(x.prov, x.n, x.head);
  const wtBefore = sh(x.f.work, "worktree", "list", "--porcelain");
  const t = startTeam(x.store, { team: "1", title: "A free title" });
  const r = tick(x.store, { force: true });
  assert.ok(r.changes.some((c) => /removed the setup worktree/.test(c)), r.changes.join());
  assert.equal(existsSync(x.wt), false); assert.ok(existsSync(t.worktree), "a running team is untouched"); assert.equal(x.store.read().tasks[t.id]!.state, "INITIALIZING");
  assert.notEqual(wtBefore, "");
  assert.equal(x.store.read().setup?.phase, "cleaned");
});

// ---- no reliance on a global Blueprint CLI; guard rules ---------------------------------------------------------------------------------------

test("an outdated global create-ai-blueprint on PATH is never consulted: readiness comes from the committed target and the pinned runner", () => {
  const dir = mkdtempSync(join(tmpdir(), "old-cli-")); writeFileSync(join(dir, "create-ai-blueprint"), `#!/bin/sh\necho called >> "${dir}/calls"\necho '{"blueprint":{"version":"1.9.0"},"health":"ok"}'\n`); chmodSync(join(dir, "create-ai-blueprint"), 0o755);
  const saved = process.env.PATH; process.env.PATH = `${dir}:${saved}`; restore.push(() => { process.env.PATH = saved; });
  const { store } = configured({ "blueprint/context/project-overview.md": "real\n" });
  const plan = planSetup(store); const report = discover(store.ctx, { network: false, assessment: plan.built.a });
  assert.equal(existsSync(join(dir, "calls")), false, "the global CLI was never run");
  assert.equal(report.blueprint.state, "working"); assert.equal(report.blueprint.version, "1.17.0");
  assert.doesNotMatch(formatReport(report), /1\.9\.0|incompatible/);
});

test("setup verbs are guarded by role: sub-agents other than the Setup Agent cannot prepare, finish, record exceptions or clean up", () => {
  const { f } = project(PLAIN_APP);
  const d = (command: string, agent_type?: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd: f.work, ...(agent_type ? { agent_type } : {}) }).decision;
  assert.equal(d("esspi setup-prepare", "esspi-ai-dev:setup"), "deny"); assert.equal(d("esspi setup-prepare", "esspi-ai-dev:development"), "deny");
  assert.equal(d("esspi setup-finish", "esspi-ai-dev:development"), "deny"); assert.equal(d("esspi setup-finish", "esspi-ai-dev:setup"), "allow");
  assert.equal(d('esspi setup-exception "no tests exist here"', "esspi-ai-dev:verification"), "deny"); assert.equal(d('esspi setup-exception "no tests exist here"', "esspi-ai-dev:setup"), "allow");
  assert.equal(d("esspi setup-cleanup", "esspi-ai-dev:setup"), "deny");
});
