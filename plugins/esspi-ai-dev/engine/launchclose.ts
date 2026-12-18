// Closing a finished ticket's worker terminals (Beta.17, launcher protocol close1). The engine decides everything; the VS Code launcher only closes the terminal it opened.
//
// THE PROTOCOL (the launch protocol's twin: pull model, nothing pushed, no process killed, no keystroke sent):
//   1. request   After the cleanup retired the ticket's monitor (ticketcleanup.ts), the engine writes ONE small file C-<id>.json to the same machine-wide inbox:
//                {requestId, repoRoot, ticketId, nonce}. It holds no command and no terminal name. The state keeps the sha-256 of the nonce, an expiry, and the worker it belongs to.
//   2. spec      The launcher runs the FIXED command `esspi ticket close-spec --request <id>`. The engine re-checks EVERYTHING now (the cleanup record is this ticket's own and its
//                gates still hold, the worker is this ticket's INTEGRATED worker, its worktree and launch/session ids are the immutable ones recorded at cleanup, no newer session exists,
//                the session is not the lead's, nobody else uses the worktree, and the session PROVABLY ended its last turn: idle.ts) and answers with the exact terminals that may be closed. The nonce is consumed.
//   3. check     Phase 6: the launcher proves, on its own side, that each terminal is the one it opened, then runs `esspi ticket close-check --request <id>`: the engine repeats EVERY check
//                from step 2 at that moment (a delayed request can never close a session that became active in between) and only then moves the worker to CLOSING. A go-ahead is single-use and short-lived.
//   4. report    The launcher says what it did: closed | not-found | left-open. `closed` is accepted only for a worker in CLOSING and only after VS Code CONFIRMED the terminal ended (asking for a
//                closure is not a closure). A request that is never answered, or a dispose never confirmed, ends as LEFT_OPEN for the developer to close.
// What can go wrong never blocks anything: a refusal, a missing or old launcher, a closed window, a crash, an expired request - each ends in LEFT_OPEN / MANUAL / GONE with the reason
// recorded, and the ticket, its history and its slots are untouched (slots were freed at INTEGRATED; nothing here holds one).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { assertTicketOperable } from "./compat.ts";
import { atomicWrite, ensureDir } from "./fsx.ts";
import { readIdle } from "./idle.ts";
import { inboxDir, launcherCanClose, sessionName, writeLauncherInfo } from "./launch.ts";
import { ticketTag } from "./native.ts";
import { realish } from "./paths.ts";
import type { Store } from "./state.ts";
import type { CleanupWorker, LaunchRecord, State, Task, TicketCleanup } from "./types.ts";
import { EsspiError, newId, now, sha256 } from "./util.ts";

export const CLOSE_TTL_MS = 10 * 60_000;
/** A session whose conversation file changed more recently than this is working (or about to). */
export const QUIET_MS = 60_000;
/** An open turn (a tool call or a message still unanswered) counts as working for this long after the file last changed. */
const OPEN_TURN_MS = 10 * 60_000;
/** Busy answers re-ask this many times (a minute apart), then the terminal is left open for the developer. */
export const MAX_BUSY = 5;
/** The Stop hook runs just after the last conversation entry is written; anything newer than this is a new turn. */
const IDLE_SKEW_MS = 15_000;
/** The engine's go-ahead (close-check) is good for this long: a launcher that is slow (a sleeping machine, a hung window) must ask again. */
export const CHECK_TTL_MS = 120_000;
/** A dispose that VS Code never confirmed is ended (left open) after this long. */
export const CONFIRM_TTL_MS = 120_000;
const CLOSE_ID = /^C-\d{8}-[0-9a-f]{8}$/;
const REASON = /^[a-z0-9-]{1,40}$/;
export const closeRequestFile = (id: string): string => join(inboxDir(), `${id}.json`);

export interface CloseTarget { launchId: string; sessionId: string; name: string; generation: number }
export interface CloseSpec { requestId: string; taskId: string; ticketId: string; team: string; cwd: string; targets: CloseTarget[] }

const find = (s: State, requestId: string): { lead: Task; c: TicketCleanup; w: CleanupWorker } | null => {
  for (const lead of Object.values(s.tasks)) {
    const c = lead.ticket?.role === "parent" ? lead.ticket.cleanup : undefined; if (!c) continue;
    const w = c.workers.find((x) => x.close?.requestId === requestId); if (w) return { lead, c, w };
  }
  return null;
};
const setEnd = (store: Store, leadId: string, taskId: string, terminal: CleanupWorker["terminal"], reason: string): void => {
  store.mutate((s) => {
    const w = s.tasks[leadId]?.ticket?.cleanup?.workers.find((x) => x.taskId === taskId); if (!w) return;
    w.terminal = terminal; w.note = reason; if (w.close) w.close.reportedAt = now();
  });
};

// ------------------------------------------------------------------------------------------------------------------ 1. request
/** Ask the launcher to close ONE worker's terminals. Idempotent and duplicate-proof: a worker that already has a request (or an end) gets nothing new. Never throws. */
export function requestClose(store: Store, leadId: string, taskId: string, nowMs = Date.now()): "requested" | "manual" | "skipped" {
  try {
    if (!launcherCanClose()) { store.mutate((s) => { const w = s.tasks[leadId]?.ticket?.cleanup?.workers.find((x) => x.taskId === taskId); if (w && w.terminal === "PENDING") { w.terminal = "MANUAL"; w.note = "the launcher is not running or cannot close terminals: close it yourself when you no longer need it (its work is integrated and kept)"; } }); return "manual"; }
    const nonce = randomBytes(16).toString("hex"); let requestId = ""; let ticketId = "";
    store.mutate((s) => {
      const c = s.tasks[leadId]?.ticket?.cleanup; const w = c?.workers.find((x) => x.taskId === taskId);
      if (!c || !w || w.terminal !== "PENDING" || w.close || (w.retryAfter && nowMs < Date.parse(w.retryAfter))) return;      // already requested, ended, or still waiting out a busy answer
      requestId = newId("C"); while (Object.values(s.tasks).some((t) => t.ticket?.cleanup?.workers.some((x) => x.close?.requestId === requestId))) requestId = newId("C");
      w.terminal = "REQUESTED"; w.close = { requestId, nonceHash: sha256(nonce), requestedAt: new Date(nowMs).toISOString(), expiresAt: new Date(nowMs + CLOSE_TTL_MS).toISOString() }; ticketId = c.ticketId;
      store.event("close-request", { lead: leadId, task: taskId, request: requestId });
    });
    if (!requestId) return "skipped";
    try { ensureDir(inboxDir()); writeLauncherInfo(); atomicWrite(closeRequestFile(requestId), JSON.stringify({ requestId, repoRoot: store.ctx.repoRoot, ticketId, kind: "close", nonce })); }
    catch { setEnd(store, leadId, taskId, "LEFT_OPEN", "the close request could not be written: close the terminal yourself"); return "skipped"; }
    return "requested";
  } catch { return "skipped"; }
}

/** Ends requests nobody answered. Called by every cleanup pass; the worker is left open (never retried blindly) and the developer is told. */
export function expireCloses(store: Store, nowMs = Date.now()): number {
  let n = 0;
  store.mutate((s) => {
    for (const lead of Object.values(s.tasks)) for (const w of lead.ticket?.cleanup?.workers ?? []) {
      if (w.terminal === "CLOSING" && w.close) {                                                          // the dispose was sent, VS Code's confirmation never came: not proven closed
        if (nowMs - Date.parse(w.close.checkedAt ?? w.close.specAt ?? w.close.requestedAt) <= CONFIRM_TTL_MS) continue;
        w.terminal = "LEFT_OPEN"; w.note = "the launcher was told to close it but never confirmed that it ended: check the terminal and close it yourself if it is still open"; w.close.reportedAt = now(); n++; continue;
      }
      if (w.terminal !== "REQUESTED" || !w.close) continue;
      const late = nowMs >= Date.parse(w.close.expiresAt) || (w.close.specAt && nowMs - Date.parse(w.close.specAt) > CHECK_TTL_MS);
      if (!late) continue;
      w.terminal = "LEFT_OPEN"; w.note = w.close.specAt ? "the launcher took the instruction but never reported: check the terminal and close it yourself" : "the launcher did not answer (not running, or no window has this repository open): close the terminal yourself"; w.close.reportedAt = now(); n++;
      try { unlinkSync(closeRequestFile(w.close.requestId)); } catch { /* already gone */ }
    }
  });
  return n;
}

// ------------------------------------------------------------------------------------------------------------------ 2. spec
/** The last JSON entry of a conversation file, read from its tail only. Null when nothing recognizable is there. */
function lastEntry(file: string): { type?: string; message?: { stop_reason?: string | null } } | null {
  try {
    const size = statSync(file).size; const len = Math.min(size, 65_536); const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(len); readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n").filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) { try { const o = JSON.parse(lines[i]!) as { type?: string }; if (o && (o.type === "assistant" || o.type === "user")) return o as never; } catch { /* a cut first line */ } }
    } finally { closeSync(fd); }
  } catch { /* unreadable */ }
  return null;
}

/** Why this session may NOT be closed right now, or null. "Busy" is a retry; anything else is final. Evidence is files only: no process is touched. */
function activityProblem(store: Store, task: Task, rec: LaunchRecord | undefined, nowMs: number): { busy: boolean; why: string } | null {
  if (!rec?.transcript || !existsSync(rec.transcript)) return { busy: false, why: "the session's conversation file is not known, so nothing proves it is idle" };
  let age: number; try { age = nowMs - statSync(rec.transcript).mtimeMs; } catch { return { busy: false, why: "the session's conversation file cannot be read" }; }
  if (age < QUIET_MS) return { busy: true, why: `the session was active ${Math.max(0, Math.round(age / 1000))} s ago` };
  // A quiet conversation file proves nothing by itself (a long build, a prompt waiting for an answer, a sub-agent). The positive evidence is the session's own END-OF-TURN signal (the Stop hook,
  // idle.ts): recorded for THIS session, with no sub-agent running, and nothing written to the conversation after it. Without it, active execution cannot be ruled out: the terminal stays open.
  const mark = readIdle(store.ctx.stateDir, task.id).sessions[rec.sessionId];
  if (!mark) return { busy: false, why: "no end-of-turn signal was ever recorded for this session, so active execution cannot be ruled out" };
  if (mark.agents > 0) return { busy: true, why: `the session ended its turn with ${mark.agents} sub-agent(s) still running` };
  const markMs = Date.parse(mark.at);
  if (!Number.isFinite(markMs)) return { busy: false, why: "the session's end-of-turn record is unreadable" };
  if (statSync(rec.transcript).mtimeMs > markMs + IDLE_SKEW_MS) return { busy: true, why: "the session was used after its last recorded end of turn" };
  const last = lastEntry(rec.transcript);
  if (last && age < OPEN_TURN_MS && ((last.type === "assistant" && last.message?.stop_reason === "tool_use") || last.type === "user")) return { busy: true, why: "the session is in the middle of a turn" };
  try {                                                                                                   // a running sub-agent of this worker (the monitor's own record, when its view still exists)
    const f = join(store.ctx.stateDir, "monitor", task.id, "agents.json");
    if (existsSync(f)) { const a = JSON.parse(readFileSync(f, "utf8")) as { agents?: Record<string, { status?: string; endedAt?: string }> }; if (Object.values(a.agents ?? {}).some((x) => x.status === "running" && !x.endedAt)) return { busy: true, why: "a sub-agent of this worker is still running" }; }
  } catch { /* the view is optional evidence */ }
  return null;
}

/** Everything that must be true for a terminal to be closed, checked from scratch against the state and the files as they are RIGHT NOW. Used twice: when the instruction is issued and again
 *  immediately before the launcher disposes the terminal. Every refusal ENDS the request (it is single-use): the worker is left open with the reason, except "busy", which is asked again
 *  a minute later (bounded). */
function recheck(store: Store, requestId: string, leadId: string, taskId: string, nowMs: number): { lead: Task; c: TicketCleanup; w: CleanupWorker; task: Task; name: string } {
  const refuse = (code: string, why: string, busy = false): never => {
    store.mutate((s) => {
      const w = s.tasks[leadId]?.ticket?.cleanup?.workers.find((x) => x.taskId === taskId); if (!w || w.close?.requestId !== requestId) return;
      if (busy && (w.attempts ?? 0) + 1 < MAX_BUSY) { w.attempts = (w.attempts ?? 0) + 1; w.terminal = "PENDING"; w.close = undefined; w.retryAfter = new Date(nowMs + QUIET_MS).toISOString(); w.note = `not closed yet: ${why}`; }
      else { w.terminal = "LEFT_OPEN"; w.note = `not closed: ${why}; close it yourself when you no longer need it`; if (w.close) w.close.reportedAt = now(); }
    });
    try { unlinkSync(closeRequestFile(requestId)); } catch { /* already gone */ }
    store.event("close-refused", { lead: leadId, task: taskId, code, busy });
    throw new EsspiError(code, `Nothing was closed: ${why}.`);
  };
  const s = store.read(); const lead = s.tasks[leadId]; const c = lead?.ticket?.cleanup; const w = c?.workers.find((x) => x.taskId === taskId);
  if (!lead?.ticket || !c || !w || w.close?.requestId !== requestId) return refuse("STALE", "the cleanup record changed");
  if (c.id !== sha256(`${lead.id}|${lead.ticket.ticketId}|${lead.pr?.mergedAt}`).slice(0, 24)) return refuse("STALE", "the cleanup record is not this ticket's own");
  if (c.leadTaskId !== lead.id || lead.state !== "COMPLETED" || !(lead.pr?.state === "MERGED" && lead.pr.mergedAt)) return refuse("NOT_COMPLETED", "the ticket is not completed by a provider-confirmed merge");
  if (c.status !== "RETIRED" && c.status !== "RETIRING") return refuse("NOT_RETIRED", "the final summary has not finished");
  const task = s.tasks[w.taskId];
  if (!task || task.ticket?.role !== "child" || task.ticket.parent !== lead.id || task.ticket.ticketId !== c.ticketId || !(lead.ticket.children ?? []).includes(task.id)) return refuse("NOT_THIS_TICKET", "the worker does not belong to this ticket");
  if (task.state !== "INTEGRATED") return refuse("NOT_INTEGRATED", `the worker is ${task.state}, not INTEGRATED`);
  if (task.worktree !== w.worktree) return refuse("WORKTREE_CHANGED", "the worker's worktree is not the one recorded at cleanup");
  if (task.worktree === lead.worktree) return refuse("IS_LEAD", "that is the ticket lead's own folder");
  if (Object.values(s.tasks).some((t) => t.id !== task.id && t.worktree === task.worktree && !["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"].includes(t.state))) return refuse("WORKTREE_IN_USE", "another active task uses this worktree");
  // The immutable launch identities recorded at cleanup must be exactly what the launch records say; a newer session means the terminal is not the one this request is about.
  const entry = s.launches?.[task.id]; const records = entry ? [...entry.previous, entry.current] : [];
  if (!w.launches.length) return refuse("NO_LAUNCH", "no terminal opened by ESSPI's launcher is recorded for this worker");
  for (const t of w.launches) if (!records.some((r) => r.taskId === task.id && r.requestId === t.requestId && r.sessionId === t.sessionId && r.generation === t.generation)) return refuse("IDENTITY_MISMATCH", "a recorded launch does not match the launch records");
  if (!entry || entry.current.generation !== Math.max(...w.launches.map((x) => x.generation))) return refuse("NEWER_SESSION", "a newer session was started for this worker after the cleanup recorded it");
  const leadSession = lead.ticket.leadSession?.sessionId;
  if (leadSession && w.launches.some((x) => x.sessionId === leadSession)) return refuse("IS_LEAD", "one of the sessions is the ticket lead's own session");
  const act = activityProblem(store, task, entry.current, nowMs); if (act) return refuse(act.busy ? "BUSY" : "NOT_PROVEN_IDLE", act.why, act.busy);
  return { lead, c, w, task, name: sessionName(c.ticketId, ticketTag(store.ctx.repoRoot, lead.id), task.team) };
}
const specOf = (requestId: string, c: TicketCleanup, w: CleanupWorker, task: Task, name: string): CloseSpec =>
  ({ requestId, taskId: task.id, ticketId: c.ticketId, team: task.team, cwd: task.worktree, targets: w.launches.map((x) => ({ launchId: x.requestId, sessionId: x.sessionId, name, generation: x.generation })) });

export function issueCloseSpec(store: Store, requestId: string, opts: { nowMs?: number } = {}): CloseSpec {
  const nowMs = opts.nowMs ?? Date.now();
  if (!CLOSE_ID.test(String(requestId))) throw new EsspiError("BAD_REQUEST", "That is not a close request id.");
  const s0 = store.read(); assertTicketOperable(s0);
  const hit = find(s0, requestId); if (!hit) throw new EsspiError("NO_REQUEST", "No such close request in this repository.");
  const { lead: lead0, w: w0 } = hit; const leadId = lead0.id;
  if (w0.terminal !== "REQUESTED" || !w0.close) throw new EsspiError("ALREADY_USED", `This close request was already ${w0.close?.specAt ? "used" : "ended"} (${w0.terminal}). A request can be used once.`);
  if (w0.close.specAt) throw new EsspiError("ALREADY_USED", "This close request was already used. A request can be used once.");
  if (nowMs >= Date.parse(w0.close.expiresAt)) { expireCloses(store, nowMs); throw new EsspiError("EXPIRED", "This close request expired; the terminal was left open."); }
  // The file must be the one the engine wrote.
  let file: { requestId?: unknown; repoRoot?: unknown; nonce?: unknown };
  try { file = JSON.parse(readFileSync(closeRequestFile(requestId), "utf8")) as typeof file; } catch { throw new EsspiError("NO_REQUEST", "The request file is missing or unreadable."); }
  const given = Buffer.from(createHash("sha256").update(String(file.nonce ?? "")).digest("hex")); const want = Buffer.from(w0.close.nonceHash);
  if (file.requestId !== requestId || typeof file.repoRoot !== "string" || realish(file.repoRoot) !== realish(store.ctx.repoRoot) || given.length !== want.length || !timingSafeEqual(given, want)) throw new EsspiError("FORGED_REQUEST", "The request file does not match what the engine issued. Nothing was closed.");

  const { c, w, task, name } = recheck(store, requestId, leadId, w0.taskId, nowMs);
  const spec = specOf(requestId, c, w, task, name);
  store.mutate((st) => { const x = st.tasks[leadId]?.ticket?.cleanup?.workers.find((y) => y.taskId === w0.taskId); if (!x?.close || x.close.requestId !== requestId || x.close.specAt) throw new EsspiError("ALREADY_USED", "This close request was just used by another process."); x.close.specAt = new Date(nowMs).toISOString(); });
  try { unlinkSync(closeRequestFile(requestId)); } catch { /* already removed */ }
  store.event("close-spec", { lead: leadId, task: task.id, request: requestId, targets: spec.targets.length });
  return spec;
}

// ------------------------------------------------------------------------------------------------------------------ 3. check (immediately before disposal)
/**
 * The launcher has proven, on its side, which terminals are the ones it opened. Before it disposes them it asks again: the engine repeats every check of the spec at THIS moment. A go-ahead
 * comes only for a request whose instruction was issued recently and not yet used; the worker moves to CLOSING (the engine now expects a confirmation, not a closure). A session that became
 * active in between is refused: busy ones are asked about again later, anything else ends the request left open. Never closes anything itself.
 */
export function confirmClose(store: Store, requestId: string, opts: { nowMs?: number } = {}): CloseSpec {
  const nowMs = opts.nowMs ?? Date.now();
  if (!CLOSE_ID.test(String(requestId))) throw new EsspiError("BAD_REQUEST", "That is not a close request id.");
  assertTicketOperable(store.read());
  const hit = find(store.read(), requestId); if (!hit) throw new EsspiError("NO_REQUEST", "No such close request in this repository.");
  const leadId = hit.lead.id; const w0 = hit.w;
  if (w0.terminal !== "REQUESTED" || !w0.close?.specAt) throw new EsspiError("WRONG_STATE", `A close request can be confirmed only after its instruction was issued and before it ended (this one is ${w0.terminal}).`);
  if (w0.close.checkedAt) throw new EsspiError("ALREADY_USED", "This close request was already confirmed. A go-ahead can be used once.");
  if (nowMs - Date.parse(w0.close.specAt) > CHECK_TTL_MS) { expireCloses(store, nowMs); throw new EsspiError("EXPIRED", "The instruction is too old to act on; the terminal was left open."); }
  const { c, w, task, name } = recheck(store, requestId, leadId, w0.taskId, nowMs);
  store.mutate((st) => {
    const x = st.tasks[leadId]?.ticket?.cleanup?.workers.find((y) => y.taskId === w0.taskId);
    if (!x?.close || x.close.requestId !== requestId || x.terminal !== "REQUESTED" || x.close.checkedAt) throw new EsspiError("ALREADY_USED", "This close request was just used by another process.");
    x.terminal = "CLOSING"; x.close.checkedAt = new Date(nowMs).toISOString();
  });
  store.event("close-check", { lead: leadId, task: task.id, request: requestId });
  return specOf(requestId, c, w, task, name);
}

// ------------------------------------------------------------------------------------------------------------------ 4. report
/**
 * What the launcher did. `closed` is accepted only for a worker in CLOSING (the engine's go-ahead was given) and means VS Code CONFIRMED that the terminal ended; `not-found` (nothing of the
 * launcher's was there to close) after the instruction was issued; `left-open` (the launcher declined or could not) any time before an end. A repeat or late report changes nothing.
 */
export function reportClose(store: Store, requestId: string, result: string, reason?: string): { status: string } {
  if (!CLOSE_ID.test(String(requestId))) throw new EsspiError("BAD_REQUEST", "That is not a close request id.");
  if (!["closed", "not-found", "left-open"].includes(result)) throw new EsspiError("BAD_ARGS", "esspi ticket close-report --request <id> --result closed|not-found|left-open [--reason <code>]");
  const why = reason && REASON.test(reason) ? reason : undefined;
  return store.mutate((s) => {
    const hit = find(s, requestId); if (!hit) throw new EsspiError("NO_REQUEST", "No such close request.");
    const w = hit.w;
    if (w.terminal !== "REQUESTED" && w.terminal !== "CLOSING") return { status: w.terminal };              // a repeated (or late) report changes nothing
    if (result !== "left-open" && !w.close!.specAt) throw new EsspiError("WRONG_STATE", "A terminal can only be reported closed after its instruction was issued.");
    if (result === "closed" && w.terminal !== "CLOSING") throw new EsspiError("WRONG_STATE", "A terminal can only be reported closed after the engine's go-ahead (close-check) and VS Code's confirmation.");
    w.close!.reportedAt = now();
    if (result === "closed") { w.terminal = "CLOSED"; w.note = "closed by the launcher (VS Code confirmed it ended)"; }
    else if (result === "not-found") { w.terminal = "GONE"; w.note = "no terminal of the launcher was found any more (already closed)"; }
    else { w.terminal = "LEFT_OPEN"; w.note = `left open by the launcher${why ? ` (${why})` : ""}: close it yourself when you no longer need it`; }
    store.event("close-report", { task: w.taskId, result, reason: why });
    return { status: w.terminal };
  });
}
