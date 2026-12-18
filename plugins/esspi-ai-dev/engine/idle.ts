// End-of-turn evidence (Beta.17 Phase 6). A session's conversation file being quiet is NOT proof that it is idle (a long build, a waiting prompt, a sub-agent, a tool that prints nothing for
// minutes). The one positive signal Claude Code gives is the `Stop` hook: it fires when a session finishes a turn and waits for its developer. The monitor's hook script records it here, per task
// and per session, OUTSIDE the monitor's view folder (a retired ticket's views are deleted; this evidence must outlive them until the terminals are closed).
// The terminal-closing code (launchclose.ts) closes only a session whose latest conversation entry is not newer than its latest recorded end of turn, with no sub-agent running. No record = nothing proven.
// Nothing here ever throws into a hook, and nothing here decides anything.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, ensureDir } from "./fsx.ts";

export interface IdleSession { at: string; agents: number }
export interface IdleFile { v: 1; sessions: Record<string, IdleSession> }
const MAX_SESSIONS = 8;
const SESSION = /^[0-9a-zA-Z-]{8,64}$/;

export const idleFile = (stateDir: string, taskId: string): string => join(stateDir, "idle", `${taskId}.json`);

export function readIdle(stateDir: string, taskId: string): IdleFile {
  try {
    const f = JSON.parse(readFileSync(idleFile(stateDir, taskId), "utf8")) as Partial<IdleFile>;
    if (f && f.v === 1 && f.sessions && typeof f.sessions === "object") return { v: 1, sessions: f.sessions as Record<string, IdleSession> };
  } catch { /* none yet */ }
  return { v: 1, sessions: {} };
}

/** A session finished a turn: it is waiting for its developer. `agents` = sub-agents the monitor still believes are running. Bounded and best-effort. */
export function recordIdle(stateDir: string, taskId: string, sessionId: string | undefined, agents: number, atIso = new Date().toISOString()): void {
  try {
    if (!sessionId || !SESSION.test(sessionId)) return;
    const f = readIdle(stateDir, taskId);
    f.sessions[sessionId] = { at: atIso, agents: Math.max(0, Math.floor(agents) || 0) };
    const keep = Object.entries(f.sessions).sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at)).slice(0, MAX_SESSIONS);
    ensureDir(join(stateDir, "idle"));
    atomicWrite(idleFile(stateDir, taskId), JSON.stringify({ v: 1, sessions: Object.fromEntries(keep) } satisfies IdleFile));
  } catch { /* evidence is optional; its absence only means a terminal is left open */ }
}
