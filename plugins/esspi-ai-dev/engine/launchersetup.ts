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
//   * a developer can decline (`--without-launcher`): a decision kept in ESSPI's state home, so it is asked once. Failure of any step never throws into setup: manual launching
//     (`esspi ticket launch T<n> --manual`) keeps working, and independent teams never involve this module.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
export type CodeKind = "local" | "remote-shim" | "windows-host";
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
export type Runner = (cmd: string, args: string[], timeoutMs: number) => RunResult;
const realRunner: Runner = (cmd, args, timeoutMs) => {
  try { const r = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" }, maxBuffer: 2 * 1024 * 1024 }); return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr || (r.error ? r.error.message : "") }; }
  catch (e) { return { status: null, stdout: "", stderr: (e as Error).message }; }
};
/** A runner that never throws: whatever goes wrong becomes a failed run, which every caller already handles. */
const safe = (run: Runner): Runner => (cmd, args, t) => { try { return run(cmd, args, t); } catch (e) { return { status: null, stdout: "", stderr: (e as Error).message }; } };
/** `publisher.name@version` lines of `code --list-extensions --show-versions`, as a map from lower-case id to version. */
export function parseExtensions(out: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of out.split("\n")) { const x = /^\s*([A-Za-z0-9][\w.-]*\.[\w.-]+)@(\d+\.\d+\.\d+)\s*$/.exec(line); if (x) m.set(x[1]!.toLowerCase(), x[2]!); }
  return m;
}

// ------------------------------------------------------------------------------------------------------------------ assessment
export type LauncherAction = "install" | "update" | "none" | "keep-newer" | "manual" | "declined" | "bundle-invalid";
export interface Activation { state: "active" | "not-running" | "stale" | "older-version" | "other-workspace"; why: string }
export interface LauncherAssessment {
  action: LauncherAction; bundle?: Bundle; code: CodeCli | null; platform: PlatformKind;
  connection: "ok" | "unavailable" | "not-checked"; installed: string | null;
  /** One plain sentence: why this action (or why nothing can be done automatically). */
  reason: string;
  /** What the developer can do by hand when ESSPI cannot (or must not) do it. */
  manual: string[];
  activation: Activation;
}
export interface AssessOpts { bundle?: BundleResult; declined?: boolean; code?: CodeCli | null; run?: Runner; platform?: PlatformKind; env?: NodeJS.ProcessEnv; home?: string; nowMs?: number; heartbeat?: string }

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

const MANUAL_BASE = (b: Bundle): string[] => [
  `Install by hand from a terminal INSIDE VS Code (connected to this WSL folder, so \`code\` is the remote CLI):  code --install-extension ${b.path}`,
  "Then run Developer: Reload Window. Without the launcher, workers are started by hand: esspi ticket launch T<n> --manual",
];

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
  const r = run(code.path, ["--list-extensions", "--show-versions"], 30_000);
  if (r.status !== 0) return { action: "manual", bundle, platform, code, connection: "unavailable", installed: null, reason: `VS Code did not answer (${redact((r.stderr || "no output").trim().split("\n")[0] ?? "").slice(0, 160)}). A shell outside a VS Code window cannot reach VS Code: run setup from a terminal inside the VS Code window of this repository`, manual: MANUAL_BASE(bundle), activation: act(null) };
  const installed = parseExtensions(r.stdout).get(LAUNCHER_ID) ?? null;
  const base = { bundle, platform, code, connection: "ok" as const, installed, manual: MANUAL_BASE(bundle), activation: act(installed) };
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
  const r = run(a.code.path, ["--install-extension", again.bundle.path], 180_000);
  if (r.status !== 0) return fail(`The launcher was NOT installed: VS Code refused (${redact((r.stderr || r.stdout || "no output").trim().split("\n").slice(-2).join(" ")).slice(0, 220)}).`);
  const after = run(a.code.path, ["--list-extensions", "--show-versions"], 30_000);
  const v = after.status === 0 ? parseExtensions(after.stdout).get(LAUNCHER_ID) ?? null : null;
  if (v !== again.bundle.version) return fail(`VS Code accepted the install but ${v ? `lists ${v}, not ${again.bundle.version}` : "does not list the launcher afterwards"}, so ESSPI does not call it installed.`);
  return { attempted: true, ok: true, installed: v, reloadNeeded: true, text: `Installed ESSPI Launcher ${v} (sha256 ${again.bundle.sha256.slice(0, 12)}…) into VS Code from the plugin. It is INSTALLED but not yet ACTIVATED: run Developer: Reload Window in VS Code, then check with esspi setup-check.` };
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
  if (a.code) L.push(`  VS Code command: ${a.code.path} (${a.code.kind === "remote-shim" ? "the remote CLI of this window" : a.code.kind === "local" ? "this machine's VS Code" : "Windows side"})`);
  if (a.action === "none" || a.action === "keep-newer") L.push(`  Activation: ${ACTIVATION_WORDS[a.activation.state]}: ${a.activation.why}`);
  if (a.action === "install" || a.action === "update") {
    L.push(`  Proposed${o.repoNeedsApproval ? " (in the same approval as the setup changes above)" : ""}: ${a.action} ESSPI Launcher ${a.bundle!.version} with  code --install-extension <the bundled file>.  No download, no VS Code or Claude Code setting is changed, an equal or newer version is never replaced, and it is never installed without your approval.`);
    L.push(`  To approve exactly this package, type:  /esspi-ai-dev:setup approve ${approvalId}      Decline: esspi setup-check --without-launcher`);
  }
  if (a.action === "manual" || a.action === "bundle-invalid") for (const m of a.manual) L.push(`  ${m}`);
  return L;
}
