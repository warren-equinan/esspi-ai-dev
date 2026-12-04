// Read-only discovery for /esspi-ai-dev:setup. Never installs, writes to the project, or pushes.
// Saving non-secret repo metadata to the plugin's own state directory happens only with --apply.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { git, gitVersion, remotes, supportsMergeTree } from "../engine/git.ts";
import { parseRemote, providerFor, providerIdFor } from "../engine/provider.ts";
import type { RepoCtx } from "../engine/paths.ts";
import { redact, run } from "../engine/util.ts";

// Assumption (to be confirmed against Blueprint's own compatibility notes): the major version we tested.
export const BLUEPRINT_COMPATIBLE = { min: [1, 9, 0], maxMajor: 1 } as const;
/** Blueprint 1.17 renamed `doctor` to `blueprint-doctor`; either counts. */
const SKILL_ALIASES: Record<string, string[]> = { doctor: ["doctor", "blueprint-doctor"] };
const BLUEPRINT_SKILLS = ["onboard", "adopt", "feature", "implement", "tests", "check", "audit", "complete", "ci", "doctor"];

export interface SetupReport {
  git: { version: string; mergeTree: boolean; branch: string | null; clean: boolean };
  remote: { remotes: Array<{ name: string; url: string }>; provider: string; host?: string; ownerRepo?: string; note?: string };
  github?: { cli: string; auth: string; repo?: string; transport?: string };
  blueprint: { state: "missing" | "installed-not-configured" | "working" | "incompatible" | "unknown"; version?: string; skillsFound: string[]; skillsMissing: string[]; note: string };
  project: { kind: "new" | "existing"; packageManager?: string; framework?: string; scripts: Record<string, string>; hasTests: boolean; hasCI: boolean; verifyCommand?: string };
  environment: { claudeCode?: string; writeConfinementSetting: boolean; wsl: boolean; vscodeCli?: string; node: string };
  needsApproval: string[];
  blockers: string[];
  notes: string[];
}

const semver = (v: string): number[] => (/(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? [0, 0, 0]);
const gte = (a: number[], b: readonly number[]): boolean => a[0]! > b[0]! || (a[0] === b[0] && (a[1]! > b[1]! || (a[1] === b[1] && a[2]! >= b[2]!)));

export function discover(ctx: RepoCtx, opts: { network?: boolean; blueprintCli?: boolean; extraGithubHosts?: string[] } = {}): SetupReport {
  const root = ctx.repoRoot;
  const needsApproval: string[] = [];
  const blockers: string[] = [];
  const notes: string[] = [];

  const rs = remotes(root);
  const origin = rs.find((r) => r.name === "origin") ?? rs[0];
  const raw = origin ? run("git", ["-C", root, "remote", "get-url", origin.name]).out.trim() : "";
  const ref = raw ? parseRemote(raw) : null;
  const providerId = ref ? providerIdFor(ref.host, opts.extraGithubHosts) : "unknown";
  const remote: SetupReport["remote"] = {
    remotes: rs.map((r) => ({ name: r.name, url: r.url })),
    provider: providerId, host: ref?.host, ownerRepo: ref ? `${ref.owner}/${ref.repo}` : undefined,
  };
  if (rs.length === 0) { remote.note = "No remote. A repository connection must be approved by the developer; ESSPI will not create one."; blockers.push("no git remote"); }
  else if (rs.length > 1) remote.note = `Multiple remotes (${rs.map((r) => r.name).join(", ")}); you will be asked which to use.`;
  if (providerId === "unknown" && rs.length) notes.push(`Remote host ${ref?.host ?? "(not a hosted URL)"} is not GitHub. Only GitHub is supported in this release: local work, worktrees, approvals and verification run, but pushing and PR operations are blocked.`);

  let github: SetupReport["github"];
  if (opts.network !== false && providerId === "github" && ref) {
    const p = providerFor("github")!;
    const tool = p.tooling();
    github = { cli: tool.detail, auth: "not checked" };
    if (!tool.ok) needsApproval.push("Install GitHub CLI (gh)");
    else {
      const a = p.authStatus(ref.host);
      github.auth = a.detail;
      if (!a.ok) blockers.push(`GitHub authentication required for ${ref.host}: run 'gh auth login --hostname ${ref.host} --web' yourself`);
      else {
        const v = p.validateRepo(ref);
        github.repo = v.detail;
        if (!v.ok) blockers.push(v.detail);
        else if (origin) {
          // Git transport is separate from the gh login: a read-only look at the remote (no write, no auth configuration change).
          const lr = run("git", ["-C", root, "ls-remote", "--exit-code", origin.name, "HEAD"], { timeoutMs: 30_000 });
          github.transport = lr.code === 0 ? `git can read ${origin.name} (read-only ls-remote)` : `git cannot read ${origin.name}`;
          if (lr.code !== 0) blockers.push(`Git transport check failed for ${origin.name} (read-only 'git ls-remote'): ${redact((lr.err || lr.out || "no output").trim().split("\n")[0] ?? "")}. Fix your SSH key or credential helper yourself; ESSPI does not change Git authentication.`);
        }
      }
    }
  }

  const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim() || null;
  const clean = git(root, ["status", "--porcelain"]).out.trim() === "";

  // Blueprint
  const skillsDir = join(root, ".claude", "skills");
  const found = BLUEPRINT_SKILLS.filter((s) => (SKILL_ALIASES[s] ?? [s]).some((n) => existsSync(join(skillsDir, n, "SKILL.md"))));
  const hasBlueprintDir = existsSync(join(root, "blueprint", "config.json"));
  const bp: SetupReport["blueprint"] = { state: "unknown", skillsFound: found, skillsMissing: BLUEPRINT_SKILLS.filter((s) => !found.includes(s)), note: "" };
  if (!hasBlueprintDir && found.length === 0) {
    bp.state = "missing"; bp.note = "AI Blueprint is not installed in this repository.";
    needsApproval.push("Install AI Blueprint (official: npx create-ai-blueprint@1.17.0, pinned to the version ESSPI is tested with; never @latest)");
  } else {
    if (opts.blueprintCli !== false) {
      const r = run("create-ai-blueprint", ["status", "--json"], { cwd: root, timeoutMs: 60_000 });
      if (r.code === 0) {
        try {
          const j = JSON.parse(r.out) as { blueprint?: { version?: string }; health?: string };
          bp.version = j.blueprint?.version;
          bp.note = `Blueprint health: ${j.health ?? "unknown"}`;
        } catch { bp.note = "Could not parse 'create-ai-blueprint status --json'."; }
      } else bp.note = "'create-ai-blueprint' is not on PATH; version read from files only.";
    }
    if (bp.version && !(gte(semver(bp.version), BLUEPRINT_COMPATIBLE.min) && semver(bp.version)[0] === BLUEPRINT_COMPATIBLE.maxMajor)) {
      bp.state = "incompatible"; bp.note += ` Version ${bp.version} is outside the tested range (>=${BLUEPRINT_COMPATIBLE.min.join(".")} <${BLUEPRINT_COMPATIBLE.maxMajor + 1}). Never auto-upgraded; a compatible version will be proposed.`;
      needsApproval.push(`Move Blueprint to a compatible version (current ${bp.version}); explicit approval required`);
    } else if (bp.skillsMissing.length > 4 || !hasBlueprintDir) {
      bp.state = "installed-not-configured"; needsApproval.push("Configure missing Blueprint pieces via /onboard (new) or /adopt (existing), only what is missing");
    } else bp.state = "working";
  }

  // Project
  let scripts: Record<string, string> = {};
  let framework: string | undefined;
  const pkgFile = join(root, "package.json");
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      scripts = pkg.scripts ?? {};
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      framework = deps.next ? "next" : deps.vite ? "vite" : deps.react ? "react" : undefined;
    } catch { notes.push("package.json is unreadable."); }
  }
  const pm = existsSync(join(root, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(root, "yarn.lock")) ? "yarn" : existsSync(join(root, "package-lock.json")) ? "npm" : undefined;
  let verifyCommand: string | undefined;
  const agents = join(root, "AGENTS.md");
  if (existsSync(agents)) verifyCommand = /Verify:\s*`([^`]+)`/.exec(readFileSync(agents, "utf8"))?.[1];
  const hasCI = existsSync(join(root, ".github", "workflows")) && readdirSync(join(root, ".github", "workflows")).length > 0;
  const project: SetupReport["project"] = {
    kind: existsSync(pkgFile) || git(root, ["rev-list", "--count", "HEAD"]).out.trim() !== "0" ? "existing" : "new",
    packageManager: pm, framework, scripts, hasTests: Boolean(scripts.test), hasCI, verifyCommand,
  };
  if (!project.hasTests) needsApproval.push("No test script found: set up a unit test runner via Blueprint /tests (needs approval)");
  if (!hasCI) needsApproval.push("No CI workflows found: add CI checks (significant configuration; needs approval)");
  if (!verifyCommand) notes.push("No 'Verify:' command in AGENTS.md; verification would have no required command until one is defined.");

  // Environment
  const claudeV = run("claude", ["--version"], { timeoutMs: 15_000 }).out.trim().split(" ")[0];
  const code = run("code", ["--version"], { timeoutMs: 15_000 });
  const environment: SetupReport["environment"] = {
    claudeCode: claudeV || undefined,
    writeConfinementSetting: claudeV ? gte(semver(claudeV), [2, 1, 314]) : false,
    wsl: /microsoft/i.test(run("uname", ["-r"]).out),
    vscodeCli: code.code === 0 ? code.out.split("\n")[0] : undefined,
    node: process.version,
  };
  notes.push(environment.vscodeCli ? `VS Code CLI ${environment.vscodeCli} found. The optional Workspace Manager (one multi-root view of all team worktrees) is OFF; opt in with: esspi workspace enable (or setup-check --apply --enable-workspace).` : "VS Code CLI not found: the optional Workspace Manager would show manual open instructions only.");
  if (environment.writeConfinementSetting) {
    notes.push(`Claude Code ${claudeV} supports the optional hardening setting permissions.blockWritesOutsideWorkingDirectories (ESSPI does not enable it; it is your policy choice). Tested on 2.1.335: it blocks Write/Edit outside the working directory, also inside sub-agents, but NOT shell (Bash) writes, which ESSPI's guard hook covers. Team sessions need no extra configuration with it: each team's runtime folder is inside its own worktree (.esspi/run). See README "Optional hardening".`);
  } else notes.push(`Claude Code ${claudeV ?? "?"} lacks permissions.blockWritesOutsideWorkingDirectories (needs >= 2.1.314). Upgrade recommended; until then write confinement relies on ESSPI\'s guard hooks, which are best-effort.`);
  if (!supportsMergeTree()) blockers.push(`git ${gitVersion()} lacks 'merge-tree --write-tree' (needs >= 2.38); conflict simulation unavailable`);
  if (!clean) notes.push("The main checkout has uncommitted changes; ESSPI never touches it, but start from a clean target if possible.");

  return {
    git: { version: gitVersion(), mergeTree: supportsMergeTree(), branch, clean },
    remote, github, blueprint: bp, project, environment, needsApproval, blockers, notes,
  };
}

export function formatReport(r: SetupReport): string {
  const L: string[] = [];
  L.push("ESSPI AI-Dev setup report (read-only)", "");
  L.push(`Git ${r.git.version} | merge-tree: ${r.git.mergeTree ? "supported" : "NOT supported"} | branch ${r.git.branch ?? "?"} | ${r.git.clean ? "clean" : "dirty"}`);
  L.push(`Remote: ${r.remote.remotes.map((x) => `${x.name}=${x.url}`).join(", ") || "none"} | provider: ${r.remote.provider}${r.remote.ownerRepo ? ` (${r.remote.host}/${r.remote.ownerRepo})` : ""}`);
  if (r.remote.note) L.push(`  ${r.remote.note}`);
  if (r.github) L.push(`GitHub: ${r.github.cli}; ${r.github.auth}${r.github.repo ? `; ${r.github.repo}` : ""}${r.github.transport ? `; ${r.github.transport}` : ""}`);
  L.push(`Blueprint: ${r.blueprint.state}${r.blueprint.version ? ` v${r.blueprint.version}` : ""}. ${r.blueprint.note}`);
  if (r.blueprint.skillsMissing.length) L.push(`  missing skills: ${r.blueprint.skillsMissing.join(", ")}`);
  L.push(`Project: ${r.project.kind}${r.project.framework ? `, ${r.project.framework}` : ""}${r.project.packageManager ? `, ${r.project.packageManager}` : ""} | tests: ${r.project.hasTests ? "yes" : "no"} | CI: ${r.project.hasCI ? "yes" : "no"} | Verify: ${r.project.verifyCommand ?? "none"}`);
  L.push(`Dev scripts: ${["dev", "build", "test", "lint"].filter((k) => r.project.scripts[k]).join(", ") || "none"}`);
  L.push(`Environment: Claude Code ${r.environment.claudeCode ?? "?"} | node ${r.environment.node} | ${r.environment.wsl ? "WSL" : "native Linux/macOS"} | VS Code CLI: ${r.environment.vscodeCli ?? "not found (Workspace Manager stays off)"}`);
  if (r.needsApproval.length) L.push("", "Needs your approval before anything is changed:", ...r.needsApproval.map((x) => `  - ${x}`));
  if (r.blockers.length) L.push("", "BLOCKERS (setup cannot be marked ready):", ...r.blockers.map((x) => `  - ${x}`));
  if (r.notes.length) L.push("", "Notes:", ...r.notes.map((x) => `  - ${x}`));
  if (!r.needsApproval.length && !r.blockers.length) L.push("", "Nothing needs approval. Ready: team 1 is available (no session started).");
  return L.join("\n");
}
