// Setup assessment: what does the COMMITTED target branch (the one every team starts from) already have, what is still needed, and what exactly would a setup run do?
//
// Everything here is read from the committed ref (`git ls-tree` / `git show`), never from the developer's working tree: an uncommitted local Blueprint install does not make a
// team's worktree ready. Pure and cheap (no model, no network except the caller's fetch). The scope, not the commit it starts from, identifies the approval: an unrelated commit on the
// target does not invalidate what the developer approved; a change of WHAT will be done does.
import { join } from "node:path";
import { git, revParse } from "./git.ts";
import { selectedRemote } from "./hosting.ts";
import { BUILD_PLAN_PATH, CONFIG_PATH, MANIFEST_PATH, MIN_BLUEPRINT, PINNED_BLUEPRINT, judge, parseBuildPlan, proposalHash, remoteDefaultBranch, versionOk, type BlueprintFiles } from "./blueprint.ts";
import type { ProviderId } from "./provider.ts";
import type { Store } from "./state.ts";
import type { SetupScope } from "./types.ts";

export const SETUP_BRANCH = "esspi/setup-blueprint-landing";
export const setupWorktree = (store: Store): string => join(store.ctx.worktreesDir, "setup-landing");
export const ESSPI_CONFIG_PATH = ".esspi-ai-dev.json";
export const OVERVIEW_PATH = "blueprint/context/project-overview.md";
const ONBOARDING_MARKERS = ["<!-- blueprint:onboarding-required -->", "For a standard Next.js project. Change or remove if you're using something else."];
const SOURCE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|cs|kt|swift|c|cc|cpp|h|vue|svelte|scala|dart|ex|exs)$/i;
const NOT_PRODUCT = /^(?:node_modules|vendor|dist|build|\.claude|\.agents|blueprint|\.github)\//;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const PIPELINES_PATH = "bitbucket-pipelines.yml";
const isBitbucket = (p?: ProviderId): boolean => p === "bitbucket-cloud" || p === "bitbucket-dc";
/** Providers ESSPI can propose CI for: GitHub (Blueprint's /ci) and Bitbucket Cloud (ESSPI's bitbucket-ci skill). Anything else (unknown host, Data Center, no provider yet) gets no CI proposal. */
export const ciProposable = (p?: ProviderId): boolean => p === "github" || p === "bitbucket-cloud";
/** Does the committed tree already carry CI for the repository's provider? (Unknown provider: either kind counts.) Existing configuration is reused, never regenerated. */
export const hasCi = (paths: Iterable<string>, p?: ProviderId): boolean => { const all = [...paths]; return isBitbucket(p) ? all.includes(PIPELINES_PATH) : p === "github" ? all.some((x) => WORKFLOW.test(x)) : all.some((x) => WORKFLOW.test(x) || x === PIPELINES_PATH); };
const STARTER_TITLE = /^feature (?:one|two|three)$/i;

/** Where does the committed target branch live? Same rule as before: the connected repository's target, else origin's default branch. */
export function peekTarget(store: Store): { remote: string; target: string } | null {
  const m = store.read().repo;
  if (m) return { remote: m.remote, target: m.targetRef };
  const root = store.ctx.repoRoot;
  const remote = selectedRemote(store);                                                    // --remote / config `remote` / origin / the only remote; several remotes and none chosen: null
  if (!remote) return null;
  const def = remoteDefaultBranch(root, remote) ?? (["main", "master"].find((b) => revParse(root, `${remote}/${b}`)));
  return def ? { remote, target: `${remote}/${def}` } : null;
}

/** A read-only view of one committed ref. */
export interface Committed { ref: string; paths: Set<string>; read(path: string): string | null }
export function committedAt(root: string, ref: string): Committed {
  const ls = git(root, ["ls-tree", "-r", "--name-only", "-z", ref], 60_000);
  const paths = new Set(ls.code === 0 ? ls.out.split("\0").filter(Boolean) : []);
  const cache = new Map<string, string | null>();
  return { ref, paths, read(p) {
    if (cache.has(p)) return cache.get(p)!;
    const r = paths.has(p) ? git(root, ["show", `${ref}:${p}`]) : null;
    const v = r && r.code === 0 ? r.out : null; cache.set(p, v); return v;
  } };
}

export interface EsspiConfig { verifyException?: string; problem?: string }
/** `.esspi-ai-dev.json` (committed, repo root): ESSPI-specific settings Blueprint's own config cannot hold. Today only a documented verification exception: {"version":1,"verify":{"exception":"<why>"}}. */
export function parseEsspiConfig(text: string | null): EsspiConfig {
  if (text === null) return {};
  try {
    const j = JSON.parse(text) as { verify?: { exception?: unknown } };
    if (typeof j !== "object" || j === null || Array.isArray(j)) return { problem: `${ESSPI_CONFIG_PATH} is not a JSON object` };
    const e = j.verify?.exception;
    if (e === undefined) return {};
    if (typeof e !== "string" || e.trim().length < 8) return { problem: `${ESSPI_CONFIG_PATH}: verify.exception must be a sentence explaining why there is no Verify command` };
    return { verifyException: e.trim() };
  } catch (e) { return { problem: `${ESSPI_CONFIG_PATH} is not valid JSON (${(e as Error).message})` }; }
}

export const verifyCommandOf = (agents: string | null): string | undefined => {
  const m = agents ? /^\s*(?:[-*]\s+)?Verify:\s*`?([^`\n]+?)`?\s*$/im.exec(agents)?.[1]?.trim() : undefined;
  return m && !/^(?:todo|tbd|none|n\/a)\b/i.test(m) ? m : undefined;
};

export interface Item { key: string; label: string; level: "required" | "warning"; ok: boolean; detail: string }
export type Readiness = "ready" | "warning" | "setup-required" | "awaiting-approval" | "awaiting-merge" | "blocked";

export interface Assessment {
  target: string; sha: string;
  installed: boolean; version?: string; landing?: string; configProblem?: string;
  hasAgents: boolean; hasClaude: boolean; hasReadme: boolean;
  onboarding: "complete" | "needed" | "missing";
  sourceFiles: number; existingCode: boolean;
  plans: { items: number; real: boolean };
  overview: "generated" | "missing";
  verify: { command?: string; exception?: string; ci: boolean; candidates: string[]; problem?: string };
  /** Provider the CI judgement was made for (Beta.12). */
  provider?: ProviderId;
  project: { name?: string; description?: string; scripts: string[]; stack: string[] };
  scope: SetupScope; id: string; empty: boolean;
  items: Item[];
}

export function scopeId(s: SetupScope): string {
  return proposalHash([s.install, s.update, s.config, s.adoption, s.overview, s.verify, s.pinned]).slice(0, 8);
}
export const sameScope = (a: SetupScope, b: SetupScope): boolean => scopeId(a) === scopeId(b);

function stackOf(c: Committed, pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null): string[] {
  const out: string[] = [];
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  for (const k of ["next", "react", "vue", "svelte", "vite", "express", "typescript", "tailwindcss", "prisma"]) if (deps[k]) out.push(k);
  const has = (...n: string[]): boolean => n.some((x) => c.paths.has(x));
  if (has("go.mod")) out.push("go"); if (has("Cargo.toml")) out.push("rust"); if (has("pyproject.toml", "requirements.txt")) out.push("python");
  if (has("Gemfile")) out.push("ruby"); if (has("pom.xml", "build.gradle", "build.gradle.kts")) out.push("jvm"); if (has("composer.json")) out.push("php");
  if (pkg && !out.length) out.push("node");
  return out;
}

/** True when `blueprint/project-plan.md` is missing or still Blueprint's template (its problem section is unfilled), so Blueprint's /overview refuses to generate from it and the Setup Agent is told to skip that step (describeScope). Deterministic and narrow on purpose: a plan with a real problem statement is never "placeholder". */
export const PROJECT_PLAN_PATH = "blueprint/project-plan.md";
export function projectPlanIsPlaceholder(text: string | null): boolean {
  if (text === null || !text.trim()) return true;
  return /Add the problem that this project solves/i.test(text);
}

/** Judge a committed tree. `exceptionOverride` lets finish evaluate a worktree's pending files with the same rules. */
export function assessCommitted(c: Committed, sha: string, provider?: ProviderId): Assessment {
  const files: BlueprintFiles = { config: c.read(CONFIG_PATH), manifest: c.read(MANIFEST_PATH), buildPlan: c.read(BUILD_PLAN_PATH) };
  const policy = judge(files);
  const installed = files.config !== null || files.manifest !== null;
  const agents = c.read("AGENTS.md");
  const hasAgents = agents !== null;
  const onboarding: Assessment["onboarding"] = agents === null ? "missing" : ONBOARDING_MARKERS.some((m) => agents.includes(m)) ? "needed" : "complete";
  const sourceFiles = [...c.paths].filter((p) => SOURCE.test(p) && !NOT_PRODUCT.test(p)).length;
  const items = parseBuildPlan(files.buildPlan);
  const real = items.length > 0 && !items.every((i) => STARTER_TITLE.test(i.title));
  const ov = c.read(OVERVIEW_PATH);
  const overview: Assessment["overview"] = ov !== null && !/_Not generated yet/i.test(ov) ? "generated" : "missing";
  let pkg: { name?: string; description?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null = null;
  try { const t = c.read("package.json"); if (t) pkg = JSON.parse(t); } catch { pkg = null; }
  const scripts = Object.keys(pkg?.scripts ?? {});
  const candidates = ["verify", "test", "lint", "typecheck", "check", "build"].filter((k) => scripts.includes(k));
  for (const f of ["Makefile", "go.mod", "Cargo.toml", "pyproject.toml"]) if (c.paths.has(f)) candidates.push(f);
  const ec = parseEsspiConfig(c.read(ESSPI_CONFIG_PATH));
  const verify: Assessment["verify"] = { command: verifyCommandOf(agents), exception: ec.verifyException, ci: hasCi(c.paths, provider), candidates, problem: ec.problem };
  const existingCode = sourceFiles >= 3;
  const a: Assessment = {
    provider, target: c.ref, sha, installed, version: policy.version, landing: policy.landing ?? (files.config ? "not set" : undefined),
    configProblem: policy.problems.find((p) => /not valid JSON|must be an object/.test(p)),
    hasAgents, hasClaude: c.paths.has("CLAUDE.md"), hasReadme: [...c.paths].some((p) => /^readme(\.md)?$/i.test(p)),
    onboarding, sourceFiles, existingCode, plans: { items: items.length, real }, overview, verify,
    project: { name: pkg?.name, description: pkg?.description, scripts, stack: stackOf(c, pkg) },
    scope: undefined as unknown as SetupScope, id: "", empty: false, items: [],
  };
  const needsVerify = !verify.command && !verify.exception;
  a.scope = {
    install: !installed, update: installed && !versionOk(a.version), config: policy.landing !== "pull-request",
    adoption: onboarding === "complete" ? null : existingCode ? "adopt" : "onboard",
    overview: onboarding !== "complete" ? existingCode : real && overview === "missing",
    verify: needsVerify ? (candidates.length ? (isBitbucket(provider) ? "pipelines" : "ci") : "exception")
      : ciProposable(provider) && !verify.ci && verify.command ? (isBitbucket(provider) ? "pipelines" : "ci") : null,       // Verify exists but CI does not: CI is proposed for the SAME command (optional, see planSetup)
    pinned: PINNED_BLUEPRINT,
  };
  a.id = scopeId(a.scope);
  a.empty = !a.scope.install && !a.scope.update && !a.scope.config && !a.scope.adoption && !a.scope.overview && !a.scope.verify;
  a.items = itemsOf(a);
  return a;
}

function itemsOf(a: Assessment): Item[] {
  const I = (key: string, label: string, level: Item["level"], ok: boolean, detail: string): Item => ({ key, label, level, ok, detail });
  const out: Item[] = [
    I("blueprint", "AI Blueprint installed on the committed target", "required", a.installed, a.installed ? `found on ${a.target}` : `not on ${a.target} (a local, uncommitted install does not count: teams start from the committed branch)`),
    I("version", `AI Blueprint >= ${MIN_BLUEPRINT}`, "required", versionOk(a.version), a.version ? `${a.version}${a.version === PINNED_BLUEPRINT ? "" : ` (ESSPI is tested with ${PINNED_BLUEPRINT})`}` : "version unknown"),
    I("landing", 'git.landing is "pull-request"', "required", a.landing === "pull-request", a.landing ?? "no Blueprint config"),
    I("onboarding", "Blueprint onboarding complete (AGENTS.md tuned to this project)", "required", a.onboarding === "complete", a.onboarding === "complete" ? "complete" : a.onboarding === "missing" ? "AGENTS.md is missing" : "AGENTS.md still carries Blueprint's onboarding marker"),
    I("verify", "A Verify command, or a documented exception", "required", Boolean(a.verify.command || a.verify.exception), a.verify.command ? `Verify: ${a.verify.command}` : a.verify.exception ? `documented exception: ${a.verify.exception}` : a.verify.problem ?? "none defined"),
  ];
  if (a.plans.real) out.push(I("overview", "Project overview generated (plans exist)", "required", a.overview === "generated", a.overview === "generated" ? "present" : "missing: /overview distills your plans"));
  if (a.verify.problem) out.push(I("esspi-config", `${ESSPI_CONFIG_PATH} readable`, "warning", false, a.verify.problem));
  out.push(isBitbucket(a.provider)
    ? I("ci", "Bitbucket Pipelines runs Verify", "warning", a.verify.ci, a.verify.ci ? `present (${PIPELINES_PATH}; reused as it is)` : `no ${PIPELINES_PATH}: pull requests get no automatic check, and CI shows as unknown. Optional and not blocking. ESSPI's Bitbucket CI skill proposes one for your existing Verify command in the setup pull request (you approve it, or decline and carry on); it never adds GitHub Actions files to a Bitbucket repository and never enables Pipelines for you`)
    : I("ci", "A CI workflow runs Verify", "warning", a.verify.ci, a.verify.ci ? "present" : "no .github/workflows file: pull requests get no automatic check (not blocking). Setup proposes one for your Verify command with Blueprint's /ci; you approve it, or decline and carry on"));
  if (!a.plans.real) out.push(I("roadmap", "Roadmap (build plan)", "warning", true, "no roadmap yet: that is fine, teams can start from a free task title; ESSPI never invents roadmap entries"));
  return out;
}

export function describeScope(s: SetupScope, a: Assessment): string[] {
  const L: string[] = [];
  if (s.install) L.push(`Install AI Blueprint ${PINNED_BLUEPRINT} for Claude Code (npx create-ai-blueprint@${PINNED_BLUEPRINT} --yes --claude; never @latest, never --force, only the Claude adapter). Your existing AGENTS.md/CLAUDE.md are kept as they are.`);
  if (s.update) L.push(`Upgrade AI Blueprint ${a.version ?? "(version unknown)"} to the pinned ${PINNED_BLUEPRINT} (npx create-ai-blueprint@${PINNED_BLUEPRINT} update --yes; never @latest). It manages only skills, blueprint/workflow.md and the manifest; a locally modified skill file stops the update.`);
  if (s.config) L.push(`Set "git": { "landing": "pull-request" } in ${CONFIG_PATH}; every other key is preserved.`);
  if (s.adoption === "adopt") L.push("Run Blueprint's /adopt on this existing project: it reads the code, answers what it can itself, and asks you only about intent it cannot know (a few questions). Existing CLAUDE.md/AGENTS.md/standards are preserved.");
  if (s.adoption === "onboard") L.push("Run Blueprint's /onboard for this new project (asks only what cannot be determined).");
  if (s.overview) L.push("Generate the project overview with Blueprint's /overview from the real plans (no roadmap is invented; skipped with a note if the plans are still placeholders).");
  if (s.verify === "ci") L.push(a.verify.command ? `CI is missing: add a GitHub Actions workflow that runs your existing Verify command (${a.verify.command}) with Blueprint's /ci. The Verify command and any existing workflow stay as they are.` : "Define ONE Verify command and matching CI with Blueprint's /ci, reusing the checks the project already has.");
  if (s.verify === "pipelines" && a.verify.command) L.push(`CI is missing: propose a bitbucket-pipelines.yml that runs your existing Verify command (${a.verify.command}), with ESSPI's Bitbucket CI skill (the Bitbucket counterpart of Blueprint's /ci, which only generates GitHub Actions). The Verify command stays as it is. The proposed file is part of the ONE setup pull request that you review and merge yourself. ESSPI never enables Pipelines, changes repository settings or variables, or picks paid options; CI shows as unknown until a pipeline actually reports.`);
  else if (s.verify === "pipelines") L.push("Define ONE Verify command and, only if it is missing, propose a bitbucket-pipelines.yml, with ESSPI's Bitbucket CI skill (the Bitbucket counterpart of Blueprint's /ci, which only generates GitHub Actions). An existing bitbucket-pipelines.yml is reused exactly as it is. The proposed file (if any) is part of the ONE setup pull request that you review and merge yourself. ESSPI never enables Pipelines, changes repository settings or variables, or picks paid options; CI shows as unknown until a pipeline actually reports.");
  if (s.verify === "exception") L.push(`No meaningful automated check exists: you will be asked once for a reason, recorded in ${ESSPI_CONFIG_PATH} as a documented verification exception (no test suite is invented).`);
  return L;
}

/** Who may change what in the ONE setup pull request. Anything else in the diff aborts before commit. */
export const ALLOWED: RegExp[] = [
  /^\.claude\/(?:skills|commands)\//, /^\.agents\/skills\//, /^blueprint\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^\.gitignore$/, /^\.esspi-ai-dev\.json$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/, /^bitbucket-pipelines\.yml$/, /^package\.json$/, /^\.claude\/settings\.json$/,
];
/** The allow-list for one provider: GitHub Actions files only for GitHub, bitbucket-pipelines.yml only for Bitbucket (so a stray /ci run cannot slip a GitHub workflow into a Bitbucket setup pull request, nor the reverse). */
export const allowedFor = (p?: ProviderId): RegExp[] => ALLOWED.filter((re) => (isBitbucket(p) ? !re.source.includes("workflows") : !re.source.includes("pipelines")));

/**
 * Deterministic limits on a bitbucket-pipelines.yml that setup ADDS (an existing one is never changed, see setup-landing). Returns what is wrong; empty = acceptable.
 * Not a YAML parser and not a substitute for review: it refuses what the Bitbucket CI skill promises never to write (paid or deploying features, floating images, secrets).
 */
export function pipelineProblems(text: string, redactFn: (t: string) => string): string[] {
  const out: string[] = [];
  const code = text.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
  if (!/^pipelines:\s*$/m.test(code)) out.push("it has no top-level `pipelines:` section");
  if (!/^\s*image:\s*\S+/m.test(code)) out.push("it names no Docker `image:` (the runtime must match the project; ask the developer instead of guessing)");
  if (!/^\s*script:\s*$/m.test(code) && !/^\s*script:\s*\[/m.test(code)) out.push("it has no step `script:`");
  for (const [re, why] of [
    [/^\s*size:\s*(?:[2-9]|1\d)x\b/m, "it asks for a larger build size (`size: 2x` or more uses more build minutes)"],
    [/^\s*services:\s*$/m, "it declares `services:` (for example docker); not part of the default"],
    [/^\s*deployment:/m, "it declares a `deployment:` step"],
    [/^\s*(?:custom|schedules?|tags|bookmarks):\s*$/m, "it declares custom, scheduled, tag or bookmark pipelines"],
    [/^\s*trigger:\s*manual\b/m, "it has a manual trigger step"],
    [/^\s*runs-on:/m, "it asks for a self-hosted runner"],
    [/^\s*(?:-\s*)?pipe:/m, "it uses a pipe (pipes can publish or deploy)"],
    [/^\s*(?:-\s*)?image:\s*\S+:latest\s*$|^\s*(?:-\s*)?image:\s*[^\s:]+\s*$/m, "an image is not pinned to a version (no tag, or `latest`)"],
  ] as Array<[RegExp, string]>) if (re.test(code)) out.push(why);
  if (redactFn(text) !== text || /(?:password|secret|token|api[_-]?key)\s*[:=]\s*[^\s$"'{][^\s]{5,}/i.test(code)) out.push("it appears to contain a secret or credential (use a repository variable that the developer creates)");
  return out;
}
/** Files the Blueprint installer/updater owns: line-loss checks do not apply to them. */
export const MANAGED: RegExp[] = [/^\.claude\/(?:skills|commands)\//, /^\.agents\/skills\//, /^blueprint\/workflow\.md$/, /^blueprint\/\.state\//, /^blueprint\/README\.md$/];
