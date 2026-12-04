// Local Preview Manager (Phase 5). Deterministic: no model calls to start, check or stop a server.
//
// Rules this module enforces:
//  - Starts only on explicit request. Binds to 127.0.0.1. Never switches branches or touches the original checkout.
//  - Prefers the VERIFIED code (code identity must match the passing verification); `live` mode is clearly labelled unstable.
//  - Never installs dependencies unless the developer passes --install, never reads or logs secrets, blocks production-looking endpoints.
//  - Only ever stops a process it started itself (pid + start time recorded); never kills "whatever owns the port".
//  - Preview state is separate from workflow state and approvals: previewing is NOT an approval and never a gate.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { changedFiles, codeIdentity, git, headSha } from "./git.ts";
import { MANIFEST_RE } from "./minor.ts";
import { taskPreviewAuth } from "./authorize.ts";
import { ensureDir, sleepSync } from "./fsx.ts";
import { isInside } from "./paths.ts";
import type { Store } from "./state.ts";
import { isTerminal } from "./workflow.ts";
import { teamKey, type PlanPreview, type PreviewRecord, type Task } from "./types.ts";
import { EsspiError, now, redact, run, shortHash } from "./util.ts";

// ---- process helpers ---------------------------------------------------------------------------------
/**
 * Start-time + state of a pid. Zombies count as dead.
 * On Linux the identity is the kernel's own start time from /proc (`ticks:<n>`, ticks since boot): it does not move when the wall clock is adjusted (WSL2 does that).
 * `ps -o lstart` converts the same value to wall-clock time, so the SAME process could report a different start a few seconds later; ESSPI then refused to stop its own
 * preview as "not the one we started". `ps` stays as the fallback where there is no /proc (macOS).
 */
const HAS_PROC = existsSync("/proc/self/stat");
function psInfo(pid: number): { alive: boolean; start?: string; unknown?: boolean } {
  const r = spawnSync("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 10_000 });
  // ps itself failing (fork pressure, timeout) is NOT the same as "no such process": report it as unknown so callers retry.
  if (r.error || r.status === null) return { alive: false, unknown: true };
  const line = (r.stdout ?? "").trim();
  if (r.status !== 0 || !line) return { alive: false };
  const stat = line.split(/\s+/)[0] ?? "";
  if (stat.startsWith("Z")) return { alive: false };
  return { alive: true, start: line.slice(stat.length).trim() };
}
export function procInfo(pid: number): { alive: boolean; start?: string; unknown?: boolean } {
  if (!HAS_PROC) return psInfo(pid);
  let text: string;
  try { text = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? { alive: false } : psInfo(pid); }
  const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");                       // after "(comm)": state is field 3, starttime is field 22
  if ((rest[0] ?? "").startsWith("Z")) return { alive: false };
  return rest[19] ? { alive: true, start: `ticks:${rest[19]}` } : psInfo(pid);
}
/** Same process as recorded? Records made by older versions hold a `ps` wall-clock string; compare those the old way. */
function sameStart(pid: number, p: { start?: string }, recorded: string | undefined): boolean {
  if (!recorded || !p.start) return false;
  if (recorded.startsWith("ticks:") || !p.start.startsWith("ticks:")) return p.start === recorded;
  return psInfo(pid).start === recorded;
}
export function procInfoRetry(pid: number, tries = 5): { alive: boolean; start?: string } {
  let r = procInfo(pid);
  for (let i = 1; i < tries && r.unknown; i++) { sleepSync(100 * i); r = procInfo(pid); }
  return r;
}

export function groupMembers(pgid: number): number[] {
  const r = spawnSync("ps", ["-e", "-o", "pid=", "-o", "pgid=", "-o", "stat="], { encoding: "utf8", timeout: 10_000 });
  const out: number[] = [];
  for (const line of (r.stdout ?? "").split("\n")) {
    const [pid, pg, stat] = line.trim().split(/\s+/);
    if (pid && Number(pg) === pgid && !(stat ?? "").startsWith("Z")) out.push(Number(pid));
  }
  return out;
}

/**
 * Is this preview still ours? Yes if the root process we started is alive with the recorded start time, or if the root is gone
 * but members of the process group we created remain (e.g. a dev server orphaned when its launcher exited).
 * No if the pid now belongs to something else (start time differs).
 */
const ownsProcess = (rec: PreviewRecord): boolean => {
  if (!rec.pid || !rec.pidStart) return false;
  const p = procInfoRetry(rec.pid);
  if (p.alive) return sameStart(rec.pid, p, rec.pidStart);
  return groupMembers(rec.pid).length > 0;
};

/** Stop ONLY the process group we started, until the whole group is empty. Refuses if the pid is no longer ours. */
export function killPreview(rec: PreviewRecord, opts: { trusted?: boolean } = {}): { stopped: boolean; detail: string } {
  if (!rec.pid) return { stopped: true, detail: "no process recorded" };
  const p = procInfoRetry(rec.pid);
  // `trusted` = the caller spawned this process itself moments ago and holds its pid, so no start-time proof is needed.
  if (!opts.trusted && p.alive && !sameStart(rec.pid, p, rec.pidStart)) return { stopped: false, detail: `pid ${rec.pid} is no longer the preview we started (reused by another process); not touching it` };
  if (!p.alive && groupMembers(rec.pid).length === 0) return { stopped: true, detail: "process already exited" };
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    // Re-signal every round: a child forked while the previous signal was in flight would otherwise survive as an orphan.
    for (let i = 0; i < 25; i++) {
      if (groupMembers(rec.pid).length === 0) return { stopped: true, detail: `stopped (${sig})` };
      if (i % 5 === 0) { try { process.kill(-rec.pid, sig); } catch { /* group already gone */ } }
      sleepSync(200);
    }
  }
  return groupMembers(rec.pid).length === 0 ? { stopped: true, detail: "stopped (SIGKILL)" } : { stopped: false, detail: `process group ${rec.pid} did not exit` };
}

/** True if nothing is listening on 127.0.0.1:port (tested by actually binding, in a child process to keep this synchronous). */
export function portFree(port: number): boolean {
  const code = `require('net').createServer().once('error',()=>process.exit(1)).listen(${Number(port)},'127.0.0.1',function(){this.close(()=>process.exit(0))})`;
  return spawnSync(process.execPath, ["-e", code], { timeout: 5000 }).status === 0;
}

/** HTTP status from 127.0.0.1:port, or null if nothing answers. */
export function probe(port: number): number | null {
  const code = `require('http').get({host:'127.0.0.1',port:${Number(port)},path:'/',timeout:2500},r=>{console.log(r.statusCode);r.resume();process.exit(0)}).on('error',()=>process.exit(1)).on('timeout',()=>process.exit(1))`;
  const r = spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout: 6000 });
  return r.status === 0 ? Number((r.stdout ?? "").trim()) || null : null;
}

// ---- project detection -------------------------------------------------------------------------------
export interface DevCommand { ok: true; pm: string; argv: (port: number) => string[]; framework: string; display: (port: number) => string }
export interface NoDevCommand { ok: false; reason: string; manual: string[] }

export function detectDevCommand(worktree: string): DevCommand | NoDevCommand {
  const pkgFile = join(worktree, "package.json");
  const manual = (port = 3001): string[] => ["git worktree list", `cd "${worktree}"`, `<your dev command> on port ${port}, bound to 127.0.0.1`];
  if (!existsSync(pkgFile)) return { ok: false, reason: "No package.json: this is not a Node project ESSPI can preview automatically.", manual: manual() };
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try { pkg = JSON.parse(readFileSync(pkgFile, "utf8")); } catch { return { ok: false, reason: "package.json is unreadable.", manual: manual() }; }
  if (!pkg.scripts?.dev) return { ok: false, reason: "No 'dev' script in package.json (ESSPI does not guess other scripts).", manual: manual() };
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const pm = existsSync(join(worktree, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(worktree, "yarn.lock")) ? "yarn" : "npm";
  const fw = deps.next ? "next" : deps.vite ? "vite" : "";
  if (!fw) {
    return { ok: false, reason: "Unrecognized framework: ESSPI cannot safely choose port/host flags for it (supported: Next.js, Vite).", manual: [`git worktree list`, `cd "${worktree}"`, `${pm} run dev   # pass your framework's port and host flags, bind to 127.0.0.1`] };
  }
  const flags = (port: number): string[] =>
    fw === "next" ? ["--port", String(port), "--hostname", "127.0.0.1"] : ["--port", String(port), "--host", "127.0.0.1", "--strictPort"];
  const argv = (port: number): string[] => (pm === "npm" ? ["run", "dev", "--", ...flags(port)] : ["run", "dev", ...flags(port)]);
  return { ok: true, pm, framework: fw, argv, display: (port) => `${pm} ${argv(port).join(" ")}` };
}

const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local"];
const RISKY_HOST = /(^|[.\-_])(prod|production|live)([.\-_]|$)/i;

/** Names (never values) of env entries that look like production endpoints. */
export function productionLookingEnv(worktree: string): Array<{ file: string; key: string }> {
  const out: Array<{ file: string; key: string }> = [];
  for (const f of ENV_FILES) {
    const file = join(worktree, f);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const m = /^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*["']?(https?:\/\/[^\s"']+)/.exec(line);
      if (!m) continue;
      let host = "";
      try { host = new URL(m[2]!).hostname; } catch { continue; }
      if (RISKY_HOST.test(host)) out.push({ file: f, key: m[1]! });
    }
  }
  return out;
}

/** Environment for the dev server: no tokens, secrets or credentials from the developer's shell are passed through. */
export function previewEnv(): Record<string, string> {
  const SECRETISH = /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE|API_?KEY|AUTH|COOKIE|SESSION)/i;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || SECRETISH.test(k) || k.startsWith("GH_") || k.startsWith("GITHUB_") || k.startsWith("ESSPI_")) continue;
    env[k] = v;
  }
  env.NODE_ENV = "development";
  env.NEXT_TELEMETRY_DISABLED = "1";
  env.BROWSER = "none";
  return env;
}

function installCommand(worktree: string): { cmd: string; args: string[] } {
  if (existsSync(join(worktree, "pnpm-lock.yaml"))) return { cmd: "pnpm", args: ["install", "--frozen-lockfile"] };
  if (existsSync(join(worktree, "yarn.lock"))) return { cmd: "yarn", args: ["install", "--frozen-lockfile"] };
  return { cmd: "npm", args: [existsSync(join(worktree, "package-lock.json")) ? "ci" : "install"] };
}

// ---- what a plan authorizes ------------------------------------------------------------------------------
export const PREVIEW_BEGIN = "<!-- esspi:preview:begin -->";
export const PREVIEW_END = "<!-- esspi:preview:end -->";
const autoDisplay = (dev: DevCommand): string => `${dev.pm} ${dev.argv(0).map((a) => (a === "0" ? "<auto>" : a)).join(" ")}`;

/** Worked out by ESSPI itself (not by the planning agent) when a plan is submitted, so the developer approves exactly what would run. */
export function planPreview(store: Store, task: Task, optOut?: string): PlanPreview {
  const envFiles = store.config().previewEnvFiles;
  const dev = detectDevCommand(task.worktree);
  if (optOut) return { command: null, install: "none", envFiles, optOut, required: false, note: `the plan has no preview: ${optOut}` };
  if (!dev.ok) return { command: null, install: "none", envFiles, note: dev.reason, required: false };
  const ic = installCommand(task.worktree);
  return { command: autoDisplay(dev), framework: dev.framework, install: "lockfile", envFiles, required: store.config().autoPreview, note: `dependencies, if missing in the worktree: ${ic.cmd} ${ic.args.join(" ")}` };
}

/** The block appended to the plan the developer reads and approves. It is part of the plan hash. */
export function previewBlock(p: PlanPreview, auto: boolean, retries = 2): string {
  const body = p.optOut
    ? [`No preview for this task: ${p.optOut.replace(/\.$/, "")}. Test and verification evidence is the QA evidence, and you can still ask for a preview yourself.`]
    : !p.command
    ? [`No automatic preview: ${(p.note ?? "no dev command detected").replace(/\.$/, "")}. You can still ask for one yourself after verification.`]
    : !auto
      ? [`Automatic preview is switched off for this project (config autoPreview=false). A preview starts only when you type the request yourself.`]
      : [
        `Approving THIS plan also authorizes ESSPI to start a preview of the VERIFIED code, after independent verification passes, with no further request from you:`,
        `- command: \`${p.command}\` in this team's worktree (framework: ${p.framework}); ESSPI picks a free port and binds 127.0.0.1 only`,
        `- ${p.note ?? "no dependency installation"}; nothing else is installed`,
        `- env files copied from the main checkout (never read or logged): ${p.envFiles.length ? p.envFiles.join(", ") : "none"}`,
        `- it runs the project's own dev script with YOUR user access (ESSPI manages no sandbox), so it can run code this task wrote. Production-looking endpoints are refused.`,
        `- it never uses --live or --allow-shared-services. If the dev command or dependency files change outside this plan, ESSPI asks you instead of starting it.`,
        `This preview is REQUIRED: if it cannot be started after ${retries} tries, ESSPI will not present the PR request until it is restored (or you revise the plan to say there is no preview).`,
        `To decline, revise the plan ("no automatic preview") or set autoPreview=false in the ESSPI config.`,
      ];
  return [PREVIEW_BEGIN, "## Local preview (authorized by approving this plan)", ...body, PREVIEW_END].join("\n");
}

/** Why the automatic preview may NOT start now even though the plan was approved (empty = fine). The plan showed one thing; make sure that is what would run. */
export function autoPreviewProblems(store: Store, task: Task): string[] {
  const planned = task.plan?.preview; const out: string[] = [];
  if (!planned?.command) return ["the approved plan has no preview command"];
  const planFiles = task.plan?.files ?? [];
  const dev = detectDevCommand(task.worktree);
  if (!dev.ok) out.push(`the dev command can no longer be detected (${dev.reason})`);
  else if (autoDisplay(dev) !== planned.command && !planFiles.includes("package.json")) out.push(`the dev command is now \`${autoDisplay(dev)}\` instead of the planned \`${planned.command}\`, and package.json is not in the approved plan`);
  const manifests = changedFiles(task.worktree, task.targetRef).filter((f) => MANIFEST_RE.test(f) && !planFiles.includes(f));
  if (manifests.length) out.push(`dependency files changed outside the approved plan: ${manifests.join(", ")}`);
  const cur = JSON.stringify([...store.config().previewEnvFiles].sort());
  if (cur !== JSON.stringify([...planned.envFiles].sort())) out.push("the env files to copy differ from what the plan showed");
  return out;
}

/** Start the VERIFIED preview on the authority of the approved plan. Nothing here widens what the plan showed. */
export function startAutoPreview(store: Store, teamArg: string): StartResult {
  if (!store.config().autoPreview) throw new EsspiError("AUTO_PREVIEW_OFF", "Automatic preview is switched off for this project (autoPreview=false). Start one yourself: /esspi-ai-dev:coordinator team" + teamKey(teamArg) + " preview");
  const task = store.activeTask(store.read(), teamKey(teamArg));
  if (task.preview?.state === "STOPPED" && task.preview.stoppedBy === "user")
    throw new EsspiError("STOPPED_BY_YOU", `You stopped this preview yourself, so ESSPI will not restart it on its own. Restore it when you want it: /esspi-ai-dev:coordinator team${task.team} preview (or resume the team).`);
  const auth = taskPreviewAuth(store, task);                          // throws NEEDS_YOUR_REQUEST unless the plan was approved WITH a preview
  const problems = autoPreviewProblems(store, task);
  if (problems.length) throw new EsspiError("NEEDS_YOUR_REQUEST", `The automatic preview would not match what the plan showed (${problems.join("; ")}). Type the request yourself if you want it: /esspi-ai-dev:coordinator team${task.team} preview${auth.install ? " --install" : ""}`);
  // Bounded retries per verified code version. A healthy preview of the same code is reused and never counts as an attempt.
  const codeId = codeIdentity(task.worktree);
  const max = Math.max(1, store.config().previewRetries);
  const used = task.previewAttempts?.codeId === codeId ? task.previewAttempts.n : 0;
  const cur = task.preview ? assessPreview(task, task.preview) : undefined;
  const healthy = cur?.state === "READY" && cur.codeId === codeId;
  if (!healthy && used >= max) throw new EsspiError("PREVIEW_RETRIES_EXHAUSTED", `The automatic preview failed ${used} time(s) for this code version, so ESSPI stops retrying. The PR request stays blocked until a preview is READY. Look at the log (/esspi-ai-dev:coordinator team${task.team} preview status), fix the cause or start one yourself (/esspi-ai-dev:coordinator team${task.team} preview), or revise the plan to say there is no preview.`);
  try {
    const r = startPreview(store, teamArg, { install: auth.install });  // verified mode only, localhost only, production-looking env refused
    store.mutate((s) => { const t = s.tasks[task.id]; if (t) t.previewAttempts = { codeId, n: 0 }; });
    store.event("preview-auto", { task: task.id, port: r.preview.port, reused: r.reused });
    return r;
  } catch (e) {
    store.mutate((s) => { const t = s.tasks[task.id]; if (t) t.previewAttempts = { codeId, n: used + 1 }; });
    throw e;
  }
}

/**
 * Is the preview the plan REQUIRED actually healthy for the code about to be presented? null = yes (or the plan has none); otherwise the reason PR readiness is blocked.
 * A preview the developer started by typing counts the same as an automatic one.
 */
export function previewGate(store: Store, task: Task): string | null {
  const pv = task.plan?.preview;
  if (!pv?.required || !store.config().autoPreview) return null;
  const rec = task.preview ? assessPreview(task, task.preview) : undefined;
  let cur = ""; try { cur = codeIdentity(task.worktree); } catch { /* fall through */ }
  if (rec?.state === "READY" && rec.mode === "verified" && rec.codeId === cur && rec.url) return null;
  const why = !rec ? "no preview has been started" : rec.state === "STOPPED" && rec.stoppedBy === "user" ? "you stopped it" : rec.state === "STALE" || (rec.codeId && rec.codeId !== cur) ? "it shows older code" : `it is ${rec.state}${rec.note ? ` (${rec.note.split("\n")[0]})` : ""}`;
  return `the approved plan requires a healthy preview of the verified code and ${why}. Start it with: esspi preview start team${task.team} --auto (or type /esspi-ai-dev:coordinator team${task.team} preview). If it keeps failing, revise the plan to say there is no preview.`;
}

// ---- lifecycle ---------------------------------------------------------------------------------------
export interface StartOptions { live?: boolean; install?: boolean; allowSharedServices?: boolean; port?: number }
export interface StartResult { preview: PreviewRecord; reused: boolean; messages: string[] }

const stateOf = (task: Task): PreviewRecord => task.preview ?? { state: "NOT_STARTED", mode: "verified" };

/** Recompute real health of a recorded preview. Pure with respect to state; the caller persists. */
export function assessPreview(task: Task, rec: PreviewRecord): PreviewRecord {
  if (rec.state === "STARTING") {
    if (!ownsProcess(rec)) return { ...rec, state: "FAILED", note: "Start was interrupted (process not running). See the log." };
    return rec;
  }
  if (rec.state !== "READY" && rec.state !== "STALE") return rec;
  if (!ownsProcess(rec)) return { ...rec, state: "STOPPED", stoppedAt: rec.stoppedAt ?? now(), note: "The preview process is no longer running (stopped, crashed or the machine restarted)." };
  if (rec.mode === "live") return rec; // live previews are never presented as current/verified
  let cur: string;
  try { cur = codeIdentity(task.worktree); } catch { return rec; }
  if (cur !== rec.codeId) return { ...rec, state: "STALE", note: "The code changed after this preview started. Re-verify, then request the preview again." };
  return { ...rec, state: "READY", note: undefined };
}

function persist(store: Store, taskId: string, rec: PreviewRecord): void {
  store.mutate((s) => { const t = s.tasks[taskId]; if (t) { t.preview = rec; t.updatedAt = now(); } });
}

export function startPreview(store: Store, teamArg: string, opts: StartOptions = {}): StartResult {
  const cfg = store.config();
  const team = teamKey(teamArg);
  const s0 = store.read();
  const task = store.activeTask(s0, team);
  const messages: string[] = [];

  if (task.state === "QUEUED") throw new EsspiError("QUEUED", `Team ${team} is queued behind another team and has no code yet.`);
  // 1. The path must be the registered worktree of this very task.
  if (!isInside(task.worktree, store.ctx.worktreesDir) || !existsSync(task.worktree)) {
    throw new EsspiError("BAD_WORKTREE", `Worktree for ${task.id} is missing or not registered; refusing to start a preview from it.`);
  }

  // 2. Reuse a matching healthy preview instead of starting a duplicate.
  const existing = task.preview ? assessPreview(task, task.preview) : undefined;
  if (existing && existing.state !== (task.preview?.state)) persist(store, task.id, existing);
  const wantMode = opts.live ? "live" : "verified";
  if (existing && existing.state === "READY" && existing.mode === wantMode) {
    return { preview: existing, reused: true, messages: [`Reusing the healthy preview already running for team ${team}.`] };
  }
  if (existing && existing.state === "STARTING") throw new EsspiError("ALREADY_STARTING", `A preview for team ${team} is already starting; check 'esspi preview status team${team}'.`);

  // 3. Verified code only, unless the developer explicitly asked for an unstable live view.
  let codeId = "";
  try { codeId = codeIdentity(task.worktree); } catch (e) { throw new EsspiError("NO_IDENTITY", `Cannot identify the code: ${(e as Error).message}`); }
  if (!opts.live) {
    if (!task.verification?.passed) throw new EsspiError("NOT_VERIFIED", `Team ${team}'s code has not passed verification, so a verified preview is not available. For work in progress, ask for an explicitly UNSTABLE view: esspi preview start team${team} --live`);
    if (task.verification.codeId !== codeId) throw new EsspiError("STALE_VERIFICATION", "The code changed after it was verified. Re-verify first, or use --live for an unstable view of the work in progress.");
  } else {
    messages.push("LIVE PREVIEW: this shows work in progress that has NOT been verified and may change under you. It is not a substitute for verification or approval.");
  }

  // 4. Detect the dev command (never guess, never use a shell).
  const dev = detectDevCommand(task.worktree);
  if (!dev.ok) throw new EsspiError("UNSUPPORTED_PROJECT", `${dev.reason}\nManual fallback:\n  ${dev.manual.join("\n  ")}`);

  // 5. Local environment: approved env files only (copied, never read), production-looking endpoints blocked.
  for (const f of cfg.previewEnvFiles) {
    const src = join(store.ctx.repoRoot, f); const dst = join(task.worktree, f);
    if (f.includes("..") || !existsSync(src) || existsSync(dst) || !isInside(dst, task.worktree)) continue;
    if (git(task.worktree, ["check-ignore", "-q", f]).code !== 0) { messages.push(`Not copying ${f}: it is not git-ignored in this project, so copying it could leak a secret into a commit.`); continue; }
    copyFileSync(src, dst); chmodSync(dst, 0o600);
    messages.push(`Copied approved local env file ${f} (contents not read or logged).`);
  }
  const risky = productionLookingEnv(task.worktree);
  if (risky.length && !opts.allowSharedServices) {
    throw new EsspiError("RISKY_ENV", `These settings look like PRODUCTION endpoints: ${risky.map((r) => `${r.file}:${r.key}`).join(", ")}. A preview must not use production services. Point them at a development/sandbox service, or, if you are certain they are safe, repeat with --allow-shared-services.`);
  }
  const warnings: string[] = [];
  try {
    const pkg = readFileSync(join(task.worktree, "package.json"), "utf8");
    if (/storyblok/i.test(pkg)) warnings.push("Storyblok detected: separate worktrees and ports do NOT isolate CMS state. Use a sandbox/development space; never write to production or change shared schemas from a preview.");
  } catch { /* checked above */ }
  if (risky.length) warnings.push(`Proceeding with possibly shared/production-looking settings at your request: ${risky.map((r) => r.key).join(", ")}.`);

  // 6. Dependencies: never auto-installed.
  const logDir = join(store.ctx.stateDir, "previews"); ensureDir(logDir);
  const log = join(logDir, `${task.id}.log`);
  if (!existsSync(join(task.worktree, "node_modules"))) {
    if (!opts.install) {
      const ic = installCommand(task.worktree);
      throw new EsspiError("NO_DEPENDENCIES", `Dependencies are not installed in this worktree (each worktree has its own node_modules). ESSPI never installs packages on its own. To install exactly what the lockfile specifies, repeat with --install (runs: ${ic.cmd} ${ic.args.join(" ")}).`);
    }
    const ic = installCommand(task.worktree);
    const fd = openSync(log, "a", 0o600);
    const r = spawnSync(ic.cmd, ic.args, { cwd: task.worktree, env: previewEnv(), stdio: ["ignore", fd, fd], timeout: 15 * 60_000 });
    closeSync(fd);
    store.event("preview-install", { task: task.id, cmd: ic.cmd, ok: r.status === 0 });
    if (r.status !== 0) throw new EsspiError("INSTALL_FAILED", `'${ic.cmd} ${ic.args.join(" ")}' failed. See ${log}`);
    messages.push(`Installed dependencies from the lockfile (${ic.cmd} ${ic.args.join(" ")}).`);
  }

  // 6b. Only now (everything else validated) replace an older preview; a refused request never destroys a working one.
  if (existing && (existing.state === "READY" || existing.state === "STALE")) {
    messages.push(`Replacing the ${existing.state === "STALE" ? "stale" : existing.mode} preview with a ${wantMode} one.`);
    const k = killPreview(existing);
    if (!k.stopped) throw new EsspiError("CANNOT_STOP", `Could not stop the old preview: ${k.detail}`);
    persist(store, task.id, { ...existing, state: "STOPPED", stoppedAt: now(), note: "replaced by a newer preview" });
  }

  // 7. Reserve a port atomically (two teams must never pick the same one), under the state lock.
  const started = store.mutate((s): PreviewRecord => {
    const t = s.tasks[task.id]!;
    const active = Object.values(s.tasks).filter((x) => x.id !== t.id && !isTerminal(x.state) && x.preview && ["STARTING", "READY"].includes(x.preview.state));
    if (active.length >= cfg.maxPreviews) throw new EsspiError("TOO_MANY_PREVIEWS", `Already ${active.length} previews running (limit ${cfg.maxPreviews}). Stop one: esspi preview stop team<N>.`);
    const taken = new Set<number>();
    for (const x of Object.values(s.tasks)) {
      if (x.id !== t.id && x.preview?.port && ["STARTING", "READY", "STALE"].includes(x.preview.state)) taken.add(x.preview.port);
    }
    let port = opts.port ?? 0;
    if (!port && existing?.port && !taken.has(existing.port) && portFree(existing.port)) port = existing.port;   // keep the team's own port across refreshes whenever it is free
    if (opts.port) {
      if (taken.has(opts.port) || !portFree(opts.port)) throw new EsspiError("PORT_BUSY", `Port ${opts.port} is in use (ESSPI will not stop other processes). Choose another or omit --port.`);
    } else if (!port) {
      for (let p = cfg.previewPortStart; p < cfg.previewPortStart + 200; p++) { if (!taken.has(p) && portFree(p)) { port = p; break; } }
      if (!port) throw new EsspiError("NO_PORT", `No free port found from ${cfg.previewPortStart}.`);
    }
    const rec: PreviewRecord = { state: "STARTING", mode: wantMode, port, url: `http://127.0.0.1:${port}`, command: dev.display(port), framework: dev.framework, codeId, headSha: headSha(task.worktree), log, startedAt: now(), warnings };
    t.preview = rec;
    return rec;
  });

  // 8. Spawn detached in its own process group; output goes to a private log file.
  const fd = openSync(log, "a", 0o600);
  const child = spawn(dev.pm, dev.argv(started.port!), { cwd: task.worktree, detached: true, stdio: ["ignore", fd, fd], env: previewEnv() });
  child.unref();
  closeSync(fd);
  if (!child.pid) {
    persist(store, task.id, { ...started, state: "FAILED", note: `Could not start '${dev.pm}'.` });
    throw new EsspiError("SPAWN_FAILED", `Could not start '${dev.pm}'. Is it installed?`);
  }
  sleepSync(300);
  let info = procInfoRetry(child.pid);
  for (let i = 0; i < 10 && !info.start && groupMembers(child.pid).length > 0; i++) { sleepSync(200); info = procInfoRetry(child.pid); }
  const withPid: PreviewRecord = { ...started, pid: child.pid, pidStart: info.start };
  const failHard = (note: string): never => {
    const k = killPreview(withPid, { trusted: true });
    persist(store, task.id, { ...withPid, state: "FAILED", note: `${note} (${k.detail})` });
    throw new EsspiError("START_FAILED", `Preview failed to start: ${note}\nLast log lines:\n${tailLog(log, 12)}\nFull log: ${log}`);
  };
  if (!info.start) return failHard("could not identify the dev server process");
  persist(store, task.id, withPid);
  store.event("preview-start", { task: task.id, port: started.port, mode: wantMode, code: shortHash(codeId) });

  // 9. Readiness: only report a URL once the server really answers.
  const deadline = Date.now() + cfg.previewReadyTimeoutSeconds * 1000;
  let lastStatus: number | null = null;
  for (;;) {
    if (groupMembers(withPid.pid!).length === 0) { // we spawned it, so liveness is "does its process group still have members"
      const failed: PreviewRecord = { ...withPid, state: "FAILED", note: `The dev server exited during startup. Last log lines:\n${tailLog(log, 12)}` };
      persist(store, task.id, failed);
      throw new EsspiError("START_FAILED", `Preview failed to start.\n${failed.note}\nFull log: ${log}`);
    }
    lastStatus = probe(started.port!);
    if (lastStatus !== null && lastStatus < 500) break;
    if (Date.now() > deadline) {
      const k = killPreview(withPid, { trusted: true });
      const failed: PreviewRecord = { ...withPid, state: "FAILED", note: `Not ready after ${cfg.previewReadyTimeoutSeconds}s (last HTTP status: ${lastStatus ?? "no answer"}; ${k.detail}). Last log lines:\n${tailLog(log, 12)}` };
      persist(store, task.id, failed);
      throw new EsspiError("NOT_READY", `${failed.note}\nFull log: ${log}`);
    }
    sleepSync(500);
  }
  const ready: PreviewRecord = { ...withPid, state: "READY" };
  persist(store, task.id, ready);
  if (/microsoft/i.test(run("uname", ["-r"]).out)) messages.push("WSL detected: open the URL in your Windows browser; WSL2 normally forwards 127.0.0.1. If it does not load, check 'localhostForwarding' in .wslconfig.");
  return { preview: ready, reused: false, messages };
}

export function stopPreview(store: Store, teamArg: string): { detail: string } {
  const s = store.read();
  const task = store.activeTask(s, teamKey(teamArg));
  const rec = task.preview;
  if (!rec || !["STARTING", "READY", "STALE"].includes(rec.state)) return { detail: `No running preview for team ${task.team}.` };
  const k = killPreview(rec);
  persist(store, task.id, { ...rec, state: k.stopped ? "STOPPED" : rec.state, stoppedAt: k.stopped ? now() : undefined, note: k.detail, stoppedBy: k.stopped ? "user" : undefined });
  store.event("preview-stop", { task: task.id, detail: k.detail });
  return { detail: `Preview for team ${task.team}: ${k.detail}. The team itself keeps running.` };
}

/** Used by cancel/cleanup: stop the owned server before a worktree could be removed. Never throws. */
export function stopOwnedPreview(task: Task): void {
  try { if (task.preview && ["STARTING", "READY", "STALE"].includes(task.preview.state)) { const k = killPreview(task.preview); task.preview = { ...task.preview, state: k.stopped ? "STOPPED" : task.preview.state, stoppedAt: now(), note: k.detail }; } } catch { /* best effort */ }
}

export function tailLog(file: string | undefined, n: number): string {
  if (!file || !existsSync(file)) return "(no log)";
  const size = statSync(file).size;
  const text = readFileSync(file, "utf8").slice(-Math.min(size, 20_000));
  return redact(text.split("\n").slice(-n).join("\n"));
}

export interface PreviewStatusRow { team: string; taskId: string; preview: PreviewRecord; workflowState: string }

/** Reassess and persist every recorded preview (this is also how stale records are reconciled after a restart). */
export function previewStatus(store: Store, scope: string): PreviewStatusRow[] {
  const s = store.read();
  const rows: PreviewStatusRow[] = [];
  for (const t of Object.values(s.tasks)) {
    if (isTerminal(t.state)) continue;
    if (scope !== "all" && t.team !== teamKey(scope)) continue;
    const rec = stateOf(t);
    const next = rec.state === "NOT_STARTED" ? rec : assessPreview(t, rec);
    if (JSON.stringify(next) !== JSON.stringify(rec)) persist(store, t.id, next);
    rows.push({ team: t.team, taskId: t.id, preview: next, workflowState: t.state });
  }
  return rows;
}
