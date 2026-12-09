// Installing the live monitor: one `statusLine` entry in the developer's USER-level Claude Code settings.
//
// A plugin cannot ship a statusLine (only `agent` / `subagentStatusLine` plugin settings take effect), so this is the one place ESSPI touches the developer's Claude Code
// settings. It is deliberately narrow and reversible:
//   * only the user's settings file (`$CLAUDE_CONFIG_DIR` or ~/.claude `settings.json`), never project, local or managed (company) settings;
//   * only the `statusLine` key; every other key is preserved byte-for-byte in meaning; a settings file that is not valid JSON is never rewritten;
//   * an existing custom status line is NOT replaced: its command is chained (its output is shown above the monitor) and restored when the monitor is disabled;
//   * written through the existing setup approval (`/esspi-ai-dev:setup`) or an explicit typed `/esspi-ai-dev:monitor enable`; disabling restores the original only if the
//     settings still hold exactly what ESSPI wrote;
//   * a developer's `disable` is remembered: setup does not turn it back on.
// The command points at a stable copy of the renderer in ESSPI's state folder, so it survives plugin updates and cache moves.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { atomicWrite, ensureDir, readJson, writeJson, withLock } from "./fsx.ts";
import { installFile } from "./livemon.ts";
import { stateHome } from "./paths.ts";
import { EsspiError } from "./util.ts";

export type MonitorMode = "detailed" | "compact";

export interface InstallRecord {
  v: 1;
  mode: MonitorMode;
  /** The renderer prints the monitor only while this is not false. */
  enabled?: boolean;
  /** The developer ran disable: automatic setup must not re-enable. */
  userDisabled?: boolean;
  /** A previously configured status line command; the renderer runs it and shows its output first. */
  chain?: string;
  installed?: { settingsPath: string; value: StatusLineValue; hadKey: boolean; original?: unknown; at: string; rendererHash: string };
}
interface StatusLineValue { type: "command"; command: string; refreshInterval: number; padding?: number }

export const claudeDir = (): string => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
export const userSettingsPath = (): string => join(claudeDir(), "settings.json");
export const rendererCopy = (): string => join(stateHome(), "statusline.mjs");
const rendererSource = (): string => join(resolve(import.meta.dirname, ".."), "statusline", "esspi-statusline.mjs");
const managedPaths = (): string[] => process.env.ESSPI_MANAGED_SETTINGS !== undefined
  ? process.env.ESSPI_MANAGED_SETTINGS.split(":").filter(Boolean)
  : ["/etc/claude-code/managed-settings.json", "/Library/Application Support/ClaudeCode/managed-settings.json"];

const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const readInstall = (): InstallRecord => readJson<InstallRecord>(installFile(), { v: 1, mode: "detailed" });
const saveInstall = (r: InstallRecord): void => { ensureDir(stateHome()); writeJson(installFile(), r); };
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const commandFor = (): string => `node "${rendererCopy()}"`;
const wanted = (padding?: number): StatusLineValue => ({ type: "command", command: commandFor(), refreshInterval: 2, ...(typeof padding === "number" ? { padding } : {}) });
const isOurs = (v: unknown): boolean => {
  const c = v && typeof v === "object" ? (v as { command?: unknown }).command : undefined;
  return typeof c === "string" && (c === commandFor() || /statusline\.mjs"?$/.test(c) && c.includes(".esspi-ai-dev"));
};

type Parsed = { ok: true; json: Record<string, unknown>; text: string | null } | { ok: false; why: string };
function parseSettings(file: string): Parsed {
  if (!existsSync(file)) return { ok: true, json: {}, text: null };
  const text = readFileSync(file, "utf8");
  if (!text.trim()) return { ok: true, json: {}, text };
  try {
    const j = JSON.parse(text);
    if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, why: "it is not a JSON object" };
    return { ok: true, json: j as Record<string, unknown>, text };
  } catch (e) { return { ok: false, why: (e as Error).message }; }
}

export interface StatuslinePlan {
  kind: "install" | "installed" | "update" | "blocked" | "disabled";
  settingsPath: string;
  chain?: string;
  /** Things worth telling the developer before approving. */
  notes: string[]; blockers: string[]; steps: string[];
}

/** Read-only: what would enabling the monitor change? Never writes. `projectRoot` lets it report project-level settings that would hide the monitor. */
export function planStatusline(projectRoot?: string): StatuslinePlan {
  const settingsPath = userSettingsPath();
  const rec = readInstall();
  const out: StatuslinePlan = { kind: "install", settingsPath, notes: [], blockers: [], steps: [] };
  if (rec.userDisabled) return { ...out, kind: "disabled", notes: ["The live monitor was turned off by you (/esspi-ai-dev:monitor disable); setup will not turn it back on. Type /esspi-ai-dev:monitor enable to use it."] };
  const parsed = parseSettings(settingsPath);
  if (!parsed.ok) return { ...out, kind: "blocked", blockers: [`${settingsPath} is not valid JSON (${parsed.why}); ESSPI will not rewrite a settings file it cannot parse. Fix it, or enable the monitor yourself by adding the statusLine entry shown in the README.`] };
  for (const m of managedPaths()) {
    const mp = parseSettings(m);
    if (mp.ok && mp.text !== null && (mp.json.statusLine !== undefined || mp.json.allowManagedHooksOnly === true)) {
      return { ...out, kind: "blocked", blockers: [`Your organization's managed settings (${m}) ${mp.json.statusLine !== undefined ? "set the status line" : "restrict hooks"}; ESSPI never overrides managed settings, so the live monitor is not installed.`] };
    }
  }
  const cur = parsed.json.statusLine;
  if (projectRoot) {
    for (const f of [".claude/settings.local.json", ".claude/settings.json"]) {
      const pj = parseSettings(join(projectRoot, f));
      if (pj.ok && pj.json.statusLine !== undefined) out.notes.push(`${f} in this project sets its own statusLine, which takes precedence over your user setting: the monitor will not show in this project until that entry is removed or chains ESSPI's.`);
    }
  }
  if (cur !== undefined && isOurs(cur)) {
    const same = sameJson(cur, rec.installed?.value) && existsSync(rendererCopy()) && rec.installed?.rendererHash === sha(readFileSync(rendererSource()));
    return { ...out, kind: same && rec.enabled !== false ? "installed" : "update", notes: out.notes, steps: same && rec.enabled !== false ? [] : ["Refresh the monitor's renderer copy and turn it on (the statusLine entry already points at it)."] };
  }
  if (cur !== undefined) {
    const c = (cur as { command?: unknown; type?: unknown });
    if (c && c.type === "command" && typeof c.command === "string") {
      out.chain = c.command;
      out.notes.push(`You already have a status line (${JSON.stringify(c.command).slice(0, 80)}). It is kept: its output is shown above the monitor, and it is restored exactly if you disable the monitor.`);
    } else {
      return { ...out, kind: "blocked", blockers: [`Your existing statusLine entry is not a command ESSPI can chain; it was left untouched. Add the monitor yourself (see the README) or remove that entry.`] };
    }
  }
  out.steps = [
    `Add a "statusLine" entry to ${settingsPath} (refreshes every 2 seconds, command: ${commandFor()}); no other setting is changed${existsSync(settingsPath) ? `; a backup is saved next to it as settings.json.esspi-backup` : ""}.`,
    `Copy the monitor's renderer to ${rendererCopy()}. The monitor shows only inside an ESSPI team's worktree, reads only ESSPI's own state files, and makes no API call.`,
  ];
  return out;
}

export function formatStatuslinePlan(p: StatuslinePlan): string {
  const L = [`Live workflow monitor (native Claude Code status line): ${p.kind === "installed" ? "ENABLED" : p.kind === "blocked" ? "BLOCKED" : p.kind === "disabled" ? "OFF (by you)" : "NOT ENABLED"}`];
  for (const n of p.notes) L.push(`  - ${n}`);
  for (const b of p.blockers) L.push(`  ! ${b}`);
  if (p.steps.length) L.push("  Proposed (covered by your /esspi-ai-dev:setup request):", ...p.steps.map((s) => `    * ${s}`), "  Turn off any time: /esspi-ai-dev:monitor disable");
  return L.join("\n");
}

function copyRenderer(): string {
  ensureDir(stateHome());
  const text = readFileSync(rendererSource());
  atomicWrite(rendererCopy(), text.toString("utf8"));
  return sha(text);
}

/** Write the statusLine entry. The caller has already established authorization (typed request or the setup approval). */
export function applyStatusline(projectRoot?: string): { changed: boolean; plan: StatuslinePlan } {
  const plan = planStatusline(projectRoot);
  if (plan.kind === "blocked") throw new EsspiError("MONITOR_BLOCKED", plan.blockers.join(" "));
  if (plan.kind === "disabled") throw new EsspiError("MONITOR_OFF", plan.notes.join(" "));
  const file = userSettingsPath();
  return withLock(`${installFile()}.lock`, () => {
    const hash = copyRenderer();
    const rec = readInstall();
    const parsed = parseSettings(file);
    if (!parsed.ok) throw new EsspiError("MONITOR_BLOCKED", `${file} is not valid JSON`);
    const cur = parsed.json.statusLine;
    if (cur !== undefined && isOurs(cur) && rec.installed) {                       // already ours: refresh the renderer copy, make sure it is on
      saveInstall({ ...rec, enabled: true, userDisabled: false, installed: { ...rec.installed, rendererHash: hash } });
      return { changed: false, plan };
    }
    // An entry that already points at our renderer but has no install record (the state folder was removed or moved) is ours, not "the developer's original": never record it as something to restore.
    const mine = cur !== undefined && isOurs(cur);
    const padding = cur && typeof cur === "object" && typeof (cur as { padding?: unknown }).padding === "number" ? (cur as { padding: number }).padding : undefined;
    const value = wanted(padding);
    if (parsed.text !== null && !existsSync(`${file}.esspi-backup`)) atomicWrite(`${file}.esspi-backup`, parsed.text);
    ensureDir(dirname(file));
    writeJson(file, { ...parsed.json, statusLine: value });
    saveInstall({ v: 1, mode: rec.mode ?? "detailed", enabled: true, userDisabled: false, chain: mine ? undefined : plan.chain, installed: { settingsPath: file, value, hadKey: cur !== undefined && !mine, original: mine ? undefined : cur, at: new Date().toISOString(), rendererHash: hash } });
    return { changed: true, plan };
  });
}

/** Turn the monitor off and put the user's settings back as they were, but only if they still hold exactly what ESSPI wrote. */
export function disableStatusline(): { restored: boolean; note: string } {
  return withLock(`${installFile()}.lock`, () => {
    const rec = readInstall();
    const inst = rec.installed;
    saveInstall({ ...rec, enabled: false, userDisabled: true });
    if (!inst) return { restored: false, note: "The monitor is off. (ESSPI had not written any Claude Code setting.)" };
    const parsed = parseSettings(inst.settingsPath);
    if (!parsed.ok) return { restored: false, note: `The monitor is off, but ${inst.settingsPath} is not valid JSON so it was left untouched; remove the statusLine entry yourself if you want it gone.` };
    if (!sameJson(parsed.json.statusLine, inst.value)) return { restored: false, note: `The monitor is off. Your statusLine setting was changed after ESSPI wrote it, so ESSPI left ${inst.settingsPath} exactly as it is.` };
    const next = { ...parsed.json };
    if (inst.hadKey) next.statusLine = inst.original; else delete next.statusLine;
    writeJson(inst.settingsPath, next);
    saveInstall({ ...rec, enabled: false, userDisabled: true, installed: undefined, chain: undefined });
    return { restored: true, note: inst.hadKey ? "The monitor is off and your previous status line setting was restored." : "The monitor is off and its statusLine entry was removed from your settings." };
  });
}

export function setMonitorMode(mode: MonitorMode): void {
  withLock(`${installFile()}.lock`, () => saveInstall({ ...readInstall(), mode }));
}

export function statuslineStatus(projectRoot?: string): string {
  const rec = readInstall();
  const p = planStatusline(projectRoot);
  const L = [formatStatuslinePlan(p), `  Mode: ${rec.mode ?? "detailed"}${rec.chain ? ` (chains your previous status line command)` : ""}`];
  if (rec.installed) L.push(`  Installed in ${rec.installed.settingsPath} on ${rec.installed.at}`);
  return L.join("\n");
}

/** SessionStart: keep the stable renderer copy in step with the plugin's version. Cheap (two small file reads); never throws. */
export function refreshRenderer(): void {
  try {
    const rec = readInstall();
    if (!rec.installed || rec.userDisabled) return;
    const src = readFileSync(rendererSource());
    if (existsSync(rendererCopy()) && sha(readFileSync(rendererCopy())) === sha(src)) return;                 // the copy is what the plugin ships (also repairs a missing or edited copy)
    const hash = copyRenderer();
    saveInstall({ ...rec, installed: { ...rec.installed, rendererHash: hash } });
  } catch { /* the monitor is optional; never disturb a session */ }
}

/** Setup's one call: install unless it is already installed, off by the developer, or blocked. Returns a line to show. */
export function setupStatusline(projectRoot?: string): string {
  const p = planStatusline(projectRoot);
  if (p.kind === "installed") return "Live workflow monitor: already enabled.";
  if (p.kind === "disabled" || p.kind === "blocked") return formatStatuslinePlan(p);
  const r = applyStatusline(projectRoot);
  return `Live workflow monitor enabled (${r.plan.settingsPath}). It appears under the prompt inside a team's worktree. Turn off any time: /esspi-ai-dev:monitor disable`;
}
