// Persistent coordinator state: one JSON document guarded by a cross-process lock,
// plus an append-only event log. All mutations go through Store.mutate().
import { join } from "node:path";
import { appendLine, readJson, withLock, writeJson, ensureDir } from "./fsx.ts";
import type { RepoCtx } from "./paths.ts";
import { DEFAULT_CONFIG, hasTicketSchema, type Config, type State, type Task } from "./types.ts";
import { EsspiError, now, redact } from "./util.ts";
import { reconcileIn } from "./delegate.ts";
import { normalizeMaxActiveTeams, normalizeTicket, obsoleteKeys } from "./ticketconfig.ts";

/**
 * Schemas this engine reads. 1 is the Beta.12/13 layout; 2 marks ticket data written by Beta.14; 3 marks ticket data written by Beta.15 (see compat.ts). Beta.13 reads only 1 and
 * Beta.14 only 1 and 2, so each refuses a state it does not understand instead of rewriting it.
 */
export const SUPPORTED_SCHEMAS: ReadonlyArray<number> = [1, 2, 3];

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
    if (!SUPPORTED_SCHEMAS.includes(s.schema)) throw new EsspiError("CORRUPT_STATE", `Unsupported state schema ${String((s as { schema: unknown }).schema)}.`);
    return s;
  }

  mutate<T>(fn: (s: State) => T): T {
    ensureDir(this.ctx.stateDir);
    return withLock(this.lockFile, () => {
      const s = this.read();
      const result = fn(s);
      // Collaborative state: no write can leave a delegation standing whose parent plan, approval or task has changed (the worker is paused, the record ended).
      if (hasTicketSchema(s) && s.delegations?.some((d) => d.status === "active")) reconcileIn(this, s);
      s.rev += 1;
      writeJson(this.stateFile, s);
      if (commitHook) { try { commitHook(this, s); } catch { /* an observer must never affect the workflow */ } }
      return result;
    });
  }

  config(): Config {
    const c = readJson<Partial<Config> & { sandbox?: unknown }>(this.configFile, {});
    delete c.sandbox;                                                                 // legacy Beta.1 key: ESSPI no longer manages a sandbox; ignored
    const maxActiveTeams = normalizeMaxActiveTeams((c as { maxActiveTeams?: unknown }).maxActiveTeams);
    delete (c as { maxActiveTeams?: unknown }).maxActiveTeams;                       // re-added below only when it is a valid number: a bad value means "no ceiling", never "a ceiling of nonsense"
    delete (c as { mailbox?: unknown }).mailbox;                                      // Beta.14 mailbox limits: the mailbox no longer exists, so the setting means nothing
    return { ...DEFAULT_CONFIG, ...c, ticket: normalizeTicket((c as { ticket?: unknown }).ticket), ...(maxActiveTeams === undefined ? {} : { maxActiveTeams }), workspaceManager: { ...DEFAULT_CONFIG.workspaceManager, ...(c.workspaceManager ?? {}) }, minorChange: { ...DEFAULT_CONFIG.minorChange, ...(c.minorChange ?? {}) }, history: { ...DEFAULT_CONFIG.history, ...(c.history ?? {}) }, conflicts: { ...DEFAULT_CONFIG.conflicts, ...(c.conflicts ?? {}), headless: { ...DEFAULT_CONFIG.conflicts.headless, ...(c.conflicts?.headless ?? {}) } } };
  }

  /** Beta.14 settings this repository's config.json still carries that Beta.15 ignores (named once in `esspi ticket status`). */
  obsoleteConfigKeys(): string[] { return obsoleteKeys(readJson<unknown>(this.configFile, {})); }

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
