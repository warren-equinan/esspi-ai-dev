// Where did a typed decision come from? (Beta.14 Phase 9)
//
// THE GAP THIS CLOSES. The approvals hook used to trust its standard input completely: anything that could run the hook script with `{"prompt":"coordinator 1 approve plan"}`
// on its input (a shell command, a nested `claude -p`, a worker's Bash) recorded a signed human approval. The hook is run by Claude Code, but Claude Code gives it NO proof
// of origin (its documentation lists the hook's input fields and offers no signature, token or channel), so the proof has to come from somewhere the caller does not control.
//
// BETA.16: THE ORDER OF EVENTS. Claude Code runs the UserPromptSubmit hook BEFORE it writes the typed message into the transcript (the entry is stamped ~10-30 ms after the hook returns, and a
// new session's transcript file does not exist yet). So the hook cannot prove anything about the message it is handling: it records a CLAIM (claims.ts) and the proof below is looked for
// when ESSPI next runs, in `findProof`. Everything else in this file is unchanged in what it demands.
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
import { isInside, realish, resolveRepo, stateHome } from "./paths.ts";
import { currentPlatform, isPrintMode, type Platform } from "./platform.ts";
import { isChild } from "./role.ts";
import { messagingPossible } from "./native.ts";
import type { Store } from "./state.ts";
import type { State, Task } from "./types.ts";

export interface PromptInput { prompt?: string; cwd?: string; session_id?: string; transcript_path?: string; agent_id?: string; agent_type?: string; hook_event_name?: string }
export interface Evidence { session: string; prompt: string; transcript: string }
export type Provenance = { ok: true; evidence: Evidence } | { ok: false; why: string };

export const LEGACY_REFUSAL = "ESSPI cannot verify that a person typed this message: this session's transcript does not say who sent each message, and this Claude Code can receive messages from other sessions (SendMessage), which would look the same. Nothing was approved and the operation keeps waiting. To approve: update Claude Code (2.1.224 or later marks every typed message), restart this session, and type the approval again. An approval is never accepted from a message whose sender cannot be shown";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAIL_BYTES = 4 * 1024 * 1024;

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

export interface Entry { uuid: string; text: string; human: boolean; legacy: boolean; at: string; /** Where its line starts in the file. */ offset: number; /** What marked it: origin.kind, or "none". */ origin: string }

/** The last `TAIL_BYTES` of a transcript, as parsed entries (the first, possibly cut, line is dropped; a line still being written is skipped). */
export function readEntries(file: string): Entry[] {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size; const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start); let off = 0;
    while (off < buf.length) { const n = readSync(fd, buf, off, buf.length - off, start + off); if (n <= 0) break; off += n; }
    const raw: Array<{ o: Record<string, any>; offset: number }> = [];
    let pos = 0, first = true;
    while (pos < off) {
      const nl = buf.indexOf(10, pos); const end = nl < 0 ? off : nl;
      if (!(first && start > 0)) { const t = buf.subarray(pos, end).toString("utf8"); if (t.trim()) { try { raw.push({ o: JSON.parse(t), offset: start + pos }); } catch { /* a line being written */ } } }
      first = false; pos = nl < 0 ? off : nl + 1;
    }
    const users = raw.filter(({ o }) => o?.type === "user" && !o.isSidechain && !o.isMeta && (o.message?.role ?? "user") === "user");
    const anyOrigin = users.some(({ o }) => o.origin && typeof o.origin === "object");      // an older Claude Code does not mark origins at all: then the shape alone decides
    const out: Entry[] = [];
    for (const { o, offset } of users) {
      const text = typedText(o.message?.content);
      if (text === null) continue;                                                       // a tool result, or no text at all
      const kind = o.origin && typeof o.origin === "object" && typeof o.origin.kind === "string" ? (o.origin.kind as string) : "none";
      const human = anyOrigin ? kind === "human" : true;
      out.push({ uuid: typeof o.uuid === "string" ? o.uuid : "", text, human, legacy: !anyOrigin, at: typeof o.timestamp === "string" ? o.timestamp : "", offset, origin: kind });
    }
    return out;
  } finally { closeSync(fd); }
}

/**
 * The transcript a session names, judged. `allowMissing`: at the moment the hook runs, a brand-new session has no transcript file yet (Claude Code creates it after the hook returns), so
 * the PATH is judged (absolute, the session's own file name, under a folder ESSPI trusts, resolved through symbolic links) and the file's own properties are judged later, when it exists.
 */
export type TranscriptRef = { file: string; session: string; exists: boolean };
export function transcriptRef(sessionId: unknown, tp: unknown, o: { allowMissing: boolean }): TranscriptRef | string {
  const session = sessionId;
  if (typeof session !== "string" || !UUID.test(session)) return "the input carries no valid session id";
  if (typeof tp !== "string" || !isAbsolute(tp)) return "the input names no transcript file";
  let file: string; let exists = true;
  try { file = realpathSync(tp); } catch { if (!o.allowMissing) return "the transcript file named in the input does not exist"; file = realish(tp); exists = false; }
  if (basename(file) !== `${session}.jsonl`) return "the transcript file is not the one of the session the input names";
  const roots = trustedTranscriptRoots();
  if (!roots.some((r) => file.startsWith(r + sep))) return "the transcript file is not under a folder ESSPI trusts for Claude Code transcripts (the default is ~/.claude/projects; if you keep Claude's configuration elsewhere, list its projects folder, one absolute path per line, in a file named transcript-roots inside ESSPI's state folder, `esspi paths` shows where)";
  if (!exists) return { file, session, exists };
  let st: ReturnType<typeof fstatSync>;
  try { const fd = openSync(file, "r"); try { st = fstatSync(fd); } finally { closeSync(fd); } } catch { return "the transcript file cannot be read"; }
  if (!st.isFile()) return "the transcript is not a regular file";
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return "the transcript file belongs to another user";
  if ((st.mode & 0o022) !== 0) return "the transcript file is writable by other users";
  return { file, session, exists };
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

/** How long a claim may wait for its proof, how far before it a proof may be stamped (clock rounding), and how long after it (a slow hook). */
export const CLAIM_TTL_MS = 120_000, PROOF_SKEW_MS = 2_000, PROOF_WINDOW_MS = 60_000, DUPLICATE_SKEW_MS = 1_000;

/** The id a typed message is used up under: the transcript entry's own id, else a hash of what identifies it. */
export const entryKey = (session: string, e: Entry): string => e.uuid || createHash("sha256").update(`${session}\n${e.at}\n${e.text}`).digest("hex").slice(0, 32);

export type Proof = { kind: "match"; evidence: Evidence } | { kind: "refuse"; why: string } | { kind: "none"; why: string; /** The only matching message was already used: this claim is a duplicate or a replay. */ used?: true };

/**
 * Is there a message in this session's transcript that a PERSON typed, with exactly this text, written AFTER the claim was made (not an older identical one), and not used before?
 * `used` holds the keys (session:entry) already used. Pure: nothing is marked here. When several fit, the one stamped closest to the claim wins, so a stray claim cannot take a later,
 * different request's message.
 */
export function findProof(c: { session: string; prompt: string; at: string; offset: number }, file: string, entries: Entry[], used: ReadonlySet<string>, o: { messagingPossible?: boolean } = {}): Proof {
  const want = norm(c.prompt); const at = Date.parse(c.at);
  let notHuman = 0, older = 0, usedBefore = 0; const origins = new Set<string>();
  const cands: Entry[] = [];
  for (const e of entries) {
    if (e.text !== want) continue;
    if (!e.human) { notHuman++; origins.add(e.origin); continue; }
    const ts = Date.parse(e.at);
    // A message that was already used counts as THIS claim's duplicate (a second copy of the hook, a replay) only when it was stamped at or after the claim began: the first copy's entry is
    // written just after both hooks started. One stamped earlier is the developer's PREVIOUS message, and this claim is for a new one that has not been written yet (they typed it again).
    if (used.has(`${c.session}:${entryKey(c.session, e)}`)) { if (!Number.isFinite(ts) || ts >= at - DUPLICATE_SKEW_MS) usedBefore++; else older++; continue; }
    const fresh = Number.isFinite(ts) ? ts >= at - PROOF_SKEW_MS && ts <= at + PROOF_WINDOW_MS : e.offset >= c.offset;
    // A message already in the transcript when the claim was made (an older Claude Code, or a hook that ran late) counts only if it is still the LATEST thing the person typed: once they
    // typed something else, it is an older message and is never applied.
    const superseded = Number.isFinite(at) && entries.some((x) => x.human && x !== e && x.offset > e.offset && Date.parse(x.at) <= at);
    if (!fresh || superseded) { older++; continue; }
    cands.push(e);
  }
  if (cands.length) {
    cands.sort((x, y) => Math.abs(Date.parse(x.at) - at) - Math.abs(Date.parse(y.at) - at));
    const e = cands[0]!;
    // A transcript in which NOTHING is marked with an origin was written by a Claude Code that does not say who sent a message; there the shape alone made a message "typed". With native
    // cross-session messaging another session's message can arrive as a user message, so the shape proves nothing: refused, with the exact remedy.
    if (e.legacy && (o.messagingPossible ?? messagingPossible())) return { kind: "refuse", why: LEGACY_REFUSAL };
    return { kind: "match", evidence: { session: c.session, prompt: entryKey(c.session, e), transcript: file } };
  }
  if (usedBefore) return { kind: "none", why: "the only matching message was already used once (a message is applied one time)", used: true };
  if (older) return { kind: "none", why: "only an OLDER identical message exists in the transcript; an older message is never applied again" };
  if (notHuman) return { kind: "none", why: `a message with this text exists but it was not typed by a person (it came from: ${[...origins].join(", ")})` };
  return { kind: "none", why: "the typed message has not appeared in the session's transcript" };
}

/**
 * Can this prompt become a claim at all? Everything that does not need the message itself: it is not a sub-agent's, the transcript NAMED is Claude Code's for this session in a trusted
 * folder (it may not exist yet), the hook was started by an interactive Claude Code session in THIS repository that is not a worker. A reason to refuse, or what the claim records.
 */
export function claimProblem(store: Store, input: PromptInput, o: { platform?: Platform } = {}): { session: string; file: string; offset: number } | string {
  if (input.agent_id || input.agent_type) return "a sub-agent's prompt is never the developer's message";
  if (typeof input.prompt !== "string" || !input.prompt.trim()) return "the message is empty";
  if (input.prompt.length > 65_536) return "the message is too long to be a decision";
  const platform = o.platform ?? currentPlatform();
  const t = transcriptRef(input.session_id, input.transcript_path, { allowMissing: true });
  if (typeof t === "string") return t;
  let sp: string | null;
  try { sp = sessionProblem(store, store.read(), input, platform); } catch (e) { sp = `the session could not be checked (${(e as Error).message})`; }
  if (sp) return sp;
  let offset = 0; if (t.exists) { try { const fd = openSync(t.file, "r"); try { offset = fstatSync(fd).size; } finally { closeSync(fd); } } catch { offset = 0; } }
  return { session: t.session, file: t.file, offset };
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
