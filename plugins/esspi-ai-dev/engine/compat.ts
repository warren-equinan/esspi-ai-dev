// Compatibility with older plugin versions (Beta.12, Beta.13 and Beta.14) that may open the same state file.
//
// THE RISK. state.json is one document that EVERY installed engine reads and rewrites, from any terminal or worktree of the repository. A Beta.13
// engine does not know ticket leads (team "T1"), the new child states, delegations or the mailbox. It reads schema 1 happily, so keeping "schema: 1"
// would let it list a ticket lead as a team, act on a ticket's tasks with the wrong rules, order teams with Number("T1") = NaN, and rewrite state.json
// without understanding what it carries. The same is true one generation later: a Beta.14 session works a ticket through the ESSPI mailbox and a messaging deny
// policy; a Beta.15 session talks through Claude Code's native messaging. Two such sessions must never operate on the same active ticket.
//
// THE POLICY (approved).
//   - Schema 1 stays valid for independent teams. Schema 2 is ticket state written by Beta.14. Schema 3 is ticket state written by Beta.15.
//     Beta.13 reads schema 1 only, Beta.14 reads 1 and 2 only: each refuses a state it does not understand, by itself, and its guard fails closed.
//   - The move to schema 3 happens once, just before ticket data is first written by Beta.15 (or when the developer asks for it, see below), and only after a pre-flight
//     check: every Claude session in this repository (the checkout and every linked worktree) must hold a registration whose engine identity verifies against the plugin
//     files it loaded AND carries the Beta.15 capability (sessions.ts, capability.ts); a session that cannot be shown to be capable, or a platform that cannot list sessions,
//     REFUSES the move and ticket start. Unknown means refuse. A Beta.14 session is therefore never "capable": it blocks the move, and after the move it cannot read the state.
//   - A schema-2 state with an UNFINISHED Beta.14 ticket is never converted by an ordinary command. Beta.15 refuses ticket operations on it (ACTIVE_BETA14_TICKET) and says how to
//     proceed: finish the ticket with Beta.14, or close its sessions and run `esspi ticket migrate-beta15` (the one explicit, developer-typed way across).
//   - The move is serialised with session registration (the shared `sessions` lock), locked (the state lock), atomic (one rename of the new state),
//     recoverable (the backup is content-addressed and written first) and idempotent (running it again changes nothing).
//   - Beta.14's mailbox data stays in state.json, byte for byte, as history. Nothing reads it for communication.
//   - There is NO automatic downgrade when the last ticket stops. `downgradeVerified` runs only when asked, and only when nothing collaborative is live;
//     completed ticket history is archived byte-exact before it leaves state.json. If any doubt remains, the ticket schema stays.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyIdentity } from "./capability.ts";
import { withLock } from "./fsx.ts";
import { isLeadId } from "./identity.ts";
import { legacyMessageCount } from "./legacy.ts";
import { isInside } from "./paths.ts";
import { currentPlatform, type SessionLister } from "./platform.ts";
import { procInfo } from "./preview.ts";
import { pruneUnderLock, sessionsLock, verifySession } from "./sessions.ts";
import type { Store } from "./state.ts";
import type { State, Task, TaskState } from "./types.ts";
import { EsspiError, now } from "./util.ts";
import { markState } from "./workflow.ts";

export type { SessionLister, SessionProbe } from "./platform.ts";

const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const TERMINAL: TaskState[] = ["COMPLETED", "CANCELLED", "FAILED"];

/** Atomic, byte-exact file write: temp file in the same folder, then rename. Returns nothing; throws on any failure. */
function writeAtomic(file: string, data: Buffer | string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    const fd = openSync(tmp, "w", 0o600);
    try { writeSync(fd, typeof data === "string" ? Buffer.from(data) : data); fsyncSync(fd); } finally { closeSync(fd); }       // on disk before it can be named: a crash leaves either no backup or a whole one
    renameSync(tmp, file);
  } catch (e) { try { unlinkSync(tmp); } catch { /* none */ } throw e; }
}

// ---------------------------------------------------------------------------------------------------------------- what is ticket data
/** Does this state hold anything only a Beta.14 engine understands? (Structural, so it works on a state that has fields this type does not name yet.) */
export function hasTicketData(s: State): boolean {
  const x = s as unknown as Record<string, unknown>;
  if (Object.keys(s.teams).some(isLeadId)) return true;
  if (Object.values(s.tasks).some((t) => isLeadId(t.team) || t.ticket !== undefined)) return true;
  for (const k of ["tickets", "delegations", "mailbox", "launches"]) {
    const v = x[k];
    if (Array.isArray(v) ? v.length > 0 : v && typeof v === "object" ? Object.keys(v).length > 0 : false) return true;
  }
  return false;
}
const isTicketTask = (t: Task): boolean => isLeadId(t.team) || t.ticket !== undefined;

// ---------------------------------------------------------------------------------------------------------------- pre-flight
export interface MigrationCheck { ok: boolean; blockers: string[]; message: string }

/** Every working copy of this repository: the main checkout and each linked worktree (ESSPI's own and any the developer made). null = cannot be listed. */
function workingCopies(store: Store): string[] | null {
  try {
    const out = execFileSync("git", ["-C", store.ctx.repoRoot, "worktree", "list", "--porcelain", "-z"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    const roots = out.split("\0").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
    return [store.ctx.repoRoot, ...roots];
  } catch { return null; }
}

/**
 * May ticket state (schema 3) start in this repository? Every Claude session whose working directory is inside the repository or one of its worktrees must be a REGISTERED
 * session whose recorded engine still verifies against its plugin files and carries the Beta.15 capability; a background watcher left running must carry one too.
 * Anything unknown blocks (a Beta.14 session included: it would be refused by the new state the moment it exists). Pass `lister` to substitute the process list (tests); by
 * default the platform adapter is used.
 */
export function checkMigrationSafe(store: Store, lister?: SessionLister): MigrationCheck {
  const blockers: string[] = [];
  const platform = currentPlatform();
  const list = lister ?? platform.listSessions;
  const found = list();
  const copies = workingCopies(store);
  if (!copies) blockers.push("cannot list this repository's working copies, so sessions inside them cannot be matched");
  if (!found.ok) blockers.push(`cannot establish which sessions are running: ${found.why}`);
  else for (const p of found.procs) {
    if (!(copies ?? [store.ctx.repoRoot]).some((root) => isInside(p.cwd, root))) continue;
    const v = verifySession(store, p, "schema3");
    if (!v.ok) blockers.push(`a Claude session (process ${p.pid}, in ${p.cwd}) cannot be shown to run Beta.15: ${v.why}`);
  }
  const w = store.read().monitor.watcher;
  if (w && !w.stoppedAt && w.pid) {
    const info = procInfo(w.pid);
    const same = info.alive && (!w.pidStart || !info.start || info.start === w.pidStart);                  // a reused pid is not our watcher
    if (same) {
      const v = w.engine ? verifyIdentity(w.engine, "schema3") : ({ ok: false, why: "it was started by an older ESSPI version (no engine identity recorded)" } as const);
      if (!v.ok) blockers.push(`the background monitor (process ${w.pid}) cannot be shown to run Beta.15: ${v.why}`);
    }
  }
  const message = blockers.length === 0 ? "No incompatible session found." : `Ticket mode cannot start in this repository yet. ${blockers.length === 1 ? "A session or process" : `${blockers.length} sessions or processes`} may run an ESSPI version that cannot read Beta.15 ticket state, and it would stop working (or be refused) the moment that state exists:\n- ${blockers.join("\n- ")}\nFinish or stop those sessions (type /exit) and open a new Claude session so its ESSPI plugin is Beta.15 (it registers itself when it starts), or stop the old background monitor with 'esspi monitor stop'; then try again (independent teams are not changed by this check).`;
  return { ok: blockers.length === 0, blockers, message };
}

// ---------------------------------------------------------------------------------------------------------------- unfinished Beta.14 tickets
/** A collaborative task that is not finished: the lead of a ticket (or one of its workers) that still has work in flight. */
const unfinished = (t: Task): boolean => isTicketTask(t) && !TERMINAL.includes(t.state) && t.state !== "INTEGRATED";
/** Ids of the tickets (lead tasks) that Beta.14 wrote and nobody has finished. Empty for schema 1 and schema 3, and for a schema-2 state that holds only finished history. */
export function activeBeta14Tickets(s: State): string[] {
  if (s.schema !== 2) return [];
  const ids = new Set<string>();
  for (const t of Object.values(s.tasks)) if (unfinished(t)) ids.add(t.ticket?.ticketId ?? t.id);
  return [...ids];
}
/** The refusal that applies to every ticket operation of a Beta.15 engine on a state that still holds an unfinished Beta.14 ticket. */
export function beta14TicketProblem(s: State): string | null {
  const ids = activeBeta14Tickets(s); if (!ids.length) return null;
  return `This repository has an unfinished Beta.14 ticket (${ids.join(", ")}). Its workers and lead work through the Beta.14 mailbox, and a Beta.15 session talks through Claude Code's native messaging; the two must not operate on the same ticket at the same time, so Beta.15 does nothing to it. EITHER finish the ticket with Beta.14 (recommended), OR move it deliberately: close every session of this ticket and every other Claude session in this repository that runs Beta.14 (type /exit in each), then run  esspi ticket migrate-beta15  and restart each worker with  esspi ticket resume T<n> team<n>.  Nothing is moved by itself, and the ticket's plan, approvals, delegations, branches and history are kept either way.`;
}
export function assertTicketOperable(s: State): void {
  const p = beta14TicketProblem(s); if (p) throw new EsspiError("ACTIVE_BETA14_TICKET", p);
}

// ---------------------------------------------------------------------------------------------------------------- upgrade
/** Content-addressed backup name: the same bytes always give the same file, so a retry after a crash finds it and never writes a second one. */
export const backupNameFor = (bytes: Buffer, to: 2 | 3 = 3): string => `state.pre-schema${to}.${sha256(bytes).slice(0, 16)}.json.bak`;
export const backupPathOf = (store: Store, name: string): string => join(store.ctx.stateDir, name);

/**
 * Move the state to schema 3 before the first ticket record is written by Beta.15 (or, with `migrate`, to take over a Beta.14 ticket the developer chose to move).
 * Serialised with session registration (sessions lock, outermost), then the state lock: stale registrations pruned, pre-flight check, byte-exact backup (verified by hashing
 * what was written), then one atomic state write. Returns true when it changed anything, false when the state was already schema 3. Throws:
 *   ACTIVE_BETA14_TICKET  the state holds an unfinished Beta.14 ticket and `migrate` was not asked for (nothing changed);
 *   MIGRATION_BLOCKED     the pre-flight check failed or the backup cannot be verified (nothing changed).
 */
export function upgradeForTickets(store: Store, opts: { lister?: SessionLister; migrate?: boolean } = {}): boolean {
  if (store.read().schema === 3) return false;                                  // already there: not even a revision bump (the check is repeated under the lock below)
  return withLock(sessionsLock(store), () => {
    pruneUnderLock(store, (opts.lister ?? currentPlatform().listSessions)());     // registrations of sessions that are gone (or whose pid was reused) leave before anyone is judged by them
    return store.mutate((s) => {
      if (s.schema === 3) return false;
      if (!opts.migrate) assertTicketOperable(s);
      const check = checkMigrationSafe(store, opts.lister);
      if (!check.ok) throw new EsspiError("MIGRATION_BLOCKED", check.message);
      const bytes = existsSync(store.stateFile) ? readFileSync(store.stateFile) : Buffer.from("");                  // a repository that has no state file yet backs up nothing: there is nothing to lose
      const digest = sha256(bytes); const name = backupNameFor(bytes, 3); const file = backupPathOf(store, name);
      if (existsSync(file)) { if (sha256(readFileSync(file)) !== digest) throw new EsspiError("MIGRATION_BLOCKED", `A backup named ${name} exists but its content differs; refusing to continue. Nothing was changed.`); }
      else writeAtomic(file, bytes);
      if (sha256(readFileSync(file)) !== digest) throw new EsspiError("MIGRATION_BLOCKED", "The state backup could not be verified; refusing to continue. Nothing was changed.");
      const fromRev = s.rev; const earlier = s.migration;
      s.schema = 3;
      s.migration = { toSchema: 3, at: now(), fromRev, backup: name, backupSha256: digest, by: opts.migrate ? "beta15-migrate" : "beta15", ...(earlier ? { previous: earlier } : {}) };
      store.event("state-schema-3", { backup: name, sha256: digest.slice(0, 16), fromRev, migrate: Boolean(opts.migrate) });
      return true;
    });
  });
}

export interface MigrateResult { moved: boolean; restored: string[]; legacyMessages: number }

/**
 * `esspi ticket migrate-beta15`: the developer's deliberate move of an unfinished Beta.14 ticket to Beta.15. The pre-flight check is the same as for any ticket start (no Beta.14
 * session may be running anywhere in the repository), and the state is backed up first. Workers that Beta.14 paused ONLY because their session carried no messaging deny rule go
 * back to the state they were paused from, since that rule no longer exists; every other pause stays. Idempotent: a second run moves nothing and restores nothing more.
 */
export function migrateBeta14Tickets(store: Store, opts: { lister?: SessionLister } = {}): MigrateResult {
  const moved = upgradeForTickets(store, { lister: opts.lister, migrate: true });
  const restored: string[] = [];
  store.mutate((s) => {
    for (const t of Object.values(s.tasks)) {
      const tk = t.ticket as (Task["ticket"] & { policyPaused?: boolean }) | undefined;
      if (!tk?.policyPaused || t.state !== "PAUSED" || !t.resumeTo) continue;
      const to = t.resumeTo; markState(t, to); t.resumeTo = undefined; t.blockedReason = undefined; delete tk.policyPaused;
      restored.push(t.id);
    }
    if (restored.length) store.event("migrate-restored", { tasks: restored.length });
  });
  return { moved, restored, legacyMessages: legacyMessageCount(store.read()) };
}

// ---------------------------------------------------------------------------------------------------------------- downgrade (never automatic)
const BETA13_STATES: string[] = ["IDLE", "QUEUED", "INITIALIZING", "ANALYZING", "PLANNING", "WAITING_PLAN_APPROVAL", "DEVELOPING", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING", "VERIFYING", "ADVANCED_REVIEW", "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "COMPLETING", "PUBLISHING", "PR_CREATED", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "COMPLETED", "PAUSED", "BLOCKED", "CANCELLED", "FAILED"];
export const ticketHistoryDir = (store: Store): string => join(store.ctx.stateDir, "ticket-history");

export interface DowngradeResult { done: boolean; reason?: string; blockers?: string[]; archive?: string }

/**
 * Return a repository to schema 1, ONLY when every collaborative record is finished history. Refuses (and keeps schema 2) while any of these remains:
 * a ticket task that is not COMPLETED/CANCELLED/FAILED, an active delegation, a lead slot still holding a task, mailbox/launch/ticket data of kinds this
 * function cannot archive, a ticket record of an unknown shape, or any remaining task in a state Beta.13 does not know. Finished ticket tasks and every
 * delegation are first written, byte-exact and verified, to ticket-history/ (never deleted); approvals stay in place.
 */
export function downgradeVerified(store: Store): DowngradeResult {
  if (store.read().schema === 1) return { done: false, reason: "already schema 1" };
  return store.mutate((s): DowngradeResult => {
    if (s.schema === 1) return { done: false, reason: "already schema 1" };
    const blockers: string[] = [];
    const ticketTasks = Object.values(s.tasks).filter(isTicketTask);
    for (const t of ticketTasks) {
      if (!TERMINAL.includes(t.state)) blockers.push(`collaborative task ${t.id} (team ${t.team}) is ${t.state}`);
      if (t.ticket && (t.ticket.role !== "parent" && t.ticket.role !== "child")) blockers.push(`task ${t.id} has a ticket record of an unknown kind`);
    }
    for (const d of s.delegations ?? []) if (d.status === "active") blockers.push(`delegation ${d.id} (child ${d.childTaskId}) is still active`);
    for (const [k, slot] of Object.entries(s.teams)) if (isLeadId(k) && slot.activeTaskId) blockers.push(`ticket lead ${k} still holds ${slot.activeTaskId}`);
    const x = s as unknown as Record<string, unknown>;
    for (const k of ["tickets", "mailbox", "launches"]) { const v = x[k]; if (Array.isArray(v) ? v.length : v && typeof v === "object" ? Object.keys(v).length : 0) blockers.push(`'${k}' data is present and cannot be archived safely`); }
    for (const t of Object.values(s.tasks)) if (!isTicketTask(t) && !BETA13_STATES.includes(t.state)) blockers.push(`task ${t.id} is in state ${t.state}, which Beta.13 does not know`);
    if (blockers.length) return { done: false, reason: "collaborative state is still live or cannot be archived", blockers };
    const payload = JSON.stringify({ fromRev: s.rev, tasks: ticketTasks, delegations: s.delegations ?? [], teamSlots: Object.fromEntries(Object.entries(s.teams).filter(([k]) => isLeadId(k))) });
    const archive = `ticket-history-${sha256(payload).slice(0, 16)}.json`; const file = join(ticketHistoryDir(store), archive);
    if (!existsSync(file)) writeAtomic(file, payload);
    if (sha256(readFileSync(file)) !== sha256(payload)) return { done: false, reason: "the history archive could not be verified; schema 2 is kept", blockers: [`archive ${archive} differs from what was written`] };
    for (const t of ticketTasks) delete s.tasks[t.id];
    for (const k of Object.keys(s.teams)) if (isLeadId(k)) delete s.teams[k];
    delete s.delegations; delete s.migration;
    s.schema = 1;
    store.event("state-schema-1", { archive, tasks: ticketTasks.length });
    return { done: true, archive };
  });
}
