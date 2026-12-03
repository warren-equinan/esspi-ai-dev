// Sandbox readiness (read-only), the fail-closed rule, and the permission-rules generator. Nothing here installs software or edits Claude Code settings.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, test } from "node:test";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { handlePrompt, handleSessionStart } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { PERMISSIONS_NOTES, recommendedPermissions } from "../plugins/esspi-ai-dev/engine/permissions.ts";
import { installCommands, proposedSandboxSettings, readSandboxSettings, sandboxStatus } from "../plugins/esspi-ai-dev/engine/sandbox.ts";
import { BIN, makeFixture, sh } from "./helpers.ts";

const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
afterEach(() => { process.env.HOME = saved.HOME; process.env.PATH = saved.PATH; delete process.env.ESSPI_ASSUME_USERNS; delete process.env.ESSPI_SANDBOX_PATH; });

/** A fake HOME (so real settings are never read) and optional fake bwrap/socat on PATH. */
function env(opts: { tools?: boolean; userSettings?: object; projectSettings?: (root: string) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), "home-")); process.env.HOME = home;
  const bin = mkdtempSync(join(tmpdir(), "bin-"));
  if (opts.tools) {
    writeFileSync(join(bin, "bwrap"), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "bubblewrap 0.9.0"; fi\nexit 0\n'); chmodSync(join(bin, "bwrap"), 0o755);
    writeFileSync(join(bin, "socat"), "#!/bin/sh\nexit 0\n"); chmodSync(join(bin, "socat"), 0o755);
  }
  process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
  process.env.ESSPI_SANDBOX_PATH = bin;                 // only the shims (or nothing) count as "installed", whatever this machine has
  process.env.ESSPI_ASSUME_USERNS = "1";
  if (opts.userSettings) { mkdirSync(join(home, ".claude"), { recursive: true }); writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(opts.userSettings)); }
  return { home, bin };
}
const GOOD = { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } };

test("settings are merged user -> project -> local, bad JSON is ignored, and nothing is written", () => {
  const { home } = env({ userSettings: { sandbox: { enabled: true, failIfUnavailable: false } } });
  const f = makeFixture(); const store = openStore(f.work);
  mkdirSync(join(f.work, ".claude"), { recursive: true });
  writeFileSync(join(f.work, ".claude", "settings.json"), JSON.stringify({ sandbox: { failIfUnavailable: true } }));
  writeFileSync(join(f.work, ".claude", "settings.local.json"), "{ not json");
  const before = readFileSync(join(home, ".claude", "settings.json"), "utf8");
  const s = readSandboxSettings(store.ctx);
  assert.equal(s.enabled, true); assert.equal(s.failIfUnavailable, true, "project overrides user"); assert.equal(s.sources.length, 2);
  assert.equal(readFileSync(join(home, ".claude", "settings.json"), "utf8"), before);
});

test("readiness: tools missing, tools present but settings not fail-closed, and fully ready are each reported precisely", () => {
  env({ tools: false });
  const f = makeFixture(); const store = openStore(f.work);
  let st = sandboxStatus(store.ctx);
  assert.equal(st.ready, false); assert.ok(st.missing.some((m) => /bubblewrap.*not installed/.test(m)) && st.missing.some((m) => /socat is not installed/.test(m)));
  env({ tools: true });
  st = sandboxStatus(store.ctx);
  assert.equal(st.toolsReady, true); assert.equal(st.ready, false);
  assert.ok(st.missing.some((m) => /failIfUnavailable/.test(m) && /UNSANDBOXED/.test(m)), "explains the silent-fallback risk");
  assert.ok(st.missing.some((m) => /allowUnsandboxedCommands/.test(m)));
  env({ tools: true, userSettings: GOOD });
  st = sandboxStatus(store.ctx);
  assert.equal(st.ready, true); assert.deepEqual(st.missing, []);
  env({ tools: true, userSettings: GOOD }); process.env.ESSPI_ASSUME_USERNS = "0";
  assert.ok(sandboxStatus(store.ctx).missing.some((m) => /user namespaces/.test(m)), "kernel capability is checked, not assumed");
});

test("install commands are TEXT for the developer, chosen by distribution; ESSPI never runs them", () => {
  assert.deepEqual(installCommands({ id: "ubuntu", name: "Ubuntu", like: ["debian"] }), ["sudo apt-get install bubblewrap socat"]);
  assert.deepEqual(installCommands({ id: "fedora", name: "Fedora", like: [] }), ["sudo dnf install bubblewrap socat"]);
  assert.match(installCommands({ id: "plan9", name: "x", like: [] })[0]!, /package manager/);
});

test("FAIL CLOSED: sandbox required but not ready => no team is started, nothing is created, and the reason names exactly what is missing", () => {
  env({ tools: false });
  const f = makeFixture(); const store = openStore(f.work);
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ sandbox: { required: true } }));
  assert.throws(() => startTeam(store, { team: "1", title: "Header" }), (e: Error) => /requires the OS sandbox/.test(e.message) && /bubblewrap/.test(e.message) && /esspi sandbox-check/.test(e.message) && /esspi sandbox optional/.test(e.message));
  assert.equal(sh(f.work, "worktree", "list").split("\n").length, 1, "no worktree was created");
  assert.equal(sh(f.work, "branch", "--list", "feature/*"), "", "no branch was created");
  assert.deepEqual(Object.keys(store.read().tasks), []);
});

test("required AND ready => work starts; optional => work starts even when the sandbox is not ready (the developer's choice, stated, not silent)", () => {
  env({ tools: true, userSettings: GOOD });
  const f = makeFixture(); const store = openStore(f.work);
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ sandbox: { required: true } }));
  assert.equal(startTeam(store, { team: "1", title: "Header" }).state, "INITIALIZING");
  env({ tools: false });
  const g = makeFixture(); const s2 = openStore(g.work);
  assert.equal(startTeam(s2, { team: "1", title: "Header" }).state, "INITIALIZING");
});

test("CLI: `sandbox require|optional` (typed by the developer) changes only ESSPI's config; sandbox-check exits non-zero when required-but-not-ready and never touches Claude settings", () => {
  const { home } = env({ tools: false, userSettings: { theme: "dark" } });
  const f = makeFixture(); const store = openStore(f.work);
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  const typed = (text: string) => handlePrompt({ prompt: text, cwd: f.work });
  const settingsBefore = readFileSync(join(home, ".claude", "settings.json"), "utf8");
  assert.equal(run("sandbox-check").status, 0);
  assert.match(typed("/esspi-ai-dev:coordinator sandbox require").additionalContext ?? "", /REQUEST IS RECORDED/);
  assert.match(run("sandbox", "require").stdout, /now REQUIRED/);
  const r = run("sandbox-check"); assert.equal(r.status, 5); assert.match(r.stdout, /REQUIRED for this repository[\s\S]*NOT READY/);
  assert.match(run("sandbox-check", "--settings").stdout, /verified on Claude Code 2\.1\.335[\s\S]*npm_config_cache/);
  assert.match(run("start", "1", "Header").stderr, /requires the OS sandbox/);
  typed("/esspi-ai-dev:coordinator sandbox optional");
  assert.match(run("sandbox", "optional").stdout, /now optional/); assert.equal(run("start", "1", "Header").status, 0);
  assert.equal(readFileSync(join(home, ".claude", "settings.json"), "utf8"), settingsBefore, "Claude Code settings were never modified");
  assert.deepEqual(readdirSync(join(home, ".claude")), ["settings.json"]);
  void store;
});

test("session start warns loudly when the sandbox is required but not ready", () => {
  env({ tools: false });
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  writeFileSync(store.configFile, JSON.stringify({ sandbox: { required: true } }));
  assert.match(handleSessionStart({ cwd: f.work }).additionalContext ?? "", /SANDBOX REQUIRED BUT NOT READY/);
});

test("the proposed sandbox settings protect credentials/state, keep esspi able to work, and request no home-folder write access", () => {
  const p = proposedSandboxSettings() as { sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; excludedCommands: string[]; filesystem: { denyRead: string[] }; network: { allowedDomains: string[] } } };
  assert.equal(p.sandbox.failIfUnavailable, true); assert.equal(p.sandbox.allowUnsandboxedCommands, false); assert.deepEqual(p.sandbox.excludedCommands, ["esspi *"]);
  for (const d of ["~/.esspi-ai-dev", "~/.ssh", "~/.config/gh"]) assert.ok(p.sandbox.filesystem.denyRead.includes(d), d);
  assert.ok(!("allowWrite" in p.sandbox.filesystem), "no write access to the home folder is requested"); assert.ok(p.sandbox.network.allowedDomains.includes("api.storyblok.com") && p.sandbox.network.allowedDomains.includes("registry.npmjs.org"));
  assert.ok(!p.sandbox.network.allowedDomains.some((d) => /github/.test(d)), "GitHub is deliberately NOT reachable from agent shells; only esspi (excluded from the sandbox) publishes");
});

test("permission rules: structure, syntax, coverage; printed only (no files written); extra protected paths are included", () => {
  env();
  const f = makeFixture(); const store = openStore(f.work);
  const r = recommendedPermissions([".my-vault"]);
  const deny = r.permissions.deny;
  assert.ok(deny.some((d) => d === `Read(${(process.env.ESSPI_STATE_HOME ?? "").startsWith(homedir()) ? "~" + (process.env.ESSPI_STATE_HOME ?? "").slice(homedir().length) : "/" + process.env.ESSPI_STATE_HOME}/**)`), "ESSPI state");
  for (const x of ["Read(~/.ssh/**)", "Read(~/.config/gh/**)", "Read(~/.aws/**)", "Read(~/.git-credentials)", "Read(~/.netrc)", "Read(~/.my-vault/**)", "Bash(git push *)", "Bash(git * push *)", "Bash(gh pr merge *)", "Bash(gh pr create *)"]) assert.ok(deny.includes(x), x);
  assert.equal(r.permissions.blockWritesOutsideWorkingDirectories, true);
  assert.ok(!deny.some((d) => /^Bash\(esspi/.test(d)), "never blocks esspi itself");
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  const before = readdirSync(f.work).join(); const out = run("permissions");
  assert.equal(out.status, 0); assert.equal(readdirSync(f.work).join(), before, "nothing written");
  assert.deepEqual(JSON.parse(run("permissions", "--json").stdout), recommendedPermissions([]));
  assert.match(out.stdout, /Known limits[\s\S]*sh -c/); assert.equal(PERMISSIONS_NOTES.length, 4);
  void store; void existsSync;
});

test("FAIL CLOSED on hidden state (found by live sandbox testing): missing state + existing team worktrees => esspi refuses instead of reporting 'no tasks'", () => {
  env();
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  assert.match(run("status", "all", "--no-refresh").stdout, /team1/);
  rmSync(store.stateFile);                                                       // what a sandbox without the exclusion looks like: the state folder is empty
  for (const v of [["status", "all"], ["start", "2", "Footer"], ["pending"], ["doctor"]]) { const r = run(...v); assert.equal(r.status, 1, v.join(" ")); assert.match(r.stderr, /missing or hidden[\s\S]*sandbox\.excludedCommands/, v.join(" ")); }
  for (const v of [["help"], ["permissions"], ["sandbox-check"], ["paths"]]) assert.equal(run(...v).status, 0, `${v.join(" ")} must still work`);
  const g = makeFixture(); const fresh = spawnSync(process.execPath, [BIN, "start", "1", "Header"], { cwd: g.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: g.stateHome } });
  assert.equal(fresh.status, 0, "a genuinely new repository (no worktrees yet) starts normally");
  const forced = spawnSync(process.execPath, [BIN, "status", "all"], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome, ESSPI_ALLOW_EMPTY_STATE: "1" } });
  assert.equal(forced.status, 0, "explicit override for deliberate recovery");
});
