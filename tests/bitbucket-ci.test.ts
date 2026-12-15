// Beta.12: provider-aware CI in setup. GitHub keeps Blueprint's /ci; Bitbucket gets ESSPI's own Bitbucket CI skill (read by the Setup Agent from the brief), reuses an existing
// bitbucket-pipelines.yml untouched, proposes one only when missing, and the engine refuses unsafe or unwanted pipeline changes. Offline: a fake `npx` stands in for Blueprint.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { connectRepo, openStore, setProviderOverride } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { cleanupSetup } from "../plugins/esspi-ai-dev/engine/setup-cleanup.ts";
import { allowedFor, assessCommitted, committedAt, describeScope, pipelineProblems, PIPELINES_PATH, projectPlanIsPlaceholder } from "../plugins/esspi-ai-dev/engine/setup-plan.ts";
import { BITBUCKET_CI_SKILL, buildBrief, finishSetup, planSetup, prepareSetup, SETUP_BRANCH } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";
import { redact } from "../plugins/esspi-ai-dev/engine/util.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { advanceOrigin, fakeProvider, hostedAs, makeFixture, sh, type Fixture } from "./helpers.ts";
import { setupBlockers } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";
import { formatSetupPlan } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";

const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}`);
const restore: Array<() => void> = [];
afterEach(() => { setProviderOverride(null); while (restore.length) restore.pop()!(); });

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

/** A repo whose origin/main has NO Blueprint (plus the given committed files); returns the store connected to a fake GitHub. */
function project(files: Record<string, string> = {}, provider: "github" | "bitbucket-cloud" = "bitbucket-cloud"): { f: Fixture; store: Store } {
  const f = makeFixture();
  sh(f.work, "rm", "-rq", "blueprint"); 
  for (const [p, t] of Object.entries(files)) { mkdirSync(join(f.work, p, ".."), { recursive: true }); writeFileSync(join(f.work, p), t); }
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "project without blueprint"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); connectRepo(store);
  hostedAs(f, provider === "github" ? "git@github.com:acme/site.git" : "git@bitbucket.org:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, provider === "github" ? { provider, host: "github.com", owner: "acme", repo: "site" } : { provider, host: "bitbucket.org", owner: "acme", repo: "site" }); });
  return { f, store };
}
const approve = (f: Fixture, id: string) => assert.match(handlePrompt({ prompt: `/esspi-ai-dev:setup approve ${id}`, cwd: f.work }).additionalContext ?? "", /RECORDED/);
const wtOf = (store: Store) => join(store.ctx.worktreesDir, "setup-landing");
const AGENTS_DONE = "# Agents\n\nBuild: `npm run build`\nVerify: npm test\n";
/** What the Setup Agent's /onboard or /adopt leaves behind: AGENTS.md tuned (marker gone) with one Verify command. */
function agentFinishes(wt: string, agents = AGENTS_DONE) { writeFileSync(join(wt, "AGENTS.md"), agents); }
const PLAIN_APP = { "package.json": '{"name":"shop","description":"A small shop","scripts":{"test":"echo ok","lint":"echo lint"}}\n' };
const GOOD_PIPELINE = `image: node:22.11.0\n\npipelines:\n  pull-requests:\n    '**':\n      - step:\n          name: Verify\n          caches:\n            - node\n          max-time: 10\n          script:\n            - npm ci\n            - npm test\n  branches:\n    main:\n      - step:\n          name: Verify\n          script:\n            - npm ci\n            - npm test\n\ndefinitions:\n  caches:\n    node: node_modules\n`;

/** The setup the agent finishes: Verify defined in AGENTS.md, optionally a pipeline file. */
function agent(wt: string, pipeline?: string) {
  writeFileSync(join(wt, "AGENTS.md"), "# Agents\n\nBuild: `npm run build`\nVerify: npm test\n");
  if (pipeline !== undefined) writeFileSync(join(wt, PIPELINES_PATH), pipeline);
}
function prepared(files: Record<string, string>, provider: "github" | "bitbucket-cloud" = "bitbucket-cloud") {
  fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const { f, store } = project(files, provider);
  const plan = planSetup(store); approve(f, plan.built.id);
  return { f, store, prov, plan, p: prepareSetup(store) };
}

test("pipelineProblems: a plain Verify pipeline passes; paid, deploying, floating, secret-bearing or section-less files are refused", () => {
  assert.deepEqual(pipelineProblems(GOOD_PIPELINE, redact), []);
  const bad: Array<[string, RegExp]> = [
    ["image: node:22\npipelines:\n  default:\n    - step:\n        size: 2x\n        script:\n          - npm test\n", /larger build size/],
    ["image: node:22\npipelines:\n  default:\n    - step:\n        services:\n          - docker\n        script:\n          - npm test\n", /services/],
    ["image: node:22\npipelines:\n  default:\n    - step:\n        deployment: production\n        script:\n          - ./deploy.sh\n", /deployment/],
    ["image: node:22\npipelines:\n  default:\n    - step:\n        trigger: manual\n        script:\n          - npm test\n", /manual/],
    ["image: node:22\npipelines:\n  custom:\n    nightly:\n      - step:\n          script:\n            - npm test\n", /custom|scheduled/],
    ["image: node:22\npipelines:\n  default:\n    - step:\n        script:\n          - pipe: atlassian/aws-s3-deploy:1.0.0\n", /pipe/],
    ["image: node:latest\npipelines:\n  default:\n    - step:\n        script:\n          - npm test\n", /not pinned/],
    ["image: node\npipelines:\n  default:\n    - step:\n        script:\n          - npm test\n", /not pinned/],
    ["pipelines:\n  default:\n    - step:\n        script:\n          - npm test\n", /no Docker/],
    ["image: node:22\nsteps:\n  - run: npm test\n", /pipelines:/],
    ["image: node:22\npipelines:\n  default:\n    - step:\n        script:\n          - curl -u me:abcdef123456 https://x\n          - export API_KEY=abcdef0123456789\n", /secret/],
    ["image: node:22\npipelines:\n  default:\n    - step:\n        runs-on: self.hosted\n        script:\n          - npm test\n", /self-hosted/],
  ];
  for (const [text, re] of bad) assert.match(pipelineProblems(text, redact).join("; "), re, text.slice(0, 80));
  assert.deepEqual(pipelineProblems(GOOD_PIPELINE.replace("npm ci", "npm ci # install, size: 2x in a comment"), redact), [], "comments are not configuration");
  assert.deepEqual(pipelineProblems(GOOD_PIPELINE.replace("npm test", "npm test -- --token-count"), redact), []);
});

test("the provider picks the CI step: GitHub keeps /ci, Bitbucket gets ESSPI's skill, an exception route stays for both, and a Verify command already defined needs neither", () => {
  fakeNpx();
  const gh = project(PLAIN_APP, "github"); const bb = project(PLAIN_APP, "bitbucket-cloud");
  const a = (s: Store, provider: "github" | "bitbucket-cloud") => assessCommitted(committedAt(s.ctx.repoRoot, "origin/main"), "x", provider);
  assert.equal(a(gh.store, "github").scope.verify, "ci"); assert.equal(a(bb.store, "bitbucket-cloud").scope.verify, "pipelines");
  const ghBrief = buildBrief(a(gh.store, "github"), a(gh.store, "github").scope, "/wt", []);
  const bbBrief = buildBrief(a(bb.store, "bitbucket-cloud"), a(bb.store, "bitbucket-cloud").scope, "/wt", []);
  assert.match(ghBrief, /\/ci \(\.claude\/skills\/ci\/SKILL\.md\)/); assert.ok(!ghBrief.includes(BITBUCKET_CI_SKILL));
  assert.ok(bbBrief.includes(BITBUCKET_CI_SKILL), "the brief names ESSPI's skill by absolute path");
  assert.doesNotMatch(bbBrief, /\/ci \(\.claude\/skills\/ci\/SKILL\.md\)/, "Blueprint's /ci is never run for Bitbucket");
  assert.match(bbBrief, /does not exist: propose one/); assert.match(bbBrief, /esspi setup-exception/);
  assert.ok(existsSync(BITBUCKET_CI_SKILL), "the skill ships inside the plugin, next to the engine");
  assert.match(describeScope(a(bb.store, "bitbucket-cloud").scope, a(bb.store, "bitbucket-cloud")).join("\n"), /never enables Pipelines/);
  // existing pipeline: reused, and the brief says it must stay unchanged
  const withPipe = project({ ...PLAIN_APP, [PIPELINES_PATH]: GOOD_PIPELINE }, "bitbucket-cloud");
  const wa = a(withPipe.store, "bitbucket-cloud");
  assert.equal(wa.verify.ci, true); assert.match(buildBrief(wa, wa.scope, "/wt", []), /byte for byte unchanged/);
  // a Verify command already defined but CI missing: CI is proposed for THAT command (see the CI decision tests below); with CI present there is nothing to propose
  const done = project({ ...PLAIN_APP, "AGENTS.md": "# Agents\n\nVerify: npm test\n" }, "bitbucket-cloud");
  assert.equal(a(done.store, "bitbucket-cloud").scope.verify, "pipelines");
  const doneCi = project({ ...PLAIN_APP, "AGENTS.md": "# Agents\n\nVerify: npm test\n", [PIPELINES_PATH]: GOOD_PIPELINE }, "bitbucket-cloud");
  assert.equal(a(doneCi.store, "bitbucket-cloud").scope.verify, null);
  // no checks at all: the exception route on both
  const none = project({ "README.md": "# x\n" }, "bitbucket-cloud");
  sh(none.f.work, "rm", "-q", "package.json"); sh(none.f.work, "commit", "-q", "-m", "no checks"); sh(none.f.work, "push", "-q", "origin", "main");
  assert.equal(a(none.store, "bitbucket-cloud").scope.verify, "exception");
  // allow-lists
  assert.ok(allowedFor("github").some((re) => re.test(".github/workflows/v.yml"))); assert.ok(!allowedFor("github").some((re) => re.test(PIPELINES_PATH)));
  assert.ok(allowedFor("bitbucket-cloud").some((re) => re.test(PIPELINES_PATH))); assert.ok(!allowedFor("bitbucket-cloud").some((re) => re.test(".github/workflows/v.yml")));
});

test("Bitbucket setup, pipeline missing: the agent's proposed bitbucket-pipelines.yml travels in the ONE setup pull request; nothing reaches the target branch", () => {
  const { f, prov, p } = prepared(PLAIN_APP);
  assert.ok(p.brief.includes(BITBUCKET_CI_SKILL));
  const mainBefore = sh(f.origin, "rev-parse", "main");
  agent(p.worktree, GOOD_PIPELINE);
  const r = finishSetup(openStore(f.work));
  assert.ok(r.changed.includes(PIPELINES_PATH)); assert.equal(r.created, true);
  assert.deepEqual(prov.created.map((c) => [c.head, c.base]), [[SETUP_BRANCH, "main"]]);
  assert.equal(sh(f.origin, "rev-parse", "main"), mainBefore);
  assert.equal(sh(f.origin, "show", `${SETUP_BRANCH}:${PIPELINES_PATH}`), GOOD_PIPELINE.trim());
  assert.ok(!r.changed.some((x) => x.startsWith(".github/")), "no GitHub Actions file");
});

test("Bitbucket setup, no pipeline proposed: still finishes, with a warning that CI is absent (unknown), never an invented pipeline", () => {
  const { f, p } = prepared(PLAIN_APP);
  agent(p.worktree);
  const r = finishSetup(openStore(f.work));
  assert.ok(!r.changed.includes(PIPELINES_PATH));
  assert.ok(r.warnings.some((w) => /Bitbucket Pipelines runs Verify/.test(w) && /CI shows as unknown/.test(w)), r.warnings.join("|"));
});

test("Bitbucket setup refuses an unsafe pipeline, touches no existing one, and never accepts GitHub Actions; nothing is committed or pushed on refusal", () => {
  // unsafe proposal
  let t = prepared(PLAIN_APP);
  agent(t.p.worktree, GOOD_PIPELINE.replace("max-time: 10", "max-time: 10\n          size: 4x"));
  throwsCode(() => finishSetup(t.store), "PIPELINES", /larger build size/);
  assert.equal(sh(t.f.origin, "branch", "--list", SETUP_BRANCH), "", "nothing was pushed");
  agent(t.p.worktree, GOOD_PIPELINE);                                                    // the agent fixes it; finishing again works
  assert.ok(finishSetup(t.store).changed.includes(PIPELINES_PATH));
  // an existing pipeline is the developer's: changing or deleting it is refused, leaving it alone is fine
  const mine = `${GOOD_PIPELINE}# mine\n`;
  t = prepared({ ...PLAIN_APP, [PIPELINES_PATH]: mine });
  agent(t.p.worktree, GOOD_PIPELINE.replace("22.11.0", "20.0.0"));
  throwsCode(() => finishSetup(t.store), "PIPELINES", /already exists and is yours/);
  writeFileSync(join(t.p.worktree, PIPELINES_PATH), mine);
  const ok = finishSetup(t.store);
  assert.ok(!ok.changed.includes(PIPELINES_PATH)); assert.equal(sh(t.f.origin, "show", `${SETUP_BRANCH}:${PIPELINES_PATH}`), mine.trim());
  // GitHub Actions in a Bitbucket repository
  t = prepared(PLAIN_APP);
  agent(t.p.worktree); mkdirSync(join(t.p.worktree, ".github", "workflows"), { recursive: true }); writeFileSync(join(t.p.worktree, ".github", "workflows", "verify.yml"), "name: Verify\n");
  throwsCode(() => finishSetup(t.store), "UNEXPECTED_CHANGES", /\.github\/workflows/);
  // a Bitbucket pipeline in a GitHub repository
  t = prepared(PLAIN_APP, "github");
  agent(t.p.worktree, GOOD_PIPELINE);
  throwsCode(() => finishSetup(t.store), "UNEXPECTED_CHANGES", /bitbucket-pipelines/);
});

test("GitHub setup is unchanged: Blueprint's /ci path, workflow files allowed, no Bitbucket skill mentioned", () => {
  const { p, store } = prepared(PLAIN_APP, "github");
  assert.match(p.brief, /\/ci \(\.claude\/skills\/ci\/SKILL\.md\)/); assert.doesNotMatch(p.brief, /bitbucket-ci|Bitbucket CI/);
  mkdirSync(join(p.worktree, ".github", "workflows"), { recursive: true }); writeFileSync(join(p.worktree, ".github", "workflows", "verify.yml"), "name: Verify\n");
  agent(p.worktree);
  assert.ok(finishSetup(store).changed.includes(".github/workflows/verify.yml"));
});

test("the Bitbucket CI skill keeps its promises in writing, and cannot be mistaken for a command, a Blueprint file or a second workflow", () => {
  const text = readFileSync(BITBUCKET_CI_SKILL, "utf8");
  const front = /^---\n([\s\S]*?)\n---/.exec(text)![1]!;
  assert.match(front, /^name:\s*bitbucket-ci$/m); assert.match(front, /^disable-model-invocation:\s*true$/m);
  for (const must of [/Only when the Setup Agent reads this file/i, /Do not modify, reformat, reorder or delete it/, /never.*`size: 2x`/is, /Never put a secret/, /enabled by a person/i, /prepared, not verified/, /unknown/, /no second approval/i, /Never modify AI Blueprint/i, /never read the ESSPI credential file/i, /Never invent checks/, /Never commit, push, merge/])
    assert.match(text, must);
  assert.doesNotMatch(text, /esspi (?:publish|advance|plan-submit|verify-record)/, "no gate or workflow verb is reachable from it");
  for (const m of text.matchAll(/`esspi ([a-z-]+)/g)) assert.match(readFileSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "engine", "cli.ts"), "utf8"), new RegExp(`"${m[1]}"`));
  assert.ok(!existsSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "agents", "bitbucket-ci.md")), "no new agent");
  assert.match(readFileSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "agents", "setup.md"), "utf8"), /Bitbucket CI skill/);
});

// ---- CI is proposed whenever it is missing, even when a Verify command already exists ------------------------------------------------------------------------
/** A project that is otherwise fully set up (Blueprint landed, AGENTS.md tuned with a Verify command, overview generated): only CI can still be proposed. */
function setUp(provider: "github" | "bitbucket-cloud", extra: Record<string, string> = {}, verify = "Verify: npm test") {
  fakeNpx(); const prov = fakeProvider(); setProviderOverride(prov);
  const f = makeFixture();
  writeFileSync(join(f.work, "AGENTS.md"), `# Agents\n\nBuild: \`npm run build\`\n${verify}\n`);
  mkdirSync(join(f.work, "blueprint", "context"), { recursive: true }); writeFileSync(join(f.work, "blueprint", "context", "project-overview.md"), "# Overview\n\nA shop.\n");
  for (const [k, v] of Object.entries(extra)) { mkdirSync(join(f.work, k, ".."), { recursive: true }); writeFileSync(join(f.work, k), v); }
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "set up"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); connectRepo(store);
  hostedAs(f, provider === "github" ? "git@github.com:acme/site.git" : "git@bitbucket.org:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, provider === "github" ? { provider, host: "github.com", owner: "acme", repo: "site" } : { provider, host: "bitbucket.org", owner: "acme", repo: "site" }); });
  return { f, store, prov };
}

test("CI decision: Verify exists but CI is missing -> CI is proposed for that command, on both providers; the readiness stays READY (with a warning) and teams may start", () => {
  for (const provider of ["github", "bitbucket-cloud"] as const) {
    const { store } = setUp(provider);
    const plan = planSetup(store);
    assert.equal(plan.built.a!.scope.verify, provider === "github" ? "ci" : "pipelines");
    assert.equal(plan.state, "warning", "not 'setup required': nothing REQUIRED is missing");
    assert.deepEqual(setupBlockers(plan), [], "a missing CI never blocks teams or setup-check --apply");
    assert.ok(plan.warnings.some((w) => /CI|Pipelines/.test(w)));
    const text = formatSetupPlan(plan);
    assert.match(text, /Proposed \(optional, needs your approval; you may decline and keep working\)/);
    assert.match(text, /your existing Verify command \(npm test\)/); assert.match(text, new RegExp(`/esspi-ai-dev:setup approve ${plan.built.id}`));
    assert.match(text, /If you decline, missing CI stays a warning/);
    assert.equal(provider === "github" ? /bitbucket/i.test(plan.optional.join(" ")) : /GitHub Actions workflow/.test(plan.optional.join(" ")), false, "the proposal names the right provider's CI only");
  }
});

test("CI decision: no proposal when CI exists, when the verification is a documented exception, or when ESSPI cannot propose CI for the host; existing CI is never touched", () => {
  const gh = setUp("github", { ".github/workflows/ci.yml": "name: ci\non: push\njobs: {}\n" });
  assert.equal(planSetup(gh.store).built.a!.scope.verify, null); assert.equal(planSetup(gh.store).state, "ready"); assert.deepEqual(planSetup(gh.store).optional, []);
  const bb = setUp("bitbucket-cloud", { [PIPELINES_PATH]: GOOD_PIPELINE });
  assert.equal(planSetup(bb.store).built.a!.scope.verify, null); assert.equal(planSetup(bb.store).state, "ready");
  const exc = setUp("bitbucket-cloud", { ".esspi-ai-dev.json": '{"version":1,"verify":{"exception":"a static site with nothing to run"}}\n' }, "Verify: none");
  assert.equal(planSetup(exc.store).built.a!.scope.verify, null, "an exception has no command for CI to run");
  const dc = setUp("bitbucket-cloud"); dc.store.mutate((s) => { s.repo!.provider = "bitbucket-dc"; });
  assert.equal(assessCommitted(committedAt(dc.f.work, "origin/main"), "x", "bitbucket-dc").scope.verify, null, "Data Center: no CI proposal");
  assert.equal(assessCommitted(committedAt(dc.f.work, "origin/main"), "x", "unknown").scope.verify, null);
  assert.equal(assessCommitted(committedAt(dc.f.work, "origin/main"), "x").scope.verify, null, "no provider yet: no CI proposal");
});

test("CI decision, Bitbucket: approving adds ONLY the proposed pipeline in the ONE setup PR (the Verify command and AGENTS.md untouched); declining leaves everything as it was", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  const plan = planSetup(store);
  // declining = simply not approving: nothing is prepared, nothing is pushed, readiness stays READY (with a warning)
  assert.equal(plan.state, "warning"); assert.equal(prov.created.length, 0); assert.equal(sh(f.origin, "branch", "--list", SETUP_BRANCH), "");
  approve(f, plan.built.id);
  const p = prepareSetup(store);
  assert.ok(p.brief.includes(BITBUCKET_CI_SKILL)); assert.match(p.brief, /ONLY to add the missing pipeline/); assert.match(p.brief, /already has a Verify command \(npm test\)/);
  assert.doesNotMatch(p.brief, /esspi setup-exception/, "an existing Verify command needs no exception route");
  const mainBefore = sh(f.origin, "rev-parse", "main");
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const r = finishSetup(store);
  assert.deepEqual(r.changed, [PIPELINES_PATH]); assert.deepEqual(prov.created.map((c) => [c.head, c.base]), [[SETUP_BRANCH, "main"]]);
  assert.equal(sh(f.origin, "rev-parse", "main"), mainBefore, "nothing reaches the target branch");
  assert.equal(sh(f.origin, "show", `${SETUP_BRANCH}:AGENTS.md`), sh(f.origin, "show", "main:AGENTS.md"));
});

test("CI decision: the existing Verify command may not be changed by a CI-only setup, and a setup that proposes nothing ends with a clear, harmless message", () => {
  let t = setUp("bitbucket-cloud"); approve(t.f, planSetup(t.store).built.id);
  let p = prepareSetup(t.store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE); writeFileSync(join(p.worktree, "AGENTS.md"), "# Agents\n\nBuild: `npm run build`\nVerify: npm run lint\n");
  throwsCode(() => finishSetup(t.store), "VERIFY_CHANGED", /existing Verify command \(npm test\)/);
  assert.equal(sh(t.f.origin, "branch", "--list", SETUP_BRANCH), "", "nothing pushed");
  writeFileSync(join(p.worktree, "AGENTS.md"), "# Agents\n\nBuild: `npm run build`\nVerify: npm test\n");
  assert.deepEqual(finishSetup(t.store).changed, [PIPELINES_PATH]);
  t = setUp("github"); approve(t.f, planSetup(t.store).built.id); p = prepareSetup(t.store);
  assert.match(p.brief, /\/ci \(\.claude\/skills\/ci\/SKILL\.md\), ONLY to add the missing CI/); assert.doesNotMatch(p.brief, /bitbucket-ci/i);
  throwsCode(() => finishSetup(t.store), "NO_CHANGE", /missing CI is only a warning/);
  assert.equal(planSetup(t.store).state, "warning");
});

test("CI decision, GitHub: an approved CI-only setup adds the workflow only; a workflow that already exists is never overwritten", () => {
  const { f, store, prov } = setUp("github");
  approve(f, planSetup(store).built.id); const p = prepareSetup(store);
  mkdirSync(join(p.worktree, ".github", "workflows"), { recursive: true }); writeFileSync(join(p.worktree, ".github", "workflows", "verify.yml"), "name: Verify\non: pull_request\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
  const r = finishSetup(store);
  assert.deepEqual(r.changed, [".github/workflows/verify.yml"]); assert.deepEqual(prov.created.map((c) => c.head), [SETUP_BRANCH]);
  // with a workflow already committed there is nothing to propose at all
  const have = setUp("github", { ".github/workflows/ci.yml": "name: mine\n" });
  assert.equal(planSetup(have.store).built.a!.scope.verify, null);
});

test("a prepared setup whose target moved: a clean, unused worktree is brought up to the new base by the ENGINE (the agent sees the new file), and finish still adds only the pipeline", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p1 = prepareSetup(store);
  assert.ok(!existsSync(join(p1.worktree, ".nvmrc")));
  advanceOrigin(f, ".nvmrc", "24.19.0\n", "Pin Node version");                          // somebody pushes a version file to the target meanwhile
  const p2 = prepareSetup(store);                                                         // resume
  assert.equal(p2.worktree, p1.worktree); assert.equal(p2.resumed, true);
  assert.equal(readFileSync(join(p2.worktree, ".nvmrc"), "utf8"), "24.19.0\n", "the agent's worktree now has what is committed");
  assert.match(p2.brief, /brought the setup worktree up to the committed/);
  assert.equal(store.read().setup!.baseSha, sh(f.work, "rev-parse", "origin/main"), "the recorded base moved with it, so the finish diff stays exact");
  writeFileSync(join(p2.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const r = finishSetup(store);
  assert.deepEqual(r.changed, [PIPELINES_PATH], "only the pipeline is in the setup PR, not the pushed version file");
  assert.deepEqual(prov.created.map((c) => c.head), [SETUP_BRANCH]);
});

test("a prepared setup that already holds the agent's work is never moved under it", () => {
  const { f, store } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p1 = prepareSetup(store);
  writeFileSync(join(p1.worktree, PIPELINES_PATH), GOOD_PIPELINE);                       // unpublished work in the worktree
  const before = sh(p1.worktree, "rev-parse", "HEAD");
  advanceOrigin(f, ".nvmrc", "24.19.0\n", "Pin Node version");
  const p2 = prepareSetup(store);
  assert.equal(sh(p2.worktree, "rev-parse", "HEAD"), before, "HEAD untouched");
  assert.ok(!existsSync(join(p2.worktree, ".nvmrc")), "nothing was merged into a worktree that holds work");
  assert.equal(readFileSync(join(p2.worktree, PIPELINES_PATH), "utf8"), GOOD_PIPELINE, "the agent's file is intact");
  assert.doesNotMatch(p2.brief, /brought the setup worktree up/);
});

test("the developer removes a prepared setup worktree and its branch, the target has moved: setup starts afresh from the new target and the recorded base follows", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p1 = prepareSetup(store);
  advanceOrigin(f, ".nvmrc", "24.19.0\n", "Pin Node version");
  sh(f.work, "worktree", "remove", "--force", p1.worktree); sh(f.work, "branch", "-D", SETUP_BRANCH);
  const p2 = prepareSetup(store);
  assert.equal(readFileSync(join(p2.worktree, ".nvmrc"), "utf8"), "24.19.0\n");
  assert.equal(store.read().setup!.baseSha, sh(f.work, "rev-parse", "origin/main"));
  writeFileSync(join(p2.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  assert.deepEqual(finishSetup(store).changed, [PIPELINES_PATH], "no stray .nvmrc: the diff is against the new base");
  assert.deepEqual(prov.created.map((c) => c.head), [SETUP_BRANCH]);
});

// ---- the overview dead end found live: the approved plan says "skipped with a note while the plans are still the template", so finish must not block on it ------------------------------
const FEATURE_PLAN = "# Build Plan\n\n- [x] 1. **Add search** - find things\n";
const NO_OVERVIEW = "# Project Overview\n\n_Not generated yet._\n";
const TEMPLATE_PLAN = "# Project Plan\n\n## 1. Problem - What problem are we solving?\n\nAdd the problem that this project solves and its main purpose\n";
const REAL_PLAN = "# Project Plan\n\n## 1. Problem - What problem are we solving?\n\nPeople cannot find the items they own in a shared shop.\n";

test("projectPlanIsPlaceholder: missing, empty and the untouched template are placeholders; a filled-in problem section is not", () => {
  assert.equal(projectPlanIsPlaceholder(null), true);
  assert.equal(projectPlanIsPlaceholder("  \n"), true);
  assert.equal(projectPlanIsPlaceholder(TEMPLATE_PLAN), true);
  assert.equal(projectPlanIsPlaceholder(REAL_PLAN), false);
});

test("approved overview + pipeline while project-plan.md is still the template: finish lands the pipeline and records the skipped overview as a warning (nothing invented)", () => {
  const { f, store, prov } = setUp("bitbucket-cloud", { "blueprint/build-plan.md": FEATURE_PLAN, "blueprint/context/project-overview.md": NO_OVERVIEW, "blueprint/project-plan.md": TEMPLATE_PLAN });
  const plan = planSetup(store);
  assert.equal(plan.built.scope.overview, true, "the free-title feature made the overview part of the proposal");
  assert.equal(plan.built.scope.verify, "pipelines");
  approve(f, plan.built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const r = finishSetup(store);
  assert.deepEqual(r.changed, [PIPELINES_PATH]);
  assert.ok(r.warnings.some((w) => /Project overview generated.*still Blueprint's template/.test(w)), r.warnings.join("\n"));
  assert.deepEqual(prov.created.map((c) => c.head), [SETUP_BRANCH], "one pull request");
});

test("the same setup with a REAL project plan but no overview still refuses to finish: only provable placeholders are tolerated", () => {
  const { f, store, prov } = setUp("bitbucket-cloud", { "blueprint/build-plan.md": FEATURE_PLAN, "blueprint/context/project-overview.md": NO_OVERVIEW, "blueprint/project-plan.md": REAL_PLAN });
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  throwsCode(() => finishSetup(store), "SETUP_INCOMPLETE", /Project overview generated/);
  assert.equal(prov.created.length, 0, "nothing pushed, no pull request");
});

test("a template project plan does not excuse any OTHER missing required item (the agent leaves AGENTS.md without a Verify command)", () => {
  const { f, store, prov } = setUp("bitbucket-cloud", { "blueprint/build-plan.md": FEATURE_PLAN, "blueprint/context/project-overview.md": NO_OVERVIEW, "blueprint/project-plan.md": TEMPLATE_PLAN });
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  writeFileSync(join(p.worktree, "AGENTS.md"), "# Agents\n\nBuild: `npm run build`\n");
  throwsCode(() => finishSetup(store), "SETUP_INCOMPLETE", /Verify/);
  assert.equal(prov.created.length, 0);
});

// ---- found live: a merged setup PR from the SAME branch name must not be mistaken for the new setup's pull request ------------------------------------------------------------------------
const OLD_MERGED = { number: 1, url: "https://example.test/pull/1", state: "MERGED" as const, mergedAt: "2020-01-01T00:00:00Z", headSha: "aaaaaaaa11111111", baseRef: "main" };

test("an earlier MERGED setup PR for the same branch name is not reused: finish opens a NEW pull request", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  prov.findPrByBranch = () => ({ ok: true, detail: "ok", data: OLD_MERGED });            // what the host returns: the newest PR of any state for that branch name
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const r = finishSetup(store);
  assert.equal(r.created, true);
  assert.notEqual(r.pr.number, 1, "not the old pull request");
  assert.deepEqual(prov.created.map((c) => c.head), [SETUP_BRANCH]);
});

test("an OPEN pull request for the branch is still reused (no duplicate)", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  prov.findPrByBranch = () => ({ ok: true, detail: "ok", data: { number: 9, url: "https://example.test/pull/9", state: "OPEN" } });
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const r = finishSetup(store);
  assert.equal(r.created, false); assert.equal(r.pr.number, 9); assert.equal(prov.created.length, 0);
});

test("recovery: a state already recorded against a foreign merged PR is repaired by finish, which opens the real pull request; the branch is never force-pushed", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const first = finishSetup(store);                                                       // opens a pull request normally
  const head = store.read().setup!.headSha!;
  prov.prs.set(1, OLD_MERGED);                                                            // simulate the bad record: published against PR #1, an old merged one
  store.mutate((s) => { s.setup!.pr = { number: 1, url: OLD_MERGED.url }; });
  const again = finishSetup(store);
  assert.equal(again.already, false, "the foreign record was not trusted");
  assert.equal(again.created, true);
  assert.notEqual(again.pr.number, 1);
  assert.equal(store.read().setup!.headSha, head, "same pushed commit");
  assert.equal(first.created, true);
  assert.equal(prov.created.length, 2);
});

test("a published setup whose PR is open, or whose state is unknown, is never judged foreign (idempotent finish)", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const first = finishSetup(store);
  assert.equal(finishSetup(store).already, true);
  prov.offline = true;
  const off = finishSetup(store);
  assert.equal(off.already, true); assert.equal(off.pr.number, first.pr.number);
  assert.equal(prov.created.length, 1);
});

test("recovery, the exact state found live: phase MERGED against a foreign PR (cleanup kept the leftovers); cleanup forgets that PR and setup-finish opens the real one, with no new approval", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  finishSetup(store);
  prov.prs.set(1, OLD_MERGED);
  store.mutate((s) => { s.setup!.pr = { number: 1, url: OLD_MERGED.url }; s.setup!.phase = "merged"; s.setup!.note = "setup PR #1 is merged into main, but the setup leftovers were kept: not the head merged"; });
  const r = cleanupSetup(store);
  assert.equal(r.action, "kept"); assert.match(r.detail, /earlier, already merged pull request/);
  assert.equal(store.read().setup!.phase, "prepared"); assert.equal(store.read().setup!.pr, undefined);
  assert.ok(existsSync(p.worktree), "nothing was removed");
  const again = finishSetup(store);                                                       // same approved scope: no new approval needed
  assert.equal(again.created, true); assert.notEqual(again.pr.number, 1);
});

test("cleanup still removes a setup whose PR really merged THIS head (a squash merge), and never touches an OPEN one", () => {
  const { f, store, prov } = setUp("bitbucket-cloud");
  approve(f, planSetup(store).built.id);
  const p = prepareSetup(store);
  writeFileSync(join(p.worktree, PIPELINES_PATH), GOOD_PIPELINE);
  const r1 = finishSetup(store); const head = store.read().setup!.headSha!;
  assert.equal(cleanupSetup(store).action, "kept");                                       // open
  prov.prs.set(r1.pr.number, { number: r1.pr.number, url: r1.pr.url, state: "MERGED", mergedAt: new Date().toISOString(), headSha: head, baseRef: "main" });
  assert.equal(cleanupSetup(store).action, "cleaned", "the host merged exactly the head this setup pushed: it is OUR pull request, not foreign");
  assert.equal(store.read().setup!.phase, "cleaned"); assert.ok(!existsSync(p.worktree), "the setup worktree was removed after the confirmed merge");
});
