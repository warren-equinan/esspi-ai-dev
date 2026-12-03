// `esspi permissions` (printed deny rules; nothing is written) and the fail-closed missing-state check.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { PERMISSIONS_NOTES, recommendedPermissions } from "../plugins/esspi-ai-dev/engine/permissions.ts";
import { BIN, makeFixture } from "./helpers.ts";

test("permission rules: structure, syntax, coverage; printed only (no files written); extra protected paths are included", () => {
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
  assert.match(out.stdout, /Known limits[\s\S]*sh -c/); assert.equal(PERMISSIONS_NOTES.length, 4); assert.doesNotMatch(out.stdout, /sandbox-check|bubblewrap|OS-level confinement/, "no reference to a removed ESSPI feature");
  void store; void existsSync;
});

test("FAIL CLOSED on hidden state: missing state + existing team worktrees => esspi refuses instead of reporting 'no tasks'", () => {
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  assert.match(run("status", "all", "--no-refresh").stdout, /team1/);
  rmSync(store.stateFile);                                                       // what a restricted environment that hides the state folder looks like
  for (const v of [["status", "all"], ["start", "2", "Footer"], ["pending"], ["doctor"]]) { const r = run(...v); assert.equal(r.status, 1, v.join(" ")); assert.match(r.stderr, /missing or hidden[\s\S]*deleted or moved/, v.join(" ")); }
  for (const v of [["help"], ["permissions"], ["paths"]]) assert.equal(run(...v).status, 0, `${v.join(" ")} must still work`);
  const g = makeFixture(); const fresh = spawnSync(process.execPath, [BIN, "start", "1", "Header"], { cwd: g.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: g.stateHome } });
  assert.equal(fresh.status, 0, "a genuinely new repository (no worktrees yet) starts normally");
  const forced = spawnSync(process.execPath, [BIN, "status", "all"], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome, ESSPI_ALLOW_EMPTY_STATE: "1" } });
  assert.equal(forced.status, 0, "explicit override for deliberate recovery");
});

test("removed in 0.1.0-beta.2: the ESSPI sandbox verbs say so clearly, change nothing, and a legacy 'sandbox' config key is ignored", () => {
  const f = makeFixture(); const store = openStore(f.work); startTeam(store, { team: "1", title: "Header" });
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  for (const v of [["sandbox-check"], ["sandbox-check", "--settings"], ["sandbox", "require"], ["sandbox", "optional"]]) {
    const r = run(...v); assert.equal(r.status, 64, v.join(" ")); assert.match(r.stdout + r.stderr, /no longer exists[\s\S]*0\.1\.0-beta\.2/, v.join(" "));
  }
  assert.doesNotMatch(run("help").stdout, /sandbox/i, "help no longer lists sandbox commands");
  // A Beta.1 config file still loads: the old key is dropped and nothing fails.
  writeFileSync(store.configFile, JSON.stringify({ sandbox: { required: true }, maxPreviews: 2 }));
  const cfg = store.config(); assert.equal(cfg.maxPreviews, 2); assert.equal((cfg as unknown as { sandbox?: unknown }).sandbox, undefined);
  const start = run("start", "2", "Footer");
  assert.equal(start.status, 0, "with the legacy key present, and no sandbox anywhere, a team starts normally: " + start.stderr);
  // ESSPI never touches the developer's own Claude Code settings (a fake HOME stands in for them).
  const home = mkdtempSync(join(tmpdir(), "home-")); mkdirSync(join(home, ".claude")); const sf = join(home, ".claude", "settings.json"); writeFileSync(sf, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true } }));
  const before = readFileSync(sf, "utf8");
  spawnSync(process.execPath, [BIN, "doctor"], { cwd: f.work, encoding: "utf8", env: { ...process.env, HOME: home, ESSPI_STATE_HOME: f.stateHome } });
  spawnSync(process.execPath, [BIN, "setup-check", "--no-blueprint-cli", "--no-network"], { cwd: f.work, encoding: "utf8", env: { ...process.env, HOME: home, ESSPI_STATE_HOME: f.stateHome } });
  assert.equal(readFileSync(sf, "utf8"), before, "native Claude Code sandbox settings are untouched");
});
