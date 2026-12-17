// File-system primitives: atomic writes and a lease-based cross-process lock.
// The lock works for any number of terminals/sessions on the same machine, with no server.
import {
  closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync, appendFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { EsspiError } from "./util.ts";

export class CorruptStateError extends EsspiError {
  constructor(file: string, detail: string) {
    super("CORRUPT_STATE", `State file is unreadable (${file}): ${detail}. Failing closed; nothing was changed.`);
  }
}

export const ensureDir = (p: string): void => { mkdirSync(p, { recursive: true, mode: 0o700 }); };

/** Write a file atomically: temp file in the same directory, fsync, rename. */
export function atomicWrite(file: string, data: string): void {
  ensureDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

/** Read JSON. Missing file -> fallback. Present but unparsable -> CorruptStateError (fail closed). */
export function readJson<T>(file: string, fallback: T): T {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw e;
  }
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new CorruptStateError(file, (e as Error).message);
  }
}

export const writeJson = (file: string, value: unknown): void => atomicWrite(file, JSON.stringify(value, null, 2) + "\n");

export function appendLine(file: string, line: string): void {
  ensureDir(dirname(file));
  appendFileSync(file, line + "\n", { mode: 0o600 });
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockBody { pid: number; host: string; token: string; acquiredAt: number; leaseUntil: number }

export interface LockOptions { timeoutMs?: number; leaseMs?: number }

export class LockBusyError extends EsspiError {
  constructor(file: string) {
    super("LOCK_BUSY", `Another esspi process holds the lock (${file}).`);
  }
}

function readLock(file: string): LockBody | null | "unreadable" {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as LockBody;
  } catch {
    return "unreadable";
  }
}

function isStale(file: string, body: LockBody | "unreadable", leaseMs: number): boolean {
  if (body === "unreadable") {
    // The owner may be mid-write. Only treat as stale once it is clearly old.
    try {
      return Date.now() - statSync(file).mtimeMs > Math.max(leaseMs, 2000);
    } catch {
      return false;
    }
  }
  const expired = Date.now() > body.leaseUntil;
  if (!expired) return false;
  if (body.host !== hostname()) return Date.now() > body.leaseUntil + leaseMs * 10;
  return !pidAlive(body.pid) || Date.now() > body.leaseUntil + leaseMs * 10;
}

/**
 * Run `fn` while holding an exclusive lock file. Stale locks (expired lease AND dead owner) are
 * recovered by atomically renaming them aside, so two recoverers cannot both win.
 */
export function withLock<T>(file: string, fn: () => T, opts: LockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const leaseMs = opts.leaseMs ?? 30_000;
  ensureDir(dirname(file));
  const token = randomBytes(8).toString("hex");
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  for (;;) {
    try {
      const fd = openSync(file, "wx", 0o600);
      const body: LockBody = { pid: process.pid, host: hostname(), token, acquiredAt: Date.now(), leaseUntil: Date.now() + leaseMs };
      try {
        writeSync(fd, JSON.stringify(body));
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const body = readLock(file);
    if (body !== null && isStale(file, body, leaseMs)) {
      try {
        renameSync(file, `${file}.stale.${token}`);
        // Phase 9: the lock that was just moved aside must be the stale one that was judged. Another process may have recovered it first and created a fresh lock under the same name in the
        // meantime; moving THAT aside would let two processes run in the critical section. If what was moved is not what was judged, put it back (when the name is still free) instead of deleting it.
        const moved = readLock(`${file}.stale.${token}`);
        if (moved !== null && moved !== "unreadable" && body !== "unreadable" && moved.token !== body.token) {
          try { linkSync(`${file}.stale.${token}`, file); } catch { /* a newer lock already took the name: that owner's lease is not ours to judge */ }
        }
        rmSync(`${file}.stale.${token}`, { force: true });
      } catch {
        /* another process recovered it first; just retry */
      }
      continue;
    }
    if (Date.now() > deadline) throw new LockBusyError(file);
    sleepSync(5 + Math.floor(Math.random() * 25));
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      const cur = readLock(file);
      if (cur !== null && cur !== "unreadable" && cur.token === token) rmSync(file, { force: true });
    }
  }
}

/** Non-blocking variant: returns undefined when the lock is held (used for single-owner monitor ticks). */
export function tryLock<T>(file: string, fn: () => T, opts: LockOptions = {}): T | undefined {
  try {
    return withLock(file, fn, { ...opts, timeoutMs: 0 });
  } catch (e) {
    if (e instanceof LockBusyError) return undefined;
    throw e;
  }
}
