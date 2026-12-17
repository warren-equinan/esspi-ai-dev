#!/usr/bin/env node
// UserPromptSubmit hook: records developer decisions typed as messages. Never blocks normal prompts.
import { readFileSync, writeSync } from "node:fs";
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
try {
  const { recordHookActivity } = await import("../engine/metrics.ts");
  recordHookActivity(input, "session");
  const { handleVerifiedPrompt } = await import("../engine/hooks.ts");
  const r = handleVerifiedPrompt(input);
  if (r.additionalContext) writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: r.additionalContext } }));
} catch (e) {
  writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: `[esspi] approvals hook error (nothing was approved): ${e.message}` } }));
}
process.exit(0);
