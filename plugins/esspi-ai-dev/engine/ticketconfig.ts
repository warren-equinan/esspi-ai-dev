// Ticket configuration: the number of workers, read from the repository's config.json with safe defaults.
//
// Every number is clamped into a documented range. A value that is missing, not a number, fractional, negative or absurd falls back to the default (or the nearest bound), so a
// typo can neither switch a safety limit off nor make it unusable.
//
// Beta.15 has no mailbox and no messaging deny policy, so the Beta.14 settings `mailbox` and `ticket.requireMessagingDeny` mean nothing any more. They are ignored (never an error,
// never a reason to refuse) and `obsoleteKeys` names them so that `esspi ticket status` can say so once.
import { DEFAULT_CONFIG, type TicketConfig } from "./types.ts";

const whole = (v: unknown, def: number, min: number, max: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

export const TICKET_LIMITS = { maxTeams: [1, 8], summarySeconds: [5, 300] } as const;

/** A switch is a real boolean; anything else (a string, a number, null) is not a decision, so the default stands. */
const flag = (v: unknown, def: boolean): boolean => (typeof v === "boolean" ? v : def);

export function normalizeTicket(raw: unknown): TicketConfig {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CONFIG.ticket;
  return {
    maxTeams: whole(r.maxTeams, d.maxTeams, ...TICKET_LIMITS.maxTeams),
    autoIntegrate: flag(r.autoIntegrate, d.autoIntegrate),
    closeWorkerTerminals: flag(r.closeWorkerTerminals, d.closeWorkerTerminals),
    retireMonitor: flag(r.retireMonitor, d.retireMonitor),
    summarySeconds: whole(r.summarySeconds, d.summarySeconds, ...TICKET_LIMITS.summarySeconds),
  };
}

/** Beta.14 settings that Beta.15 ignores, found in a parsed config.json (an empty list when there are none). */
export function obsoleteKeys(raw: unknown): string[] {
  const c = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: string[] = [];
  if ("mailbox" in c) out.push("mailbox");
  const t = c.ticket;
  if (t && typeof t === "object" && !Array.isArray(t) && "requireMessagingDeny" in (t as Record<string, unknown>)) out.push("ticket.requireMessagingDeny");
  return out;
}

/** Workers allowed for one ticket: the repository ceiling, lowered (never raised) by the ticket's own --max-teams. */
export const ticketCeiling = (cfg: TicketConfig, parent: { ticket?: { maxTeams?: number } } | undefined): number => Math.max(1, Math.min(cfg.maxTeams, parent?.ticket?.maxTeams ?? cfg.maxTeams));

/** The optional repository-wide ceiling: a whole number from 1 to 64, or undefined (no ceiling, Beta.13 behaviour) for anything else. */
export function normalizeMaxActiveTeams(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  const n = whole(raw, NaN, 1, 64);
  return Number.isFinite(n) ? n : undefined;
}
