#!/usr/bin/env node
// Async hook for the live workflow monitor: records agent start/stop, the current activity and session boundaries into ESSPI's own monitor files.
// It reads the event Claude Code already sends (nothing is asked of any agent), writes only under ESSPI's state folder, and can never block or fail a session.
//
// Cost control: this runs for every tool call of every Claude Code session, so it first checks (two small file reads, no engine code loaded) whether the session's
// directory is inside an ESSPI team worktree at all. Sessions elsewhere leave after about the cost of starting Node.
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
try {
  const cwd = typeof input.cwd === "string" ? input.cwd : "";
  if (!cwd) process.exit(0);
  const home = process.env.ESSPI_STATE_HOME ? resolve(process.env.ESSPI_STATE_HOME) : join(homedir(), ".esspi-ai-dev");
  let idx = {};
  try { idx = JSON.parse(readFileSync(join(home, "monitor-index.json"), "utf8")); } catch { process.exit(0); }
  let real = cwd; try { real = realpathSync(cwd); } catch { /* keep */ }
  const inside = Object.keys(idx).some((wt) => { let w = wt; try { w = realpathSync(wt); } catch { /* gone */ } return real === w || real.startsWith(w.endsWith(sep) ? w : w + sep); });
  if (!inside) process.exit(0);
  const { handleHook } = await import("../engine/livemon.ts");
  handleHook(process.argv[2] ?? "", input);
} catch { /* the monitor is optional */ }
process.exit(0);
