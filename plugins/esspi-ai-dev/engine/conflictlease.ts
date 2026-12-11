// Conflict-job keys and leases: the small, dependency-free part the guard hook also needs (it must stay cheap to load).
//
// A lease is a CLAIM with a fencing token, never proof that nobody else is working: when it expires it only makes a takeover POSSIBLE (see conflictjob.ts, which then also checks
// that the holder is gone, that the worktree is quiet and that the merge state is exactly what the job recorded). The token changes on every takeover, so a worker that was
// merely slow can no longer finish or fail the job.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ConflictJob, Task } from "./types.ts";

/** One job per (task, branch head, target SHA): the same triple always names the same job. */
export const jobKey = (taskId: string, headSha: string, targetSha: string): string => `${taskId}:${headSha}:${targetSha}`;

export const FINAL_JOB_STATES: ReadonlyArray<ConflictJob["state"]> = ["resolved", "published", "failed", "superseded"];

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export const leaseExpired = (j: ConflictJob): boolean => !j.lease || Date.now() >= Date.parse(j.lease.expiresAt);
/** true / false when the holder is a recorded process, undefined when it is an interactive session (no process to look at, so nothing can be concluded). */
export const holderAlive = (j: ConflictJob): boolean | undefined => (j.lease?.pid ? pidAlive(j.lease.pid) : undefined);
export const leaseLive = (j: ConflictJob): boolean => !!j.lease && !leaseExpired(j) && holderAlive(j) !== false;

/**
 * While a HEADLESS worker holds the job, no other session may change this worktree: the guard calls this for every edit, shell command and sub-agent start.
 * The worker itself carries the lease token in its environment (ESSPI_JOB_TOKEN), which its hooks and sub-agents inherit.
 */
export function exclusiveDeny(task: Task): string | null {
  const j = task.conflictJob;
  if (!j || !j.lease || j.lease.mode !== "headless" || !leaseLive(j)) return null;
  if (process.env.ESSPI_JOB_TOKEN && process.env.ESSPI_JOB_TOKEN === j.lease.token) return null;
  return `A headless conflict resolution is running in this worktree (team ${task.team}, started ${j.lease.at}, pid ${j.lease.pid ?? "?"}). Two sessions never work in one worktree: wait for it to finish (esspi conflict-job status team${task.team}), or stop it deliberately with 'esspi conflict-job abort team${task.team}'.`;
}

// ---- proof that the guard hooks run inside a headless worker ---------------------------------------------------------------------------------
// A headless `claude -p` worker is only safe if the plugin's hooks (the guard) really run in it. Each hook appends a line to a file named after the worker's token the moment it runs,
// so the worker's parent can PROVE it (not assume it) before any job work and after every agent run. No line, no trust.
const safe = (t: string): string => t.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
const markerFile = (stateDir: string, token: string, kind: "session" | "guard"): string => join(stateDir, "jobhooks", `${safe(token)}.${kind}`);
export function markHook(stateDir: string, token: string | undefined, kind: "session" | "guard"): void {
  if (!token || !safe(token)) return;
  try { mkdirSync(join(stateDir, "jobhooks"), { recursive: true }); appendFileSync(markerFile(stateDir, token, kind), `${new Date().toISOString()}\n`); } catch { /* best effort: missing evidence only ever makes the worker stop */ }
}
export function hookEvidence(stateDir: string, token: string): { session: number; guard: number } {
  const n = (k: "session" | "guard"): number => { const f = markerFile(stateDir, token, k); return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).length : 0; };
  return { session: n("session"), guard: n("guard") };
}
export function clearHooks(stateDir: string, token: string): void { for (const k of ["session", "guard"] as const) { try { rmSync(markerFile(stateDir, token, k), { force: true }); } catch { /* ignore */ } } }
/** Evidence files of workers that never cleaned up (killed, or an orphaned run that outlived its worker) are removed after a day. */
export function sweepHooks(stateDir: string): void {
  const d = join(stateDir, "jobhooks");
  try { for (const f of readdirSync(d)) { try { if (Date.now() - statSync(join(d, f)).mtimeMs > 24 * 3600_000) rmSync(join(d, f), { force: true }); } catch { /* ignore */ } } } catch { /* none */ }
}
