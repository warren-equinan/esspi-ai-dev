// Can a ticket's sessions be kept off Claude Code's NATIVE cross-session messaging (SendMessage, ListAgents)? Beta.14, Phases 5 and 6.
//
// Why it matters: those tools can reach other local Claude sessions: another ticket, an independent team, the developer's own session. The ticket mailbox (mailbox.ts) is
// scoped to one ticket and validated by the engine; native messaging is neither. So ticket sessions are restricted, and this module says HOW SURE the restriction is, per level:
//   "session"   ESSPI starts the ticket's sessions with Claude Code's own `--settings` option carrying a permissions.deny rule for both tools (POLICY_JSON). Claude Code merges
//               permission lists across settings scopes, so this only ADDS a deny: it removes nothing from the developer's or the organisation's rules, changes no permission mode,
//               touches no settings file, and applies to that ONE session only. A deny rule holds in every permission mode, and managed settings still rank above it (documented).
//               It is VERIFIED per session: SessionStart (workers) and `ticket activate` (the lead) read the real command line of the running Claude Code process and refuse to
//               count a session whose command line does not carry the policy.
//   "settings"  the developer's own settings already deny both tools (permissions.deny in the user, project, local or managed settings). Read-only here; never edited.
//   "hook"      only ESSPI's own PreToolUse guard refuses the two tools (checked from the plugin's hooks.json). Whether Claude Code runs PreToolUse for these two tools has NOT
//               been observed, so this is defence in depth, not a guarantee.
//   "none"      not even the guard is registered: launching is refused.
// The guard stays registered at every level (defence in depth). `ticket.requireMessagingDeny` (default TRUE) refuses to launch or activate a ticket at the "hook" level; setting it
// to false is an explicit, warned opt-out. Nothing here edits ~/.claude/settings.json or ~/.claude.json, passes a permission mode, or weakens any rule.
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { findClaude, supportsSettingsFlag } from "./claudebin.ts";
import { pluginRootOf } from "./capability.ts";

export type MessagingLevel = "session" | "settings" | "hook" | "none";
export interface MessagingStatus { level: MessagingLevel; detail: string; remedy?: string }

export const POLICY_TOOLS = ["SendMessage", "ListAgents"] as const;
/** The ONE settings value ESSPI passes to a ticket session: a deny rule, nothing else. Inline JSON, so there is no file to tamper with and the process command line shows exactly it. */
export const POLICY_JSON = JSON.stringify({ permissions: { deny: [...POLICY_TOOLS] } });
export const SETTINGS_REMEDY = `Either start the session with Claude Code's own option:  claude --settings '${POLICY_JSON}'  or add "permissions": { "deny": ["SendMessage", "ListAgents"] } to your Claude Code settings once. ESSPI never edits your settings.`;
let override: ((repoRoot: string) => MessagingStatus) | null = null;
/** Tests only. */
export function setMessagingOverride(f: ((repoRoot: string) => MessagingStatus) | null): void { override = f; }

function readJson(file: string): unknown { try { if (!existsSync(file) || statSync(file).size > 1_000_000) return null; return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } }

const RULE = /^(SendMessage|ListAgents)(?:\(\s*\*?\s*\))?$/;
/** Which of the two tools does this parsed settings object deny outright (no argument pattern: a narrower rule is not a restriction)? */
function deniedBy(j: unknown): Set<string> {
  const out = new Set<string>(); const deny = (j as { permissions?: { deny?: unknown } } | null)?.permissions?.deny;
  if (!Array.isArray(deny)) return out;
  for (const e of deny) { if (typeof e !== "string") continue; const m = RULE.exec(e.trim()); if (m) out.add(m[1]!); }
  return out;
}
const deniedIn = (file: string): Set<string> => deniedBy(readJson(file));
const settingsFilesOf = (repoRoot: string): string[] => [join(homedir(), ".claude", "settings.json"), join(repoRoot, ".claude", "settings.json"), join(repoRoot, ".claude", "settings.local.json"), "/etc/claude-code/managed-settings.json"];
const denyAll = (s: Set<string>): boolean => POLICY_TOOLS.every((t) => s.has(t));
/** Is the plugin's PreToolUse guard registered for both tools in the hooks.json this install ships? */
function guardRegistered(pluginRoot: string): boolean {
  const j = readJson(join(pluginRoot, "hooks", "hooks.json")) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> } } | null;
  const pre = j?.hooks?.PreToolUse; if (!Array.isArray(pre)) return false;
  return pre.some((e) => { const names = String(e.matcher ?? "").split("|").map((x) => x.trim()); return POLICY_TOOLS.every((t) => names.includes(t)) && (e.hooks ?? []).some((h) => /guard\.mjs/.test(String(h.command ?? ""))); });
}

export interface RestrictionOpts { pluginRoot?: string; settingsFiles?: string[]; /** The `claude` executable ESSPI would start (null: none found). Default: the one the engine finds. */ claudePath?: string | null }

/** What a ticket's sessions CAN be restricted by on this machine, before any session exists. */
export function messagingRestriction(repoRoot: string, opts: RestrictionOpts = {}): MessagingStatus {
  if (override) return override(repoRoot);
  const denied = new Set<string>(); for (const f of opts.settingsFiles ?? settingsFilesOf(repoRoot)) for (const t of deniedIn(f)) denied.add(t);
  if (denyAll(denied)) return { level: "settings", detail: "Claude Code's own settings deny SendMessage and ListAgents: the host refuses native cross-session messaging." };
  const claude = opts.claudePath === undefined ? findClaude() : opts.claudePath;
  if (supportsSettingsFlag(claude)) return { level: "session", detail: "ESSPI starts ticket sessions with a session-only deny rule for SendMessage and ListAgents (claude --settings), verified from each session's real command line; your own settings are not touched." };
  let hook = false; try { hook = guardRegistered(opts.pluginRoot ?? pluginRootOf()); } catch { hook = false; }
  const why = claude ? "the installed Claude Code does not offer the --settings option" : "the 'claude' command was not found, so the session-only rule cannot be applied";
  if (hook) return { level: "hook", detail: `ESSPI's guard refuses SendMessage and ListAgents for ticket members, but ${why} and whether Claude Code runs the guard for those two tools is not verified${denied.size ? ` (your settings deny only ${[...denied].join(", ")})` : ""}.`, remedy: SETTINGS_REMEDY };
  return { level: "none", detail: `Nothing is known to stop ticket sessions from using native cross-session messaging: ${why}, the plugin's guard is not registered for SendMessage and ListAgents, and your settings do not deny them.`, remedy: SETTINGS_REMEDY };
}

/** The refusal (or null) that applies before a ticket worker's session may be launched, or a ticket activated. */
export function messagingProblem(status: MessagingStatus, require: boolean): string | null {
  if (status.level === "none") return `${status.detail} Workers are not launched until this is fixed. ${status.remedy ?? ""}`.trim();
  if (status.level === "hook" && require) return `ticket.requireMessagingDeny is on (its default), and ${status.detail} ${status.remedy ?? ""}`.trim();
  return null;
}

// ------------------------------------------------------------------------------------------------------------------ the REAL session
export type SessionLevel = "session" | "settings" | "unverified";
export interface SessionRestriction { level: SessionLevel; why: string }

/** The values of one option in a command line: `--name value`, `--name=value`, and (for variadic options) the arguments up to the next option. */
function optionValues(argv: string[], names: string[], variadic: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!; const eq = names.find((n) => a.startsWith(`${n}=`));
    if (eq) { out.push(a.slice(eq.length + 1)); continue; }
    if (!names.includes(a)) continue;
    if (!variadic) { if (argv[i + 1] !== undefined) out.push(argv[i + 1]!); continue; }
    for (let j = i + 1; j < argv.length && !argv[j]!.startsWith("-"); j++) out.push(argv[j]!);
  }
  return out;
}

/**
 * Is THIS running Claude Code process really restricted? Judged from its own command line (the process table of the machine), not from what ESSPI intended to start:
 *   - a `--settings` value (inline JSON, or the absolute path of a settings file) whose permissions.deny names both tools, or
 *   - `--disallowedTools` naming both tools, or
 *   - the developer's own settings files denying both (they apply to every session).
 * An unreadable or missing command line is "unverified", never "restricted".
 */
export function sessionRestriction(argv: string[] | undefined, repoRoot: string, opts: { settingsFiles?: string[] } = {}): SessionRestriction {
  if (override) { const m = override(repoRoot); if (m.level === "session" || m.level === "settings") return { level: m.level, why: m.detail }; }
  const denied = new Set<string>();
  if (argv && argv.length) {
    for (const v of optionValues(argv, ["--settings"], false)) {
      const t = v.trim(); let j: unknown = null;
      if (t.startsWith("{")) { try { j = JSON.parse(t); } catch { j = null; } } else if (isAbsolute(t)) j = readJson(t);
      for (const x of deniedBy(j)) denied.add(x);
    }
    for (const v of optionValues(argv, ["--disallowedTools", "--disallowed-tools"], true)) for (const part of v.split(/[,\s]+/)) { if (POLICY_TOOLS.includes(part as (typeof POLICY_TOOLS)[number])) denied.add(part); }
    if (denyAll(denied)) return { level: "session", why: "this session's own command line carries a deny rule for SendMessage and ListAgents" };
  }
  const fromFiles = new Set<string>(); for (const f of opts.settingsFiles ?? settingsFilesOf(repoRoot)) for (const t of deniedIn(f)) fromFiles.add(t);
  if (denyAll(fromFiles)) return { level: "settings", why: "the developer's own settings deny SendMessage and ListAgents" };
  return { level: "unverified", why: argv && argv.length ? "this session's command line does not carry the messaging policy and the developer's settings do not deny both tools" : "the session's command line could not be read, so a restriction cannot be confirmed" };
}

/** The exact command that restarts a ticket session WITH the policy (a resumed conversation does not keep session-only options, so they are given again). */
export function restrictedCommand(cwd: string, sessionId?: string): string {
  const q = (x: string): string => `'${x.replace(/'/g, `'\\''`)}'`;
  return `cd ${q(cwd)} && claude ${sessionId ? `--resume ${sessionId}` : "--continue"} --settings ${q(POLICY_JSON)}`;
}
