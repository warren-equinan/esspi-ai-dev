// UserPromptSubmit + SessionStart hook logic.
//
// Approvals are recorded here and ONLY here, from text the human typed. Hooks do not fire for
// agent-generated tool calls as "user prompts", so an agent cannot approve on a developer's behalf.
import { recordDecision } from "./approval.ts";
import { recordAuthorization, ttlMinutes } from "./authorize.ts";
import { describePending } from "./coordinator.ts";
import { resolveRepo } from "./paths.ts";
import { Store } from "./state.ts";
import { tick } from "./monitor.ts";
import { isTerminal } from "./workflow.ts";
import { sandboxStatus } from "./sandbox.ts";
import type { ApprovalType, Decision } from "./types.ts";
import { existsSync } from "node:fs";

const RE = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+(?:team\s*)?(\d+)\s+(approve|revise|reject)\s+(plan|revisions|pr|conflicts)\b(.*)$/i;

export interface PromptHookResult { additionalContext?: string }

const AUTH_PREVIEW = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+(?:team\s*)?(\d+)\s+preview(?!\s+(?:status|stop|logs)\b)\b(.*)$/i;
const AUTH_WORKSPACE = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+workspace\s+(open|enable|disable)\b(.*)$/i;
const AUTH_SANDBOX = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+sandbox\s+(require|optional)\b(.*)$/i;
const AUTH_SETUP = /^\s*\/?(?:esspi-ai-dev:)?setup\b(.*)$/i;
const flagsOf = (rest: string): string[] => [...new Set((rest.match(/--[a-z-]+/gi) ?? []).map((f) => f.toLowerCase()))];

export function handlePrompt(input: { prompt?: string; cwd?: string; agent_id?: string; agent_type?: string }): PromptHookResult {
  if (input.agent_id || input.agent_type) return {};                                   // never from inside a sub-agent; only the developer's own message counts
  const first = (input.prompt ?? "").split("\n")[0] ?? "";
  const typed = ((): { action: "preview" | "workspace" | "sandbox-policy" | "setup-apply"; scope: string; flags: string[] } | null => {
    let a: RegExpExecArray | null;
    if ((a = AUTH_PREVIEW.exec(first))) return { action: "preview", scope: a[1]!, flags: flagsOf(a[2] ?? "") };
    if ((a = AUTH_WORKSPACE.exec(first))) return { action: "workspace", scope: a[1]!.toLowerCase(), flags: [] };
    if ((a = AUTH_SANDBOX.exec(first))) return { action: "sandbox-policy", scope: a[1]!.toLowerCase(), flags: [] };
    if (AUTH_SETUP.test(first)) return { action: "setup-apply", scope: "*", flags: [] };
    return null;
  })();
  if (typed) {
    try {
      const store = new Store(resolveRepo(input.cwd ?? process.cwd()));
      recordAuthorization(store, typed);
      return { additionalContext: `[esspi] YOUR REQUEST IS RECORDED (typed by you, verified by the hook): ${typed.action} ${typed.scope === "*" ? "" : typed.scope} ${typed.flags.join(" ")}. It is valid for ${ttlMinutes(typed.action)} minutes and for ONE use, and covers only what you typed. Carry it out now; do not ask again.` };
    } catch (e) {
      return { additionalContext: `[esspi] Your request was NOT recorded (failing closed): ${(e as Error).message}` };
    }
  }
  const m = RE.exec(first);
  if (!m) return {};
  const [, team, decision, type, restRaw] = m as unknown as [string, string, string, string, string];
  let store: Store;
  try {
    store = new Store(resolveRepo(input.cwd ?? process.cwd()));
  } catch {
    return { additionalContext: "[esspi] Approval NOT recorded: this directory is not a git repository." };
  }
  let rest = restRaw.trim();
  let expectHash: string | undefined;
  const h = /^@?([0-9a-f]{6,64})\b\s*/i.exec(rest);
  if (h) { expectHash = h[1]!.toLowerCase(); rest = rest.slice(h[0].length).trim(); }
  const feedback = rest.replace(/^["'“”]|["'“”]$/g, "").trim() || [...(input.prompt ?? "").split("\n").slice(1)].join("\n").trim();
  if (decision.toLowerCase() === "revise" && !feedback) {
    return { additionalContext: `[esspi] Revision request NOT recorded: add what to change, e.g. ${m[0].trim()} "Reuse existing components".` };
  }
  try {
    const r = recordDecision(store, {
      team, type: type.toLowerCase() as ApprovalType, decision: decision.toLowerCase() as Decision,
      feedback: feedback || undefined, expectHash,
    });
    return {
      additionalContext: r.ok
        ? `[esspi] DEVELOPER DECISION RECORDED (typed by the developer, verified by the approvals hook): ${r.message}${feedback ? ` Feedback: ${feedback}` : ""} Continue the workflow for team ${team}; do not ask for this decision again.`
        : `[esspi] Decision NOT recorded: ${r.message} Tell the developer exactly this; do not proceed as if it were approved.`,
    };
  } catch (e) {
    return { additionalContext: `[esspi] Decision NOT recorded (failing closed): ${(e as Error).message}` };
  }
}

/** SessionStart: lazily reconcile with GitHub and tell the session what is waiting. */
export function handleSessionStart(input: { cwd?: string }): PromptHookResult {
  let store: Store;
  try {
    store = new Store(resolveRepo(input.cwd ?? process.cwd()));
  } catch {
    return {};
  }
  if (!existsSync(store.stateFile)) return {};
  const lines: string[] = [];
  try {
    const t = tick(store);
    if (t.changes.length) lines.push(...t.changes.map((c) => `changed: ${c}`));
    if (t.offline) lines.push(`GitHub unreachable: ${t.reason}`);
    if (store.config().sandbox.required) { const sb = sandboxStatus(store.ctx, true); if (!sb.ready) lines.push(`SANDBOX REQUIRED BUT NOT READY: ${sb.missing.join("; ")}. Run: esspi sandbox-check`); }
    for (const task of Object.values(store.read().tasks)) {
      if (isTerminal(task.state)) continue;
      const p = describePending(task);
      lines.push(`team ${task.team} [${task.state}] ${task.title}${p ? ` — ${p.what}` : ""}${task.sync.state === "STALE" ? " — target branch moved (sync stale)" : ""}`);
    }
  } catch (e) {
    lines.push(`state problem (failing closed): ${(e as Error).message}`);
  }
  return lines.length ? { additionalContext: `[esspi] Active teams in this repository:\n${lines.join("\n")}` } : {};
}
