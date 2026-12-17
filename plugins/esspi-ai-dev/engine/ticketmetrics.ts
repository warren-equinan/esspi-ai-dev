// Metrics of a collaborative ticket (Beta.14, Phase 6). Deterministic: every figure is computed from recorded facts (the state timelines of the lead and of each worker, the
// mailbox, the launch records, the events log, and the Claude transcripts the hooks linked). Nothing is estimated, and nothing is asked of a model.
//
// WALL CLOCK vs CUMULATIVE. Workers run in parallel, so two different numbers answer two different questions and they are never mixed:
//   wall-clock     how long the ticket (or a phase of it) took on the clock. A phase's wall-clock time is the UNION of the workers' intervals: ten minutes in which three workers
//                  all develop is ten minutes of worker execution on the clock.
//   cumulative     the sum over workers of the time each one spent in that phase: the same ten minutes is thirty cumulative worker-minutes.
// The lead's own time is reported ONLY on the lead's lines (planning, approval waiting, integrated verification, ...). It is never added to a worker's time, and a worker's time is
// never added to the lead's, so parent and child execution is not counted twice. Independent teams are not touched: `computeMetrics` (metrics.ts) is unchanged for them.
//
// Token usage is reported ONLY from real transcripts linked by hooks. A task that never had a linked session has no figure; the total then says it is PARTIAL (or absent) instead
// of guessing, and a transcript linked to two tasks is counted once. There is no estimate of manual development time or of "tokens saved".
import { existsSync, readFileSync } from "node:fs";
import { tokensFromTranscript, transcriptFiles, type TokenTotals } from "./metrics.ts";
import type { Store } from "./state.ts";
import type { State, Task, TaskState } from "./types.ts";
import { PLANNING_STATES } from "./workflow.ts";

const APPROVAL_WAIT: readonly TaskState[] = ["WAITING_PLAN_APPROVAL", "WAITING_REVISION_APPROVAL", "WAITING_PR_CREATION_APPROVAL"];
const EXTERNAL_WAIT: readonly TaskState[] = ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];
const EXECUTING: readonly TaskState[] = ["DEVELOPING", "REVISING"];
const VERIFYING: readonly TaskState[] = ["VERIFYING", "ADVANCED_REVIEW"];

export interface Interval { from: number; to: number }
const ms = (iso: string): number => Date.parse(iso);
/** The time a task spent in any of `states`, as intervals (the last entry of a finished task is its end, not a stay). */
export function stayIntervals(t: Task, states: readonly TaskState[], endMs: number): Interval[] {
  const h = t.history ?? [{ state: t.state, at: t.createdAt }]; const out: Interval[] = [];
  h.forEach((e, i) => { if (!states.includes(e.state)) return; const from = ms(e.at); const to = i + 1 < h.length ? ms(h[i + 1]!.at) : endMs; if (Number.isFinite(from) && Number.isFinite(to) && to > from) out.push({ from, to }); });
  return out;
}
export const unionOf = (all: Interval[]): Interval[] => {
  const s = [...all].sort((a, b) => a.from - b.from); const out: Interval[] = [];
  for (const iv of s) { const last = out[out.length - 1]; if (last && iv.from <= last.to) last.to = Math.max(last.to, iv.to); else out.push({ ...iv }); }
  return out;
};
export const lengthOf = (all: Interval[]): number => all.reduce((n, iv) => n + (iv.to - iv.from), 0) / 1000;
/** The most intervals that overlap at any moment (the peak number of workers working at once). */
export function maxOverlap(sets: Interval[][]): number {
  const ev: Array<[number, number]> = []; for (const set of sets) for (const iv of set) { ev.push([iv.from, 1]); ev.push([iv.to, -1]); }
  ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]); let cur = 0, best = 0; for (const [, d] of ev) { cur += d; if (cur > best) best = cur; }
  return best;
}

interface EventRow { kind: string; ticket?: string; task?: string; code?: string; merged?: boolean }
function ticketEvents(store: Store, ticketId: string, taskIds: Set<string>): EventRow[] {
  const out: EventRow[] = []; if (!existsSync(store.eventsFile)) return out;
  let text = ""; try { text = readFileSync(store.eventsFile, "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    if (!line) continue; if (!/"kind":"(integration-refused|sync-refused|handoff-refused|sync-child|handoff|integrated|session-unrestricted|session-restricted-resume|mail-wake)"/.test(line)) continue;
    try { const e = JSON.parse(line) as EventRow; if (e.ticket === ticketId || (e.task && taskIds.has(e.task))) out.push(e); } catch { /* skip a damaged line */ }
  }
  return out;
}

export interface WorkerMetrics {
  key: string; team: string; taskId: string; state: TaskState; dependsOn: string[];
  executionSeconds: number; verificationSeconds: number; dependencyWaitSeconds: number; startupSeconds: number; handoffToIntegratedSeconds: number | null;
  sessionStarts: number; sessionResumes: number; pausedTransitions: number; unexpectedSessionEnds: number;
}
export interface TicketMetrics {
  ticketId: string; title: string; lead: { team: string; taskId: string; state: TaskState }; asOf: string; finished: boolean;
  /** On the clock. Phases of the workers are the UNION of the workers' intervals. */
  wallClock: { totalSeconds: number; planningSeconds: number; humanApprovalWaitSeconds: number; externalWaitSeconds: number; workerExecutionSeconds: number; workerVerificationSeconds: number; integratedVerificationSeconds: number; handoffToIntegratedSeconds: number };
  /** Summed over workers; the lead's time is never in here. */
  cumulative: { workerExecutionSeconds: number; workerVerificationSeconds: number; dependencyWaitSeconds: number; handoffToIntegratedSeconds: number; parallelism: number | null };
  workers: { assigned: number; maxConcurrent: number; integrated: number; cancelled: number; perWorker: WorkerMetrics[] };
  sessions: { starts: number; resumes: number; pausedTransitions: number; unexpectedEnds: number; unrestrictedPauses: number };
  messages: { total: number; byKind: Record<string, number>; actionable: number; handedToClaudeCode: number; acknowledged: number; stillQueued: number; automaticWakeUps: number; rateLimitedWakeUps: number; sessionsOutOfWakeUps: number };
  integration: { integrations: number; retries: number; conflicts: number; refusedByCode: Record<string, number>; scopeViolations: number };
  outcome: { leadState: TaskState; blueprintCompletion: string; pullRequest: { number?: number; state?: string; url?: string } | null };
  tokens: { measured: boolean; complete: boolean; total: TokenTotals | null; byTask: Array<{ taskId: string; team: string; role: string; total: TokenTotals | null; sessionsLinked: number }>; note: string };
  warnings: string[];
}

const zero = (): TokenTotals => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0 });
const addT = (a: TokenTotals, b: TokenTotals): TokenTotals => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheCreate: a.cacheCreate + b.cacheCreate, messages: a.messages + b.messages });

export function ticketLeads(s: State): Task[] { return Object.values(s.tasks).filter((t) => t.ticket?.role === "parent"); }

export function computeTicketMetrics(store: Store, lead: Task, nowIso = new Date().toISOString()): TicketMetrics {
  const s = store.read(); const warnings: string[] = []; const tk = lead.ticket!; const nowMs = ms(nowIso);
  const kids = (tk.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t);
  const leadDone = ["COMPLETED", "CANCELLED"].includes(lead.state);
  const endOf = (t: Task): number => ((["COMPLETED", "CANCELLED", "INTEGRATED"] as string[]).includes(t.state) ? ms(t.updatedAt) : nowMs);
  if (!lead.history) warnings.push("No state timeline was recorded for the lead; timings are approximate.");
  const ids = new Set([lead.id, ...kids.map((k) => k.id)]);
  const events = ticketEvents(store, tk.ticketId, ids);

  // ---- the lead's own clock
  const leadEnd = endOf(lead);
  const planning = lengthOf(stayIntervals(lead, PLANNING_STATES, leadEnd));
  const approval = lengthOf(stayIntervals(lead, APPROVAL_WAIT, leadEnd)), external = lengthOf(stayIntervals(lead, EXTERNAL_WAIT, leadEnd));
  const integratedVerification = lengthOf(stayIntervals(lead, VERIFYING, leadEnd));

  // ---- the workers
  const perWorker: WorkerMetrics[] = []; const execSets: Interval[][] = []; const verSets: Interval[][] = []; const handSets: Interval[][] = [];
  let cumExec = 0, cumVer = 0, cumDep = 0, cumHand = 0;
  for (const k of kids) {
    const end = endOf(k); const d = (s.delegations ?? []).filter((x) => x.childTaskId === k.id).pop();
    const exec = stayIntervals(k, EXECUTING, end), ver = stayIntervals(k, VERIFYING, end), wait = stayIntervals(k, ["INITIALIZING"], end), hand = stayIntervals(k, ["DONE_CHILD"], end);
    const hasDeps = (d?.dependsOn.length ?? 0) > 0; const waitS = lengthOf(wait);
    const L = s.launches?.[k.id]; const recs = L ? [L.current, ...L.previous] : [];
    const w: WorkerMetrics = {
      key: k.ticket?.key ?? "?", team: k.team, taskId: k.id, state: k.state, dependsOn: d?.dependsOn ?? [],
      executionSeconds: lengthOf(exec), verificationSeconds: lengthOf(ver), dependencyWaitSeconds: hasDeps ? waitS : 0, startupSeconds: hasDeps ? 0 : waitS, handoffToIntegratedSeconds: k.state === "INTEGRATED" || k.state === "DONE_CHILD" ? lengthOf(hand) : null,
      sessionStarts: recs.filter((r) => r.mode === "start").length, sessionResumes: recs.filter((r) => r.mode === "resume").length,
      pausedTransitions: (k.history ?? []).filter((h) => h.state === "PAUSED").length, unexpectedSessionEnds: recs.filter((r) => r.liveness?.class === "unexpected" || r.liveness?.class === "recoverable").length,
    };
    perWorker.push(w); execSets.push(exec); verSets.push(ver); handSets.push(hand);
    cumExec += w.executionSeconds; cumVer += w.verificationSeconds; cumDep += w.dependencyWaitSeconds; cumHand += w.handoffToIntegratedSeconds ?? 0;
    if (!k.history) warnings.push(`Worker team ${k.team} has no state timeline; its timings are missing.`);
  }
  // A worker is "working" from its first development interval to its hand-off (or the end): that is what "concurrent workers" counts.
  const spans: Interval[][] = kids.map((k) => { const ex = stayIntervals(k, ["DEVELOPING", "REVISING", "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL"], endOf(k)); return ex.length ? [{ from: ex[0]!.from, to: ex[ex.length - 1]!.to }] : []; });
  const wallExec = lengthOf(unionOf(execSets.flat())), wallVer = lengthOf(unionOf(verSets.flat())), wallHand = lengthOf(unionOf(handSets.flat()));

  // ---- the mailbox
  const msgs = (s.mailbox?.messages ?? []).filter((m) => m.ticketId === tk.ticketId); const byKind: Record<string, number> = {};
  for (const m of msgs) byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
  const wakes = [...ids].map((id) => s.mailbox?.wake[id]).filter((w): w is NonNullable<typeof w> => !!w);

  // ---- integration (facts from the engine's own refusals and records)
  const refusedByCode: Record<string, number> = {};
  for (const e of events) if ((e.kind === "integration-refused" || e.kind === "sync-refused" || e.kind === "handoff-refused") && e.code) refusedByCode[e.code] = (refusedByCode[e.code] ?? 0) + 1;
  const syncs = events.filter((e) => e.kind === "sync-child" && e.merged).length;
  const retries = syncs + (refusedByCode.NEEDS_SYNC ?? 0) + (refusedByCode.MOVED ?? 0) + (refusedByCode.PARENT_DIRTY ?? 0) + (refusedByCode.STALE_VERIFICATION ?? 0);
  const conflicts = (refusedByCode.SYNC_CONFLICT ?? 0) + (byKind.conflict ?? 0);

  // ---- tokens: real transcripts only; a transcript linked to two tasks is counted once
  const seen = new Set<string>(); const byTask: TicketMetrics["tokens"]["byTask"] = []; let total = zero(); let measured = false; let complete = true;
  const sessionsOf = (id: string): string[] => { const m = new Map<string, string>(); for (const e of readEventsRaw(store)) if (e.kind === "session" && e.task === id && e.session && e.transcript) m.set(e.session, e.transcript); return [...m.values()]; };
  for (const t of [lead, ...kids]) {
    const transcripts = sessionsOf(t.id); let sum = zero(); let any = false;
    for (const tr of transcripts) for (const f of transcriptFiles(tr)) { if (seen.has(f)) continue; seen.add(f); const r = tokensFromTranscript(f, { from: t.createdAt, to: new Date(endOf(t)).toISOString() }); sum = addT(sum, r.total); any = true; }
    byTask.push({ taskId: t.id, team: t.team, role: t.ticket?.role ?? "?", total: any ? sum : null, sessionsLinked: transcripts.length });
    if (any) { measured = true; total = addT(total, sum); } else complete = false;
  }
  const note = !measured ? "No Claude session was linked to any task of this ticket (sessions are linked when a hook runs inside a task's worktree), so token usage is not available. Nothing is estimated." : complete ? "Measured from the linked Claude Code transcripts of every task (de-duplicated)." : "PARTIAL: only tasks with a linked session are included; the others have no measurement. Nothing is estimated.";

  const m = { startedMs: ms(lead.createdAt) };
  return {
    ticketId: tk.ticketId, title: lead.title, lead: { team: lead.team, taskId: lead.id, state: lead.state }, asOf: nowIso, finished: leadDone,
    wallClock: { totalSeconds: Math.max(0, (leadEnd - m.startedMs) / 1000), planningSeconds: planning, humanApprovalWaitSeconds: approval, externalWaitSeconds: external, workerExecutionSeconds: wallExec, workerVerificationSeconds: wallVer, integratedVerificationSeconds: integratedVerification, handoffToIntegratedSeconds: wallHand },
    cumulative: { workerExecutionSeconds: cumExec, workerVerificationSeconds: cumVer, dependencyWaitSeconds: cumDep, handoffToIntegratedSeconds: cumHand, parallelism: wallExec > 0 ? cumExec / wallExec : null },
    workers: { assigned: kids.length, maxConcurrent: maxOverlap(spans), integrated: kids.filter((k) => k.state === "INTEGRATED").length, cancelled: kids.filter((k) => k.state === "CANCELLED").length, perWorker },
    sessions: { starts: perWorker.reduce((n, w) => n + w.sessionStarts, 0), resumes: perWorker.reduce((n, w) => n + w.sessionResumes, 0), pausedTransitions: perWorker.reduce((n, w) => n + w.pausedTransitions, 0), unexpectedEnds: perWorker.reduce((n, w) => n + w.unexpectedSessionEnds, 0), unrestrictedPauses: events.filter((e) => e.kind === "session-unrestricted").length },
    messages: {
      total: msgs.length, byKind, actionable: msgs.filter((x) => x.actionable).length, handedToClaudeCode: msgs.filter((x) => x.deliveries > 0).length, acknowledged: msgs.filter((x) => x.actionable && x.status === "acked").length,
      stillQueued: msgs.filter((x) => x.status === "queued" || x.status === "delivered").length, automaticWakeUps: wakes.reduce((n, w) => n + w.count, 0), rateLimitedWakeUps: wakes.reduce((n, w) => n + (w.limited?.length ?? 0), 0), sessionsOutOfWakeUps: wakes.filter((w) => w.exhausted).length,
    },
    integration: { integrations: tk.integrations?.length ?? 0, retries, conflicts, refusedByCode, scopeViolations: refusedByCode.OUT_OF_SCOPE ?? 0 },
    outcome: { leadState: lead.state, blueprintCompletion: lead.completion ? `${lead.completion.state}${lead.completion.failure ? ` (failed: ${lead.completion.failure.reason.slice(0, 80)})` : ""}` : lead.state === "COMPLETING" ? "running" : "not started", pullRequest: lead.pr ? { number: lead.pr.number, state: lead.pr.state, url: lead.pr.url } : null },
    tokens: { measured, complete: measured && complete, total: measured ? total : null, byTask, note },
    warnings,
  };
}

function readEventsRaw(store: Store): Array<{ kind: string; task?: string; session?: string; transcript?: string }> {
  try { return readFileSync(store.eventsFile, "utf8").split("\n").filter((l) => l.includes('"kind":"session"')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

const fmtT = (s: number): string => (s >= 3600 ? `${(s / 3600).toFixed(1)}h` : s >= 60 ? `${(s / 60).toFixed(1)}m` : `${s.toFixed(0)}s`);
const fmtN = (n: number): string => n.toLocaleString("en-US");
export function formatTicketMetrics(m: TicketMetrics): string {
  const w = m.wallClock, c = m.cumulative;
  const L = [
    `Ticket ${m.ticketId} — ${m.title}  (lead ${m.lead.team}, ${m.lead.state}${m.finished ? "" : ", still open: figures are as of now"})`,
    `  WALL CLOCK (on the clock; workers run in parallel, so a phase is the union of their intervals): total ${fmtT(w.totalSeconds)} | planning ${fmtT(w.planningSeconds)} | human approval waiting ${fmtT(w.humanApprovalWaitSeconds)} | worker execution ${fmtT(w.workerExecutionSeconds)} | worker verification ${fmtT(w.workerVerificationSeconds)} | waiting to be integrated ${fmtT(w.handoffToIntegratedSeconds)} | integrated verification ${fmtT(w.integratedVerificationSeconds)} | CI/review/merge waiting ${fmtT(w.externalWaitSeconds)}`,
    `  CUMULATIVE (summed over workers; the lead's time is never in here): execution ${fmtT(c.workerExecutionSeconds)} | verification ${fmtT(c.workerVerificationSeconds)} | waiting on dependencies ${fmtT(c.dependencyWaitSeconds)}${c.parallelism === null ? "" : ` | parallelism ${c.parallelism.toFixed(2)}x (cumulative execution / wall-clock execution)`}`,
    `  workers: ${m.workers.assigned} assigned, at most ${m.workers.maxConcurrent} working at once, ${m.workers.integrated} integrated${m.workers.cancelled ? `, ${m.workers.cancelled} cancelled` : ""}`,
    ...m.workers.perWorker.map((x) => `    team ${x.team} [${x.key}] ${x.state}: execution ${fmtT(x.executionSeconds)}, verification ${fmtT(x.verificationSeconds)}${x.dependsOn.length ? `, waited on ${x.dependsOn.join("+")} ${fmtT(x.dependencyWaitSeconds)}` : ""}${x.handoffToIntegratedSeconds !== null ? `, handed off to integrated ${fmtT(x.handoffToIntegratedSeconds)}` : ""}; sessions started ${x.sessionStarts}, resumed ${x.sessionResumes}, paused ${x.pausedTransitions}x, unexpected ends ${x.unexpectedSessionEnds}`),
    `  sessions: ${m.sessions.starts} started, ${m.sessions.resumes} resumed, ${m.sessions.pausedTransitions} pause(s), ${m.sessions.unexpectedEnds} unexpected end(s)${m.sessions.unrestrictedPauses ? `, ${m.sessions.unrestrictedPauses} paused because the session was not restricted from native messaging` : ""}`,
    `  mail: ${m.messages.total} message(s) [${Object.entries(m.messages.byKind).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}]; ${m.messages.actionable} actionable; ${m.messages.handedToClaudeCode} handed to Claude Code (hook output written; NOT proof that a model read it); ${m.messages.acknowledged} actionable acknowledged by the recipient; ${m.messages.stillQueued} not yet acknowledged or shown`,
    `  wake-ups: ${m.messages.automaticWakeUps} automatic, ${m.messages.rateLimitedWakeUps} held back by the rate limit (still delivered later), ${m.messages.sessionsOutOfWakeUps} session(s) used up their budget`,
    `  integration: ${m.integration.integrations} integrated, ${m.integration.retries} retr${m.integration.retries === 1 ? "y" : "ies"} (syncs and refused-then-repeated), ${m.integration.conflicts} conflict event(s), ${m.integration.scopeViolations} scope violation(s) refused${Object.keys(m.integration.refusedByCode).length ? `; refusals by code: ${Object.entries(m.integration.refusedByCode).map(([k, v]) => `${k} ${v}`).join(", ")}` : ""}`,
    `  outcome: lead ${m.outcome.leadState}; Blueprint completion ${m.outcome.blueprintCompletion}; pull request ${m.outcome.pullRequest ? `${m.outcome.pullRequest.number !== undefined ? `#${m.outcome.pullRequest.number} ` : ""}${m.outcome.pullRequest.state ?? "unknown"}` : "none yet"}`,
  ];
  if (m.tokens.total) { const t = m.tokens.total; L.push(`  tokens (${m.tokens.complete ? "all tasks" : "PARTIAL"}): input ${fmtN(t.input)} | output ${fmtN(t.output)} | cache read ${fmtN(t.cacheRead)} | cache write ${fmtN(t.cacheCreate)} | ${t.messages} model calls`); for (const b of m.tokens.byTask) L.push(`    ${b.role === "parent" ? "lead " : "team "}${b.team}: ${b.total ? `in ${fmtN(b.total.input)} out ${fmtN(b.total.output)} (${b.total.messages} calls)` : "n/a (no linked session)"}`); }
  else L.push("  tokens: n/a");
  L.push(`  note: ${m.tokens.note}`, "  cost: n/a (not estimated). There is no estimate of manual effort or of tokens saved: only measured figures are shown.");
  for (const x of m.warnings) L.push(`  note: ${x}`);
  return L.join("\n");
}
