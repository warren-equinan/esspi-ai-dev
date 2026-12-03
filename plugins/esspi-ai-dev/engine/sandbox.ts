// Sandbox readiness (read-only) and the fail-closed rule.
//
// ESSPI NEVER installs software and NEVER edits Claude Code settings. This module only INSPECTS: are bubblewrap and socat present, can the kernel create
// unprivileged user namespaces, and what do the (user / project / local) Claude Code settings files say about the sandbox. When the developer has marked the
// sandbox as REQUIRED for a repository (`esspi sandbox require`, stored in ESSPI's own config), ESSPI refuses to start work that would run unconfined and says
// exactly what is missing; it never quietly continues unrestricted.
//
// Claude Code's own fail-closed switch is `sandbox.failIfUnavailable: true` (verified in its docs); ESSPI additionally requires `allowUnsandboxedCommands: false`
// so a command cannot simply ask to run outside the sandbox.
import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { withLock, ensureDir, readJson, writeJson } from "./fsx.ts";
import type { RepoCtx } from "./paths.ts";
import type { Store } from "./state.ts";
import { credentialPaths } from "./protect.ts";
import { isInside } from "./paths.ts";
import { EsspiError, run } from "./util.ts";

// ESSPI_SANDBOX_PATH (tests only) replaces PATH for locating bwrap/socat so tests do not depend on what is installed here.
const which = (name: string, searchPath = process.env.ESSPI_SANDBOX_PATH ?? process.env.PATH ?? ""): string | undefined => {
  for (const d of searchPath.split(delimiter)) { const p = join(d, name); try { accessSync(p, constants.X_OK); return p; } catch { /* next */ } }
  return undefined;
};

export interface SandboxSettings { enabled?: boolean; failIfUnavailable?: boolean; allowUnsandboxedCommands?: boolean; excludedCommands?: string[]; sources: string[] }
export interface SandboxStatus {
  os: { id: string; name: string; like: string[] }; wsl: "wsl2" | "wsl1" | "no";
  bwrap: { path?: string; version?: string; works?: boolean }; socat: { path?: string };
  userns: boolean; apparmorRestricted: boolean;
  settings: SandboxSettings; required: boolean;
  toolsReady: boolean; configured: boolean; ready: boolean; missing: string[];
}

function osRelease(): SandboxStatus["os"] {
  const f = existsSync("/etc/os-release") ? readFileSync("/etc/os-release", "utf8") : "";
  const g = (k: string): string => new RegExp(`^${k}=(.*)$`, "m").exec(f)?.[1]?.replace(/^"|"$/g, "") ?? "";
  return { id: g("ID") || process.platform, name: g("PRETTY_NAME") || process.platform, like: g("ID_LIKE").split(" ").filter(Boolean) };
}

/** Effective sandbox settings: later files override earlier ones (user -> project -> local), as in Claude Code. Managed settings are not read here. */
export function readSandboxSettings(ctx: RepoCtx): SandboxSettings {
  const files = [join(homedir(), ".claude", "settings.json"), join(ctx.repoRoot, ".claude", "settings.json"), join(ctx.repoRoot, ".claude", "settings.local.json")];
  const out: SandboxSettings = { sources: [] };
  for (const f of files) {
    if (!existsSync(f)) continue;
    let sb: Partial<SandboxSettings> | undefined;
    try { sb = (JSON.parse(readFileSync(f, "utf8")) as { sandbox?: Partial<SandboxSettings> }).sandbox; } catch { continue; }
    if (!sb) continue;
    out.sources.push(f);
    for (const k of ["enabled", "failIfUnavailable", "allowUnsandboxedCommands"] as const) if (typeof sb[k] === "boolean") out[k] = sb[k];
    if (Array.isArray(sb.excludedCommands)) out.excludedCommands = sb.excludedCommands;
  }
  return out;
}

export function sandboxStatus(ctx: RepoCtx, required = false): SandboxStatus {
  const os = osRelease();
  const uname = run("uname", ["-r"]).out;
  const wsl: SandboxStatus["wsl"] = /microsoft/i.test(uname) ? (/WSL2/i.test(uname) ? "wsl2" : "wsl1") : "no";
  const bw = which("bwrap"); const sc = which("socat");
  const bwrap: SandboxStatus["bwrap"] = { path: bw };
  if (bw) { bwrap.version = run(bw, ["--version"]).out.trim(); bwrap.works = run(bw, ["--ro-bind", "/", "/", "--dev", "/dev", "true"]).code === 0; }   // a harmless no-op sandbox: proves bwrap can really start here
  const userns = process.env.ESSPI_ASSUME_USERNS ? process.env.ESSPI_ASSUME_USERNS === "1" : run("unshare", ["-Ur", "true"]).code === 0;   // env override is for tests only
  const apparmorRestricted = (existsSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") ? readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() : "0") === "1";
  const settings = readSandboxSettings(ctx);
  const missing: string[] = [];
  if (wsl === "wsl1") missing.push("this is WSL1; the sandbox needs WSL2");
  if (!bw) missing.push("bubblewrap (bwrap) is not installed");
  else if (!bwrap.works) missing.push("bubblewrap is installed but cannot start here (user namespaces restricted?)");
  if (!sc) missing.push("socat is not installed");
  if (!userns) missing.push("unprivileged user namespaces are not available");
  if (apparmorRestricted) missing.push("AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1)");
  // The binary that runs UNCONFINED must come from a place agents cannot write, and PATH must not let a relative entry shadow it.
  const realPath = process.env.PATH ?? "";
  if (realPath.split(delimiter).some((d) => d === "" || d === "." || !d.startsWith("/"))) missing.push("PATH contains an empty or relative entry (a program in the current folder could shadow 'esspi')");
  const ep = which("esspi", realPath);
  if (ep) {
    const real = realpathSync(ep);
    const writable = [ctx.repoRoot, process.env.TMPDIR ?? tmpdir()].find((w) => isInside(real, w));
    if (writable) missing.push(`'esspi' resolves to ${real}, inside ${writable}, a folder agents can write: it must come from the installed plugin`);
  }
  const toolsReady = missing.length === 0;
  const cfgMissing: string[] = [];
  if (settings.enabled !== true) cfgMissing.push("sandbox.enabled is not true in your Claude Code settings");
  if (settings.failIfUnavailable !== true) cfgMissing.push("sandbox.failIfUnavailable is not true (without it Claude Code runs UNSANDBOXED when the sandbox is unavailable)");
  if (settings.allowUnsandboxedCommands !== false) cfgMissing.push("sandbox.allowUnsandboxedCommands is not false (a command could ask to run outside the sandbox)");
  const configured = cfgMissing.length === 0;
  return { os, wsl, bwrap, socat: { path: sc }, userns, apparmorRestricted, settings, required, toolsReady, configured, ready: toolsReady && configured, missing: [...missing, ...cfgMissing] };
}

/** The exact commands to make the tools available, by distribution. Printed for the developer; NEVER executed by ESSPI. */
export function installCommands(os: SandboxStatus["os"]): string[] {
  const kin = [os.id, ...os.like];
  if (kin.some((k) => ["ubuntu", "debian"].includes(k))) return ["sudo apt-get install bubblewrap socat"];
  if (kin.some((k) => ["fedora", "rhel", "centos"].includes(k))) return ["sudo dnf install bubblewrap socat"];
  if (kin.includes("arch")) return ["sudo pacman -S bubblewrap socat"];
  return ["install the 'bubblewrap' and 'socat' packages with your distribution's package manager"];
}

/** What `apt-get -s install` (a SIMULATION: nothing is installed) says would change. Debian/Ubuntu only; empty elsewhere. */
export function simulatedInstall(): { packages: string[]; summary: string } {
  if (!which("apt-get")) return { packages: [], summary: "" };
  const r = run("apt-get", ["-s", "install", "bubblewrap", "socat"]);
  return { packages: r.out.split("\n").filter((l) => l.startsWith("Inst ")).map((l) => l.replace(/^Inst (\S+) \(([^ ]+).*/, "$1 $2")), summary: r.out.split("\n").filter((l) => /newly installed|After this operation/.test(l)).join("; ") };
}

/**
 * Sandbox settings for a Next.js + Storyblok + git-worktree project. Verified on Claude Code 2.1.335, Ubuntu 24.04 / WSL2, in an isolated real Next.js sample project
 * (docs/SANDBOX-TEST.md). Note there is deliberately NO allowWrite for ~/.npm: point npm at the writable $TMPDIR instead (npm_config_cache), which was verified to work.
 */
export function proposedSandboxSettings(extraDomains: string[] = []): object {
  const deny = ["~/.esspi-ai-dev", ...credentialPaths().map((p) => p.replace(homedir(), "~"))];
  return {
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
      excludedCommands: ["esspi *"],
      filesystem: { denyRead: [...new Set(deny)] },
      network: { allowedDomains: ["registry.npmjs.org", "api.storyblok.com", "mapi.storyblok.com", "app.storyblok.com", ...extraDomains], allowLocalBinding: true },
    },
  };
}

export function setSandboxRequired(store: Store, required: boolean): void {
  ensureDir(store.ctx.stateDir);
  withLock(store.lockPath("config"), () => {
    const cur = readJson<Record<string, unknown>>(store.configFile, {});
    writeJson(store.configFile, { ...cur, sandbox: { ...((cur.sandbox as object) ?? {}), required } });
  });
}

/** Called before work that would run confined only if the sandbox is really active. Never falls back silently. */
export function assertSandboxIfRequired(store: Store): void {
  if (!store.config().sandbox.required) return;
  const st = sandboxStatus(store.ctx, true);
  if (st.ready) return;
  throw new EsspiError("SANDBOX_REQUIRED", `This repository requires the OS sandbox (esspi sandbox require), but it is not ready, so ESSPI will not start work that would run unconfined:\n${st.missing.map((m) => `  - ${m}`).join("\n")}\nSee 'esspi sandbox-check' for the exact fix. To stop requiring it: esspi sandbox optional.`);
}

export function formatSandbox(st: SandboxStatus): string {
  const L = [`Sandbox readiness (read-only check; nothing was installed or changed)`,
    `  system: ${st.os.name}${st.wsl !== "no" ? ` (${st.wsl.toUpperCase()})` : ""}`,
    `  bubblewrap: ${st.bwrap.path ? `${st.bwrap.version} at ${st.bwrap.path}${st.bwrap.works ? ", starts OK" : ", FAILS to start"}` : "NOT installed"}`,
    `  socat: ${st.socat.path ?? "NOT installed"}`,
    `  unprivileged user namespaces: ${st.userns ? "available" : "NOT available"}${st.apparmorRestricted ? " (AppArmor restriction is ON)" : ""}`,
    `  Claude Code settings (${st.settings.sources.length ? st.settings.sources.join(", ") : "no sandbox keys found"}): enabled=${String(st.settings.enabled)} failIfUnavailable=${String(st.settings.failIfUnavailable)} allowUnsandboxedCommands=${String(st.settings.allowUnsandboxedCommands)}`,
    `  ESSPI: sandbox ${st.required ? "REQUIRED for this repository" : "optional"}`,
    st.ready ? "  RESULT: READY" : `  RESULT: NOT READY\n${st.missing.map((m) => `    - ${m}`).join("\n")}`];
  if (!st.toolsReady) {
    const sim = simulatedInstall();
    L.push("", "To make the tools available (ESSPI will not run these; you decide):", ...installCommands(st.os).map((c) => `  ${c}`));
    if (sim.packages.length) L.push(`Simulated (nothing installed): would add ${sim.packages.join(", ")}. ${sim.summary}`);
  }
  return L.join("\n");
}
