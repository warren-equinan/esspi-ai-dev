// The background watcher: keeps PR / CI / target-branch monitoring running while teams are active, with no slash command and no server.
//
// It is one small detached `node` process per repository (the same `monitor` code `esspi status` runs, plus the safe automatic synchronization), started
// by any esspi command or Claude session in the repository and gone when no team is active. It makes no model calls. Its heartbeat is recorded in the
// coordinator state, so `status` can say plainly whether monitoring is ACTIVE or INACTIVE and why. Nothing is monitored while it is not running;
// the same checks still run lazily on every `esspi status` / session start, which is why the inactive notice says so.
import { settleClaims } from "./claims.ts";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { currentIdentity } from "./capability.ts";
import { sleepSync } from "./fsx.ts";
import { procInfo } from "./preview.ts";
import type { Store } from "./state.ts";
import { intervals, tick } from "./monitor.ts";
import { dispatchHeadless } from "./conflictrun.ts";
import { isTerminal } from "./workflow.ts";
import { cleanupPending } from "./ticketcleanup.ts";
import { now } from "./util.ts";
import { nounFor } from "./provider.ts";

const intervalMs = (store: Store): number => intervals(store.config()).fetchMs;      // 15 s by default (pollIntervalSeconds, minimum 5); ESSPI_WATCH_INTERVAL_MS overrides it for tests
const activeTasks = (store: Store) => Object.values(store.read().tasks).filter((t) => !isTerminal(t.state));
const disabledWhy = (store: Store): string | null =>
  process.env.ESSPI_NO_WATCHER === "1" ? "disabled by ESSPI_NO_WATCHER=1" : !store.config().monitorWatcher ? "disabled in the ESSPI config (monitorWatcher=false)" : null;

export interface MonitorStatus { active: boolean; line: string; why?: string }

/** One honest line for `status` and the session context: is monitoring running, and if not, why. */
export function monitorStatus(store: Store): MonitorStatus {
  const s = store.read();
  if (!s.repo) return { active: false, line: "Monitoring: not applicable (repository not connected)." };
  if (!activeTasks(store).length) return { active: false, line: "Monitoring: idle (no active teams)." };
  const off = disabledWhy(store);
  const w = s.monitor.watcher;
  const lazy = "PR and branch changes are then only noticed when an esspi command or Claude session runs.";
  if (off) return { active: false, why: off, line: `Monitoring: INACTIVE (${off}). ${lazy}` };
  if (!w || w.stoppedAt) return { active: false, why: "not running", line: `Monitoring: INACTIVE (background watcher is not running). It starts on the next esspi command or Claude session here, or run: esspi monitor start. ${lazy}` };
  const age = Math.round((Date.now() - Date.parse(w.heartbeatAt)) / 1000);
  const p = procInfo(w.pid);
  const sameProc = p.alive && (!w.pidStart || !p.start || p.start === w.pidStart);      // a reused pid is not our watcher
  if (!sameProc || age > Math.max(w.intervalSeconds * 3, 120)) return { active: false, why: "stopped", line: `Monitoring: INACTIVE (the background watcher stopped ${age}s ago). It restarts on the next esspi command or Claude session here, or run: esspi monitor start. ${lazy}` };
  const noun = nounFor(s.repo.provider);
  const off2 = s.monitor.failures > 0 ? ` ${noun} is currently unreachable (${s.monitor.failures} failed poll(s)); status is stale/unknown until it recovers.` : "";
  const api = s.monitor.api ?? s.monitor.gh;
  const gh = api ? ` ${noun} requests are backing off after ${api.failures} ${api.kind} failure(s) (next try ${api.nextAfter}); PR status is stale/unknown until then.` : "";
  const iv = intervals(store.config());
  const pc = s.monitor.pace;
  const paceNote = pc ? ` ${pc.state === "paused" ? `${noun} request budget ${pc.used}/${pc.budget} used this hour: scheduled PR reads are PAUSED until requests age out (git fetch continues).` : `${noun} request budget ${pc.used}/${pc.budget} used this hour: PRs are read every ${pc.intervalSeconds}s instead of ${pc.baseSeconds}s (git fetch is unchanged).`}` : "";
  return { active: true, line: `Monitoring: ACTIVE (background watcher pid ${w.pid}, last heartbeat ${age}s ago, target fetched every ${w.intervalSeconds}s, PRs read every ${pc ? pc.intervalSeconds : Math.round(iv.prMs / 1000)}s and at once when the target moves).${off2}${gh}${paceNote}` };
}

/** Start the watcher when it should be running and is not. Never throws: monitoring trouble must not break a command. */
export function ensureWatcher(store: Store): MonitorStatus {
  try {
    const st = monitorStatus(store);
    if (st.active || st.why === undefined || st.why.startsWith("disabled") || !activeTasks(store).length) return st;
    const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "esspi");
    if (!existsSync(bin)) return st;
    const repo = store.ctx.repoRoot;
    const child = spawn(process.execPath, [bin, "monitor", "--daemon"], { cwd: repo, detached: true, stdio: "ignore", env: process.env });
    child.unref();
    if (!child.pid) return st;
    for (let i = 0; i < 20; i++) { sleepSync(100); if (monitorStatus(store).active) break; }
    return monitorStatus(store);
  } catch { return monitorStatus(store); }
}

export function stopWatcher(store: Store): string {
  const w = store.read().monitor.watcher;
  if (!w || w.stoppedAt) return "The background watcher is not running.";
  store.mutate((s) => { if (s.monitor.watcher) s.monitor.watcher.stoppedAt = now(); });     // the process notices this on its next heartbeat and exits by itself
  return "Asked the background watcher to stop; it exits within one polling interval. It restarts on the next esspi command while teams are active (set monitorWatcher=false to prevent that).";
}

/** The watcher process itself (esspi monitor --daemon). Returns when there is nothing left to watch. */
export function runWatcher(store: Store): number {
  const me = procInfo(process.pid);
  const every = intervalMs(store);
  const claimed = store.mutate((s) => {
    const w = s.monitor.watcher;
    if (w && !w.stoppedAt && w.pid !== process.pid && procInfo(w.pid).alive && Date.now() - Date.parse(w.heartbeatAt) < Math.max(w.intervalSeconds * 3, 120) * 1000) return false;   // another watcher is healthy
    s.monitor.watcher = { pid: process.pid, pidStart: me.start, startedAt: now(), heartbeatAt: now(), intervalSeconds: Math.round(every / 1000), engine: currentIdentity() };
    return true;
  });
  if (!claimed) return 0;
  store.event("watcher-start", { pid: process.pid });
  const maxMs = (Number(process.env.ESSPI_WATCH_MAX_MINUTES) || 12 * 60) * 60_000;
  const t0 = Date.now(); let idle = 0;
  for (;;) {
    const cycleStart = Date.now();                                                           // the interval is start-to-start: a slow cycle (network) must not stretch it
    try { settleClaims(store, { deliver: false }); } catch { /* a message waiting for its proof stays waiting; the next command settles it */ }   // applies a typed message whose proof has arrived; the RESULT stays for the next command to print
    try { tick(store, { force: true, scheduled: true }); } catch (e) { store.event("watcher-error", { err: String((e as Error).message).slice(0, 200) }); }
    try { for (const line of dispatchHeadless(store)) store.event("watcher-dispatch", { line: line.slice(0, 200) }); } catch (e) { store.event("watcher-error", { err: String((e as Error).message).slice(0, 200) }); }
    const w = store.read().monitor.watcher;
    if (!w || w.pid !== process.pid || w.stoppedAt) break;                                    // replaced or asked to stop
    idle = activeTasks(store).length || cleanupPending(store.read()) ? 0 : idle + 1;      // a due cleanup is work only for a short, bounded time (ticketcleanup.ts): it never keeps the watcher alive
    if (idle >= 2 || Date.now() - t0 > maxMs || !existsSync(store.stateFile)) break;
    store.mutate((s) => { if (s.monitor.watcher?.pid === process.pid) s.monitor.watcher.heartbeatAt = now(); });
    const next = Math.max(cycleStart + every, Date.now() + 1000);                            // never sooner than 1 s after a cycle that overran
    while (Date.now() < next) {
      sleepSync(Math.min(500, next - Date.now()));
      const cur = store.read().monitor.watcher;
      if (!cur || cur.pid !== process.pid || cur.stoppedAt) break;
    }
  }
  store.mutate((s) => { if (s.monitor.watcher?.pid === process.pid) s.monitor.watcher.stoppedAt = now(); });
  store.event("watcher-stop", { pid: process.pid });
  return 0;
}
