// What the Live Monitor shows about a collaborative ticket: a small, derived, read-only projection written next to each member's stage file (ticket.json).
//
// It contains COUNTS and STATES only. Message text never appears here, nothing from another ticket or an independent team appears, and no credential or path outside the
// member's own ticket does. It is rebuilt (cheaply, no process scan, no model) after every state change; session liveness is the verdict the monitor tick stored (launch.ts).
import { memberMail } from "./mailbox.ts";
import type { Store } from "./state.ts";
import type { EndClass, State, Task } from "./types.ts";

export interface WorkerRow {
  team: string; key: string; title: string; stage: string;
  /** waiting (for dependencies) | worktree-pending | ready | running | interrupted | session-unknown | launch-requested | launch-failed | not-launched | paused | handed-off | integrated | ended */
  status: string; session: EndClass | "none"; unread: number; actionable: number; wake: string; wakesUsed: number; wakesMax: number;
  deps: Array<{ key: string; state: string }>; integrated: boolean; note?: string;
}
export interface TicketView {
  v: 1; ticketId: string; role: "lead" | "worker"; self: { team: string; key?: string }; lead: { team: string; state: string };
  progress: { integrated: number; total: number }; handedOff: number;
  mail: { unread: number; actionable: number; wake: string; wakesUsed: number; wakesMax: number; nextWakeAt?: string };
  workers: WorkerRow[];
}

// eslint-disable-next-line no-control-regex
const cl = (t: unknown, max: number): string => String(t ?? "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const TERMINAL = ["COMPLETED", "CANCELLED", "FAILED"];

export function buildTicketView(store: Store, s: State, task: Task): TicketView | null {
  const tk = task.ticket; if (!tk || s.schema !== 2) return null;
  const lead = tk.role === "parent" ? task : s.tasks[tk.parent ?? ""]; if (!lead?.ticket) return null;
  const cfg = store.config().mailbox; const nowMs = Date.now();
  const kids = (lead.ticket.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t);
  const keyState = (k: string): string => Object.values(s.tasks).find((x) => x.ticket?.role === "child" && x.ticket.parent === lead.id && x.ticket.key === k)?.state ?? "unknown";
  const workers: WorkerRow[] = kids.map((t) => {
    const d = (s.delegations ?? []).filter((x) => x.childTaskId === t.id).pop();
    const deps = (d?.dependsOn ?? []).map((k) => ({ key: cl(k, 24), state: keyState(k) }));
    const waiting = deps.some((x) => x.state !== "INTEGRATED");
    const L = s.launches?.[t.id]?.current; const live = L?.liveness?.class;
    const m = memberMail(s, cfg, t, nowMs);
    let status: string;
    if (t.state === "INTEGRATED") status = "integrated";
    else if (t.state === "DONE_CHILD") status = "handed-off";
    else if (t.state === "PAUSED") status = "paused";
    else if (TERMINAL.includes(t.state)) status = "ended";
    else if (t.ticket?.pending) status = "worktree-pending";
    else if (t.state === "INITIALIZING") status = waiting ? "waiting" : "ready";
    else if (live === "running") status = "running";
    else if (live === "recoverable" || live === "unexpected") status = "interrupted";
    else if (live === "unknown") status = "session-unknown";
    else if (L && (L.status === "requested" || L.status === "spec-issued" || L.status === "launched")) status = "launch-requested";
    else if (L?.status === "failed") status = "launch-failed";
    else status = "not-launched";
    return {
      team: cl(t.team, 6), key: cl(t.ticket?.key, 24), title: cl(t.title.replace(/^[^:]*:\s*/, ""), 40), stage: cl(t.state, 24), status, session: live ?? "none",
      unread: m.unread, actionable: m.actionable, wake: m.wake, wakesUsed: m.wakesUsed, wakesMax: m.wakesMax, deps, integrated: t.state === "INTEGRATED",
      ...(t.blockedReason ? { note: cl(t.blockedReason, 80) } : status === "interrupted" && L?.liveness?.note ? { note: cl(L.liveness.note, 80) } : {}),
    };
  });
  const mine = memberMail(s, cfg, task, nowMs);
  return {
    v: 1, ticketId: cl(lead.ticket.ticketId, 64), role: tk.role === "parent" ? "lead" : "worker", self: { team: cl(task.team, 6), ...(tk.key ? { key: cl(tk.key, 24) } : {}) }, lead: { team: cl(lead.team, 6), state: cl(lead.state, 24) },
    progress: { integrated: workers.filter((w) => w.integrated).length, total: workers.length }, handedOff: workers.filter((w) => w.status === "handed-off").length,
    mail: { unread: mine.unread, actionable: mine.actionable, wake: mine.wake, wakesUsed: mine.wakesUsed, wakesMax: mine.wakesMax, ...(mine.nextWakeAt ? { nextWakeAt: mine.nextWakeAt } : {}) },
    workers,
  };
}
