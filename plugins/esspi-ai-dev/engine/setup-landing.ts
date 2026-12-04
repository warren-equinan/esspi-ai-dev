// Standard Team Mode setup for AI Blueprint: land `git.landing: "pull-request"` (and, if needed, a PINNED Blueprint upgrade) on the baseline through a normal setup PR.
//
// Deterministic and bounded. `plan` is read-only. `apply` needs a request the developer typed that names this exact proposal (`/esspi-ai-dev:setup approve <id>`), then:
// makes a dedicated branch/worktree from the fetched target, runs the pinned updater (only if the installed Blueprint is too old), merges ONE key into blueprint/config.json,
// checks that nothing outside the files the updater manages changed, commits, pushes THAT branch only (never the target, never forced) and opens one PR. The developer merges it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite } from "./fsx.ts";
import { consumeAuthorization } from "./authorize.ts";
import { CONFIG_PATH, MIN_BLUEPRINT, PINNED_BLUEPRINT, filesAtRef, filesInDir, judge, mergeLanding, proposalHash, remoteDefaultBranch, versionOk, type PolicyReport } from "./blueprint.ts";
import { connectRepo, providerOf, repoRef } from "./coordinator.ts";
import { createWorktree, excludeLocally, fetchRemote, git, gitOk, remotes, revParse } from "./git.ts";
import type { Store } from "./state.ts";
import { EsspiError, now, redact, run } from "./util.ts";

export const SETUP_BRANCH = "esspi/setup-blueprint-landing";
/** Paths the pinned updater and this setup may change. Anything else in the diff aborts before commit. */
const ALLOWED = [/^\.claude\/skills\//, /^\.agents\/skills\//, /^blueprint\/workflow\.md$/, /^blueprint\/\.state\/manifest\.json$/, /^blueprint\/config\.json$/, /^blueprint\/README\.md$/, /^\.claude\/commands\//];

export interface LandingPlan {
  kind: "ready" | "needs-change" | "install-first" | "blocked";
  target: string; baseSha: string;
  policy: PolicyReport;
  needsUpgrade: boolean; needsConfig: boolean;
  id: string;                                   // 8 hex characters; the developer types it to approve exactly this proposal
  steps: string[]; blockers: string[];
  openPr?: { number: number; url?: string; state: string };
}

function peekTarget(store: Store): { remote: string; target: string } | null {
  const m = store.read().repo;
  if (m) return { remote: m.remote, target: m.targetRef };
  const rs = remotes(store.ctx.repoRoot);
  const remote = rs.find((r) => r.name === "origin")?.name ?? (rs.length === 1 ? rs[0]!.name : undefined);
  if (!remote) return null;
  const def = remoteDefaultBranch(store.ctx.repoRoot, remote) ?? (["main", "master"].find((b) => revParse(store.ctx.repoRoot, `${remote}/${b}`)));
  return def ? { remote, target: `${remote}/${def}` } : null;
}

/** Read-only: what would make the baseline carry the standard policy? Fetches the remote (the only network call). */
export function planLanding(store: Store): LandingPlan {
  const root = store.ctx.repoRoot;
  const t = peekTarget(store);
  const blank: LandingPlan = { kind: "blocked", target: t?.target ?? "(unknown)", baseSha: "", policy: { ok: false, featurePrefix: "feature/", problems: [] }, needsUpgrade: false, needsConfig: false, id: "", steps: [], blockers: [] };
  if (!t) return { ...blank, blockers: ["no remote or target branch to check; connect a remote first"] };
  const f = fetchRemote(root, t.remote);
  const sha = revParse(root, t.target);
  if (!sha) return { ...blank, blockers: [`target ${t.target} does not resolve`] };
  const files = filesAtRef(root, t.target);
  const policy = judge(files);
  const base: LandingPlan = { ...blank, target: t.target, baseSha: sha, policy };
  if (!f.ok) base.blockers.push(`cannot verify the remote (${f.err}); the policy is not treated as landed`);
  const prRec = store.read().setup?.pr;
  if (prRec) {
    const meta = store.read().repo; const prov = providerOf(meta); const ref = meta ? repoRef(meta) : null;
    const g = prov && ref ? prov.getPr(ref, prRec.number) : null;
    if (g?.ok && g.data) base.openPr = { number: prRec.number, url: prRec.url, state: g.data.state ?? "UNKNOWN" };
  }
  if (policy.ok && f.ok) return { ...base, kind: "ready" };
  const hasBlueprint = files.config !== null || files.manifest !== null || existsSync(join(root, ".claude", "skills", "feature"));
  if (!hasBlueprint) return { ...base, kind: "install-first", blockers: [...base.blockers, `AI Blueprint is not installed; install the pinned ${PINNED_BLUEPRINT} first (the setup report proposes it), then run setup again`] };
  let merged: { text: string; changed: boolean } | null = null;
  if (files.config !== null) {
    try { JSON.parse(files.config); merged = mergeLanding(files.config); }
    catch (e) { return { ...base, kind: "blocked", blockers: [...base.blockers, `${CONFIG_PATH} is not valid JSON (${(e as Error).message}); fix it yourself, ESSPI will not rewrite a malformed config`] }; }
  }
  const manifestVersion = policy.version;
  const needsUpgrade = !versionOk(manifestVersion);                 // version unknown or older than 1.12.0: only the pinned updater can fix it; a compatible version is never touched
  const needsConfig = merged === null ? true : merged.changed;
  const steps = [
    ...(needsUpgrade ? [`Upgrade AI Blueprint ${manifestVersion ?? "(version unknown)"} to the pinned ${PINNED_BLUEPRINT} (npx create-ai-blueprint@${PINNED_BLUEPRINT} update --yes; never @latest). It manages only .claude/skills, .agents/skills, blueprint/workflow.md and blueprint/.state/manifest.json and preserves your specs, history, context, build plan, custom config and CLAUDE.md/AGENTS.md. A locally modified skill file stops the update instead of being overwritten.`] : []),
    ...(needsConfig ? [`Set "git": { "landing": "pull-request" } in ${CONFIG_PATH}${files.config === null ? " (the file does not exist yet; it will be created)" : "; every other key is preserved"}.`] : []),
    `Do it on a dedicated branch (${SETUP_BRANCH}) in its own worktree, started from ${t.target} (${sha.slice(0, 8)}); push only that branch and open ONE pull request. Nothing is pushed to ${t.target}. You merge the PR in GitHub.`,
  ];
  const id = proposalHash([sha, manifestVersion ?? null, needsUpgrade, PINNED_BLUEPRINT, merged?.text ?? "new"]).slice(0, 8);
  return { ...base, kind: "needs-change", needsUpgrade, needsConfig, steps, id };
}

export function formatLanding(p: LandingPlan): string {
  const L: string[] = [`Blueprint pull-request landing (Team Mode standard, needs AI Blueprint >= ${MIN_BLUEPRINT}): ${p.kind === "ready" ? "READY" : p.kind === "needs-change" ? "NOT READY" : p.kind.toUpperCase()}`];
  L.push(`  baseline ${p.target}${p.baseSha ? ` (${p.baseSha.slice(0, 8)})` : ""}: Blueprint ${p.policy.version ?? "version unknown"}, git.landing ${p.policy.landing ?? "not set"}`);
  if (p.kind === "ready") L.push("  The required policy is landed on the baseline every team starts from.");
  for (const x of p.policy.problems) if (p.kind !== "ready") L.push(`  - ${x}`);
  if (p.openPr) L.push(`  Setup PR #${p.openPr.number} is ${p.openPr.state}${p.openPr.url ? ` (${p.openPr.url})` : ""}${p.openPr.state === "OPEN" ? ": merge it in GitHub, then run setup again." : "."}`);
  if (p.kind === "needs-change") L.push("  Proposed change (needs your approval):", ...p.steps.map((s) => `    * ${s}`), `  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve ${p.id}`);
  for (const b of p.blockers) L.push(`  ! ${b}`);
  return L.join("\n");
}

/** Blockers that stop `setup-check --apply` from reporting READY. */
export const landingBlockers = (p: LandingPlan): string[] =>
  p.kind === "ready" ? [] : [`Blueprint pull-request landing is not landed on ${p.target}${p.openPr?.state === "OPEN" ? ` (setup PR #${p.openPr.number} still open)` : ""}`];

export interface LandingResult { branch: string; pr: { number: number; url: string }; created: boolean; changed: string[]; upgraded: boolean }

export function applyLanding(store: Store): LandingResult {
  const plan = planLanding(store);
  if (plan.kind === "ready") throw new EsspiError("NOTHING_TO_DO", "The baseline already carries the required policy; nothing to change.");
  if (plan.kind !== "needs-change") throw new EsspiError("CANNOT_APPLY", `Cannot prepare the setup change: ${(plan.blockers.length ? plan.blockers : plan.policy.problems).join("; ")}`);
  if (plan.openPr?.state === "OPEN") throw new EsspiError("PR_EXISTS", `Setup PR #${plan.openPr.number} is already open${plan.openPr.url ? ` (${plan.openPr.url})` : ""}. Merge it in GitHub; no second PR is created.`);
  try { consumeAuthorization(store, "setup-apply", "*", [`hash:${plan.id}`]); }
  catch (e) { throw new EsspiError("NEEDS_YOUR_REQUEST", `This publishes a setup branch and pull request, so it needs YOUR request naming this exact proposal. Type: /esspi-ai-dev:setup approve ${plan.id}   (${(e as Error).message.split(":")[0]})`); }
  const meta = connectRepo(store);
  const prov = providerOf(meta); const ref = repoRef(meta);
  if (!prov || !ref) throw new EsspiError("NO_PROVIDER", "Only GitHub is supported; the setup pull request cannot be opened for this host.");
  const auth = prov.authStatus(ref.host);
  if (!auth.ok) throw new EsspiError("AUTH", auth.detail);
  const root = store.ctx.repoRoot;

  const wt = join(store.ctx.worktreesDir, "setup-landing");
  if (existsSync(wt) || revParse(root, `refs/heads/${SETUP_BRANCH}`)) {
    throw new EsspiError("SETUP_BRANCH_EXISTS", `A previous setup attempt left ${existsSync(wt) ? wt : `the branch ${SETUP_BRANCH}`}. ESSPI never overwrites it: inspect it, remove it yourself ("git worktree remove" / "git branch -D ${SETUP_BRANCH}") or merge/close its PR, then run setup again.`);
  }
  excludeLocally(root, [".claude/worktrees/"]);                                    // the setup worktree must never make the developer's checkout look dirty
  createWorktree(root, wt, SETUP_BRANCH, plan.target);
  const files = filesInDir(wt);
  let upgraded = false;
  if (plan.needsUpgrade) {
    const r = run("npx", ["--yes", `create-ai-blueprint@${PINNED_BLUEPRINT}`, "update", "--yes"], { cwd: wt, timeoutMs: 300_000 });
    if (r.code !== 0) throw new EsspiError("UPGRADE_FAILED", `The pinned Blueprint update (${PINNED_BLUEPRINT}) failed; nothing was committed or pushed. The worktree ${wt} was kept for inspection.\n${redact((r.err || r.out).trim().split("\n").slice(-8).join("\n"))}`);
    upgraded = true;
  }
  const cfgFile = join(wt, CONFIG_PATH);
  const before = existsSync(cfgFile) ? readFileSync(cfgFile, "utf8") : files.config;
  const merged = mergeLanding(before);
  if (merged.changed) atomicWrite(cfgFile, merged.text);
  const after = judge(filesInDir(wt));
  if (!after.ok) throw new EsspiError("SETUP_INCOMPLETE", `After the change the policy is still not met (${after.problems.join("; ")}). Nothing was committed or pushed. The worktree ${wt} was kept for inspection.`);

  gitOk(wt, ["add", "-A"]);
  const changed = git(wt, ["diff", "--cached", "--name-only"]).out.split("\n").map((x) => x.trim()).filter(Boolean);
  const stray = changed.filter((f) => !ALLOWED.some((re) => re.test(f)));
  if (stray.length) throw new EsspiError("UNEXPECTED_CHANGES", `The setup change touched files outside what the Blueprint updater and this setup may change (${stray.slice(0, 5).join(", ")}). Nothing was committed or pushed. The worktree ${wt} was kept for inspection.`);
  if (!changed.length) throw new EsspiError("NO_CHANGE", "The setup produced no change.");
  const msg = `Set AI Blueprint git.landing to pull-request${upgraded ? ` and pin Blueprint ${PINNED_BLUEPRINT}` : ""} (ESSPI setup)`;
  gitOk(wt, ["commit", "-q", "-m", msg]);

  const pushed = git(wt, ["push", "--set-upstream", meta.remote, `${SETUP_BRANCH}:${SETUP_BRANCH}`], 120_000);          // this branch only, never forced, never the target
  if (pushed.code !== 0) throw new EsspiError("PUSH_FAILED", `Push failed (nothing was force-pushed): ${redact(pushed.err.trim())}. The commit is on ${SETUP_BRANCH} in ${wt}.`);
  const body = [
    "Prepared by ESSPI AI-Dev setup.", "",
    "- Sets `git.landing` to `pull-request` in `blueprint/config.json` (other keys unchanged).",
    ...(upgraded ? [`- Updates AI Blueprint to the pinned ${PINNED_BLUEPRINT} with \`create-ai-blueprint update\` (specs, history, context, build plan and custom config preserved).`] : []),
    "", "Why: ESSPI Team Mode uses Blueprint's official parallel-development workflow, which needs pull-request landing on the default branch before teams start.",
    "Merge with **squash merge**, as Blueprint requires for pull-request landing. ESSPI never merges.",
  ].join("\n");
  const existing = prov.findPrByBranch(ref, SETUP_BRANCH);
  if (!existing.ok) throw new EsspiError("PR_LOOKUP", `${existing.detail}. The branch was pushed; run setup again once GitHub is reachable.`);
  let pr = existing.data ? { number: existing.data.number!, url: existing.data.url! } : null; let created = false;
  if (!pr) {
    const c = prov.createPr(ref, { head: SETUP_BRANCH, base: plan.target.slice(meta.remote.length + 1), title: msg, body });
    if (!c.ok || !c.data) throw new EsspiError("PR_CREATE", `${c.detail}. The branch was pushed; run setup again.`);
    pr = c.data; created = true;
  }
  store.mutate((s) => { s.setup = { hash: plan.id, branch: SETUP_BRANCH, worktree: wt, baseSha: plan.baseSha, preparedAt: now(), pr: pr!, publishedAt: now() }; });
  store.event("setup-landing-published", { pr: pr.number, upgraded, files: changed.length });
  return { branch: SETUP_BRANCH, pr, created, changed, upgraded };
}

