// What the plugin's ticket SessionStart hook does (hooks/ticket-session.mjs). Kept here so it is tested like the rest of the engine; the .mjs file is a thin wrapper.
//
// It is the ONLY ticket hook. Beta.14 had two more (a delivery hook on every tool call and prompt, and an asyncRewake waiter); both belonged to the mailbox and are gone. At the start
// of a ticket member's session this hook adds one piece of text to the model's context: the worker's brief (what it may change, what it may only read, what it waits for, how to
// work and how to talk to teammates through Claude Code's own messaging) or the lead's reminder. Nothing here reads, sends or stores a message.
import { existsSync } from "node:fs";
import { ticketSessionStart } from "./launch.ts";
import { resolveRepo } from "./paths.ts";
import { Store } from "./state.ts";
import { hasTicketSchema } from "./types.ts";

export interface SessionHookInput { cwd?: string; session_id?: string; transcript_path?: string; agent_id?: string; agent_type?: string; hook_event_name?: string }

/** The additionalContext this SessionStart adds for a ticket member's own session ("" for anyone else, including sub-agents). Never throws. */
export function sessionContext(input: SessionHookInput): string {
  try {
    if (input.agent_id || input.agent_type) return "";
    const cwd = input.cwd; if (!cwd) return "";
    const store = new Store(resolveRepo(cwd));
    if (!existsSync(store.stateFile)) return "";
    if (!hasTicketSchema(store.read())) return "";
    return ticketSessionStart(store, cwd, input);
  } catch { return ""; }
}
