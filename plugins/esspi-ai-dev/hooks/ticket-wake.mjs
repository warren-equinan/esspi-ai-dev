#!/usr/bin/env node
// The idle-session waiter (Beta.14): an asyncRewake hook, started at SessionStart and started again at every Stop. It is a small non-AI process: it waits on the mailbox folder
// (fs.watch, with a slow timer as a backstop), asks the engine whether a wake-up is allowed (an ACTIONABLE message not yet shown, at most one wake per interval, at most N wakes
// per session), and when it is, prints the engine-rendered, sanitised message on stderr and exits 2, which is what wakes an idle session. In every other case it exits 0 (the
// hook's timeout, a newer waiter replacing this one, wake-ups used up or switched off, the task ended): the mail then waits and is delivered at the session's next hook event.
// It makes no model call, polls no model, simulates no keystrokes, and a session that is not a ticket member leaves immediately.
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
  if (st?.schema !== 2 || !st.tasks?.[hit.v.taskId]?.ticket) process.exit(0);
  const { hookWaiter } = await import("../engine/hookmail.ts");
  const r = await hookWaiter(input);
  if (r.exit === 2 && r.text) {
    // Write first, record second: if this process dies between the two, the message is still queued and is shown again (at-least-once), never lost.
    const out = Buffer.from(`${r.text}\n`); let off = 0; while (off < out.length) off += writeSync(2, out, off);
    try { r.confirm?.(); } catch { /* shown but not recorded: it will be shown once more */ }
    process.exit(2);
  }
} catch { /* a waiter that fails simply does not wake anyone; delivery at the next hook event remains */ }
process.exit(0);
