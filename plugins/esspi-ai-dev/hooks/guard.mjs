#!/usr/bin/env node
// PreToolUse hook: thin wrapper over engine/guard.ts. Any internal error fails closed for risky tools.
import { readFileSync, writeSync } from "node:fs";
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8")); } catch { process.exit(0); }
try {
  const { decide } = await import("../engine/guard.ts");
  const v = decide(input);
  if (v.decision === "allow" && (input.tool_name === "Agent" || input.tool_name === "Task")) {
    const { recordHookActivity } = await import("../engine/metrics.ts");
    recordHookActivity(input, "agent-call");
  }
  if (v.decision === "deny") {
    writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: v.reason } }));
  }
} catch (e) {
  const risky = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "Agent", "Task"].includes(input.tool_name);
  if (risky && process.env.ESSPI_GUARD_FAIL_OPEN !== "1") {
    writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `[esspi] guard error, failing closed: ${e.message}` } }));
  }
}
process.exit(0);
