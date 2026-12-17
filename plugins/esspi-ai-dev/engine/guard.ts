// PreToolUse guard: the hard rules, evaluated before every relevant tool call.
//
// IMPORTANT HONESTY NOTE: hooks and string checks are guardrails against drift and mistakes, not a
// security boundary. A determined agent could disguise a shell command. The real boundary for remote
// actions is GitHub itself: branch protection, required reviews/CI and a least-privilege token.
import { isChild, isParent } from "./role.ts";
import { isTranscriptTree } from "./provenance.ts";
import { pluginRootOf } from "./capability.ts";
import { dirtyLockViolations, lockedAreas, pathLockProblem } from "./parentlock.ts";
import { owns, readOnlyPath, verifyDelegation } from "./delegate.ts";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { commitGate, repairActive } from "./completion.ts";
import { refusal } from "./guardmsg.ts";
import { writeProblem } from "./minor.ts";
import { exclusiveDeny, markHook } from "./conflictlease.ts";
import { CorruptStateError } from "./fsx.ts";
import { isInside, realish, resolveRepo } from "./paths.ts";
import { expandHome, globRoot, isCredentialPath, isStatePath, searchReaches, credentialPaths, stateRootTargets, userClaudeSettings } from "./protect.ts";
import { analyzeShell } from "./shellguard.ts";
import { Store } from "./state.ts";
import type { State, Task } from "./types.ts";
import { isTerminal, PLANNING_STATES, WRITE_STATES } from "./workflow.ts";

/** Blueprint's own files (specs, plans, archive) are written while planning, and by /complete, which runs only after PR Creation Approval (COMPLETING). The spec stays untouched through development, verification, the preview and revisions. */
const blueprintWritable = (st: string): boolean => (PLANNING_STATES as string[]).includes(st) || st === "COMPLETING";

export interface HookInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  agent_type?: string;
  agent_id?: string;
}
export type Verdict = { decision: "allow" } | { decision: "deny"; reason: string };

const allow: Verdict = { decision: "allow" };
const deny = (reason: string): Verdict => ({ decision: "deny", reason: `[esspi] ${reason}` });

const bare = (a?: string): string | null => (a ? a.replace(/^.*:/, "") : null);

const FILE_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
const READ_ONLY_AGENTS = new Set(["code-scout", "verification", "advanced-review"]);

function loadState(cwd: string): { store: Store; state: State } | null {
  let store: Store;
  try {
    store = new Store(resolveRepo(cwd));
  } catch (e) {
    if ((e as { code?: string }).code === "BAD_STATE_HOME") throw e;   // an unsafe state folder is never "nothing to enforce": decide() fails closed on it
    return null; // not a git repo: nothing to enforce
  }
  if (!existsSync(store.stateFile)) return null; // ESSPI not in use here
  return { store, state: store.read() };
}

function taskForCwd(state: State, cwd: string): Task | null {
  for (const t of Object.values(state.tasks)) {
    if (!isTerminal(t.state) && isInside(cwd, t.worktree)) return t;
  }
  // A ticket worker whose task has ended (integrated or cancelled) may still have its session open in that worktree. It stays BOUND to the task (no writable state, so it can change
  // nothing), instead of becoming an unbound session that is not kept out of the lead's and its siblings' worktrees.
  for (const t of Object.values(state.tasks)) if (t.ticket?.role === "child" && isInside(cwd, t.worktree)) return t;
  return null;
}

/**
 * Glob/Grep isolation. A task-bound session searches its own worktree (the default when no path is given) and anything outside ESSPI's
 * managed locations, such as a docs folder in the original checkout. It may NOT search: another team's worktree or run folder,
 * a folder ABOVE them that would return their files (repository root, .claude/worktrees), ESSPI's state, or credential stores. Absolute
 * and `..` patterns are resolved before judging, because Glob accepts absolute patterns that escape the working directory.
 */
function searchVerdict(tool: string, ti: Record<string, unknown>, cwd: string, session: Task | null, state: State, ctx: { stateDir: string; repoRoot: string }, extra: string[]): Verdict | null {
  const base = ti.path ? realish(resolve(cwd, expandHome(String(ti.path)))) : cwd;
  const probes: Array<{ root: string; recursive: boolean; depth: number }> = [];
  if (tool === "Glob") probes.push(globRoot(String(ti.pattern ?? "*"), base));
  else {                                                                           // Grep: `path` is searched recursively; `glob` filters but is resolved too
    probes.push({ root: base, recursive: true, depth: 0 });
    if (ti.glob) probes.push(globRoot(String(ti.glob), base));
  }
  const protectedTargets: string[] = [ctx.stateDir, ...stateRootTargets(ctx), ...credentialPaths(extra)];
  if (session) for (const t of Object.values(state.tasks)) if (t.id !== session.id && !isTerminal(t.state)) protectedTargets.push(t.worktree, t.runDir);
  for (const p of probes) {
    const root = realish(p.root);
    if (session && isInside(root, session.worktree)) continue;                    // your own worktree (and run folder): always fine
    const hit = protectedTargets.find((t) => searchReaches(root, p.recursive, p.depth, realish(t)));
    if (hit) return deny(`This search would reach ${isStatePath(hit, ctx) ? "ESSPI's private state" : isCredentialPath(hit, extra) ? "a credential store" : "another team's files"}. Search inside your own worktree instead.`);
  }
  return null;
}

export function decide(input: HookInput): Verdict {
  const tool = input.tool_name ?? "";
  const ti = input.tool_input ?? {};
  const cwd = input.cwd ?? process.cwd();
  const role = bare(input.agent_type)?.replace(/^esspi-ai-dev:/, "") ?? null;

  let loaded: ReturnType<typeof loadState>;
  try {
    loaded = loadState(cwd);
  } catch (e) {
    // Corrupt or unreadable state: fail closed for anything that could write or publish.
    if (e instanceof CorruptStateError || (e as { code?: string }).code === "CORRUPT_STATE") {
      return FILE_TOOLS.includes(tool) || tool === "Bash" || tool === "Agent" || tool === "Task"
        ? deny(`Coordinator state is corrupted; failing closed. ${(e as Error).message}`)
        : allow;
    }
    if ((e as { code?: string }).code === "BAD_STATE_HOME") {
      return FILE_TOOLS.includes(tool) || tool === "Bash" || tool === "Agent" || tool === "Task" || tool === "Read" || tool === "Glob" || tool === "Grep"
        ? deny(`ESSPI's state folder is unsafe; failing closed. ${(e as Error).message}`)
        : allow;
    }
    throw e;
  }
  if (!loaded) return allow;
  const { store, state } = loaded;
  const ctx = store.ctx;
  const session = taskForCwd(state, cwd);
  if (process.env.ESSPI_JOB_TOKEN) markHook(ctx.stateDir, process.env.ESSPI_JOB_TOKEN, "guard");   // evidence for the headless worker's parent that this hook ran

  // While a headless conflict worker holds a worktree, nobody else edits it, runs commands in it or starts agents in it (the worker carries the lease token in its environment).
  if (session && (FILE_TOOLS.includes(tool) || tool === "Bash" || tool === "Agent" || tool === "Task")) {
    const lock = exclusiveDeny(session);
    if (lock && !(tool === "Bash" && /^\s*esspi\s/.test(String(ti.command ?? "")))) return deny(lock);
  }

  // A ticket member talks to its ticket through the ticket mailbox only. Claude Code's native cross-session messaging is not scoped to a ticket (it could reach another ticket, an
  // independent team or the developer's own session), so for ticket members it is refused; every other session keeps it. (Whether Claude Code runs this hook for these tools is not
  // verified; if it does not, nothing changes and the mailbox rules above still hold for everything that goes through ESSPI.)
  // A ticket with no workers (the single-worker path: the lead works alone as an ordinary team) has nobody to message and no collaboration to protect, so nothing extra is restricted.
  if ((tool === "SendMessage" || tool === "ListAgents") && session?.ticket && (session.ticket.role === "child" || (session.ticket.children?.length ?? 0) > 0)) return deny("A ticket member communicates through the ticket mailbox: esspi mail send <team<N>|T<n>> --kind <kind> --body \"...\". Native session messaging is not scoped to your ticket.");

  // A ticket worker has ONE procedure: its brief and the ticket-worker skill. Blueprint's lifecycle skills (/feature, /implement, /complete, ...) would tick the ticket lead's spec,
  // update its bookkeeping or archive it, so they are refused for the worker and for every sub-agent working in its worktree. (They are also refused indirectly: the worker's file
  // guard denies blueprint/, and hand-off rejects any blueprint/ change. This is the first, clearest line.)
  if (tool === "Skill" && session && isChild(session)) {
    const name = String(ti.skill ?? "").trim().replace(/^\/+/, "");
    if (name !== "esspi-ai-dev:ticket-worker" && name !== "ticket-worker") return deny(`A ticket worker follows its ESSPI brief and the ticket-worker skill only; '${name.slice(0, 60)}' is not available to it. Blueprint's skills (feature, implement, complete, ...) belong to the ticket lead's one lifecycle: the worker implements, verifies, commits locally and runs esspi ticket handoff team${session.team}. If you need something outside your scope, tell the ticket lead: esspi mail send ${state.tasks[session.ticket?.parent ?? ""]?.team ?? "T<n>"} --kind escalation --body "...".`);
  }

  // Tools outside the file/shell set that could still publish or move a ticket member into another worktree. Ticket members only; every other session is unchanged.
  if (session?.ticket) {
    if (tool === "EnterWorktree") return deny("A ticket member works in its own worktree; entering another one is not allowed.");
    if (tool.startsWith("mcp__") && /(pull_request|merge_|push_|_push|publish|create_branch|delete_branch|create_or_update_file|create_commit|create_release|create_repository|fork_repository|delete_file|update_ref|delete_repository)/i.test(tool)) return deny("Publishing is done only by 'esspi publish', after PR Creation Approval; a connector tool that pushes, merges or opens a pull request is not available to a ticket member.");
  }

  // ---- sub-agent start gating ----
  if (tool === "Agent" || tool === "Task") {
    const sub = bare(String(ti.subagent_type ?? ""));
    if (!sub) return allow;
    if (sub === "development" && (!session || !(WRITE_STATES.includes(session.state) || session.sync.state === "SYNCING"))) {
      return deny("The Development Agent may start only after the plan is approved (task must be DEVELOPING or REVISING), from inside the task worktree.");
    }
    // With no task session this is a read-only /esspi-ai-dev:review; it cannot record task verification (see TEAM_BOUND).
    if ((sub === "verification" || sub === "advanced-review") && session && !["VERIFYING", "ADVANCED_REVIEW"].includes(session.state)) {
      return deny("The Verification/Advanced Review agent may start only while the task is VERIFYING or ADVANCED_REVIEW.");
    }
    return allow;
  }

  // ---- file tools ----
  const READS = ["Read", "Glob", "Grep"];
  if (FILE_TOOLS.includes(tool) || READS.includes(tool)) {
    const isRead = READS.includes(tool);
    const raw = String(isRead && tool !== "Read" ? ti.path ?? "" : ti.file_path ?? ti.notebook_path ?? "");
    if (!raw && isRead && tool !== "Read") {                                       // no path: the search is rooted at the session's own directory, but its PATTERN may still point elsewhere
      const v = searchVerdict(tool, ti, cwd, session, state, ctx, store.config().protectedPaths);
      return v ?? allow;
    }
    if (!raw) return allow;
    const target = realish(resolve(cwd, expandHome(raw)));
    if (isInside(target, ctx.stateDir) || isStatePath(target, ctx)) return deny("ESSPI's state folder (every repository's state, the launch inbox, ticket records and the mailbox) is private; use the 'esspi' command instead.");
    if (!isRead && isTranscriptTree(target)) return deny("Claude Code's own session transcripts are the record ESSPI checks a developer's typed decision against; no tool may write them.");
    if (isCredentialPath(target, store.config().protectedPaths)) return deny("That location holds credentials or ESSPI's own monitor configuration; agents may not read, search or write it. Authentication is the developer's own.");
    if (session && userClaudeSettings().some((f) => isInside(target, f))) return deny("A team session may not read or change the developer's own Claude Code settings.");
    if (session && !isRead && isInside(target, pluginRootOf()) && !isInside(target, session.worktree)) return deny("The ESSPI plugin's own files (its guard, hooks and engine) are not for a task session to change.");
    if (isRead && tool !== "Read") { const v = searchVerdict(tool, ti, cwd, session, state, ctx, store.config().protectedPaths); if (v) return v; }

    // A task's runtime folder belongs to that task alone. Ownership is read from each task's recorded runDir, so tasks created before
    // the folder moved into the worktree keep working.
    const runOwner = Object.values(state.tasks).find((t) => isInside(target, t.runDir));
    if (runOwner) {
      if (session && session.id === runOwner.id) return allow;                    // your own runtime files: any state, any role (plans must be writable before approval)
      if (isRead && !session) return allow;                                       // an unbound developer-level session may read (not write) for diagnostics
      return deny(`That run folder belongs to ${runOwner.id} (team ${runOwner.team}); a team may use only its own runtime files.`);
    }
    if (isRead) return allow;

    // Anything else under a worktree's .esspi/ (its own .gitignore marker) is not for agents to edit.
    const esspiOwner = Object.values(state.tasks).find((t) => isInside(target, join(t.worktree, ".esspi")));
    if (esspiOwner) return deny("The .esspi folder is managed by ESSPI; only its run/ subfolder is writable by the task.");

    if (READ_ONLY_AGENTS.has(role ?? "") && !(!session && isInside(target, ctx.runsDir))) {
      return deny(`The ${role} agent is read-only; it may write only to its task's run folder (.esspi/run).`);
    }
    if (isInside(target, ctx.runsDir)) {                                          // legacy/shared folder: only for task-less read-only /review runs
      if (session) return deny(`This task's run folder is ${session.runDir}; ${ctx.runsDir} is not for task sessions.`);
      return allow;
    }
    const owner = Object.values(state.tasks).find((t) => !isTerminal(t.state) && isInside(target, t.worktree));
    if (owner) {
      if (!session) return deny(`This session is not running inside ${owner.id}'s worktree; start Claude from that worktree. (Never edit another team's files.)`);
      if (session.id !== owner.id) return deny(`Team ${session.team} may not edit team ${owner.team}'s worktree.`);
      const writable = WRITE_STATES.includes(owner.state) || owner.sync.state === "SYNCING";
      const repairing = repairActive(owner.completion);
      const planning = isInside(target, resolve(owner.worktree, "blueprint")) && blueprintWritable(owner.state) && !repairing && !isChild(owner);   // a ticket worker never writes Blueprint's files
      if (repairing) return deny(refusal({ blocked: "this edit", rule: "a completion repair owns this worktree until it finishes", state: owner.state, team: owner.team, why: "the engine is rolling back a failed completion commit; an edit now could be lost or corrupt the rollback", instead: `wait for 'esspi complete-repair team${owner.team} --resume' to finish, then continue with 'esspi complete-begin team${owner.team}'`, noApprovalCommand: true }));
      if (!writable && !planning) {
        return deny(refusal({ blocked: "this edit", rule: "code is edited only in DEVELOPING and REVISING, after the matching approval", state: owner.state, team: owner.team }));
      }
      // A ticket worker edits only what its engine-signed delegation gives it (never Blueprint's bookkeeping, never a read-only contract file, never another worker's area). This is
      // a guardrail on the agent's own tools; the authoritative judgement is the scope check against Git at hand-off and at integration.
      if (isChild(owner)) {
        const rel = relative(owner.worktree, target).split(/[\\/]/).join("/");
        if (/^(blueprint|\.claude|\.git|\.esspi)(\/|$)/.test(rel)) return deny(`A ticket worker may not change ${rel.split("/")[0]}/ (Blueprint's files, the build plan and the specification belong to the ticket lead).`);
        const v = verifyDelegation(store, state, owner.id);
        if (!v.ok) return deny(`This worker has no valid delegation (${v.reason}), so it may not edit files. Ask the ticket lead.`);
        if (!owns(v.delegation, rel)) return deny(`${rel} is outside this worker's delegated area (${v.delegation.ownership.join(", ")}).${readOnlyPath(v.delegation, rel) ? " It is a read-only contract file for this ticket." : ""} Ask the ticket lead to change the split if it is really needed.`);
      }
      // The ticket lead's edit lock: while a worker is still working on its slice, the lead may not change that worker's owned paths, the read-only contracts of the split, or the
      // approved specification and Blueprint's bookkeeping (parentlock.ts). Unowned files stay open; the lock ends for a worker when it is integrated. The authoritative judgement
      // is made from Git at `esspi ticket integrate`; this is the first, clearest line.
      if (isParent(owner) && WRITE_STATES.includes(owner.state)) {
        const rel = relative(owner.worktree, target).split(/[\\/]/).join("/");
        const why = pathLockProblem(lockedAreas(state, owner), rel);
        if (why) return deny(refusal({ blocked: "this edit", rule: "the ticket lead does not change what its workers are still working on", state: owner.state, team: owner.team, why, instead: `wait for the worker's hand-off and integrate it (esspi ticket integrate ${owner.team} team<N>), or message the worker (esspi mail send team<N> --kind contract --body "...")`, noApprovalCommand: true }));
      }
      // A revision cycle opened WITHOUT Revision Approval (the developer's own minor change request, or a routine repair) may touch only what a minor change may touch.
      if (owner.state === "REVISING" && owner.autoRevision) {
        const why = writeProblem(owner, store, relative(owner.worktree, target));
        if (why) return deny(`This change was authorized as a minor change, and ${why}. It needs the developer's approval instead: run 'esspi feedback-route team${owner.team} substantive' (or 'material' if the requirements change). Do not work around this.`);
      }
      return allow;
    }
    if (session && isInside(target, ctx.repoRoot)) {
      return deny("This task must not edit the original checkout. Work only inside its registered worktree.");
    }
    return allow;
  }

  // ---- shell ----
  if (tool === "Bash" || tool === "Monitor") {
    const cmd = String(ti.command ?? "");
    const cfg = store.config();
    const why = analyzeShell(cmd, {
      cwd, role, session, state, ctx, extraProtected: cfg.protectedPaths,
      writable: Boolean(session && (WRITE_STATES.includes(session.state) || session.sync.state === "SYNCING")),
      planning: Boolean(session && !isChild(session) && blueprintWritable(session.state) && !repairActive(session.completion)),
      completing: Boolean(session && session.state === "COMPLETING" && !repairActive(session.completion)),
      commitGate: session && session.state === "COMPLETING" ? () => commitGate(store, session)
        : session && isParent(session) && WRITE_STATES.includes(session.state) && lockedAreas(state, session).length ? () => { const v = dirtyLockViolations(state, session); return v.length ? refusal({ blocked: "this commit", rule: "the ticket lead does not change what its workers are still working on", state: session.state, team: session.team, why: v.slice(0, 3).join("; "), instead: "restore those paths (git checkout -- <file>) and commit only files no active worker owns", noApprovalCommand: true }) : null; } : undefined,   // asked only when a `git commit` is attempted
      syncing: Boolean(session && session.sync.state === "SYNCING"),
    });
    return why ? deny(why) : allow;
  }
  return allow;
}
