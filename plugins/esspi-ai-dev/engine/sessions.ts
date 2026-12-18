// Session registry: which running Claude Code sessions are known to run an engine that understands collaborative state.
//
// WHO WRITES A RECORD. Only the engine itself, from the SessionStart hook of the plugin the session actually loaded: the record names that plugin's folder and the
// digest of its files, so what is claimed can be re-derived from disk by anyone who relies on it (capability.ts). Nothing a session SAYS is trusted.
// WHO RELIES ON IT. The schema-2 move (compat.ts) and ticket start. A live session in this repository without a verifiable record blocks the move. An older
// plugin never writes a record, and is never asked to: absence is what identifies it.
// WHAT KEEPS IT HONEST. A record is keyed by pid AND process start time (a reused pid is a different process); a record whose process is gone is stale and is
// deleted; a session that is terminated, interrupted or resumed ends up as: old record stale and pruned, the resumed process (a new pid) registers itself afresh.
// CONCURRENCY. Registering, pruning and the schema move all run under the same `sessions` lock, so a move never judges a half-written registry and a session
// that registers during a move either lands before it (and is seen) or after it (and finds schema 2, which it understands).
import { readFileSync, readdirSync, renameSync, unlinkSync, writeSync, openSync, closeSync, fsyncSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { currentIdentity, verifyIdentity, type EngineIdentity } from "./capability.ts";
import { withLock } from "./fsx.ts";
import { currentPlatform, type ListResult, type Platform, type SessionProbe } from "./platform.ts";
import type { Store } from "./state.ts";
import { now } from "./util.ts";

export interface SessionRecord { v: 1; pid: number; startTime: string; sessionId?: string; cwd: string; engine: EngineIdentity; at: string }

export const sessionsDir = (store: Store): string => join(store.ctx.stateDir, "sessions");
const fileFor = (store: Store, pid: number): string => join(sessionsDir(store), `${pid}.json`);
export const sessionsLock = (store: Store): string => store.lockPath("sessions");

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, Buffer.from(text)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (e) { try { unlinkSync(tmp); } catch { /* none */ } throw e; }
}

export function readRecord(store: Store, pid: number): SessionRecord | null {
  try {
    const r = JSON.parse(readFileSync(fileFor(store, pid), "utf8")) as Partial<SessionRecord>;
    return r && r.v === 1 && r.pid === pid && typeof r.startTime === "string" && r.engine ? (r as SessionRecord) : null;
  } catch { return null; }
}
export function allRecords(store: Store): SessionRecord[] {
  try { return readdirSync(sessionsDir(store)).filter((n) => /^\d+\.json$/.test(n)).map((n) => readRecord(store, Number(n.slice(0, -5)))).filter((r): r is SessionRecord => !!r); } catch { return []; }
}

/** Delete records whose process is gone or whose pid now belongs to another process. Only when the live list is trustworthy; never otherwise. Caller holds the sessions lock. */
export function pruneUnderLock(store: Store, listed: ListResult): string[] {
  if (!listed.ok) return [];
  const live = new Map(listed.procs.map((p) => [p.pid, p.startTime]));
  const gone: string[] = [];
  try {
    for (const n of readdirSync(sessionsDir(store))) {
      const m = /^(\d+)\.json$/.exec(n);
      if (!m) { if (/\.tmp$/.test(n)) { try { unlinkSync(join(sessionsDir(store), n)); } catch { /* another process */ } } continue; }      // a crashed writer's temp file
      const rec = readRecord(store, Number(m[1]));
      if (!rec || live.get(rec.pid) !== rec.startTime) { try { unlinkSync(join(sessionsDir(store), n)); gone.push(n); } catch { /* already gone */ } }
    }
  } catch { /* no registry yet */ }
  return gone;
}
export function pruneStale(store: Store, platform: Platform = currentPlatform()): string[] {
  return withLock(sessionsLock(store), () => pruneUnderLock(store, platform.listSessions()));
}

export type RegisterResult = { registered: true; pid: number } | { registered: false; why: string };
/**
 * Register the Claude Code session that started the current process (the SessionStart hook calls this). Idempotent; refreshes the record. Where sessions cannot be
 * identified (an unsupported platform, or no session among the ancestors) it returns `registered: false` with the reason and writes nothing: that is not an error.
 */
export function registerSession(store: Store, opts: { platform?: Platform; fromPid?: number; sessionId?: string; identity?: EngineIdentity } = {}): RegisterResult {
  const platform = opts.platform ?? currentPlatform();
  if (!platform.supported) return { registered: false, why: platform.diagnostic() };
  const owner = platform.owningSession(opts.fromPid ?? process.pid);
  if (!owner.ok) return { registered: false, why: owner.why };
  const identity = opts.identity ?? currentIdentity();
  const rec: SessionRecord = { v: 1, pid: owner.session.pid, startTime: owner.session.startTime, ...(opts.sessionId ? { sessionId: opts.sessionId.slice(0, 80) } : {}), cwd: owner.session.cwd, engine: identity, at: now() };
  withLock(sessionsLock(store), () => { pruneUnderLock(store, platform.listSessions()); writeAtomic(fileFor(store, rec.pid), JSON.stringify(rec)); });
  return { registered: true, pid: rec.pid };
}

export type SessionVerdict = { ok: true; engine: EngineIdentity } | { ok: false; why: string };
/** Is this live process a session whose registration is current and whose engine files still match (for the given state layout)? Unknown is NOT ok. */
export function verifySession(store: Store, p: SessionProbe, need: "schema2" | "schema3" = "schema2"): SessionVerdict {
  const rec = readRecord(store, p.pid);
  if (!rec) return { ok: false, why: "it never registered with this repository, so it may be an older ESSPI version" };
  if (rec.startTime !== p.startTime) return { ok: false, why: "its registration belongs to an earlier process that used the same id (stale)" };
  const v = verifyIdentity(rec.engine, need);
  return v.ok ? { ok: true, engine: rec.engine } : { ok: false, why: v.why };
}
