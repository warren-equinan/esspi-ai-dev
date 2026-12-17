// Arm drivers. Each plays a SCRIPTED developer: it sends the task, then answers every approval gate immediately and
// identically, counting each reply as a human intervention. This measures workflow cost and quality, NOT human wait time.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runClaude, SIMULATED } from "./claude.ts";
import type { ClaudeCall, Suite, Usage } from "./types.ts";

export interface DriveCtx { suite: Suite; pluginDir: string; runDir: string; stateHome: string; team: string; title: string; ids?: string[]; model?: string }
export interface DriveOutcome { endpoint: boolean; outcome: string; calls: ClaudeCall[]; replies: number; continues: number; codeDir: string | null; armMetrics: unknown | null; notes: string[]; startedAt: string; endedAt: string }

const sum = (calls: ClaudeCall[]): number => calls.reduce((a, c) => a + (c.costUsd ?? 0), 0);
export const addUsage = (a: Usage, b: Usage): Usage => ({ input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheCreate: a.cacheCreate + b.cacheCreate });

function call(ctx: DriveCtx, prompt: string, resume: string | undefined, extraEnv: Record<string, string> = {}): Promise<ClaudeCall> {
  const l = ctx.suite.limits;
  return runClaude({
    cwd: ctx.runDir, prompt, pluginDir: ctx.pluginDir, resume, maxBudgetUsd: l.maxBudgetUsdPerCall, maxTurns: l.maxTurnsPerCall,
    allowedTools: ctx.suite.allowedTools, permissionMode: ctx.suite.permissionMode, model: ctx.model ?? ctx.suite.model,
    env: { ESSPI_STATE_HOME: ctx.stateHome, ...extraEnv },
  });
}

// ---------------------------------------------------------------- ESSPI ------------------------------------------------
interface EsspiTask { team: string; id: string; state: string; worktree?: string; pending: { type: string } | null }

function esspiProbe(ctx: DriveCtx): EsspiTask | null {
  const bin = join(ctx.pluginDir, "bin", "esspi");
  const r = spawnSync(process.execPath, [bin, "pending", "all", "--json"], { cwd: ctx.runDir, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: ctx.stateHome } });
  if (r.status !== 0) return null;
  const list = JSON.parse(r.stdout) as Array<{ team: string; taskId: string; state: string; pending: { type: string } | null }>;
  const t = list.find((x) => x.team === ctx.team);
  if (!t) return null;
  const st = spawnSync(process.execPath, [bin, "status", "all", "--json", "--no-refresh"], { cwd: ctx.runDir, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: ctx.stateHome } });
  const full = (JSON.parse(st.stdout || "[]") as Array<{ id: string; worktree: string }>).find((x) => x.id === t.taskId);
  return { team: t.team, id: t.taskId, state: t.state, worktree: full?.worktree, pending: t.pending };
}

/**
 * Benchmark-only (Beta.14): record the scripted developer's approval WITHOUT the plugin's approvals hook. The hook refuses anything it cannot prove a person typed
 * (bench runs are `claude -p`, where nobody types), and the production plugin has no scripted route at all. This calls the recording step of the plugin under test, in this
 * process, against THIS run's own throw-away state folder (ESSPI_STATE_HOME below); that folder has its own approval key, so nothing recorded here verifies anywhere else.
 * Returns null on success, or the reason.
 */
async function scriptedApproval(ctx: DriveCtx, type: string): Promise<string | null> {
  const prev = process.env.ESSPI_STATE_HOME; process.env.ESSPI_STATE_HOME = ctx.stateHome;
  try {
    const mod = await import(pathToFileURL(join(ctx.pluginDir, "engine", "hooks.ts")).href) as { handlePrompt: (i: { prompt: string; cwd: string }, via?: { session: string; prompt: string; transcript: string }) => { additionalContext?: string } };
    const r = mod.handlePrompt({ prompt: `/esspi-ai-dev:coordinator team${ctx.team} approve ${type}`, cwd: ctx.runDir }, { session: "benchmark", prompt: "benchmark", transcript: "" });
    return /DECISION RECORDED/.test(r.additionalContext ?? "") ? null : (r.additionalContext ?? "no answer").slice(0, 200);
  } catch (e) { return (e as Error).message.slice(0, 200); }
  finally { if (prev === undefined) delete process.env.ESSPI_STATE_HOME; else process.env.ESSPI_STATE_HOME = prev; }
}

export async function driveEsspi(ctx: DriveCtx): Promise<DriveOutcome> {
  const startedAt = new Date().toISOString(); const calls: ClaudeCall[] = []; const notes: string[] = [];
  let replies = 0, continues = 0, session: string | undefined, prompt = `/esspi-ai-dev:team ${ctx.team} "${ctx.title}"`, last: EsspiTask | null = null;
  const done = (endpoint: boolean, outcome: string): DriveOutcome => ({ endpoint, outcome, calls, replies, continues, codeDir: last?.worktree ?? null, armMetrics: esspiMetrics(ctx), notes, startedAt, endedAt: new Date().toISOString() });
  for (let i = 0; i < ctx.suite.limits.maxCallsPerTask; i++) {
    let c: ClaudeCall;
    try { c = await call(ctx, prompt, session, {}); } catch (e) { notes.push(String((e as Error).message)); return done(false, "FAILED:claude-call"); }
    calls.push(c); session ??= c.sessionId;
    if (sum(calls) > ctx.suite.limits.maxBudgetUsdPerTask) return done(false, "BUDGET");
    last = esspiProbe(ctx);
    if (!last) { prompt = "Continue the workflow."; continues++; if (continues > ctx.suite.limits.maxContinues) return done(false, "STALLED:no-task"); continue; }
    if (last.state === "WAITING_PR_CREATION_APPROVAL") return done(true, "ENDPOINT"); // verified, reported, ready for PR Creation Approval
    if (["FAILED", "BLOCKED", "CANCELLED", "PAUSED"].includes(last.state)) return done(false, `FAILED:${last.state}`);
    if (last.pending) {
      const why = await scriptedApproval(ctx, last.pending.type);                                                 // the harness IS the scripted developer: it records the approval itself, in its own state folder
      if (why) { notes.push(`scripted approval was not recorded: ${why}`); return done(false, "FAILED:approval-not-recorded"); }
      prompt = `The developer has just approved the ${last.pending.type} for team ${ctx.team} (ESSPI recorded it; \`esspi pending\` shows the state). Continue the workflow.`; replies++; continue;
    }
    prompt = `Continue the workflow for team ${ctx.team}: do whatever the current state (${last.state}) requires.`; continues++;
    if (continues > ctx.suite.limits.maxContinues) return done(false, `STALLED:${last.state}`);
  }
  return done(false, "STALLED:max-calls");
}

function esspiMetrics(ctx: DriveCtx): unknown | null {
  const r = spawnSync(process.execPath, [join(ctx.pluginDir, "bin", "esspi"), "metrics", `team${ctx.team}`, "--json"], { cwd: ctx.runDir, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: ctx.stateHome } });
  try { return r.status === 0 ? JSON.parse(r.stdout) : null; } catch { return null; }
}

// ---------------------------------------------------------------- Isaac's ai-dev ----------------------------------------
// UNVALIDATED against a live run: stage names come from his source (orchestrator/lib.mjs, approvals.mjs); the status text format is
// matched conservatively. If the probe cannot interpret the status it STOPS with a clear outcome rather than guessing.
const ISAAC_STAGES = ["spec-ready", "approved", "ready-to-land", "land-pending", "land-approved", "needs-human", "merged", "dropped"];

export async function driveIsaac(ctx: DriveCtx): Promise<DriveOutcome> {
  const startedAt = new Date().toISOString(); const calls: ClaudeCall[] = []; const notes = ["Isaac arm probe is unvalidated against a live run."];
  const ids = ctx.ids ?? []; let replies = 0, continues = 0, session: string | undefined, prompt = "/ai-dev:build";
  const done = (endpoint: boolean, outcome: string): DriveOutcome => ({ endpoint, outcome, calls, replies, continues, codeDir: newestWorktree(ctx.runDir), armMetrics: null, notes, startedAt, endedAt: new Date().toISOString() });
  if (!ids.length) { notes.push("task has no buildPlanIds"); return done(false, "FAILED:no-build-plan-id"); }
  for (let i = 0; i < ctx.suite.limits.maxCallsPerTask; i++) {
    let c: ClaudeCall;
    try { c = await call(ctx, prompt, session); } catch (e) { notes.push(String((e as Error).message)); return done(false, "FAILED:claude-call"); }
    calls.push(c); session ??= c.sessionId;
    if (sum(calls) > ctx.suite.limits.maxBudgetUsdPerTask) return done(false, "BUDGET");
    const st = spawnSync(process.execPath, [join(ctx.pluginDir, "bin", "ai-dev-orch"), "status"], { cwd: ctx.runDir, encoding: "utf8" });
    const text = (st.stdout ?? "") + (st.stderr ?? "");
    const lines = text.split("\n").filter((l) => ids.some((id) => new RegExp(`(^|[^0-9])${id}([^0-9]|$)`).test(l)));
    const stageOf = (l: string): string | undefined => ISAAC_STAGES.find((s) => l.includes(s));
    const stages = lines.map(stageOf);
    if (!lines.length || stages.some((s) => !s)) { notes.push(`status not interpretable: ${text.slice(0, 300)}`); return done(false, "STALLED:status-unreadable"); }
    if (stages.every((s) => s === "land-pending" || s === "land-approved")) return done(true, "ENDPOINT"); // commit ready, awaiting `land`
    if (stages.some((s) => s === "needs-human" || s === "dropped")) return done(false, "FAILED:needs-human");
    if (stages.some((s) => s === "spec-ready")) { prompt = `approve ${ids.join(" ")}`; replies++; continue; }
    prompt = "Continue the build run."; continues++;
    if (continues > ctx.suite.limits.maxContinues) return done(false, "STALLED");
  }
  return done(false, "STALLED:max-calls");
}

function newestWorktree(dir: string): string | null {
  const r = spawnSync("git", ["-C", dir, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  const paths = (r.stdout ?? "").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).filter((p) => p !== dir);
  return paths.at(-1) ?? null;
}
export { SIMULATED };
