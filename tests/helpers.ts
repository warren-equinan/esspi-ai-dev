// Test fixtures: a real git repo with a local bare "origin", isolated ESSPI state, and a fake GitHub provider.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../plugins/esspi-ai-dev/engine/provider.ts";
import type { PrRecord } from "../plugins/esspi-ai-dev/engine/types.ts";

// A clean machine / CI runner has no global git identity; ESSPI itself runs `git merge`, so give the tests one (environment only; nothing is written to any git config).
Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });

// Tests never start the background watcher by accident (it has its own explicit tests).
process.env.ESSPI_NO_WATCHER = "1";
process.env.ESSPI_LAUNCHER_CODE = "";                                                   // no test may ever reach a real VS Code: launcher setup finds no `code` unless a test names a fake one

export const PLUGIN = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev");
export const BIN = join(PLUGIN, "bin", "esspi");

export const sh = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

export interface Fixture { root: string; work: string; origin: string; stateHome: string }

export function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "esspi-test-")));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  mkdirSync(origin);
  sh(origin, "init", "--bare", "-q", "-b", "main");
  sh(root, "clone", "-q", origin, work);
  sh(work, "checkout", "-q", "-b", "main");
  // The standard Team Mode baseline: AI Blueprint >= 1.12 with pull-request landing already landed on the default branch, and a canonical build plan.
  mkdirSync(join(work, "blueprint", ".state"), { recursive: true });
  writeFileSync(join(work, "blueprint", "config.json"), `${JSON.stringify({ schemaVersion: 1, git: { landing: "pull-request", featureBranchPrefix: "feature/", fixBranchPrefix: "fix/" } }, null, 2)}\n`);
  writeFileSync(join(work, "blueprint", ".state", "manifest.json"), `${JSON.stringify({ version: "1.17.0" }, null, 2)}\n`);
  writeFileSync(join(work, "blueprint", "build-plan.md"), "# Build Plan\n\n- [ ] 1. **Header** - site header\n- [ ] 2. **Footer** - site footer\n- [ ] 3. **Hero banner** - hero\n- [x] 4. **Done thing** - already shipped\n");
  writeFileSync(join(work, "app.txt"), "line1\nline2\nline3\n");
  writeFileSync(join(work, "package.json"), '{"name":"t","scripts":{"test":"echo ok"}}\n');
  sh(work, "add", "-A");
  sh(work, "commit", "-q", "-m", "init");
  sh(work, "push", "-q", "-u", "origin", "main");
  sh(work, "remote", "set-head", "origin", "main");
  const stateHome = join(root, "state");
  process.env.ESSPI_STATE_HOME = stateHome;
  // Tests never read or write the developer's real Claude Code settings: the live monitor's installer works on this throwaway config dir, with no managed settings.
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude-config");
  process.env.ESSPI_MANAGED_SETTINGS = "";
  return { root, work, origin, stateHome };
}

/** Land a commit on origin/main from a throwaway clone (simulates another developer's merged PR). */
export function advanceOrigin(f: Fixture, file: string, content: string, msg = "other work"): string {
  const other = mkdtempSync(join(f.root, "other-"));
  sh(f.root, "clone", "-q", f.origin, other);
  mkdirSync(join(other, file, ".."), { recursive: true });
  writeFileSync(join(other, file), content);
  sh(other, "add", "-A");
  sh(other, "commit", "-q", "-m", msg);
  sh(other, "push", "-q", "origin", "main");
  return sh(other, "rev-parse", "HEAD");
}

export function commitIn(wt: string, file: string, content: string, msg = "work"): void {
  mkdirSync(join(wt, file, ".."), { recursive: true });
  writeFileSync(join(wt, file), content);
  sh(wt, "add", "-A");
  sh(wt, "commit", "-q", "-m", msg);
}

export interface FakeProvider extends Provider { prs: Map<number, PrRecord>; created: Array<{ head: string; base: string; title: string }>; authOk: boolean; offline: boolean }

export function fakeProvider(): FakeProvider {
  const prs = new Map<number, PrRecord>();
  const created: FakeProvider["created"] = [];
  const p: FakeProvider = {
    id: "github", label: "fake", noun: "GitHub", ciHint: ".github/workflows", prs, created, authOk: true, offline: false,
    tooling: () => ({ ok: true, detail: "fake" }),
    authStatus: () => (p.authOk ? { ok: true, detail: "ok" } : { ok: false, detail: "not authenticated" }),
    validateRepo: () => ({ ok: true, detail: "ok" }),
    getPr: (_r, n) => (p.offline ? { ok: false, detail: "PR status unknown: offline" } : { ok: true, detail: "ok", data: p.prs.get(n) ?? { number: n, state: "UNKNOWN" } }),
    findPrByBranch: () => ({ ok: true, detail: "ok", data: null }),
    createPr: (_r, a) => { p.created.push({ head: a.head, base: a.base, title: a.title }); const n = 7 + p.created.length - 1; p.prs.set(n, { number: n, url: `https://example.test/pull/${n}`, state: "OPEN", ci: "PENDING" }); return { ok: true, detail: "created", data: { number: n, url: `https://example.test/pull/${n}` } }; },
  };
  return p;
}

/** Guard verdict for a shell command, optionally with extra tool input  and extra environment for the guard process's config. */
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
export function guardDecision(cwd: string, command: string, input: Record<string, unknown> = {}, env: Record<string, string> = {}): string {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return decide({ tool_name: "Bash", tool_input: { command, ...input }, cwd }).decision; }
  finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

// ---- a hosted-looking remote ----------------------------------------------------------------------------------
// ESSPI detects the provider from the remote's URL (and refuses to follow a remote that moved). A fixture whose remote is a plain local path has no host, so tests that connect it to GitHub or
// Bitbucket give the remote a URL of that host and serve it from the fixture's own bare repository: this "ssh" ignores the host and runs git-upload-pack / git-receive-pack on it.
// (An `insteadOf` rewrite would not do: git reports the rewritten URL, which hides the host again.)
let fakeSsh = "";
export function hostedAs(f: Fixture, url: string, remote = "origin"): void {
  if (!fakeSsh) {
    const dir = mkdtempSync(join(tmpdir(), "esspi-ssh-")); fakeSsh = join(dir, "fake-ssh.sh");
    writeFileSync(fakeSsh, '#!/bin/sh\nshift\ncase "$1" in git-upload-pack*) exec git-upload-pack "$ESSPI_TEST_REPO" ;; git-receive-pack*) exec git-receive-pack "$ESSPI_TEST_REPO" ;; esac\nexit 1\n'); chmodSync(fakeSsh, 0o755);
  }
  Object.assign(process.env, { GIT_SSH_COMMAND: fakeSsh, GIT_SSH_VARIANT: "simple", GIT_TERMINAL_PROMPT: "0", ESSPI_TEST_REPO: f.origin });
  sh(f.work, "remote", "set-url", remote, url);
}
