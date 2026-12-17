// Is a worker's interactive Claude Code session running, and if it is not, how did it end? Plain code over the platform interface (platform.ts): no model, no guessing.
//
// EVIDENCE. A running session is found by the id on its command line (`--session-id <uuid>` for a fresh launch, `--resume <uuid>` for a resumed one; a hook's parent is only a
// `sh -c` wrapper, the grandparent is the session: measured in the feasibility experiments) OR by its working directory being inside the worker's worktree (a session the
// developer opened by hand there counts too, so ESSPI never starts a second one beside it). Either match is "live".
// UNKNOWN IS NOT DEAD. If the process table cannot be read (a platform without an adapter, an unreadable /proc) the answer is "unknown", and unknown NEVER leads to a launch,
// a resume or a "terminated" verdict.
//
// HOW A SESSION THAT IS NOT RUNNING ENDED (the classes the live monitor shows):
//   expected     the worker's work is recorded as finished (handed off, integrated) or the task ended or was paused by the engine: nothing is wrong.
//   recoverable  the session started (its SessionStart hook ran and the launch is confirmed), the task is still mid-work, and its transcript still exists: it can be resumed.
//   unexpected   the task is mid-work and the process is gone, but there is nothing to resume (never confirmed, or the transcript is gone).
//   not-started  no interactive session was ever confirmed for this worker (the launch is still pending, failed, or never requested).
import { existsSync } from "node:fs";
import { isInside } from "./paths.ts";
import type { Platform, SessionProbe } from "./platform.ts";
import type { EndClass, LaunchRecord, Task } from "./types.ts";

export type Probe = { state: "live"; pids: number[]; why: string } | { state: "dead" } | { state: "unknown"; why: string };

/** Does this process's command line carry exactly this session id as the value of --session-id / --resume? */
export function mentionsSession(p: SessionProbe, id: string): boolean {
  const argv = p.argv ?? p.cmd;
  return argv.some((a, i) => a === `--session-id=${id}` || a === `--resume=${id}` || (a === id && /^(--session-id|--resume|-r)$/.test(argv[i - 1] ?? "")));
}

export function probeSession(platform: Platform, target: { sessionId?: string; worktree: string }): Probe {
  if (!platform.supported) return { state: "unknown", why: platform.diagnostic() };
  const l = platform.listSessions();
  if (!l.ok) return { state: "unknown", why: l.why };
  const hits = l.procs.filter((p) => (target.sessionId && mentionsSession(p, target.sessionId)) || (p.cwd && isInside(p.cwd, target.worktree)));
  return hits.length ? { state: "live", pids: hits.map((p) => p.pid), why: `a Claude Code session is running here (pid ${hits.map((p) => p.pid).join(", ")})` } : { state: "dead" };
}

const MID_WORK = ["INITIALIZING", "DEVELOPING", "REVISING", "VERIFYING", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "ADVANCED_REVIEW"];
const FINISHED = ["DONE_CHILD", "INTEGRATED", "COMPLETED", "CANCELLED", "FAILED", "PAUSED"];

export function classifyEnd(a: { probe: Probe; task: Task | undefined; rec: LaunchRecord | undefined; transcriptExists: boolean }): { class: EndClass; note: string } {
  if (a.probe.state === "unknown") return { class: "unknown", note: `liveness unknown (${a.probe.why}); nothing will be launched or resumed on this evidence` };
  if (a.probe.state === "live") return { class: "running", note: a.probe.why };
  const t = a.task;
  if (!t || FINISHED.includes(t.state)) return { class: "expected", note: !t ? "the task is gone" : t.state === "DONE_CHILD" || t.state === "INTEGRATED" ? "the work was handed off" : t.state === "PAUSED" ? "the engine paused this worker" : `the task ended (${t.state})` };
  if (!MID_WORK.includes(t.state)) return { class: "expected", note: `the task is ${t.state}` };
  if (!a.rec || a.rec.status !== "confirmed") return { class: "not-started", note: a.rec ? `the launch is ${a.rec.status}${a.rec.reason ? ` (${a.rec.reason})` : ""} and no session ever started` : "no interactive session was requested yet" };
  if (a.transcriptExists) return { class: "recoverable", note: "the session ended while the task is unfinished; its conversation still exists, so it can be resumed" };
  return { class: "unexpected", note: "the session ended while the task is unfinished and its conversation is gone; start a new session" };
}
export const transcriptExists = (rec: LaunchRecord | undefined): boolean => !!rec?.transcript && existsSync(rec.transcript);
