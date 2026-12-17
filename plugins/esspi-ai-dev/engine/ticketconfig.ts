// Beta.14 configuration: the ticket and mailbox limits, read from the repository's config.json with safe defaults.
//
// Every number is clamped into a documented range. A value that is missing, not a number, fractional, negative or absurd falls back to the
// default (or the nearest bound), so a typo can neither switch a safety limit off nor make it unusable. Limits never decide whether an
// actionable message exists: they decide when and how much of it is delivered (see MailboxConfig).
import { DEFAULT_CONFIG, type MailboxConfig, type TicketConfig } from "./types.ts";

const whole = (v: unknown, def: number, min: number, max: number): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

export const TICKET_LIMITS = { maxTeams: [1, 8] } as const;
export const MAILBOX_LIMITS = { wakeIntervalSeconds: [30, 3600], maxWakesPerSession: [0, 50], maxMessageBytes: [256, 16384], maxQueuedMessages: [10, 1000] } as const;

export function normalizeTicket(raw: unknown): TicketConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CONFIG.ticket;
  return { maxTeams: whole(r.maxTeams, d.maxTeams, ...TICKET_LIMITS.maxTeams), requireMessagingDeny: r.requireMessagingDeny !== false };   // the safe default is ON; only an explicit boolean false opts out (a typo or a string never does)
}

export function normalizeMailbox(raw: unknown): MailboxConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CONFIG.mailbox;
  return {
    wakeIntervalSeconds: whole(r.wakeIntervalSeconds, d.wakeIntervalSeconds, ...MAILBOX_LIMITS.wakeIntervalSeconds),
    maxWakesPerSession: whole(r.maxWakesPerSession, d.maxWakesPerSession, ...MAILBOX_LIMITS.maxWakesPerSession),
    maxMessageBytes: whole(r.maxMessageBytes, d.maxMessageBytes, ...MAILBOX_LIMITS.maxMessageBytes),
    maxQueuedMessages: whole(r.maxQueuedMessages, d.maxQueuedMessages, ...MAILBOX_LIMITS.maxQueuedMessages),
  };
}

/** Workers allowed for one ticket: the repository ceiling, lowered (never raised) by the ticket's own --max-teams. */
export const ticketCeiling = (cfg: TicketConfig, parent: { ticket?: { maxTeams?: number } } | undefined): number => Math.max(1, Math.min(cfg.maxTeams, parent?.ticket?.maxTeams ?? cfg.maxTeams));

/** The optional repository-wide ceiling: a whole number from 1 to 64, or undefined (no ceiling, Beta.13 behaviour) for anything else. */
export function normalizeMaxActiveTeams(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  const n = whole(raw, NaN, 1, 64);
  return Number.isFinite(n) ? n : undefined;
}
