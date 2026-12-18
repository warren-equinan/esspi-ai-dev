// Where did a typed decision come from? (Beta.14 Phase 9)
//
// THE GAP THIS CLOSES. The approvals hook used to trust its standard input completely: anything that could run the hook script with `{"prompt":"coordinator 1 approve plan"}`
// on its input (a shell command, a nested `claude -p`, a worker's Bash) recorded a signed human approval. The hook is run by Claude Code, but Claude Code gives it NO proof
// of origin (its documentation lists the hook's input fields and offers no signature, token or channel), so the proof has to come from somewhere the caller does not control.
//
// WHAT IS CHECKED NOW, in this order, and every one must hold (failing closed, nothing is recorded otherwise):
//   1. The hook was started BY a Claude Code session (the process tree, read from /proc), that session is not a print-mode (`claude -p`) session, it was not started by another
//      session, it runs in THIS repository, it is not a ticket worker, and the session id on its own command line (when it has one) is the session the input names.
//   2. The input names a transcript file that lies under a transcript root the DEVELOPER trusts (default ~/.claude/projects; more roots only through a file in ESSPI's private
//      state folder, which no agent can write), is called <session id>.jsonl, is a regular file owned by this user and not writable by others.
//   3. That transcript, which Claude Code itself writes, contains the typed message: it is the LATEST message of kind "human" (Claude Code marks what a person typed with
//      `origin.kind = "human"`; a task notification, a sub-agent hand-back or a tool result carries another origin) and its text is the text the hook was given. Claude Code
//      writes the transcript asynchronously, so the check waits a few seconds for it before giving up (the developer then types the decision again).
//   4. The message (session id + transcript entry id) has not been used before. It is recorded as used BEFORE anything is decided, so a refused or failed decision still uses it up.
//
// WHAT THIS DOES NOT DO (said plainly, so nothing is claimed that is not enforced). The transcript format is internal to Claude Code and may change between versions
// (the check then fails closed and approvals stop working until ESSPI is updated; nothing is approved by mistake). Code that runs as the SAME operating-system user can still write
// a transcript file, start a process called claude, or edit ESSPI's files: this is protection against an AI session's tool calls (the guard also denies writes to transcripts and the
// hook scripts), not against arbitrary local code, and it is not OS-level isolation. A developer who needs a guarantee against that needs an approval channel that does not pass
// through the machine the agent runs on; see docs/BETA14-ATD-PROPOSAL.md section 28.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { sleepSync } from "./fsx.ts";
import { isInside, resolveRepo, stateHome } from "./paths.ts";
import { currentPlatform, isPrintMode, type Platform } from "./platform.ts";
import { isChild } from "./role.ts";
import { messagingPossible } from "./native.ts";
import type { Store } from "./state.ts";
import type { State, Task } from "./types.ts";
import { now } from "./util.ts";

export interface PromptInput { prompt?: string; cwd?: string; session_id?: string; transcript_path?: string; agent_id?: string; agent_type?: string; hook_event_name?: string }
export interface Evidence { session: string; prompt: string; transcript: string }
export type Provenance = { ok: true; evidence: Evidence } | { ok: false; why: string };

export const LEGACY_REFUSAL = "ESSPI cannot verify that a person typed this message: this session's transcript does not say who sent each message, and this Claude Code can receive messages from other sessions (SendMessage), which would look the same. Nothing was approved and the operation keeps waiting. To approve: update Claude Code (2.1.224 or later marks every typed message), restart this session, and type the approval again. An approval is never accepted from a message whose sender cannot be shown";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAIL_BYTES = 4 * 1024 * 1024;
const LEDGER_MAX = 400;

/** Where Claude Code keeps transcripts that THIS tool trusts. The home folder is read from the account, not from $HOME or $CLAUDE_CONFIG_DIR, which a caller can set. */
export function trustedTranscriptRoots(): string[] {
  const roots: string[] = [];
  try { roots.push(join(userInfo().homedir, ".claude", "projects")); } catch { /* no account home: only the developer's own list below */ }
  try {
    for (const line of readFileSync(join(stateHome(), "transcript-roots"), "utf8").split("\n")) {
      const l = line.trim();
      if (l && !l.startsWith("#") && isAbsolute(l)) roots.push(l);
    }
  } catch { /* no extra roots */ }
  return roots.flatMap((r) => { try { return [realpathSync(r)]; } catch { return []; } });
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The text a person typed, as one entry of the transcript records it. A slash command is stored as <command-name>/x</command-name><command-args>y</command-args>. */
export function typedText(content: unknown): string | null {
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content) {
      if (!b || typeof b !== "object") return null;
      const t = (b as { type?: string }).type;
      if (t === "tool_result" || t === "tool_use") return null;
      if (t === "text" && typeof (b as { text?: unknown }).text === "string") parts.push((b as { text: string }).text);
    }
    text = parts.join("\n");
  } else return null;
  const m = /<command-name>\s*([^<]*?)\s*<\/command-name>\s*(?:<command-args>([\s\S]*?)<\/command-args>)?/.exec(text);
  if (m && /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>/.test(text)) return norm(`${m[1]} ${m[2] ?? ""}`);
  return norm(text);
}

interface Entry { uuid: string; text: string; human: boolean; legacy: boolean; at: string }

/** The last `TAIL_BYTES` of a transcript, as parsed lines (the first, possibly cut, line is dropped). */
function tailEntries(file: string): Entry[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size; const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start); let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, start + off); if (n <= 0) break; off += n; }
    let lines = buf.subarray(0, off).toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1);
    const raw: Array<Record<string, any>> = [];
    for (const l of lines) { if (!l.trim()) continue; try { raw.push(JSON.parse(l)); } catch { /* a line being written */ } }
    const users = raw.filter((o) => o?.type === "user" && !o.isSidechain && !o.isMeta && (o.message?.role ?? "user") === "user");
    const anyOrigin = users.some((o) => o.origin && typeof o.origin === "object");        // an older Claude Code does not mark origins at all: then the shape alone decides
    const out: Entry[] = [];
    for (const o of users) {
      const text = typedText(o.message?.content);
      if (text === null) continue;                                                       // a tool result, or no text at all
      const human = anyOrigin ? o.origin?.kind === "human" : true;
      out.push({ uuid: typeof o.uuid === "string" ? o.uuid : "", text, human, legacy: !anyOrigin, at: typeof o.timestamp === "string" ? o.timestamp : "" });
    }
    return out;
  } finally { closeSync(fd); }
}

function transcriptProblem(input: PromptInput): { file: string; session: string } | string {
  const session = input.session_id;
  if (typeof session !== "string" || !UUID.test(session)) return "the input carries no valid session id";
  const tp = input.transcript_path;
  if (typeof tp !== "string" || !isAbsolute(tp)) return "the input names no transcript file";
  let file: string;
  try { file = realpathSync(tp); } catch { return "the transcript file named in the input does not exist"; }
  if (basename(file) !== `${session}.jsonl`) return "the transcript file is not the one of the session the input names";
  const roots = trustedTranscriptRoots();
  if (!roots.some((r) => file.startsWith(r + sep))) return "the transcript file is not under a folder ESSPI trusts for Claude Code transcripts (the default is ~/.claude/projects; if you keep Claude's configuration elsewhere, list its projects folder, one absolute path per line, in a file named transcript-roots inside ESSPI's state folder, `esspi paths` shows where)";
  let st: ReturnType<typeof fstatSync>;
  try { const fd = openSync(file, "r"); try { st = fstatSync(fd); } finally { closeSync(fd); } } catch { return "the transcript file cannot be read"; }
  if (!st.isFile()) return "the transcript is not a regular file";
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return "the transcript file belongs to another user";
  if ((st.mode & 0o022) !== 0) return "the transcript file is writable by other users";
  return { file, session };
}

/** Which Claude Code session started this hook, and is it one a developer could be typing into? A reason to refuse, or null. Unsupported platforms cannot be judged and are not refused for this. */
export function sessionProblem(store: Store, s: State, input: PromptInput, platform: Platform): string | null {
  if (!platform.supported) return null;
  const o = platform.owningSession(process.pid);
  if (!o.ok) return "this was not started by a Claude Code session (a hook script run from a terminal or a shell command is not a developer's message)";
  const sess = o.session;
  if (isPrintMode(sess.argv ?? sess.cmd)) return "the session is a non-interactive (print mode) Claude Code run, which nobody types into";
  const parent = platform.parentOf?.(sess.pid);
  if (parent && platform.owningSession(parent).ok) return "the session was started by another Claude Code session, not by the developer";
  const argv = sess.argv ?? sess.cmd;
  if (!argv.includes("--fork-session")) {
    const i = argv.findIndex((a) => /^(--session-id|--resume|-r)$/.test(a));
    const named = i >= 0 ? argv[i + 1] : argv.map((a) => /^--(?:session-id|resume)=(.+)$/.exec(a)?.[1]).find(Boolean);
    if (named && UUID.test(named) && named.toLowerCase() !== String(input.session_id).toLowerCase()) return "the session's own command line names a different session than the input does";
  }
  try {
    if (resolveRepo(sess.cwd).commonDir !== store.ctx.commonDir) return "the session runs in another repository";
  } catch { return "the session's directory is not in this repository"; }
  const t = taskAt(s, sess.cwd);
  if (t && isChild(t)) return "a ticket worker's session cannot receive the developer's decisions: they are typed in the lead's or your own session";
  return null;
}

function taskAt(s: State, cwd: string): Task | null {
  let best: Task | null = null;
  for (const t of Object.values(s.tasks)) if (t.worktree && isInside(cwd, t.worktree) && (!best || t.worktree.length > best.worktree.length)) best = t;
  return best;
}

/**
 * Judge one typed message. `waitMs` is how long to wait for Claude Code to write the message into its transcript (default 4 s; the tests use 0).
 * Pure with respect to state: the message is not marked used here (see consumePrompt), so a refusal for a missing proof does not burn a message that may still arrive.
 */
export function verifyPrompt(store: Store, input: PromptInput, o: { platform?: Platform; waitMs?: number; messagingPossible?: boolean } = {}): Provenance {
  if (input.agent_id || input.agent_type) return { ok: false, why: "a sub-agent's prompt is never the developer's message" };
  const prompt = typeof input.prompt === "string" ? input.prompt : "";
  if (!prompt.trim()) return { ok: false, why: "the message is empty" };
  const platform = o.platform ?? currentPlatform();
  const tp = transcriptProblem(input);
  if (typeof tp === "string") return { ok: false, why: tp };
  let sp: string | null;
  try { sp = sessionProblem(store, store.read(), input, platform); } catch (e) { sp = `the session could not be checked (${(e as Error).message})`; }
  if (sp) return { ok: false, why: sp };
  const want = norm(prompt); const deadline = Date.now() + Math.max(0, o.waitMs ?? 4000);
  let seen = "the typed message is not in the session's transcript";
  for (;;) {
    let entries: Entry[] = [];
    try { entries = tailEntries(tp.file); } catch { seen = "the transcript could not be read"; }
    const humans = entries.filter((e) => e.human);
    const last = humans[humans.length - 1];
    if (last && last.text === want) {
      // Beta.15. A transcript in which NOTHING is marked with an origin was written by a Claude Code that does not say who sent a message; there the shape alone made a message "typed". With
      // native cross-session messaging (SendMessage) another session's message can arrive as a user message through the very same hook, so in that case the shape proves nothing: the
      // decision is refused, nothing is recorded, the message is not used up, and the developer is told exactly what to do. A Claude Code that cannot deliver such messages keeps the old rule.
      if (last.legacy && (o.messagingPossible ?? messagingPossible())) return { ok: false, why: LEGACY_REFUSAL };
      const id = last.uuid || createHash("sha256").update(`${tp.session}\n${last.at}\n${last.text}`).digest("hex").slice(0, 32);
      return { ok: true, evidence: { session: tp.session, prompt: id, transcript: tp.file } };
    }
    if (last) seen = humans.some((e) => e.text === want) ? "the message is not the latest one typed in this session (an older message cannot be applied again)" : "the typed message is not in the session's transcript";
    if (Date.now() >= deadline) return { ok: false, why: seen };
    sleepSync(100);
  }
}

/** Mark a typed message as used. False when it already was (a replay). Called BEFORE anything is decided, so a refused decision still uses the message up. */
export function consumePrompt(store: Store, e: Evidence, outcome: string): boolean {
  const k = `${e.session}:${e.prompt}`;
  return store.mutate((s) => {
    const l = s.promptLedger ?? [];
    if (l.some((x) => x.k === k)) return false;
    s.promptLedger = [...l, { k, at: now(), outcome }].slice(-LEDGER_MAX);
    return true;
  });
}

/** Every folder Claude Code may keep transcripts in, as far as the guard can tell (the account's default, $CLAUDE_CONFIG_DIR, and the developer's own extra roots). */
function projectsRoots(): string[] {
  const roots: string[] = [];
  try { roots.push(join(userInfo().homedir, ".claude", "projects")); } catch { /* none */ }
  if (process.env.CLAUDE_CONFIG_DIR) roots.push(join(resolve(process.env.CLAUDE_CONFIG_DIR), "projects"));
  roots.push(...trustedTranscriptRoots());
  return roots;
}
/** Is `p` inside a Claude Code projects folder, other than the auto-memory folders (memory/), which sessions legitimately write? Used by the guard for WRITES. */
export function isTranscriptTree(p: string): boolean {
  const q = resolve(p);
  const dirOf = existsSync(dirname(q)) ? join(realpathSync(dirname(q)), basename(q)) : q;
  return projectsRoots().some((r) => (isInside(q, r) || isInside(dirOf, r)) && !/(^|[\\/])memory([\\/]|$)/.test(q.slice(resolve(r).length)));
}
/** Is `p` a transcript file (a .jsonl inside a projects folder)? Agents neither write nor read these through the shell: the Read tool remains for the developer's own diagnostics. */
export function isTranscriptFile(p: string): boolean { return /\.jsonl$/.test(p) && isTranscriptTree(p); }
