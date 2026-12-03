// Benchmark data model. Results contain ONLY measured values; anything not measured is null and prints as n/a.
export interface Suite {
  name: string;
  project: { path: string; ref: string; prepare?: string[]; verify: string; verifyTimeoutSec?: number };
  tasks: Array<{ id: string; title: string; size: "small" | "standard" | "complex"; buildPlanIds?: string[]; acceptance?: string[] }>;
  arms: { esspi?: ArmConfig; isaac?: ArmConfig };
  limits: { maxBudgetUsdPerCall: number; maxBudgetUsdPerTask: number; maxContinues: number; maxTurnsPerCall: number; maxCallsPerTask: number };
  allowedTools: string[];
  permissionMode?: string;
  model?: string; // the SAME model configuration for every arm unless an arm overrides it, so comparisons are fair
}
export interface ArmConfig { pluginDir: string; ref?: string; model?: string; validatedAgainstLiveRun?: boolean }

export interface Usage { input: number; output: number; cacheRead: number; cacheCreate: number }
export interface ClaudeCall {
  sessionId: string; costUsd: number | null; durationMs: number; apiMs: number | null; turns: number | null;
  tokens: Usage; byModel: Record<string, Usage>; isError: boolean; resultText: string; prompt: string;
}
export interface Evaluation {
  codeDir: string | null; verifyPassed: boolean | null; verifyTail: string; baselineVerifyPassed: boolean | null;
  regression: boolean | null; acceptance: Array<{ cmd: string; passed: boolean }>; acceptancePassed: boolean | null;
  filesChanged: number | null; insertions: number | null; deletions: number | null;
}
export interface RunResult {
  schema: 1; simulated: boolean; suite: string; arm: "esspi" | "isaac"; taskId: string; mode: "single" | "parallel"; repeat: number;
  endpointReached: boolean; outcome: string; // e.g. ENDPOINT, FAILED:<why>, STALLED, BUDGET
  wallSeconds: number; apiSeconds: number | null; calls: number; claudeCalls: ClaudeCall[];
  tokens: Usage; costUsd: number | null; byModel: Record<string, Usage>;
  scriptedReplies: number; continues: number; // human interventions (a real person would be needed for each)
  approvalWaitSeconds: null; // scripted approvals are instant: real developer wait is NOT measured (reported as n/a)
  armMetrics: unknown | null; // ESSPI: `esspi metrics --json` (agent calls, revision cycles, timeline)
  evaluation: Evaluation; notes: string[]; startedAt: string; endedAt: string;
}
