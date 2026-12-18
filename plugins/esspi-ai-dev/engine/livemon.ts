// Live workflow monitor, data side. The status line (statusline/esspi-statusline.mjs) only READS what this module writes.
//
// Everything shown comes from facts ESSPI already records or Claude Code reports; nothing is asked of an agent and nothing is estimated:
//   stages     derived from the coordinator state (task.history, approvals, preview, PR) by deriveStages(). There is no second workflow definition.
//   agents     real start/stop times from the SubagentStart / SubagentStop hooks (agent_id is the key, so a duplicate event changes nothing)
//   activity   the last tool a session or sub-agent started: tool name plus a file's base name, or a shell command's first word. Never prompts, code or arguments.
//   tokens     read incrementally from Claude Code's own transcripts (byte offset kept per file, message ids de-duplicated), attributed by file:
//              the main transcript is the session, agent-<id>.jsonl is that agent. Where nothing is linked the value is absent and the line says n/a.
//
// Layout under <stateDir>/monitor/<taskId>/: stages.json (coordinator side), agents.json (hooks, locked), activity.json (hooks, atomic overwrite), tokens.json (hooks, locked).
// A small index in the ESSPI state home maps a worktree to its view so the renderer never runs Git or scans the state document.
//
// Contract: nothing in here may throw into the caller, block a hook for long, write into the conversation, or touch the network.
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { atomicWrite, ensureDir, readJson, tryLock, withLock } from "./fsx.ts";
import { isInside, stateHome } from "./paths.ts";
import { setCommitHook } from "./state.ts";
import type { Store } from "./state.ts";
import type { State, Task, TaskState } from "./types.ts";
import { sha256 } from "./util.ts";
import { writeOutcome } from "./outcome.ts";
import { buildTicketView } from "./ticketview.ts";
import { AWAITING_DETAILED, awaitingApproval } from "./awaiting.ts";
import { claimNotice } from "./claims.ts";

// ---- locations ---------------------------------------------------------------------------------------------------------------------------------------
export const indexFile = (): string => join(stateHome(), "monitor-index.json");
export const installFile = (): string => join(stateHome(), "statusline.json");
export const viewDirOf = (stateDir: string, taskId: string): string => join(stateDir, "monitor", taskId);
const lockOf = (dir: string, name: string): string => join(dir, `${name}.lock`);

// ---- text safety -------------------------------------------------------------------------------------------------------------------------------------
/** Remove anything that could drive the terminal (escape sequences, control and bidi characters) from text that came from a task title, a file name or a command. */
export function clean(text: unknown, max = 80): string {
  let s = String(text ?? "");
  s = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b[@-_]/g, "");
  s = s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

// ---- view model --------------------------------------------------------------------------------------------------------------------------------------
export type StageStatus = "done" | "running" | "awaiting" | "pending" | "conditional" | "skipped" | "failed" | "interrupted";
export interface StageView {
  id: string; label: string; status: StageStatus;
  ms?: number;          // closed time already spent in this stage
  since?: string;       // ISO start of the period still running (the renderer adds now - since, so no refresh is needed to keep a timer moving)
  timed?: boolean;      // show the duration on the right instead of `detail`
  detail?: string;      // short right-hand text: "Approved", "Pending", "PR #12" ...
  tokens?: number;      // input + output tokens attributed to this stage's agents, when known
}
export interface StagesFile {
  v: 1; taskId: string; team: string; title: string; branch: string; state: TaskState;
  createdAt: string; endedAt?: string; stages: StageView[];
  pending?: { label: string; cmd: string; reason?: string; kind?: string; /** Beta.16: a typed message is being verified / the last one could not be (it does not change what is awaited). */ verifying?: boolean; problem?: string };      // the developer approval this task is waiting for (see awaiting.ts); absent when it is not waiting on the developer
  final?: { ok: boolean; text: string };         // set once the task is over
  sig: string;
}
export interface AgentRec { id: string; type: string; role: string; session?: string; startedAt?: string; endedAt?: string; status: "running" | "done" | "interrupted"; transcript?: string }
export interface AgentsFile { v: 1; agents: Record<string, AgentRec>; sessions: Record<string, { startedAt: string; endedAt?: string; transcript?: string }> }
export interface ActivityFile { v: 1; text: string; at: string; agentId?: string; role?: string }
export interface Totals { input: number; output: number; cacheRead: number; cacheCreate: number; messages: number }
interface FileTally { off: number; ids: Record<string, [number, number, number, number]>; order: string[]; t: Totals }
/** What the renderer and the stage projection read: small, whatever the task's size. The per-transcript offsets and message-id tables live in tally.json, read only by the tally itself. */
export interface TokensFile { v: 1; updatedAt: string; task: Totals; perAgent: Record<string, number>; sessions: number }

const zero = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0 });
const KNOWN_ROLES = ["code-scout", "planning", "development", "verification", "advanced-review", "setup"];
export const roleOf = (agentType: string): string => String(agentType ?? "").replace(/^.*:/, "").toLowerCase();

// ---- stage derivation (pure) -------------------------------------------------------------------------------------------------------------------------
const RANK: Partial<Record<TaskState, number>> = {
  IDLE: 0, QUEUED: 0, INITIALIZING: 0, ANALYZING: 1, PLANNING: 2, WAITING_PLAN_APPROVAL: 3,
  DEVELOPING: 4, PROPOSING_REVISIONS: 4, WAITING_REVISION_APPROVAL: 4, REVISING: 4, VERIFYING: 5, ADVANCED_REVIEW: 6,
  PREPARING_FINAL_REPORT: 7, WAITING_PR_CREATION_APPROVAL: 8, COMPLETING: 9, PUBLISHING: 10, PR_CREATED: 10, WAITING_CI: 11, WAITING_HUMAN_REVIEW: 11, WAITING_HUMAN_MERGE: 11, COMPLETED: 12,
};
const STOPPED: TaskState[] = ["PAUSED", "BLOCKED"];
const ms = (a: string, b: string): number => Math.max(0, Date.parse(b) - Date.parse(a));

/** Closed time spent in `states` according to the task's own state history, plus the start of the stretch still running (if the task is in one of them now). */
function spent(task: Task, states: TaskState[], nowIso: string): { ms: number; since?: string } {
  const h = task.history ?? [{ state: task.state, at: task.createdAt }];
  let total = 0; let since: string | undefined;
  h.forEach((e, i) => {
    if (!states.includes(e.state)) return;
    const next = h[i + 1];
    if (next) total += ms(e.at, next.at);
    else if (!["COMPLETED", "CANCELLED", "FAILED"].includes(task.state)) since = e.at;
    else total += ms(e.at, task.updatedAt);
  });
  void nowIso;
  return { ms: total, since };
}

/** Time spent by the agents of a role; undefined when no agent of that role was recorded (then the state history is used instead). */
function agentTime(agents: AgentRec[], role: string): { ms: number; since?: string; running: boolean; interrupted: boolean; count: number } | undefined {
  const mine = agents.filter((a) => a.role === role);
  if (!mine.length) return undefined;
  let total = 0; let since: string | undefined;
  for (const a of mine) {
    if (a.status === "running" && a.startedAt) since = since && since < a.startedAt ? since : a.startedAt;
    else if (a.startedAt && a.endedAt) total += ms(a.startedAt, a.endedAt);
  }
  const last = mine[mine.length - 1]!;
  return { ms: total, since, running: mine.some((a) => a.status === "running"), interrupted: last.status === "interrupted" && !mine.some((a) => a.status === "running"), count: mine.length };
}

/** `prPace` (Beta.12): when the provider request budget has slowed PR reads, a short note such as "PR reads every 45s" shown on the Awaiting Merge stage. */
export function deriveStages(task: Task, agents: AgentRec[], tokensByRole: Record<string, number>, nowIso: string, prPace?: string): StageView[] {
  const state = task.state;
  const hist = task.history ?? [];
  const stoppedNow = STOPPED.includes(state);
  const failedNow = state === "FAILED" || state === "CANCELLED";
  const lastLive = (): TaskState => {
    if (stoppedNow && task.resumeTo) return task.resumeTo;
    for (let i = hist.length - 1; i >= 0; i--) { const s = hist[i]!.state; if (!STOPPED.includes(s) && s !== "FAILED" && s !== "CANCELLED") return s; }
    return "INITIALIZING";
  };
  const live: TaskState = stoppedNow || failedNow ? lastLive() : state;
  const cur = RANK[live] ?? 0;
  const everIn = (s: TaskState): boolean => hist.some((e) => e.state === s);
  const inRevisionLoop = ["PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING"].includes(live);
  const lastVerificationFailed = task.verificationLog?.length ? !task.verificationLog[task.verificationLog.length - 1]!.passed : false;

  const out: StageView[] = [];
  const add = (v: StageView): StageView => { out.push(v); return v; };
  /** Apply the "this is the stage being worked on" status, honouring pause/block/failure and an interrupted agent. */
  const active = (v: StageView, opts: { awaiting?: string; interrupted?: boolean } = {}): void => {
    if (failedNow) { v.status = "failed"; v.detail = state === "CANCELLED" ? "Cancelled" : "Failed"; return; }
    if (stoppedNow) { v.status = "interrupted"; v.detail = state === "BLOCKED" ? "Blocked" : "Paused"; return; }
    if (opts.interrupted) { v.status = "interrupted"; v.detail = "Interrupted"; return; }
    if (opts.awaiting) { v.status = "awaiting"; v.detail = opts.awaiting; return; }
    v.status = "running";
  };
  const timeOf = (v: StageView, role: string | undefined, states: TaskState[]): void => {
    const a = role ? agentTime(agents, role) : undefined;
    const h = spent(task, states, nowIso);
    const t = a ?? h;
    v.ms = t.ms; v.since = v.status === "running" || v.status === "interrupted" ? t.since ?? (a ? undefined : h.since) : undefined; v.timed = true;
    if (role && tokensByRole[role]) v.tokens = tokensByRole[role];
  };

  // Setup: only when a Setup Agent actually ran for this task.
  const setupA = agentTime(agents, "setup");
  if (setupA) { const v = add({ id: "setup", label: "Setup Agent", status: setupA.running ? "running" : "done" }); timeOf(v, "setup", []); }

  // Code Scout (optional)
  {
    const v = add({ id: "scout", label: "Code Scout", status: "pending", detail: "Optional" });
    const a = agentTime(agents, "code-scout");
    if (a) { v.status = a.running ? "running" : a.interrupted ? "interrupted" : "done"; if (v.status === "interrupted") v.detail = "Interrupted"; timeOf(v, "code-scout", ["ANALYZING"]); }
    else if (live === "ANALYZING") { active(v); timeOf(v, undefined, ["ANALYZING"]); }
    else if (cur >= 2) { v.status = "skipped"; v.detail = "Not used"; }
  }
  // Planning Agent
  {
    const v = add({ id: "plan", label: "Planning Agent", status: "pending", detail: "Pending" });
    const a = agentTime(agents, "planning");
    if (live === "PLANNING") { active(v, { interrupted: a?.interrupted }); timeOf(v, "planning", ["PLANNING"]); if (task.planFeedback) v.detail = undefined; }
    else if (cur > 2) { v.status = "done"; timeOf(v, "planning", ["PLANNING"]); }
  }
  // Plan Approval
  {
    const v = add({ id: "planApproval", label: "Plan Approval", status: "pending", detail: "Pending" });
    if (live === "WAITING_PLAN_APPROVAL") active(v, { awaiting: AWAITING_DETAILED });
    else if (cur > 3) { v.status = "done"; v.detail = "Approved"; }
  }
  // Development Agent (also the revision loop)
  {
    const v = add({ id: "dev", label: "Development Agent", status: "pending", detail: "Pending" });
    const a = agentTime(agents, "development");
    if (cur === 4) {
      if (live === "WAITING_REVISION_APPROVAL") { active(v, { awaiting: AWAITING_DETAILED }); }
      else { active(v, { interrupted: a?.interrupted }); timeOf(v, "development", ["DEVELOPING", "REVISING", "PROPOSING_REVISIONS"]); if (inRevisionLoop && v.status === "running") v.label = "Development Agent (revision)"; }
    } else if (cur > 4) { v.status = "done"; timeOf(v, "development", ["DEVELOPING", "REVISING", "PROPOSING_REVISIONS"]); }
  }
  // Verification Agent
  {
    const v = add({ id: "verify", label: "Verification Agent", status: "pending", detail: "Pending" });
    const a = agentTime(agents, "verification");
    if (live === "VERIFYING") { active(v, { interrupted: a?.interrupted }); timeOf(v, "verification", ["VERIFYING"]); }
    else if (inRevisionLoop && lastVerificationFailed) { v.status = "failed"; v.detail = "Needs revision"; }
    else if (inRevisionLoop) { v.detail = "Re-verify"; }
    else if (cur > 5) { v.status = task.verification && !task.verification.passed ? "failed" : "done"; timeOf(v, "verification", ["VERIFYING"]); }
  }
  // Advanced Review (conditional)
  {
    const v = add({ id: "advanced", label: "Advanced Review", status: "conditional", detail: "Conditional" });
    const a = agentTime(agents, "advanced-review");
    if (live === "ADVANCED_REVIEW") { active(v, { interrupted: a?.interrupted }); timeOf(v, "advanced-review", ["ADVANCED_REVIEW"]); }
    else if (cur > 6) {
      if (everIn("ADVANCED_REVIEW") || a) { v.status = "done"; timeOf(v, "advanced-review", ["ADVANCED_REVIEW"]); }
      else { v.status = "skipped"; v.detail = "Not required"; }
    }
  }
  // Local Preview
  {
    const v = add({ id: "preview", label: "Local Preview", status: "pending", detail: "Pending" });
    const p = task.preview; const required = task.plan?.preview?.required;
    if (task.plan && required === false) { v.status = "skipped"; v.detail = task.plan.preview?.optOut ? "Opted out" : "Not required"; }
    else if (p?.state === "READY" && cur >= 7) { v.status = "done"; v.detail = p.port ? `127.0.0.1:${p.port}` : "Ready"; }
    else if (p?.state === "STARTING") { v.status = failedNow || stoppedNow ? v.status : "running"; v.detail = "Starting"; if (failedNow || stoppedNow) active(v); }
    else if (p?.state === "FAILED" && cur >= 7) { v.status = "failed"; v.detail = "Failed"; }
    else if (p?.state === "STOPPED" && cur >= 7) { v.status = "pending"; v.detail = p.stoppedBy === "user" ? "Stopped by you" : "Stopped"; }
    else if (p?.state === "STALE" && cur >= 7) { v.status = "pending"; v.detail = "Stale"; }
    else if (live === "PREPARING_FINAL_REPORT") { active(v); v.detail = "Starting"; }
  }
  // PR Creation Approval
  {
    const v = add({ id: "prApproval", label: "PR Creation Approval", status: "pending", detail: "Pending" });
    if (live === "WAITING_PR_CREATION_APPROVAL") active(v, { awaiting: AWAITING_DETAILED });
    else if (cur > 8) { v.status = "done"; v.detail = "Approved"; }
  }
  // Blueprint Completion: Blueprint's /complete, authorized by the PR Creation Approval just given and validated by the engine before anything is pushed
  {
    const v = add({ id: "blueprint", label: "Blueprint Completion", status: "pending", detail: "Pending" });
    const rec = task.completion;
    if (live === "COMPLETING") {
      if (rec?.failure && !failedNow && !stoppedNow) {
        if (awaitingApproval(task)?.kind === "completion-repair") { v.status = "awaiting"; v.detail = AWAITING_DETAILED; }            // a failed, never-published completion waits for the developer's repair request
        else { v.status = "failed"; v.detail = rec.failure.kind === "material" ? "Changed code" : "Blocked"; }
      }
      else active(v);
    } else if (cur > 9) {
      if (!task.plan?.specContract) { v.status = "skipped"; v.detail = "No spec"; }
      else { v.status = "done"; v.detail = rec?.adopted || !rec ? "Already done" : "Validated"; }
    }
  }
  // PR Creation
  {
    const v = add({ id: "prCreate", label: "PR Creation", status: "pending", detail: "Pending" });
    if (live === "PUBLISHING") active(v);
    else if (cur > 10 || (cur === 10 && task.pr?.number)) { v.status = "done"; v.detail = task.pr?.number ? `PR #${task.pr.number}` : "Created"; }
  }
  // Awaiting Merge
  {
    const v = add({ id: "merge", label: "Awaiting Merge", status: "pending", detail: "Pending" });
    if (cur === 11 && awaitingApproval(task)?.kind === "conflict") active(v, { awaiting: AWAITING_DETAILED });             // a conflict-resolution proposal is waiting for the developer: that is NOT the external review wait
    else if (cur === 11) active(v, { awaiting: `${live === "WAITING_CI" ? "Awaiting CI" : live === "WAITING_HUMAN_REVIEW" ? "Awaiting review" : "Awaiting merge"}${prPace ? ` (${prPace})` : ""}` });
    else if (state === "COMPLETED") { v.status = "done"; v.detail = "Merged"; }
  }
  // Task Completion
  {
    const v = add({ id: "complete", label: "Task Completion", status: "pending", detail: "Pending" });
    if (state === "COMPLETED") { v.status = "done"; v.ms = ms(task.createdAt, task.updatedAt); v.timed = true; }
    else if (state === "CANCELLED" || state === "FAILED") { v.status = "failed"; v.detail = state === "CANCELLED" ? "Cancelled" : "Failed"; }
  }
  for (const v of out) if ((v.status === "done" || v.status === "running") && v.detail === "Pending") delete v.detail;        // a stage that has started or finished is not "Pending"
  return out;
}

/** The approval the developer owes, with the exact way to give it. */
function pendingOf(task: Task, notice?: { verifying: boolean; problem?: string }): StagesFile["pending"] {
  const a = awaitingApproval(task);
  if (!a) return undefined;
  // Awaiting stays awaiting until the message has been PROVEN (claims.ts): a pending claim approves nothing, so it never advances this view; it only says what is happening.
  if (notice?.verifying) return { label: `${a.label} (verifying your message…)`, cmd: a.command, reason: "Your message was received; ESSPI confirms it as soon as Claude Code has written it into the session transcript", kind: a.kind, verifying: true };
  if (notice?.problem) return { label: `${a.label} (last message NOT verified)`, cmd: a.command, reason: clean(`Your last message was not verified: ${notice.problem}. Type it again`, 160), kind: a.kind, problem: clean(notice.problem, 160) };
  return { label: a.label, cmd: a.command, reason: clean(a.reason, 160), kind: a.kind };
}

// ---- reading and writing the view --------------------------------------------------------------------------------------------------------------------
const readAgents = (dir: string): AgentsFile => readJson<AgentsFile>(join(dir, "agents.json"), { v: 1, agents: {}, sessions: {} });
const readTokens = (dir: string): TokensFile => readJson<TokensFile>(join(dir, "tokens.json"), { v: 1, updatedAt: "", task: zero(), perAgent: {}, sessions: 0 });

function tokensByRole(agents: AgentsFile, tokens: TokensFile): Record<string, number> {
  const out: Record<string, number> = {};
  for (const a of Object.values(agents.agents)) { const n = tokens.perAgent[a.id]; if (n) out[a.role] = (out[a.role] ?? 0) + n; }
  return out;
}

/** Rebuild stages.json for one task. Writes only when something visible changed. Never throws. */
export function writeStages(stateDir: string, task: Task): void {
  try {
    const dir = viewDirOf(stateDir, task.id);
    ensureDir(dir);
    const agents = readAgents(dir); const tokens = readTokens(dir);
    const nowIso = new Date().toISOString();
    const st0 = readJson<Partial<State>>(join(stateDir, "state.json"), {});                                   // lock-free read of the repository's request pace (Bitbucket) and of any message being verified
    const pc = st0.monitor?.pace;
    const notice = st0.claims?.length && awaitingApproval(task) ? claimNotice(st0 as State, task.id) : undefined;
    const prPace = pc && pc.state !== "normal" ? (pc.state === "paused" ? "PR reads paused: request budget used" : `PR reads every ${pc.intervalSeconds}s`) : undefined;
    const stages = deriveStages(task, Object.values(agents.agents), tokensByRole(agents, tokens), nowIso, prPace);
    const over = ["COMPLETED", "CANCELLED", "FAILED"].includes(task.state);
    const body: Omit<StagesFile, "sig"> = {
      v: 1, taskId: task.id, team: task.team, title: clean(task.title, 120), branch: clean(task.branch, 120), state: task.state, createdAt: task.createdAt,
      endedAt: over ? task.updatedAt : undefined, stages, pending: pendingOf(task, notice),
      final: over ? { ok: task.state === "COMPLETED", text: task.state === "COMPLETED" ? "Task completed: the PR was merged." : task.state === "CANCELLED" ? "Task cancelled." : "Task failed." } : undefined,
    };
    const sig = sha256(JSON.stringify(body)).slice(0, 16);
    const file = join(dir, "stages.json");
    const prev = readJson<Partial<StagesFile>>(file, {});
    if (prev.sig !== sig) atomicWrite(file, JSON.stringify({ ...body, sig }));
    registerWorktree(stateDir, task);
  } catch { /* the monitor must never affect the workflow */ }
}

// ---- index: worktree -> view (so the renderer needs no Git and no state scan) ------------------------------------------------------------------------
type Index = Record<string, { stateDir: string; taskId: string; at: string }>;
function registerWorktree(stateDir: string, task: Task): void {
  if (!task.worktree) return;
  if (["CANCELLED"].includes(task.state) && !existsSync(task.worktree)) { unregisterWorktree(task.worktree); return; }
  const file = indexFile();
  const cur = readJson<Index>(file, {});
  const e = cur[task.worktree];
  if (e && e.stateDir === stateDir && e.taskId === task.id) return;
  try {
    withLock(`${file}.lock`, () => { const idx = readJson<Index>(file, {}); idx[task.worktree] = { stateDir, taskId: task.id, at: new Date().toISOString() }; ensureDir(dirname(file)); atomicWrite(file, JSON.stringify(idx)); }, { timeoutMs: 1500 });
  } catch { /* try again at the next change */ }
}
export function unregisterWorktree(worktree: string): void {
  try {
    withLock(`${indexFile()}.lock`, () => { const idx = readJson<Index>(indexFile(), {}); if (idx[worktree]) { delete idx[worktree]; atomicWrite(indexFile(), JSON.stringify(idx)); } }, { timeoutMs: 1500 });
  } catch { /* ignore */ }
}
/** Which task's view belongs to this directory (longest worktree prefix). Pure file reads. */
export function taskForCwd(cwd: string): { stateDir: string; taskId: string } | null {
  const idx = readJson<Index>(indexFile(), {});
  let best: { k: string; v: Index[string] } | null = null;
  for (const [k, v] of Object.entries(idx)) if (isInside(cwd, k) && (!best || k.length > best.k.length)) best = { k, v };
  return best ? { stateDir: best.v.stateDir, taskId: best.v.taskId } : null;
}
export function removeView(stateDir: string, task: Task): void {
  writeOutcome(stateDir, task);                                                      // the agent and token data of this view are saved BEFORE the view is deleted (never throws)
  try { unregisterWorktree(task.worktree); rmSync(viewDirOf(stateDir, task.id), { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---- projection hook: runs after every committed coordinator mutation -------------------------------------------------------------------------------
function onCommit(store: Store, s: State): void {
  for (const task of Object.values(s.tasks)) {
    if (!task.worktree) continue;
    if (!existsSync(task.worktree)) { if (existsSync(viewDirOf(store.ctx.stateDir, task.id))) removeView(store.ctx.stateDir, task); continue; }   // cleaned up or not created yet: nothing to show
    if (["COMPLETED", "CANCELLED", "FAILED"].includes(task.state) && Date.now() - Date.parse(task.updatedAt) > 7 * 24 * 3600_000) continue;      // old history is not projected
    writeStages(store.ctx.stateDir, task);
    if (task.ticket) writeTicketView(store, s, task);
  }
}
/** The additive ticket projection (ticket.json): counts and states of ONE ticket, beside the member's own stage file. Written only when it changed; never throws; absent for independent teams. */
function writeTicketView(store: Store, s: State, task: Task): void {
  try {
    const v = buildTicketView(store, s, task); if (!v) return;
    const dir = viewDirOf(store.ctx.stateDir, task.id); ensureDir(dir);
    const body = JSON.stringify(v); const file = join(dir, "ticket.json");
    if (readJson<{ sig?: string }>(file, {}).sig !== sha256(body).slice(0, 16)) atomicWrite(file, JSON.stringify({ ...v, sig: sha256(body).slice(0, 16) }));
  } catch { /* the monitor must never affect the workflow */ }
}
setCommitHook(onCommit);

// ---- hook events (all async, all cheap, none may throw) ----------------------------------------------------------------------------------------------
export interface HookInput {
  hook_event_name?: string; session_id?: string; transcript_path?: string; cwd?: string; source?: string;
  agent_id?: string; agent_type?: string; agent_transcript_path?: string; tool_name?: string; tool_input?: Record<string, unknown>;
}

function activityText(tool: string, input: Record<string, unknown> | undefined): string {
  const file = (k: string): string => { const v = input?.[k]; return typeof v === "string" && v ? basename(v) : ""; };
  switch (tool) {
    case "Read": return `Reading ${clean(file("file_path"), 40) || "a file"}`;
    case "Write": return `Writing ${clean(file("file_path"), 40) || "a file"}`;
    case "Edit": case "MultiEdit": return `Editing ${clean(file("file_path"), 40) || "a file"}`;
    case "NotebookEdit": return "Editing a notebook";
    case "Glob": case "Grep": return "Searching the code";
    case "Bash": { const c = typeof input?.command === "string" ? input.command.trim().split(/\s+/).find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) ?? "" : "";   // skip `NAME=value` prefixes: they may carry secrets
      return `Running ${clean(basename(c), 24) || "a command"}`; }
    case "Agent": case "Task": { const r = roleOf(String(input?.subagent_type ?? "")); return `Starting ${clean(r, 24) || "an agent"}`; }
    case "WebFetch": case "WebSearch": return "Looking something up";
    default: return `Using ${clean(tool, 28)}`;
  }
}

function withDirLock<T>(dir: string, name: string, fn: () => T): T | undefined {
  try { return withLock(lockOf(dir, name), fn, { timeoutMs: 7000, leaseMs: 5000 }); } catch { return undefined; }   // inside the hook's own 10 s limit: waiting is cheaper than losing an agent event
}

const transcriptOfAgent = (mainTranscript: string | undefined, id: string): string | undefined =>
  mainTranscript ? join(dirname(mainTranscript), basename(mainTranscript, ".jsonl"), "subagents", `agent-${id}.jsonl`) : undefined;

/** Entry point for hooks/monitor.mjs. */
export function handleHook(event: string, input: HookInput): void {
  try {
    if (!input.cwd) return;
    const hit = taskForCwd(input.cwd);
    if (!hit) return;
    const dir = viewDirOf(hit.stateDir, hit.taskId);
    ensureDir(dir);
    const nowIso = new Date().toISOString();
    const role = roleOf(input.agent_type ?? "");
    let touchedAgents = false;

    if (event === "SubagentStart") {
      if (!input.agent_id || !role) return;
      withDirLock(dir, "agents", () => {
        const f = readAgents(dir);
        if (f.agents[input.agent_id!]) return;                                                      // duplicate event
        f.agents[input.agent_id!] = { id: input.agent_id!, type: clean(input.agent_type, 60), role, session: input.session_id, startedAt: nowIso, status: "running", transcript: transcriptOfAgent(input.transcript_path, input.agent_id!) };
        atomicWrite(join(dir, "agents.json"), JSON.stringify(f)); touchedAgents = true;
      });
    } else if (event === "SubagentStop") {
      if (!input.agent_id) return;
      withDirLock(dir, "agents", () => {
        const f = readAgents(dir);
        const a = f.agents[input.agent_id!];
        if (a?.endedAt) return;                                                                      // duplicate event
        if (!a) {
          if (!role) return;                                                                         // an internal helper agent that never announced itself: nothing to show
          f.agents[input.agent_id!] = { id: input.agent_id!, type: clean(input.agent_type, 60), role, session: input.session_id, endedAt: nowIso, status: "done", transcript: input.agent_transcript_path };
        } else { a.endedAt = nowIso; a.status = "done"; if (input.agent_transcript_path) a.transcript = input.agent_transcript_path; }
        atomicWrite(join(dir, "agents.json"), JSON.stringify(f)); touchedAgents = true;
      });
      refreshTokens(dir, hit.stateDir, hit.taskId);
    } else if (event === "PreToolUse") {
      if (input.tool_name) atomicWrite(join(dir, "activity.json"), JSON.stringify({ v: 1, text: activityText(input.tool_name, input.tool_input), at: nowIso, agentId: input.agent_id, role: role || undefined } satisfies ActivityFile));
      withDirLock(dir, "agents", () => linkSession(dir, input, nowIso));
      const tk = readTokens(dir);
      if (!tk.updatedAt || Date.now() - Date.parse(tk.updatedAt) > 8000) refreshTokens(dir, hit.stateDir, hit.taskId);
    } else if (event === "Stop") {
      atomicWrite(join(dir, "activity.json"), JSON.stringify({ v: 1, text: "Idle", at: nowIso } satisfies ActivityFile));
      refreshTokens(dir, hit.stateDir, hit.taskId);
    } else if (event === "SessionStart") {
      withDirLock(dir, "agents", () => {
        const f = readAgents(dir);
        f.sessions[input.session_id ?? "?"] = { startedAt: nowIso, transcript: input.transcript_path };
        if (input.source !== "compact") markStaleAgents(f, input.session_id, nowIso);
        atomicWrite(join(dir, "agents.json"), JSON.stringify(f)); touchedAgents = true;
      });
    } else if (event === "SessionEnd") {
      withDirLock(dir, "agents", () => {
        const f = readAgents(dir);
        const s = f.sessions[input.session_id ?? "?"] ?? (f.sessions[input.session_id ?? "?"] = { startedAt: nowIso, transcript: input.transcript_path });
        s.endedAt = nowIso;
        for (const a of Object.values(f.agents)) if (a.status === "running" && a.session === input.session_id) { a.status = "interrupted"; a.endedAt = nowIso; }
        atomicWrite(join(dir, "agents.json"), JSON.stringify(f)); touchedAgents = true;
      });
      atomicWrite(join(dir, "activity.json"), JSON.stringify({ v: 1, text: "Session closed", at: nowIso } satisfies ActivityFile));
      refreshTokens(dir, hit.stateDir, hit.taskId);
    }
    if (touchedAgents) {
      const task = readJson<State>(join(hit.stateDir, "state.json"), { tasks: {} } as unknown as State).tasks?.[hit.taskId];
      if (task) writeStages(hit.stateDir, task);
    }
  } catch { /* monitoring failures never interrupt development */ }
}

function linkSession(dir: string, input: HookInput, nowIso: string): void {
  if (!input.session_id) return;
  const f = readAgents(dir);
  if (f.sessions[input.session_id]?.transcript) return;
  f.sessions[input.session_id] = { ...(f.sessions[input.session_id] ?? { startedAt: nowIso }), transcript: input.transcript_path };
  atomicWrite(join(dir, "agents.json"), JSON.stringify(f));
}

/**
 * A new session started for this task (startup, resume, fork, clear): agents still marked running that belonged to a session that has ended, or that has not written
 * anything for two minutes, did not survive. Agents of a session that is demonstrably alive are left alone (a second terminal must not disturb the first).
 */
function markStaleAgents(f: AgentsFile, currentSession: string | undefined, nowIso: string): void {
  for (const a of Object.values(f.agents)) {
    if (a.status !== "running") continue;
    if (a.session === currentSession) { if (Date.now() - Date.parse(a.startedAt ?? nowIso) > 5000) { a.status = "interrupted"; a.endedAt = nowIso; } continue; }               // SessionStart of this very session (resume after a crash or close): nothing it started more than a few seconds ago can still be running
    const sess = a.session ? f.sessions[a.session] : undefined;
    let alive = !!sess && !sess.endedAt;
    if (alive && sess?.transcript) { try { alive = Date.now() - statSync(sess.transcript).mtimeMs < 120_000; } catch { alive = false; } }
    if (!alive) { a.status = "interrupted"; a.endedAt = nowIso; }
  }
}

// ---- tokens: incremental, de-duplicated, attributed by transcript file -------------------------------------------------------------------------------
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const IDS_KEPT = 96;

/**
 * Read only the bytes appended since last time. One API message is written as several records with the same usage; each message id counts once, and a later
 * record of the same message replaces the earlier one when its output count is at least as large (the same rule metrics.ts applies to a whole file).
 */
export function tallyFile(file: string, st: FileTally, since?: string): void {
  let size = 0;
  try { size = statSync(file).size; } catch { return; }
  if (size < st.off) { st.off = 0; st.ids = {}; st.order = []; st.t = zero(); }                                  // the file was replaced: start again
  if (size === st.off) return;
  const fd = openSync(file, "r");
  let text = "";
  try {
    const buf = Buffer.alloc(Math.min(size - st.off, 8 * 1024 * 1024));
    const n = readSync(fd, buf, 0, buf.length, st.off);
    text = buf.subarray(0, n).toString("utf8");
  } finally { closeSync(fd); }
  const end = text.lastIndexOf("\n");
  if (end < 0) {
    if (text.length >= 8 * 1024 * 1024 - 8) st.off += Buffer.byteLength(text, "utf8");                       // one line larger than a whole chunk (an embedded image, say): skip it instead of stalling forever
    return;                                                                                                    // otherwise: no complete line yet
  }
  st.off += Buffer.byteLength(text.slice(0, end + 1), "utf8");
  for (const line of text.slice(0, end).split("\n")) {
    if (!line.includes('"usage"')) continue;
    let o: { type?: string; timestamp?: string; uuid?: string; message?: { id?: string; usage?: Record<string, number> } };
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== "assistant" || !o.message?.usage) continue;
    if (since && o.timestamp && o.timestamp < since) continue;
    const id = o.message.id ?? o.uuid ?? sha256(line).slice(0, 16);
    const u = o.message.usage;
    const next: [number, number, number, number] = [num(u.input_tokens), num(u.output_tokens), num(u.cache_read_input_tokens), num(u.cache_creation_input_tokens)];
    const prev = st.ids[id];
    if (prev) {
      if (next[1] < prev[1]) continue;
      st.t.input += next[0] - prev[0]; st.t.output += next[1] - prev[1]; st.t.cacheRead += next[2] - prev[2]; st.t.cacheCreate += next[3] - prev[3];
    } else {
      st.t.input += next[0]; st.t.output += next[1]; st.t.cacheRead += next[2]; st.t.cacheCreate += next[3]; st.t.messages += 1;
      st.order.push(id); if (st.order.length > IDS_KEPT) delete st.ids[st.order.shift()!];
    }
    st.ids[id] = next;
  }
}

/** Update tokens.json from the session transcripts linked to this task and the transcripts of its agents. Skipped when another process is already doing it. */
export function refreshTokens(dir: string, stateDir: string, taskId: string): void {
  try {
    tryLock(lockOf(dir, "tokens"), () => {
      const agents = readAgents(dir); const tally = readJson<{ files: Record<string, FileTally> }>(join(dir, "tally.json"), { files: {} });
      const stages = readJson<Partial<StagesFile>>(join(dir, "stages.json"), {});
      const since = stages.createdAt;
      const files = new Set<string>();
      const agentOf: Record<string, string> = {};
      for (const s of Object.values(agents.sessions)) {
        if (!s.transcript) continue;
        files.add(s.transcript);
        const sub = join(dirname(s.transcript), basename(s.transcript, ".jsonl"), "subagents");
        if (existsSync(sub)) for (const n of readdirSync(sub)) if (n.endsWith(".jsonl")) { const p = join(sub, n); files.add(p); agentOf[p] = n.replace(/^agent-/, "").replace(/\.jsonl$/, ""); }
      }
      for (const a of Object.values(agents.agents)) if (a.transcript) { files.add(a.transcript); agentOf[a.transcript] = a.id; }
      let task = zero(); const perAgent: Record<string, number> = {};
      for (const f of files) {
        const st = tally.files[f] ?? (tally.files[f] = { off: 0, ids: {}, order: [], t: zero() });
        tallyFile(f, st, agentOf[f] ? undefined : since);
        task = { input: task.input + st.t.input, output: task.output + st.t.output, cacheRead: task.cacheRead + st.t.cacheRead, cacheCreate: task.cacheCreate + st.t.cacheCreate, messages: task.messages + st.t.messages };
        if (agentOf[f]) perAgent[agentOf[f]!] = (perAgent[agentOf[f]!] ?? 0) + st.t.input + st.t.output;
      }
      atomicWrite(join(dir, "tally.json"), JSON.stringify(tally));
      atomicWrite(join(dir, "tokens.json"), JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), task, perAgent, sessions: Object.keys(agents.sessions).length } satisfies TokensFile));
    }, { timeoutMs: 0 });
    const task = readJson<State>(join(stateDir, "state.json"), { tasks: {} } as unknown as State).tasks?.[taskId];
    if (task) writeStages(stateDir, task);
  } catch { /* ignore */ }
}

export { KNOWN_ROLES };
