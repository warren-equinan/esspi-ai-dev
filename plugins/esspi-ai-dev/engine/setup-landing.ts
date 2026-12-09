// Standard Team Mode setup for AI Blueprint, consolidated into ONE setup pull request: install (if missing), pinned update (if too old), `git.landing: "pull-request"`,
// Blueprint's own /adopt or /onboard, /overview and /ci (run by the Setup Agent, never re-implemented here), and a documented verification exception when there is no meaningful check.
//
// Two deterministic phases bracket the agent's work and both are resumable and idempotent:
//   prepare  (needs the developer's typed `/esspi-ai-dev:setup approve <id>`): dedicated worktree from the COMMITTED target, installer/updater/config, prints the brief for the agent.
//   finish   (deterministic): validates the result, enforces the allow-list and the "never lose the developer's own files" rule, commits, pushes THAT branch only (never forced),
//            opens ONE PR. The developer merges it; `setup-cleanup` (see setup-cleanup.ts) removes the worktree/branch only after GitHub confirms the merge.
// The approval id hashes WHAT will be done (the scope), not the commit it starts from: an unrelated commit on the target keeps the approval valid; a different scope needs a new one.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, LockBusyError, withLock } from "./fsx.ts";
import { consumeAuthorization } from "./authorize.ts";
import { CONFIG_PATH, MANIFEST_PATH, MIN_BLUEPRINT, PINNED_BLUEPRINT, filesAtRef, filesInDir, judge, mergeLanding, versionOk, type PolicyReport } from "./blueprint.ts";
import { connectRepo, providerOf, repoRef } from "./coordinator.ts";
import { excludeLocally, fetchRemote, git, gitOk, isAncestor, revParse } from "./git.ts";
import { ALLOWED, ESSPI_CONFIG_PATH, MANAGED, SETUP_BRANCH, assessCommitted, committedAt, describeScope, peekTarget, scopeId, setupWorktree, type Assessment, type Readiness } from "./setup-plan.ts";
import { cleanupSetupLocked } from "./setup-cleanup.ts";
import type { Store } from "./state.ts";
import type { SetupLanding, SetupScope } from "./types.ts";
import { EsspiError, now, redact, run } from "./util.ts";

export { SETUP_BRANCH, setupWorktree };
export type SetupMode = "full" | "landing";

const restrict = (s: SetupScope, mode: SetupMode): SetupScope => (mode === "full" ? s : { ...s, adoption: null, overview: false, verify: null });
const isEmpty = (s: SetupScope): boolean => !s.install && !s.update && !s.config && !s.adoption && !s.overview && !s.verify;

// ---- planning (read-only; fetches the remote, the only network call) ---------------------------------------------------------------------------------------

export interface Built {
  mode: SetupMode; target: string; remote: string; baseSha: string; fetched: boolean; blockers: string[];
  a: Assessment | null; policy: PolicyReport; scope: SetupScope; id: string; empty: boolean;
  openPr?: { number: number; url?: string; state: string };
}

const NO_SCOPE: SetupScope = { install: false, update: false, config: false, adoption: null, overview: false, verify: null, pinned: PINNED_BLUEPRINT };

export function build(store: Store, mode: SetupMode): Built {
  const root = store.ctx.repoRoot;
  const t = peekTarget(store);
  const blank: Built = { mode, target: t?.target ?? "(unknown)", remote: t?.remote ?? "", baseSha: "", fetched: false, blockers: [], a: null, policy: { ok: false, featurePrefix: "feature/", problems: [] }, scope: NO_SCOPE, id: "", empty: false };
  if (!t) return { ...blank, blockers: ["no remote or target branch to check; connect a remote first"] };
  const f = fetchRemote(root, t.remote);
  const sha = revParse(root, t.target);
  if (!sha) return { ...blank, blockers: [`target ${t.target} does not resolve`] };
  const policy = judge(filesAtRef(root, t.target));
  const a = assessCommitted(committedAt(root, t.target), sha);
  const scope = restrict(a.scope, mode);
  const b: Built = { ...blank, baseSha: sha, fetched: f.ok, a, policy, scope, id: scopeId(scope), empty: isEmpty(scope) };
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
  id: string;                                   // 8 hex characters; the developer types it to approve exactly this proposal
  steps: string[]; blockers: string[];
  openPr?: { number: number; url?: string; state: string };
}

/** The policy-only view (install / pinned update / git.landing). `install-first` no longer exists: a missing Blueprint is installed by the same approved setup. */
export function planLanding(store: Store): LandingPlan {
  const b = build(store, "landing");
  const base = { target: b.target, baseSha: b.baseSha, policy: b.policy, needsInstall: b.scope.install, needsUpgrade: b.scope.update, needsConfig: b.scope.config, id: "", steps: [] as string[], blockers: b.blockers, openPr: b.openPr };
  if (!b.a || !b.fetched || b.blockers.length) return { ...base, kind: "blocked" };
  if (b.empty) return { ...base, kind: "ready" };
  const steps = [...describeScope(b.scope, b.a), `Do it on a dedicated branch (${SETUP_BRANCH}) in its own worktree, started from the committed ${b.target} (${b.baseSha.slice(0, 8)}); push only that branch and open ONE pull request. Nothing is pushed to ${b.target}. You merge the PR in GitHub.`];
  return { ...base, kind: "needs-change", id: b.id, steps };
}

export function formatLanding(p: LandingPlan): string {
  const L: string[] = [`Blueprint pull-request landing (Team Mode standard, needs AI Blueprint >= ${MIN_BLUEPRINT}): ${p.kind === "ready" ? "READY" : p.kind === "needs-change" ? "NOT READY" : p.kind.toUpperCase()}`];
  L.push(`  baseline ${p.target}${p.baseSha ? ` (${p.baseSha.slice(0, 8)})` : ""}: Blueprint ${p.needsInstall ? "not installed" : p.policy.version ?? "version unknown"}, git.landing ${p.policy.landing ?? "not set"}`);
  if (p.kind === "ready") L.push("  The required policy is landed on the baseline every team starts from.");
  if (p.kind !== "ready") for (const x of p.policy.problems) L.push(`  - ${x}`);
  if (p.openPr) L.push(`  Setup PR #${p.openPr.number} is ${p.openPr.state}${p.openPr.url ? ` (${p.openPr.url})` : ""}${p.openPr.state === "OPEN" ? ": merge it in GitHub, then run setup again." : "."}`);
  if (p.kind === "needs-change") L.push("  Proposed change (needs your approval):", ...p.steps.map((s) => `    * ${s}`), `  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve ${p.id}`);
  for (const x of p.blockers) L.push(`  ! ${x}`);
  return L.join("\n");
}

/** Blockers that stop `setup-check --apply` from reporting READY. */
export const landingBlockers = (p: LandingPlan): string[] =>
  p.kind === "ready" ? [] : [`Blueprint pull-request landing is not landed on ${p.target}${p.openPr?.state === "OPEN" ? ` (setup PR #${p.openPr.number} still open)` : ""}`];

// ---- the full readiness view -------------------------------------------------------------------------------------------------------------------------------

export interface SetupPlan { built: Built; state: Readiness; steps: string[]; requiredMissing: string[]; warnings: string[]; record?: SetupLanding }

const STATE_TEXT: Record<Readiness, string> = {
  ready: "READY", warning: "READY (with warnings)", "setup-required": "SETUP REQUIRED (setup is in progress)", "awaiting-approval": "AWAITING YOUR APPROVAL",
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
  const steps = built.a && requiredMissing.length ? [...describeScope(built.scope, built.a), `Everything lands in ONE pull request from ${SETUP_BRANCH}, started from the committed ${built.target} (${built.baseSha.slice(0, 8)}). Nothing is pushed to ${built.target}; you merge the PR in GitHub.`] : [];
  return { built, state, steps, requiredMissing, warnings, record: rec };
}

export function formatSetupPlan(p: SetupPlan): string {
  const b = p.built;
  const L: string[] = [`ESSPI Team Mode readiness: ${STATE_TEXT[p.state]}`, `  committed target ${b.target}${b.baseSha ? ` (${b.baseSha.slice(0, 8)})` : ""}`];
  for (const i of b.a?.items ?? []) L.push(`  ${i.ok ? "ok  " : i.level === "required" ? "NEED" : "warn"} ${i.label}: ${i.detail}`);
  if (b.openPr) L.push(`  Setup PR #${b.openPr.number} is ${b.openPr.state}${b.openPr.url ? ` (${b.openPr.url})` : ""}${b.openPr.state === "OPEN" ? ": merge it in GitHub; ESSPI cleans up after GitHub confirms the merge." : "."}`);
  if (p.state === "setup-required" && p.record) L.push(`  Setup is prepared in ${p.record.worktree}. Finish the remaining steps there, then run: esspi setup-finish`);
  if (p.state === "awaiting-approval") L.push("  Proposed setup (needs your approval):", ...p.steps.map((s) => `    * ${s}`), `  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve ${b.id}`);
  for (const x of b.blockers) L.push(`  ! ${x}`);
  return L.join("\n");
}

/** What stops `setup-check --apply` from saving metadata and calling the project ready. Warnings (no CI, no roadmap, old-but-compatible Blueprint) never do. */
export const setupBlockers = (p: SetupPlan): string[] => (p.state === "ready" || p.state === "warning" ? [] : [`Team Mode setup is not complete (${STATE_TEXT[p.state].toLowerCase()}): ${p.requiredMissing.slice(0, 3).join("; ") || p.built.blockers.join("; ")}`]);

// ---- prepare ----------------------------------------------------------------------------------------------------------------------------------------------

export interface PrepareResult { resumed: boolean; worktree: string; branch: string; baseSha: string; id: string; scope: SetupScope; done: boolean; steps: string[]; brief: string }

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
function ensureWorktree(store: Store, plan: Built, rec: SetupLanding | undefined): { wt: string; reused: boolean } {
  const root = store.ctx.repoRoot; const wt = setupWorktree(store);
  excludeLocally(root, [".claude/worktrees/"]);                                    // the setup worktree must never make the developer's checkout look dirty
  const prepared = rec?.flow === "consolidated" && rec.phase === "prepared" && rec.worktree === wt;
  if (isOurs(store, root, wt)) {
    if (prepared) return { wt, reused: true };
    throw new EsspiError("SETUP_BRANCH_EXISTS", `A previous setup attempt left ${wt}. ESSPI never overwrites a worktree that may hold unpublished work: inspect it, remove it yourself ("git worktree remove" / "git branch -D ${SETUP_BRANCH}") or merge/close its PR, then run setup again.`);
  }
  if (existsSync(wt)) throw new EsspiError("SETUP_BRANCH_EXISTS", `${wt} exists but is not a worktree of this repository; ESSPI will not overwrite it. Remove or move it, then run setup again.`);
  const tip = revParse(root, `refs/heads/${SETUP_BRANCH}`);
  if (tip) {
    const unique = !isAncestor(root, tip, plan.target);                              // commits that exist nowhere else
    if (unique && !prepared) throw new EsspiError("SETUP_BRANCH_EXISTS", `The branch ${SETUP_BRANCH} already exists with commits ESSPI did not record. ESSPI never overwrites it: inspect it, remove it yourself ("git branch -D ${SETUP_BRANCH}") or merge/close its PR, then run setup again.`);
    if (!unique) gitOk(root, ["branch", "-f", SETUP_BRANCH, plan.target]);          // it holds nothing of its own: start it from the committed target
    gitOk(root, ["worktree", "add", "--quiet", wt, SETUP_BRANCH], 120_000);
    return { wt, reused: true };
  }
  gitOk(root, ["worktree", "add", "--quiet", "-b", SETUP_BRANCH, wt, plan.target], 120_000);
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

export function buildBrief(a: Assessment, scope: SetupScope, wt: string, done: string[]): string {
  const L: string[] = [`SETUP BRIEF (printed by ESSPI; this is the only information you need; do not ask the developer for anything it already answers)`, `Work ONLY in: ${wt}   (branch ${SETUP_BRANCH}; never the main checkout, never another team's worktree)`];
  L.push(`Already done by ESSPI: ${done.length ? done.join("; ") : "nothing to do deterministically (resuming)"}.`);
  L.push("", `Project facts, read from the committed ${a.target}:`);
  L.push(`  name: ${a.project.name ?? "(none)"}${a.project.description ? ` | description: ${a.project.description}` : ""}`, `  stack: ${a.project.stack.join(", ") || "unknown"} | source files: ${a.sourceFiles} (${a.existingCode ? "existing project" : "new/empty project"})`);
  L.push(`  scripts: ${a.project.scripts.join(", ") || "none"} | CI workflow: ${a.verify.ci ? "yes" : "no"} | Verify: ${a.verify.command ?? "none"}`);
  L.push(`  developer's own files that MUST be preserved: ${[a.hasAgents ? "AGENTS.md" : "", a.hasClaude ? "CLAUDE.md" : "", a.hasReadme ? "README" : "", "coding standards, configs, workflows"].filter(Boolean).join(", ")}`);
  L.push("", "Do ONLY the steps below that are listed, in order, by reading the matching skill file in the worktree and following it exactly as if the developer had typed the command (skills are not callable as tools):");
  let n = 1;
  if (scope.adoption === "adopt") L.push(`  ${n++}. /adopt (.claude/skills/adopt/SKILL.md). Answer what the code answers. Pre-answers: visibility = commit the Blueprint files (option 1, required by ESSPI team mode); the current stack is intentional (mark it \`> TODO (confirm)\`). Do NOT ask for a roadmap or future features. Ask the developer only for what cannot be determined (the project's purpose if the README does not say, the few intent questions /adopt itself requires). Never invent intent.`);
  if (scope.adoption === "onboard") L.push(`  ${n++}. /onboard (.claude/skills/onboard/SKILL.md) for this fresh project. Pre-answers: visibility = commit the Blueprint files (option 1, required by ESSPI team mode); use the name, description and scripts above; mark anything unknown \`> TODO (confirm)\`. Do NOT ask for a roadmap or future features. Ask the developer only for what cannot be determined.`);
  if (scope.overview) L.push(`  ${n++}. /overview (.claude/skills/overview/SKILL.md), only if the plans are real. If they are still placeholders, skip it and say so. Never write roadmap items to make a check pass.`);
  if (scope.verify === "ci") L.push(`  ${n++}. /ci (.claude/skills/ci/SKILL.md): reuse the checks the project has (${a.verify.candidates.join(", ") || "none found"}); one Verify command in AGENTS.md. If /ci finds no meaningful check, use the exception route below.`);
  if (scope.verify === "exception" || scope.verify === "ci") L.push(`  ${n++}. If there is NO meaningful automated check, ask the developer once for a one-sentence reason and run:  esspi setup-exception "<reason>"  (writes ${ESSPI_CONFIG_PATH}). Do not invent a test suite.`);
  if (n === 1) L.push("  (no agent steps: everything is deterministic)");
  L.push("", "Rules: preserve existing CLAUDE.md/AGENTS.md/standards/configs (add, never delete or rewrite wholesale); never run git commit/push or open a PR (esspi does); never use --force or @latest; never touch the developer's global settings. A missing CI workflow is only a warning.", `When finished run:  esspi setup-finish   (it validates, commits, pushes only ${SETUP_BRANCH} and opens ONE pull request).`);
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
  if (plan.openPr?.state === "OPEN") throw new EsspiError("PR_EXISTS", `Setup PR #${plan.openPr.number} is already open${plan.openPr.url ? ` (${plan.openPr.url})` : ""}. Merge it in GitHub; no second PR is created.`);
  const live = rec?.flow === "consolidated" && rec.phase === "prepared" ? rec : undefined;
  if (live) {
    if (live.approvedId !== plan.id) needApproval(store, plan.id, `The scope of the setup changed since you approved ${live.approvedId} (the committed ${plan.target} is different now), so it`);
  } else needApproval(store, plan.id, "This publishes a setup branch and pull request, so it");
  const meta = connectRepo(store);
  const prov = providerOf(meta); const ref = repoRef(meta);
  if (!prov || !ref) throw new EsspiError("NO_PROVIDER", "Only GitHub is supported; the setup pull request cannot be opened for this host.");
  const auth = prov.authStatus(ref.host);
  if (!auth.ok) throw new EsspiError("AUTH", auth.detail);

  const wt = setupWorktree(store);
  store.mutate((s) => {                                                              // record BEFORE creating anything: an interruption can then always be resumed
    s.setup = { ...(live ?? {}), hash: plan.id, branch: SETUP_BRANCH, worktree: wt, baseSha: live?.baseSha ?? plan.baseSha, preparedAt: live?.preparedAt ?? now(), flow: "consolidated", phase: "prepared", approvedId: plan.id, scope: plan.scope, target: plan.target, mode };
  });
  const { wt: dir, reused } = ensureWorktree(store, plan, live);
  const done: string[] = [];
  deterministicSteps(dir, plan.scope, done);
  store.event("setup-prepared", { id: plan.id, resumed: reused, mode });
  const agentSteps = Boolean(plan.scope.adoption || plan.scope.overview || plan.scope.verify);
  return { resumed: reused, worktree: dir, branch: SETUP_BRANCH, baseSha: plan.baseSha, id: plan.id, scope: plan.scope, done: !agentSteps, steps: describeScope(plan.scope, plan.a), brief: mode === "full" ? buildBrief(plan.a, plan.scope, dir, done) : "" };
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

function pinnedStatus(wt: string): { onboarding?: string; health?: string } | null {
  const r = run("npx", ["--yes", `create-ai-blueprint@${PINNED_BLUEPRINT}`, "status", "--json", "--target", wt], { cwd: wt, timeoutMs: 120_000 });
  if (r.code !== 0) return null;
  try { const j = JSON.parse(r.out) as { onboarding?: { state?: string }; health?: string }; return { onboarding: j.onboarding?.state, health: j.health }; } catch { return null; }
}

export function finishSetup(store: Store): FinishResult { return lockedSetup(store, () => finishLocked(store)); }

function finishLocked(store: Store): FinishResult {
  const rec = store.read().setup;
  if (rec?.flow !== "consolidated") throw new EsspiError("NO_SETUP", "No prepared setup. Run /esspi-ai-dev:setup (it proposes the change and waits for your approval).");
  const root = store.ctx.repoRoot; const wt = rec.worktree; const mode: SetupMode = rec.mode ?? "full";
  if (rec.phase === "published" && rec.pr) return { branch: rec.branch, pr: rec.pr, created: false, changed: [], upgraded: false, warnings: [], already: true, rebased: false };
  if (rec.phase !== "prepared") throw new EsspiError("NO_SETUP", `The setup is already ${rec.phase}; run /esspi-ai-dev:setup to see where it stands.`);
  if (!existsSync(wt)) throw new EsspiError("WORKTREE_MISSING", `The setup worktree ${wt} is gone. Run /esspi-ai-dev:setup to prepare it again; the branch ${SETUP_BRANCH} (if it exists) is kept.`);
  const meta = connectRepo(store); const prov = providerOf(meta); const ref = repoRef(meta);
  if (!prov || !ref) throw new EsspiError("NO_PROVIDER", "Only GitHub is supported; the setup pull request cannot be opened for this host.");
  const auth = prov.authStatus(ref.host); if (!auth.ok) throw new EsspiError("AUTH", auth.detail);

  // 1. Revalidate against the committed target as it is NOW. Same scope: carry on from the new base. Different scope: the developer must approve the new proposal.
  const plan = build(store, mode);
  if (!plan.a || plan.blockers.length) throw new EsspiError("CANNOT_APPLY", `Cannot finish the setup: ${plan.blockers.join("; ") || "target unknown"}`);
  if (plan.id !== rec.approvedId) {
    needApproval(store, plan.id, `The committed ${plan.target} changed what setup has to do (approved ${rec.approvedId}, now ${plan.id}), so finishing it`);
    store.mutate((s) => { if (s.setup) { s.setup.approvedId = plan.id; s.setup.scope = plan.scope; s.setup.hash = plan.id; } });
  }

  // 2. Allow-list and the developer's own files.
  gitOk(wt, ["add", "-A"]);
  const changed = git(wt, ["diff", "--cached", "--name-only", rec.baseSha]).out.split("\n").map((x) => x.trim()).filter(Boolean);
  const stray = changed.filter((f) => !ALLOWED.some((re) => re.test(f)));
  if (stray.length) throw new EsspiError("UNEXPECTED_CHANGES", `The setup change touched files outside what Blueprint and this setup may change (${stray.slice(0, 5).join(", ")}). Nothing was committed or pushed. The worktree ${wt} was kept for inspection; remove those files and run esspi setup-finish again.`);
  if (!changed.length) throw new EsspiError("NO_CHANGE", "The setup produced no change.");
  const own = guardOwnFiles(wt, rec.baseSha);
  if (own.block.length) throw new EsspiError("OWN_FILES", `Setup must preserve your own files. ${own.block.join("; ")}. Nothing was committed or pushed. The worktree ${wt} was kept; restore them (for example: git -C "${wt}" checkout ${rec.baseSha} -- <file>) and run esspi setup-finish again.`);

  // 3. Judge the result exactly as a team's worktree would see it (the staged tree), plus Blueprint's own pinned status when it is available.
  const warnings = [...own.warn];
  const tree = gitOk(wt, ["write-tree"]);
  const fin = assessCommitted(committedAt(wt, tree), tree);
  const pol = judge({ config: committedAt(wt, tree).read(CONFIG_PATH), manifest: committedAt(wt, tree).read(MANIFEST_PATH), buildPlan: null });
  const missing = mode === "landing" ? pol.problems : fin.items.filter((i) => i.level === "required" && !i.ok).map((i) => `${i.label}: ${i.detail}`);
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
    "Merge with **squash merge**, as Blueprint requires for pull-request landing. ESSPI never merges; after GitHub confirms the merge into the target, it removes its own setup worktree and branch.",
  ].join("\n");
  const existing = prov.findPrByBranch(ref, SETUP_BRANCH);
  if (!existing.ok) throw new EsspiError("PR_LOOKUP", `${existing.detail}. The branch was pushed; run esspi setup-finish again once GitHub is reachable.`);
  let pr = existing.data ? { number: existing.data.number!, url: existing.data.url! } : null; let created = false;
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
