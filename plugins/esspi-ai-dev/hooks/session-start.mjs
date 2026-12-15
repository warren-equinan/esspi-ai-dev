#!/usr/bin/env node
// SessionStart hook: lazily reconcile with the Git host and show what is waiting. Never blocks the session.
import { readFileSync, writeSync } from "node:fs";
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
try {
  const { recordHookActivity } = await import("../engine/metrics.ts");
  recordHookActivity(input, "session");
  (await import("../engine/statusline-setup.ts")).refreshRenderer();      // keep the live monitor's stable renderer copy in step with this plugin version
  const { handleSessionStart } = await import("../engine/hooks.ts");
  const r = handleSessionStart(input);
  if (r.additionalContext) writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: r.additionalContext } }));
} catch { /* never block a session on a monitor problem */ }
process.exit(0);
