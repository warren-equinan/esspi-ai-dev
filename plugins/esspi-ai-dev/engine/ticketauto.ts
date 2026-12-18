// Automatic integration and worker synchronization (Beta.17). Deterministic; no model, no network, no new service.
//
// WHAT THIS IS: a thin driver over the operations that already exist. `integrateReady` finds the handed-off workers whose turn it is and calls the SAME integration the lead's
// `esspi ticket integrate` runs (integrateChildInner: ff-only, ticket lock, scope, dependency order, clean trees, spec contract, lead edit lock, crash recovery). When the ticket branch
// moved under a handed-off worker it brings that worker up to date with the SAME safe sync (a clean merge, never a resolution) and, unless the existing rule lets the old
// verification stay, sends the worker back to VERIFYING: fresh verification is required before it can be integrated.
//
// WHAT THIS IS NOT: it grants nothing, approves nothing and skips nothing. Integration is not an approval; Plan Approval, Revision Approval, final verification of the whole integrated
// result, Blueprint completion, PR Creation Approval and the human merge are all untouched. A worker that is still developing or verifying is never merged into (it brings itself up to
// date at its own hand-off); a conflict, a dirty tree, an out-of-scope change or a moved branch stops that worker and is SHOWN (ticket.autoNote), never worked around.
//
// WHEN IT RUNS: right after a worker's hand-off (in that command's own process: the worker's `esspi ticket handoff`), and on the watcher's ticket pass as a fallback (a lead that was
// dirty and is clean now, an integration interrupted by a crash). Concurrent runs serialize on one per-ticket lock and re-read the state inside the integration's own ticket lock,
// so the same worker is never integrated or synchronized twice. With `ticket.autoIntegrate: false` none of this runs and the lead integrates by hand, exactly as in Beta.16.
import { LockBusyError, withLock } from "./fsx.ts";
import { beta14TicketProblem } from "./compat.ts";
import { isParent } from "./role.ts";
import type { Store } from "./state.ts";
import { hasTicketSchema, teamKey, type Task } from "./types.ts";
import { now } from "./util.ts";
import { autoSyncChild, integrateQuiet, integrationOrderOf, leadRelayText, relayText } from "./ticket.ts";

export interface AutoReport {
  enabled: boolean;
  integrated: Array<{ team: string; key: string }>;
  synced: Array<{ team: string; key: string; reverify: boolean }>;
  started: string[];
  /** The first worker that could not move, and why (the engine's own refusal). */
  blocked?: { team: string; key: string; code: string; text: string };
  allIntegrated: boolean;
  /** Advice for whoever ran the command: who to tell over native messaging, and what is waiting. Courtesy; the state is the record. */
  notes: string[];
}
const empty = (enabled: boolean): AutoReport => ({ enabled, integrated: [], synced: [], started: [], allIntegrated: false, notes: [] });

/** Refusals that only mean "not yet" or "someone else got there first": never shown as a problem. */
const QUIET = new Set(["ORDER", "NOT_HANDED_OFF", "WRONG_STATE", "LOCK_BUSY"]);
const codeOf = (e: unknown): string => (e instanceof LockBusyError ? "LOCK_BUSY" : typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : "ERROR");
const textOf = (e: unknown): string => String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 280);

export function integrateReady(store: Store, leadArg: string, o: { caller?: string } = {}): AutoReport {
  const s0 = store.read();
  const lead0 = s0.tasks[leadArg] ?? Object.values(s0.tasks).find((t) => isParent(t) && t.team === teamKey(leadArg) && !["COMPLETED", "CANCELLED", "FAILED"].includes(t.state));      // a task id, or the lead's own name (T1)
  const leadId = lead0?.id ?? leadArg;
  if (!lead0 || !isParent(lead0) || !hasTicketSchema(s0) || beta14TicketProblem(s0)) return empty(false);
  if (!store.config().ticket.autoIntegrate) return empty(false);
  if (!(lead0.ticket!.children ?? []).length) return empty(true);
  try {
    return withLock(store.lockPath(`ticket-auto-${leadId}`), () => run(store, leadId, o.caller ? teamKey(o.caller) : undefined), { timeoutMs: 20_000, leaseMs: 180_000 });
  } catch (e) {
    if (e instanceof LockBusyError) return empty(true);       // another run is working on this ticket and will see the same state
    throw e;
  }
}

function run(store: Store, leadId: string, caller: string | undefined): AutoReport {
  const rep = empty(true); const synced = new Set<string>(); const waiting = new Set<string>(); const reverify: string[] = [];
  const n0 = (store.read().tasks[leadId]!.ticket!.children ?? []).length; const max = n0 * 2 + 2;       // each worker is integrated once and synchronized at most once per pass
  for (let i = 0; i < max; i++) {
    const s = store.read(); const lead = s.tasks[leadId]; if (!lead || lead.state !== "DEVELOPING") break;
    const order = integrationOrderOf(store, lead); const rank = (c: Task): number => { const k = order.indexOf(c.ticket!.key!); return k < 0 ? 99 : k; };
    const ready = (lead.ticket!.children ?? []).map((id) => s.tasks[id]).filter((c): c is Task => !!c && c.state === "DONE_CHILD").sort((a, b) => rank(a) - rank(b));
    let progressed = false;
    for (const c of ready) {
      const key = c.ticket!.key ?? c.team;
      try {
        const r = integrateQuiet(store, lead.team, c.team);
        rep.integrated.push({ team: c.team, key }); rep.started.push(...r.started); for (const w of r.waiting) waiting.add(w);
        progressed = true; break;
      } catch (e) {
        const code = codeOf(e);
        if (code === "NEEDS_SYNC") {
          if (synced.has(c.id)) { rep.blocked ??= { team: c.team, key, code: "NEEDS_SYNC", text: "the ticket branch moved again while this worker was being synchronized" }; continue; }
          try {
            const y = autoSyncChild(store, c.id); synced.add(c.id); rep.synced.push({ team: c.team, key, reverify: y.reverify }); if (y.reverify) reverify.push(c.team);
            progressed = true; break;
          } catch (e2) { rep.blocked ??= { team: c.team, key, code: codeOf(e2), text: textOf(e2) }; continue; }
        }
        if (QUIET.has(code)) continue;
        rep.blocked ??= { team: c.team, key, code, text: textOf(e) };
      }
    }
    if (!progressed) break;
  }
  const s = store.read(); const lead = s.tasks[leadId];
  if (lead?.ticket) {
    // what is waiting, recorded where the monitor and `esspi ticket status` can show it; cleared as soon as nothing is blocked
    const cur = lead.ticket.autoNote;
    if (rep.blocked) {
      const same = cur && cur.team === rep.blocked.team && cur.code === rep.blocked.code && cur.text === rep.blocked.text;                  // unchanged: no write, no new event for the monitor
      if (!same) store.mutate((x) => { const p = x.tasks[leadId]; if (p?.ticket) p.ticket.autoNote = { team: rep.blocked!.team, code: rep.blocked!.code, text: rep.blocked!.text, at: cur && cur.team === rep.blocked!.team && cur.code === rep.blocked!.code ? cur.at : now() }; });
    } else if (cur) store.mutate((x) => { const p = x.tasks[leadId]; if (p?.ticket) delete p.ticket.autoNote; });
    const all = (lead.ticket.children ?? []).map((id) => s.tasks[id]).filter((c): c is Task => !!c);
    rep.allIntegrated = all.length > 0 && all.every((c) => c.state === "INTEGRATED" || c.state === "CANCELLED") && all.some((c) => c.state === "INTEGRATED");
  }
  if (rep.integrated.length || rep.synced.length || rep.blocked) store.event("auto-integration", { lead: leadId, integrated: rep.integrated.map((x) => x.team), synced: rep.synced.map((x) => x.team), blocked: rep.blocked ? `${rep.blocked.team}:${rep.blocked.code}` : undefined });
  // advice (never required): who to tell, by exact name and folder
  for (const x of rep.integrated) rep.notes.push(`Team ${x.team} [${x.key}] was integrated into the ticket branch automatically.`);
  const others = (l: string[]): string[] => l.filter((t) => t !== caller);
  if (waiting.size) { const t = relayText(store, leadId, others([...waiting]), "that the worker they were waiting for is integrated, and they may continue"); if (t) rep.notes.push(t); }
  if (reverify.length) { const t = relayText(store, leadId, others(reverify), "that ESSPI brought their branch up to date with the ticket branch because another worker was integrated, so they must verify again (esspi verify-record) and hand off again (esspi ticket handoff)"); if (t) rep.notes.push(t); }
  if (rep.allIntegrated && rep.integrated.length) { const t = leadRelayText(store, leadId, "that every worker is integrated, so it continues with final verification of the whole ticket (esspi advance on the lead, then the team workflow's verification)"); if (t) rep.notes.push(t); }
  if (rep.blocked) rep.notes.push(`Automatic integration is waiting on team ${rep.blocked.team} [${rep.blocked.key}] (${rep.blocked.code}): ${rep.blocked.text} Nothing was forced. The lead can see this in \`esspi ticket status\` and integrate by hand once it is resolved: esspi ticket integrate.`);
  return rep;
}

/** After a worker's hand-off: run the automatic pass for that worker's ticket and return the lines to print. Never throws, never makes the hand-off fail. */
export function autoAfterHandoff(store: Store, teamArg: string): string[] {
  try {
    const s = store.read(); const team = teamKey(teamArg);
    const w = Object.values(s.tasks).find((t) => t.ticket?.role === "child" && t.team === team && !["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"].includes(t.state)); if (!w?.ticket?.parent) return [];
    const r = integrateReady(store, w.ticket.parent, { caller: team });
    if (!r.enabled) return ["Automatic integration is off (ticket.autoIntegrate): the ticket lead integrates this worker: esspi ticket integrate."];
    const out = [...r.notes];
    const me = store.read().tasks[w.id];
    if (me?.state === "VERIFYING") out.unshift(`Team ${team}: the ticket branch moved, so ESSPI brought your branch up to date with it. Verify again (esspi verify-record) and hand off again (esspi ticket handoff team${team}).`);
    else if (me?.state === "DONE_CHILD" && !r.integrated.some((x) => x.team === team) && !r.blocked) out.unshift(`Team ${team} is handed off and will be integrated automatically when it is its turn (after the workers it depends on or follows).`);
    return out;
  } catch (e) { return [`Automatic integration could not run (${codeOf(e)}): ${textOf(e)}. The hand-off itself is recorded; the lead can integrate by hand: esspi ticket integrate.`]; }
}

/** The watcher's fallback pass over every open ticket. Never throws. */
export function autoPass(store: Store): void {
  try {
    const s = store.read(); if (!hasTicketSchema(s) || beta14TicketProblem(s)) return;
    for (const p of Object.values(s.tasks)) if (isParent(p) && p.state === "DEVELOPING" && (p.ticket?.children ?? []).some((id) => s.tasks[id]?.state === "DONE_CHILD")) { try { integrateReady(store, p.id); } catch (e) { store.event("auto-integration-failed", { lead: p.id, code: codeOf(e) }); } }
  } catch { /* the watcher must never fail on this */ }
}
