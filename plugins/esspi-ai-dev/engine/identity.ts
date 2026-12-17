// Team and ticket-lead identities, in one place.
//
// Two kinds of identity exist side by side and must never be mistaken for each other:
//   - a DEVELOPMENT TEAM is a number ("1", written "team1" in commands). It owns one slot in state.teams and runs one ordinary task.
//   - a TICKET LEAD (Beta.14) is "T<n>" ("T1", also written "teamT1" by habit). It lives in its own namespace, never takes a development slot,
//     and is never reachable through a numeric team reference.
// A task id ("T-20261217-1a2b3c4d") is a third, unrelated thing: it names exactly one task.
//
// The shell guard and the CLI both used to test team references with `^(?:team)?(\d+)$` and treat everything else as "not a team reference",
// which let a reference they did not understand (another team's task id, "Team2", a lead id) through unchecked. Here, anything that LOOKS
// like an identity but is not the caller's own is refused, and only text that cannot be an identity is ignored.

/** A development team key: digits only, exactly as stored in state.teams. */
export const DEV_KEY = /^\d+$/;
/** A ticket lead id: "T" and digits, exactly as it would be stored in state.teams. Case matters: "t1" is not a lead. */
export const LEAD_ID = /^T\d+$/;
/** A task id as newId("T") makes it. */
export const TASK_ID = /^T-\d{8}-[0-9a-f]{8}$/;

export type Ref =
  | { kind: "dev"; team: string; explicit: boolean }   // "3" (explicit=false) or "team3" / "Team3" (explicit=true)
  | { kind: "lead"; id: string }                       // "T3" or "teamT3"
  | { kind: "task"; id: string }                       // a complete task id
  | { kind: "malformed" }                              // looks like an identity (team..., T..., ticket...) but is none of the above
  | { kind: "other" };                                 // cannot be an identity: a path, a number of lines, free text, ...

/** What a command word means as an identity. Pure; never throws. */
export function classifyRef(tok: string): Ref {
  const t = String(tok ?? "");
  let m = /^(?:team)?(\d+)$/i.exec(t);
  if (m) return { kind: "dev", team: m[1]!, explicit: /^team/i.test(t) };
  m = /^(?:team)?(T\d+)$/i.exec(t);
  if (m && LEAD_ID.test(m[1]!)) return { kind: "lead", id: m[1]! };                // "T3" and "teamT3"; "t3" and "teamt3" fall through to malformed
  if (TASK_ID.test(t)) return { kind: "task", id: t };
  // "team", "teamX", "ticket1", "T-2026" (a task-id prefix), "t1", "T1x": an identity attempt we do not recognise. A plain word that merely starts with t ("Typos", "tests.md") is not one.
  if ((/^(?:team|ticket)[A-Za-z0-9_-]*$/i.test(t) || /^T-?\d[A-Za-z0-9_-]*$/i.test(t) || /^T-[A-Za-z0-9_-]*$/i.test(t)) && !/[./\\]/.test(t)) return { kind: "malformed" };
  return { kind: "other" };
}

/** The identity of a task-bound session, as the shell guard compares it. */
export interface BoundIdentity { team: string; id: string }

/**
 * Judge the identity-like words after an `esspi` verb that acts on ONE team's task, for a session bound to `bound`.
 * Returns the reason to refuse, or null.
 *  - The first word is the team reference the CLI will use, so a bare number is a team there (existing behaviour).
 *  - Later words are checked only when they are unmistakably identities (explicit "team<n>", a lead id, or a task id), because bare numbers
 *    there are other things (a PR number, a count).
 *  - A word that looks like an identity but is not one is refused, never skipped.
 */
export function teamRefProblem(verb: string, words: string[], bound: BoundIdentity): string | null {
  for (let i = 0; i < words.length; i++) {
    const r = classifyRef(words[i]!);
    const here = `'${shortWord(words[i]!)}'`;
    switch (r.kind) {
      case "other": break;
      case "malformed": return `'esspi ${verb}' was given ${here}, which is not a team reference this session may use. Use ${LEAD_ID.test(bound.team) ? bound.team : `team${bound.team}`}, this session's own identity.`;
      case "dev":
        if (i > 0 && !r.explicit) break;                                               // a bare number after the first word is not a team
        if (LEAD_ID.test(bound.team) || r.team !== bound.team) return `This session belongs to ${describe(bound)}; it may not act on team ${r.team}.`;
        break;
      case "lead":
        if (r.id !== bound.team) return `This session belongs to ${describe(bound)}; it may not act on ticket lead ${r.id}.`;
        break;
      case "task":
        if (r.id !== bound.id) return `This session belongs to ${describe(bound)}; it may not act on another task (${r.id}).`;
        break;
    }
  }
  return null;
}

const shortWord = (w: string): string => w.replace(/[^\x20-\x7e]/g, "?").slice(0, 40);
export const describe = (b: BoundIdentity): string => (LEAD_ID.test(b.team) ? `ticket lead ${b.team}` : `team ${b.team}`);

/** True when `team` is a development-team key (a number). Ticket leads, task ids and free text are not. */
export const isDevTeamKey = (team: string): boolean => DEV_KEY.test(team);
/** True when `team` is a ticket-lead id such as "T1". */
export const isLeadId = (team: string): boolean => LEAD_ID.test(team);
