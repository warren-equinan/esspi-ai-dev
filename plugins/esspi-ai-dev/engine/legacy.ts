// Beta.14 history that Beta.15 keeps but never uses.
//
// Beta.14 stored the ticket mailbox (the messages between a ticket's members, their delivery state and wake-up counters) inside state.json. Beta.15 has no mailbox: tickets talk
// through Claude Code's own cross-session messaging. The old data stays in the state file exactly as it was written (nothing here deletes, rewrites or migrates it), so a
// finished ticket's history is not lost.
//
// Two rules apply to it, and this file is the only place that looks at it:
//   1. It is never used to communicate: nothing is delivered from it, nothing is acknowledged in it, nothing wakes a session because of it.
//   2. Its CONTENTS are never shown to an agent. A worker or a lead that runs `esspi ticket status` sees how many old messages exist, never what they say: they were written for
//      other sessions and may name things an unrelated agent has no business seeing. The developer can read them in state.json, which agents cannot open.
// So the functions below count; none of them returns a body, a sender or a subject.
import type { State } from "./types.ts";

interface LegacyBox { messages?: Array<{ status?: unknown }> }
const boxOf = (s: State): LegacyBox | null => { const m = s.mailbox; return m && typeof m === "object" && !Array.isArray(m) ? (m as LegacyBox) : null; };

/** How many Beta.14 mailbox messages the state still holds (any status). */
export function legacyMessageCount(s: State): number {
  const m = boxOf(s)?.messages; return Array.isArray(m) ? m.length : 0;
}

/** How many of them Beta.14 had not finished with (never shown, or shown and never acknowledged). */
export function legacyUnreadCount(s: State): number {
  const m = boxOf(s)?.messages; return Array.isArray(m) ? m.filter((x) => x && (x.status === "queued" || x.status === "delivered")).length : 0;
}

/** One line for `esspi ticket status`, or "" when there is nothing from Beta.14. Counts only. */
export function legacyNotice(s: State): string {
  const n = legacyMessageCount(s); if (!n) return "";
  const u = legacyUnreadCount(s);
  return `  Beta.14 mailbox: ${n} old message${n === 1 ? "" : "s"} kept as history${u ? `, ${u} of them never read` : ""}. They are not delivered and their text is not shown here; the developer can read them in the repository's ESSPI state file.`;
}
