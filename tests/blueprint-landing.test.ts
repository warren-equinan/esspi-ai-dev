// AI Blueprint pull-request landing as the standard Team Mode setup, Blueprint-compatible parallel teams, and the preview/revocation rules that go with them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, cancel, connectRepo, openStore, planSubmit, reportPrepare, resume, setProviderOverride, startTeam, stop, verifyRecord, activateQueued } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { alignLocalDefault, assertBaselineReady, cmpVersion, judge, kebab, mergeLanding, parseBuildPlan, planFeature, filesAtRef } from "../plugins/esspi-ai-dev/engine/blueprint.ts";
import { recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { portFree, previewGate, startAutoPreview, stopOwnedPreview } from "../plugins/esspi-ai-dev/engine/preview.ts";
import { recoverTask } from "../plugins/esspi-ai-dev/engine/recover.ts";
import { applyLanding, planLanding, SETUP_BRANCH } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, fakeProvider, hostedAs, makeFixture, sh, type Fixture } from "./helpers.ts";

const CFG = (extra: object = {}, git: object = { landing: "pull-request", featureBranchPrefix: "feature/" }) => `${JSON.stringify({ schemaVersion: 1, git, ...extra }, null, 2)}\n`;
const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}`);

/** A repo whose origin/main is at an OLD Blueprint (1.9.0, no git.landing) with a custom config key; the working checkout is in sync with it. */
function oldBlueprint(): { f: Fixture; store: Store } {
  const f = makeFixture();
  writeFileSync(join(f.work, "blueprint", "config.json"), `${JSON.stringify({ schemaVersion: 1, custom: { keep: "me" }, git: { featureBranchPrefix: "feature/" } }, null, 4)}\n`);
  writeFileSync(join(f.work, "blueprint", ".state", "manifest.json"), '{"version":"1.9.0"}\n');
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "old blueprint"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); connectRepo(store);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });   // so the (fake) provider is used
  return { f, store };
}
/** A fake `npx` that behaves like `create-ai-blueprint@1.17.0 update --yes` (or misbehaves, by FAKE_NPX_MODE). */
function fakeNpx(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "fake-npx-"));
  writeFileSync(join(dir, "npx"), `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$*" in *create-ai-blueprint@1.17.0*update*--yes*) ;; *) echo "unexpected args: $*" >&2; exit 9;; esac
[ "$FAKE_NPX_MODE" = "fail" ] && { echo "boom" >&2; exit 1; }
mkdir -p .claude/skills/feature blueprint/.state
echo "skill v1.17" > .claude/skills/feature/SKILL.md
echo '{"version":"1.17.0"}' > blueprint/.state/manifest.json
[ "$FAKE_NPX_MODE" = "stray" ] && echo "x" > src-evil.ts
exit 0
`);
  chmodSync(join(dir, "npx"), 0o755);
  const saved = process.env.PATH; process.env.PATH = `${dir}:${saved}`;
  return () => { process.env.PATH = saved; };
}
const restore: Array<() => void> = [];
afterEach(() => { setProviderOverride(null); delete process.env.FAKE_NPX_MODE; while (restore.length) restore.pop()!(); });

// ---- pure rules -------------------------------------------------------------------------------------------------------------------------

test("policy judge: missing, wrong, malformed and too-old Blueprint are all problems; the standard baseline passes; no fallback is invented", () => {
  const ok = { config: CFG(), manifest: '{"version":"1.17.0"}', buildPlan: null };
  assert.equal(judge(ok).ok, true);
  assert.equal(judge({ ...ok, manifest: '{"version":"1.12.0"}' }).ok, true);
  assert.match(judge({ ...ok, manifest: '{"version":"1.11.1"}' }).problems.join(), /predates git\.landing/);
  assert.match(judge({ ...ok, manifest: '{"version":"1.9.0"}' }).problems.join(), /1\.12\.0 or later/);
  assert.match(judge({ ...ok, manifest: null }).problems.join(), /manifest\.json is missing/);
  assert.match(judge({ ...ok, config: null }).problems.join(), /config\.json is missing/);
  assert.match(judge({ ...ok, config: CFG({}, { landing: "local-merge" }) }).problems.join(), /needs "pull-request"/);
  assert.match(judge({ ...ok, config: CFG({}, { featureBranchPrefix: "feature/" }) }).problems.join(), /git\.landing is not set/);
  assert.match(judge({ ...ok, config: "{ nope" }).problems.join(), /not valid JSON/);
  assert.match(judge({ ...ok, config: '{"git": []}' }).problems.join(), /"git" must be an object/);
  assert.match(judge({ ...ok, config: CFG({}, { landing: "pull-request", featureBranchPrefix: "Feature" }) }).problems.join(), /featureBranchPrefix/);
  assert.ok(cmpVersion("1.17.0", "1.12.0") > 0 && cmpVersion("1.9.0", "1.12.0") < 0 && cmpVersion("1.12.0", "1.12.0") === 0);
});

test("config merge adds ONLY git.landing: other keys, their order and the file's indentation are preserved; an already-correct file is untouched", () => {
  const src = `${JSON.stringify({ schemaVersion: 1, workflow: { stepReview: "feature" }, git: { featureBranchPrefix: "feature/", fixBranchPrefix: "fix/" }, custom: [1, 2] }, null, 4)}\n`;
  const m = mergeLanding(src);
  assert.equal(m.changed, true);
  const j = JSON.parse(m.text);
  assert.deepEqual(Object.keys(j), ["schemaVersion", "workflow", "git", "custom"]);
  assert.deepEqual(j.git, { landing: "pull-request", featureBranchPrefix: "feature/", fixBranchPrefix: "fix/" });
  assert.deepEqual(j.custom, [1, 2]); assert.match(m.text, /^ {4}"schemaVersion"/m); assert.ok(m.text.endsWith("\n"));
  assert.deepEqual(mergeLanding(m.text), { text: m.text, changed: false });
  assert.equal(JSON.parse(mergeLanding('{"schemaVersion":1,"git":{"landing":"local-merge"}}').text).git.landing, "pull-request");
  assert.equal(JSON.parse(mergeLanding('{"schemaVersion":1}').text).git.landing, "pull-request");
  assert.throws(() => mergeLanding("{ nope"), SyntaxError);
});

test("feature naming and reservation rules match Blueprint: kebab-case title, configured prefix, build-plan numbers, checked items refused", () => {
  assert.equal(kebab("  Hero banner (v2)!  "), "hero-banner-v2");
  const files = { config: CFG({}, { landing: "pull-request", featureBranchPrefix: "feat/" }), manifest: '{"version":"1.17.0"}', buildPlan: "# P\n\n- [ ] 1. **Header** - h\n- [x] 2. **Done** - d\n- [ ] 3. **Hero banner** - x\n" };
  assert.deepEqual(parseBuildPlan(files.buildPlan).map((i) => [i.id, i.done]), [[1, false], [2, true], [3, false]]);
  const a = planFeature(files, "3", "ignored"); assert.deepEqual([a.id, a.title, a.branch, a.planned, a.key], [3, "Hero banner", "feat/hero-banner", true, "#3"]);
  assert.equal(planFeature(files, undefined, "header").id, 1);                       // a task title that matches a plan item adopts it
  const n = planFeature(files, "Team invitations", "x"); assert.deepEqual([n.id, n.planned, n.branch], [undefined, false, "feat/team-invitations"]);
  throwsCode(() => planFeature(files, "2", "x"), "FEATURE_DONE"); throwsCode(() => planFeature(files, "9", "x"), "FEATURE_UNKNOWN"); throwsCode(() => planFeature(files, "!!!", "!!!"), "BAD_TITLE");
});

// ---- the readiness gate -------------------------------------------------------------------------------------------------------------------

test("a team cannot start unless the policy is landed on the fetched baseline: wrong value, old Blueprint, local-only edit and unreachable remote all refuse and leave nothing behind", () => {
  const { f, store } = oldBlueprint();
  throwsCode(() => startTeam(store, { team: "1", title: "Header" }), "BASELINE_NOT_READY", /predates git\.landing|git\.landing is not set/);
  // a LOCAL edit (even committed locally) is not "landed"
  writeFileSync(join(f.work, "blueprint", "config.json"), CFG()); writeFileSync(join(f.work, "blueprint", ".state", "manifest.json"), '{"version":"1.17.0"}\n');
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "local only");
  throwsCode(() => startTeam(store, { team: "1", title: "Header" }), "BASELINE_NOT_READY");
  assert.equal(Object.keys(store.read().tasks).length, 0, "no task claimed");
  assert.equal(sh(f.work, "branch", "--list", "feature/*"), "", "no branch created");
  assert.equal(sh(f.work, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1, "no worktree created");
  // landed on the remote: now it starts
  sh(f.work, "push", "-q", "origin", "main");
  assert.equal(startTeam(store, { team: "1", title: "Header" }).state, "INITIALIZING");
});

test("when the remote cannot be verified, NEW teams are refused (never 'assume fine') but the existing team and its work are untouched", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Header" });
  commitIn(t1.worktree, "h.txt", "work\n");
  sh(f.work, "remote", "set-url", "origin", join(f.root, "gone.git"));
  throwsCode(() => startTeam(store, { team: "2", title: "Footer" }), "BASELINE_NOT_READY", /cannot verify/);
  throwsCode(() => assertBaselineReady(store, "publish team 1"), "BASELINE_NOT_READY", /cannot verify/);
  assert.equal(store.task(t1.id).state, "INITIALIZING"); assert.equal(sh(t1.worktree, "log", "-1", "--format=%s"), "work");
  assert.equal(store.read().tasks[t1.id]!.worktree, t1.worktree);
});

test("a queued team is held (not blocked, not started) while the baseline is unverified, and starts once it is", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Header" });
  const q = startTeam(store, { team: "2", title: "Footer", after: ["1"] });
  assert.equal(q.state, "QUEUED"); assert.equal(existsSync(q.worktree), false);
  store.mutate((s) => { s.tasks[t1.id]!.state = "COMPLETED"; });                       // the dependency merged
  advanceOrigin(f, "blueprint/config.json", CFG({}, { landing: "local-merge" }), "someone reverted the policy");
  const held = activateQueued(store); assert.equal(held[0]!.result, "WAITING"); assert.match(held[0]!.detail, /held: .*policy/); assert.equal(existsSync(q.worktree), false);
  advanceOrigin(f, "blueprint/config.json", CFG(), "policy restored");
  assert.equal(activateQueued(store)[0]!.result, "ACTIVATED"); assert.equal(existsSync(q.worktree), true);
});

test("recovery and backup of existing work is NOT blocked when the readiness requirement is unmet", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Header" });
  commitIn(t.worktree, "h.txt", "keep me\n");
  advanceOrigin(f, "blueprint/config.json", CFG({}, { landing: "local-merge" }), "policy removed");
  sh(f.work, "fetch", "-q", "origin");
  throwsCode(() => startTeam(store, { team: "2", title: "Footer" }), "BASELINE_NOT_READY");
  sh(f.work, "worktree", "remove", "--force", t.worktree);                              // the team's worktree vanished
  const r = recoverTask(store, "1");
  assert.equal(r.action, "recovered"); assert.equal(sh(t.worktree, "log", "-1", "--format=%s"), "work", "the committed work came back from the branch");
});

// ---- parallel teams: unique features, compatible branches, local default branch ------------------------------------------------------------------

test("unique feature reservation: one team per work item (by number, title or kebab-equivalent); checked or unknown items refused; cancelling releases it", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const a = startTeam(store, { team: "1", title: "Develop the header", feature: "1" });
  assert.deepEqual([a.branch, a.feature?.id, a.feature?.key, a.title], ["feature/header", 1, "#1", "Develop the header"]);
  throwsCode(() => startTeam(store, { team: "2", title: "Header again", feature: "1" }), "FEATURE_RESERVED", /team 1/);
  throwsCode(() => startTeam(store, { team: "2", title: "header" }), "FEATURE_RESERVED");
  throwsCode(() => startTeam(store, { team: "2", title: "x", feature: "4" }), "FEATURE_DONE");
  throwsCode(() => startTeam(store, { team: "2", title: "x", feature: "77" }), "FEATURE_UNKNOWN");
  const b = startTeam(store, { team: "2", title: "x", feature: "2" }); const c = startTeam(store, { team: "3", title: "Team invitations" });
  assert.deepEqual([b.branch, c.branch, c.feature?.planned], ["feature/footer", "feature/team-invitations", false]);
  assert.equal(new Set([a, b, c].map((t) => t.branch)).size, 3);
  cancel(store, "1");
  throwsCode(() => startTeam(store, { team: "1", title: "Header, take two", feature: "1" }), "BRANCH_EXISTS", /cancelled|earlier attempt/);   // the reservation is released, but the old branch is kept (never reused or deleted)
});

test("planning must use the reserved title: a spec whose Branch is not this worktree's branch cannot be submitted", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Header", feature: "1" });
  mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true });
  writeFileSync(join(t.worktree, "blueprint", "context", "current-feature.md"), "# Feature: Site header\n\n**Branch:** `feature/site-header`\n\n## Goal\n\nA header.\n");
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild the header with tests first. Acceptance: renders.");
  throwsCode(() => planSubmit(store, "1", join(t.runDir, "plan.md"), ["h.tsx"]), "BRANCH_MISMATCH", /exact reserved feature title "Header"/);
  writeFileSync(join(t.worktree, "blueprint", "context", "current-feature.md"), "# Feature: Header\n\n**Branch:** `feature/header`\n\n## Goal\n\nA header.\n");
  assert.equal(planSubmit(store, "1", join(t.runDir, "plan.md"), ["h.tsx"]).version, 1);
});

test("local default branch: a merely-behind main is fast-forwarded; dirty, ahead or diverged is refused and NEVER reset or overwritten", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const meta = { remote: "origin", targetRef: "origin/main" };
  // behind + clean: fast-forward (Blueprint accepts a pre-created worktree only if HEAD equals the LOCAL default branch)
  advanceOrigin(f, "x.txt", "x\n"); sh(f.work, "fetch", "-q", "origin");
  const t = startTeam(store, { team: "1", title: "Header" });
  assert.equal(sh(f.work, "rev-parse", "main"), sh(f.work, "rev-parse", "origin/main")); assert.equal(sh(t.worktree, "rev-parse", "HEAD"), sh(f.work, "rev-parse", "main"));
  // behind + dirty tracked file: refused, the edit and the branch are untouched
  advanceOrigin(f, "y.txt", "y\n"); sh(f.work, "fetch", "-q", "origin");
  writeFileSync(join(f.work, "app.txt"), "my uncommitted edit\n"); const mainBefore = sh(f.work, "rev-parse", "main");
  const r = alignLocalDefault(store, meta); assert.equal(r.ok, false); assert.match(r.detail, /uncommitted changes/);
  assert.equal(readFileSync(join(f.work, "app.txt"), "utf8"), "my uncommitted edit\n"); assert.equal(sh(f.work, "rev-parse", "main"), mainBefore);
  throwsCode(() => startTeam(store, { team: "2", title: "Footer" }), "DEFAULT_BRANCH_NOT_ALIGNED");
  sh(f.work, "checkout", "--", "app.txt");
  // ahead (unpushed local commit): refused, no reset
  sh(f.work, "merge", "-q", "--ff-only", "origin/main"); commitIn(f.work, "local.txt", "mine\n", "unpushed"); const aheadSha = sh(f.work, "rev-parse", "main");
  const ah = alignLocalDefault(store, meta); assert.equal(ah.ok, false); assert.match(ah.detail, /ahead of the remote/); assert.equal(sh(f.work, "rev-parse", "main"), aheadSha);
  // diverged: refused, no reset
  advanceOrigin(f, "z.txt", "z\n"); sh(f.work, "fetch", "-q", "origin");
  const dv = alignLocalDefault(store, meta); assert.equal(dv.ok, false); assert.match(dv.detail, /diverged/); assert.equal(sh(f.work, "rev-parse", "main"), aheadSha);
  assert.match(dv.detail, /never resets or overwrites/);
});

test("three teams starting at the same moment while local main is behind: one fast-forward at a time, all three start, none is refused as dirty", async () => {
  const f = makeFixture();
  advanceOrigin(f, "other.txt", "another developer merged\n");                                // origin moves on; local main is merely behind
  const bin = join(process.cwd(), "plugins", "esspi-ai-dev", "bin", "esspi");
  const home = mkdtempSync(join(tmpdir(), "bare-home-"));
  const run = (team: string, title: string) => new Promise<{ code: number | null; err: string }>((res) => {
    const p = spawn(process.execPath, [bin, "start", team, title], { cwd: f.work, env: { ...process.env, ESSPI_STATE_HOME: f.stateHome, HOME: home, ESSPI_NO_WATCHER: "1" } });
    let err = ""; p.stderr.on("data", (d) => (err += d)); p.on("close", (code) => res({ code, err }));
  });
  const runs = await Promise.all([run("1", "Alpha"), run("2", "Beta"), run("3", "Gamma")]);
  runs.forEach((r, i) => assert.equal(r.code, 0, `team ${i + 1}: ${r.err}`));
  assert.equal(sh(f.work, "rev-parse", "main"), sh(f.work, "rev-parse", "origin/main"));
  const tasks = Object.values(openStore(f.work).read().tasks);
  assert.equal(new Set(tasks.map((t) => t.branch)).size, 3);
});

// ---- preview: required, bounded, respected, revoked ------------------------------------------------------------------------------------------------

const STUB = `const http=require('http');const a=process.argv;const port=Number(a[a.indexOf('--port')+1]);const host=a[a.indexOf('--hostname')+1];
http.createServer((q,r)=>r.end('ok')).listen(port,host);`;
const PASS = { checks: [{ name: "acceptance criteria", required: true, status: "passed" as const, evidence: "ok" }], findings: [] };
const P = ((): number => { for (let i = 0; i < 200; i++) { const b = 20000 + Math.floor(Math.random() * 20000); if ([0, 1, 2].every((k) => portFree(b + k))) return b; } throw new Error("no free port"); })();
const live: Store[] = [];
const stopAll = () => { for (const s of live) for (const t of Object.values(s.read().tasks)) stopOwnedPreview(t); live.length = 0; };
afterEach(stopAll); after(stopAll);

function previewTeam(opts: { noPreview?: string; config?: object } = {}): { store: Store; t: Task; body: string } {
  const f = makeFixture();
  writeFileSync(join(f.work, "package.json"), JSON.stringify({ name: "site", scripts: { dev: "node server.js", test: "echo ok" }, dependencies: { next: "15.0.0" } }));
  writeFileSync(join(f.work, "server.js"), STUB); writeFileSync(join(f.work, ".gitignore"), "node_modules/\n.next/\n.env*\n");
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "next stub"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); live.push(store);
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ previewPortStart: P, ...(opts.config ?? {}) }));
  const t = startTeam(store, { team: "1", title: "Header" });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it with tests first. Acceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["Header.tsx"], { noPreview: opts.noPreview });
  assert.match(handlePrompt({ prompt: "/esspi-ai-dev:coordinator team1 approve plan", cwd: t.worktree }).additionalContext ?? "", /RECORDED/);
  commitIn(t.worktree, "Header.tsx", "export default 1;\n"); advance(store, "1", "VERIFYING");
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  mkdirSync(join(t.worktree, "node_modules"), { recursive: true });
  const body = join(t.runDir, "body.md"); writeFileSync(body, "PR body\n");
  return { store, t: store.task(t.id), body };
}

test("a REQUIRED preview blocks PR readiness until a healthy preview of the verified code exists; the plan says so up front", () => {
  const { store, t, body } = previewTeam();
  assert.equal(t.plan!.preview?.required, true); assert.match(readFileSync(t.plan!.file, "utf8"), /This preview is REQUIRED/);
  throwsCode(() => reportPrepare(store, "1", { title: "Header", bodyFile: body }), "PREVIEW_REQUIRED", /no preview has been started/);
  const r = startAutoPreview(store, "1"); assert.equal(r.preview.state, "READY");
  assert.equal(previewGate(store, store.task(t.id)), null);
  assert.ok(reportPrepare(store, "1", { title: "Header", bodyFile: body }).hash);
});

test("preview retries are bounded per code version: after the limit ESSPI stops trying and PR readiness stays blocked, with the way out spelled out", () => {
  const { store, t, body } = previewTeam({ config: { previewRetries: 2 } });
  store.mutate((s) => { s.tasks[t.id]!.previewAttempts = { codeId: store.task(t.id).verification!.codeId, n: 2 }; });
  throwsCode(() => startAutoPreview(store, "1"), "PREVIEW_RETRIES_EXHAUSTED", /revise the plan to say there is no preview/);
  throwsCode(() => reportPrepare(store, "1", { title: "Header", bodyFile: body }), "PREVIEW_REQUIRED");
});

test("a plan that says there is no preview (with a reason the developer sees and approves) needs none; so does a project with no dev command", () => {
  const a = previewTeam({ noPreview: "static copy change, nothing to look at" });
  assert.equal(a.t.plan!.preview?.required, false); assert.match(readFileSync(a.t.plan!.file, "utf8"), /No preview for this task: static copy change/);
  assert.equal(previewGate(a.store, a.t), null); assert.ok(reportPrepare(a.store, "1", { title: "Header", bodyFile: a.body }).hash);
  const b = previewTeam({ config: { autoPreview: false } });
  assert.equal(previewGate(b.store, b.t), null);
});

test("a manual preview stop is respected: no automatic restart until the developer restores it or resumes the team; the gate says why", () => {
  const { store, t, body } = previewTeam();
  startAutoPreview(store, "1");
  const rec = store.task(t.id).preview!;
  stopOwnedPreview(store.task(t.id));                                                  // kill the server, then record what `preview stop` records
  store.mutate((s) => { s.tasks[t.id]!.preview = { ...rec, state: "STOPPED", stoppedBy: "user" }; });
  throwsCode(() => startAutoPreview(store, "1"), "STOPPED_BY_YOU", /ESSPI will not restart it on its own/);
  throwsCode(() => reportPrepare(store, "1", { title: "Header", bodyFile: body }), "PREVIEW_REQUIRED", /you stopped it/);
  stop(store, "1"); resume(store, "1");
  assert.equal(store.task(t.id).preview?.stoppedBy, undefined, "resuming lifts it");
  assert.equal(startAutoPreview(store, "1").preview.state, "READY");
});

test("cancelling or finishing a task revokes its plan-derived preview authorization", () => {
  const { store, t } = previewTeam();
  const live1 = (store.read().authorizations ?? []).filter((a) => a.taskId === t.id && !a.consumedAt);
  assert.equal(live1.length, 1);
  cancel(store, "1");
  assert.equal((store.read().authorizations ?? []).filter((a) => a.taskId === t.id && !a.consumedAt).length, 0);
});

// ---- setup: land the policy through the existing Setup Approval ------------------------------------------------------------------------------------------

test("setup proposes the exact change (pinned upgrade + one config key) and a compliant repository gets no proposal at all", () => {
  const ok = makeFixture(); const okStore = openStore(ok.work);
  const clean = planLanding(okStore); assert.equal(clean.kind, "ready"); assert.equal(clean.steps.length, 0);
  const { store } = oldBlueprint();
  const p = planLanding(store);
  assert.equal(p.kind, "needs-change"); assert.equal(p.needsUpgrade, true); assert.equal(p.needsConfig, true); assert.match(p.id, /^[0-9a-f]{8}$/);
  const text = p.steps.join("\n");
  assert.match(text, /pinned 1\.17\.0/); assert.match(text, /never @latest/); assert.match(text, /every other key is preserved/); assert.match(text, /Nothing is pushed to origin\/main/);
  assert.equal(planLanding(store).id, p.id, "the same proposal has the same id");
  const compatible = makeFixture();                                                    // 1.15.0 is compatible: it is NOT upgraded, only the config key is proposed
  writeFileSync(join(compatible.work, "blueprint", "config.json"), CFG({}, { featureBranchPrefix: "feature/" })); writeFileSync(join(compatible.work, "blueprint", ".state", "manifest.json"), '{"version":"1.15.0"}\n');
  sh(compatible.work, "add", "-A"); sh(compatible.work, "commit", "-q", "-m", "c"); sh(compatible.work, "push", "-q", "origin", "main");
  const c = planLanding(openStore(compatible.work)); assert.deepEqual([c.kind, c.needsUpgrade, c.needsConfig], ["needs-change", false, true]);
  assert.ok(!c.steps.join().includes("Upgrade AI Blueprint"));
});

test("applying the setup needs a typed request naming THIS proposal; then it opens ONE setup PR from a dedicated branch and pushes nothing to main", () => {
  restore.push(fakeNpx());
  const { f, store } = oldBlueprint(); const prov = fakeProvider(); setProviderOverride(prov);
  const plan = planLanding(store);
  throwsCode(() => applyLanding(store), "NEEDS_YOUR_REQUEST", new RegExp(`approve ${plan.id}`));
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: ["hash:deadbeef"] });                  // a request for a DIFFERENT proposal
  throwsCode(() => applyLanding(store), "NEEDS_YOUR_REQUEST");
  assert.match(handlePrompt({ prompt: `/esspi-ai-dev:setup approve ${plan.id}`, cwd: f.work }).additionalContext ?? "", /RECORDED/);
  const mainBefore = sh(f.origin, "rev-parse", "main");
  const r = applyLanding(store);
  assert.equal(r.branch, SETUP_BRANCH); assert.equal(r.created, true); assert.equal(r.upgraded, true);
  assert.deepEqual(prov.created.map((c) => [c.head, c.base]), [[SETUP_BRANCH, "main"]]);
  assert.equal(sh(f.origin, "rev-parse", "main"), mainBefore, "nothing was pushed to the target branch");
  const cfg = JSON.parse(sh(f.origin, "show", `${SETUP_BRANCH}:blueprint/config.json`));
  assert.deepEqual(cfg.git, { landing: "pull-request", featureBranchPrefix: "feature/" }); assert.deepEqual(cfg.custom, { keep: "me" });
  assert.equal(JSON.parse(sh(f.origin, "show", `${SETUP_BRANCH}:blueprint/.state/manifest.json`)).version, "1.17.0");
  assert.equal(readFileSync(join(process.env.PATH!.split(":")[0]!, "calls"), "utf8").trim(), "--yes create-ai-blueprint@1.17.0 update --yes");   // pinned, never @latest
  // the request was single-use and one PR only
  throwsCode(() => applyLanding(store), "PR_EXISTS");
  // not READY until the PR is merged; a team cannot start yet
  throwsCode(() => startTeam(store, { team: "1", title: "Header" }), "BASELINE_NOT_READY");
  sh(f.work, "fetch", "-q", "origin"); sh(f.work, "checkout", "-q", "main"); sh(f.work, "merge", "-q", "--ff-only", "origin/main");
  const other = mkdtempSync(join(f.root, "merge-")); sh(f.root, "clone", "-q", f.origin, other);
  sh(other, "merge", "-q", "--no-edit", `origin/${SETUP_BRANCH}`); sh(other, "push", "-q", "origin", "main");              // the developer merges the PR in GitHub
  assert.equal(planLanding(store).kind, "ready");
  assert.equal(startTeam(store, { team: "1", title: "Header", feature: "1" }).branch, "feature/header");
});

test("setup refuses to commit anything outside what the Blueprint updater manages, and a failed update pushes nothing", () => {
  restore.push(fakeNpx());
  const { f, store } = oldBlueprint(); setProviderOverride(fakeProvider());
  process.env.FAKE_NPX_MODE = "stray";
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: [`hash:${planLanding(store).id}`] });
  throwsCode(() => applyLanding(store), "UNEXPECTED_CHANGES", /src-evil\.ts/);
  assert.equal(sh(f.origin, "branch", "--list", SETUP_BRANCH), "", "nothing pushed");
  const g = oldBlueprint(); setProviderOverride(fakeProvider()); process.env.FAKE_NPX_MODE = "fail";
  recordAuthorization(g.store, { action: "setup-apply", scope: "*", flags: [`hash:${planLanding(g.store).id}`] });
  throwsCode(() => applyLanding(g.store), "UPGRADE_FAILED", /nothing was committed or pushed/);
  assert.equal(sh(g.f.origin, "branch", "--list", SETUP_BRANCH), "");
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: [`hash:${planLanding(store).id}`] });
  throwsCode(() => applyLanding(store), "UNEXPECTED_CHANGES", /src-evil\.ts/);          // a leftover attempt is RESUMED (never overwritten): the stray file still blocks the PR
  assert.ok(existsSync(join(store.ctx.worktreesDir, "setup-landing", "src-evil.ts")), "the leftover worktree and its files were not touched");
});

test("a malformed config is a blocker for the developer, never rewritten; a missing Blueprint is installed by the same approved setup", () => {
  const { f, store } = oldBlueprint();
  writeFileSync(join(f.work, "blueprint", "config.json"), "{ not json"); sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "bad"); sh(f.work, "push", "-q", "origin", "main");
  const p = planLanding(store); assert.equal(p.kind, "blocked"); assert.match(p.blockers.join(), /not valid JSON.*will not rewrite/);
  const bare = makeFixture(); sh(bare.work, "rm", "-rq", "blueprint"); sh(bare.work, "commit", "-qm", "no blueprint"); sh(bare.work, "push", "-q", "origin", "main");
  const q = planLanding(openStore(bare.work)); assert.equal(q.kind, "needs-change"); assert.equal(q.needsInstall, true); assert.deepEqual(q.blockers, []); assert.match(q.steps.join("\n"), /Install AI Blueprint 1\.17\.0.*--claude.*never @latest/);
});

// ---- no duplicate publishing; /complete runs after verification ------------------------------------------------------------------------------------------------

test("/complete's window is NOT the report stage any more: before PR Creation Approval Blueprint files stay untouched (the spec stays active); push and PR creation are never allowed", () => {
  const { store, t } = previewTeam();
  const wt = t.worktree; assert.equal(store.task(t.id).state, "PREPARING_FINAL_REPORT");
  const g = (tool: string, input: Record<string, unknown>) => decide({ tool_name: tool, tool_input: input, cwd: wt }).decision;
  assert.equal(g("Write", { file_path: join(wt, "blueprint", "history", "features", "01-header.md"), content: "x" }), "deny");
  assert.equal(g("Edit", { file_path: join(wt, "blueprint", "build-plan.md"), old_string: "a", new_string: "b" }), "deny");
  assert.equal(g("Write", { file_path: join(wt, "src", "evil.ts"), content: "x" }), "deny");
  assert.equal(g("Bash", { command: 'git commit -m "feat: header"' }), "allow");
  assert.equal(g("Bash", { command: "git push origin HEAD" }), "deny");
  assert.equal(g("Bash", { command: "gh pr create --fill" }), "deny");
  assert.equal(g("Bash", { command: "gh pr merge 3 --squash" }), "deny");
});

test("the skills keep Blueprint and ESSPI from duplicating gates: PR Creation Approval is the commit authorization, ESSPI alone publishes, /complete runs after the approval", () => {
  const skill = readFileSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "skills", "team", "SKILL.md"), "utf8");
  assert.match(skill, /PR Creation Approval\s+\*\*is\*\*\s+Blueprint's commit approval/i);
  assert.match(skill, /do not ask[^.]*(commit|landing)/i);
  assert.match(skill, /stop before (the )?(Step 3|landing)/i);
  assert.match(skill, /ESSPI[^.]*(alone|only|sole)[^.]*(push|publish)/i);
  assert.match(skill, /Never run `\/complete`, archive the spec or tick the build plan yourself/);
  assert.ok(skill.indexOf("esspi complete-begin team<N>`. It prints a **lease token**") > skill.indexOf("report-prepare"), "/complete runs after the report and the approval");
  assert.ok(skill.indexOf("complete-begin") > skill.indexOf("`approve pr` →"), "/complete is started only from the approval");
  assert.match(skill, /--feature/); assert.match(skill, /\/feature <id>|\/feature \$\{?id|\/feature <number>/);
  for (const f of ["setup/SKILL.md"]) assert.match(readFileSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "skills", f), "utf8"), /setup approve|git\.landing/);
});

void recordDecision; void filesAtRef;
