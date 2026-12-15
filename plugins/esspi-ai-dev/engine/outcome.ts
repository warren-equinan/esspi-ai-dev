// tasks/<taskId>/outcome.json (Beta.10): the small, durable record of how a task ended.
//
// Almost everything about a finished task already lives in state.json and in tasks/<id>/ (plan, spec, verification, report, PR body). What does NOT survive is what the live
// monitor kept for the task's worktree: which agents ran, how often, and the token totals. That view is deleted when the worktree is cleaned up, so the outcome is saved
// BEFORE it can be: removeView() (the single place that deletes the view) calls writeOutcome() first, and so do the places where a task ends.
//
// Safe by construction: best effort (never throws, never blocks), idempotent (rewriting the same facts changes nothing), atomic, and it holds no transcript, no path, no prompt
// and no free text; only counts, roles, ids and SHAs. A snapshot taken after the monitor view is gone keeps the agent data an earlier snapshot saved.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, ensureDir } from "./fsx.ts";
import { TERMINAL_STATES, type Task } from "./types.ts";
import { okBranch, okFeatureId, okJira, okPath, okPr, okSha } from "./historytext.ts";

/** Provider id and a "workspace/repo" name made only of safe characters; anything else is dropped. */
export function okHost(h: unknown): Outcome["host"] {
  const o = h as { provider?: unknown; repo?: unknown } | null | undefined;
  if (!o || (o.provider !== "github" && o.provider !== "bitbucket-cloud")) return undefined;
  return { provider: o.provider, ...(typeof o.repo === "string" && /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(o.repo) ? { repo: o.repo } : {}) };
}

export interface Outcome {
  v: 1;
  taskId: string;
  team: string;
  final: boolean;                 // the task is over (COMPLETED or CANCELLED); false = a checkpoint taken while it was still open
  state: string;
  writtenAt: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  jira?: string[];
  feature?: { id?: string; planned: boolean };
  branch?: string;
  targetRef?: string;
  baseSha?: string;
  headSha?: string;
  mergeCommit?: string;
  pr?: { number: number; state?: string; mergedAt?: string };
  /** Which Git host the PR lives on (Beta.12). Older records have none: shown as "not recorded". */
  host?: { provider: "github" | "bitbucket-cloud"; repo?: string };
  planFiles: string[];
  verification?: { passed: boolean; requiredCount: number; findings: number; at: string };
  revisions: { feedbackCycles: number; repairCycles: number; entries: number };
  /** Merge conflicts that were resolved (Beta.11): which files, whether the developer approved the resolution or the engine's minor rules plus the config allowed it, and the SHAs. */
  conflicts?: Array<{ at: string; via?: "auto" | "approved"; kind: "minor" | "substantive"; files: string[]; targetSha?: string; newHead?: string }>;
  agents?: Array<{ role: string; count: number; tokens?: number }>;
  tokens?: { input: number; output: number; cacheRead: number; cacheCreate: number; messages: number };
  sessions?: number;
  agentsRecorded: boolean;        // false = the monitor view was already gone (or never existed) when the snapshot was taken
}

export const outcomeFile = (stateDir: string, taskId: string): string => join(stateDir, "tasks", taskId, "outcome.json");
/** Where the live monitor keeps a task's view (same path as livemon.viewDirOf; kept here to avoid a circular import, and pinned by a test). */
const viewDir = (stateDir: string, taskId: string): string => join(stateDir, "monitor", taskId);

const readQuiet = <T>(file: string): T | null => { try { return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : null; } catch { return null; } };
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const ROLE = /^[a-z][a-z0-9-]{0,30}$/;

/** Read an outcome back, re-validating every field (a hand-edited or corrupt file yields null, never an exception or an unvalidated value). */
export function readOutcome(stateDir: string, taskId: string): Outcome | null {
  const o = readQuiet<Partial<Outcome>>(outcomeFile(stateDir, taskId));
  if (!o || o.v !== 1 || o.taskId !== taskId || typeof o.state !== "string" || typeof o.startedAt !== "string") return null;
  const agents = Array.isArray(o.agents) ? o.agents.filter((a) => a && typeof a.role === "string" && ROLE.test(a.role)).map((a) => ({ role: a.role, count: num(a.count), ...(a.tokens !== undefined ? { tokens: num(a.tokens) } : {}) })).slice(0, 20) : undefined;
  return {
    v: 1, taskId, team: String(o.team ?? "").replace(/\D/g, "").slice(0, 6), final: o.final === true, state: o.state.slice(0, 40), writtenAt: String(o.writtenAt ?? ""), startedAt: o.startedAt,
    finishedAt: typeof o.finishedAt === "string" ? o.finishedAt : undefined, durationMs: o.durationMs === undefined ? undefined : num(o.durationMs),
    jira: Array.isArray(o.jira) ? o.jira.filter(okJira).slice(0, 5) : undefined,
    feature: o.feature && typeof o.feature === "object" ? { id: okFeatureId(o.feature.id) ? o.feature.id : undefined, planned: o.feature.planned === true } : undefined,
    branch: okBranch(o.branch) ? o.branch : undefined, targetRef: okBranch(o.targetRef) ? o.targetRef : undefined, baseSha: okSha(o.baseSha) ? o.baseSha : undefined,
    headSha: okSha(o.headSha) ? o.headSha : undefined, mergeCommit: okSha(o.mergeCommit) ? o.mergeCommit : undefined,
    pr: o.pr && okPr(o.pr.number) ? { number: o.pr.number, state: typeof o.pr.state === "string" ? o.pr.state.slice(0, 12) : undefined, mergedAt: typeof o.pr.mergedAt === "string" ? o.pr.mergedAt.slice(0, 40) : undefined } : undefined,
    host: okHost(o.host),
    planFiles: Array.isArray(o.planFiles) ? o.planFiles.filter(okPath).slice(0, 60) : [],
    verification: o.verification && typeof o.verification === "object" ? { passed: o.verification.passed === true, requiredCount: num(o.verification.requiredCount), findings: num(o.verification.findings), at: String(o.verification.at ?? "") } : undefined,
    revisions: { feedbackCycles: num(o.revisions?.feedbackCycles), repairCycles: num(o.revisions?.repairCycles), entries: num(o.revisions?.entries) },
    conflicts: Array.isArray(o.conflicts) ? o.conflicts.filter((c) => c && typeof c.at === "string").slice(0, 10).map((c) => ({ at: c.at.slice(0, 40), via: c.via === "auto" ? "auto" as const : c.via === "approved" ? "approved" as const : undefined, kind: c.kind === "minor" ? "minor" as const : "substantive" as const, files: Array.isArray(c.files) ? c.files.filter(okPath).slice(0, 12) : [], targetSha: okSha(c.targetSha) ? c.targetSha : undefined, newHead: okSha(c.newHead) ? c.newHead : undefined })) : undefined,
    agents, tokens: o.tokens ? { input: num(o.tokens.input), output: num(o.tokens.output), cacheRead: num(o.tokens.cacheRead), cacheCreate: num(o.tokens.cacheCreate), messages: num(o.tokens.messages) } : undefined,
    sessions: o.sessions === undefined ? undefined : num(o.sessions), agentsRecorded: o.agentsRecorded === true,
  };
}

interface AgentsFileLite { agents?: Record<string, { role?: string }> }
interface TokensFileLite { task?: Partial<NonNullable<Outcome["tokens"]>>; perAgent?: Record<string, number>; sessions?: number }

/** Compute the outcome from the task record, the monitor view while it still exists, and the previous snapshot (whose agent data is kept once the view is gone). */
export function buildOutcome(stateDir: string, task: Task, prev: Outcome | null = null): Outcome {
  const final = (TERMINAL_STATES as readonly string[]).includes(task.state);
  const startedAt = task.createdAt;
  const finishedAt = final ? task.updatedAt : undefined;
  const dir = viewDir(stateDir, task.id);
  const agentsFile = readQuiet<AgentsFileLite>(join(dir, "agents.json"));
  const tokensFile = readQuiet<TokensFileLite>(join(dir, "tokens.json"));
  let agents: Outcome["agents"] | undefined; let tokens: Outcome["tokens"] | undefined; let sessions: number | undefined; let recorded = false;
  if (agentsFile?.agents && typeof agentsFile.agents === "object") {
    const byRole = new Map<string, { count: number; tokens: number }>();
    for (const [id, a] of Object.entries(agentsFile.agents)) {
      const role = typeof a?.role === "string" && ROLE.test(a.role) ? a.role : "other";
      const e = byRole.get(role) ?? { count: 0, tokens: 0 };
      e.count += 1; e.tokens += num(tokensFile?.perAgent?.[id]);
      byRole.set(role, e);
    }
    agents = [...byRole.entries()].map(([role, e]) => ({ role, count: e.count, ...(tokensFile?.perAgent ? { tokens: e.tokens } : {}) })).sort((a, b) => a.role.localeCompare(b.role)).slice(0, 20);
    recorded = true;
  }
  if (tokensFile?.task) { const t = tokensFile.task; tokens = { input: num(t.input), output: num(t.output), cacheRead: num(t.cacheRead), cacheCreate: num(t.cacheCreate), messages: num(t.messages) }; sessions = num(tokensFile.sessions); recorded = true; }
  if (!recorded && prev?.agentsRecorded) { agents = prev.agents; tokens = prev.tokens; sessions = prev.sessions; recorded = true; }     // the view is gone: keep what an earlier snapshot saved
  const v = task.verification;
  const out: Outcome = {
    v: 1, taskId: task.id, team: task.team, final, state: task.state, writtenAt: new Date().toISOString(), startedAt, finishedAt,
    durationMs: finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) || undefined : undefined,
    jira: task.jira?.filter(okJira), feature: task.feature ? { id: task.feature.id === undefined ? undefined : String(task.feature.id), planned: task.feature.planned } : undefined,
    branch: okBranch(task.branch) ? task.branch : undefined, targetRef: okBranch(task.targetRef) ? task.targetRef : undefined, baseSha: okSha(task.baseSha) ? task.baseSha : undefined,
    headSha: okSha(task.pr?.headSha) ? task.pr?.headSha : okSha(task.report?.headSha) ? task.report?.headSha : undefined,
    mergeCommit: okSha(task.pr?.mergeCommit) ? (task.pr?.mergeCommit as string) : undefined,
    pr: task.pr && okPr(task.pr.number) ? { number: task.pr.number!, state: task.pr.state, mergedAt: task.pr.mergedAt ?? undefined } : undefined,
    host: okHost(task.hosting),
    planFiles: (task.plan?.files ?? []).filter(okPath).slice(0, 60),
    verification: v ? { passed: v.passed, requiredCount: v.requiredCount, findings: v.findings.length, at: v.at } : undefined,
    revisions: { feedbackCycles: task.feedbackCycles ?? 0, repairCycles: task.retries, entries: task.revisionLog?.length ?? 0 },
    conflicts: (task.conflictLog ?? []).filter((c) => c.state === "resolved").slice(-10).map((c) => ({ at: c.at, via: c.via, kind: c.kind, files: c.files.filter(okPath).slice(0, 12), targetSha: okSha(c.targetSha) ? c.targetSha : undefined, newHead: okSha(c.newHead) ? c.newHead : undefined })),
    agents, tokens, sessions, agentsRecorded: recorded,
  };
  return out;
}

const stable = (o: Outcome): string => JSON.stringify({ ...o, writtenAt: "" });

/**
 * Save the outcome. Idempotent: identical facts are not rewritten; a final snapshot is never replaced by a non-final one. Never throws.
 * Callers hold no lock on it: two writers compute the same facts and the write is an atomic rename.
 */
export function writeOutcome(stateDir: string, task: Task): Outcome | null {
  try {
    const prev = readOutcome(stateDir, task.id);
    const next = buildOutcome(stateDir, task, prev);
    if (prev?.final && !next.final) return prev;
    if (prev && stable(prev) === stable(next)) return prev;
    ensureDir(join(stateDir, "tasks", task.id));
    atomicWrite(outcomeFile(stateDir, task.id), `${JSON.stringify(next, null, 1)}\n`);
    return next;
  } catch { return null; }
}
