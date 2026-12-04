// Notifications: short facts the developer and the team orchestrators should hear without asking (a PR merged, a team was synchronized, a conflict
// needs a decision, monitoring stopped). Stored in the coordinator state, delivered once per recipient through the hooks and shown by `status`.
import type { Notification, State } from "./types.ts";
import { newId, now } from "./util.ts";

const KEEP = 60;

export function notify(s: State, n: { team?: string; level?: "info" | "warn"; text: string }): void {
  const list = (s.notifications ??= []);
  const last = list[list.length - 1];
  if (last && last.text === n.text && last.team === n.team) return;     // never repeat the same fact back to back
  list.push({ id: newId("N"), at: now(), team: n.team, level: n.level ?? "info", text: n.text });
  if (list.length > KEEP) list.splice(0, list.length - KEEP);
}

/** Who is reading: a team number (a session in that team's worktree) or "main" (the original checkout / developer). */
export function unseenFor(s: State, who: string): Notification[] {
  return (s.notifications ?? []).filter((n) => !(n.delivered ?? []).includes(who) && (n.team === undefined || n.team === who || who === "main"));
}

export function markDelivered(s: State, who: string, ids: string[]): void {
  for (const n of s.notifications ?? []) if (ids.includes(n.id)) (n.delivered ??= []).push(who);
}

export const formatNotes = (ns: Notification[]): string => ns.map((n) => `- ${n.level === "warn" ? "ATTENTION: " : ""}${n.team ? `team ${n.team}: ` : ""}${n.text}`).join("\n");
