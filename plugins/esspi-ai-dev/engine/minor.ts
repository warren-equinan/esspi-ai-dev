// Authorized-minor revisions: the ONLY way code changes again without Revision Approval.
//
// Two things may open such a cycle, and both are recorded and signed by something an agent cannot forge:
//   feedback  the developer's own typed `revise pr "..."` on a verified report (a signed approval record bound to that exact report)
//   routine   a failed lint / format / type / unit-test check on the task's own files (bounded by maxRepairAttempts)
// What a cycle may change is decided HERE, deterministically, never by the model that classified it:
//   - only files the approved plan lists, files the branch already changes, or test files;
//   - never dependency manifests, lockfiles, CI, build/config files, env files or security-sensitive paths;
//   - never more than the per-cycle limits, and never more than the cumulative limits since the last human-approved baseline, so a
//     substantive change cannot be split into many small ones;
//   - the approved spec contract must be unchanged (enforced separately; a change returns the task to planning).
// The numbers (default 5 files / 150 lines per cycle, 10 / 300 cumulative) are only upper bounds. They never override the scope,
// dependency, security, spec or verification checks, and every cycle is independently verified again.
import { codeIdentity, footprint, treeDiff } from "./git.ts";
import type { Store } from "./state.ts";
import type { Task } from "./types.ts";

export const MANIFEST_RE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|Gemfile(\.lock)?|requirements[^/]*\.txt|Pipfile(\.lock)?|pyproject\.toml|poetry\.lock|go\.(mod|sum)|Cargo\.(toml|lock)|composer\.(json|lock))$/i;
const CONFIG_RE = /(^|\/)(\.github\/|\.gitlab-ci|\.circleci\/|\.husky\/|\.claude\/|\.vscode\/|Dockerfile|docker-compose|\.env|\.npmrc|\.yarnrc|\.nvmrc|\.gitignore|\.gitattributes|Makefile|CODEOWNERS|tsconfig[^/]*\.json|next\.config\.|vite\.config\.|webpack\.config\.|rollup\.config\.|babel\.config\.|\.babelrc|eslint\.config\.|\.eslintrc|\.prettierrc|prettier\.config\.|jest\.config\.|vitest\.config\.|playwright\.config\.|cypress\.config\.|tailwind\.config\.|postcss\.config\.)/i;
const SECURITY_RE = /(^|\/)(auth|authn|authz|oauth|saml|sso|session|sessions|login|logout|password|passwd|secret|secrets|credential|credentials|token|tokens|crypto|encrypt|encryption|permission|permissions|acl|rbac|payment|payments|billing|checkout|csrf|cors|middleware)(?=[./_-]|$)/i;
const TEST_RE = /(\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(__tests__|tests?|spec|e2e)\/)/i;

export interface MinorVerdict { ok: boolean; reasons: string[]; files: string[]; lines: number }

/** Why this path may NOT be changed by a minor revision, or null when the path itself is acceptable. */
export function pathProblem(task: Task, store: Store, rel: string, baseline: Set<string>): string | null {
  const p = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (MANIFEST_RE.test(p)) return `${p} is a dependency manifest or lockfile`;
  if (CONFIG_RE.test(p)) return `${p} is build, CI, tooling or environment configuration`;
  if (SECURITY_RE.test(p)) return `${p} is a security-sensitive path (authentication, sessions, secrets, payments, middleware)`;
  for (const pat of store.config().minorChange.excludePatterns) { try { if (new RegExp(pat, "i").test(p)) return `${p} matches your configured exclusion '${pat}'`; } catch { /* ignore a bad pattern */ } }
  const planned = (task.plan?.files ?? []).some((f) => f === p || (f.endsWith("/") && p.startsWith(f)));
  if (planned || baseline.has(p) || TEST_RE.test(p)) return null;
  return `${p} is outside what the approved plan covers (not a planned file, not already part of this branch, not a test file)`;
}

export function baselineFiles(task: Task, store: Store, tree: string): Set<string> {
  return new Set(footprint(task.worktree, task.targetRef, tree));
}

/** Guard-time check for one file the agent is about to write during a minor cycle. */
export function writeProblem(task: Task, store: Store, rel: string): string | null {
  const base = task.autoRevision?.baseCodeId;
  if (!base) return null;
  if (task.autoRevision?.kind === "conflict") {                                   // an engine-started conflict resolution: the conflicted files, and only those (their paths were judged when the conflict was classified)
    const p = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    const files = task.conflictJob?.files ?? [];
    return files.includes(p) ? null : `${p} is not one of the conflicted files (${files.join(", ") || "none"}); only those may be edited`;
  }
  return pathProblem(task, store, rel, baselineFiles(task, store, base));
}

/** Measure the cycle that just happened against its baseline and the cumulative budget. */
export function evaluateCycle(store: Store, task: Task): MinorVerdict {
  const ar = task.autoRevision;
  if (!ar) return { ok: true, reasons: [], files: [], lines: 0 };
  const cfg = store.config().minorChange;
  const now = codeIdentity(task.worktree);
  const d = treeDiff(task.worktree, ar.baseCodeId, now);
  const base = baselineFiles(task, store, ar.baseCodeId);
  const reasons: string[] = [];
  for (const f of d.files) { const why = pathProblem(task, store, f, base); if (why) reasons.push(why); }
  if (d.files.length > cfg.maxFiles) reasons.push(`it changes ${d.files.length} files (per-cycle limit ${cfg.maxFiles})`);
  if (d.lines > cfg.maxLines) reasons.push(`it changes ${d.lines} lines (per-cycle limit ${cfg.maxLines})`);
  if (ar.kind === "feedback") {
    const m = task.minor ?? { baselineCodeId: ar.baseCodeId, files: [], spentLines: 0 };
    const files = new Set([...m.files, ...d.files]);
    if (files.size > cfg.totalFiles) reasons.push(`together with earlier minor changes it touches ${files.size} files since the last approved baseline (cumulative limit ${cfg.totalFiles})`);
    if (m.spentLines + d.lines > cfg.totalLines) reasons.push(`together with earlier minor changes it changes ${m.spentLines + d.lines} lines since the last approved baseline (cumulative limit ${cfg.totalLines})`);
  }
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)], files: d.files, lines: d.lines };
}

/** Is there still room in the cumulative minor budget to START another feedback cycle? */
export function budgetLeft(store: Store, task: Task): string | null {
  const cfg = store.config().minorChange; const m = task.minor;
  if (!m) return null;
  if (m.files.length >= cfg.totalFiles) return `minor changes since the last approved baseline already touch ${m.files.length} files (limit ${cfg.totalFiles})`;
  if (m.spentLines >= cfg.totalLines) return `minor changes since the last approved baseline already changed ${m.spentLines} lines (limit ${cfg.totalLines})`;
  return null;
}

/** Checks whose failure is a routine, mechanical repair. Everything else (acceptance, security, performance, regression, e2e, missing/skipped checks) is not. */
const ROUTINE_NAME = /(lint|eslint|format|prettier|style|typecheck|type-check|tsc|types?\b|unit)/i;
const NOT_ROUTINE_NAME = /(accept|secur|perf|regress|e2e|integration|visual|a11y|access)/i;
export const isRoutineFailure = (c: { name: string; status: string; required: boolean }): boolean =>
  c.status === "failed" && ROUTINE_NAME.test(c.name) && !NOT_ROUTINE_NAME.test(c.name);
