// Runs the real Claude Code CLI headlessly and reads the numbers IT reports (tokens, cost, timings). Never estimates.
import { spawn } from "node:child_process";
import type { ClaudeCall, Usage } from "./types.ts";

export const SIMULATED = (): boolean => Boolean(process.env.ESSPI_BENCH_CLAUDE_BIN);
const z = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });

export interface ClaudeOpts {
  cwd: string; prompt: string; pluginDir?: string; resume?: string; maxBudgetUsd?: number; allowedTools?: string[];
  permissionMode?: string; model?: string; maxTurns?: number; env?: Record<string, string>; timeoutMs?: number;
}

export function runClaude(o: ClaudeOpts): Promise<ClaudeCall> {
  const bin = process.env.ESSPI_BENCH_CLAUDE_BIN || "claude";
  const args = ["-p", "--output-format", "json"];
  if (o.pluginDir) args.push("--plugin-dir", o.pluginDir);
  if (o.resume) args.push("--resume", o.resume);
  if (o.maxBudgetUsd !== undefined) args.push("--max-budget-usd", String(o.maxBudgetUsd));
  if (o.permissionMode) args.push("--permission-mode", o.permissionMode);
  if (o.model) args.push("--model", o.model);
  if (o.maxTurns) args.push("--max-turns", String(o.maxTurns));
  if (o.allowedTools?.length) args.push("--allowedTools", o.allowedTools.join(",")); // ONE value: some Claude Code versions stop launching on multi-value lists
  args.push("--", o.prompt);
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`claude timed out after ${(o.timeoutMs ?? 1_800_000) / 1000}s`)); }, o.timeoutMs ?? 1_800_000);
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("close", () => {
      clearTimeout(timer);
      try { resolve(parseResult(out, o.prompt)); } catch (e) { reject(new Error(`Could not read claude's JSON output (${(e as Error).message}). stderr: ${err.slice(0, 400)} stdout: ${out.slice(0, 200)}`)); }
    });
  });
}

/** Parse the `--output-format json` result object (or the last `result` item of an array). */
export function parseResult(text: string, prompt: string): ClaudeCall {
  let j = JSON.parse(text) as Record<string, unknown> | Array<Record<string, unknown>>;
  if (Array.isArray(j)) j = [...j].reverse().find((x) => x.type === "result") ?? (() => { throw new Error("no result item"); })();
  const r = j as Record<string, any>;
  if (typeof r.session_id !== "string") throw new Error("no session_id in result");
  // modelUsage covers every model that ran (sub-agents and internal helper models included), so it is the authoritative token source.
  const byModel: Record<string, Usage> = {}; let tokens = z();
  for (const [m, v] of Object.entries((r.modelUsage ?? {}) as Record<string, any>)) {
    const u: Usage = { input: v.inputTokens ?? 0, output: v.outputTokens ?? 0, cacheRead: v.cacheReadInputTokens ?? 0, cacheCreate: v.cacheCreationInputTokens ?? 0 };
    byModel[m] = u; tokens = { input: tokens.input + u.input, output: tokens.output + u.output, cacheRead: tokens.cacheRead + u.cacheRead, cacheCreate: tokens.cacheCreate + u.cacheCreate };
  }
  if (!Object.keys(byModel).length && r.usage) {
    tokens = { input: r.usage.input_tokens ?? 0, output: r.usage.output_tokens ?? 0, cacheRead: r.usage.cache_read_input_tokens ?? 0, cacheCreate: r.usage.cache_creation_input_tokens ?? 0 };
  }
  return {
    sessionId: r.session_id, costUsd: typeof r.total_cost_usd === "number" ? r.total_cost_usd : null, durationMs: Number(r.duration_ms ?? 0),
    apiMs: typeof r.duration_api_ms === "number" ? r.duration_api_ms : null, turns: typeof r.num_turns === "number" ? r.num_turns : null,
    tokens, byModel, isError: Boolean(r.is_error), resultText: String(r.result ?? "").slice(0, 2000), prompt,
  };
}
