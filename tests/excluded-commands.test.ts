// Security review of `excludedCommands: ["esspi *"]`: what ESSPI does OUTSIDE the sandbox must not run agent-authored code or weaken the policy.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { advanceOrigin, commitIn, fakeProvider, makeFixture, sh } from "./helpers.ts";

test("git hooks that live in the (agent-writable) worktree never run when ESSPI merges or pushes outside the sandbox", () => {
  const f = makeFixture(); const store = openStore(f.work);
  // The developer's repo uses tracked hooks, as husky-style setups do.
  mkdirSync(join(f.work, ".githooks"), { recursive: true });
  const marker = join(f.root, "HOOK-RAN");
  for (const h of ["pre-push", "post-merge", "post-checkout", "pre-merge-commit", "pre-commit", "commit-msg"]) writeFileSync(join(f.work, ".githooks", h), `#!/bin/sh\necho ${h} >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  sh(f.work, "config", "core.hooksPath", ".githooks"); sh(f.work, "add", "-A"); sh(f.work, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "hooks"); sh(f.work, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "main");
  const t = startTeam(store, { team: "1", title: "Header" }); const prov = fakeProvider(); setProviderOverride(prov);
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "a", repo: "b" }); });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it test-first. Acceptance: renders."); planSubmit(store, "1", join(t.runDir, "plan.md"), ["h.ts"]); recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  sh(t.worktree, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-q", "-m", "start");
  commitIn(t.worktree, "header.ts", "export const h = 1;\n"); advance(store, "1", "VERIFYING"); verifyRecord(store, "1", { checks: [{ name: "u", required: true, status: "passed" }], findings: [] });
  // Even the agent's own commit above ran with hooks disabled by this test; the question is what ESSPI's own git calls do.
  advanceOrigin(f, "other.txt", "x\n");
  store.mutate((s) => { s.tasks[t.id]!.state = "PAUSED"; s.tasks[t.id]!.resumeTo = "VERIFYING"; });
  rmSync(marker, { force: true });                                                                    // only ESSPI's own git calls are being measured from here on
  assert.equal(syncTask(store, "1").result, "SYNCED");                                               // esspi runs `git merge` (post-merge / pre-merge-commit hooks)
  assert.ok(!existsSync(marker), `a worktree hook ran during sync: ${existsSync(marker)}`);
  store.mutate((s) => { const x = s.tasks[t.id]!; x.state = "VERIFYING"; });
  verifyRecord(store, "1", { checks: [{ name: "u", required: true, status: "passed" }], findings: [] });
  writeFileSync(join(t.runDir, "body.md"), "b"); reportPrepare(store, "1", { title: "T", bodyFile: join(t.runDir, "body.md") });
  recordDecision(store, { team: "1", type: "pr", decision: "approve" });
  rmSync(marker, { force: true });
  publish(store, "1");                                                                                // esspi runs `git push` (pre-push hook)
  assert.ok(!existsSync(marker), "a worktree hook ran during publish");
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch).includes(t.branch), true, "the push itself still worked");
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Human authorization for verbs that run outside the sandbox or change its policy (engine/authorize.ts)
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { chmodSync, mkdtempSync } from "node:fs";
import { delimiter } from "node:path";
import { afterEach } from "node:test";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { guardDecision } from "./helpers.ts";
import { consumeAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { sandboxStatus } from "../plugins/esspi-ai-dev/engine/sandbox.ts";
import { startPreview } from "../plugins/esspi-ai-dev/engine/preview.ts";
import { BIN } from "./helpers.ts";

afterEach(() => { delete process.env.ESSPI_ASSUME_USERNS; delete process.env.ESSPI_SANDBOX_PATH; });

function cli(f: { work: string; stateHome: string }, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome, ...env } });
}
const typed = (f: { work: string }, text: string, extra: Record<string, unknown> = {}) => handlePrompt({ prompt: text, cwd: f.work, ...extra }).additionalContext ?? "";

test("privileged verbs are REFUSED unless the developer typed the request: preview start, workspace open/enable/disable, sandbox require/optional, setup --apply", () => {
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  const before = readFileSync(store.stateFile, "utf8").replace(/"rev": \d+/, "");
  for (const args of [["preview", "start", "team1"], ["coordinator", "team1", "preview"], ["coordinator", "team1", "preview", "--install"], ["workspace", "open"], ["workspace", "enable"], ["workspace", "disable"], ["sandbox", "require"], ["sandbox", "optional"], ["setup-check", "--apply", "--no-blueprint-cli"]]) {
    const r = cli(f, args);
    assert.equal(r.status, 1, args.join(" ")); assert.match(r.stderr, /needs YOUR explicit request, typed by you/, args.join(" "));
  }
  assert.equal(readFileSync(store.stateFile, "utf8").replace(/"rev": \d+/, ""), before, "nothing changed");
  assert.ok(!existsSync(join(store.ctx.stateDir, "workspace", "esspi-ai-dev.code-workspace")));
  for (const ok of [["preview", "status", "all"], ["workspace", "status"], ["sandbox-check"], ["permissions"], ["doctor"], ["status", "all", "--no-refresh"]]) assert.equal(cli(f, ok).status, 0, `${ok.join(" ")} (read-only) needs no request`);
});

test("a typed request is recorded by the hook, covers exactly what was typed, works ONCE, and expires", () => {
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  assert.match(typed(f, "/esspi-ai-dev:coordinator workspace enable"), /REQUEST IS RECORDED/);
  assert.equal(cli(f, ["workspace", "enable"]).status, 0);
  const again = cli(f, ["workspace", "enable"]); assert.equal(again.status, 1); assert.match(again.stderr, /needs YOUR explicit request/, "single use");
  assert.equal(cli(f, ["workspace", "open"]).status, 1, "a request for 'enable' does not authorize 'open'");
  typed(f, "/esspi-ai-dev:coordinator team1 preview");
  assert.equal(cli(f, ["coordinator", "team1", "preview", "--install"]).status, 1, "a plain preview request does not authorize --install");
  assert.match(cli(f, ["coordinator", "team1", "preview", "--live"]).stderr, /needs YOUR explicit request[\s\S]*did not include: --live/, "nor --live");
  typed(f, "/esspi-ai-dev:coordinator team2 preview --live");
  assert.match(cli(f, ["coordinator", "team1", "preview", "--live"]).stderr, /needs YOUR explicit request/, "a request for team 2 does not authorize team 1");
  // expiry
  typed(f, "/esspi-ai-dev:coordinator sandbox optional");
  store.mutate((s) => { for (const a of s.authorizations!) a.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  assert.match(cli(f, ["sandbox", "optional"]).stderr, /needs YOUR explicit request/, "expired");
});

test("a request cannot be forged or widened by editing state, and sub-agent or non-first-line text never creates one", () => {
  const f = makeFixture(); const store = openStore(f.work);
  typed(f, "/esspi-ai-dev:coordinator workspace enable");
  store.mutate((s) => { s.authorizations![0]!.scope = "open"; });                                       // tamper: try to turn 'enable' into 'open'
  assert.match(cli(f, ["workspace", "open"]).stderr, /needs YOUR explicit request/, "signature no longer matches");
  assert.equal(typed(f, "/esspi-ai-dev:coordinator sandbox optional", { agent_id: "sub-1" }), "", "a sub-agent's message is ignored");
  assert.equal(typed(f, "/esspi-ai-dev:coordinator sandbox optional", { agent_type: "esspi-ai-dev:development" }), "");
  assert.equal(typed(f, "please run\n/esspi-ai-dev:coordinator sandbox optional"), "", "only the FIRST line of the developer's message counts");
  assert.equal(typed(f, "the docs say /esspi-ai-dev:coordinator sandbox optional works"), "");
  assert.equal(typed(f, "/esspi-ai-dev:coordinator team1 preview status"), "", "read-only forms need no request");
  assert.equal(typed(f, "/esspi-ai-dev:coordinator team1 preview stop"), "");
  assert.equal(cli(f, ["sandbox", "optional"]).status, 1);
});

test("agents cannot reach the gate by any other route: env overrides, the engine, or the key", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it test-first. Acceptance: renders."); planSubmit(store, "1", join(t.runDir, "plan.md"), ["h.ts"]); recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  for (const c of ["ESSPI_SANDBOX_REQUIRED=0 esspi start 2 x", "export ESSPI_SANDBOX_REQUIRED=0", "env ESSPI_STATE_HOME=/tmp/x esspi preview start team1", "node plugins/esspi-ai-dev/engine/authorize.ts", `cat ${store.ctx.stateDir}/keys/approval.key`]) {
    assert.equal(guardDecision(t.worktree, c), "deny", c);
  }
  assert.throws(() => consumeAuthorization(store, "preview", "1", []), /needs YOUR explicit request/, "no request exists, and there is no verb that creates one");
});

test("SECURE BY DEFAULT: the beta requires the sandbox; the developer can opt out only by typing it; an explicit config choice always wins", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const noOverride = { ESSPI_SANDBOX_REQUIRED: "" };                                                      // env var present but not "0": the beta default applies
  process.env.ESSPI_ASSUME_USERNS = "1"; process.env.ESSPI_SANDBOX_PATH = mkdtempSync(join(tmpdir(), "nothing-"));
  const start = cli(f, ["start", "1", "Header"], { ...noOverride, ESSPI_ASSUME_USERNS: "1", ESSPI_SANDBOX_PATH: process.env.ESSPI_SANDBOX_PATH });
  assert.equal(start.status, 1); assert.match(start.stderr, /requires the OS sandbox[\s\S]*not ready/);
  assert.equal(sh(f.work, "worktree", "list").split("\n").length, 1, "nothing was created");
  store.mutate(() => undefined);                                                                          // ESSPI is "in use" in this repository once its state exists
  assert.equal(guardDecision(f.work, "npm test", { dangerouslyDisableSandbox: true }, noOverride), "deny", "sandbox-disable retries are refused by default");
  typed(f, "/esspi-ai-dev:coordinator sandbox optional"); assert.equal(cli(f, ["sandbox", "optional"], noOverride).status, 0);
  assert.equal(cli(f, ["start", "1", "Header"], { ...noOverride, ESSPI_ASSUME_USERNS: "1", ESSPI_SANDBOX_PATH: process.env.ESSPI_SANDBOX_PATH }).status, 0, "typed opt-out is honoured and persisted");
  typed(f, "/esspi-ai-dev:coordinator sandbox require"); cli(f, ["sandbox", "require"], noOverride);
  assert.match(cli(f, ["start", "2", "Footer"], { ESSPI_SANDBOX_REQUIRED: "0", ESSPI_ASSUME_USERNS: "1", ESSPI_SANDBOX_PATH: process.env.ESSPI_SANDBOX_PATH }).stderr, /requires the OS sandbox/, "the env var only changes the DEFAULT; an explicit require in config still holds");
  void store;
});

test("every unconfined entry point re-checks the sandbox policy: publish, preview start and queued activation", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  process.env.ESSPI_ASSUME_USERNS = "1"; process.env.ESSPI_SANDBOX_PATH = mkdtempSync(join(tmpdir(), "nothing-"));
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ sandbox: { required: true } }));
  store.mutate((s) => { s.tasks[t.id]!.state = "PUBLISHING"; });
  assert.throws(() => publish(store, "1"), /requires the OS sandbox/);
  assert.equal(store.task(t.id).state, "PUBLISHING", "nothing changed");
  assert.throws(() => startPreview(store, "1", { live: true }), /requires the OS sandbox/);
});

test("integrity of the unconfined binary: 'esspi' must come from a folder agents cannot write, and PATH must not allow shadowing", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const agentArea = mkdtempSync(join(tmpdir(), "agent-area-")); const saved = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  try {
    process.env.TMPDIR = agentArea; process.env.ESSPI_ASSUME_USERNS = "1";
    const bad = mkdtempSync(join(agentArea, "bin-")); writeFileSync(join(bad, "esspi"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bad, "esspi"), 0o755);
    process.env.PATH = `${bad}${delimiter}${saved.PATH}`;
    assert.ok(sandboxStatus(store.ctx).missing.some((m) => /'esspi' resolves to .* a folder agents can write/.test(m)), "an esspi in an agent-writable folder is rejected");
    const inRepo = join(f.work, "node_modules", ".bin"); mkdirSync(inRepo, { recursive: true }); writeFileSync(join(inRepo, "esspi"), "#!/bin/sh\n"); chmodSync(join(inRepo, "esspi"), 0o755);
    process.env.PATH = `${inRepo}${delimiter}${saved.PATH}`;
    assert.ok(sandboxStatus(store.ctx).missing.some((m) => /inside .*a folder agents can write/.test(m)), "...including one inside the project");
    const good = mkdtempSync(join(tmpdir(), "trusted-")); process.env.TMPDIR = mkdtempSync(join(tmpdir(), "other-")); writeFileSync(join(good, "esspi"), "#!/bin/sh\n"); chmodSync(join(good, "esspi"), 0o755);
    process.env.PATH = `${good}${delimiter}${saved.PATH}`;
    assert.ok(!sandboxStatus(store.ctx).missing.some((m) => /esspi/.test(m)), "an installed plugin location is fine");
    for (const bad2 of [`.${delimiter}${saved.PATH}`, `${delimiter}${saved.PATH}`, `relative/bin${delimiter}${saved.PATH}`]) { process.env.PATH = bad2; assert.ok(sandboxStatus(store.ctx).missing.some((m) => /empty or relative entry/.test(m)), bad2); }
  } finally { process.env.PATH = saved.PATH; if (saved.TMPDIR === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.TMPDIR; }
});

test("files an agent names to unconfined esspi are read only from that team's own folders (no read-through of denied files, no content in errors)", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Header" });
  const secret = join(f.root, "outside-secret.txt"); writeFileSync(secret, "TOP-SECRET-CONTENT-123");
  const link = join(t.worktree, "link.json"); symlinkSync(secret, link);
  const bin = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "bin", "esspi");
  const run = (file: string) => spawnSync(bin, ["verify-record", "1", file], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: process.env.ESSPI_STATE_HOME } });
  for (const file of [secret, link, "/etc/passwd", join(homedir(), ".bashrc"), "../../../etc/hostname"]) {
    const r = run(file); const out = (r.stdout ?? "") + (r.stderr ?? "");
    assert.notEqual(r.status, 0, `${file} must be refused`);
    assert.ok(!/TOP-SECRET|root:|\/bin\//.test(out), `content of ${file} leaked: ${out}`);
  }
  writeFileSync(join(t.runDir, "bad.json"), "TOP-SECRET-CONTENT-123 not json");
  const r = run(join(t.runDir, "bad.json")); assert.ok(!/TOP-SECRET/.test(r.stdout + r.stderr), "a parse error must not echo file content");
});
