// Real metrics only. Everything here is measured from recorded facts (state timeline, approval records, hook events,
// Claude Code transcripts). Anything that cannot be measured is reported as null/"n/a": nothing is estimated or invented.
//
// Honest limits:
//  - Tokens come from the session transcripts that were linked to the task by hooks. Sessions that never ran a hook inside
//    the task's worktree are not linked, and the report says how many sessions it saw.
//  - Cost in USD is NOT computed here (price tables go stale). `claude -p --output-format json` reports real cost; the
//    benchmark harness records that figure. In-session metrics report tokens only.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Store } from "./state.ts";
import type { Task, TaskState } from "./types.ts";
import { isInside, resolveRepo } from "./paths.ts";

export interface TokenTotals { input: number; output: number; cacheRead: number; cacheCreate: number; messages: number }
const zero = (): TokenTotals => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0 });
const add = (a: TokenTotals, b: TokenTotals): TokenTotals => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheCreate: a.cacheCreate + b.cacheCreate, messages: a.messages + b.messages });

/**
 * Sum assistant-message usage from one transcript file. A single API message is written as SEVERAL records (one per content
 * block) with identical usage, so records are de-duplicated by message id; summing naively over-counts roughly 3x.
 * Optionally restrict to records inside [from, to].
 */
export function tokensFromTranscript(file: string, range: { from?: string; to?: string } = {}): { total: TokenTotals; byModel: Record<string, TokenTotals> } {
  const best = new Map<string, { model: string; u: Record<string, number> }>();
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return { total: zero(), byModel: {} }; }
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let o: { type?: string; timestamp?: string; uuid?: string; message?: { id?: string; model?: string; usage?: Record<string, number> } };
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "assistant" || !o.message?.usage) continue;
    if (range.from && o.timestamp && o.timestamp < range.from) continue;
    if (range.to && o.timestamp && o.timestamp > range.to) continue;
    const id = o.message.id ?? o.uuid ?? line.slice(0, 64);
    const prev = best.get(id);
    const u = o.message.usage;
    // Keep the record with the largest output count (the final streamed value); identical usage otherwise.
    if (!prev || (u.output_tokens ?? 0) >= (prev.u.output_tokens ?? 0)) best.set(id, { model: o.message.model ?? "unknown", u });
  }
  const byModel: Record<string, TokenTotals> = {};
  let total = zero();
  for (const { model, u } of best.values()) {
    const t: TokenTotals = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheCreate: u.cache_creation_input_tokens ?? 0, messages: 1 };
    byModel[model] = add(byModel[model] ?? zero(), t);
    total = add(total, t);
  }
  return { total, byModel };
}

/** A session's main transcript plus every sub-agent transcript stored beside it. */
export function transcriptFiles(mainTranscript: string): string[] {
  const files = existsSync(mainTranscript) ? [mainTranscript] : [];
  const subDir = join(dirname(mainTranscript), basename(mainTranscript, ".jsonl"), "subagents");
  if (existsSync(subDir)) for (const f of readdirSync(subDir)) if (f.endsWith(".jsonl")) files.push(join(subDir, f));
  return files;
}

// ---- recording (called from hooks; must be cheap and must never throw) -----------------------------------
export function recordHookActivity(input: { cwd?: string; session_id?: string; transcript_path?: string; tool_name?: string; tool_input?: Record<string, unknown>; agent_type?: string }, what: "session" | "agent-call"): void {
  try {
    if (!input.cwd) return;
    const store = new Store(resolveRepo(input.cwd));
    if (!existsSync(store.stateFile)) return;
    const task = Object.values(store.read().tasks).find((t) => t.state !== "COMPLETED" && t.state !== "CANCELLED" && isInside(input.cwd!, t.worktree));
    if (!task) return;
    if (what === "agent-call") {
      const role = String(input.tool_input?.subagent_type ?? "").replace(/^.*:/, "") || "unknown";
      store.event("agent-call", { task: task.id, role, session: input.session_id });
    }
    if (input.session_id && input.transcript_path) {
      const seen = existsSync(store.eventsFile) && readFileSync(store.eventsFile, "utf8").includes(`"session":"${input.session_id}","transcript"`);
      if (!seen) store.event("session", { task: task.id, session: input.session_id, transcript: input.transcript_path });
    }
  } catch { /* metrics must never affect the workflow */ }
}

// ---- computation ----------------------------------------------------------------------------------------
const APPROVAL_WAIT: TaskState[] = ["WAITING_PLAN_APPROVAL", "WAITING_REVISION_APPROVAL", "WAITING_PR_CREATION_APPROVAL"];
const EXTERNAL_WAIT: TaskState[] = ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];
const STOPPED: TaskState[] = ["PAUSED", "BLOCKED"];

export interface TaskMetrics {
  taskId: string; team: string; title: string; state: TaskState;
  elapsedSeconds: number;
  activeSeconds: number; approvalWaitSeconds: number; externalWaitSeconds: number; stoppedSeconds: number;
  revisionCycles: number; retries: number;
  approvals: Record<string, number>;
  agentCalls: Record<string, number>;
  verification: { passed: boolean; requiredChecks: number; findings: number } | null;
  tokens: { total: TokenTotals; byModel: Record<string, TokenTotals>; sessionsLinked: number; transcriptsRead: number } | null;
  costUsd: null; // never estimated here
  warnings: string[];
}

const secs = (a: string, b: string): number => Math.max(0, (Date.parse(b) - Date.parse(a)) / 1000);

export function computeMetrics(store: Store, task: Task, nowIso = new Date().toISOString()): TaskMetrics {
  const warnings: string[] = [];
  const hist = task.history ?? [{ state: task.state, at: task.createdAt }];
  if (!task.history) warnings.push("No state timeline recorded for this task (created before metrics existed); timings are approximate.");
  const terminal = task.state === "COMPLETED" || task.state === "CANCELLED";
  const end = terminal ? task.updatedAt : nowIso;
  let active = 0, approval = 0, external = 0, stopped = 0, revisions = 0;
  hist.forEach((h, i) => {
    const d = secs(h.at, hist[i + 1]?.at ?? end);
    if (h.state === "REVISING") revisions += 1;
    if (APPROVAL_WAIT.includes(h.state)) approval += d;
    else if (EXTERNAL_WAIT.includes(h.state)) external += d;
    else if (STOPPED.includes(h.state)) stopped += d;
    else if (!(terminal && i === hist.length - 1)) active += d;
  });

  const approvals: Record<string, number> = {};
  for (const a of store.read().approvals.filter((x) => x.taskId === task.id)) approvals[`${a.type}:${a.decision}`] = (approvals[`${a.type}:${a.decision}`] ?? 0) + 1;

  const agentCalls: Record<string, number> = {};
  const sessions = new Map<string, string>();
  if (existsSync(store.eventsFile)) {
    for (const line of readFileSync(store.eventsFile, "utf8").split("\n")) {
      if (!line.includes(task.id)) continue;
      try {
        const e = JSON.parse(line) as { kind: string; task?: string; role?: string; session?: string; transcript?: string };
        if (e.task !== task.id) continue;
        if (e.kind === "agent-call" && e.role) agentCalls[e.role] = (agentCalls[e.role] ?? 0) + 1;
        if (e.kind === "session" && e.session && e.transcript) sessions.set(e.session, e.transcript);
      } catch { /* skip a damaged line */ }
    }
  }

  let tokens: TaskMetrics["tokens"] = null;
  if (sessions.size) {
    let total = zero(); const byModel: Record<string, TokenTotals> = {}; let files = 0;
    for (const t of sessions.values()) {
      for (const f of transcriptFiles(t)) {
        files += 1;
        const r = tokensFromTranscript(f, { from: task.createdAt, to: end });
        total = add(total, r.total);
        for (const [m, v] of Object.entries(r.byModel)) byModel[m] = add(byModel[m] ?? zero(), v);
      }
    }
    tokens = { total, byModel, sessionsLinked: sessions.size, transcriptsRead: files };
    if (files === 0) warnings.push("Sessions were linked but their transcript files could not be found; tokens are n/a.");
  } else warnings.push("No Claude session was linked to this task (tokens n/a). Sessions are linked when a hook runs inside the task worktree.");

  return {
    taskId: task.id, team: task.team, title: task.title, state: task.state,
    elapsedSeconds: secs(task.createdAt, end), activeSeconds: active, approvalWaitSeconds: approval, externalWaitSeconds: external, stoppedSeconds: stopped,
    revisionCycles: revisions, retries: task.retries, approvals, agentCalls,
    verification: task.verification ? { passed: task.verification.passed, requiredChecks: task.verification.requiredCount, findings: task.verification.findings.length } : null,
    tokens, costUsd: null, warnings,
  };
}

const fmtT = (s: number): string => (s >= 3600 ? `${(s / 3600).toFixed(1)}h` : s >= 60 ? `${(s / 60).toFixed(1)}m` : `${s.toFixed(0)}s`);
const fmtN = (n: number): string => n.toLocaleString("en-US");

export function formatMetrics(m: TaskMetrics): string {
  const L = [`Team ${m.team} — ${m.title}  (${m.taskId}, ${m.state})`,
    `  elapsed ${fmtT(m.elapsedSeconds)} = active ${fmtT(m.activeSeconds)} + approval wait ${fmtT(m.approvalWaitSeconds)} + CI/review/merge wait ${fmtT(m.externalWaitSeconds)} + stopped ${fmtT(m.stoppedSeconds)}`,
    `  revision cycles ${m.revisionCycles} | retries ${m.retries} | approvals ${Object.entries(m.approvals).map(([k, v]) => `${k}×${v}`).join(", ") || "none"}`,
    `  agent calls ${Object.entries(m.agentCalls).map(([k, v]) => `${k}×${v}`).join(", ") || "none recorded"}`,
    m.verification ? `  verification: ${m.verification.passed ? "passed" : "NOT passed"} (${m.verification.requiredChecks} required checks, ${m.verification.findings} findings)` : "  verification: none"];
  if (m.tokens) {
    const t = m.tokens.total;
    L.push(`  tokens (from ${m.tokens.sessionsLinked} linked session(s), ${m.tokens.transcriptsRead} transcript file(s), de-duplicated): input ${fmtN(t.input)} | output ${fmtN(t.output)} | cache read ${fmtN(t.cacheRead)} | cache write ${fmtN(t.cacheCreate)} | ${t.messages} model calls`);
    for (const [model, v] of Object.entries(m.tokens.byModel)) L.push(`    ${model}: in ${fmtN(v.input)} out ${fmtN(v.output)} cacheR ${fmtN(v.cacheRead)} cacheW ${fmtN(v.cacheCreate)} (${v.messages} calls)`);
  } else L.push("  tokens: n/a");
  L.push("  cost: n/a (not estimated; use the benchmark harness, which records Claude Code's own reported cost)");
  for (const w of m.warnings) L.push(`  note: ${w}`);
  return L.join("\n");
}
