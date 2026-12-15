// A shared, rolling one-hour request budget for a rate-limited provider account (Bitbucket Cloud limits are per authenticated user / token, not per repository).
//
// Every HTTP request ESSPI makes with a credential is counted here: reads, pagination pages, CI reads, retries after a failure, comments and pull request creation. The counter is a small
// file in ESSPI's state home keyed by the credential's identity (never the secret), so several repositories and several ESSPI processes on this machine draw on ONE budget.
// Requests made by other tools or other machines with the same account are invisible to it: that is why the default budget (800) sits below the provider's documented limit (1,000).
//
// The budget only paces SCHEDULED PR reads. It never slows `git fetch` or local conflict detection (those do not use the provider API), and it never blocks publishing or a manual refresh.
// A slice of the budget is RESERVED: scheduled reads are paced against (budget - reserve), so approved publishing, PR comments and manual checks always have requests left even when the
// monitor has used everything it is allowed. A 429 is remembered per credential (see `noteRateLimit`): while the provider's Retry-After is running no request is sent at all.
import { join } from "node:path";
import { atomicWrite, ensureDir, readJson, withLock } from "./fsx.ts";
import { stateHome } from "./paths.ts";
import { sha256 } from "./util.ts";

const MINUTE = 60_000;
const WINDOW_MIN = 60;
interface Counter { v: 1; buckets: Record<string, number>; /** Epoch ms until which the provider asked us to stop sending requests (a 429's Retry-After). */ until?: number }

const dir = (): string => join(stateHome(), "api-budget");
const fileFor = (key: string): string => join(dir(), `${sha256(key).slice(0, 20)}.json`);

function prune(c: Counter, nowMs: number): void {
  const min = Math.floor(nowMs / MINUTE);
  for (const k of Object.keys(c.buckets)) if (min - Number(k) >= WINDOW_MIN) delete c.buckets[k];
}

/** Count `n` requests now. Best effort: accounting trouble must never break a request. */
export function recordRequest(key: string, n = 1, nowMs = Date.now()): void {
  try {
    ensureDir(dir());
    withLock(`${fileFor(key)}.lock`, () => {
      const c = readJson<Counter>(fileFor(key), { v: 1, buckets: {} });
      prune(c, nowMs);
      const m = String(Math.floor(nowMs / MINUTE));
      c.buckets[m] = (c.buckets[m] ?? 0) + n;
      atomicWrite(fileFor(key), JSON.stringify(c));
    });
  } catch { /* never throw into the caller */ }
}

/** Requests made in the last hour for this credential. */
export function usedLastHour(key: string, nowMs = Date.now()): number {
  try {
    const c = readJson<Counter>(fileFor(key), { v: 1, buckets: {} });
    const min = Math.floor(nowMs / MINUTE);
    return Object.entries(c.buckets).filter(([k]) => min - Number(k) < WINDOW_MIN).reduce((a, [, v]) => a + (Number.isFinite(v) ? v : 0), 0);
  } catch { return 0; }
}

/** Requests kept back for what a person asked for (publishing, PR comments, a manual refresh): 10% of the budget, at least 1 and at most 50 (default budget 800 -> 50). */
export const reserveOf = (budget: number): number => Math.min(50, Math.max(1, Math.floor(Math.max(1, budget) * 0.1)));

/** Remember that the provider said 429 for this credential: nothing is sent until its Retry-After (60 s when it gave none; never more than an hour) has passed. */
export function noteRateLimit(key: string, retryAfterSeconds: number | undefined, nowMs = Date.now()): number {
  const secs = Math.min(3600, Math.max(1, Math.round(retryAfterSeconds && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : 60)));
  try {
    ensureDir(dir());
    withLock(`${fileFor(key)}.lock`, () => {
      const c = readJson<Counter>(fileFor(key), { v: 1, buckets: {} });
      c.until = Math.max(c.until ?? 0, nowMs + secs * 1000);
      atomicWrite(fileFor(key), JSON.stringify(c));
    });
  } catch { /* best effort */ }
  return secs;
}
let manualCheck = false;
export const manualCheckActive = (): boolean => manualCheck;
/** Run `fn` as a check the developer asked for: it is not withheld by a provider pause (one attempt per request; a new 429 simply extends the pause). Everything else, publishing included, waits. */
export function asManualCheck<T>(manual: boolean, fn: () => T): T {
  const was = manualCheck; manualCheck = was || manual;
  try { return fn(); } finally { manualCheck = was; }
}
/** Seconds left of a provider-requested pause for this credential (0 = none). */
export function limitedFor(key: string, nowMs = Date.now()): number {
  try { const u = readJson<Counter>(fileFor(key), { v: 1, buckets: {} }).until; return typeof u === "number" && u > nowMs ? Math.ceil((u - nowMs) / 1000) : 0; } catch { return 0; }
}
/** The provider answered normally again: forget any pause. */
export function clearRateLimit(key: string): void {
  try {
    if (!limitedFor(key)) return;
    withLock(`${fileFor(key)}.lock`, () => { const c = readJson<Counter>(fileFor(key), { v: 1, buckets: {} }); delete c.until; atomicWrite(fileFor(key), JSON.stringify(c)); });
  } catch { /* best effort */ }
}

export interface Pace { state: "normal" | "stretched" | "paused"; intervalMs: number; baseMs: number; used: number; budget: number; reserve: number }

/**
 * How often may tracked PRs be read, given what this hour has already used? Percentages are of the scheduled share (budget minus the reserve):
 *   below 80%: the configured interval, unchanged (15 s by default);
 *   80% to 100%: stretched smoothly up to 10x (80% -> 1x, 90% -> 5.5x, 100% -> 10x), so the budget lasts until old requests age out of the hour;
 *   100% or more: scheduled reads pause (publishing, comments and a manual refresh still work, from the reserve); they resume by themselves as requests age out.
 * Pure, so the numbers are testable.
 */
export function paceFor(used: number, budget: number, baseMs: number): Pace {
  const b = Math.max(2, budget);
  const reserve = Math.min(reserveOf(b), b - 1);
  const limit = b - reserve;                                    // what SCHEDULED reads may use; the rest is kept for people-initiated requests
  const ratio = used / limit;
  if (ratio < 0.8) return { state: "normal", intervalMs: baseMs, baseMs, used, budget: b, reserve };
  if (ratio < 1) return { state: "stretched", intervalMs: Math.round(baseMs * (1 + (9 * (ratio - 0.8)) / 0.2)), baseMs, used, budget: b, reserve };
  return { state: "paused", intervalMs: baseMs * 10, baseMs, used, budget: b, reserve };
}

/** One readable sentence for the monitor. */
export function paceLine(p: Pace, noun: string): string {
  if (p.state === "normal") return "";
  const s = Math.round(p.intervalMs / 1000), base = Math.round(p.baseMs / 1000);
  return p.state === "stretched"
    ? `${noun} request budget ${p.used}/${p.budget} used this hour (${p.reserve} are kept back for publishing, comments and manual checks): PR status is read every ${s}s instead of ${base}s until it recovers (git fetch and conflict checks are not slowed).`
    : `${noun} request budget ${p.used}/${p.budget} used this hour: scheduled PR reads are paused until requests age out of the hour (the ${p.reserve} kept back still cover publishing, comments and a manual refresh; git fetch and conflict checks continue).`;
}
