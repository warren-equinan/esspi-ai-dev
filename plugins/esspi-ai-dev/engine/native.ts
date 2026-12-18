// Claude Code's own cross-session messaging (SendMessage / ListAgents), as ESSPI sees it. Beta.15.
//
// ESSPI does NOT carry, record, read, filter or restrict these messages. This file does three small, read-only things around them:
//   1. IDENTITY  Every ticket member gets a name that is unique across repositories, tickets and reused team numbers, and the brief lists the exact names AND working
//                folders of the other members. A name alone is never enough: another repository can have a ticket with the same key and the same team numbers.
//   2. SAFEGUARD Ticket workers are started with `isolatePeerMachines: true` (a session setting that makes Claude Code ask before a message reaches ANOTHER machine) unless the
//                developer's or the organization's own settings say otherwise. It never touches same-machine messaging and it is not ticket isolation.
//   3. REPORT    What can be said about native messaging on this machine, in two separate parts: what is DETECTED (Claude Code version, platform, the developer's own settings)
//                and whether a message was ever seen to ARRIVE. ESSPI cannot observe delivery, so the second part is only ever "not verified" or a note the developer recorded.
// What this file never does: change a setting file, read a message, decide anything about a ticket's state or approvals, or call a model.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findClaude, supportsSettingsFlag } from "./claudebin.ts";
import { atomicWrite, ensureDir } from "./fsx.ts";
import { realish, stateHome } from "./paths.ts";
import type { State, Task } from "./types.ts";
import { EsspiError, now, sha256 } from "./util.ts";

// ------------------------------------------------------------------------------------------------------------------ 1. identity
const safeKey = (ticketId: string): string => String(ticketId).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 27) || "ticket";
/** Six hex characters that belong to ONE ticket in ONE repository (the repository's real path and the ticket lead's task id, whose random part is chosen when the ticket starts). */
export function ticketTag(repoRoot: string, leadTaskId: string): string { return sha256(`${realish(repoRoot)}\0${leadTaskId}`).slice(0, 6); }
/** `ESSPI <ticket key>.<tag> team <N>`: matches the launcher's fixed name pattern (the middle part may hold letters, digits, dot, dash and underscore). */
export const workerSessionName = (ticketId: string, tag: string, team: string): string => `ESSPI ${safeKey(ticketId)}.${tag} team ${team}`;
/** The name a lead's session may carry (`/rename`). The lead is the developer's own session: ESSPI cannot name it, so members also identify the lead by its folder. */
export const leadSessionName = (ticketId: string, tag: string, leadTeam: string): string => `ESSPI ${safeKey(ticketId)}.${tag} lead ${leadTeam}`;

export interface Member { role: "lead" | "worker"; team: string; key?: string; name: string; cwd: string; state: string }
/** Who is in this ticket, with the exact name and working folder each member answers to. Finished workers are left out. */
export function ticketMembers(s: State, lead: Task, repoRoot: string): Member[] {
  const tag = ticketTag(repoRoot, lead.id); const tid = lead.ticket?.ticketId ?? lead.id;
  const out: Member[] = [{ role: "lead", team: lead.team, name: leadSessionName(tid, tag, lead.team), cwd: lead.worktree, state: lead.state }];
  for (const id of lead.ticket?.children ?? []) {
    const c = s.tasks[id]; if (!c || ["COMPLETED", "CANCELLED", "FAILED", "INTEGRATED"].includes(c.state)) continue;
    out.push({ role: "worker", team: c.team, key: c.ticket?.key, name: workerSessionName(tid, tag, c.team), cwd: c.worktree, state: c.state });
  }
  return out;
}
const memberLine = (m: Member): string => `  - ${m.role === "lead" ? `lead ${m.team}` : `team ${m.team}${m.key ? ` [${m.key}]` : ""}`}: name "${m.name}", working folder ${m.cwd}`;
/** The identity paragraph of a brief: exact names and folders, and how to use them. Guidance only: nothing here is enforced (see ENFORCEMENT). */
export function identityText(members: Member[], self: "lead" | string): string {
  const others = members.filter((m) => (m.role === "lead" ? self !== "lead" : m.team !== self));
  if (!others.length) return "";
  return [
    `Who is in this ticket (ESSPI wrote these from its own state; names can repeat across repositories, so match the WORKING FOLDER shown by ListAgents, not only the name):`,
    ...others.map(memberLine),
    `Before SendMessage, confirm the recipient's working folder is one listed above. If ListAgents does not show it, or two rows fit, do not send: tell the developer. The lead is the developer's own session and may carry a different name; its folder identifies it.`,
  ].join("\n");
}

// ------------------------------------------------------------------------------------------------------------------ 2. what the developer's settings say
export type Scope = "managed" | "user" | "project" | "local";
export interface SettingsSource { scope: Scope; file: string; present: boolean; ok: boolean; error?: string; json?: Record<string, unknown> }
export interface ReadOpts { env?: NodeJS.ProcessEnv; home?: string; managedFiles?: string[] }

/**
 * Read (never write) the settings files Claude Code reads for this repository. A missing file is simply absent; a file that cannot be parsed is reported, never guessed at.
 * The managed (company) files are the standard ones, or the colon-separated list in ESSPI_MANAGED_SETTINGS (the same variable the live-monitor setup honours; tests set it).
 */
export function readSettingsSources(repoRoot: string, o: ReadOpts = {}): SettingsSource[] {
  const env = o.env ?? process.env; const cfg = env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR : join(o.home ?? homedir(), ".claude");
  const managedFiles = o.managedFiles ?? (env.ESSPI_MANAGED_SETTINGS !== undefined ? env.ESSPI_MANAGED_SETTINGS.split(":").filter(Boolean) : ["/etc/claude-code/managed-settings.json", "/Library/Application Support/ClaudeCode/managed-settings.json"]);
  const files: Array<[Scope, string]> = managedFiles.map((f): [Scope, string] => ["managed", f]);
  if (o.managedFiles === undefined && env.ESSPI_MANAGED_SETTINGS === undefined) { try { for (const f of readdirSync("/etc/claude-code/managed-settings.d").filter((x) => x.endsWith(".json")).sort()) files.push(["managed", join("/etc/claude-code/managed-settings.d", f)]); } catch { /* no drop-in folder */ } }
  files.push(["user", join(cfg, "settings.json")], ["project", join(repoRoot, ".claude", "settings.json")], ["local", join(repoRoot, ".claude", "settings.local.json")]);
  return files.map(([scope, file]) => {
    if (!existsSync(file)) return { scope, file, present: false, ok: true };
    try {
      const j = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!j || typeof j !== "object" || Array.isArray(j)) return { scope, file, present: true, ok: false, error: "not a JSON object" };
      return { scope, file, present: true, ok: true, json: j as Record<string, unknown> };
    } catch (e) { return { scope, file, present: true, ok: false, error: (e as Error).message.slice(0, 120) }; }
  });
}

const TOOL_RULE = /^\s*(SendMessage|ListAgents)\s*(\(.*\))?\s*$/;
export interface Denied { tool: string; scope: Scope; whole: boolean }
const deniedOf = (src: SettingsSource[]): Denied[] => {
  const out: Denied[] = [];
  for (const s of src) {
    const deny = (s.json?.permissions as { deny?: unknown } | undefined)?.deny;
    if (!Array.isArray(deny)) continue;
    for (const d of deny) { const m = typeof d === "string" ? TOOL_RULE.exec(d) : null; if (m) out.push({ tool: m[1]!, scope: s.scope, whole: !m[2] }); }
  }
  return out;
};
const INBOUND_ORDER = ["accept", "hold", "refuse"] as const;
type Inbound = (typeof INBOUND_ORDER)[number];
const inboundOf = (src: SettingsSource[]): { value: Inbound | "unset"; by?: Scope } => {
  let best: { value: Inbound; by: Scope } | undefined;
  for (const s of src) {
    const v = s.json?.crossSessionInbound; if (typeof v !== "string" || !(INBOUND_ORDER as readonly string[]).includes(v)) continue;
    if (!best || INBOUND_ORDER.indexOf(v as Inbound) > INBOUND_ORDER.indexOf(best.value)) best = { value: v as Inbound, by: s.scope };      // the strictest value anywhere is what is reported: a stricter one wins in Claude Code too
  }
  return best ?? { value: "unset" };
};

// ------------------------------------------------------------------------------------------------------------------ 3. isolatePeerMachines for launched workers
export const ISOLATE_SETTINGS_JSON = '{"isolatePeerMachines":true}';
export type IsolationState = "added" | "already-on" | "left-off" | "unknown" | "unsupported";
export interface IsolationPlan { apply: boolean; state: IsolationState; why: string }
/**
 * Should a launched worker get `--settings '{"isolatePeerMachines":true}'`? Claude Code applies a `true` from any scope, so adding it can only make a session ask MORE. Even so,
 * it is not added when the developer's or the organization's own settings say `false` (their choice stands) or cannot be read (an unreadable file might say so), nor when this
 * `claude` does not accept `--settings`. In every case the reason is reported; nothing is silently skipped.
 */
export function isolationPlan(src: SettingsSource[], claudeAcceptsSettings: boolean): IsolationPlan {
  const on = src.find((s) => s.json?.isolatePeerMachines === true);
  if (on) return { apply: false, state: "already-on", why: `already on in your ${on.scope} settings` };
  const off = src.find((s) => s.json?.isolatePeerMachines === false);
  if (off) return { apply: false, state: "left-off", why: `your ${off.scope} settings turn it off, and ESSPI respects that` };
  const bad = src.find((s) => s.present && !s.ok);
  if (bad) return { apply: false, state: "unknown", why: `the ${bad.scope} settings file ${bad.file} cannot be read (${bad.error ?? "unknown"}), so ESSPI cannot tell whether it is turned off` };
  if (!claudeAcceptsSettings) return { apply: false, state: "unsupported", why: "this Claude Code does not accept --settings" };
  return { apply: true, state: "added", why: "added for this session only; no settings file is changed" };
}

// ------------------------------------------------------------------------------------------------------------------ 4. the availability report
export const MIN_VERSION = "2.1.224";
export type PlatformKind = "linux" | "wsl2" | "wsl1" | "macos" | "windows" | "other";
export function platformKind(opts: { platform?: string; procVersion?: string } = {}): PlatformKind {
  const p = opts.platform ?? process.platform;
  if (p === "win32") return "windows"; if (p === "darwin") return "macos"; if (p !== "linux") return "other";
  let v = opts.procVersion; if (v === undefined) { try { v = readFileSync("/proc/version", "utf8"); } catch { v = ""; } }
  if (/microsoft|wsl/i.test(v)) return /wsl2|microsoft-standard/i.test(v) ? "wsl2" : "wsl1";
  return "linux";
}
export const cmpVersion = (a: string, b: string): number => { const x = a.split(".").map(Number), y = b.split(".").map(Number); for (let i = 0; i < 3; i++) { const d = (x[i] ?? 0) - (y[i] ?? 0); if (d) return d < 0 ? -1 : 1; } return 0; };

const versionCache = new Map<string, string | null>();
/** `claude --version`: a local, offline, model-free call, cached per executable file so an update is noticed. */
export function claudeVersion(path: string | null): string | null {
  if (!path) return null;
  let key = path; try { const st = statSync(path); key = `${path}:${st.size}:${st.mtimeMs}`; } catch { return null; }
  if (versionCache.has(key)) return versionCache.get(key)!;
  let v: string | null = null;
  try { const r = spawnSync(path, ["--version"], { encoding: "utf8", timeout: 8_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, NO_COLOR: "1" } }); const m = r.status === 0 ? /(\d+\.\d+\.\d+)/.exec(r.stdout ?? "") : null; v = m ? m[1]! : null; } catch { v = null; }
  versionCache.set(key, v); return v;
}

/**
 * Can this machine's Claude Code deliver messages from OTHER sessions into a session (SendMessage)? True for 2.1.224 or later, and also when the version cannot be read: an approval
 * decision that depends on the answer must fail closed, never assume the old behaviour. Offline and model-free (`claude --version`).
 */
export function messagingPossible(o: { version?: string | null } = {}): boolean {
  let v = o.version;
  if (v === undefined) { try { v = claudeVersion(findClaude()); } catch { v = null; } }
  return !v || cmpVersion(v, MIN_VERSION) >= 0;
}

export interface Attestation { v: 1; at: string; claudeVersion: string | null; platform: string; note?: string }
export const attestationFile = (): string => join(stateHome(), "native-messaging.json");
export function readAttestation(): Attestation | null {
  try { const a = JSON.parse(readFileSync(attestationFile(), "utf8")) as Attestation; return a && a.v === 1 && typeof a.at === "string" && typeof a.platform === "string" ? a : null; } catch { return null; }
}
/**
 * The developer's own record that messages between two ticket sessions were seen to ARRIVE on this machine. It is a note, not proof, and it grants nothing: no ESSPI decision reads
 * it. It names the Claude Code version it was made with, so a later update is reported as "not re-verified".
 */
export function recordAttestation(o: { claudeVersion: string | null; platform: string; note?: string }): Attestation {
  const a: Attestation = { v: 1, at: now(), claudeVersion: o.claudeVersion, platform: o.platform, ...(o.note ? { note: o.note.replace(/\s+/g, " ").slice(0, 200) } : {}) };
  ensureDir(stateHome()); atomicWrite(attestationFile(), JSON.stringify(a));
  return a;
}

export type Detected = "usable" | "limited" | "unavailable" | "unknown";
export interface NativeReport {
  claudePath: string | null; claudeVersion: string | null; platform: PlatformKind;
  detected: Detected; problems: string[];
  denied: Denied[]; inbound: { value: Inbound | "unset"; by?: Scope }; unreadable: string[];
  isolation: IsolationPlan;
  live: { status: "not-verified" } | { status: "recorded"; at: string; claudeVersion: string | null; sameVersion: boolean; note?: string };
}
export interface ReportOpts extends ReadOpts { claudePath?: string | null; version?: string | null; platform?: PlatformKind; sources?: SettingsSource[]; acceptsSettings?: boolean; attestation?: Attestation | null }

/** Everything ESSPI can say about native messaging WITHOUT sending a message. `detected` is read from the version, the platform and the settings; `live` is separate and is never "verified" on its own. */
export function nativeReport(repoRoot: string, o: ReportOpts = {}): NativeReport {
  const claudePath = o.claudePath === undefined ? findClaude() : o.claudePath;
  const version = o.version === undefined ? claudeVersion(claudePath) : o.version;
  const platform = o.platform ?? platformKind();
  const sources = o.sources ?? readSettingsSources(repoRoot, o);
  const denied = deniedOf(sources); const inbound = inboundOf(sources);
  const unreadable = sources.filter((s) => s.present && !s.ok).map((s) => `${s.scope} settings (${s.file}): ${s.error ?? "unreadable"}`);
  const problems: string[] = []; let detected: Detected = "usable";
  const worse = (d: Detected): void => { const rank: Detected[] = ["usable", "limited", "unknown", "unavailable"]; if (rank.indexOf(d) > rank.indexOf(detected)) detected = d; };
  if (platform === "windows" || platform === "macos" || platform === "other") { problems.push("ticket mode runs on Linux and WSL 2 only"); worse("unavailable"); }
  if (platform === "wsl1") { problems.push("native messaging is documented for WSL 2, not WSL 1"); worse("unavailable"); }
  if (!version) { problems.push(claudePath ? "the Claude Code version could not be read" : "the claude command was not found"); worse("unknown"); }
  else if (cmpVersion(version, MIN_VERSION) < 0) { problems.push(`Claude Code ${version} is older than ${MIN_VERSION}, the first version with cross-session messaging`); worse("unavailable"); }
  for (const d of denied) { problems.push(d.whole ? `your ${d.scope} settings deny ${d.tool}` : `your ${d.scope} settings deny ${d.tool} for some recipients`); worse(d.whole ? "unavailable" : "limited"); }
  if (inbound.value === "hold" || inbound.value === "refuse") { problems.push(`crossSessionInbound is "${inbound.value}" (${inbound.by}): incoming messages are ${inbound.value === "hold" ? "held for the receiving developer, not delivered" : "dropped"}`); worse("limited"); }
  if (unreadable.length) { problems.push(`a settings file could not be read, so its rules are unknown`); worse("limited"); }
  const acc = o.attestation === undefined ? readAttestation() : o.attestation;
  const live: NativeReport["live"] = acc ? { status: "recorded", at: acc.at, claudeVersion: acc.claudeVersion, sameVersion: !!version && acc.claudeVersion === version, ...(acc.note ? { note: acc.note } : {}) } : { status: "not-verified" };
  return { claudePath, claudeVersion: version, platform, detected, problems, denied, inbound, unreadable, isolation: isolationPlan(sources, o.acceptsSettings ?? supportsSettingsFlag(claudePath)), live };
}

const DETECTED_WORDS: Record<Detected, string> = { usable: "looks usable", limited: "limited by settings", unavailable: "not available", unknown: "could not be determined" };
const liveWords = (r: NativeReport): string => r.live.status === "not-verified" ? "NOT verified (no message has been seen to arrive; ESSPI cannot observe messages)"
  : `recorded by the developer on ${r.live.at.slice(0, 10)} with Claude Code ${r.live.claudeVersion ?? "unknown"}${r.live.sameVersion ? "" : ` (this machine now runs ${r.claudeVersion ?? "an unknown version"}: not re-verified)`}${r.live.note ? ` — "${r.live.note}"` : ""}; a developer's note, not proof`;
/** One line for status views. */
export function nativeLine(r: NativeReport): string {
  return `Native messaging (Claude Code SendMessage/ListAgents): configuration ${DETECTED_WORDS[r.detected]}${r.problems.length ? ` (${r.problems.join("; ")})` : ""}; live delivery ${r.live.status === "not-verified" ? "NOT verified" : r.live.sameVersion ? "recorded by the developer" : "recorded earlier, not re-verified"}. Messages are notes only: ESSPI state decides.`;
}
/** The full report (`esspi ticket messaging`). */
export function nativeText(r: NativeReport): string {
  const iso: Record<IsolationState, string> = { added: "ON for sessions ESSPI launches (isolatePeerMachines: true)", "already-on": `ON (${r.isolation.why})`, "left-off": `OFF (${r.isolation.why})`, unknown: `not applied (${r.isolation.why})`, unsupported: `not applied (${r.isolation.why})` };
  return [
    "Native messaging between ticket sessions (Claude Code's own SendMessage and ListAgents)",
    "",
    "DETECTED from the Claude Code version, the platform and your settings (this is not a delivery test):",
    `  Claude Code: ${r.claudeVersion ?? "version unknown"}${r.claudePath ? ` (${r.claudePath})` : ""}; needs ${MIN_VERSION} or later`,
    `  Platform: ${r.platform}${r.platform === "wsl2" ? " (a WSL 2 session and a native Windows session cannot reach each other)" : ""}`,
    `  Tool rules: ${r.denied.length ? r.denied.map((d) => `${d.tool} denied${d.whole ? "" : " for some recipients"} in ${d.scope} settings`).join("; ") : "no deny rule for SendMessage or ListAgents found"}`,
    `  crossSessionInbound: ${r.inbound.value}${r.inbound.by ? ` (${r.inbound.by})` : ""}`,
    `  isolatePeerMachines: ${iso[r.isolation.state]}. It only affects messages that would leave this machine; it does not limit messages between sessions here.`,
    ...(r.unreadable.length ? r.unreadable.map((u) => `  Unreadable: ${u}`) : []),
    `  Verdict: ${DETECTED_WORDS[r.detected]}${r.problems.length ? `: ${r.problems.join("; ")}` : ""}`,
    "",
    `LIVE DELIVERY: ${liveWords(r)}`,
    "  To check it yourself: start a ticket so two worker sessions exist, ask one to message the other, and see that it arrives. Then record that with: esspi ticket messaging-record [--note \"...\"]",
    "",
    "WHAT IS NOT ENFORCED: Claude Code has no setting that limits messaging to one ticket, and it does not document hooks for these two tools, so ESSPI cannot stop a member from messaging another session on this machine. Briefs name the members and tell workers to write only to them. That is guidance. A message can never approve, hand off, verify, integrate or publish anything: ESSPI decides from its own state and from Git.",
    "IF A MESSAGE DOES NOT ARRIVE: nothing breaks. Run esspi ticket status (the lead and every worker can); it is the record. If a worker does not answer, check its session is open and restart it with esspi ticket resume T<n> team<N>.",
  ].join("\n");
}

/** The two arguments to add after `--name <name>` (empty when isolation is not applied). */
export const isolationArgs = (plan: IsolationPlan): string[] => (plan.apply ? ["--settings", ISOLATE_SETTINGS_JSON] : []);

/** `esspi ticket messaging-record`: refuse anything but a plain developer call (callerauth already refuses Claude sessions). */
export function validateNote(note: string | undefined): string | undefined {
  if (note === undefined) return undefined;
  if (note.length > 200 || /[\u0000-\u001f]/.test(note)) throw new EsspiError("BAD_ARGS", "The note must be one line of at most 200 characters.");
  return note;
}
