// Read-only discovery for /esspi-ai-dev:setup. Never installs, writes to the project, or pushes.
// Saving non-secret repo metadata to the plugin's own state directory happens only with --apply.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { git, gitVersion, remotes, supportsMergeTree } from "../engine/git.ts";
import { detectProvider, parseRemote, providerFor, unsupportedMessage, type DetectConfig, type ProviderId } from "../engine/provider.ts";
import { credentialHelp, credentialsPath, resolveCredential } from "../engine/credentials.ts";
import { hasCi } from "../engine/setup-plan.ts";
import type { RepoCtx } from "../engine/paths.ts";
import { redact, run } from "../engine/util.ts";
import { PINNED_BLUEPRINT } from "../engine/blueprint.ts";
import type { Assessment } from "../engine/setup-plan.ts";

// Assumption (to be confirmed against Blueprint's own compatibility notes): the major version we tested.
export const BLUEPRINT_COMPATIBLE = { min: [1, 9, 0], maxMajor: 1 } as const;

export interface SetupReport {
  git: { version: string; mergeTree: boolean; branch: string | null; clean: boolean };
  remote: { remotes: Array<{ name: string; url: string }>; provider: string; host?: string; ownerRepo?: string; note?: string };
  github?: { cli: string; auth: string; repo?: string; transport?: string };
  /** Beta.12: the provider-neutral view of the same facts (GitHub and Bitbucket Cloud). `github` is kept for GitHub repositories so existing readers keep working. */
  hosting?: { provider: ProviderId; label: string; tool: string; auth: string; repo?: string; transport?: string; credentialFile?: string; help?: string[] };
  blueprint: { state: "missing" | "installed-not-configured" | "working" | "incompatible" | "unknown"; version?: string; skillsFound: string[]; skillsMissing: string[]; note: string };
  project: { kind: "new" | "existing"; packageManager?: string; framework?: string; scripts: Record<string, string>; hasTests: boolean; hasCI: boolean; verifyCommand?: string };
  environment: { claudeCode?: string; writeConfinementSetting: boolean; wsl: boolean; vscodeCli?: string; node: string };
  needsApproval: string[];
  blockers: string[];
  notes: string[];
}

const semver = (v: string): number[] => (/(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? [0, 0, 0]);
const gte = (a: number[], b: readonly number[]): boolean => a[0]! > b[0]! || (a[0] === b[0] && (a[1]! > b[1]! || (a[1] === b[1] && a[2]! >= b[2]!)));

/** `assessment` is what the COMMITTED target branch has (engine/setup-plan.ts). Blueprint is never judged from skills lying around in a working tree, and never from a global `create-ai-blueprint` (it may be any old version). */
export function discover(ctx: RepoCtx, opts: { network?: boolean; blueprintCli?: boolean; extraGithubHosts?: string[]; assessment?: Assessment | null; detect?: DetectConfig; configFile?: string; remote?: string } = {}): SetupReport {
  const root = ctx.repoRoot;
  const needsApproval: string[] = [];
  const blockers: string[] = [];
  const notes: string[] = [];

  const rs = remotes(root);
  const origin = (opts.remote ? rs.find((r) => r.name === opts.remote) : undefined) ?? rs.find((r) => r.name === "origin") ?? rs[0];     // the selected remote first (several hosts can coexist), else origin
  const raw = origin ? run("git", ["-C", root, "remote", "get-url", origin.name]).out.trim() : "";
  const ref = raw ? parseRemote(raw) : null;
  const det = detectProvider(ref, { ...opts.detect, githubHosts: [...(opts.extraGithubHosts ?? []), ...(Array.isArray(opts.detect?.githubHosts) ? opts.detect!.githubHosts : [])] });
  const providerId = det.id;
  const remote: SetupReport["remote"] = {
    remotes: rs.map((r) => ({ name: r.name, url: r.url })),
    provider: providerId, host: ref?.host, ownerRepo: ref ? `${ref.owner}/${ref.repo}` : undefined,
  };
  if (rs.length === 0) { remote.note = "No remote. A repository connection must be approved by the developer; ESSPI will not create one."; blockers.push("no git remote"); }
  else if (rs.length > 1) remote.note = `Multiple remotes (${rs.map((r) => r.name).join(", ")}); you will be asked which to use.`;
  if ((providerId === "unknown" || providerId === "bitbucket-dc") && rs.length) notes.push(unsupportedMessage(providerId, ref?.host ?? "(not a hosted URL)", det.note, opts.configFile));

  let github: SetupReport["github"];
  let hosting: SetupReport["hosting"];
  if (opts.network !== false && providerId === "github" && ref) {
    const p = providerFor("github")!;
    const tool = p.tooling();
    github = { cli: tool.detail, auth: "not checked" };
    hosting = { provider: "github", label: "GitHub", tool: tool.detail, auth: "not checked" };
    if (!tool.ok) needsApproval.push("Install GitHub CLI (gh)");
    else {
      const a = p.authStatus(ref.host);
      github.auth = a.detail; hosting!.auth = a.detail;
      if (!a.ok) blockers.push(`GitHub authentication required for ${ref.host}: run 'gh auth login --hostname ${ref.host} --web' yourself`);
      else {
        const v = p.validateRepo(ref);
        github.repo = v.detail; hosting!.repo = v.detail;
        if (!v.ok) blockers.push(v.detail);
        else if (origin) {
          // Git transport is separate from the gh login: a read-only look at the remote (no write, no auth configuration change).
          const lr = run("git", ["-C", root, "ls-remote", "--exit-code", origin.name, "HEAD"], { timeoutMs: 30_000 });
          github.transport = lr.code === 0 ? `git can read ${origin.name} (read-only ls-remote)` : `git cannot read ${origin.name}`; hosting!.transport = github.transport;
          if (lr.code !== 0) blockers.push(`Git transport check failed for ${origin.name} (read-only 'git ls-remote'): ${redact((lr.err || lr.out || "no output").trim().split("\n")[0] ?? "")}. Fix your SSH key or credential helper yourself; ESSPI does not change Git authentication.`);
        }
      }
    }
  }

  if (opts.network !== false && providerId === "bitbucket-cloud" && ref) {
    // Bitbucket Cloud: REST API with a developer-created, protected credential (never created, written or printed by ESSPI). No CLI is needed. Everything here is read-only.
    const p = providerFor("bitbucket-cloud")!;
    hosting = { provider: "bitbucket-cloud", label: "Bitbucket Cloud", tool: p.tooling().detail, auth: "not checked", credentialFile: credentialsPath() };
    const c = resolveCredential("bitbucket.org", ref.owner, ref.repo);
    if (!c.ok) {
      hosting.auth = c.reason === "missing" ? "no credential configured" : c.reason === "unsafe" ? "credential file refused (unsafe permissions)" : "credential file unreadable";
      hosting.help = c.reason === "missing" ? credentialHelp("bitbucket.org", ref.owner, ref.repo) : [c.detail];
      blockers.push(c.reason === "missing" ? `Bitbucket credential required for ${ref.owner}/${ref.repo} (read-only setup cannot continue; the steps are listed below)` : c.detail);
    } else {
      const a = p.authStatus(ref.host, ref);
      hosting.auth = a.detail;
      if (!a.ok) blockers.push(`Bitbucket authentication failed: ${a.detail}`);
      else {
        const v = p.validateRepo(ref);
        hosting.repo = v.detail;
        if (!v.ok) blockers.push(v.detail);
        else if (origin) {
          const lr = run("git", ["-C", root, "ls-remote", "--exit-code", origin.name, "HEAD"], { timeoutMs: 30_000 });
          hosting.transport = lr.code === 0 ? `git can read ${origin.name} (read-only ls-remote)` : `git cannot read ${origin.name}`;
          if (lr.code !== 0) blockers.push(`Git transport check failed for ${origin.name} (read-only 'git ls-remote'): ${redact((lr.err || lr.out || "no output").trim().split("\n")[0] ?? "")}. Fix your SSH key or Git credential helper yourself (for HTTPS, Bitbucket accepts the same API token as the Git password with the username x-bitbucket-api-token-auth or x-token-auth); ESSPI does not change Git authentication.`);
        }
      }
    }
  }

  const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim() || null;
  const clean = git(root, ["status", "--porcelain"]).out.trim() === "";

  // Blueprint: judged from the committed target branch only (the one every team starts from). The consolidated readiness section lists what is still needed and the single proposal for it.
  const asm = opts.assessment ?? null;
  const bp: SetupReport["blueprint"] = { state: "unknown", skillsFound: [], skillsMissing: [], note: "" };
  if (!asm) {                                                                       // no committed target was assessed (library use): local files can only say "present" or "missing", never "working"
    const local = existsSync(join(root, "blueprint", "config.json")) || existsSync(join(root, ".claude", "skills"));
    bp.state = local ? "unknown" : "missing";
    bp.note = local ? "Blueprint files exist in the working tree; whether they are committed and complete is judged by the readiness section." : "AI Blueprint is not installed in this repository.";
    if (!local) needsApproval.push(`Install AI Blueprint (official: npx create-ai-blueprint@${PINNED_BLUEPRINT} --yes --claude, pinned to the version ESSPI is tested with; never @latest)`);
  }
  else if (!asm.installed) { bp.state = "missing"; bp.note = `AI Blueprint is not on the committed ${asm.target}. Setup installs the pinned ${PINNED_BLUEPRINT} for Claude Code after your approval (see the readiness section).`; }
  else {
    bp.version = asm.version;
    bp.state = asm.version && gte(semver(asm.version), BLUEPRINT_COMPATIBLE.min) && semver(asm.version)[0] === BLUEPRINT_COMPATIBLE.maxMajor ? (asm.onboarding === "complete" ? "working" : "installed-not-configured") : "incompatible";
    bp.note = `on committed ${asm.target}: ${asm.version ? `v${asm.version}` : "version unknown"}, onboarding ${asm.onboarding}, git.landing ${asm.landing ?? "not set"}.`;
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
  const hasCI = hasCi([...(existsSync(join(root, ".github", "workflows")) ? readdirSync(join(root, ".github", "workflows")).map((f) => `.github/workflows/${f}`) : []), ...(existsSync(join(root, "bitbucket-pipelines.yml")) ? ["bitbucket-pipelines.yml"] : [])], providerId);
  const project: SetupReport["project"] = {
    kind: existsSync(pkgFile) || git(root, ["rev-list", "--count", "HEAD"]).out.trim() !== "0" ? "existing" : "new",
    packageManager: pm, framework, scripts, hasTests: Boolean(scripts.test), hasCI, verifyCommand,
  };
  if (asm) { project.hasCI = asm.verify.ci; project.verifyCommand = asm.verify.command; }
  if (!project.hasTests) notes.push("No test script found. Setup never invents a test suite: it reuses the checks that exist, or records a documented verification exception.");
  if (!project.hasCI) notes.push(providerId === "bitbucket-cloud" || providerId === "bitbucket-dc" ? "No bitbucket-pipelines.yml on the project (only a warning: pull requests get no automatic check; setup can propose one for your Verify command with ESSPI's Bitbucket CI skill, in the setup pull request, after your approval; Blueprint's /ci, which only writes GitHub Actions, is not used for Bitbucket)." : "No CI workflow on the project (only a warning: pull requests get no automatic check; setup can propose one for your Verify command after your approval).");
  if (!project.verifyCommand) notes.push("No 'Verify:' command in AGENTS.md yet; the readiness section says how setup defines one (or records a documented exception).");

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
    remote, github, hosting, blueprint: bp, project, environment, needsApproval, blockers, notes,
  };
}

export function formatReport(r: SetupReport): string {
  const L: string[] = [];
  L.push("ESSPI AI-Dev setup report (read-only)", "");
  L.push(`Git ${r.git.version} | merge-tree: ${r.git.mergeTree ? "supported" : "NOT supported"} | branch ${r.git.branch ?? "?"} | ${r.git.clean ? "clean" : "dirty"}`);
  L.push(`Remote: ${r.remote.remotes.map((x) => `${x.name}=${x.url}`).join(", ") || "none"} | provider: ${r.remote.provider}${r.remote.ownerRepo ? ` (${r.remote.host}/${r.remote.ownerRepo})` : ""}`);
  if (r.remote.note) L.push(`  ${r.remote.note}`);
  if (r.hosting && r.hosting.provider !== "github") {
    L.push(`${r.hosting.label}: ${r.hosting.tool}; ${r.hosting.auth}${r.hosting.repo ? `; ${r.hosting.repo}` : ""}${r.hosting.transport ? `; ${r.hosting.transport}` : ""}`);
    if (r.hosting.help?.length) L.push(...r.hosting.help.map((x) => `  ${x}`));
  } else if (r.github) L.push(`GitHub: ${r.github.cli}; ${r.github.auth}${r.github.repo ? `; ${r.github.repo}` : ""}${r.github.transport ? `; ${r.github.transport}` : ""}`);
  L.push(`Blueprint: ${r.blueprint.state}${r.blueprint.version ? ` v${r.blueprint.version}` : ""}. ${r.blueprint.note}`);
  if (r.blueprint.skillsMissing.length) L.push(`  missing skills: ${r.blueprint.skillsMissing.join(", ")}`);
  L.push(`Project: ${r.project.kind}${r.project.framework ? `, ${r.project.framework}` : ""}${r.project.packageManager ? `, ${r.project.packageManager}` : ""} | tests: ${r.project.hasTests ? "yes" : "no"} | CI: ${r.project.hasCI ? "yes" : "no"} | Verify: ${r.project.verifyCommand ?? "none"}`);
  L.push(`Dev scripts: ${["dev", "build", "test", "lint"].filter((k) => r.project.scripts[k]).join(", ") || "none"}`);
  L.push(`Environment: Claude Code ${r.environment.claudeCode ?? "?"} | node ${r.environment.node} | ${r.environment.wsl ? "WSL" : "native Linux/macOS"} | VS Code CLI: ${r.environment.vscodeCli ?? "not found (Workspace Manager stays off)"}`);
  if (r.needsApproval.length) L.push("", "Needs your approval before anything is changed:", ...r.needsApproval.map((x) => `  - ${x}`));
  if (r.blockers.length) L.push("", "BLOCKERS (setup cannot be marked ready):", ...r.blockers.map((x) => `  - ${x}`));
  if (r.notes.length) L.push("", "Notes:", ...r.notes.map((x) => `  - ${x}`));
  return L.join("\n");
}
