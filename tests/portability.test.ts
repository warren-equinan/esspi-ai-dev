// Packaging checks: the distributable must be self-contained, portable, free of machine-specific paths and secrets,
// and the repository must keep generated/local/sensitive files out of Git. These fail if anyone breaks that later.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { BIN, PLUGIN, makeFixture } from "./helpers.ts";

const ROOT = resolve(PLUGIN, "..", "..");
const SKIP_DIRS = new Set([".git", "node_modules"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const read = (f: string): string => readFileSync(f, "utf8");
const json = (f: string): any => JSON.parse(read(f));

test("manifests: valid, consistent, relative plugin source, versioned; marketplace and plugin names agree", () => {
  const mk = json(join(ROOT, ".claude-plugin", "marketplace.json"));
  const pl = json(join(PLUGIN, ".claude-plugin", "plugin.json"));
  assert.equal(mk.name, "esspi-marketplace");
  assert.equal(mk.plugins.length, 1);
  assert.equal(mk.plugins[0].name, pl.name);
  assert.match(mk.plugins[0].source, /^\.\//, "plugin source must be a relative path so local and GitHub installs are identical");
  assert.equal(resolve(ROOT, mk.plugins[0].source), PLUGIN);
  assert.match(pl.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.ok(pl.description && pl.repository && pl.homepage);
  assert.match(String(pl.repository), /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
});

test("no machine-specific absolute paths in anything distributed (plugin, marketplace, README, docs)", () => {
  const user = userInfo().username;
  const bad: RegExp[] = [/\/home\/[a-z0-9_-]+/i, /\/Users\/[A-Za-z0-9_-]+/, /C:\\Users\\/i, /\/tmp\/claude/, new RegExp(`(?<![\\w-])${user}(?![\\w-])`), new RegExp(homedir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), new RegExp(ROOT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))];
  const files = [...walk(PLUGIN), ...walk(join(ROOT, ".claude-plugin")), ...walk(join(ROOT, "docs")), join(ROOT, "README.md"), join(ROOT, "package.json"), join(ROOT, "bench", "suite.example.json"), join(ROOT, "bench", "README.md")];
  const hits: string[] = [];
  for (const f of files) {
    const text = read(f).replace(/https?:\/\/\S+/g, "<url>"); // repository URLs legitimately contain the owner's name
    for (const re of bad) { const m = re.exec(text); if (m) hits.push(`${relative(ROOT, f)}: ${m[0]}`); }
  }
  assert.deepEqual(hits, []);
});

test("self-contained: every relative import stays inside the plugin and exists; no npm dependencies, only node: built-ins", () => {
  const problems: string[] = [];
  for (const f of walk(PLUGIN).filter((x) => /\.(ts|mjs)$/.test(x) || x.endsWith(`${sep}esspi`))) {
    for (const m of read(f).matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
      const spec = m[1]!;
      if (spec.startsWith("node:")) continue;
      if (!spec.startsWith(".")) { problems.push(`${relative(PLUGIN, f)}: bare import '${spec}' (npm dependency)`); continue; }
      const target = resolve(dirname(f), spec);
      if (!target.startsWith(PLUGIN + sep)) problems.push(`${relative(PLUGIN, f)}: '${spec}' escapes the plugin folder`);
      else if (!existsSync(target)) problems.push(`${relative(PLUGIN, f)}: '${spec}' does not exist`);
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(!existsSync(join(PLUGIN, "package.json")) && !existsSync(join(PLUGIN, "node_modules")), "plugin has no package.json/node_modules: nothing to install");
});

test("components: hooks point at files that exist via ${CLAUDE_PLUGIN_ROOT}; skills/agents are named like their folders/files; bin is executable", () => {
  const hooks = json(join(PLUGIN, "hooks", "hooks.json"));
  const cmds: string[] = Object.values(hooks.hooks).flatMap((arr: any) => arr.flatMap((g: any) => g.hooks.map((h: any) => h.command)));
  assert.ok(cmds.length >= 3);
  for (const c of cmds) {
    assert.match(c, /\$\{CLAUDE_PLUGIN_ROOT\}/);
    const file = /\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/.exec(c)![1]!;
    assert.ok(existsSync(join(PLUGIN, file)), `hook script missing: ${file}`);
  }
  for (const d of readdirSync(join(PLUGIN, "skills"))) {
    const front = /^---\n([\s\S]*?)\n---/.exec(read(join(PLUGIN, "skills", d, "SKILL.md")))![1]!;
    assert.equal(/^name:\s*(.+)$/m.exec(front)![1]!.trim(), d);
  }
  for (const f of readdirSync(join(PLUGIN, "agents"))) {
    const front = /^---\n([\s\S]*?)\n---/.exec(read(join(PLUGIN, "agents", f)))![1]!;
    assert.equal(/^name:\s*(.+)$/m.exec(front)![1]!.trim(), f.replace(/\.md$/, ""));
  }
  assert.ok(statSync(join(PLUGIN, "bin", "esspi")).mode & 0o111, "bin/esspi must be executable");
  assert.match(read(join(PLUGIN, "bin", "esspi")), /^#!\/usr\/bin\/env node/);
});

test("portable: a COPY of the plugin in an unrelated folder runs on its own (CLI, hooks, a full team start) with no reference to the original location", () => {
  const dest = mkdtempSync(join(tmpdir(), "relocated-"));
  const copy = join(dest, "some", "other", "place", "esspi-ai-dev");
  cpSync(PLUGIN, copy, { recursive: true });
  const env = { ...process.env, ESSPI_STATE_HOME: join(dest, "state") };
  const node = process.execPath;
  const help = spawnSync(node, [join(copy, "bin", "esspi"), "help"], { encoding: "utf8", env });
  assert.equal(help.status, 0); assert.match(help.stdout, /esspi: start/);
  for (const hook of ["guard", "approvals", "session-start"]) {                                     // hooks must tolerate "not a git repo / ESSPI unused" silently
    const r = spawnSync(node, [join(copy, "hooks", `${hook}.mjs`)], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" }, cwd: dest, prompt: "hello" }), encoding: "utf8", env });
    assert.equal(r.status, 0, `${hook}: ${r.stderr}`); assert.equal(r.stdout.trim(), "");
  }
  const f = makeFixture(); env.ESSPI_STATE_HOME = f.stateHome;
  const start = spawnSync(node, [join(copy, "bin", "esspi"), "start", "1", "Develop the header"], { cwd: f.work, encoding: "utf8", env });
  assert.equal(start.status, 0, start.stderr); assert.match(start.stdout, /Team 1 claimed task/);
  const guard = spawnSync(node, [join(copy, "hooks", "guard.mjs")], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push origin HEAD" }, cwd: f.work }), encoding: "utf8", env });
  assert.match(guard.stdout, /Pushing is done only by 'esspi publish'/);                            // enforcement works from the relocated copy
  assert.equal(spawnSync(node, [BIN, "help"], { encoding: "utf8" }).status, 0);
});

test("repository hygiene: sensitive, local, generated and test-project files are ignored; every runtime file is NOT", () => {
  const tmp = mkdtempSync(join(tmpdir(), "hygiene-"));
  cpSync(ROOT, tmp, { recursive: true, filter: (s) => !s.split(sep).some((p) => SKIP_DIRS.has(p)) });
  const git = (...a: string[]) => spawnSync("git", a, { cwd: tmp, encoding: "utf8" });
  git("init", "-q");
  const ignored = (p: string) => git("check-ignore", "-q", p).status === 0;
  for (const p of [".env", ".env.local", ".env.production", "secrets/server.pem", "deploy.key", "credentials-prod.json", "node_modules/x/index.js",
    ".claude/settings.local.json", ".claude/worktrees/team1-abc/src/app.ts", ".claude/esspi-runs/T-1/plan.md", ".esspi-ai-dev/state.json",
    "esspi-ai-dev.code-workspace", "preview-resources-team1.json", "bench/results/run-1/REPORT.md", "bench/template-esspi/package.json", "bench/work-esspi-single-r1/src/a.ts", "bench/state-esspi-single-r1/state.json", "debug.log", "x.tmp"]) {
    assert.ok(ignored(p), `${p} must be ignored`);
  }
  assert.ok(!ignored(".env.example"), ".env.example is meant to be committed");
  const add = git("add", "-A"); assert.equal(add.status, 0, add.stderr);
  const staged = new Set(git("ls-files").stdout.split("\n").filter(Boolean));
  const required = [".claude-plugin/marketplace.json", "plugins/esspi-ai-dev/.claude-plugin/plugin.json", "plugins/esspi-ai-dev/bin/esspi", "plugins/esspi-ai-dev/hooks/hooks.json",
    ...["guard", "approvals", "session-start"].map((h) => `plugins/esspi-ai-dev/hooks/${h}.mjs`), ...["setup", "team", "coordinator", "review"].map((s) => `plugins/esspi-ai-dev/skills/${s}/SKILL.md`),
    ...["setup", "code-scout", "planning", "development", "verification", "advanced-review"].map((a) => `plugins/esspi-ai-dev/agents/${a}.md`),
    ...["approval", "cli", "coordinator", "fsx", "git", "guard", "hooks", "metrics", "monitor", "paths", "permissions", "preview", "protect", "provider", "bitbucket", "credentials", "hosting", "httpallow", "httpsync", "httpworker", "ratebudget", "recover", "rundir", "integrity", "shellguard", "spec", "state", "types", "util", "workflow", "workspace"].map((m) => `plugins/esspi-ai-dev/engine/${m}.ts`),
    "plugins/esspi-ai-dev/scripts/setup-project.ts", "plugins/esspi-ai-dev/config/default.json", "README.md", ".gitignore", "package.json"];
  assert.deepEqual(required.filter((f) => !staged.has(f)), [], "runtime files missing from what would be committed");
  // Nothing that looks like a secret in anything that would be committed (tests contain obvious fake tokens, so they are excluded).
  const SECRET = [/gh[pousr]_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /AKIA[0-9A-Z]{16}/, /xox[abprs]-[A-Za-z0-9-]{20,}/];
  const leaks = [...staged].filter((f) => !f.startsWith("tests/")).flatMap((f) => SECRET.filter((re) => re.test(read(join(tmp, f)))).map(() => f));
  assert.deepEqual(leaks, []);
});

test("no stale ESSPI-sandbox references: the plugin and the current docs mention none of the removed feature; the historical record lives only in docs/archive", () => {
  // Tokens that only ever belonged to the Beta.1 ESSPI-managed sandbox. (Plain mentions of Claude Code's OWN sandbox as the developer's separate choice are fine.)
  const STALE = /bubblewrap|\bbwrap\b|\bsocat\b|excludedCommands|failIfUnavailable|allowUnsandboxedCommands|ESSPI_SANDBOX|ESSPI_ASSUME_USERNS|assertSandbox|sandbox\.required|sandbox-policy|sandbox optional|sandbox require|esspi sandbox/i;
  const ALLOWED = new Map<string, RegExp>([[join(PLUGIN, "engine", "cli.ts"), /sandbox-check/], [join(PLUGIN, "engine", "shellguard.ts"), /"socat"/g]]);          // the verbs that now answer "no longer exists"
  const files = [...walk(PLUGIN), join(ROOT, "README.md"), ...walk(join(ROOT, "docs")).filter((f) => !f.includes(`${sep}archive${sep}`) && !f.endsWith("SECURITY-REVIEW.md"))]
    .filter((f) => /\.(ts|mjs|json|md)$/.test(f));
  const hits: string[] = [];
  for (const f of files) {
    const text = read(f).replace(ALLOWED.get(f) ?? /(?!)/g, "");
    const m = STALE.exec(text);
    if (m) hits.push(`${relative(ROOT, f)}: "${m[0]}"`);
  }
  assert.deepEqual(hits, [], "stale references to the removed ESSPI sandbox");
  for (const f of walk(join(ROOT, "docs", "archive"))) assert.match(read(f), /HISTORICAL \(0\.1\.0-beta\.1\)/, `${relative(ROOT, f)} must be labelled historical`);
  for (const gone of ["sandbox.ts"]) assert.ok(!existsSync(join(PLUGIN, "engine", gone)), `${gone} was removed`);
});
