// Installing the ESSPI Launcher (VS Code extension) from the plugin itself, as part of `/esspi-ai-dev:setup`. Beta.15.
//
// The package is BUNDLED: the plugin folder carries `launcher/esspi-launcher-<version>.vsix` and `launcher/manifest.json` (id, version, sha256, size). Nothing is downloaded and the
// developer never locates a file. What this module does, and the rules it keeps:
//   * the bundle is believed only if the file's sha-256 and size equal the manifest and the manifest names the one expected extension id. The manifest's version and checksum are part of
//     the setup APPROVAL ID (approvalIdFor): approving a proposal approves exactly that package; a different package is a different id and needs a new approval.
//   * it reads which VS Code the shell talks to (`code` on PATH, or VS Code's own remote CLI under ~/.vscode-server) and what it has installed (`code --list-extensions --show-versions`).
//     A `code` that lives on the Windows side (/mnt/...) would install on the WRONG host (the launcher is a workspace extension and must run in WSL), so it is never used.
//   * it installs with `code --install-extension <the bundled file>` and nothing else: no --force (so an equal or NEWER installed version is never replaced: no downgrade), no profile
//     flag, no settings file read or written. VS Code's and Claude Code's own settings are never touched.
//   * "installed" and "activated" are two facts. Installed = the CLI lists the version. Activated = the extension's own heartbeat (version, a time under 90 s old, and the folders of
//     the window) says it is RUNNING for this repository. A stale heartbeat, an older running version or another workspace is never "ready"; a fresh install needs a window reload.
//   * Beta.16: VS Code's remote `code` command talks to the window through a connection file ($VSCODE_IPC_HOOK_CLI). When that file is missing or stale (WSL removes /run/user/<uid> when
//     no login session is left, while the VS Code server keeps running), the command fails with ENOENT. ESSPI checks the connection BEFORE using it and, when it is unusable, falls back
//     to the matching VS Code Server's own `code-server --install-extension` (same extension folder, no connection needed). It never repairs the connection itself: no systemd change,
//     no linger, no WSL restart, no process is stopped, no administrator right is needed. The same safeguards apply on both paths.
//   * a developer can decline (`--without-launcher`): a decision kept in ESSPI's state home, so it is asked once. Failure of any step never throws into setup: manual launching
//     (`esspi ticket launch T<n> --manual`) keeps working, and independent teams never involve this module.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pluginRootOf } from "./capability.ts";
import { atomicWrite, ensureDir } from "./fsx.ts";
import { cmpVersion, platformKind, type PlatformKind } from "./native.ts";
import { isInside, realish, stateHome } from "./paths.ts";
import { now, redact } from "./util.ts";

export const LAUNCHER_ID = "esspi-local.esspi-launcher";
const MAX_VSIX = 5 * 1024 * 1024;
export const HEARTBEAT_FRESH_MS = 90_000;

// ------------------------------------------------------------------------------------------------------------------ the bundle
export interface Bundle { id: string; version: string; file: string; path: string; sha256: string; size: number }
export type BundleResult = { ok: true; bundle: Bundle } | { ok: false; why: string };

/** The bundled package of THIS plugin install, checked against its manifest. Anything unexpected is "not usable", never "trusted anyway". */
export function readBundle(pluginRoot: string = pluginRootOf()): BundleResult {
  const dir = join(pluginRoot, "launcher");
  let m: Record<string, unknown>;
  try { m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>; } catch { return { ok: false, why: "the plugin carries no launcher package (launcher/manifest.json is missing or unreadable)" }; }
  const { v, id, version, file, sha256, size } = m;
  if (v !== 1 || id !== LAUNCHER_ID) return { ok: false, why: "the launcher manifest is not the expected one" };
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return { ok: false, why: "the launcher manifest has no valid version" };
  if (file !== `esspi-launcher-${version}.vsix`) return { ok: false, why: "the launcher manifest names an unexpected file" };
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(size)) return { ok: false, why: "the launcher manifest has no valid checksum" };
  const path = join(dir, file);
  let bytes: Buffer;
  try { const st = statSync(path); if (!st.isFile() || st.size > MAX_VSIX) return { ok: false, why: "the bundled launcher package is not a regular file of a sane size" }; bytes = readFileSync(path); } catch { return { ok: false, why: "the bundled launcher package is missing" }; }
  if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== sha256) return { ok: false, why: "the bundled launcher package does not match its checksum; it was not installed" };
  return { ok: true, bundle: { id: LAUNCHER_ID, version, file, path, sha256, size: bytes.length } };
}
export const launcherBinding = (b: Bundle): string => `${b.id}@${b.version}#${b.sha256}`;

// ------------------------------------------------------------------------------------------------------------------ the developer's decision
const choiceFile = (): string => join(stateHome(), "launcher-install.json");
export function launcherDeclined(): boolean { try { return (JSON.parse(readFileSync(choiceFile(), "utf8")) as { declined?: unknown }).declined === true; } catch { return false; } }
export function setLauncherDeclined(declined: boolean): void { ensureDir(stateHome()); atomicWrite(choiceFile(), JSON.stringify({ v: 1, declined, at: now() })); }

/**
 * The id the developer types to approve a setup proposal. When the launcher is part of setup (a usable bundle, not declined) the package identity (id, version, sha-256) is mixed into
 * it: the SAME typed approval covers exactly this package, and a different package needs a new one. Without a launcher the id is the unchanged repository scope id.
 */
export function approvalIdFor(scopeId: string, o: { bundle?: BundleResult; declined?: boolean } = {}): string {
  const b = o.bundle ?? readBundle(); const declined = o.declined ?? launcherDeclined();
  if (!b.ok || declined) return scopeId;
  return createHash("sha256").update(`${scopeId}|launcher|${launcherBinding(b.bundle)}`).digest("hex").slice(0, 8);
}

// ------------------------------------------------------------------------------------------------------------------ VS Code
export type CodeKind = "local" | "remote-shim" | "windows-host" | "server-cli";
export interface CodeCli { path: string; kind: CodeKind }
const isExec = (p: string): boolean => { try { const st = statSync(p); return st.isFile() && (st.mode & 0o111) !== 0; } catch { return false; } };
const kindOf = (p: string): CodeKind => (p.startsWith("/mnt/") ? "windows-host" : p.includes("/remote-cli/") ? "remote-shim" : "local");

/** VS Code's `code`: the first on PATH, else the newest remote CLI VS Code left under ~/.vscode-server (a shell outside a VS Code window has no `code` on PATH). Absolute paths only. */
export function findCodeCli(o: { env?: NodeJS.ProcessEnv; home?: string } = {}): CodeCli | null {
  const env = o.env ?? process.env; const home = o.home ?? homedir();
  // ESSPI_LAUNCHER_CODE names the one `code` to use (an absolute path), or is empty for "none". It exists so that tests and unusual installs choose; it is read from the developer's own environment.
  if (env.ESSPI_LAUNCHER_CODE !== undefined) { const p = env.ESSPI_LAUNCHER_CODE.trim(); return p.startsWith("/") && isExec(p) ? { path: p, kind: kindOf(p) } : null; }
  for (const d of (env.PATH ?? "").split(":").filter((x) => x.startsWith("/"))) { const p = join(d, "code"); if (isExec(p)) return { path: p, kind: kindOf(p) }; }
  const found: Array<{ p: string; t: number }> = [];
  const bin = join(home, ".vscode-server", "bin"), servers = join(home, ".vscode-server", "cli", "servers");
  try { for (const c of readdirSync(bin)) { const p = join(bin, c, "bin", "remote-cli", "code"); if (isExec(p)) found.push({ p, t: statSync(p).mtimeMs }); } } catch { /* no such folder */ }
  try { for (const c of readdirSync(servers)) { const p = join(servers, c, "server", "bin", "remote-cli", "code"); if (isExec(p)) found.push({ p, t: statSync(p).mtimeMs }); } } catch { /* no such folder */ }
  found.sort((a, b) => b.t - a.t);
  return found[0] ? { path: found[0].p, kind: "remote-shim" } : null;
}

export interface RunResult { status: number | null; stdout: string; stderr: string }
/** `dropEnv`: environment variables the command must not see (the server's own command is run without the window's connection variable). */
export type Runner = (cmd: string, args: string[], timeoutMs: number, dropEnv?: string[]) => RunResult;
const realRunner: Runner = (cmd, args, timeoutMs, dropEnv) => {
  try { const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" }; for (const k of dropEnv ?? []) delete env[k]; const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], env, maxBuffer: 2 * 1024 * 1024 }); return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr || (r.error ? r.error.message : "") }; }
  catch (e) { return { status: null, stdout: "", stderr: (e as Error).message }; }
};
/** A runner that never throws: whatever goes wrong becomes a failed run, which every caller already handles. */
const safe = (run: Runner): Runner => (cmd, args, t, d) => { try { return run(cmd, args, t, d); } catch (e) { return { status: null, stdout: "", stderr: (e as Error).message }; } };
/** `publisher.name@version` lines of `code --list-extensions --show-versions`, as a map from lower-case id to version. */
export function parseExtensions(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of out.split("\n")) { const x = /^\s*([A-Za-z0-9][\w.-]*\.[\w.-]+)@(\d+\.\d+\.\d+)\s*$/.exec(line); if (x) m.set(x[1]!.toLowerCase(), x[2]!); }
  return m;
}

// ------------------------------------------------------------------------------------------------------------------ VS Code's connection, and the server's own command
export interface IpcStatus { state: "ok" | "unset" | "dir-missing" | "missing" | "not-socket" | "refused"; path: string | null; why: string }
const IPC_VAR = "VSCODE_IPC_HOOK_CLI";

/**
 * Can VS Code's remote `code` command reach its window from this shell? Judged WITHOUT running it: the connection file named by $VSCODE_IPC_HOOK_CLI must exist, be a socket and
 * accept a connection. `probe: false` skips the connection attempt (tests). Never throws.
 */
export function ipcStatus(o: { env?: NodeJS.ProcessEnv; probe?: boolean } = {}): IpcStatus {
  const env = o.env ?? process.env; const path = (env[IPC_VAR] ?? "").trim();
  if (!path) return { state: "unset", path: null, why: "this shell has no connection to a VS Code window (VSCODE_IPC_HOOK_CLI is not set: it was not started from a VS Code terminal, or the window was reloaded after it started)" };
  let st: ReturnType<typeof lstatSync>;
  try { st = lstatSync(path); } catch {
    const dir = dirname(path);
    return existsSync(dir)
      ? { state: "missing", path, why: `VS Code's connection file ${path} no longer exists (the VS Code window or its server was restarted after this terminal started)` }
      : { state: "dir-missing", path, why: `VS Code's connection file ${path} is gone because its folder ${dir} no longer exists (on WSL with systemd the system removes /run/user/<id> when no login session is left, while the VS Code server keeps running)` };
  }
  if (!st.isSocket()) return { state: "not-socket", path, why: `${path} is not a socket, so it cannot be VS Code's connection` };
  if (o.probe === false) return { state: "ok", path, why: "VS Code's connection file exists" };
  const script = "const n=require('net');const c=n.connect(process.argv[1]);c.on('connect',()=>{c.destroy();process.exit(0)});c.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),3000)";
  try {
    const r = spawnSync(process.execPath, ["-e", script, path], { timeout: 6000, stdio: "ignore" });
    if (r.status === 0) return { state: "ok", path, why: "VS Code's connection file accepts connections" };
  } catch { /* judged as refused below */ }
  return { state: "refused", path, why: `VS Code's connection file ${path} exists but nothing is listening on it (a stale file left by a VS Code process that is gone)` };
}
const IPC_FAILURE = /ENOENT|ECONNREFUSED|ECONNRESET|Unable to connect to VS Code server|Error in request/i;

/** VS Code Server's own command (`code-server`) that belongs to the same installation as a remote `code` command, or the reason there is none. */
export function serverCliFor(code: CodeCli, o: { home?: string } = {}): { ok: true; cli: CodeCli; commit: string } | { ok: false; why: string } {
  const home = o.home ?? homedir();
  if (code.kind !== "remote-shim") return { ok: false, why: `${code.path} is not VS Code's remote command, so the matching server command cannot be derived from it` };
  const m = /^(.*)\/bin\/remote-cli\/code$/.exec(code.path);
  if (!m) return { ok: false, why: `${code.path} does not sit in a VS Code Server folder` };
  let root: string, base: string;
  try { root = realpathSync(m[1]!); base = realpathSync(join(home, ".vscode-server")); } catch { return { ok: false, why: "the VS Code Server folder (~/.vscode-server) was not found" }; }
  if (!root.startsWith(base + "/")) return { ok: false, why: `${root} is not inside ${base}: ESSPI only uses the VS Code Server of this WSL/Linux account` };
  const server = join(root, "bin", "code-server");
  if (!isExec(server)) return { ok: false, why: `${server} is missing or not executable` };
  let commit = "";
  try { commit = String((JSON.parse(readFileSync(join(root, "product.json"), "utf8")) as { commit?: unknown }).commit ?? ""); } catch { /* checked below */ }
  const dirCommit = /^[0-9a-f]{40}$/.test(basename(root)) ? basename(root) : /(?:^|-)([0-9a-f]{40})$/.exec(basename(dirname(root)))?.[1] ?? "";
  if (!/^[0-9a-f]{40}$/.test(commit) || !dirCommit || commit !== dirCommit) return { ok: false, why: `${root} does not identify one VS Code build (its product.json commit and folder name disagree), so it is not trusted` };
  return { ok: true, cli: { path: server, kind: "server-cli" }, commit };
}

/** A VS Code Server build that is running now, as the process list shows it. */
export interface RunningBuild { commit: string; root: string; /** An extension host process of this build exists. */ extHost: boolean; /** A non-default extensions folder the build was started with, when its command line or environment says so. */ extensionsDir?: string; /** More than one different extensions folder was seen for this build. */ ambiguousDir?: boolean }

/**
 * Which VS Code Server builds are running for this account, read from the process list (/proc): a process whose program is that build's own `node`. Only processes of this user count; a shell
 * or an editor that merely mentions a build's folder does not. `procRoot` exists for tests. Never throws; an unreadable process list gives an empty answer (nothing is known to run).
 */
export function runningServerBuilds(o: { home?: string; procRoot?: string } = {}): RunningBuild[] {
  const home = o.home ?? homedir(); const proc = o.procRoot ?? "/proc"; const base = join(home, ".vscode-server");
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prog = new RegExp(`^(${esc}/(?:bin/([0-9a-f]{40})|cli/servers/[A-Za-z]+-([0-9a-f]{40})/server))/node$`);
  const me = typeof process.getuid === "function" ? process.getuid() : -1;
  const out = new Map<string, RunningBuild>();
  let pids: string[] = []; try { pids = readdirSync(proc).filter((d) => /^\d+$/.test(d)); } catch { return []; }
  for (const pid of pids) {
    try {
      if (me >= 0 && statSync(join(proc, pid)).uid !== me) continue;
      const args = readFileSync(join(proc, pid, "cmdline"), "utf8").split("\0").filter(Boolean);
      const m = prog.exec(args[0] ?? ""); if (!m) continue;
      const commit = (m[2] ?? m[3])!; const cur = out.get(commit) ?? { commit, root: m[1]!, extHost: false };
      if (args.includes("--type=extensionHost")) cur.extHost = true;
      let dir: string | undefined;
      for (let i = 1; i < args.length; i++) {
        const a = args[i]!; const eq = /^--(extensions-dir|server-data-dir)=(.+)$/.exec(a);
        const name = eq ? eq[1]! : /^--(extensions-dir|server-data-dir)$/.test(a) ? a.slice(2) : ""; const val = eq ? eq[2]! : name ? args[i + 1] : undefined;
        if (name && val) dir = name === "extensions-dir" ? val : join(val, "extensions");
      }
      if (!dir) { try { const env = readFileSync(join(proc, pid, "environ"), "utf8").split("\0").find((e) => e.startsWith("VSCODE_AGENT_FOLDER=")); if (env && env.length > 20) dir = join(env.slice(20), "extensions"); } catch { /* the environment is private to some processes */ } }
      if (dir && dir !== join(base, "extensions")) { if (cur.extensionsDir && cur.extensionsDir !== dir) cur.ambiguousDir = true; else cur.extensionsDir = dir; }
      out.set(commit, cur);
    } catch { /* a process that ended while the list was read */ }
  }
  return [...out.values()];
}

export type ServerChoice = { ok: true; cli: CodeCli; commit: string; running: boolean; extHost: boolean; extensionsDir?: string; note: string } | { ok: false; why: string };

/** The one VS Code Server build this shell belongs to, as its own environment names it (a VS Code terminal carries its build's folders in PATH and in the VSCODE_* variables); null when none or several. */
export function ownBuildOf(o: { env?: NodeJS.ProcessEnv; home?: string } = {}): string | null {
  const env = o.env ?? process.env; const base = join(o.home ?? homedir(), ".vscode-server");
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${esc}/(?:bin/([0-9a-f]{40})|cli/servers/[A-Za-z]+-([0-9a-f]{40})/server)/`, "g");
  const found = new Set<string>();
  for (const v of Object.values(env)) if (typeof v === "string") for (const m of v.matchAll(re)) found.add((m[1] ?? m[2])!);
  return found.size === 1 ? [...found][0]! : null;
}

/**
 * The VS Code Server command to use when the window's connection is unusable, and PROOF that it belongs to the right build. The server's command alone is not enough: an update leaves
 * older builds on disk, and installing through an older build would put the extension where the running window does not look. So the build must be one that is RUNNING now (its node
 * process and extension host are in the process list). When the newest remote command on disk is not a running build, the only running build is used if it passes the same checks. When
 * several builds run (several windows), this shell's own build (named by its environment) decides; without it, or when nothing can be verified, nothing is installed automatically and the
 * manual steps remain. The extensions folder the running build was started with is used instead of the default.
 */
export function chooseServer(code: CodeCli, o: { home?: string; procRoot?: string; env?: NodeJS.ProcessEnv } = {}): ServerChoice {
  const sv = serverCliFor(code, o);
  if (!sv.ok) return sv;                                  // the remote command must itself sit in this account's VS Code Server folder: a command from anywhere else is never swapped for another build
  const running = runningServerBuilds(o);
  const mine = ownBuildOf(o);
  const fin = (s: Extract<ReturnType<typeof serverCliFor>, { ok: true }>, b: RunningBuild | undefined, note: string): ServerChoice => b?.ambiguousDir
    ? { ok: false, why: `the running VS Code Server build ${b.commit.slice(0, 8)} was started with more than one extensions folder, so ESSPI cannot tell which one the window reads` }
    : { ok: true, cli: s.cli, commit: s.commit, running: !!b, extHost: !!b?.extHost, ...(b?.extensionsDir ? { extensionsDir: b.extensionsDir } : {}), note };
  const viaBuild = (b: RunningBuild, why: string): ServerChoice => {
    if (sv.commit === b.commit) return fin(sv, b, `VS Code Server build ${b.commit.slice(0, 8)} ${why}${b.extHost ? " (its extension host is running)" : ""}`);
    const alt = serverCliFor({ path: join(b.root, "bin", "remote-cli", "code"), kind: "remote-shim" }, o);
    if (!alt.ok) return { ok: false, why: `the running VS Code Server build ${b.commit.slice(0, 8)} has no usable command of its own (${alt.why}); the newest command on disk belongs to build ${sv.commit.slice(0, 8)}, which is a different build` };
    return fin(alt, b, `VS Code Server build ${b.commit.slice(0, 8)} ${why}; the newest command on disk (build ${sv.commit.slice(0, 8)}) is a different build and was not used${b.extHost ? " (its extension host is running)" : ""}`);
  };
  if (!running.length) {
    if (mine && sv.commit !== mine) return { ok: false, why: `this terminal belongs to VS Code Server build ${mine.slice(0, 8)} but the newest command on disk is build ${sv.commit.slice(0, 8)} and no server is running to say which is current` };
    return fin(sv, undefined, `no VS Code window is running its server right now; the install goes to build ${sv.commit.slice(0, 8)}, the newest one on disk, and takes effect when VS Code starts`);
  }
  if (mine) {
    const b = running.find((x) => x.commit === mine);
    if (!b) return { ok: false, why: `this terminal belongs to VS Code Server build ${mine.slice(0, 8)}, which is not running (running: ${running.map((x) => x.commit.slice(0, 8)).join(", ")}); the window was updated or restarted after this terminal started` };
    return viaBuild(b, running.length > 1 ? "is the one this terminal belongs to (several builds are running)" : "is the running one");
  }
  if (running.length > 1) return { ok: false, why: `${running.length} VS Code Server builds are running (${running.map((b) => b.commit.slice(0, 8)).join(", ")}) and ESSPI cannot tell which one this window uses; the newest command on disk (build ${sv.commit.slice(0, 8)}) is not guaranteed to be the right one` };
  return viaBuild(running[0]!, "is the running one");
}

// ------------------------------------------------------------------------------------------------------------------ assessment
export type LauncherAction = "install" | "update" | "none" | "keep-newer" | "manual" | "declined" | "bundle-invalid";
export interface Activation { state: "active" | "not-running" | "stale" | "older-version" | "other-workspace"; why: string }
export interface LauncherAssessment {
  action: LauncherAction; bundle?: Bundle; code: CodeCli | null; platform: PlatformKind;
  connection: "ok" | "unavailable" | "not-checked"; installed: string | null;
  /** Which command answered: VS Code's remote `code` ("cli") or, when the window's connection was unusable, the matching server's own command ("server-cli"). */
  via?: "cli" | "server-cli";
  /** For "server-cli": which VS Code Server build the command belongs to and how it was verified (running now? its extension host? a non-default extensions folder). */
  build?: { commit: string; running: boolean; extHost: boolean; extensionsDir?: string; note: string };
  /** The state of the window connection ($VSCODE_IPC_HOOK_CLI) when it was checked. */
  ipc?: IpcStatus;
  /** One plain sentence: why this action (or why nothing can be done automatically). */
  reason: string;
  /** What the developer can do by hand when ESSPI cannot (or must not) do it. */
  manual: string[];
  activation: Activation;
}
export interface AssessOpts { ipc?: IpcStatus; bundle?: BundleResult; declined?: boolean; code?: CodeCli | null; run?: Runner; platform?: PlatformKind; env?: NodeJS.ProcessEnv; home?: string; nowMs?: number; heartbeat?: string; /** The process list (tests). */ procRoot?: string }

/** Is the extension RUNNING for this repository? Judged from its own heartbeat only. `expect` is the version that should be running. */
export function activationOf(repoRoot: string, expect: string | null, o: { nowMs?: number; heartbeat?: string } = {}): Activation {
  let hb: { version?: unknown; at?: unknown; workspaces?: unknown };
  try { hb = JSON.parse(o.heartbeat ?? readFileSync(join(stateHome(), "launcher-heartbeat.json"), "utf8")) as typeof hb; } catch { return { state: "not-running", why: "the launcher has not reported from any VS Code window (no heartbeat)" }; }
  const at = typeof hb.at === "string" ? Date.parse(hb.at) : NaN; const age = (o.nowMs ?? Date.now()) - at;
  if (!Number.isFinite(at) || age > HEARTBEAT_FRESH_MS || age < -HEARTBEAT_FRESH_MS) return { state: "stale", why: "the last heartbeat is more than 90 seconds old: no VS Code window is running the launcher right now" };
  const version = typeof hb.version === "string" ? hb.version : "";
  if (expect && cmpVersion(version || "0.0.0", expect) < 0) return { state: "older-version", why: `a window is running launcher ${version || "unknown"}, older than ${expect}: reload the window (Developer: Reload Window)` };
  const folders = Array.isArray(hb.workspaces) ? hb.workspaces.filter((w): w is string => typeof w === "string") : [];
  const root = realish(repoRoot);
  if (!folders.some((f) => { const r = realish(f); return r === root || isInside(root, r) || isInside(r, root); })) return { state: "other-workspace", why: "the running launcher belongs to a VS Code window that does not have this repository open" };
  return { state: "active", why: `launcher ${version} is running in a window that has this repository open` };
}

/** What the developer can do by hand. Always works without ESSPI: VS Code's own "Install from VSIX". Never asks ESSPI (or the developer) to change systemd, linger, WSL or administrator settings unless the developer chooses to. */
const MANUAL_BASE = (b: Bundle, x: { server?: string; ipc?: IpcStatus } = {}): string[] => {
  const L = [`From VS Code itself (works even when the terminal command does not): Extensions view, the "..." menu, "Install from VSIX...", choose ${b.path}; then run Developer: Reload Window.`];
  if (x.server) L.push(`Or from a WSL terminal:  ${x.server} --install-extension ${b.path}   (VS Code Server's own command; it needs no window connection), then Developer: Reload Window.`);
  else L.push(`Or from a terminal INSIDE VS Code (connected to this WSL folder, so \`code\` is the remote command):  code --install-extension ${b.path}`);
  if (x.ipc && x.ipc.state !== "ok") {
    L.push(`Why the terminal command fails: ${x.ipc.why}.`);
    L.push("To repair the connection (your choice; ESSPI never does this for you): reload does not help while the folder is missing. Either make the login session persistent (an administrator runs: sudo loginctl enable-linger <your user>, then Developer: Reload Window), or restart WSL from Windows (wsl --shutdown, which closes every VS Code window) and reopen the folder.");
  }
  L.push("Without the launcher, workers are started by hand: esspi ticket launch T<n> --manual");
  return L;
};

/** `--extensions-dir <folder>` for a build that was started with a non-default one (the install must land where the window reads). */
const dirArgs = (c: { extensionsDir?: string }): string[] => (c.extensionsDir ? ["--extensions-dir", c.extensionsDir] : []);

export function assessLauncher(repoRoot: string, o: AssessOpts = {}): LauncherAssessment {
  const platform = o.platform ?? platformKind();
  const none = { code: null, connection: "not-checked" as const, installed: null, manual: [] as string[] };
  const b = o.bundle ?? readBundle();
  if (!b.ok) return { action: "bundle-invalid", platform, ...none, reason: b.why, activation: activationOf(repoRoot, null, o) };
  const bundle = b.bundle; const act = (v: string | null): Activation => activationOf(repoRoot, v, o);
  if (o.declined ?? launcherDeclined()) return { action: "declined", bundle, platform, ...none, reason: "you declined the launcher (--without-launcher); workers are started by hand. Change your mind: esspi setup-check --with-launcher", manual: MANUAL_BASE(bundle), activation: act(null) };
  if (platform !== "linux" && platform !== "wsl2") return { action: "manual", bundle, platform, ...none, reason: `collaborative tickets run on Linux and WSL 2 only (this is ${platform}); independent teams are not affected`, activation: act(null) };
  const code = o.code === undefined ? findCodeCli({ env: o.env, home: o.home }) : o.code;
  if (!code) return { action: "manual", bundle, platform, ...none, reason: "the VS Code command (code) was not found. Open this repository in VS Code (Remote-WSL on Windows) and run setup from VS Code's own terminal", manual: MANUAL_BASE(bundle), activation: act(null) };
  if (code.kind === "windows-host") return { action: "manual", bundle, platform, ...none, code, reason: `${code.path} is VS Code on the Windows side; the launcher must be installed in WSL (it runs where your repository and ESSPI live). ESSPI will not use it`, manual: MANUAL_BASE(bundle), activation: act(null) };
  const run = safe(o.run ?? realRunner);
  const LIST = ["--list-extensions", "--show-versions"];
  // 1. Is the window connection usable? Judged first, so a connection that is known to be gone is not even tried.
  const ipc = o.ipc ?? (code.kind === "remote-shim" && !o.run ? ipcStatus({ env: o.env }) : undefined);      // a caller that supplies its own runner owns the answer: the check guards the real command
  let cli: CodeCli = code; let via: "cli" | "server-cli" = "cli"; let r: RunResult; let build: LauncherAssessment["build"];
  if (ipc && ipc.state !== "ok") r = { status: null, stdout: "", stderr: ipc.why };
  else r = run(code.path, LIST, 30_000);
  // 2. The connection is unusable (or the command failed like that): the server's own command of the build that is RUNNING does the same job without it.
  let fallbackWhy = "";
  const choice = code.kind === "remote-shim" ? chooseServer(code, { home: o.home, procRoot: o.procRoot, env: o.env }) : null;
  if (r.status !== 0 && choice && (ipc?.state !== "ok" || IPC_FAILURE.test(r.stderr + r.stdout))) {
    if (!choice.ok) fallbackWhy = choice.why;
    else {
      const r2 = run(choice.cli.path, [...LIST, ...dirArgs(choice)], 60_000, [IPC_VAR]);
      if (r2.status === 0) { r = r2; cli = choice.cli; via = "server-cli"; build = { commit: choice.commit, running: choice.running, extHost: choice.extHost, extensionsDir: choice.extensionsDir, note: choice.note }; }
      else fallbackWhy = `the server's own command ${choice.cli.path} also failed (${redact((r2.stderr || r2.stdout || "no output").trim().split("\n")[0] ?? "").slice(0, 120)})`;
    }
  }
  const server = choice && choice.ok ? choice.cli.path : undefined;
  const manual = MANUAL_BASE(bundle, { server, ipc });
  if (r.status !== 0) {
    const first = redact((r.stderr || "no output").trim().split("\n")[0] ?? "").slice(0, 160);
    const why = ipc && ipc.state !== "ok" ? `VS Code could not be reached: ${ipc.why}${fallbackWhy ? `; the server's own command could not be used either (${fallbackWhy})` : ""}` : `VS Code did not answer (${first})${fallbackWhy ? `; ${fallbackWhy}` : ""}. Run setup from a terminal inside the VS Code window of this repository, or install by hand`;
    return { action: "manual", bundle, platform, code, connection: "unavailable", installed: null, ipc, reason: why, manual, activation: act(null) };
  }
  const installed = parseExtensions(r.stdout).get(LAUNCHER_ID) ?? null;
  const base = { bundle, platform, code: cli, via, build, ipc, connection: "ok" as const, installed, manual, activation: act(installed) };
  if (!installed) return { ...base, action: "install", reason: `the launcher is not installed; ${bundle.version} would be installed from the plugin` };
  const c = cmpVersion(installed, bundle.version);
  if (c < 0) return { ...base, action: "update", reason: `launcher ${installed} is installed; ${bundle.version} would replace it` };
  if (c === 0) return { ...base, action: "none", reason: `launcher ${installed} is installed (the bundled version)` };
  return { ...base, action: "keep-newer", reason: `launcher ${installed} is installed, newer than the bundled ${bundle.version}; it is never downgraded` };
}

// ------------------------------------------------------------------------------------------------------------------ install
export interface InstallOutcome { attempted: boolean; ok: boolean; installed: string | null; reloadNeeded: boolean; text: string }

/** Install the bundled package IF the assessment says so. Never throws; re-checks the package right before using it; verifies afterwards by listing again. */
export function installLauncher(a: LauncherAssessment, o: { run?: Runner; bundle?: BundleResult } = {}): InstallOutcome {
  if (a.action !== "install" && a.action !== "update") return { attempted: false, ok: a.action === "none" || a.action === "keep-newer", installed: a.installed, reloadNeeded: false, text: "" };
  const run = safe(o.run ?? realRunner); const fail = (text: string): InstallOutcome => ({ attempted: true, ok: false, installed: a.installed, reloadNeeded: false, text: `${text} Workers can still be started by hand (esspi ticket launch T<n> --manual); independent teams are not affected.` });
  const again = o.bundle ?? readBundle();
  if (!again.ok || !a.bundle || !a.code) return fail(`The launcher was NOT installed: ${again.ok ? "the VS Code command is not available" : again.why}.`);
  if (launcherBinding(again.bundle) !== launcherBinding(a.bundle)) return fail("The launcher was NOT installed: the bundled package changed since it was proposed, so what you approved is not what is there now. Run setup again.");
  const drop = a.code.kind === "server-cli" ? [IPC_VAR] : undefined;        // the server's own command is run without the window connection variable
  const dir = a.code.kind === "server-cli" ? dirArgs(a.build ?? {}) : [];  // and into the extensions folder the running build reads
  const r = run(a.code.path, ["--install-extension", again.bundle.path, ...dir], 180_000, drop);
  if (r.status !== 0) return fail(`The launcher was NOT installed: VS Code refused (${redact((r.stderr || r.stdout || "no output").trim().split("\n").slice(-2).join(" ")).slice(0, 220)}).`);
  const after = run(a.code.path, ["--list-extensions", "--show-versions", ...dir], 30_000, drop);
  const v = after.status === 0 ? parseExtensions(after.stdout).get(LAUNCHER_ID) ?? null : null;
  if (v !== again.bundle.version) return fail(`VS Code accepted the install but ${v ? `lists ${v}, not ${again.bundle.version}` : "does not list the launcher afterwards"}, so ESSPI does not call it installed.`);
  return { attempted: true, ok: true, installed: v, reloadNeeded: true, text: `Installed ESSPI Launcher ${v} (sha256 ${again.bundle.sha256.slice(0, 12)}…) into VS Code from the plugin. It is INSTALLED but not yet ACTIVATED: run Developer: Reload Window in VS Code, then check with esspi setup-check.${a.code.kind === "server-cli" ? ` (VS Code's window connection was unusable, so the install went through VS Code Server's own command${a.build ? `: ${a.build.note}` : ""}; the window learns about the new extension at the reload. ESSPI did not query the window's extension host itself: the heartbeat after the reload is what proves it is running.)` : ""}` };
}

export interface ApprovedInstall { assessment: LauncherAssessment; outcome: InstallOutcome; text: string }

/**
 * The install that follows a typed approval. `approvedId` is the id the developer typed; it is installed ONLY if that id still names exactly the package that is bundled right now
 * (id@version#sha256 mixed into the id), so a plugin update between "approve" and "install" never installs something nobody approved. Never throws.
 */
export function installApproved(repoRoot: string, repoScopeId: string, approvedId: string, o: AssessOpts = {}): ApprovedInstall {
  let a: LauncherAssessment;
  try { a = assessLauncher(repoRoot, o); } catch (e) { return { assessment: { action: "manual", code: null, platform: platformKind(), connection: "not-checked", installed: null, reason: `the launcher could not be assessed (${redact((e as Error).message).slice(0, 120)})`, manual: [], activation: { state: "not-running", why: "unknown" } }, outcome: { attempted: false, ok: false, installed: null, reloadNeeded: false, text: "" }, text: "ESSPI Launcher: not installed (it could not be assessed). Start workers by hand: esspi ticket launch T<n> --manual" }; }
  const fresh = readBundle();
  const bound = a.bundle && fresh.ok && launcherBinding(fresh.bundle) === launcherBinding(a.bundle) && approvalIdFor(repoScopeId, { bundle: fresh, declined: false }) === approvedId;
  if ((a.action === "install" || a.action === "update") && !bound) {
    const text = `ESSPI Launcher: NOT installed. The package bundled now is not the one your approval ${approvedId} named (the plugin changed since). Run /esspi-ai-dev:setup again and approve what it shows.`;
    return { assessment: a, outcome: { attempted: false, ok: false, installed: a.installed, reloadNeeded: false, text }, text };
  }
  const outcome = installLauncher(a, { run: o.run });
  if (outcome.attempted && !outcome.ok) outcome.text += ` To try again, type /esspi-ai-dev:setup approve ${approvedId} (nothing is left half-installed, and setup is not blocked meanwhile).`;
  const act = a.action === "install" || a.action === "update" ? outcome.text : `ESSPI Launcher: ${a.reason}.${a.action === "manual" || a.action === "bundle-invalid" || a.action === "declined" ? ` ${a.manual.join(" ")}` : ""}`;
  return { assessment: a, outcome, text: act };
}

/**
 * What `esspi setup-check --apply` does about the launcher once everything else was saved. Nothing to do (already current, newer, declined, no VS Code) answers "". A pending
 * install or update happens ONLY when the typed request that was just used named exactly this package (`hash:<id>`); otherwise the developer is told which request to type.
 * No pull request, no commit and no repository file is involved: the only effect is VS Code's own `code --install-extension`.
 */
export function launcherApplyText(repoRoot: string, a: LauncherAssessment, ids: { id: string; repoId: string }, usedFlags: string[], o: AssessOpts = {}): string {
  if (a.action !== "install" && a.action !== "update") return "";
  if (ids.id && usedFlags.includes(`hash:${ids.id}`)) return installApproved(repoRoot, ids.repoId, ids.id, o).text;
  return `ESSPI Launcher ${a.bundle?.version ?? ""} NOT installed: it needs your approval naming this exact package. Type:  /esspi-ai-dev:setup approve ${ids.id}   (decline: esspi setup-check --without-launcher). Everything else above was saved; independent teams are not affected.`;
}

// ------------------------------------------------------------------------------------------------------------------ words
const ACTIVATION_WORDS: Record<Activation["state"], string> = { active: "ACTIVATED", "not-running": "not activated", stale: "not activated", "older-version": "older version running", "other-workspace": "running for another workspace" };
/** The launcher section of `esspi setup-check`. `approvalId` is the typed id (it already covers the package). `repoNeedsApproval`: the same id also approves repository changes. */
export function formatLauncher(a: LauncherAssessment, approvalId: string, o: { repoNeedsApproval?: boolean } = {}): string[] {
  const L: string[] = [];
  const pkg = a.bundle ? `bundled ${a.bundle.version} (sha256 ${a.bundle.sha256.slice(0, 12)}…)` : "no usable bundle";
  const ready = (a.action === "none" || a.action === "keep-newer") && a.activation.state === "active";
  L.push(`ESSPI Launcher (opens worker terminals in VS Code): ${ready ? "READY" : a.action === "install" || a.action === "update" ? "Awaiting Developer Approval" : a.action === "none" || a.action === "keep-newer" ? "INSTALLED, " + ACTIVATION_WORDS[a.activation.state].toUpperCase() : a.action === "declined" ? "DECLINED (manual launching)" : "MANUAL LAUNCHING"}`);
  L.push(`  ${pkg}; installed: ${a.installed ?? "no"}; ${a.reason}`);
  if (a.code) L.push(`  VS Code command: ${a.code.path} (${a.code.kind === "remote-shim" ? "the remote CLI of this window" : a.code.kind === "server-cli" ? "VS Code Server's own command, used because this terminal's window connection is not usable" : a.code.kind === "local" ? "this machine's VS Code" : "Windows side"})`);
  if (a.ipc && a.ipc.state !== "ok") L.push(`  VS Code window connection: ${a.ipc.why}`);
  if (a.build) L.push(`  VS Code Server build: ${a.build.commit.slice(0, 8)}, ${a.build.running ? "running now" : "not running"}${a.build.running ? `, extension host ${a.build.extHost ? "running" : "not seen"}` : ""}${a.build.extensionsDir ? `, extensions folder ${a.build.extensionsDir}` : ""}. ${a.build.note}`);
  L.push(`  Installed: ${a.installed ? `yes (${a.installed})` : "no"}; Activated: ${a.activation.state === "active" ? "yes" : `no (${ACTIVATION_WORDS[a.activation.state]})`}; Ready to open worker terminals: ${ready ? "yes" : "no"}`);
  if (a.action === "none" || a.action === "keep-newer") L.push(`  Activation: ${ACTIVATION_WORDS[a.activation.state]}: ${a.activation.why}`);
  if (a.action === "install" || a.action === "update") {
    L.push(`  Proposed${o.repoNeedsApproval ? " (in the same approval as the setup changes above)" : ""}: ${a.action} ESSPI Launcher ${a.bundle!.version} with  code --install-extension <the bundled file>.  No download, no VS Code or Claude Code setting is changed, an equal or newer version is never replaced, and it is never installed without your approval.`);
    L.push(`  To approve exactly this package, type:  /esspi-ai-dev:setup approve ${approvalId}      Decline: esspi setup-check --without-launcher`);
  }
  if (a.action === "manual" || a.action === "bundle-invalid") for (const m of a.manual) L.push(`  ${m}`);
  return L;
}
