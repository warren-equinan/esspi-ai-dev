// Who is calling the engine? (Beta.14 Phase 9)
//
// THE GAP THIS CLOSES. The `esspi` command used to learn WHO runs it from one fact only: its working directory. The shell guard (a PreToolUse hook) refused a worker that
// named another team, but the engine itself accepted any command run from inside a member's worktree, so anything that reached the engine without passing the guard (a
// sub-process that changed directory first, a script, a detached process) was taken for that member. This file makes the engine judge the CALLER before it does the work.
//
// WHAT IS ESTABLISHED, from facts the caller cannot simply write down:
//   - the Claude Code session that started this process (the process tree, read from the operating system), its real executable (platform.ts), and the directory that
//     session itself runs in. A session is bound to the task whose worktree contains ITS directory, which a `cd` inside a command cannot change;
//   - that session's registration (sessions.ts: written by the plugin's SessionStart hook, keyed by process id AND start time, so a reused id is a different process) and,
//     when ESSPI launched it, that the conversation id still matches the launch record (a replaced or resumed-elsewhere session does not inherit it);
//   - the task is still active (an ended, cancelled or integrated task has no authority: a session left open in its worktree is refused).
//
// WHAT EACH OPERATION REQUIRES (the table is `need()` below; each operation names its own caller):
//   a worker's hand-off and its sync                                  the worker's OWN session, for its OWN team (a lead may not hand off for it; one worker may not act as another)
//   integrate, activate (the lead's operations), launch, resume       the lead's own session for its own ticket, or the developer (no task-bound session)
//   start                                                             the developer, from the main checkout
//   completion, publish, report and the rest of the per-team verbs    the session bound to that task; for a ticket member nothing else; for an independent team a terminal run by the
//                                                                     developer is still fine (exactly as in Beta.13)
//   migrate-beta15                                                    the developer only: never a Claude session
//   launch-spec, launch-report                                        the VS Code launcher (a program), never a task-bound session; the request's own secret is checked by the engine
// An independent team (every Beta.13 task) has NO collaborative operation: it is refused them here, not only in the guard.
//
// HONEST SCOPE. This is protection against an AI session's tool calls reaching the engine as somebody else. It is NOT protection against code running as the same operating-system
// user: that code can start a process whose parent is nothing (it then looks like the developer's terminal, which may run the developer's operations, none of which approves
// anything or publishes without an approval already recorded), plant a program named claude, or edit ESSPI's files. It is not OS-level isolation, and no claim of it is made.
import { realpathSync } from "node:fs";
import { isLeadId, teamRefProblem, classifyRef } from "./identity.ts";
import { isInside } from "./paths.ts";
import { currentPlatform, type Platform, type SessionProbe } from "./platform.ts";
import { isChild, isParent, refuseChild } from "./role.ts";
import { readRecord } from "./sessions.ts";
import type { Store } from "./state.ts";
import type { State, Task } from "./types.ts";
import { EsspiError } from "./util.ts";
import { TEAM_BOUND } from "./shellguard.ts";

export type Need = "none" | "developer" | "terminal" | "launcher" | "lead-or-developer" | "worker-self" | "bound";

/** What a verb requires of its caller. Unknown verbs need nothing here (the guard and the verb itself judge them as before). */
export function need(verb: string, args: string[]): { need: Need; target?: string } {
  const words = args.filter((a) => !a.startsWith("--"));
  if (verb === "ticket") {
    const sub = words[0] ?? "status";
    switch (sub) {
      case "status": case "capacity": case "cleanup": return { need: "none" };                           // capacity is a read-only count of free worker slots
      case "start": return { need: "developer" };
      case "migrate-beta15": return { need: "developer" };                               // moving a Beta.14 ticket to Beta.15 is the developer's decision: never a task-bound session
      case "messaging-record": return { need: "developer" };                             // "I saw a message arrive" is the developer's own observation: a session cannot make it for them
      case "launch-spec": case "launch-report": case "close-spec": case "close-check": case "close-report": return { need: "launcher" };
      case "activate": case "integrate": case "launch": case "resume": return { need: "lead-or-developer", target: words[1] };
      case "handoff": case "sync-child": return { need: "worker-self", target: words[1] };
      default: return { need: "none" };
    }
  }
  if (verb === "setup-launcher-choice") return { need: "developer" };                       // `setup-check --without-launcher | --with-launcher`: the developer's own choice about their own editor, never a task-bound session's
  if (TEAM_BOUND.has(verb)) return { need: "bound", target: words[0] };
  return { need: "none" };
}

/** The verbs of the ticket's ONE Blueprint lifecycle: only the lead runs them (the engine's own per-verb checks say the same, role.ts). */
const LEAD_ONLY = new Set(["complete-begin", "complete-precheck", "complete-repair", "complete-status", "complete-record", "complete-fail", "report-prepare", "publish", "deps-prepare"]);

interface Proof { owner: SessionProbe | null; ownerTask: Task | null; registered: boolean; stale: string | null; unsupported: boolean }

/** The task whose worktree contains `dir`, ended or not (an ended member keeps its identity: it is known, and it has no authority). */
function taskAt(s: State, dir: string): Task | null {
  let best: Task | null = null;
  for (const t of Object.values(s.tasks)) if (t.worktree && isInside(dir, t.worktree) && (!best || t.worktree.length > best.worktree.length)) best = t;
  return best;
}
const active = (t: Task): boolean => !["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"].includes(t.state);

function establish(store: Store, s: State, platform: Platform): Proof {
  if (!platform.supported) return { owner: null, ownerTask: null, registered: false, stale: null, unsupported: true };
  const o = platform.owningSession(process.pid);
  if (!o.ok) return { owner: null, ownerTask: null, registered: false, stale: null, unsupported: false };
  const ownerTask = taskAt(s, o.session.cwd);
  const rec = readRecord(store, o.session.pid);
  const registered = !!rec && rec.startTime === o.session.startTime;
  let stale: string | null = null;
  const launch = ownerTask ? s.launches?.[ownerTask.id]?.current : undefined;
  // A conversation ESSPI CONFIRMED for this task is the only one with its authority: a different session that registered later (a replaced or duplicate one) has none. A launch that is still
  // pending, failed or never confirmed names no session yet, so a session the developer started by hand in the worktree is not judged by it. A launch record with role "lead" is a Beta.14
  // lead restart: Beta.15 has none (the lead is the developer's own, normally started session), so such an old record names no session that matters.
  if (registered && rec?.sessionId && launch?.sessionId && launch.status === "confirmed" && launch.role !== "lead" && rec.sessionId !== launch.sessionId) stale = "its conversation is not the one ESSPI launched for this task";
  return { owner: o.session, ownerTask, registered, stale, unsupported: false };
}

const refuse = (why: string): never => { throw new EsspiError("CALLER_NOT_AUTHENTICATED", `${why} Nothing was changed.`); };
const who = (t: Task): string => (isLeadId(t.team) ? `ticket lead ${t.team}` : isChild(t) ? `ticket worker team ${t.team}` : `team ${t.team}`);

/** Throws CALLER_NOT_AUTHENTICATED when the caller may not run this verb. Call it before the verb does anything. */
export function authorizeCli(store: Store, verb: string, args: string[], o: { cwd?: string; platform?: Platform } = {}): void {
  const n = need(verb, args);
  if (n.need === "none") return;
  const s = store.read();
  const cwd = (() => { try { return realpathSync(o.cwd ?? process.cwd()); } catch { return o.cwd ?? process.cwd(); } })();
  const here = taskAt(s, cwd);
  const p = establish(store, s, o.platform ?? currentPlatform());
  const collaborative = (t: Task | null): boolean => !!t && (!!t.ticket || isLeadId(t.team));

  // The caller's own claim (its directory) must agree with what the operating system says about its session.
  if (p.owner && p.ownerTask && here && p.ownerTask.id !== here.id) refuse(`This command runs inside ${who(here)}'s worktree, but the Claude Code session that started it belongs to ${who(p.ownerTask)}. A session acts only for its own task.`);

  // A session that is bound to a task and has been replaced, or whose task ended, has no authority left.
  const boundSession = (): Task => {
    if (!p.owner) return refuse("This operation is run from the member's own Claude Code session; it was not started by one (a detached or scripted process cannot act as a ticket member).");
    if (!p.ownerTask) return refuse("This operation is run from the member's own Claude Code session, started in its own worktree; this session is not bound to a task.");
    if (!here || here.id !== p.ownerTask.id) return refuse(`This operation acts for ${who(p.ownerTask)} and must run from inside its own worktree.`);
    if (!active(p.ownerTask)) return refuse(`The task of this session has ended (${p.ownerTask.state}); it no longer has any authority.`);
    if (p.stale) return refuse(`This session is stale: ${p.stale}. Start the session ESSPI launched (esspi ticket status shows it).`);
    if (!p.registered) return refuse("This session never registered with this repository (it may have started before the plugin was updated). Close it and start a new one with the launcher.");
    return p.ownerTask;
  };

  switch (n.need) {
    case "developer": {
      if (p.ownerTask) refuse(`This is the developer's operation; this session is bound to ${who(p.ownerTask)}.`);
      if (here) refuse(`This is the developer's operation and must not run from inside ${who(here)}'s worktree.`);
      return;
    }
    case "launcher": {
      if (p.ownerTask) refuse("This is run by ESSPI's VS Code launcher (a program), never from a task-bound Claude Code session.");
      return;
    }
    case "lead-or-developer": {
      if (here && !collaborative(here)) refuse(`${who(here)} is an independent team: it has no ticket operations.`);
      if (here && isChild(here)) refuse(`${who(here)} may not run this: the lead's operations belong to the lead and the developer.`);
      if (p.ownerTask && isChild(p.ownerTask)) refuse(`${who(p.ownerTask)} may not run this: the lead's operations belong to the lead and the developer.`);
      if (p.ownerTask && !collaborative(p.ownerTask)) refuse(`${who(p.ownerTask)} is an independent team: it has no ticket operations.`);
      if (p.ownerTask) {
        const lead = boundSession();
        if (!isParent(lead)) refuse("Only a ticket lead runs this.");
        const named = classifyRef(n.target ?? "");
        if (named.kind !== "lead" || named.id !== lead.team) refuse(`This session is ${who(lead)}; it acts only on its own ticket. Name ${lead.team}.`);
        return;
      }
      if (here) refuse(`This operation is run by the ticket lead's own session or by the developer from the main checkout, not from inside ${who(here)}'s worktree without a session.`);
      return;
    }
    case "worker-self": {
      const me = boundSession();
      if (!isChild(me)) refuse(`${who(me)} is not a ticket worker: only a worker hands off and syncs its own work.`);
      const bad = teamRefProblem(`ticket ${args.filter((a) => !a.startsWith("--"))[0] ?? ""}`, args.filter((a) => !a.startsWith("--")).slice(1), { team: me.team, id: me.id });
      if (bad) refuse(bad);
      const named = classifyRef(n.target ?? "");
      if (named.kind !== "dev" || named.team !== me.team) refuse(`A worker acts only for itself: name team${me.team}.`);
      return;
    }
    case "bound": {
      // The per-team verbs. A ticket member must come from its own session. An independent team keeps Beta.13's behaviour: a session bound to it (checked above), or the developer's own terminal.
      if (here && isChild(here) && LEAD_ONLY.has(verb)) refuseChild(here, `'esspi ${verb}'`);        // the ticket's one lifecycle is the lead's: said plainly, before any question about the session
      if (collaborative(here)) {
        const me = boundSession();
        const bad = teamRefProblem(verb, args.filter((a) => !a.startsWith("--")), { team: me.team, id: me.id });
        if (bad) refuse(bad);
      } else if (p.ownerTask && here) {
        const bad = teamRefProblem(verb, args.filter((a) => !a.startsWith("--")), { team: p.ownerTask.team, id: p.ownerTask.id });
        if (bad) refuse(bad);
      }
      return;
    }
  }
}
