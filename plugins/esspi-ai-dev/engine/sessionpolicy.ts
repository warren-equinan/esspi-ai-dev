// Enforcing the ticket communication policy on REAL sessions (Beta.14, Phase 6). The policy itself (what is restricted and how) is messaging.ts; this module applies it.
//
//   Worker  SessionStart of a worker's session reads the command line of the running Claude Code process. A restricted session is recorded (task.ticket.messaging). An unrestricted
//           one (not started by ESSPI's launcher, an old command, a hand-typed `claude`) is PAUSED by the engine under ticket.requireMessagingDeny: the guard already refuses edits
//           to a paused task, so it can change nothing until a session that proves the restriction takes it over (esspi ticket resume ...), which resumes it. With the explicit
//           opt-out (requireMessagingDeny: false) nothing is paused and the status says so loudly.
//   Lead    The lead is the developer's own, already running session; ESSPI cannot add rules to a running process (Claude Code reads --settings at launch only). So the lead's
//           session is judged at the step where the ticket becomes collaborative, `esspi ticket activate`: unrestricted + required = refused, with the exact command that restarts
//           the SAME conversation with the policy (esspi ticket lead-command T<n>).
// Nothing here is an approval, and nothing here reads or writes the developer's settings.
import { readFileSync } from "node:fs";
import { markState } from "./workflow.ts";
import { pauseWorker } from "./delegate.ts";
import { engineMail } from "./mailbox.ts";
import { currentPlatform, type Platform } from "./platform.ts";
import { restrictedCommand, sessionRestriction, type SessionRestriction } from "./messaging.ts";
import type { Store } from "./state.ts";
import type { State, Task } from "./types.ts";
import { EsspiError, now } from "./util.ts";

/** The restriction of the Claude Code session that started THIS process (its nearest ancestor session), judged from its command line. */
export function runningSessionRestriction(store: Store, platform: Platform = currentPlatform()): SessionRestriction {
  let argv: string[] | undefined;
  try { if (platform.supported) { const o = platform.owningSession(process.pid); if (o.ok) argv = o.session.argv; } } catch { argv = undefined; }
  return sessionRestriction(argv, store.ctx.repoRoot);
}

export interface PolicyOutcome { level: SessionRestriction["level"]; why: string; paused: boolean; resumed: boolean; notice?: string }

/** A worker's session just started: record what it really is, pause an unrestricted one (when required), resume one that was paused for that reason and now proves it. */
export function enforceWorkerSession(store: Store, taskId: string, sessionId: string | undefined, platform: Platform = currentPlatform()): PolicyOutcome {
  const r = runningSessionRestriction(store, platform); const require = store.config().ticket.requireMessagingDeny;
  const out: PolicyOutcome = { level: r.level, why: r.why, paused: false, resumed: false };
  store.mutate((s) => {
    const t = s.tasks[taskId]; if (!t?.ticket || t.ticket.role !== "child") return;
    t.ticket.messaging = { level: r.level, at: now(), ...(sessionId ? { sessionId } : {}), why: r.why };
    if (r.level === "unverified" && require) {
      const lead = s.tasks[t.ticket.parent ?? ""]?.team ?? "T<n>";
      if (t.state !== "PAUSED") {                                                                       // paused by THIS rule only: a worker already paused for another reason is never resumed by it
        pauseWorker(s, t.id, "this session is not restricted from Claude Code's native cross-session messaging (SendMessage, ListAgents), which ticket.requireMessagingDeny requires");
        if ((t.state as string) === "PAUSED") { t.ticket.policyPaused = true; t.blockedReason = `Paused by ESSPI: its session is not restricted from native messaging. Restart it with: esspi ticket resume ${lead} team${t.team}`; }
      }
      out.paused = (t.state as string) === "PAUSED";
      store.event("session-unrestricted", { task: t.id, team: t.team, why: r.why.slice(0, 100) });
      out.notice = `[esspi] PAUSED: this session is not restricted from Claude Code's native cross-session messaging (${r.why}). Change nothing. The ticket lead or the developer restarts you with: esspi ticket resume ${s.tasks[t.ticket.parent ?? ""]?.team ?? "T<n>"} team${t.team}.`;
    } else if (r.level !== "unverified" && t.ticket.policyPaused && t.state === "PAUSED" && t.resumeTo) {
      const to = t.resumeTo; markState(t, to); t.resumeTo = undefined; t.blockedReason = undefined; t.ticket.policyPaused = false; out.resumed = true;
      engineMail(s, t.ticket.ticketId, t, "resume", "ESSPI confirmed that this session is restricted from native messaging. You may continue where you stopped, inside the same scope.");
      store.event("session-restricted-resume", { task: t.id, team: t.team });
    } else if (r.level === "unverified" && !require) {
      out.notice = `[esspi] WARNING: this session is NOT restricted from native cross-session messaging, and ticket.requireMessagingDeny is false (the guard-only opt-out). Use esspi mail for every message to teammates.`;
    }
  });
  return out;
}

/** `esspi ticket activate`: the lead's own session must be restricted, or the explicit opt-out must be on. Records what was seen on the lead's task. */
export function assertLeadRestricted(store: Store, leadId: string, platform: Platform = currentPlatform()): SessionRestriction {
  const r = runningSessionRestriction(store, platform); const require = store.config().ticket.requireMessagingDeny;
  store.mutate((s) => {                                                                              // written only when it changed, so a refused activation leaves the state byte-for-byte as it was
    const t = s.tasks[leadId]; if (!t?.ticket) return;
    if (t.ticket.messaging?.level !== r.level || t.ticket.messaging?.why !== r.why) t.ticket.messaging = { level: r.level, at: now(), why: r.why };
    if (t.ticket.policy?.requireMessagingDeny !== require) t.ticket.policy = { requireMessagingDeny: require, at: now() };
  });
  if (r.level === "unverified" && require) {
    const lead = store.read().tasks[leadId]!;
    throw new EsspiError("LEAD_UNRESTRICTED", `Workers are not started: this lead session is not restricted from Claude Code's native cross-session messaging (SendMessage, ListAgents), which could reach other tickets or sessions outside ESSPI's mailbox. ${r.why}. Claude Code reads session options at launch only, so ESSPI cannot add the rule to this running session. Restart this SAME conversation with the policy; the plan, its approval and the ticket stay exactly as they are. ESSPI never ends a session: close this one yourself (type /exit; the conversation is kept), then in a terminal of your own run:\n  esspi ticket lead-launch ${lead.team}\n(in VS Code with the ESSPI launcher it opens the terminal for you; add --manual to print the single command instead, or by hand: ${leadCommandText(store.read(), lead, observedSessionId(store, lead.id))}). Then run esspi ticket activate ${lead.team} again. (Or deny both tools once in your own Claude Code settings. To accept the guard-only level instead, set "ticket": { "requireMessagingDeny": false } in this repository's ESSPI config; a warning is then shown everywhere.)`);
  }
  return r;
}

/** The command that restarts the lead's session with the policy, resuming its conversation when the engine has seen its session id. */
export function leadCommandText(s: State, lead: Task, sessionId?: string): string { void s; return restrictedCommand(lead.worktree, sessionId); }

/** The Claude session id the hooks last linked to this task (events log), or undefined: used only to word the restart command. */
export function observedSessionId(store: Store, taskId: string): string | undefined {
  try {
    let id: string | undefined;
    for (const line of readFileSync(store.eventsFile, "utf8").split("\n")) { if (!line.includes('"kind":"session"') || !line.includes(taskId)) continue; try { const e = JSON.parse(line) as { task?: string; session?: string }; if (e.task === taskId && typeof e.session === "string" && /^[0-9a-f-]{36}$/.test(e.session)) id = e.session; } catch { /* skip */ } }
    return id;
  } catch { return undefined; }
}
