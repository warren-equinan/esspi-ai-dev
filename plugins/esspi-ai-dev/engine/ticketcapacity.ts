// Worker capacity for a ticket: how many numbered development slots can a split use RIGHT NOW. Read-only and deterministic (`esspi ticket capacity`).
//
// What this answers for the ticket lead (the AI orchestrator reasons about the split; this code only counts):
//   - the ceiling: ticket.maxTeams, lowered (never raised) by the ticket's own --max-teams. It is a ceiling, never a target;
//   - the free slots: numbered teams that nothing occupies (independent teams, other tickets' workers and unknown tasks all occupy theirs);
//   - the repository-wide ceiling (maxActiveTeams), when the repository set one;
//   - therefore the most workers a plan may name today.
// The same numbers are checked again, under the state lock, at plan-submit (before the developer is asked to approve) and at activation (before anything is reserved).
// Nothing here reserves a slot or changes state: a count read now says what is free now, and the atomic recheck at activation is what decides.
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { activeDevTeams, freeSlotList } from "./delegate.ts";
import { atomicWrite, ensureDir } from "./fsx.ts";
import { isDevTeamKey } from "./identity.ts";
import { ticketCeiling } from "./ticketconfig.ts";
import type { Config, State, Task } from "./types.ts";

const ENDED = ["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"];

/** The sizing guidance the planning skill gives the orchestrator. Guidance, never a rule: a smaller split is always allowed, and a larger one only when the work and the ceiling both justify it. */
export const SIZING = [
  { size: "simple", workers: "1", note: "one coherent change: the lead does it itself (no delegation), and the plan says why a split would not help" },
  { size: "moderate", workers: "2-3", note: "two or three independent areas (for example API, UI, tests/docs)" },
  { size: "complex", workers: "4-6", note: "several independent areas with clear file ownership; up to the ceiling (at most 8 when configured)" },
] as const;

// ------------------------------------------------------------------------------------------------------------------ a split waiting for slots
// When an APPROVED split finds too few free slots at activation, nothing is created and nothing about the approved task changes. A small advisory note beside the task's run
// records says it is waiting (the monitor shows it, the watcher retries the same activation). It is not state, grants nothing, and is deleted when the split starts.
export interface SlotWait { needed: number; free: number; at: string }
export const slotWaitFile = (stateDir: string, leadId: string): string => join(stateDir, "tasks", leadId, "slot-wait.json");
export function readSlotWait(stateDir: string, leadId: string): SlotWait | null {
  try {
    const j = JSON.parse(readFileSync(slotWaitFile(stateDir, leadId), "utf8")) as Partial<SlotWait>;
    return Number.isInteger(j.needed) && Number.isInteger(j.free) && typeof j.at === "string" ? { needed: j.needed!, free: j.free!, at: j.at } : null;
  } catch { return null; }
}
export function writeSlotWait(stateDir: string, leadId: string, w: { needed: number; free: number }): void {
  const cur = readSlotWait(stateDir, leadId); if (cur && cur.needed === w.needed && cur.free === w.free) return;
  try { ensureDir(dirname(slotWaitFile(stateDir, leadId))); atomicWrite(slotWaitFile(stateDir, leadId), JSON.stringify({ needed: w.needed, free: w.free, at: cur?.at ?? new Date().toISOString() })); } catch { /* an advisory note; the refusal itself is what the caller reports */ }
}
export function clearSlotWait(stateDir: string, leadId: string): void { try { rmSync(slotWaitFile(stateDir, leadId), { force: true }); } catch { /* already gone */ } }

export interface Occupant { team: string; task: string; kind: "independent team" | "ticket worker"; ticket?: string; state: string }
export interface CapacityReport {
  /** Repository setting ticket.maxTeams (1-8). */
  configuredMax: number;
  /** What THIS ticket may use: configuredMax, lowered by the ticket's own --max-teams. Equals configuredMax when no ticket is named. */
  ticketMax: number;
  /** The optional repository-wide ceiling on development teams working at once, and how many may still start under it (null: no ceiling). */
  repoCeiling: number | null; headroom: number | null;
  freeSlots: string[]; freeCount: number; occupied: Occupant[];
  /** The ticket named, if any, and how many workers it already holds (an activated ticket needs no new slots). */
  ticket?: { lead: string; ticketId: string; activated: boolean; heldWorkers: number };
  /** The most workers a plan may name now. */
  usable: number;
  /** What sets `usable` when it is below the ticket's maximum: the ceiling is never the reason for fewer; slots and the repository ceiling are. */
  limitedBy: "none" | "free slots" | "maxActiveTeams" | "already activated";
}

export function capacityOf(s: State, cfg: Config, lead?: Task): CapacityReport {
  const configuredMax = cfg.ticket.maxTeams; const ticketMax = lead ? ticketCeiling(cfg.ticket, lead) : configuredMax;
  const repoCeiling = cfg.maxActiveTeams ?? null; const headroom = repoCeiling === null ? null : Math.max(0, repoCeiling - activeDevTeams(s));
  const freeSlots = freeSlotList(s); const freeCount = freeSlots.length;
  const occupied: Occupant[] = Object.values(s.tasks).filter((t) => isDevTeamKey(t.team) && !ENDED.includes(t.state))
    .map((t) => ({ team: t.team, task: t.id, kind: t.ticket?.role === "child" ? "ticket worker" as const : "independent team" as const, ...(t.ticket?.ticketId ? { ticket: t.ticket.ticketId } : {}), state: t.state }))
    .sort((a, b) => Number(a.team) - Number(b.team));
  let usable = Math.min(ticketMax, freeCount, headroom ?? Infinity); let limitedBy: CapacityReport["limitedBy"] = "none";
  if (usable < ticketMax) limitedBy = (headroom ?? Infinity) < freeCount ? "maxActiveTeams" : "free slots";
  let ticket: CapacityReport["ticket"];
  if (lead?.ticket) {
    const held = (lead.ticket.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t && !ENDED.includes(t.state)).length;
    const activated = (lead.ticket.children ?? []).length > 0;
    ticket = { lead: lead.team, ticketId: lead.ticket.ticketId, activated, heldWorkers: held };
    if (activated) { usable = 0; limitedBy = "already activated"; }                    // the slots were taken when the split was activated; a re-submitted SAME split needs none
  }
  return { configuredMax, ticketMax, repoCeiling, headroom, freeSlots, freeCount, occupied, ...(ticket ? { ticket } : {}), usable, limitedBy };
}

export function capacityText(r: CapacityReport): string {
  const L: string[] = [];
  L.push(r.ticket ? `Worker capacity for ticket ${r.ticket.ticketId} (lead ${r.ticket.lead})` : "Worker capacity for a new ticket");
  L.push(`  Ceiling: ${r.ticketMax} worker(s) (ticket.maxTeams ${r.configuredMax}${r.ticketMax < r.configuredMax ? `, lowered for this ticket to ${r.ticketMax}` : ""}). It is a ceiling, not a target.`);
  L.push(`  Free numbered slots: ${r.freeCount}${r.freeCount ? ` (${r.freeSlots.slice(0, 12).join(", ")}${r.freeCount > 12 ? ", ..." : ""})` : ""}`);
  if (r.repoCeiling !== null) L.push(`  Repository ceiling (maxActiveTeams): ${r.repoCeiling}; ${r.headroom} more development team(s) may start.`);
  if (r.occupied.length) L.push(`  In use: ${r.occupied.map((o) => `team ${o.team} (${o.kind}${o.ticket ? ` of ${o.ticket}` : ""}, ${o.state})`).join("; ")}`);
  if (r.ticket?.activated) L.push(`  This ticket's split is already activated: it holds ${r.ticket.heldWorkers} unfinished worker slot(s) and needs no new ones.`);
  else L.push(`  A plan may name up to ${r.usable} worker(s) now${r.limitedBy === "free slots" ? " (limited by free slots)" : r.limitedBy === "maxActiveTeams" ? " (limited by the repository ceiling)" : ""}.${r.usable < 2 ? " Fewer than two: a split is not possible now; the lead does the work itself, or waits for slots." : ""}`);
  L.push("  Sizing guidance (not a rule): " + SIZING.map((z) => `${z.size} ${z.workers}`).join(", ") + ". Never create a worker just to use a slot.");
  L.push("  Independent teams and other tickets keep their slots; capacity is checked again, atomically, when the plan is submitted and when the approved split is activated.");
  return L.join("\n");
}
