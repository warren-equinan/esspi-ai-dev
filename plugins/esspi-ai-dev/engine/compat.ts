// Compatibility with older plugin versions (Beta.12 and Beta.13) that may open the same state file.
//
// THE RISK. state.json is one document that EVERY installed engine reads and rewrites, from any terminal or worktree of the repository. A Beta.13
// engine does not know ticket leads (team "T1"), the new child states, delegations or the mailbox. It reads schema 1 happily, so keeping "schema: 1"
// would let it list a ticket lead as a team, act on a ticket's tasks with the wrong rules, order teams with Number("T1") = NaN, and rewrite state.json
// without understanding what it carries.
//
// THE POLICY (approved).
//   - Schema 1 stays valid for independent teams. Schema 2 is required while ticket state exists. Beta.14 reads and writes both.
//   - The move to schema 2 happens once, just before ticket data is first written, and only after a pre-flight check: every Claude session in this repository
//     (the checkout and every linked worktree) must hold a registration whose engine identity verifies against the plugin files it loaded (sessions.ts,
//     capability.ts); a session that cannot be shown to be capable, or a platform that cannot list sessions, REFUSES the move and ticket start. Unknown means refuse.
//   - Older engines never take part in these safeguards (they do not know them). Their sessions are recognised by the ABSENCE of a verifiable registration,
//     and once the state is schema 2 they refuse it by themselves (schema 1 only) and their guard fails closed. Other repositories are untouched.
//   - The move is serialised with session registration (the shared `sessions` lock), locked (the state lock), atomic (one rename of the new state),
//     recoverable (the backup is content-addressed and written first) and idempotent (running it again changes nothing).
//   - There is NO automatic downgrade when the last ticket stops. `downgradeVerified` runs only when asked, and only when nothing collaborative is live;
//     completed ticket history is archived byte-exact before it leaves state.json. If any doubt remains, schema 2 stays.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyIdentity } from "./capability.ts";
import { withLock } from "./fsx.ts";
import { isLeadId } from "./identity.ts";
import { isInside } from "./paths.ts";
import { currentPlatform, type SessionLister } from "./platform.ts";
import { procInfo } from "./preview.ts";
import { pruneUnderLock, sessionsLock, verifySession } from "./sessions.ts";
import type { Store } from "./state.ts";
import type { State, Task, TaskState } from "./types.ts";
import { EsspiError, now } from "./util.ts";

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
 * May ticket state start in this repository? Every Claude session whose working directory is inside the repository or one of its worktrees must be a REGISTERED
 * session whose recorded engine still verifies against its plugin files; a background watcher left running must carry a verifiable engine identity too.
 * Anything unknown blocks. Pass `lister` to substitute the process list (tests); by default the platform adapter is used.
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
    const v = verifySession(store, p);
    if (!v.ok) blockers.push(`a Claude session (process ${p.pid}, in ${p.cwd}) cannot be shown to run Beta.14: ${v.why}`);
  }
  const w = store.read().monitor.watcher;
  if (w && !w.stoppedAt && w.pid) {
    const info = procInfo(w.pid);
    const same = info.alive && (!w.pidStart || !info.start || info.start === w.pidStart);                  // a reused pid is not our watcher
    if (same) {
      const v = w.engine ? verifyIdentity(w.engine) : ({ ok: false, why: "it was started by an older ESSPI version (no engine identity recorded)" } as const);
      if (!v.ok) blockers.push(`the background monitor (process ${w.pid}) cannot be shown to run Beta.14: ${v.why}`);
    }
  }
  const message = blockers.length === 0 ? "No incompatible session found." : `Ticket mode cannot start in this repository yet. ${blockers.length === 1 ? "A session or process" : `${blockers.length} sessions or processes`} may run an ESSPI version that cannot read ticket state, and it would stop working (or be refused) the moment ticket state exists:\n- ${blockers.join("\n- ")}\nFinish or stop those sessions and open a new Claude session so its ESSPI plugin is Beta.14 (it registers itself when it starts), or stop the old background monitor with 'esspi monitor stop'; then start the ticket again. Your independent teams are not changed by this check.`;
  return { ok: blockers.length === 0, blockers, message };
}

// ---------------------------------------------------------------------------------------------------------------- upgrade
/** Content-addressed backup name: the same bytes always give the same file, so a retry after a crash finds it and never writes a second one. */
export const backupNameFor = (bytes: Buffer): string => `state.pre-schema2.${sha256(bytes).slice(0, 16)}.json.bak`;
export const backupPathOf = (store: Store, name: string): string => join(store.ctx.stateDir, name);

/**
 * Move the state to schema 2 before the first ticket record is written. Serialised with session registration (sessions lock, outermost), then the state lock:
 * stale registrations pruned, pre-flight check, byte-exact backup (verified by hashing what was written), then one atomic state write. Returns true when it changed
 * anything, false when the state was already schema 2. Throws MIGRATION_BLOCKED (nothing changed) when the pre-flight check fails or the backup cannot be verified.
 */
export function upgradeForTickets(store: Store, opts: { lister?: SessionLister } = {}): boolean {
  if (store.read().schema === 2) return false;                                  // already there: not even a revision bump (the check is repeated under the lock below)
  return withLock(sessionsLock(store), () => {
    pruneUnderLock(store, (opts.lister ?? currentPlatform().listSessions)());     // registrations of sessions that are gone (or whose pid was reused) leave before anyone is judged by them
    return store.mutate((s) => {
      if (s.schema === 2) return false;
      const check = checkMigrationSafe(store, opts.lister);
      if (!check.ok) throw new EsspiError("MIGRATION_BLOCKED", check.message);
      const bytes = existsSync(store.stateFile) ? readFileSync(store.stateFile) : Buffer.from("");                  // a repository that has no state file yet backs up nothing: there is nothing to lose
      const digest = sha256(bytes); const name = backupNameFor(bytes); const file = backupPathOf(store, name);
      if (existsSync(file)) { if (sha256(readFileSync(file)) !== digest) throw new EsspiError("MIGRATION_BLOCKED", `A backup named ${name} exists but its content differs; refusing to continue. Nothing was changed.`); }
      else writeAtomic(file, bytes);
      if (sha256(readFileSync(file)) !== digest) throw new EsspiError("MIGRATION_BLOCKED", "The state backup could not be verified; refusing to continue. Nothing was changed.");
      const fromRev = s.rev;
      s.schema = 2;
      s.migration = { toSchema: 2, at: now(), fromRev, backup: name, backupSha256: digest, by: "beta14" };
      store.event("state-schema-2", { backup: name, sha256: digest.slice(0, 16), fromRev });
      return true;
    });
  });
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
