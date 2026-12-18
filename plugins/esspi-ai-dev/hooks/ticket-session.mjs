#!/usr/bin/env node
// The ticket member's SessionStart (Beta.15): the worker's brief, or the lead's reminder. It never blocks a session and never fails one. This is the only ticket hook: Beta.14's
// mailbox delivery and idle-session waiter hooks are gone (tickets talk through Claude Code's own cross-session messaging, which ESSPI neither carries nor reads).
//
// Cost control: this runs at the start of every Claude Code session on the machine, so before any engine code is loaded it asks one cheap question with plain file reads: "is this
// directory inside a worktree ESSPI knows, and does that repository hold ticket state?" Sessions that are not ticket members leave after about the cost of starting Node.
import { readFileSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
try {
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  if (!cwd || input.agent_id) process.exit(0);
  const home = process.env.ESSPI_STATE_HOME ? resolve(process.env.ESSPI_STATE_HOME) : join(homedir(), ".esspi-ai-dev");
  let idx = {};
  try { idx = JSON.parse(readFileSync(join(home, "monitor-index.json"), "utf8")); } catch { process.exit(0); }
  let real = cwd; try { real = realpathSync(cwd); } catch { /* keep */ }
  let hit = null;
  for (const [wt, v] of Object.entries(idx)) { let w = wt; try { w = realpathSync(wt); } catch { /* gone */ } if ((real === w || real.startsWith(w.endsWith(sep) ? w : w + sep)) && (!hit || w.length > hit.w.length)) hit = { w, v }; }
  if (!hit) process.exit(0);
  // Not a ticket member (an independent team, or no collaborative state at all): leave before loading any engine code.
  let st = null; try { st = JSON.parse(readFileSync(join(hit.v.stateDir, "state.json"), "utf8")); } catch { process.exit(0); }
  if (!(st?.schema >= 2) || !st.tasks?.[hit.v.taskId]?.ticket) process.exit(0);
  const { sessionContext } = await import("../engine/hooksession.ts");
  const text = sessionContext(input);
  if (text) { const out = Buffer.from(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } })); let off = 0; while (off < out.length) off += writeSync(1, out, off); }
} catch { /* the brief is best effort here: ESSPI's state, not this text, decides what a worker may do */ }
process.exit(0);
