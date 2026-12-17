// UserPromptSubmit + SessionStart hook logic.
//
// Approvals are recorded here and ONLY here, from text the human typed. Hooks do not fire for
// agent-generated tool calls as "user prompts", so an agent cannot approve on a developer's behalf.
import { recordDecision } from "./approval.ts";
import { recordAuthorization, recordTaskPreviewAuth, ttlMinutes } from "./authorize.ts";
import { describePending } from "./coordinator.ts";
import { resolveRepo } from "./paths.ts";
import { markHook } from "./conflictlease.ts";
import { Store } from "./state.ts";
import { tick } from "./monitor.ts";
import { ensureWatcher } from "./watcher.ts";
import { formatNotes, markDelivered, notify, unseenFor } from "./notify.ts";
import { isInside } from "./paths.ts";
import { isTerminal } from "./workflow.ts";
import { jobLine } from "./conflictjob.ts";
import type { ApprovalType, Decision } from "./types.ts";
import { existsSync } from "node:fs";

const RE = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+(?:team\s*)?(\d+)\s+(approve|revise|reject)\s+(plan|revisions|pr|conflicts)\b(.*)$/i;

export interface PromptHookResult { additionalContext?: string }

const AUTH_PREVIEW = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+(?:team\s*)?(\d+)\s+preview(?!\s+(?:status|stop|logs)\b)\b(.*)$/i;
const AUTH_REPAIR = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+(?:team\s*)?(\d+)\s+repair\s+completion\b/i;
const AUTH_WORKSPACE = /^\s*\/?(?:esspi-ai-dev:)?coordinator\s+workspace\s+(open|enable|disable)\b(.*)$/i;
const AUTH_MONITOR = /^\s*\/esspi-ai-dev:monitor\s+(enable|disable)\b/i;          // the slash command only: ordinary text such as "monitor disable logging" must never record a request
const AUTH_SETUP = /^\s*\/?(?:esspi-ai-dev:)?setup\b(.*)$/i;
const flagsOf = (rest: string): string[] => [...new Set((rest.match(/--[a-z-]+/gi) ?? []).map((f) => f.toLowerCase()))];

export function handlePrompt(input: { prompt?: string; cwd?: string; agent_id?: string; agent_type?: string }): PromptHookResult {
  if (input.agent_id || input.agent_type) return {};                                   // never from inside a sub-agent; only the developer's own message counts
  const first = (input.prompt ?? "").split("\n")[0] ?? "";
  const typed = ((): { action: "preview" | "workspace" | "setup-apply" | "statusline" | "complete-repair"; scope: string; flags: string[] } | null => {
    let a: RegExpExecArray | null;
    if ((a = AUTH_PREVIEW.exec(first))) return { action: "preview", scope: a[1]!, flags: flagsOf(a[2] ?? "") };
    if ((a = AUTH_REPAIR.exec(first))) return { action: "complete-repair", scope: a[1]!, flags: [] };
    if ((a = AUTH_WORKSPACE.exec(first))) return { action: "workspace", scope: a[1]!.toLowerCase(), flags: [] };
    if ((a = AUTH_MONITOR.exec(first))) return { action: "statusline", scope: a[1]!.toLowerCase(), flags: [] };
    if ((a = AUTH_SETUP.exec(first))) {
      const id = /\bapprove\s+@?([0-9a-f]{8})\b/i.exec(a[1] ?? "")?.[1];            // "/esspi-ai-dev:setup approve <id>" names one exact proposal (the setup pull request)
      return { action: "setup-apply", scope: "*", flags: id ? [`hash:${id.toLowerCase()}`] : [] };
    }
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
  if (!m) return ambient(input.cwd ?? process.cwd());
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
    let next = "";
    if (r.ok && type.toLowerCase() === "plan" && decision.toLowerCase() === "approve") {
      const a = recordTaskPreviewAuth(store, team);
      next = a ? " This approval also authorized the 'Local preview' shown in the plan: start it yourself with 'esspi preview start team" + team + " --auto' after verification passes." : "";
    }
    if (r.ok && type.toLowerCase() === "pr" && decision.toLowerCase() === "approve") {
      next = r.task?.state === "COMPLETING"
        ? ` This approval authorizes BOTH Blueprint's /complete AND the push + PR (never a merge). Run 'esspi complete-begin team${team}' now and follow it: run /complete (this approval is its commit approval), then 'esspi complete-record', then 'esspi publish'. If a completion is already running in another session, complete-begin refuses; do not start a second one.`
        : ` This approval authorizes the push + PR (never a merge); Blueprint's /complete is not needed (${r.task?.completion ? "already done and still valid" : "no Blueprint spec to archive, or already archived"}). Run 'esspi publish team${team}'.`;
    }
    if (r.ok && type.toLowerCase() === "pr" && (decision.toLowerCase() === "revise" || (decision.toLowerCase() === "reject" && feedback))) {
      next = ` Classify the request and route it: 'esspi feedback-route team${team} minor' (small, inside the approved plan's files and requirements; applied without Revision Approval), '... substantive' (a bigger technical change; needs the developer's Revision Approval), or '... material' (it changes the requirements or acceptance criteria; back to planning for a fresh Plan Approval). When unsure, choose the stricter route. Never split a substantive change into small ones.`;
    }
    return {
      additionalContext: r.ok
        ? `[esspi] DEVELOPER DECISION RECORDED (typed by the developer, verified by the approvals hook): ${r.message}${feedback ? ` Feedback: ${feedback}` : ""} Continue the workflow for team ${team}; do not ask for this decision again.${next}`
        : `[esspi] Decision NOT recorded: ${r.message} Tell the developer exactly this; do not proceed as if it were approved.`,
    };
  } catch (e) {
    return { additionalContext: `[esspi] Decision NOT recorded (failing closed): ${(e as Error).message}` };
  }
}

/** One line for a team's open conflict job: what it is and what to do (queue mode: the session takes it up at its checkpoint). */
function jobHint(task: import("./types.ts").Task): string {
  const j = task.conflictJob;
  if (!j || ["resolved", "published", "superseded", "failed"].includes(j.state)) return "";
  const line = jobLine(task);
  return line ? ` — ${line}${j.state === "queued" || j.state === "needs-approval" ? `; at a safe checkpoint run: esspi conflict-job begin team${task.team}` : ""}` : "";
}

/** SessionStart: lazily reconcile with the Git host and tell the session what is waiting. */
export function handleSessionStart(input: { cwd?: string }): PromptHookResult {
  if (process.env.ESSPI_JOB_TOKEN) {
    try { markHook(new Store(resolveRepo(input.cwd ?? process.cwd())).ctx.stateDir, process.env.ESSPI_JOB_TOKEN, "session"); } catch { /* no repository: nothing to prove */ }
    return {};
  }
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
    if (t.offline) lines.push(`Git host unreachable: ${t.reason}`);
    for (const task of Object.values(store.read().tasks)) {
      if (isTerminal(task.state)) continue;
      const p = describePending(task);
      lines.push(`team ${task.team} [${task.state}] ${task.title}${p ? ` — ${p.what}` : ""}${task.sync.state === "STALE" ? " — target branch moved (sync stale)" : ""}${jobHint(task)}${task.state === "COMPLETING" ? ` — Blueprint's /complete is authorized and in progress (or interrupted): run 'esspi complete-status team${task.team}', then 'esspi complete-begin team${task.team}'; never start /complete without it` : ""}`);
    }
    if (lines.length) { const st = ensureWatcher(store); lines.push(st.line); }
    const amb = ambient(input.cwd ?? process.cwd()).additionalContext;
    if (amb) lines.push(amb);
  } catch (e) {
    lines.push(`state problem (failing closed): ${(e as Error).message}`);
  }
  return lines.length ? { additionalContext: `[esspi] Active teams in this repository:\n${lines.join("\n")}` } : {};
}

/**
 * Every ordinary message in a repository with active teams: make sure monitoring is running, say so plainly when it is NOT, and hand over notifications this reader
 * has not seen (a merged PR, an automatic sync, a conflict). A session in a team's worktree hears about its own team; the developer's own checkout hears about all.
 */
export function ambient(cwd: string): PromptHookResult {
  if (process.env.ESSPI_JOB_TOKEN) return {};
  try {
    const store = new Store(resolveRepo(cwd));
    if (!existsSync(store.stateFile)) return {};
    const s0 = store.read();
    if (!Object.values(s0.tasks).some((t) => !isTerminal(t.state))) return {};
    const st = ensureWatcher(store);
    if (!st.active) store.mutate((s) => notify(s, { level: "warn", text: st.line }));
    const mine = Object.values(s0.tasks).find((t) => !isTerminal(t.state) && isInside(cwd, t.worktree));
    const who = mine ? mine.team : "main";
    const notes = unseenFor(store.read(), who);
    if (!notes.length) return {};
    store.mutate((s) => markDelivered(s, who, notes.map((n) => n.id)));
    return { additionalContext: `[esspi] Since you last looked:\n${formatNotes(notes)}` };
  } catch { return {}; }
}
