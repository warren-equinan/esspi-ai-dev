// What the Live Monitor shows about a collaborative ticket: a small, derived, read-only projection written next to each member's stage file (ticket.json).
//
// It contains STATES only: the workers, their stages, dependencies, sessions and integration progress, all taken from ESSPI's own state. There is no message information of any kind
// (Claude Code's native messaging is not observable by ESSPI, and nothing is invented about it), nothing from another ticket or an independent team, and no credential or path outside
// the member's own ticket. It is rebuilt (cheaply, no process scan, no model) after every state change; session liveness is the verdict the monitor tick stored (launch.ts).
import type { Store } from "./state.ts";
import { hasTicketSchema, type EndClass, type State, type Task } from "./types.ts";

export interface WorkerRow {
  team: string; key: string; title: string; stage: string;
  /** waiting (for dependencies) | worktree-pending | ready | running | interrupted | session-unknown | launch-requested | launch-failed | not-launched | paused | handed-off | integrated | ended | reverify (ESSPI brought it up to date; it verifies again) */
  status: string; session: EndClass | "none";
  deps: Array<{ key: string; state: string }>; integrated: boolean; note?: string;
}
export interface TicketView {
  v: 1; ticketId: string; role: "lead" | "worker"; self: { team: string; key?: string }; lead: { team: string; state: string };
  progress: { integrated: number; total: number }; handedOff: number;
  workers: WorkerRow[];
}

// eslint-disable-next-line no-control-regex
const cl = (t: unknown, max: number): string => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const TERMINAL = ["COMPLETED", "CANCELLED", "FAILED"];
/** A worker that was handed off, that ESSPI then brought up to date with the ticket branch (Beta.17), and that has to verify again before it can hand off (shown by the monitor, with the next step). */
export const needsReverify = (c: Task): boolean => c.state === "VERIFYING" && (c.history ?? []).some((e) => e.state === "DONE_CHILD" || e.state === "INTEGRATED") && (c.ticket?.autoSyncs ?? 0) > 0 && !c.ticket?.verifiedHead;

export function buildTicketView(_store: Store, s: State, task: Task): TicketView | null {
  const tk = task.ticket; if (!tk || !hasTicketSchema(s)) return null;
  const lead = tk.role === "parent" ? task : s.tasks[tk.parent ?? ""]; if (!lead?.ticket) return null;
  const kids = (lead.ticket.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t);
  const keyState = (k: string): string => Object.values(s.tasks).find((x) => x.ticket?.role === "child" && x.ticket.parent === lead.id && x.ticket.key === k)?.state ?? "unknown";
  const workers: WorkerRow[] = kids.map((t) => {
    const d = (s.delegations ?? []).filter((x) => x.childTaskId === t.id).pop();
    const deps = (d?.dependsOn ?? []).map((k) => ({ key: cl(k, 24), state: keyState(k) }));
    const waiting = deps.some((x) => x.state !== "INTEGRATED");
    const L = s.launches?.[t.id]?.current; const live = L?.liveness?.class;
    let status: string;
    if (t.state === "INTEGRATED") status = "integrated";
    else if (t.state === "DONE_CHILD") status = "handed-off";
    else if (t.state === "PAUSED") status = "paused";
    else if (TERMINAL.includes(t.state)) status = "ended";
    else if (t.ticket?.pending) status = "worktree-pending";
    else if (t.state === "INITIALIZING") status = waiting ? "waiting" : "ready";
    else if (needsReverify(t) && (live === "running" || live === undefined)) status = "reverify";
    else if (live === "running") status = "running";
    else if (live === "recoverable" || live === "unexpected") status = "interrupted";
    else if (live === "unknown") status = "session-unknown";
    else if (L && (L.status === "requested" || L.status === "spec-issued" || L.status === "launched")) status = "launch-requested";
    else if (L?.status === "failed") status = "launch-failed";
    else status = "not-launched";
    return {
      team: cl(t.team, 6), key: cl(t.ticket?.key, 24), title: cl(t.title.replace(/^[^:]*:\s*/, ""), 40), stage: cl(t.state, 24), status, session: live ?? "none",
      deps, integrated: t.state === "INTEGRATED",
      ...(t.blockedReason ? { note: cl(t.blockedReason, 80) } : status === "interrupted" && L?.liveness?.note ? { note: cl(L.liveness.note, 80) } : {}),
    };
  });
  return {
    v: 1, ticketId: cl(lead.ticket.ticketId, 64), role: tk.role === "parent" ? "lead" : "worker", self: { team: cl(task.team, 6), ...(tk.key ? { key: cl(tk.key, 24) } : {}) }, lead: { team: cl(lead.team, 6), state: cl(lead.state, 24) },
    progress: { integrated: workers.filter((w) => w.integrated).length, total: workers.length }, handedOff: workers.filter((w) => w.status === "handed-off").length,
    workers,
  };
}
