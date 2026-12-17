// PreToolUse guard: the hard rules, evaluated before every relevant tool call.
//
// IMPORTANT HONESTY NOTE: hooks and string checks are guardrails against drift and mistakes, not a
// security boundary. A determined agent could disguise a shell command. The real boundary for remote
// actions is GitHub itself: branch protection, required reviews/CI and a least-privilege token.
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { commitGate, repairActive } from "./completion.ts";
import { refusal } from "./guardmsg.ts";
import { writeProblem } from "./minor.ts";
import { exclusiveDeny, markHook } from "./conflictlease.ts";
import { CorruptStateError } from "./fsx.ts";
import { isInside, realish, resolveRepo } from "./paths.ts";
import { expandHome, globRoot, isCredentialPath, searchReaches, credentialPaths, userClaudeSettings } from "./protect.ts";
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
  } catch {
    return null; // not a git repo: nothing to enforce
  }
  if (!existsSync(store.stateFile)) return null; // ESSPI not in use here
  return { store, state: store.read() };
}

function taskForCwd(state: State, cwd: string): Task | null {
  for (const t of Object.values(state.tasks)) {
    if (!isTerminal(t.state) && isInside(cwd, t.worktree)) return t;
  }
  return null;
}

/**
 * Glob/Grep isolation. A task-bound session searches its own worktree (the default when no path is given) and anything outside ESSPI's
 * managed locations, such as a docs folder in the original checkout. It may NOT search: another team's worktree or run folder,
 * a folder ABOVE them that would return their files (repository root, .claude/worktrees), ESSPI's state, or credential stores. Absolute
 * and `..` patterns are resolved before judging, because Glob accepts absolute patterns that escape the working directory.
 */
function searchVerdict(tool: string, ti: Record<string, unknown>, cwd: string, session: Task | null, state: State, ctx: { stateDir: string }, extra: string[]): Verdict | null {
  const base = ti.path ? realish(resolve(cwd, expandHome(String(ti.path)))) : cwd;
  const probes: Array<{ root: string; recursive: boolean; depth: number }> = [];
  if (tool === "Glob") probes.push(globRoot(String(ti.pattern ?? "*"), base));
  else {                                                                           // Grep: `path` is searched recursively; `glob` filters but is resolved too
    probes.push({ root: base, recursive: true, depth: 0 });
    if (ti.glob) probes.push(globRoot(String(ti.glob), base));
  }
  const protectedTargets: string[] = [ctx.stateDir, ...credentialPaths(extra)];
  if (session) for (const t of Object.values(state.tasks)) if (t.id !== session.id && !isTerminal(t.state)) protectedTargets.push(t.worktree, t.runDir);
  for (const p of probes) {
    const root = realish(p.root);
    if (session && isInside(root, session.worktree)) continue;                    // your own worktree (and run folder): always fine
    const hit = protectedTargets.find((t) => searchReaches(root, p.recursive, p.depth, realish(t)));
    if (hit) return deny(`This search would reach ${hit === ctx.stateDir ? "ESSPI's private state" : hit.startsWith(ctx.stateDir) ? "ESSPI's private state" : isCredentialPath(hit, extra) ? "a credential store" : "another team's files"}. Search inside your own worktree instead.`);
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
    if (isInside(target, ctx.stateDir)) return deny("The coordinator state directory is private; use the 'esspi' command instead.");
    if (isCredentialPath(target, store.config().protectedPaths)) return deny("That location holds credentials or ESSPI's own monitor configuration; agents may not read, search or write it. Authentication is the developer's own.");
    if (session && userClaudeSettings().some((f) => isInside(target, f))) return deny("A team session may not read or change the developer's own Claude Code settings.");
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
      const planning = isInside(target, resolve(owner.worktree, "blueprint")) && blueprintWritable(owner.state) && !repairing;
      if (repairing) return deny(refusal({ blocked: "this edit", rule: "a completion repair owns this worktree until it finishes", state: owner.state, team: owner.team, why: "the engine is rolling back a failed completion commit; an edit now could be lost or corrupt the rollback", instead: `wait for 'esspi complete-repair team${owner.team} --resume' to finish, then continue with 'esspi complete-begin team${owner.team}'`, noApprovalCommand: true }));
      if (!writable && !planning) {
        return deny(refusal({ blocked: "this edit", rule: "code is edited only in DEVELOPING and REVISING, after the matching approval", state: owner.state, team: owner.team }));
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
  if (tool === "Bash") {
    const cmd = String(ti.command ?? "");
    const cfg = store.config();
    const why = analyzeShell(cmd, {
      cwd, role, session, state, ctx, extraProtected: cfg.protectedPaths,
      writable: Boolean(session && (WRITE_STATES.includes(session.state) || session.sync.state === "SYNCING")),
      planning: Boolean(session && blueprintWritable(session.state) && !repairActive(session.completion)),
      completing: Boolean(session && session.state === "COMPLETING" && !repairActive(session.completion)),
      commitGate: session && session.state === "COMPLETING" ? () => commitGate(store, session) : undefined,   // asked only when a `git commit` is attempted
      syncing: Boolean(session && session.sync.state === "SYNCING"),
    });
    return why ? deny(why) : allow;
  }
  return allow;
}
