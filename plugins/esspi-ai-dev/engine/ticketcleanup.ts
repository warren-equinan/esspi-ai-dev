// Cleanup of a COMPLETED collaborative ticket (Beta.17). Deterministic; no model, no network, no new service, no new approval.
//
// WHEN: only after every one of these holds, read from ESSPI's own state (never from a message, never from a team number): the provider CONFIRMED that the parent PR is merged (the engine's
// merge detection set the lead to COMPLETED from `mergedAt` + MERGED), every worker is INTEGRATED and has its integration record, the integrated result's final verification passed, and
// Blueprint's completion, where the ticket has one, is validated. An open PR, one waiting for CI, review or merge, or a ticket with a worker still running never starts it.
//
// WHAT (this file, Phase 4): (1) ARCHIVE first - every member's outcome, run folder and the ticket's final report and metrics are saved centrally (idempotent, best effort, never blocks);
// (2) the final summary stays on screen for `ticket.summarySeconds` (15 by default); (3) only then THIS ticket's Live Monitor views (the lead's and its workers') are retired and the lead's
// session shows READY FOR NEXT TASK. The record of each worker's terminal (task id, launch request ids, session ids) is prepared here for the launcher to close in Phase 5; with a launcher that
// cannot close, or with `ticket.closeWorkerTerminals: false`, the developer is told, and nothing waits on it.
//
// WHAT IT NEVER DOES: delete or touch a branch, a worktree or a project file; remove the view of any other ticket, independent team or manual session; keep the watcher alive for long; hold a
// team slot (the slots were released at INTEGRATED / COMPLETED already, and a session left open in an old worktree has no authority: callerauth binds a session to ITS task id and refuses an ended
// task). Everything is keyed by immutable ids (lead task id, ticket id, the merge's own time), re-checked before each step, idempotent and safe to repeat after a crash.
import { join } from "node:path";
import { atomicWrite, ensureDir, LockBusyError, tryLock } from "./fsx.ts";
import { beta14TicketProblem } from "./compat.ts";
import { launcherCanClose } from "./launch.ts";
import { CHECK_TTL_MS, CLOSE_TTL_MS, CONFIRM_TTL_MS, MAX_BUSY, QUIET_MS, expireCloses, requestClose } from "./launchclose.ts";
import { retireView } from "./livemon.ts";
import { checkpointRunDir } from "./rundir.ts";
import type { Store } from "./state.ts";
import { collectTicketReport } from "./ticketreport.ts";
import { computeTicketMetrics } from "./ticketmetrics.ts";
import { hasTicketSchema, teamKey, type CleanupWorker, type State, type Task, type TicketCleanup } from "./types.ts";
import { now, sha256 } from "./util.ts";

/** A COMPLETED ticket older than this when the cleanup first sees it (an older release's ticket) is left exactly as it is. */
export const CLEANUP_WINDOW_MS = 24 * 3600_000;
/** The watcher stays for a cleanup that is due, never longer than this beyond its summary window (the next esspi command finishes the rest). */
const WATCH_GRACE_MS = 120_000;
const ENDED = ["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"];

export type Gate = { ok: true } | { ok: false; reason: string };
const no = (reason: string): Gate => ({ ok: false, reason });

/** May the cleanup of this ticket start? Pure; reads only the state it is given. */
export function cleanupGate(s: State, lead: Task): Gate {
  const tk = lead.ticket;
  if (!tk || tk.role !== "parent") return no("not a ticket lead");
  if (lead.state !== "COMPLETED") return no(`the ticket lead is ${lead.state}, not COMPLETED`);
  if (!(lead.pr?.state === "MERGED" && lead.pr.mergedAt)) return no("the provider has not confirmed that the parent PR is merged");
  for (const id of tk.children ?? []) {
    const k = s.tasks[id];
    if (!k) return no(`worker ${id} has no record`);
    if (k.state !== "INTEGRATED") return no(`team ${k.team} is ${k.state}, not INTEGRATED`);
    if (!(tk.integrations ?? []).some((i) => i.child === id)) return no(`team ${k.team} has no integration record`);
  }
  if (!lead.verification?.passed) return no("the integrated result's final verification has not passed");
  if (lead.completion && lead.completion.state !== "validated") return no("Blueprint's completion is not validated");
  return { ok: true };
}

/** One id per completed ticket: a record of an old ticket can never be applied to another one. */
export const cleanupIdOf = (lead: Task): string => sha256(`${lead.id}|${lead.ticket?.ticketId}|${lead.pr?.mergedAt}`).slice(0, 24);

export interface CleanupReport { lead: string; ticketId: string; status: TicketCleanup["status"] | "WAITING" | "SKIPPED" | "BUSY"; note?: string; changed: boolean }

/** The ticket's own members, each re-checked against the ticket id: the lead, then its children. Anything that is not exactly this ticket's is not returned. */
function membersOf(s: State, lead: Task): Task[] {
  const tid = lead.ticket!.ticketId;
  const kids = (lead.ticket!.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t && t.ticket?.role === "child" && t.ticket.parent === lead.id && t.ticket.ticketId === tid);
  return [lead, ...kids];
}

/** What is known about each worker's terminal, bound to the ids it was launched with. Only a launcher report (`reportedAt`) says a terminal was opened. */
function workersOf(s: State, lead: Task, closeOn: boolean, canClose: boolean): CleanupWorker[] {
  const out: CleanupWorker[] = [];
  for (const id of lead.ticket!.children ?? []) {
    const k = s.tasks[id]; if (!k) continue;
    const e = s.launches?.[id];
    const launches = e ? [...e.previous, e.current].filter((l) => l.taskId === id && l.sessionId && l.reportedAt && (l.status === "launched" || l.status === "confirmed" || l.status === "superseded")).map((l) => ({ requestId: l.requestId, sessionId: l.sessionId, generation: l.generation })) : [];
    let terminal: CleanupWorker["terminal"]; let note: string | undefined;
    if (!launches.length) { terminal = "NOT_OURS"; note = "no terminal opened by ESSPI's launcher is known for this worker"; }
    else if (!closeOn) { terminal = "KEPT"; note = "ticket.closeWorkerTerminals is off: its terminal stays open"; }
    else if (!canClose) { terminal = "MANUAL"; note = "the installed launcher cannot close terminals: close it yourself when you no longer need it (its work is integrated and kept)"; }
    else terminal = "PENDING";
    out.push({ taskId: id, team: k.team, key: k.ticket?.key ?? "", worktree: k.worktree, launches, terminal, ...(note ? { note } : {}) });
  }
  return out;
}

/** Save everything that is about to lose its live view: each member's outcome (agents, tokens, final facts) and run folder, and the ticket's own final report and metrics. Best effort, idempotent. */
function archiveTicket(store: Store, s: State, lead: Task): string {
  const at = now();
  for (const m of membersOf(s, lead)) { try { checkpointRunDir(store, m); } catch { /* a recovery copy never blocks the cleanup */ } }
  try {
    const dir = join(store.ctx.stateDir, "tasks", lead.id); ensureDir(dir);
    let report: unknown = null; let metrics: unknown = null;
    try { report = collectTicketReport(store, lead, at); } catch { /* the facts below still stand */ }
    try { metrics = computeTicketMetrics(store, lead, at); } catch { /* the facts below still stand */ }
    atomicWrite(join(dir, "ticket-final.json"), JSON.stringify({ v: 1, at, ticketId: lead.ticket!.ticketId, lead: lead.id, pr: lead.pr ? { number: lead.pr.number, state: lead.pr.state, mergedAt: lead.pr.mergedAt } : null, report, metrics }));
  } catch { /* best effort */ }
  return at;
}

/** One deterministic step for one ticket. Safe to run any number of times, from any process: it re-reads the state and does only what the record says is next. */
function step(store: Store, leadId: string, nowMs: number): CleanupReport {
  const s = store.read(); const lead = s.tasks[leadId];
  const rep = (status: CleanupReport["status"], changed: boolean, note?: string): CleanupReport => ({ lead: leadId, ticketId: lead?.ticket?.ticketId ?? "", status, changed, ...(note ? { note } : {}) });
  if (!lead?.ticket || lead.ticket.role !== "parent") return rep("SKIPPED", false, "not a ticket lead");
  let c = lead.ticket.cleanup;

  if (!c) {
    const g = cleanupGate(s, lead);
    if (!g.ok) return rep("WAITING", false, g.reason);
    if (nowMs - Date.parse(lead.updatedAt) > CLEANUP_WINDOW_MS) return rep("SKIPPED", false, "completed long before this release; left as it is");
    const cfg = store.config().ticket;
    const archivedAt = archiveTicket(store, s, lead);                                  // FIRST: nothing is retired before its history is safe
    const rec: TicketCleanup = {
      v: 1, id: cleanupIdOf(lead), ticketId: lead.ticket.ticketId, leadTaskId: lead.id, status: cfg.retireMonitor ? "SUMMARY" : "KEPT",
      mergedAt: lead.pr!.mergedAt!, ...(lead.pr!.number !== undefined ? { prNumber: lead.pr!.number } : {}),
      startedAt: now(), summaryUntil: new Date(nowMs + cfg.summarySeconds * 1000).toISOString(), archivedAt, retired: [],
      workers: workersOf(s, lead, cfg.closeWorkerTerminals, launcherCanClose()),
      ...(cfg.retireMonitor ? {} : { note: "ticket.retireMonitor is off: the final views stay" }),
    };
    const made = store.mutate((st) => {
      const l = st.tasks[leadId]; if (!l?.ticket || l.ticket.cleanup || l.state !== "COMPLETED" || cleanupIdOf(l) !== rec.id) return false;
      l.ticket.cleanup = rec; return true;
    });
    if (made) store.event("ticket-cleanup", { lead: leadId, ticket: rec.ticketId, status: rec.status, id: rec.id });
    c = store.read().tasks[leadId]?.ticket?.cleanup; if (!c) return rep("WAITING", false, "another process is starting the cleanup");
    if (c.status === "KEPT") return closeStep(store, leadId, nowMs, rep("KEPT", made, c.note));
  }

  if (c.id !== cleanupIdOf(lead) || c.leadTaskId !== lead.id) return rep("SKIPPED", false, "the cleanup record does not belong to this ticket");      // never act on a record that is not this ticket's own
  if (c.status === "RETIRED" || c.status === "KEPT") return closeStep(store, leadId, nowMs, rep(c.status, false));
  if (c.status === "SUMMARY") {
    if (nowMs < Date.parse(c.summaryUntil)) return rep("SUMMARY", false, `the final summary stays until ${c.summaryUntil}`);
    const moved = store.mutate((st) => { const l = st.tasks[leadId]; const x = l?.ticket?.cleanup; if (!x || x.id !== c!.id || x.status !== "SUMMARY") return false; x.status = "RETIRING"; return true; });
    if (moved) store.event("ticket-cleanup", { lead: leadId, ticket: c.ticketId, status: "RETIRING", id: c.id });
  }

  // RETIRING (also the resumption of a pass that stopped half way): retire exactly this ticket's own views, then record it.
  const s2 = store.read(); const l2 = s2.tasks[leadId]; const c2 = l2?.ticket?.cleanup;
  if (!l2?.ticket || !c2 || c2.id !== c.id || c2.status !== "RETIRING") return rep(c2?.status ?? "WAITING", false);
  if (l2.state !== "COMPLETED") return rep("RETIRING", false, `the lead is ${l2.state}; nothing is retired`);
  const done: string[] = [];
  for (const m of membersOf(s2, l2)) {
    if (!ENDED.includes(m.state)) continue;                                               // a member that is still working keeps its view (it should not exist after the gate; checked anyway)
    retireView(store.ctx.stateDir, m, { ready: m.id === l2.id, now: now() });
    done.push(m.id);
  }
  store.mutate((st) => {
    const x = st.tasks[leadId]?.ticket?.cleanup; if (!x || x.id !== c!.id || x.status !== "RETIRING") return;
    x.status = "RETIRED"; x.retiredAt = now(); x.retired = [...new Set([...x.retired, ...done])];
  });
  store.event("ticket-cleanup", { lead: leadId, ticket: c.ticketId, status: "RETIRED", id: c.id, views: done.length });
  return closeStep(store, leadId, nowMs, rep("RETIRED", true));
}

/**
 * The terminals (launchclose.ts), after the summary window: expire requests nobody answered, then ask the launcher to close each worker's terminals that are still PENDING. Nothing here can fail a
 * cleanup, hold a slot or wait for the launcher; a worker that cannot be closed is MANUAL / LEFT_OPEN with the reason. Only the ticket's workers can ever be named (they are the record's own).
 */
function closeStep(store: Store, leadId: string, nowMs: number, r: CleanupReport): CleanupReport {
  try {
    const c0 = store.read().tasks[leadId]?.ticket?.cleanup; if (!c0 || nowMs < Date.parse(c0.summaryUntil)) return r;
    let changed = expireCloses(store, nowMs) > 0;
    for (const w of c0.workers) if (w.terminal === "PENDING" && requestClose(store, leadId, w.taskId, nowMs) !== "skipped") changed = true;
    return changed ? { ...r, changed: true } : r;
  } catch { return r; }
}

/** A cleanup is finished when its views are retired (or kept) and no terminal is still waiting for a request or an answer. */
const waiting = (w: { terminal: string }): boolean => w.terminal === "PENDING" || w.terminal === "REQUESTED" || w.terminal === "CLOSING";
const settled = (c: TicketCleanup): boolean => (c.status === "RETIRED" || c.status === "KEPT") && !c.workers.some(waiting);
/**
 * How long after the summary window ends the watcher may still count unfinished terminal work as work. The worst honest case is: a request (CLOSE_TTL_MS, never answered), or up to MAX_BUSY
 * busy answers a minute apart followed by one last request, plus the check/confirmation allowances. Past this bound NOTHING keeps a watcher alive: whatever is still waiting is ended by the
 * next `esspi` command (expireCloses) or stays as the developer's to close. Retries and expiry therefore never need a permanent background process.
 */
export const CLOSE_WATCH_MS = CLOSE_TTL_MS + MAX_BUSY * QUIET_MS + CHECK_TTL_MS + CONFIRM_TTL_MS + WATCH_GRACE_MS;

/**
 * One pass over every COMPLETED ticket that has not finished its cleanup (or one named lead). Never throws; a ticket that another process is already cleaning is left to it. Called from the
 * monitor's ticket pass (every `esspi` command and every watcher cycle), so nothing needs a process of its own.
 */
export function cleanupPass(store: Store, o: { lead?: string; nowMs?: number } = {}): CleanupReport[] {
  const out: CleanupReport[] = [];
  try {
    const s = store.read();
    if (!hasTicketSchema(s) || beta14TicketProblem(s)) return out;
    const nowMs = o.nowMs ?? Date.now();
    for (const lead of Object.values(s.tasks)) {
      if (lead.ticket?.role !== "parent") continue;
      if (o.lead && lead.id !== o.lead && lead.team !== teamKey(o.lead)) continue;
      const c = lead.ticket.cleanup;
      if (c ? settled(c) : lead.state !== "COMPLETED") continue;
      try {
        const r = tryLock(store.lockPath(`ticket-cleanup-${lead.id}`), () => step(store, lead.id, nowMs), { leaseMs: 120_000 });
        out.push(r ?? { lead: lead.id, ticketId: lead.ticket.ticketId, status: "BUSY", changed: false });
      } catch (e) {
        if (!(e instanceof LockBusyError)) out.push({ lead: lead.id, ticketId: lead.ticket.ticketId, status: "WAITING", changed: false, note: String((e as Error).message ?? e).slice(0, 160) });
      }
    }
  } catch { /* the monitor must never be affected */ }
  return out;
}

/** Is a cleanup due or running right now, within a bound? The watcher treats it as work only for this long, so a cleanup never keeps it alive. */
export function cleanupPending(s: State, nowMs = Date.now()): boolean {
  for (const lead of Object.values(s.tasks)) {
    if (lead.ticket?.role !== "parent") continue;
    const c = lead.ticket.cleanup;
    if (c) {
      const until = Date.parse(c.summaryUntil);
      if ((c.status === "SUMMARY" || c.status === "RETIRING") && nowMs < until + WATCH_GRACE_MS) return true;
      if (c.workers.some(waiting) && nowMs < until + CLOSE_WATCH_MS) return true;                  // a terminal request / retry / confirmation is due: bounded, then it is ended by the next command
      continue;
    }
    if (lead.state === "COMPLETED" && nowMs - Date.parse(lead.updatedAt) < WATCH_GRACE_MS && cleanupGate(s, lead).ok) return true;
  }
  return false;
}

/** The ticket's cleanup in words (for `esspi ticket cleanup`). */
export function cleanupText(store: Store, leadArg?: string): string {
  const s = store.read(); const out: string[] = [];
  const leads = Object.values(s.tasks).filter((t) => t.ticket?.role === "parent" && (leadArg ? t.id === leadArg || t.team === teamKey(leadArg) : t.state === "COMPLETED" || !!t.ticket.cleanup));
  if (!leads.length) return leadArg ? `${leadArg}: no completed ticket to clean up.` : "No completed ticket to clean up.";
  for (const lead of leads) {
    const c = lead.ticket!.cleanup;
    if (!c) { const g = cleanupGate(s, lead); out.push(`Ticket ${lead.ticket!.ticketId} (${lead.team}): cleanup ${g.ok ? "is due" : `has not started: ${g.reason}`}.`); continue; }
    out.push(`Ticket ${c.ticketId} (${lead.team}): cleanup ${c.status}${c.status === "SUMMARY" ? ` until ${c.summaryUntil}` : c.retiredAt ? ` at ${c.retiredAt}` : ""}; history archived ${c.archivedAt}. Branches, worktrees and project files were not touched.`);
    for (const w of c.workers) out.push(`  team ${w.team} [${w.key}] terminal: ${w.terminal}${w.note ? ` (${w.note})` : ""}`);
    if (c.workers.some((w) => w.terminal === "MANUAL" || w.terminal === "LEFT_OPEN")) out.push("  Terminals marked MANUAL or LEFT_OPEN are yours to close; nothing else depends on them (worktrees, branches and history are kept).");
  }
  return out.join("\n");
}
