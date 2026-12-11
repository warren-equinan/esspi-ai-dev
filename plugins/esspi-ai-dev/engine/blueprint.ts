// AI Blueprint integration that must be deterministic: the required landing policy, the Blueprint version, feature reservation, branch names and the local default branch.
//
// ESSPI Team Mode uses Blueprint's official parallel-development workflow: `git.landing: "pull-request"` on the baseline every team starts from (Blueprint >= 1.12.0),
// one canonical build plan, one reserved work item per team, and a branch named the way Blueprint's /feature plans it. Nothing here calls a model, writes to the
// developer's checkout, or contacts anything except `git fetch` of the approved remote.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchRemote, git, isAncestor, isClean, revParse } from "./git.ts";
import { withLock } from "./fsx.ts";
import { sha256 } from "./util.ts";
import { EsspiError } from "./util.ts";
import type { Store } from "./state.ts";
import type { Task } from "./types.ts";

/** First Blueprint release that understands `git.landing`. */
export const MIN_BLUEPRINT = "1.12.0";
/** The version ESSPI is tested with and proposes in setup. Upgrades are pinned to it, never `@latest`. */
export const PINNED_BLUEPRINT = "1.17.0";
export const CONFIG_PATH = "blueprint/config.json";
export const MANIFEST_PATH = "blueprint/.state/manifest.json";
export const BUILD_PLAN_PATH = "blueprint/build-plan.md";

export function parseVersion(v: string | undefined | null): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec((v ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
export function cmpVersion(a: string, b: string): number {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return NaN;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}
export const versionOk = (v: string | undefined | null): boolean => { const c = v ? cmpVersion(v, MIN_BLUEPRINT) : NaN; return !Number.isNaN(c) && c >= 0; };

export interface BlueprintFiles { config: string | null; manifest: string | null; buildPlan: string | null }

/** Read the three Blueprint files from a committed ref (exactly what a new worktree will inherit) or from a folder. */
export function filesAtRef(repoRoot: string, ref: string): BlueprintFiles {
  const show = (p: string): string | null => { const r = git(repoRoot, ["show", `${ref}:${p}`]); return r.code === 0 ? r.out : null; };
  return { config: show(CONFIG_PATH), manifest: show(MANIFEST_PATH), buildPlan: show(BUILD_PLAN_PATH) };
}
export function filesInDir(dir: string): BlueprintFiles {
  const rd = (p: string): string | null => { const f = join(dir, p); return existsSync(f) ? readFileSync(f, "utf8") : null; };
  return { config: rd(CONFIG_PATH), manifest: rd(MANIFEST_PATH), buildPlan: rd(BUILD_PLAN_PATH) };
}

export interface PolicyReport {
  ok: boolean;
  version?: string;
  landing?: string;
  featurePrefix: string;
  problems: string[];
}

/** Judge a Blueprint project's files against the standard Team Mode policy. Fail closed: anything missing, malformed or unrecognized is a problem. */
export function judge(files: BlueprintFiles): PolicyReport {
  const problems: string[] = [];
  const rep: PolicyReport = { ok: false, featurePrefix: "feature/", problems };
  if (files.config === null) problems.push(`${CONFIG_PATH} is missing`);
  else {
    try {
      const j = JSON.parse(files.config) as { git?: { landing?: unknown; featureBranchPrefix?: unknown } };
      if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error("not an object");
      if (j.git !== undefined && (typeof j.git !== "object" || j.git === null || Array.isArray(j.git))) problems.push(`${CONFIG_PATH}: "git" must be an object`);
      else {
        const landing = j.git?.landing;
        if (landing === undefined) problems.push(`${CONFIG_PATH}: git.landing is not set (Blueprint then defaults to "local-merge")`);
        else if (landing !== "pull-request") problems.push(`${CONFIG_PATH}: git.landing is ${JSON.stringify(landing)}; Team Mode needs "pull-request"`);
        else rep.landing = "pull-request";
        if (typeof landing === "string") rep.landing ??= landing;
        const p = j.git?.featureBranchPrefix;
        if (typeof p === "string" && /^[a-z0-9][a-z0-9._-]*\/$/.test(p)) rep.featurePrefix = p;
        else if (p !== undefined) problems.push(`${CONFIG_PATH}: git.featureBranchPrefix must be a lowercase prefix ending in "/"`);
      }
    } catch (e) { problems.push(`${CONFIG_PATH} is not valid JSON (${(e as Error).message}); ESSPI will not guess a fallback`); }
  }
  if (files.manifest === null) problems.push(`${MANIFEST_PATH} is missing, so the Blueprint version cannot be confirmed (needs >= ${MIN_BLUEPRINT})`);
  else {
    try {
      const v = (JSON.parse(files.manifest) as { version?: unknown }).version;
      rep.version = typeof v === "string" ? v : undefined;
    } catch { /* reported below */ }
    if (!rep.version) problems.push(`${MANIFEST_PATH} does not record a version`);
    else if (!versionOk(rep.version)) problems.push(`AI Blueprint ${rep.version} predates git.landing; ${MIN_BLUEPRINT} or later is required (pinned upgrade: ${PINNED_BLUEPRINT})`);
  }
  rep.ok = problems.length === 0;
  return rep;
}

/** Add `git.landing: "pull-request"` and nothing else. Every other key, its order and the file's indentation are kept. */
export function mergeLanding(text: string | null): { text: string; changed: boolean } {
  if (text === null) return { text: `${JSON.stringify({ schemaVersion: 1, git: { landing: "pull-request" } }, null, 2)}\n`, changed: true };
  const j = JSON.parse(text) as Record<string, unknown>;
  if (typeof j !== "object" || j === null || Array.isArray(j)) throw new EsspiError("BAD_CONFIG", `${CONFIG_PATH} is not a JSON object`);
  const g = j.git;
  if (g !== undefined && (typeof g !== "object" || g === null || Array.isArray(g))) throw new EsspiError("BAD_CONFIG", `${CONFIG_PATH}: "git" must be an object`);
  if ((g as { landing?: unknown } | undefined)?.landing === "pull-request") return { text, changed: false };
  const gitObj = { landing: "pull-request", ...((g as Record<string, unknown> | undefined) ?? {}) };
  gitObj.landing = "pull-request";
  const out: Record<string, unknown> = {};
  let placed = false;
  for (const [k, v] of Object.entries(j)) { if (k === "git") { out.git = gitObj; placed = true; } else out[k] = v; }
  if (!placed) out.git = gitObj;
  const indent = /^(\t+|( +))\S/m.exec(text)?.[1] ?? "  ";
  return { text: `${JSON.stringify(out, null, indent)}${text.endsWith("\n") ? "\n" : ""}`, changed: true };
}

export interface BaselineReport extends PolicyReport { ref: string; sha: string; defaultBranch?: string; verifiedAt: string; fetched: boolean; fetchError?: string }

/** The remote's default branch, from the local remote-tracking HEAD (refreshed by fetch). */
export function remoteDefaultBranch(repoRoot: string, remote: string): string | undefined {
  const r = git(repoRoot, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  return r.code === 0 ? r.out.trim().replace(`${remote}/`, "") : undefined;
}

/**
 * Is the standard policy landed on the baseline new worktrees are created from? Refreshes the target first; when that fails the answer is "cannot verify" (never "assume it is
 * fine"). When the target is not the remote default branch, the default branch must satisfy the policy too.
 */
export function checkBaseline(store: Store, opts: { fetch?: boolean } = {}): BaselineReport {
  const meta = store.read().repo;
  if (!meta) throw new EsspiError("NO_REPO", "No repository is connected yet. Run /esspi-ai-dev:setup first.");
  const root = store.ctx.repoRoot;
  let fetched = true; let fetchError: string | undefined;
  if (opts.fetch !== false) { const f = fetchRemote(root, meta.remote); fetched = f.ok; fetchError = f.ok ? undefined : f.err; }
  const sha = revParse(root, meta.targetRef) ?? "";
  const rep = judge(sha ? filesAtRef(root, meta.targetRef) : { config: null, manifest: null, buildPlan: null });
  const out: BaselineReport = { ...rep, ref: meta.targetRef, sha, verifiedAt: new Date().toISOString(), fetched, fetchError, defaultBranch: remoteDefaultBranch(root, meta.remote) };
  if (!sha) out.problems.push(`target ${meta.targetRef} does not resolve`);
  if (!fetched) out.problems.push(`cannot verify the latest ${meta.targetRef} on the remote (${fetchError})`);
  const def = out.defaultBranch ? `${meta.remote}/${out.defaultBranch}` : undefined;
  if (def && def !== meta.targetRef && revParse(root, def)) {
    const d = judge(filesAtRef(root, def));
    if (!d.ok) out.problems.push(...d.problems.map((p) => `remote default branch ${def}: ${p}`));
  }
  out.ok = out.problems.length === 0;
  return out;
}

/** Refuse to create a team worktree (or publish) unless the required policy is landed on the verified baseline. Existing work is never touched. */
export function assertBaselineReady(store: Store, purpose: string): BaselineReport {
  const r = checkBaseline(store, { fetch: true });
  if (r.ok) {
    store.mutate((s) => { if (s.repo) s.repo.blueprint = { checkedAt: r.verifiedAt, ref: r.ref, sha: r.sha, landing: "pull-request", version: r.version }; });
    return r;
  }
  throw new EsspiError("BASELINE_NOT_READY",
    `Cannot ${purpose}: the AI Blueprint pull-request landing policy is not verified on ${r.ref}${r.sha ? ` (${r.sha.slice(0, 8)})` : ""}.\n` +
    r.problems.map((p) => `  - ${p}`).join("\n") +
    `\nRun /esspi-ai-dev:setup: it proposes the exact change, applies it only after your approval through a setup pull request, and you merge that PR in GitHub. Existing teams and their work are not affected.`);
}

// ---- local default branch -----------------------------------------------------------------------------------------------------------

export interface AlignResult { ok: boolean; action: "none" | "fast-forwarded" | "blocked"; detail: string }

/** Where is this branch checked out (if anywhere)? */
function checkedOutAt(repoRoot: string, branch: string): string | null {
  const r = git(repoRoot, ["worktree", "list", "--porcelain"]);
  let cur = "";
  for (const line of r.out.split("\n")) {
    if (line.startsWith("worktree ")) cur = line.slice(9);
    else if (line === `branch refs/heads/${branch}`) return cur;
  }
  return null;
}

/**
 * Blueprint accepts a pre-created parallel worktree only if its HEAD equals the LOCAL default branch. So the local default must equal the target. When it is merely behind,
 * fast-forward it (only if nothing uncommitted would be touched). Ahead, diverged or dirty: block with instructions; never reset, never overwrite.
 */
export function alignLocalDefault(store: Store, meta: { remote: string; targetRef: string }): AlignResult {
  // Teams may start at the same moment: one fast-forward at a time, and every caller re-reads the refs inside the lock.
  return withLock(store.lockPath("align-default"), () => alignLocalDefaultLocked(store, meta));
}

function alignLocalDefaultLocked(store: Store, meta: { remote: string; targetRef: string }): AlignResult {
  if (store.config().fastForwardDefault === false) return { ok: true, action: "none", detail: "fastForwardDefault is off" };
  const root = store.ctx.repoRoot;
  const def = meta.targetRef.startsWith(`${meta.remote}/`) ? meta.targetRef.slice(meta.remote.length + 1) : null;
  const target = revParse(root, meta.targetRef);
  if (!def || !target) return { ok: true, action: "none", detail: "target is not a remote-tracking branch" };
  const local = revParse(root, `refs/heads/${def}`);
  if (!local) return { ok: true, action: "none", detail: `no local ${def}` };
  if (local === target) return { ok: true, action: "none", detail: `local ${def} equals ${meta.targetRef}` };
  const tell = (why: string): AlignResult => ({ ok: false, action: "blocked", detail: `Blueprint needs local ${def} to equal ${meta.targetRef}, but ${why}. ESSPI never resets or overwrites it: update it yourself (for example "git switch ${def} && git pull --ff-only"), then start the team again.` });
  if (!isAncestor(root, local, target)) return tell(isAncestor(root, target, local) ? `local ${def} is ahead of the remote (unpushed commits)` : `local ${def} has diverged from the remote`);
  const at = checkedOutAt(root, def);
  if (at) {
    if (!isClean(at)) return tell(`local ${def} is behind and its checkout at ${at} has uncommitted changes`);
    const m = git(at, ["merge", "--ff-only", "--quiet", target]);
    if (m.code !== 0) return tell(`the fast-forward failed (${m.err.trim().split("\n")[0] ?? "unknown"})`);
  } else {
    const u = git(root, ["update-ref", `refs/heads/${def}`, target, local]);                         // compare-and-swap on the old value
    if (u.code !== 0) return tell(`the fast-forward failed (${u.err.trim().split("\n")[0] ?? "unknown"})`);
  }
  store.event("default-fast-forwarded", { branch: def, from: local, to: target });
  return { ok: true, action: "fast-forwarded", detail: `fast-forwarded local ${def} ${local.slice(0, 8)} -> ${target.slice(0, 8)}` };
}

// ---- build plan, feature reservation, branch names ------------------------------------------------------------------------------------

export interface PlanItem { id: number; title: string; done: boolean }

const ITEM = /^\s*[-*]\s*\[( |x|X)\]\s*(\d+)\.\s*\*\*(.+?)\*\*/;
export function parseBuildPlan(text: string | null): PlanItem[] {
  if (!text) return [];
  const out: PlanItem[] = [];
  for (const line of text.split("\n")) { const m = ITEM.exec(line); if (m) out.push({ id: Number(m[2]), title: m[3]!.trim(), done: m[1] !== " " }); }
  return out;
}

/** Blueprint's own rule: lowercase kebab-case, each run of characters other than ASCII letters and digits becomes one hyphen, edge hyphens trimmed. */
export const kebab = (title: string): string => title.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();

export interface FeatureReservation { key: string; id?: number; title: string; branch: string; planned: boolean }

/** Pick the one work item for a team. `which` is a build-plan number, a title, or nothing (the task title is the feature title). Pure; the caller reserves it atomically under the state lock. */
export function planFeature(files: BlueprintFiles, which: string | undefined, taskTitle: string): FeatureReservation {
  const policy = judge(files);
  const items = parseBuildPlan(files.buildPlan);
  const want = (which ?? "").trim();
  let item: PlanItem | undefined;
  if (/^\d+$/.test(want)) {
    item = items.find((i) => i.id === Number(want));
    if (!item) throw new EsspiError("FEATURE_UNKNOWN", `Build plan has no item ${want}. Choose an existing item, or give a new feature title instead.`);
  } else {
    const k = kebab(want || taskTitle);
    item = items.find((i) => kebab(i.title) === k);
  }
  if (item?.done) throw new EsspiError("FEATURE_DONE", `Build-plan item ${item.id} ("${item.title}") is already checked off.`);
  const title = item?.title ?? (want || taskTitle).trim();
  const slug = kebab(title);
  if (!slug) throw new EsspiError("BAD_TITLE", "The feature title has no letters or digits to build a branch name from.");
  return { key: item ? `#${item.id}` : `title:${slug}`, id: item?.id, title, branch: `${policy.featurePrefix}${slug}`, planned: Boolean(item) };
}

/** Reject a second active task for the same work item. Terminal tasks release it. */
export function assertFeatureFree(tasks: Record<string, Task>, r: FeatureReservation): void {
  for (const t of Object.values(tasks)) {
    if (["COMPLETED", "CANCELLED", "FAILED"].includes(t.state)) continue;
    if (t.feature?.key === r.key || (t.feature && kebab(t.feature.title) === kebab(r.title)) || (r.id !== undefined && t.feature?.id === r.id) || t.branch === r.branch)
      throw new EsspiError("FEATURE_RESERVED", `"${r.title}" is already reserved by team ${t.team} (${t.id}). One work item per team; choose another.`);
  }
}

/** The branch Blueprint's /feature recorded in the spec (`**Branch:** \`feature/x\``), if a spec exists in the worktree. */
export function specBranch(worktree: string): string | null {
  const f = join(worktree, "blueprint", "context", "current-feature.md");
  if (!existsSync(f)) return null;
  const m = /^\*\*Branch:\*\*\s*`?([^`\s]+)`?/m.exec(readFileSync(f, "utf8"));
  return m ? m[1]! : null;
}

export const proposalHash = (parts: unknown[]): string => sha256(JSON.stringify(parts)).slice(0, 16);
