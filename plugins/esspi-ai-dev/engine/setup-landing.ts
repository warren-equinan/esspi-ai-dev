// Standard Team Mode setup for AI Blueprint, consolidated into ONE setup pull request: install (if missing), pinned update (if too old), `git.landing: "pull-request"`,
// Blueprint's own /adopt or /onboard, /overview and /ci (run by the Setup Agent, never re-implemented here), and a documented verification exception when there is no meaningful check.
//
// Two deterministic phases bracket the agent's work and both are resumable and idempotent:
//   prepare  (needs the developer's typed `/esspi-ai-dev:setup approve <id>`): dedicated worktree from the COMMITTED target, installer/updater/config, prints the brief for the agent.
//   finish   (deterministic): validates the result, enforces the allow-list and the "never lose the developer's own files" rule, commits, pushes THAT branch only (never forced),
//            opens ONE PR. The developer merges it; `setup-cleanup` (see setup-cleanup.ts) removes the worktree/branch only after the Git host confirms the merge.
// The approval id hashes WHAT will be done (the scope), not the commit it starts from: an unrelated commit on the target keeps the approval valid; a different scope needs a new one.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWrite, LockBusyError, withLock } from "./fsx.ts";
import { consumeAuthorization } from "./authorize.ts";
import { approvalIdFor, installApproved } from "./launchersetup.ts";
import { AWAITING_DETAILED } from "./awaiting.ts";
import { CONFIG_PATH, MANIFEST_PATH, MIN_BLUEPRINT, PINNED_BLUEPRINT, filesAtRef, filesInDir, judge, mergeLanding, versionOk, type PolicyReport } from "./blueprint.ts";
import { assertRemoteWorkAllowed, connectRepo, providerOf, repoRef } from "./coordinator.ts";
import { blockedMessage, detectHosting, driftMessage } from "./hosting.ts";
import { nounFor, type ProviderId } from "./provider.ts";
import { excludeLocally, fetchRemote, git, gitOk, isAncestor, isClean, revParse } from "./git.ts";
import { allowedFor, ESSPI_CONFIG_PATH, MANAGED, SETUP_BRANCH, assessCommitted, committedAt, describeScope, peekTarget, pipelineProblems, PIPELINES_PATH, PROJECT_PLAN_PATH, projectPlanIsPlaceholder, scopeId, setupWorktree, type Assessment, type Readiness } from "./setup-plan.ts";
import { cleanupSetupLocked, isForeignPr } from "./setup-cleanup.ts";
import type { Store } from "./state.ts";
import type { SetupLanding, SetupScope } from "./types.ts";
import { EsspiError, now, redact, run, sameSha } from "./util.ts";

export { SETUP_BRANCH, setupWorktree };
export type SetupMode = "full" | "landing";

const restrict = (s: SetupScope, mode: SetupMode): SetupScope => (mode === "full" ? s : { ...s, adoption: null, overview: false, verify: null });
const isEmpty = (s: SetupScope): boolean => !s.install && !s.update && !s.config && !s.adoption && !s.overview && !s.verify;

// ---- planning (read-only; fetches the remote, the only network call) ---------------------------------------------------------------------------------------

export interface Built {
  mode: SetupMode; target: string; remote: string; baseSha: string; fetched: boolean; blockers: string[];
  a: Assessment | null; policy: PolicyReport; scope: SetupScope; empty: boolean;
  /** The id the developer types to approve: the repository scope id, with the bundled launcher package (id, version, sha-256) mixed in when the launcher is part of setup (Beta.15). */
  id: string;
  /** The repository-only scope id: what finish and resume compare, so declining the launcher or a plugin update never invalidates a prepared setup. */
  repoId: string;
  /** The provider hosting the remote and how people name it in messages (Beta.12). */
  provider: ProviderId; noun: string;
  openPr?: { number: number; url?: string; state: string };
}

const NO_SCOPE: SetupScope = { install: false, update: false, config: false, adoption: null, overview: false, verify: null, pinned: PINNED_BLUEPRINT };

export function build(store: Store, mode: SetupMode): Built {
  const root = store.ctx.repoRoot;
  const t = peekTarget(store);
  const blank: Built = { mode, target: t?.target ?? "(unknown)", remote: t?.remote ?? "", baseSha: "", fetched: false, blockers: [], a: null, policy: { ok: false, featurePrefix: "feature/", problems: [] }, scope: NO_SCOPE, id: "", repoId: "", empty: false, provider: "unknown", noun: "the Git host" };
  if (!t) return { ...blank, blockers: ["no remote or target branch to check; connect a remote first"] };
  const f = fetchRemote(root, t.remote);
  const sha = revParse(root, t.target);
  if (!sha) return { ...blank, blockers: [`target ${t.target} does not resolve`] };
  const policy = judge(filesAtRef(root, t.target));
  const repoMeta = store.read().repo;
  const connected = repoMeta?.drift ? undefined : repoMeta?.provider;                                  // a connected repository keeps the provider it was connected with; a re-pointed remote is judged as it is now
  const hosting = { id: connected && connected !== "unknown" ? connected : detectHosting(store, t.remote).id };
  const a = assessCommitted(committedAt(root, t.target), sha, hosting.id);
  const scope = restrict(a.scope, mode);
  const b: Built = { ...blank, provider: hosting.id, noun: nounFor(hosting.id), baseSha: sha, fetched: f.ok, a, policy, scope, id: approvalIdFor(scopeId(scope)), repoId: scopeId(scope), empty: isEmpty(scope) };
  if (repoMeta?.drift) b.blockers.push(driftMessage(repoMeta)!);
  if (!f.ok) b.blockers.push(`cannot verify the remote (${f.err}); the policy is not treated as landed`);
  if (a.installed && a.configProblem) b.blockers.push(`${a.configProblem}; fix it yourself, ESSPI will not rewrite a malformed config`);
  const rec = store.read().setup;
  if (rec?.pr) {
    const meta = store.read().repo; const prov = providerOf(meta); const ref = meta ? repoRef(meta) : null;
    const g = prov && ref ? prov.getPr(ref, rec.pr.number) : null;
    if (g?.ok && g.data) b.openPr = { number: rec.pr.number, url: rec.pr.url, state: g.data.state ?? "UNKNOWN" };
  }
  return b;
}

export interface LandingPlan {
  kind: "ready" | "needs-change" | "install-first" | "blocked";
  target: string; baseSha: string;
  policy: PolicyReport;
  needsInstall: boolean; needsUpgrade: boolean; needsConfig: boolean;
  noun: string;                                 // the host's name for messages ("GitHub" / "Bitbucket")
  id: string;                                   // 8 hex characters; the developer types it to approve exactly this proposal
  steps: string[]; blockers: string[];
  openPr?: { number: number; url?: string; state: string };
}

/** The policy-only view (install / pinned update / git.landing). `install-first` no longer exists: a missing Blueprint is installed by the same approved setup. */
export function planLanding(store: Store): LandingPlan {
  const b = build(store, "landing");
  const base = { target: b.target, baseSha: b.baseSha, policy: b.policy, needsInstall: b.scope.install, needsUpgrade: b.scope.update, needsConfig: b.scope.config, id: "", steps: [] as string[], blockers: b.blockers, openPr: b.openPr, noun: b.noun };
  if (!b.a || !b.fetched || b.blockers.length) return { ...base, kind: "blocked" };
  if (b.empty) return { ...base, kind: "ready" };
  const steps = [...describeScope(b.scope, b.a), `Do it on a dedicated branch (${SETUP_BRANCH}) in its own worktree, started from the committed ${b.target} (${b.baseSha.slice(0, 8)}); push only that branch and open ONE pull request. Nothing is pushed to ${b.target}. You merge the PR in ${b.noun}.`];
  return { ...base, kind: "needs-change", id: b.id, steps };
}

export function formatLanding(p: LandingPlan): string {
  const L: string[] = [`Blueprint pull-request landing (Team Mode standard, needs AI Blueprint >= ${MIN_BLUEPRINT}): ${p.kind === "ready" ? "READY" : p.kind === "needs-change" ? "NOT READY" : p.kind.toUpperCase()}`];
  L.push(`  baseline ${p.target}${p.baseSha ? ` (${p.baseSha.slice(0, 8)})` : ""}: Blueprint ${p.needsInstall ? "not installed" : p.policy.version ?? "version unknown"}, git.landing ${p.policy.landing ?? "not set"}`);
  if (p.kind === "ready") L.push("  The required policy is landed on the baseline every team starts from.");
  if (p.kind !== "ready") for (const x of p.policy.problems) L.push(`  - ${x}`);
  if (p.openPr) L.push(`  Setup PR #${p.openPr.number} is ${p.openPr.state}${p.openPr.url ? ` (${p.openPr.url})` : ""}${p.openPr.state === "OPEN" ? `: merge it in ${p.noun}, then run setup again.` : "."}`);
  if (p.kind === "needs-change") L.push("  Proposed change (needs your approval):", ...p.steps.map((s) => `    * ${s}`), `  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve ${p.id}`);
  for (const x of p.blockers) L.push(`  ! ${x}`);
  return L.join("\n");
}

/** Blockers that stop `setup-check --apply` from reporting READY. */
export const landingBlockers = (p: LandingPlan): string[] =>
  p.kind === "ready" ? [] : [`Blueprint pull-request landing is not landed on ${p.target}${p.openPr?.state === "OPEN" ? ` (setup PR #${p.openPr.number} still open)` : ""}`];

// ---- the full readiness view -------------------------------------------------------------------------------------------------------------------------------

/** `optional`: nothing REQUIRED is missing, but setup has something it can still propose (today: CI for the existing Verify command). It never changes the readiness: the project is READY (with a warning) whether or not it is approved. */
export interface SetupPlan { built: Built; state: Readiness; steps: string[]; requiredMissing: string[]; warnings: string[]; record?: SetupLanding; optional: string[] }

const STATE_TEXT: Record<Readiness, string> = {
  ready: "READY", warning: "READY (with warnings)", "setup-required": "SETUP REQUIRED (setup is in progress)", "awaiting-approval": `${AWAITING_DETAILED} (Setup Approval)`,
  "awaiting-merge": "AWAITING PR MERGE", blocked: "BLOCKED",
};

export function planSetup(store: Store): SetupPlan {
  const built = build(store, "full");
  const rec = store.read().setup?.flow === "consolidated" ? store.read().setup : undefined;
  const items = built.a?.items ?? [];
  const requiredMissing = items.filter((i) => i.level === "required" && !i.ok).map((i) => `${i.label}: ${i.detail}`);
  const warnings = items.filter((i) => i.level === "warning" && (!i.ok || i.key === "roadmap")).map((i) => `${i.label}: ${i.detail}`);
  let state: Readiness;
  if (built.blockers.length || !built.a) state = "blocked";
  else if (!requiredMissing.length) state = warnings.length ? "warning" : "ready";
  else if (rec?.phase === "published" && built.openPr?.state !== "CLOSED") state = "awaiting-merge";
  else if (rec?.phase === "prepared") state = "setup-required";
  else state = "awaiting-approval";
  const steps = built.a && requiredMissing.length ? [...describeScope(built.scope, built.a), `Everything lands in ONE pull request from ${SETUP_BRANCH}, started from the committed ${built.target} (${built.baseSha.slice(0, 8)}). Nothing is pushed to ${built.target}; you merge the PR in ${built.noun}.`] : [];
  const optional = built.a && !built.blockers.length && !requiredMissing.length && !built.empty && !(rec?.phase === "published" && built.openPr?.state === "OPEN")
    ? [...describeScope(built.scope, built.a), `Optional: nothing else is required and teams can start without it. It lands in ONE pull request from ${SETUP_BRANCH}, started from the committed ${built.target} (${built.baseSha.slice(0, 8)}); nothing is pushed to ${built.target} and you merge the PR in ${built.noun}. If you decline, missing CI stays a warning.`] : [];
  return { built, state, steps, requiredMissing, warnings, record: rec, optional };
}

export function formatSetupPlan(p: SetupPlan): string {
  const b = p.built;
  const L: string[] = [`ESSPI Team Mode readiness: ${STATE_TEXT[p.state]}`, `  committed target ${b.target}${b.baseSha ? ` (${b.baseSha.slice(0, 8)})` : ""}`];
  for (const i of b.a?.items ?? []) L.push(`  ${i.ok ? "ok  " : i.level === "required" ? "NEED" : "warn"} ${i.label}: ${i.detail}`);
  if (b.openPr) L.push(`  Setup PR #${b.openPr.number} is ${b.openPr.state}${b.openPr.url ? ` (${b.openPr.url})` : ""}${b.openPr.state === "OPEN" ? `: merge it in ${b.noun}; ESSPI cleans up after ${b.noun} confirms the merge.` : "."}`);
  if (p.state === "setup-required" && p.record) L.push(`  Setup is prepared in ${p.record.worktree}. Finish the remaining steps there, then run: esspi setup-finish`);
  if (p.optional.length) L.push("  Proposed (optional, needs your approval; you may decline and keep working):", ...p.optional.map((s) => `    * ${s}`), `  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve ${b.id}`);
  if (p.state === "awaiting-approval") L.push("  Proposed setup (needs your approval):", ...p.steps.map((s) => `    * ${s}`), `  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve ${b.id}`);
  for (const x of b.blockers) L.push(`  ! ${x}`);
  return L.join("\n");
}

/**
 * Genuine problems: something is wrong and the developer has to fix it (no authentication, an unreadable remote, a malformed Blueprint config ...). Warnings (no CI, no roadmap,
 * old-but-compatible Blueprint) and the normal WAITING states (see `setupWaiting`) are never blockers: a proposal that awaits the developer's approval is not an error.
 */
export const setupBlockers = (p: SetupPlan): string[] => (p.state === "blocked" ? [`Team Mode setup is blocked: ${p.requiredMissing.slice(0, 3).join("; ") || p.built.blockers.join("; ") || "the repository could not be assessed"}`] : []);

/** True only when Team Mode may start teams (required items satisfied). `setup-check` exit code 0 does NOT mean this: read the state line, or use this. */
export const setupReady = (p: SetupPlan): boolean => p.state === "ready" || p.state === "warning";

/**
 * A normal waiting state: nothing is wrong, somebody (the developer, or a merge) has to act next. It stops `setup-check --apply` from saving, exactly like a blocker, but it
 * is reported as WAITING (exit code 5 for --apply, 0 for the plain check) and never as an error.
 */
export function setupWaiting(p: SetupPlan): { state: "awaiting-approval" | "awaiting-merge" | "setup-required"; message: string } | null {
  if (p.state === "awaiting-approval") return { state: p.state, message: `${AWAITING_DETAILED}: Setup Approval. Type /esspi-ai-dev:setup approve ${p.built.id} to approve exactly the proposal above` };
  if (p.state === "awaiting-merge") return { state: p.state, message: `setup is waiting for its pull request to be merged in ${p.built.noun}${p.built.openPr?.url ? ` (${p.built.openPr.url})` : ""}` };
  if (p.state === "setup-required") return { state: p.state, message: `setup is in progress${p.record?.worktree ? ` in ${p.record.worktree}` : ""}: finish the remaining steps there, then run esspi setup-finish` };
  return null;
}

// ---- prepare ----------------------------------------------------------------------------------------------------------------------------------------------

export interface PrepareResult { resumed: boolean; worktree: string; branch: string; baseSha: string; id: string; scope: SetupScope; done: boolean; steps: string[]; brief: string;
  /** What happened to the ESSPI Launcher under the same approval (installed, already current, kept, or why not and what to do by hand). Absent on a resumed run. */
  launcher?: string }

function lockedSetup<T>(store: Store, fn: () => T): T {
  try { return withLock(store.lockPath("setup"), fn, { timeoutMs: Number(process.env.ESSPI_SETUP_LOCK_WAIT_MS) || 30_000, leaseMs: 120_000 }); }
  catch (e) { if (e instanceof LockBusyError) throw new EsspiError("SETUP_BUSY", "Another setup run is working right now. ESSPI runs one setup at a time; wait for it (check: /esspi-ai-dev:setup) and run this again."); throw e; }
}

const approvalHint = (id: string, why: string): string => `Type: /esspi-ai-dev:setup approve ${id}   (${why})`;
function needApproval(store: Store, id: string, what: string): void {
  try { consumeAuthorization(store, "setup-apply", "*", [`hash:${id}`]); }
  catch (e) { throw new EsspiError("NEEDS_YOUR_REQUEST", `${what} needs YOUR request naming this exact proposal. ${approvalHint(id, (e as Error).message.split(":")[0] ?? "no request recorded")}`); }
}

function isOurs(store: Store, root: string, wt: string): boolean {
  return git(root, ["worktree", "list", "--porcelain"]).out.split("\n").some((l) => l === `worktree ${wt}`) && existsSync(wt);
}

/** Create the worktree, or reuse the ESSPI-owned one of a prepared setup. A leftover branch that holds work ESSPI has no record of is never touched. */
function ensureWorktree(store: Store, plan: Built, rec: SetupLanding | undefined): { wt: string; reused: boolean; refreshed?: boolean } {
  const root = store.ctx.repoRoot; const wt = setupWorktree(store);
  excludeLocally(root, [".claude/worktrees/"]);                                    // the setup worktree must never make the developer's checkout look dirty
  const prepared = rec?.flow === "consolidated" && rec.phase === "prepared" && rec.worktree === wt;
  // A worktree created now starts from the committed target as it is NOW, so the recorded base must say so (a prepared record may carry an older one, for example after the developer removed the worktree).
  const rebase = (): void => { store.mutate((st) => { if (st.setup) st.setup.baseSha = plan.baseSha; }); };
  if (isOurs(store, root, wt)) {
    if (prepared) {
      // The committed target moved since this setup was prepared (for example a pull request was merged, or a version file was pushed). A worktree that is clean and holds NOTHING of its own is
      // only behind: bring it to the new base, so the Setup Agent sees what is committed now. (Found live: the agent kept working on the old tree and could not fast-forward it, the guard
      // rightly refuses agent-run merges.) A worktree with any work in it is left alone; finish rebases it onto the moved target.
      const head = revParse(wt, "HEAD");
      if (head && head !== plan.baseSha && isClean(wt) && isAncestor(root, head, plan.target) && !isAncestor(root, plan.target, head)) {
        gitOk(wt, ["merge", "--ff-only", "--quiet", plan.target], 120_000);
        store.mutate((st) => { if (st.setup) st.setup.baseSha = plan.baseSha; });
        store.event("setup-worktree-refreshed", { from: head.slice(0, 8), to: plan.baseSha.slice(0, 8) });
        return { wt, reused: true, refreshed: true };
      }
      return { wt, reused: true };
    }
    throw new EsspiError("SETUP_BRANCH_EXISTS", `A previous setup attempt left ${wt}. ESSPI never overwrites a worktree that may hold unpublished work: inspect it, remove it yourself ("git worktree remove" / "git branch -D ${SETUP_BRANCH}") or merge/close its PR, then run setup again.`);
  }
  if (existsSync(wt)) throw new EsspiError("SETUP_BRANCH_EXISTS", `${wt} exists but is not a worktree of this repository; ESSPI will not overwrite it. Remove or move it, then run setup again.`);
  const tip = revParse(root, `refs/heads/${SETUP_BRANCH}`);
  if (tip) {
    const unique = !isAncestor(root, tip, plan.target);                              // commits that exist nowhere else
    if (unique && !prepared) throw new EsspiError("SETUP_BRANCH_EXISTS", `The branch ${SETUP_BRANCH} already exists with commits ESSPI did not record. ESSPI never overwrites it: inspect it, remove it yourself ("git branch -D ${SETUP_BRANCH}") or merge/close its PR, then run setup again.`);
    if (!unique) { gitOk(root, ["branch", "-f", SETUP_BRANCH, plan.target]); rebase(); }   // it holds nothing of its own: start it from the committed target
    gitOk(root, ["worktree", "add", "--quiet", wt, SETUP_BRANCH], 120_000);
    return { wt, reused: true };
  }
  gitOk(root, ["worktree", "add", "--quiet", "-b", SETUP_BRANCH, wt, plan.target], 120_000);
  rebase();
  return { wt, reused: false };
}

const tail = (o: { err: string; out: string }): string => redact((o.err || o.out).trim().split("\n").slice(-8).join("\n"));
const installedIn = (wt: string): boolean => existsSync(join(wt, CONFIG_PATH)) || existsSync(join(wt, MANIFEST_PATH)) || existsSync(join(wt, ".claude", "skills", "feature"));

/** Run the deterministic part inside the setup worktree. Every step checks the worktree first, so a rerun after an interruption does only what is still missing. */
function deterministicSteps(wt: string, scope: SetupScope, done: string[]): void {
  if (scope.install && !installedIn(wt)) {
    // The installer refuses an existing AGENTS.md (it would need --force, which replaces it). Set it aside, install, and put the developer's own file back byte for byte.
    const agents = join(wt, "AGENTS.md"); const keep = existsSync(agents) ? readFileSync(agents) : null;
    if (keep) rmSync(agents);
    try {
      const r = run("npx", ["--yes", `create-ai-blueprint@${PINNED_BLUEPRINT}`, "--yes", "--claude"], { cwd: wt, timeoutMs: 300_000 });
      if (r.code !== 0) throw new EsspiError("INSTALL_FAILED", `The pinned Blueprint install (${PINNED_BLUEPRINT}) failed; nothing was committed or pushed. The worktree ${wt} was kept; run setup again to resume.\n${tail(r)}`);
    } finally { if (keep) writeFileSync(agents, keep); }
    done.push(`installed AI Blueprint ${PINNED_BLUEPRINT} (Claude adapter only)${keep ? "; your AGENTS.md was kept as it was" : ""}`);
  }
  if (scope.update && !scope.install && !versionOk(judge(filesInDir(wt)).version)) {
    const r = run("npx", ["--yes", `create-ai-blueprint@${PINNED_BLUEPRINT}`, "update", "--yes"], { cwd: wt, timeoutMs: 300_000 });
    if (r.code !== 0) throw new EsspiError("UPGRADE_FAILED", `The pinned Blueprint update (${PINNED_BLUEPRINT}) failed; nothing was committed or pushed. The worktree ${wt} was kept for inspection; run setup again to resume.\n${tail(r)}`);
    done.push(`upgraded AI Blueprint to the pinned ${PINNED_BLUEPRINT}`);
  }
  if (scope.config || scope.install) {
    const cfgFile = join(wt, CONFIG_PATH);
    const merged = mergeLanding(existsSync(cfgFile) ? readFileSync(cfgFile, "utf8") : null);
    if (merged.changed) { atomicWrite(cfgFile, merged.text); done.push(`set git.landing to "pull-request" in ${CONFIG_PATH}`); }
  }
}

/** ESSPI's own Bitbucket CI skill, next to the engine inside the plugin (so it is found wherever the plugin is installed). Read by the Setup Agent; never run as a command. */
export const BITBUCKET_CI_SKILL = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills", "bitbucket-ci", "SKILL.md");

export function buildBrief(a: Assessment, scope: SetupScope, wt: string, done: string[]): string {
  const L: string[] = [`SETUP BRIEF (printed by ESSPI; this is the only information you need; do not ask the developer for anything it already answers)`, `Work ONLY in: ${wt}   (branch ${SETUP_BRANCH}; never the main checkout, never another team's worktree)`];
  L.push(`Already done by ESSPI: ${done.length ? done.join("; ") : "nothing to do deterministically (resuming)"}.`);
  L.push("", `Project facts, read from the committed ${a.target}:`);
  L.push(`  name: ${a.project.name ?? "(none)"}${a.project.description ? ` | description: ${a.project.description}` : ""}`, `  stack: ${a.project.stack.join(", ") || "unknown"} | source files: ${a.sourceFiles} (${a.existingCode ? "existing project" : "new/empty project"})`);
  L.push(`  scripts: ${a.project.scripts.join(", ") || "none"} | CI: ${a.verify.ci ? "yes" : "no"} | Verify: ${a.verify.command ?? "none"}`);
  L.push(`  developer's own files that MUST be preserved: ${[a.hasAgents ? "AGENTS.md" : "", a.hasClaude ? "CLAUDE.md" : "", a.hasReadme ? "README" : "", "coding standards, configs, workflows"].filter(Boolean).join(", ")}`);
  L.push("", "Do ONLY the steps below that are listed, in order, by reading the matching skill file in the worktree and following it exactly as if the developer had typed the command (skills are not callable as tools):");
  let n = 1;
  if (scope.adoption === "adopt") L.push(`  ${n++}. /adopt (.claude/skills/adopt/SKILL.md). Answer what the code answers. Pre-answers: visibility = commit the Blueprint files (option 1, required by ESSPI team mode); the current stack is intentional (mark it \`> TODO (confirm)\`). Do NOT ask for a roadmap or future features. Ask the developer only for what cannot be determined (the project's purpose if the README does not say, the few intent questions /adopt itself requires). Never invent intent.`);
  if (scope.adoption === "onboard") L.push(`  ${n++}. /onboard (.claude/skills/onboard/SKILL.md) for this fresh project. Pre-answers: visibility = commit the Blueprint files (option 1, required by ESSPI team mode); use the name, description and scripts above; mark anything unknown \`> TODO (confirm)\`. Do NOT ask for a roadmap or future features. Ask the developer only for what cannot be determined.`);
  if (scope.overview) L.push(`  ${n++}. /overview (.claude/skills/overview/SKILL.md), only if the plans are real. If they are still placeholders, skip it and say so. Never write roadmap items to make a check pass.`);
  if (scope.verify === "ci" && a.verify.command) L.push(`  ${n++}. /ci (.claude/skills/ci/SKILL.md), ONLY to add the missing CI: the project already has a Verify command (${a.verify.command}). Reuse it exactly; do not change it or AGENTS.md's Verify line; the workflow must run that command. Never overwrite an existing workflow. If you cannot propose CI safely, say so and change nothing: a missing workflow is only a warning.`);
  else if (scope.verify === "ci") L.push(`  ${n++}. /ci (.claude/skills/ci/SKILL.md): reuse the checks the project has (${a.verify.candidates.join(", ") || "none found"}); one Verify command in AGENTS.md. If /ci finds no meaningful check, use the exception route below.`);
  if (scope.verify === "pipelines" && a.verify.command) L.push(`  ${n++}. Bitbucket CI, ONLY to add the missing pipeline: read ESSPI's skill file ${BITBUCKET_CI_SKILL} with the Read tool (it is not a Blueprint skill and not callable as a tool) and follow it exactly. Do NOT run Blueprint's /ci (it only generates GitHub Actions). The project already has a Verify command (${a.verify.command}): reuse it exactly, do not change it or AGENTS.md's Verify line; the pipeline must run that command. ${PIPELINES_PATH} does not exist: propose one as the skill describes, only if the runtime and version can be determined; otherwise say so and change nothing (a missing pipeline is only a warning). Create no other CI file.`);
  else if (scope.verify === "pipelines") L.push(`  ${n++}. Bitbucket CI: read ESSPI's skill file ${BITBUCKET_CI_SKILL} with the Read tool (it is not a Blueprint skill and not callable as a tool) and follow it exactly. It is the Bitbucket counterpart of /ci. Do NOT run Blueprint's /ci (it only generates GitHub Actions). Reuse the checks the project has (${a.verify.candidates.join(", ") || "none found"}) for ONE Verify command in AGENTS.md. ${a.verify.ci ? `${PIPELINES_PATH} already exists: it must stay byte for byte unchanged.` : `${PIPELINES_PATH} does not exist: propose one as the skill describes, only if the runtime and version can be determined.`} Create no other CI file. If there is no meaningful check, use the exception route below.`);
  if (scope.verify === "exception" || ((scope.verify === "ci" || scope.verify === "pipelines") && !a.verify.command)) L.push(`  ${n++}. If there is NO meaningful automated check, ask the developer once for a one-sentence reason and run:  esspi setup-exception "<reason>"  (writes ${ESSPI_CONFIG_PATH}). Do not invent a test suite.`);
  if (n === 1) L.push("  (no agent steps: everything is deterministic)");
  L.push("", "Rules: preserve existing CLAUDE.md/AGENTS.md/standards/configs (add, never delete or rewrite wholesale); never run git commit/push or open a PR (esspi does); never use --force or @latest; never touch the developer's global settings. A missing CI workflow or pipeline is only a warning.", `When finished run:  esspi setup-finish   (it validates, commits, pushes only ${SETUP_BRANCH} and opens ONE pull request).`);
  return L.join("\n");
}

export function prepareSetup(store: Store, mode: SetupMode = "full"): PrepareResult {
  return lockedSetup(store, () => prepareLocked(store, mode));
}

function prepareLocked(store: Store, mode: SetupMode): PrepareResult {
  let plan = build(store, mode);
  let rec = store.read().setup;
  if (rec?.flow === "consolidated" && (rec.phase === "published" || rec.phase === "merged")) {
    cleanupSetupLocked(store);                                                              // a merged PR may only need its leftovers removed; then a new run is possible
    rec = store.read().setup; plan = build(store, mode);
    if (rec?.flow === "consolidated" && rec.phase === "published" && plan.openPr?.state !== "OPEN")
      throw new EsspiError("SETUP_PR_PENDING", `The setup PR #${rec.pr?.number ?? "?"} is ${plan.openPr?.state ?? "UNKNOWN"}, not merged into ${plan.target}. Its branch and worktree are kept untouched. Reopen or merge the PR, or remove ${rec.worktree} and ${SETUP_BRANCH} yourself, then run setup again.`);
  }
  if (!plan.a || plan.blockers.length) throw new EsspiError("CANNOT_APPLY", `Cannot prepare the setup change: ${plan.blockers.join("; ") || "target unknown"}`);
  if (plan.empty) throw new EsspiError("NOTHING_TO_DO", "The committed baseline already carries everything setup needs; nothing to change.");
  if (plan.openPr?.state === "OPEN") throw new EsspiError("PR_EXISTS", `Setup PR #${plan.openPr.number} is already open${plan.openPr.url ? ` (${plan.openPr.url})` : ""}. Merge it in the Git host; no second PR is created.`);
  const live = rec?.flow === "consolidated" && rec.phase === "prepared" ? rec : undefined;
  let approvedNow = false;                                                              // true only when THIS run used up a typed approval (a resumed run uses none)
  if (live) {
    if (live.approvedId !== plan.repoId) { needApproval(store, plan.id, `The scope of the setup changed since you approved ${live.approvedId} (the committed ${plan.target} is different now), so it`); approvedNow = true; }
  } else { needApproval(store, plan.id, "This publishes a setup branch and pull request, so it"); approvedNow = true; }
  // The launcher is part of the SAME approval (its package is mixed into the id). It is installed right after the approval is used, before the repository work, so a launcher problem can never
  // block the setup pull request and a repository problem can never lose the install. installApproved never throws and never installs a package the approval did not name.
  const launcher = approvedNow ? installApproved(store.ctx.repoRoot, plan.repoId, plan.id) : undefined;
  if (launcher) store.event("setup-launcher", { action: launcher.assessment.action, ok: launcher.outcome.ok, attempted: launcher.outcome.attempted, installed: launcher.outcome.installed });
  const meta = connectRepo(store);
  assertRemoteWorkAllowed(store, meta);                                                 // a re-pointed remote is revalidated first (setup-check --apply), never published to
  const prov = providerOf(meta); const ref = repoRef(meta);
  if (!prov || !ref) throw new EsspiError("NO_PROVIDER", `${blockedMessage(store, meta) ?? "The setup pull request cannot be opened for this host."} The setup pull request cannot be opened.`);
  const auth = prov.authStatus(ref.host, ref);
  if (!auth.ok) throw new EsspiError("AUTH", auth.detail);

  const wt = setupWorktree(store);
  store.mutate((s) => {                                                              // record BEFORE creating anything: an interruption can then always be resumed
    s.setup = { ...(live ?? {}), hash: plan.repoId, branch: SETUP_BRANCH, worktree: wt, baseSha: live?.baseSha ?? plan.baseSha, preparedAt: live?.preparedAt ?? now(), flow: "consolidated", phase: "prepared", approvedId: plan.repoId, scope: plan.scope, target: plan.target, mode };
  });
  const { wt: dir, reused, refreshed } = ensureWorktree(store, plan, live);
  const done: string[] = [];
  if (refreshed) done.push(`brought the setup worktree up to the committed ${plan.target} (${plan.baseSha.slice(0, 8)}), which had moved since it was prepared; it held no work of its own`);
  deterministicSteps(dir, plan.scope, done);
  store.event("setup-prepared", { id: plan.id, resumed: reused, mode });
  const agentSteps = Boolean(plan.scope.adoption || plan.scope.overview || plan.scope.verify);
  return { resumed: reused, worktree: dir, branch: SETUP_BRANCH, baseSha: plan.baseSha, id: plan.id, scope: plan.scope, done: !agentSteps, steps: describeScope(plan.scope, plan.a), brief: mode === "full" ? buildBrief(plan.a, plan.scope, dir, done) : "", launcher: launcher?.text };
}

/** The Setup Agent records the one documented exception through this (never by hand-editing JSON). */
export function recordVerifyException(store: Store, reason: string): string {
  return lockedSetup(store, () => {
    const rec = store.read().setup;
    if (rec?.flow !== "consolidated" || rec.phase !== "prepared" || !existsSync(rec.worktree)) throw new EsspiError("NO_SETUP", "No prepared setup worktree. Run /esspi-ai-dev:setup first.");
    const r = reason.trim();
    if (r.length < 8) throw new EsspiError("BAD_ARGS", 'esspi setup-exception "<one sentence: why this project has no automated check>"');
    const file = join(rec.worktree, ESSPI_CONFIG_PATH);
    let cur: Record<string, unknown> = { version: 1 };
    if (existsSync(file)) { try { const j = JSON.parse(readFileSync(file, "utf8")); if (j && typeof j === "object" && !Array.isArray(j)) cur = j; } catch { throw new EsspiError("BAD_CONFIG", `${ESSPI_CONFIG_PATH} is not valid JSON; fix it first`); } }
    cur.version ??= 1; cur.verify = { ...((cur.verify as object | undefined) ?? {}), exception: r };
    atomicWrite(file, `${JSON.stringify(cur, null, 2)}\n`);
    return `Recorded the verification exception in ${ESSPI_CONFIG_PATH} (in the setup worktree; it lands with the setup PR).`;
  });
}

// ---- finish -----------------------------------------------------------------------------------------------------------------------------------------------

export interface FinishResult { branch: string; pr: { number: number; url: string }; created: boolean; changed: string[]; upgraded: boolean; warnings: string[]; already: boolean; rebased: boolean }

const norm = (t: string): string[] => t.split("\n").map((l) => l.trim()).filter(Boolean);
function guardOwnFiles(wt: string, base: string): { block: string[]; warn: string[] } {
  const block: string[] = []; const warn: string[] = [];
  const ns = git(wt, ["diff", "--cached", "--name-status", "--no-renames", base]).out.split("\n").filter(Boolean);
  for (const line of ns) {
    const [st, ...rest] = line.split("\t"); const path = rest.join("\t");
    if (MANAGED.some((re) => re.test(path))) continue;
    if (st === "D") { block.push(`${path} would be DELETED; it is yours and ESSPI never removes it`); continue; }
    if (st !== "M") continue;
    const old = git(wt, ["show", `${base}:${path}`]).out; const cur = existsSync(join(wt, path)) ? readFileSync(join(wt, path), "utf8") : "";
    const ol = norm(old); if (!ol.length) continue;
    if (!norm(cur).length) { block.push(`${path} would be emptied`); continue; }
    const have = new Map<string, number>(); for (const l of norm(cur)) have.set(l, (have.get(l) ?? 0) + 1);
    let lost = 0; for (const l of ol) { const n = have.get(l) ?? 0; if (n > 0) have.set(l, n - 1); else lost++; }
    if (lost / ol.length > 0.5) block.push(`${path} loses ${lost} of its ${ol.length} existing lines (more than half); setup must add to your file, not replace it`);
    else if (lost > 0) warn.push(`${path}: ${lost} existing line(s) were changed or removed; review them in the PR`);
  }
  return { block, warn };
}

/** An existing bitbucket-pipelines.yml is the developer's: setup may ADD one (checked against pipelineProblems) but never change or delete it. */
export function guardPipelines(wt: string, base: string, changed: string[], provider?: ProviderId): string[] {
  if (!changed.includes(PIPELINES_PATH)) return [];
  if (provider !== "bitbucket-cloud") return [`${PIPELINES_PATH} belongs to Bitbucket; this repository is not hosted there`];
  if (git(wt, ["cat-file", "-e", `${base}:${PIPELINES_PATH}`]).code === 0) return [`${PIPELINES_PATH} already exists and is yours; setup never changes or deletes it (put suggestions in the report instead)`];
  const file = join(wt, PIPELINES_PATH);
  if (!existsSync(file)) return [];
  return pipelineProblems(readFileSync(file, "utf8"), redact);
}

function pinnedStatus(wt: string): { onboarding?: string; health?: string } | null {
  const r = run("npx", ["--yes", `create-ai-blueprint@${PINNED_BLUEPRINT}`, "status", "--json", "--target", wt], { cwd: wt, timeoutMs: 120_000 });
  if (r.code !== 0) return null;
  try { const j = JSON.parse(r.out) as { onboarding?: { state?: string }; health?: string }; return { onboarding: j.onboarding?.state, health: j.health }; } catch { return null; }
}

/** The recorded setup PR, fetched, judged by isForeignPr (setup-cleanup). Unreachable or unknown: not foreign. */
function recordedPrIsForeign(store: Store, rec: NonNullable<ReturnType<Store["read"]>["setup"]>): boolean {
  if (!rec.pr) return false;
  const meta = store.read().repo; const prov = providerOf(meta); const ref = meta ? repoRef(meta) : null;
  if (!meta || !prov || !ref) return false;
  const g = prov.getPr(ref, rec.pr.number);
  return Boolean(g.ok && g.data && isForeignPr(rec, g.data));
}

export function finishSetup(store: Store): FinishResult { return lockedSetup(store, () => finishLocked(store)); }

function finishLocked(store: Store): FinishResult {
  const rec = store.read().setup;
  if (rec?.flow !== "consolidated") throw new EsspiError("NO_SETUP", "No prepared setup. Run /esspi-ai-dev:setup (it proposes the change and waits for your approval).");
  const root = store.ctx.repoRoot; const wt = rec.worktree; const mode: SetupMode = rec.mode ?? "full";
  if ((rec.phase === "published" || rec.phase === "merged") && rec.pr && recordedPrIsForeign(store, rec)) {
    // Found live (Bitbucket, Beta.12 test): an EARLIER, already merged setup PR from the same branch name was recorded as this setup's PR, so no PR was ever opened for the pushed commit. Start the publish step again; it pushes this branch only and opens the real PR.
    store.event("setup-pr-foreign", { pr: rec.pr.number });
    store.mutate((s) => { if (s.setup) { s.setup.phase = "prepared"; delete s.setup.pr; delete s.setup.publishedAt; delete s.setup.mergedAt; s.setup.note = undefined; } });
    return finishLocked(store);
  }
  if (rec.phase === "published" && rec.pr) return { branch: rec.branch, pr: rec.pr, created: false, changed: [], upgraded: false, warnings: [], already: true, rebased: false };
  if (rec.phase !== "prepared") throw new EsspiError("NO_SETUP", `The setup is already ${rec.phase}; run /esspi-ai-dev:setup to see where it stands.`);
  if (!existsSync(wt)) throw new EsspiError("WORKTREE_MISSING", `The setup worktree ${wt} is gone. Run /esspi-ai-dev:setup to prepare it again; the branch ${SETUP_BRANCH} (if it exists) is kept.`);
  const meta = connectRepo(store); assertRemoteWorkAllowed(store, meta); const prov = providerOf(meta); const ref = repoRef(meta);
  if (!prov || !ref) throw new EsspiError("NO_PROVIDER", `${blockedMessage(store, meta) ?? "The setup pull request cannot be opened for this host."} The setup pull request cannot be opened.`);
  const auth = prov.authStatus(ref.host, ref); if (!auth.ok) throw new EsspiError("AUTH", auth.detail);

  // 1. Revalidate against the committed target as it is NOW. Same scope: carry on from the new base. Different scope: the developer must approve the new proposal.
  const plan = build(store, mode);
  if (!plan.a || plan.blockers.length) throw new EsspiError("CANNOT_APPLY", `Cannot finish the setup: ${plan.blockers.join("; ") || "target unknown"}`);
  if (plan.repoId !== rec.approvedId) {
    needApproval(store, plan.id, `The committed ${plan.target} changed what setup has to do (approved ${rec.approvedId}, now ${plan.repoId}), so finishing it`);
    store.mutate((s) => { if (s.setup) { s.setup.approvedId = plan.repoId; s.setup.scope = plan.scope; s.setup.hash = plan.repoId; } });
  }

  // 2. Allow-list and the developer's own files.
  gitOk(wt, ["add", "-A"]);
  const changed = git(wt, ["diff", "--cached", "--name-only", rec.baseSha]).out.split("\n").map((x) => x.trim()).filter(Boolean);
  const allowed = allowedFor(meta.provider);
  const stray = changed.filter((f) => !allowed.some((re) => re.test(f)));
  if (stray.length) throw new EsspiError("UNEXPECTED_CHANGES", `The setup change touched files outside what Blueprint and this setup may change (${stray.slice(0, 5).join(", ")}). Nothing was committed or pushed. The worktree ${wt} was kept for inspection; remove those files and run esspi setup-finish again.`);
  if (!changed.length) throw new EsspiError("NO_CHANGE", rec.scope?.verify && !rec.scope.install && !rec.scope.update && !rec.scope.config && !rec.scope.adoption && !rec.scope.overview
    ? "The setup produced no change: no CI was proposed (the agent could not determine a safe one). Nothing is wrong: missing CI is only a warning and teams can start. Nothing was committed or pushed."
    : "The setup produced no change.");
  const pipe = guardPipelines(wt, rec.baseSha, changed, meta.provider);
  if (pipe.length) throw new EsspiError("PIPELINES", `The proposed Bitbucket Pipelines change is not acceptable: ${pipe.join("; ")}. Nothing was committed or pushed. The worktree ${wt} was kept; fix ${PIPELINES_PATH} (or remove it, a missing pipeline is only a warning) and run esspi setup-finish again.`);
  const own = guardOwnFiles(wt, rec.baseSha);
  if (own.block.length) throw new EsspiError("OWN_FILES", `Setup must preserve your own files. ${own.block.join("; ")}. Nothing was committed or pushed. The worktree ${wt} was kept; restore them (for example: git -C "${wt}" checkout ${rec.baseSha} -- <file>) and run esspi setup-finish again.`);

  // 3. Judge the result exactly as a team's worktree would see it (the staged tree), plus Blueprint's own pinned status when it is available.
  const warnings = [...own.warn];
  const tree = gitOk(wt, ["write-tree"]);
  const fin = assessCommitted(committedAt(wt, tree), tree, meta.provider);
  const ciOnly = Boolean(rec.scope?.verify) && !rec.scope!.install && !rec.scope!.update && !rec.scope!.config && !rec.scope!.adoption && !rec.scope!.overview;
  if (ciOnly && plan.a.verify.command && fin.verify.command !== plan.a.verify.command)
    throw new EsspiError("VERIFY_CHANGED", `Setup was only to add the missing CI for your existing Verify command (${plan.a.verify.command}), but the Verify command in AGENTS.md is now ${fin.verify.command ? `"${fin.verify.command}"` : "gone"}. Nothing was committed or pushed. The worktree ${wt} was kept; restore the Verify line (git -C "${wt}" checkout ${rec.baseSha} -- AGENTS.md) and run esspi setup-finish again.`);
  const pol = judge({ config: committedAt(wt, tree).read(CONFIG_PATH), manifest: committedAt(wt, tree).read(MANIFEST_PATH), buildPlan: null });
  // The approved plan (and the agent's brief) say the overview step is skipped with a note while the plans are still Blueprint's template. Finish keeps that promise: it does not block the rest of the approved scope on a step nobody can do
  // yet, and says so in the pull request. Only the overview, only when it was in the approved scope, only while project-plan.md is provably a placeholder; every other required item still blocks.
  const deferOverview = mode === "full" && Boolean(rec.scope?.overview) && projectPlanIsPlaceholder(committedAt(wt, tree).read(PROJECT_PLAN_PATH));
  const required = mode === "landing" ? [] : fin.items.filter((i) => i.level === "required" && !i.ok);
  const deferred = deferOverview ? required.filter((i) => i.key === "overview") : [];
  for (const d of deferred) warnings.push(`${d.label}: not generated, because ${PROJECT_PLAN_PATH} is still Blueprint's template. Fill it in and run /overview; setup will propose it again (nothing was invented to make it pass)`);
  const missing = mode === "landing" ? pol.problems : required.filter((i) => !deferred.includes(i)).map((i) => `${i.label}: ${i.detail}`);
  if (mode === "full" && !missing.length) {
    const st = pinnedStatus(wt);
    if (!st) warnings.push(`the pinned Blueprint ${PINNED_BLUEPRINT} status cross-check could not run (offline?); readiness was judged from the files`);
    else if (st.onboarding === "needed") missing.push("Blueprint onboarding is not complete (its own status says so)");
  }
  if (missing.length) throw new EsspiError("SETUP_INCOMPLETE", `The setup is not complete yet. Still missing:\n${missing.map((m) => `  - ${m}`).join("\n")}\nNothing was committed or pushed. The worktree ${wt} was kept; finish these steps, then run esspi setup-finish again.`);
  for (const w of fin.items.filter((i) => i.level === "warning" && !i.ok)) warnings.push(`${w.label}: ${w.detail}`);

  // 4. One commit, then move it onto the target as it is now (the commit is local and unpublished, so this is safe), then push THIS branch only.
  const upgraded = Boolean(plan.scope.update || plan.scope.install);
  const msg = mode === "landing" ? `Set AI Blueprint git.landing to pull-request${upgraded ? ` and pin Blueprint ${PINNED_BLUEPRINT}` : ""} (ESSPI setup)` : `Set up AI Blueprint ${PINNED_BLUEPRINT} for ESSPI Team Mode (ESSPI setup)`;
  const staged = git(wt, ["diff", "--cached", "--quiet"]).code !== 0;
  if (staged) gitOk(wt, ["commit", "-q", "-m", msg]);
  let rebased = false;
  const cur = revParse(root, plan.target)!;
  if (cur !== rec.baseSha && !isAncestor(root, cur, "refs/heads/" + SETUP_BRANCH)) {
    const rb = git(wt, ["rebase", "--quiet", cur], 120_000);
    if (rb.code !== 0) { git(wt, ["rebase", "--abort"]); throw new EsspiError("REBASE_FAILED", `${plan.target} moved since setup was prepared and the setup commit does not apply on top of it cleanly. Nothing was pushed. The worktree ${wt} is unchanged; resolve it yourself or discard the branch and run setup again.`); }
    rebased = true;
    store.mutate((x) => { if (x.setup) x.setup.baseSha = cur; });
  }
  const head = gitOk(wt, ["rev-parse", "HEAD"]);
  const pushed = git(wt, ["push", "--set-upstream", meta.remote, `${SETUP_BRANCH}:${SETUP_BRANCH}`], 120_000);          // this branch only, never forced, never the target
  if (pushed.code !== 0) throw new EsspiError("PUSH_FAILED", `Push failed (nothing was force-pushed): ${redact(pushed.err.trim())}. The commit is on ${SETUP_BRANCH} in ${wt}; run esspi setup-finish again.`);
  const body = [
    "Prepared by ESSPI AI-Dev setup (one pull request for everything below).", "",
    ...describeScope(plan.scope, plan.a).map((s) => `- ${s}`),
    ...(warnings.length ? ["", "Warnings (not blocking):", ...warnings.map((w) => `- ${w}`)] : []), "",
    "Why: ESSPI Team Mode uses Blueprint's official parallel-development workflow, which needs a complete Blueprint setup with pull-request landing on the default branch before teams start.",
    `Merge with **squash merge**, as Blueprint requires for pull-request landing. ESSPI never merges; after ${nounFor(meta.provider)} confirms the merge into the target, it removes its own setup worktree and branch.`,
    ...(changed.includes(PIPELINES_PATH) ? ["", `Bitbucket Pipelines: ${PIPELINES_PATH} was added as a PROPOSAL. Review it like any code. Pipelines must be enabled by a person in Repository settings > Pipelines > Settings (ESSPI does not and cannot), build minutes depend on your plan, and requiring a green build before merge is a separate branch-restriction choice you make after the first run. ESSPI shows CI as unknown until a pipeline reports for the pull request.`] : []),
  ].join("\n");
  const existing = prov.findPrByBranch(ref, SETUP_BRANCH);
  if (!existing.ok) throw new EsspiError("PR_LOOKUP", `${existing.detail}. The branch was pushed; run esspi setup-finish again once ${nounFor(meta.provider)} is reachable.`);
  // Only an OPEN pull request (or one that already merged THIS head) is "ours". A closed or merged pull request from an earlier setup that used the same branch name is history, not this setup's pull request.
  const ours = existing.data && (existing.data.state === "OPEN" || sameSha(existing.data.headSha, head)) ? existing.data : null;
  let pr = ours ? { number: ours.number!, url: ours.url! } : null; let created = false;
  if (!pr) {
    const c = prov.createPr(ref, { head: SETUP_BRANCH, base: plan.target.slice(meta.remote.length + 1), title: msg, body });
    if (!c.ok || !c.data) throw new EsspiError("PR_CREATE", `${c.detail}. The branch was pushed; run esspi setup-finish again.`);
    pr = c.data; created = true;
  }
  store.mutate((s) => { s.setup = { ...s.setup!, hash: plan.id, baseSha: cur, pr: pr!, publishedAt: now(), phase: "published", headSha: head }; });
  store.event("setup-landing-published", { pr: pr.number, upgraded, files: changed.length, mode });
  return { branch: SETUP_BRANCH, pr, created, changed, upgraded, warnings, already: false, rebased };
}

// ---- the policy-only entry point (kept: `esspi setup-landing apply`) ---------------------------------------------------------------------------------------

export interface LandingResult { branch: string; pr: { number: number; url: string }; created: boolean; changed: string[]; upgraded: boolean }

/** Install/update/config only, no agent steps: prepare + finish in one go. The full flow is `setup-prepare` / `setup-finish`. */
export function applyLanding(store: Store): LandingResult {
  prepareSetup(store, "landing");
  const r = finishSetup(store);
  return { branch: r.branch, pr: r.pr, created: r.created, changed: r.changed, upgraded: r.upgraded };
}
