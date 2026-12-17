// What the plugin's mail hooks do (hooks/ticket-mail.mjs, hooks/ticket-wake.mjs). Kept here so it is tested like the rest of the engine; the .mjs files are thin wrappers.
//
// Delivery tiers, cheapest first, none of them a model call:
//   SessionStart       the worker's brief (once per session) and everything waiting.
//   PreToolUse         ACTIONABLE mail, next to the tool result of the session's own tool calls (documented: hook `additionalContext`). Sub-agents are skipped: the mail is for the
//                      team's session, and a sub-agent that happened to see it first would swallow it.
//   UserPromptSubmit   everything waiting (routine status included), when the developer next talks to the session.
//   wake-up            an idle session is woken by the plugin's asyncRewake hook (a small non-AI waiter process, hooks/ticket-wake.mjs) ONLY for an actionable message that has not
//                      been shown, at most once per wake interval and at most `maxWakesPerSession` times. Whether the wake works is not something mail correctness depends on:
//                      the three tiers above always remain.
import { existsSync, mkdirSync, watch } from "node:fs";
import { ticketSessionStart } from "./launch.ts";
import { callerOf, deliverVia, mailDir, runWaiter, type WaiterIO } from "./mailbox.ts";
import { resolveRepo } from "./paths.ts";
import { Store } from "./state.ts";

export interface MailHookInput { cwd?: string; session_id?: string; transcript_path?: string; agent_id?: string; agent_type?: string; hook_event_name?: string }
type Opened = { store: Store; taskId: string } | null;

function open(input: MailHookInput): Opened {
  const cwd = input.cwd; if (!cwd) return null;
  let store: Store; try { store = new Store(resolveRepo(cwd)); } catch { return null; }
  if (!existsSync(store.stateFile)) return null;
  const s = store.read(); if (s.schema !== 2) return null;
  const me = callerOf(s, cwd); return me?.ticket ? { store, taskId: me.id } : null;
}

/**
 * The additionalContext this hook event adds for a ticket member's own session ("" for anyone else, including sub-agents). Never throws. `emit` is the hand-over: the hook script
 * writes the text out synchronously inside it, and only then is the delivery recorded as shown (a crash before that leaves the mail waiting, to be shown again).
 */
export function hookContext(event: "SessionStart" | "PreToolUse" | "UserPromptSubmit", input: MailHookInput, emit?: (text: string) => void): string {
  try {
    if (input.agent_id || input.agent_type) return "";
    const o = open(input); if (!o) return "";
    if (event === "SessionStart") return ticketSessionStart(o.store, input.cwd!, input, emit);
    return deliverVia(o.store, o.taskId, event === "PreToolUse" ? "tool" : "prompt", (t) => emit?.(t))?.text ?? "";
  } catch { return ""; }
}

/** An fs.watch-based sleep: wakes early when anything in the mail folder changes; falls back to a plain timer where watching is unavailable. */
export function watchingSleep(dir: string): (ms: number) => Promise<void> {
  return (ms) => new Promise<void>((resolve) => {
    let w: ReturnType<typeof watch> | null = null; let done = false;
    const end = (): void => { if (done) return; done = true; clearTimeout(t); try { w?.close(); } catch { /* closed */ } resolve(); };
    const t = setTimeout(end, ms);
    try { mkdirSync(dir, { recursive: true }); w = watch(dir, { persistent: false }, () => end()); w.on("error", end); } catch { /* the timer alone */ }
  });
}

export const WAIT_DEFAULTS = { ttlMs: 55 * 60_000, pollMs: 15_000 } as const;
/** Run (and, when asked to again, replace) this session's waiter. Exit 2 with text = wake the session; exit 0 = nothing (expired, replaced, used up, switched off, no ticket). */
export async function hookWaiter(input: MailHookInput, io?: Partial<WaiterIO>): Promise<{ exit: 0 | 2; text?: string; why: string; confirm?: () => void }> {
  try {
    if (input.agent_id || input.agent_type) return { exit: 0, why: "a sub-agent does not wait" };
    const o = open(input); if (!o) return { exit: 0, why: "not a ticket member's session" };
    return await runWaiter(o.store, o.taskId, input.session_id, { now: Date.now, sleep: watchingSleep(mailDir(o.store)), ...WAIT_DEFAULTS, ...io });
  } catch (e) { return { exit: 0, why: `waiter ended: ${(e as Error).message}` }; }
}
