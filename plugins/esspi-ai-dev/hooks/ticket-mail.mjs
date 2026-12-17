#!/usr/bin/env node
// Mail delivery for the members of a collaborative ticket (Beta.14): SessionStart (brief + everything waiting), PreToolUse (actionable mail next to the tool result) and
// UserPromptSubmit (everything waiting). It never blocks a tool call or a prompt and never fails a session.
//
// Cost control: this runs for every tool call of every Claude Code session on the machine, so before any engine code is loaded it asks two cheap questions with plain file
// reads: "is this directory inside a worktree ESSPI knows?" and, for tool calls and prompts, "does a signal file say something is waiting for this task?" (one stat).
// Sessions that are not ticket members, and members with nothing waiting, leave after about the cost of starting Node.
import { readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
const event = process.argv[2] ?? "";
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
try {
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  if (!cwd || !["SessionStart", "PreToolUse", "UserPromptSubmit"].includes(event) || input.agent_id) process.exit(0);
  const home = process.env.ESSPI_STATE_HOME ? resolve(process.env.ESSPI_STATE_HOME) : join(homedir(), ".esspi-ai-dev");
  let idx = {};
  try { idx = JSON.parse(readFileSync(join(home, "monitor-index.json"), "utf8")); } catch { process.exit(0); }
  let real = cwd; try { real = realpathSync(cwd); } catch { /* keep */ }
  let hit = null;
  for (const [wt, v] of Object.entries(idx)) { let w = wt; try { w = realpathSync(wt); } catch { /* gone */ } if ((real === w || real.startsWith(w.endsWith(sep) ? w : w + sep)) && (!hit || w.length > hit.w.length)) hit = { w, v }; }
  if (!hit) process.exit(0);
  if (event !== "SessionStart") { try { statSync(join(hit.v.stateDir, "mail", `${hit.v.taskId}.unread`)); } catch { process.exit(0); } }
  const { hookContext } = await import("../engine/hookmail.ts");
  // The hand-over is a synchronous write to stdout; the engine records the mail as shown only AFTER it returned (a crash before that leaves the mail waiting and it is shown again).
  const emit = (text) => { const out = Buffer.from(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })); let off = 0; while (off < out.length) off += writeSync(1, out, off); };
  hookContext(event, input, emit);
} catch { /* mail is best effort here: the state is the authority and the next event delivers it */ }
process.exit(0);
