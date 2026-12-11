// Persistent coordinator state: one JSON document guarded by a cross-process lock,
// plus an append-only event log. All mutations go through Store.mutate().
import { join } from "node:path";
import { appendLine, readJson, withLock, writeJson, ensureDir } from "./fsx.ts";
import type { RepoCtx } from "./paths.ts";
import { DEFAULT_CONFIG, type Config, type State, type Task } from "./types.ts";
import { EsspiError, now, redact } from "./util.ts";

export const emptyState = (): State => ({
  schema: 1, rev: 0, repo: null, teams: {}, tasks: {}, approvals: [],
  monitor: { failures: 0, targets: {} },
});

/** Optional observer run after every committed mutation (the live monitor registers one). It must never throw and never write state. */
let commitHook: ((store: Store, s: State) => void) | null = null;
export const setCommitHook = (h: ((store: Store, s: State) => void) | null): void => { commitHook = h; };

export class Store {
  ctx: RepoCtx;
  constructor(ctx: RepoCtx) {
    this.ctx = ctx;
  }

  get stateFile(): string { return join(this.ctx.stateDir, "state.json"); }
  get lockFile(): string { return join(this.ctx.stateDir, "locks", "state.lock"); }
  get eventsFile(): string { return join(this.ctx.stateDir, "events.jsonl"); }
  get configFile(): string { return join(this.ctx.stateDir, "config.json"); }
  lockPath(name: string): string { return join(this.ctx.stateDir, "locks", `${name}.lock`); }

  /** Lock-free read: writes are atomic renames, so a reader always sees a complete document. */
  read(): State {
    const s = readJson<State>(this.stateFile, emptyState());
    if (s.schema !== 1) throw new EsspiError("CORRUPT_STATE", `Unsupported state schema ${String((s as { schema: unknown }).schema)}.`);
    return s;
  }

  mutate<T>(fn: (s: State) => T): T {
    ensureDir(this.ctx.stateDir);
    return withLock(this.lockFile, () => {
      const s = this.read();
      const result = fn(s);
      s.rev += 1;
      writeJson(this.stateFile, s);
      if (commitHook) { try { commitHook(this, s); } catch { /* an observer must never affect the workflow */ } }
      return result;
    });
  }

  config(): Config {
    const c = readJson<Partial<Config> & { sandbox?: unknown }>(this.configFile, {});
    delete c.sandbox;                                                                 // legacy Beta.1 key: ESSPI no longer manages a sandbox; ignored
    return { ...DEFAULT_CONFIG, ...c, workspaceManager: { ...DEFAULT_CONFIG.workspaceManager, ...(c.workspaceManager ?? {}) }, minorChange: { ...DEFAULT_CONFIG.minorChange, ...(c.minorChange ?? {}) }, history: { ...DEFAULT_CONFIG.history, ...(c.history ?? {}) }, conflicts: { ...DEFAULT_CONFIG.conflicts, ...(c.conflicts ?? {}), headless: { ...DEFAULT_CONFIG.conflicts.headless, ...(c.conflicts?.headless ?? {}) } } };
  }

  event(kind: string, data: Record<string, unknown> = {}): void {
    appendLine(this.eventsFile, redact(JSON.stringify({ at: now(), kind, ...data })));
  }

  task(id: string): Task {
    const t = this.read().tasks[id];
    if (!t) throw new EsspiError("NO_TASK", `Unknown task ${id}`);
    return t;
  }

  /** The active task of a team slot, or throws a helpful error. */
  activeTask(s: State, team: string): Task {
    const slot = s.teams[team];
    const id = slot?.activeTaskId;
    if (!id || !s.tasks[id]) throw new EsspiError("NO_ACTIVE_TASK", `Team ${team} has no active task.`);
    return s.tasks[id]!;
  }
}
