// Headless dispatch (Beta.11, opt-in: config conflicts.dispatch = "headless"). Queue mode (the default) needs none of this.
//
// What it is: when a team is idle at a safe checkpoint and has a conflict job, the background watcher starts ONE detached `esspi conflict-job run teamN` process. That process takes the
// job's lease, then runs the existing agents with plain `claude -p` in the team's worktree (no new agent, no `--bare`, no `--dangerously-skip-permissions`, no session resume):
//   minor conflict + conflicts.autoMinor : Development Agent edits the conflicted files -> the ENGINE checks and commits the merge -> Verification Agent -> the engine prepares the
//                                          report from the earlier title and body -> it stops, waiting for the developer's fresh PR Creation Approval.
//   anything else                        : Development Agent writes a resolution proposal and runs `esspi conflict-propose` -> it stops, waiting for Revision Approval.
// It stops at the first human gate. Every run is bounded (budget cap, timeout, attempts), every decision is the engine's, and the lease (with its fencing token and the worker's
// pid) keeps interactive sessions out of the worktree for the whole chain, just as an interactive session keeps a headless worker out.
//
// What it is not: it cannot wake a Claude Code session that is open but idle (nothing supported can); it works on the worktree directly, so it does not need one.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { clearHooks, hookEvidence } from "./conflictlease.ts";
import { beginJob, eligibility, failJob, finishJob, releaseJob, type BeginResult } from "./conflictjob.ts";
import { reportPrepare } from "./coordinator.ts";
import { notify } from "./notify.ts";
import { once } from "./monitor.ts";
import { startAutoPreview } from "./preview.ts";
import type { Store } from "./state.ts";
import { teamKey, type ConflictJob, type Task } from "./types.ts";
import { now, run, scrubCredentialEnv } from "./util.ts";

/** The worker runs THIS plugin (the same code as the coordinator that starts it), not whichever copy happens to be installed: engine, guard hooks, agents and `esspi` always match. */
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CANARY_MODEL = "claude-haiku-5-5";
const claudeBin = (): string => process.env.ESSPI_CLAUDE_BIN || "claude";
const REQUIRED_FLAGS = ["--max-budget-usd", "--permission-mode", "--allowedTools", "--agent", "--output-format"];

export interface Preflight { ok: boolean; problems: string[]; info: string[] }
let preflightMemo: { at: number; value: Preflight } | null = null;

/**
 * Can a headless worker run here, with the developer's own Claude login, plugins, permissions and guard hooks? Nothing here spends tokens. The model cannot decide this: the
 * answer comes from the CLI itself (`--version`, `auth status`, `--help`, `plugin list`).
 */
export function preflight(fresh = false): Preflight {
  if (!fresh && preflightMemo && Date.now() - preflightMemo.at < 10 * 60_000) return preflightMemo.value;
  const problems: string[] = []; const info: string[] = [];
  const bin = claudeBin();
  const v = run(bin, ["--version"], { timeoutMs: 20_000 });
  if (v.code !== 0) problems.push(`the Claude Code CLI ('${bin}') was not found or does not run`);
  else {
    info.push(`Claude Code ${v.out.trim().split("\n")[0]}`);
    const h = run(bin, ["--help"], { timeoutMs: 20_000 });
    const missing = REQUIRED_FLAGS.filter((f) => !h.out.includes(f));
    if (missing.length) problems.push(`this Claude Code version lacks ${missing.join(", ")}`);
    const a = run(bin, ["auth", "status"], { timeoutMs: 20_000 });
    try {
      const j = JSON.parse(a.out) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string; orgName?: string };
      if (!j.loggedIn) problems.push("Claude Code is not logged in; run 'claude auth login' yourself (ESSPI never does)");
      else info.push(`signed in with ${j.authMethod ?? "an account"}${j.subscriptionType ? ` (${j.subscriptionType})` : ""}${j.orgName ? ` of ${j.orgName}` : ""}; no separate API key is needed`);
    } catch { info.push("could not read the login status (continuing: the first run will say if the login does not work)"); }
    if (process.env.ANTHROPIC_API_KEY) info.push("NOTE: ANTHROPIC_API_KEY is set in this environment; a headless worker would use it and be billed to it instead of your login");
    const p = run(bin, ["plugin", "list"], { timeoutMs: 30_000 });
    if (p.code === 0 && /esspi-ai-dev@\S+[\s\S]*?enabled/.test(p.out)) info.push("the esspi-ai-dev plugin is enabled (the worker loads this plugin's own folder with --plugin-dir, so it runs the same code)");
    else info.push("the esspi-ai-dev plugin is not installed for this user; the worker loads this plugin folder directly (--plugin-dir)");
    info.push("whether the guard hooks really load in a headless run is proved by a canary before any job work (esspi conflict-job doctor --live; costs about one cent)");
  }
  const value = { ok: problems.length === 0, problems, info };
  preflightMemo = { at: Date.now(), value };
  return value;
}

// ---- dispatch (called by the watcher after every cycle) ------------------------------------------------------------------------------------

const RECENT_DISPATCH_MS = 90_000;

/** Start a worker for every team that is ready. Never blocks: the worker is a detached process. Returns what it did, for the events and notifications. */
export function dispatchHeadless(store: Store): string[] {
  const cfg = store.config();
  if (cfg.conflicts.dispatch !== "headless") return [];
  const out: string[] = [];
  for (const t of Object.values(store.read().tasks)) {
    const j = t.conflictJob;
    if (!j || j.lease) continue;                                                           // somebody holds it: never a second worker
    if (!(j.state === "queued" || j.state === "needs-approval")) continue;
    if (j.attempts >= cfg.maxRepairAttempts + 1) continue;                                 // bounded: resolve attempts, then one proposal; after that the developer decides
    if (j.dispatchedAt && Date.now() - Date.parse(j.dispatchedAt) < RECENT_DISPATCH_MS) continue;
    if (eligibility(store, t, "headless")) continue;                                       // not at a safe checkpoint (yet)
    const pre = preflight();
    if (!pre.ok) {
      store.mutate((s) => { if (once(s, `headless-unavailable:${pre.problems.join("|")}`)) notify(s, { level: "warn", text: `Headless conflict dispatch is switched on but cannot run: ${pre.problems.join("; ")}. Conflicts are queued for the session instead (esspi conflict-job doctor).` }); });
      return out;
    }
    try {
      const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "esspi");
      if (!existsSync(bin)) continue;
      store.mutate((s) => { const jj = s.tasks[t.id]?.conflictJob; if (jj && jj.key === j.key) jj.dispatchedAt = now(); });
      const child = spawn(process.execPath, [bin, "conflict-job", "run", `team${t.team}`], { cwd: store.ctx.repoRoot, detached: true, stdio: "ignore", env: scrubCredentialEnv(process.env) });   // the worker never inherits a provider credential
      child.unref();
      store.event("conflict-dispatch", { task: t.id, pid: child.pid, key: j.key.split(":").slice(1).map((x) => x.slice(0, 8)).join(":") });
      out.push(`team ${t.team}: started a headless conflict worker (pid ${child.pid ?? "?"})`);
    } catch (e) { out.push(`team ${t.team}: could not start a headless worker (${(e as Error).message})`); }
  }
  return out;
}


/**
 * Prove, before any job work, that the plugin's hooks (the guard) really run inside a headless `claude -p` worker here. A tiny, cheap run is asked to use the Bash tool once; the
 * session-start and guard hooks each leave a line for the canary's own token. No line from either hook means the worker would run UNGUARDED, so nothing is started.
 */
export function hookCanary(store: Store, task: Task): { ok: boolean; note: string; costUsd?: number } {
  const cfg = store.config().conflicts.headless;
  const token = `canary-${randomBytes(6).toString("hex")}`;
  const args = ["-p", "--plugin-dir", PLUGIN_ROOT, "--model", cfg.model ?? CANARY_MODEL, "--permission-mode", "acceptEdits", "--allowedTools", "Bash", "--max-budget-usd", "0.1", "--output-format", "json"];
  const r = run(claudeBin(), args, { cwd: task.worktree, input: "Use the Bash tool exactly once to run this command, then reply with the single word OK: echo esspi-hook-canary", timeoutMs: 120_000, env: { ESSPI_JOB_TOKEN: token, ESSPI_JOB_TEAM: task.team } });
  let costUsd: number | undefined;
  try { const j = JSON.parse(r.out) as { total_cost_usd?: number }; if (typeof j.total_cost_usd === "number") costUsd = j.total_cost_usd; } catch { /* the evidence decides, not the output */ }
  const ev = hookEvidence(store.ctx.stateDir, token);
  clearHooks(store.ctx.stateDir, token);
  if (r.code !== 0) return { ok: false, costUsd, note: `the canary run failed (${r.timedOut ? "timed out" : `exit ${String(r.code)}`})` };
  if (ev.session === 0 || ev.guard === 0) return { ok: false, costUsd, note: `the plugin's hooks did not run in the headless worker (session-start ${ev.session}, guard ${ev.guard}); refusing to run an unguarded worker` };
  return { ok: true, costUsd, note: `hooks verified in a headless run (session-start ${ev.session}, guard ${ev.guard})` };
}

// ---- the worker -----------------------------------------------------------------------------------------------------------------------------------

interface ClaudeRun { ok: boolean; ms: number; costUsd?: number; note: string }

function runClaude(store: Store, task: Task, role: string, prompt: string, token: string, label: string): ClaudeRun {
  const cfg = store.config().conflicts.headless;
  const args = ["-p", "--plugin-dir", PLUGIN_ROOT, "--agent", role, "--permission-mode", "acceptEdits", "--allowedTools", cfg.allowedTools.join(","), "--max-budget-usd", String(cfg.maxBudgetUsd), "--output-format", "json", ...(cfg.model ? ["--model", cfg.model] : [])];
  const t0 = Date.now(); const guardBefore = hookEvidence(store.ctx.stateDir, token).guard;
  const r = run(claudeBin(), args, { cwd: task.worktree, input: prompt, timeoutMs: cfg.timeoutMinutes * 60_000, env: { ESSPI_JOB_TOKEN: token, ESSPI_JOB_TEAM: task.team } });
  let costUsd: number | undefined; let isError = r.code !== 0; let note = r.timedOut ? `timed out after ${cfg.timeoutMinutes} minutes` : r.code !== 0 ? `exit ${String(r.code)}: ${r.err.trim().split("\n")[0] ?? ""}`.slice(0, 160) : "ok";
  try {
    const j = JSON.parse(r.out) as { total_cost_usd?: number; is_error?: boolean; subtype?: string };
    if (typeof j.total_cost_usd === "number") costUsd = j.total_cost_usd;
    if (j.is_error) { isError = true; note = `the agent reported an error${j.subtype ? ` (${j.subtype})` : ""}`; }
  } catch { /* plain-text output: the exit code decides */ }
  const ms = Date.now() - t0;
  // The agent had to use tools (it edits files or runs checks): if the guard never ran, the worker was not guarded, so its run is not trusted whatever it produced.
  if (!isError && hookEvidence(store.ctx.stateDir, token).guard === guardBefore) { isError = true; note = "the guard hooks did not run during this headless run (unguarded: result not trusted)"; }
  store.mutate((s) => { const j = s.tasks[task.id]?.conflictJob; if (j) { j.runs = [...(j.runs ?? []), { role: label, at: now(), ms, ok: !isError, costUsd }].slice(-12); } });
  return { ok: !isError, ms, costUsd, note };
}

const say = (store: Store, key: string, team: string, text: string, level: "info" | "warn" = "info"): void => {
  store.mutate((s) => { if (once(s, key)) notify(s, { team, level, text }); });
};

function resolvePrompt(task: Task, b: BeginResult): string {
  return [`You are the ESSPI Development Agent for team ${task.team}, running unattended (headless) in ${task.worktree}.`,
    `ESSPI has already started a merge of ${task.targetRef} into ${task.branch}. ${b.message.replace(/ When the markers are gone run:.*$/, "")}`,
    "Do not run esspi conflict-job finish: ESSPI checks your result and commits the merge when you stop. Do not push. Stop after the files are resolved and say in one or two sentences what you kept from each side."].join("\n\n");
}
function proposePrompt(task: Task, j: ConflictJob): string {
  const file = join(task.runDir, "conflict-proposal.md");
  return [`You are the ESSPI Development Agent for team ${task.team}, running unattended (headless) in ${task.worktree}. Do NOT change any source file.`,
    `${task.targetRef} (${j.targetSha.slice(0, 8)}) conflicts with ${task.branch} in: ${j.files.join(", ")}. ${j.reasons.length ? `Why it needs the developer: ${j.reasons.slice(0, 3).join("; ")}.` : ""}`,
    `Read both sides (git show ${j.headSha.slice(0, 8)}:<file> and git show ${j.targetSha.slice(0, 8)}:<file>) and the approved plan. Write a short resolution proposal to ${file}: what each side intended, exactly how the two combine, risks, and the tests that will show it is right. Then run: esspi conflict-propose team${task.team} ${file}`,
    "Stop there. The developer decides it (Revision Approval); you do not apply anything."].join("\n\n");
}
const verifyPrompt = (task: Task): string =>
  [`You are the ESSPI Verification Agent for team ${task.team}, running unattended (headless) in ${task.worktree}.`,
    `A merge conflict between ${task.targetRef} and this branch was just resolved and committed; this is a full independent re-verification of the whole change (not only the merge), exactly as in your instructions. Run the project's real checks, write ${join(task.runDir, "verification.json")}, then run: esspi verify-record team${task.team} ${join(task.runDir, "verification.json")}`,
    "Record the real results. Do not fix anything."].join("\n\n");

/** `esspi conflict-job run teamN`: the headless worker. Returns a one-line account. */
export function runJob(store: Store, teamArg: string): string {
  const team = teamKey(teamArg);
  const cfg = store.config();
  const pre = preflight(true);
  if (!pre.ok) return `Headless worker cannot run: ${pre.problems.join("; ")}`;
  const t0 = store.activeTask(store.read(), team);
  const wait = t0.conflictJob ? eligibility(store, t0, "headless") : "this team has no conflict job";
  if (wait) return `Nothing started: ${wait}`;
  // Before ANY job work: prove that the guard hooks run in a headless worker on this machine. Otherwise stop, spend nothing more, and leave the job to the developer.
  const canary = hookCanary(store, t0);
  if (!canary.ok) {
    store.mutate((s) => {
      const j = s.tasks[t0.id]?.conflictJob; if (!j || j.lease) return;
      j.state = "needs-approval"; j.attempts = Math.max(j.attempts, cfg.maxRepairAttempts + 1); j.reasons = [...j.reasons, `headless worker not trusted: ${canary.note}`].slice(-6);
      if (once(s, `headless-nohooks:${j.key}`)) notify(s, { team, level: "warn", text: `Headless conflict resolution was NOT started: ${canary.note}. The conflict is queued for your session instead (esspi conflict-job begin team${team}).` });
    });
    return `Headless worker stopped: ${canary.note}`;
  }
  const b = beginJob(store, team, { mode: "headless", pid: process.pid });
  if (b.phase !== "resolve" && b.phase !== "propose") return `Nothing started: ${b.message}`;
  const token = b.token!;
  let held = token;                                                                       // the lease token currently held (a rejected resolution is followed by a proposal under a new lease)
  const task = (): Task => store.activeTask(store.read(), team);
  try {
    let phase: BeginResult["phase"] = b.phase;
    let begin = b;
    if (phase === "resolve") {
      const r = runClaude(store, task(), "esspi-ai-dev:development", resolvePrompt(task(), begin), token, "development (resolve)");
      if (!r.ok) {
        const msg = (store.read().tasks[task().id]?.conflictJob?.attempts ?? 0) < cfg.maxRepairAttempts ? "will be retried" : "goes to the developer";
        failJob(store, team, token, `the Development Agent run failed: ${r.note}`);
        say(store, `headless-fail:${task().conflictJob?.key}:${task().conflictJob?.attempts}`, team, `Headless conflict resolution failed (${r.note}); it ${msg}.`, "warn");
        return `resolve failed: ${r.note}`;
      }
      const f = finishJob(store, team, token);
      if (!f.ok) {
        say(store, `headless-rejected:${task().conflictJob?.key}`, team, `The automatic conflict resolution was not accepted (${(f.reasons ?? [f.message])[0]}). A resolution proposal is being prepared for you.`, "warn");
        if (f.next !== "propose") return f.message;
        releaseJob(store, team, token);
        const b2 = beginJob(store, team, { mode: "headless", pid: process.pid });
        if (b2.phase !== "propose") return `${f.message} (then: ${b2.message})`;
        begin = b2; phase = "propose"; held = b2.token!;
        return proposeRun(store, team, task(), held, begin);
      }
      // resolved and committed: independent verification, then the report; stop at the developer's PR Creation Approval
      const v = runClaude(store, task(), "esspi-ai-dev:verification", verifyPrompt(task()), token, "verification");
      const t1 = task();
      if (!v.ok || !t1.verification) { say(store, `headless-verify:${t1.conflictJob?.key}`, team, `The conflict is resolved and committed, but the independent verification did not finish (${v.note}). Verify it (esspi-ai-dev:verification) in a session.`, "warn"); return `verification did not finish: ${v.note}`; }
      if (!t1.verification.passed) { say(store, `headless-verify-failed:${t1.conflictJob?.key}`, team, `The conflict is resolved, but verification did NOT pass (state ${t1.state}). It needs you.`, "warn"); return `verification did not pass (${t1.state})`; }
      return finishReport(store, team, t1);
    }
    return proposeRun(store, team, task(), token, begin);
  } finally { clearHooks(store.ctx.stateDir, token); try { releaseJob(store, team, held); } catch { /* the lease expires and the job is retried by the rules */ } }
}

function proposeRun(store: Store, team: string, task: Task, token: string, begin: BeginResult): string {
  const j = begin.job ?? task.conflictJob!;
  const r = runClaude(store, task, "esspi-ai-dev:development", proposePrompt(task, j), token, "development (proposal)");
  const after = store.activeTask(store.read(), team).conflictJob;
  if (after?.state === "proposed") { say(store, `headless-proposed:${after.key}`, team, `Conflict resolution proposal ready for your decision (team ${team}): approve revisions / revise revisions / reject revisions.`, "warn"); return "a resolution proposal is waiting for the developer's decision"; }
  say(store, `headless-noproposal:${j.key}:${j.attempts}`, team, `The headless worker could not write a conflict proposal (${r.note}). Write one in a session: esspi conflict-job begin team${team}.`, "warn");
  return `no proposal was recorded (${r.note})`;
}

function finishReport(store: Store, team: string, t: Task): string {
  const j = t.conflictJob;
  if (t.state !== "PREPARING_FINAL_REPORT") return `verification passed; the task is ${t.state}`;
  if (!j?.prMeta || !existsSync(j.prMeta.bodyFile)) { say(store, `headless-noreport:${j?.key}`, team, "The conflict is resolved and verified. Prepare the report (the earlier PR title and body were not kept).", "warn"); return "verified; the report needs a session"; }
  try { if (t.plan?.preview?.required || t.plan?.preview?.command) startAutoPreview(store, `team${team}`); } catch { /* the preview gate below says exactly what is missing */ }
  try {
    reportPrepare(store, team, { title: j.prMeta.title, bodyFile: j.prMeta.bodyFile });
  } catch (e) { say(store, `headless-reportfail:${j.key}`, team, `The conflict is resolved and verified, but the report could not be prepared (${(e as Error).message.slice(0, 200)}). Prepare it in a session.`, "warn"); return `report not prepared: ${(e as Error).message.slice(0, 100)}`; }
  say(store, `headless-ready:${j.key}`, team, `The conflict with ${t.targetRef} was resolved and independently verified. The PR update awaits YOUR approval: /esspi-ai-dev:coordinator team${team} approve pr (nothing was pushed).`, "warn");
  return "resolved, verified, report ready for PR Creation Approval";
}
