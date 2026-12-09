// Setup assessment: what does the COMMITTED target branch (the one every team starts from) already have, what is still needed, and what exactly would a setup run do?
//
// Everything here is read from the committed ref (`git ls-tree` / `git show`), never from the developer's working tree: an uncommitted local Blueprint install does not make a
// team's worktree ready. Pure and cheap (no model, no network except the caller's fetch). The scope, not the commit it starts from, identifies the approval: an unrelated commit on the
// target does not invalidate what the developer approved; a change of WHAT will be done does.
import { join } from "node:path";
import { git, remotes, revParse } from "./git.ts";
import { BUILD_PLAN_PATH, CONFIG_PATH, MANIFEST_PATH, MIN_BLUEPRINT, PINNED_BLUEPRINT, judge, parseBuildPlan, proposalHash, remoteDefaultBranch, versionOk, type BlueprintFiles } from "./blueprint.ts";
import type { Store } from "./state.ts";
import type { SetupScope } from "./types.ts";

export const SETUP_BRANCH = "esspi/setup-blueprint-landing";
export const setupWorktree = (store: Store): string => join(store.ctx.worktreesDir, "setup-landing");
export const ESSPI_CONFIG_PATH = ".esspi-ai-dev.json";
export const OVERVIEW_PATH = "blueprint/context/project-overview.md";
const ONBOARDING_MARKERS = ["<!-- blueprint:onboarding-required -->", "For a standard Next.js project. Change or remove if you're using something else."];
const SOURCE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|php|cs|kt|swift|c|cc|cpp|h|vue|svelte|scala|dart|ex|exs)$/i;
const NOT_PRODUCT = /^(?:node_modules|vendor|dist|build|\.claude|\.agents|blueprint|\.github)\//;
const STARTER_TITLE = /^feature (?:one|two|three)$/i;

/** Where does the committed target branch live? Same rule as before: the connected repository's target, else origin's default branch. */
export function peekTarget(store: Store): { remote: string; target: string } | null {
  const m = store.read().repo;
  if (m) return { remote: m.remote, target: m.targetRef };
  const root = store.ctx.repoRoot;
  const rs = remotes(root);
  const remote = rs.find((r) => r.name === "origin")?.name ?? (rs.length === 1 ? rs[0]!.name : undefined);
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

/** Judge a committed tree. `exceptionOverride` lets finish evaluate a worktree's pending files with the same rules. */
export function assessCommitted(c: Committed, sha: string): Assessment {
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
  const verify: Assessment["verify"] = { command: verifyCommandOf(agents), exception: ec.verifyException, ci: [...c.paths].some((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)), candidates, problem: ec.problem };
  const existingCode = sourceFiles >= 3;
  const a: Assessment = {
    target: c.ref, sha, installed, version: policy.version, landing: policy.landing ?? (files.config ? "not set" : undefined),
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
    verify: needsVerify ? (candidates.length ? "ci" : "exception") : null,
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
  out.push(I("ci", "A CI workflow runs Verify", "warning", a.verify.ci, a.verify.ci ? "present" : "no .github/workflows file: pull requests get no automatic check (not blocking)"));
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
  if (s.verify === "ci") L.push("Define ONE Verify command and matching CI with Blueprint's /ci, reusing the checks the project already has.");
  if (s.verify === "exception") L.push(`No meaningful automated check exists: you will be asked once for a reason, recorded in ${ESSPI_CONFIG_PATH} as a documented verification exception (no test suite is invented).`);
  return L;
}

/** Who may change what in the ONE setup pull request. Anything else in the diff aborts before commit. */
export const ALLOWED: RegExp[] = [
  /^\.claude\/(?:skills|commands)\//, /^\.agents\/skills\//, /^blueprint\//, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^\.gitignore$/, /^\.esspi-ai-dev\.json$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/, /^package\.json$/, /^\.claude\/settings\.json$/,
];
/** Files the Blueprint installer/updater owns: line-loss checks do not apply to them. */
export const MANAGED: RegExp[] = [/^\.claude\/(?:skills|commands)\//, /^\.agents\/skills\//, /^blueprint\/workflow\.md$/, /^blueprint\/\.state\//, /^blueprint\/README\.md$/];
