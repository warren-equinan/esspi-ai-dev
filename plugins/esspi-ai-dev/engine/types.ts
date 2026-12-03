// Shared types and constants for the ESSPI coordinator.

export const STATES = [
  "IDLE", "QUEUED", "INITIALIZING", "ANALYZING", "PLANNING", "WAITING_PLAN_APPROVAL", "DEVELOPING",
  "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING",
  "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "PUBLISHING", "PR_CREATED", "WAITING_CI",
  "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "PAUSED", "BLOCKED", "FAILED", "CANCELLED", "COMPLETED",
] as const;
export type TaskState = (typeof STATES)[number];

export const TERMINAL_STATES: readonly TaskState[] = ["COMPLETED", "CANCELLED"];

export const SYNC_STATES = [
  "UP_TO_DATE", "STALE", "CHECKING", "QUEUED", "SYNCING", "CONFLICT", "WAITING_CONFLICT_APPROVAL", "VERIFYING", "BLOCKED", "UNKNOWN",
] as const;
export type SyncState = (typeof SYNC_STATES)[number];

export type ApprovalType = "plan" | "revisions" | "pr" | "conflicts";
export type Decision = "approve" | "revise" | "reject";

export interface Approval {
  id: string;
  taskId: string;
  team: string;
  type: ApprovalType;
  decision: Decision;
  hash: string; // exact version the human decided on
  feedback?: string;
  approver: string;
  at: string;
  sig: string;
}

export interface Check { name: string; required: boolean; status: "passed" | "failed" | "skipped" | "missing"; evidence?: string }
export interface Finding { severity: "P0" | "P1" | "P2" | "P3"; title: string; files?: string[]; detail?: string }

export interface PrRecord {
  number?: number;
  url?: string;
  state?: "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN";
  mergedAt?: string | null;
  mergeCommit?: string | null;
  headSha?: string;
  baseRef?: string;
  ci?: "PENDING" | "PASSING" | "FAILING" | "UNKNOWN";
  reviewDecision?: string | null;
  mergeable?: string;
  lastCheckedAt?: string;
  lastError?: string;
}

export const PREVIEW_STATES = ["NOT_STARTED", "STARTING", "READY", "STALE", "STOPPED", "FAILED"] as const;
export type PreviewState = (typeof PREVIEW_STATES)[number];

/** Preview lifecycle is separate from the workflow state and from approvals. It never gates publication. */
export interface PreviewRecord {
  state: PreviewState;
  mode: "verified" | "live"; // live = unstable work in progress, clearly labelled
  url?: string;
  port?: number;
  pid?: number;
  pidStart?: string; // ps start time: proves the pid is still the process WE started
  command?: string;
  framework?: string;
  codeId?: string; // exact code identity the preview was started from
  headSha?: string;
  log?: string;
  startedAt?: string;
  stoppedAt?: string;
  note?: string;
  warnings?: string[];
}

export interface Task {
  id: string;
  team: string;
  title: string;
  slug: string;
  state: TaskState;
  dependsOn?: string[]; // task ids this task waits for (state QUEUED until they are COMPLETED)
  history?: Array<{ state: TaskState; at: string }>; // every state the task entered, for real timing metrics
  resumeTo?: TaskState;
  blockedReason?: string;
  branch: string;
  worktree: string;
  runDir: string; // <worktree>/.esspi/run for new tasks (older tasks may still point at <repo>/.claude/esspi-runs/<id>); excluded from Git and the code identity
  remote: string;
  targetRef: string; // e.g. origin/main
  baseSha: string;
  createdAt: string;
  updatedAt: string;
  plan?: { version: number; hash: string; file: string; submittedAt: string; files: string[]; specHash?: string; specContract?: { hash: string; names: string[]; unclassified: string[] } };
  planFeedback?: string;
  revisions?: { version: number; hash: string; file: string; codeId: string; submittedAt: string };
  revisionFeedback?: string;
  retries: number;
  verification?: { codeId: string; headSha: string; passed: boolean; requiredCount: number; at: string; checks: Check[]; findings: Finding[]; hash: string };
  report?: { uncovered?: string[]; file: string; title: string; bodyFile: string; codeId: string; headSha: string; targetSha: string; targetRef: string; hash: string; preparedAt: string };
  conflict?: { version: number; hash: string; file: string; targetSha: string; headSha: string; files: string[]; submittedAt: string };
  sync: { state: SyncState; targetSha?: string; headSha?: string; checkedAt?: string; note?: string; conflictFiles?: string[] };
  pr?: PrRecord;
  preview?: PreviewRecord;
}

export interface TeamSlot { id: string; activeTaskId: string | null; lastTaskId?: string }

export interface RepoMeta {
  provider: "github" | "unknown";
  remote: string;
  host?: string;
  owner?: string;
  repo?: string;
  targetRef: string;
  validatedAt?: string;
  account?: string;
}

/** A developer-typed request to run an action that executes outside the OS sandbox or changes its policy (see authorize.ts). */
export interface Authorization {
  id: string; action: "preview" | "workspace" | "sandbox-policy" | "setup-apply"; scope: string; flags: string[];
  at: string; expiresAt: string; consumedAt?: string; sig: string;
}

export interface State {
  schema: 1;
  rev: number;
  repo: RepoMeta | null;
  teams: Record<string, TeamSlot>;
  tasks: Record<string, Task>;
  approvals: Approval[];
  authorizations?: Authorization[];
  monitor: { lastTickAt?: string; nextTickAfter?: string; failures: number; targets: Record<string, string> };
}

export interface Config {
  maxRepairAttempts: number;
  pollIntervalSeconds: number;
  previewPortStart: number;
  protectedBranches: string[];
  mergeStrategy: "merge";
  workspaceManager: { enabled: boolean; maxRoots: number };
  worktreeSetup: string | false; // command for dependency install in new worktree; false disables
  maxPreviews: number;
  previewReadyTimeoutSeconds: number;
  specProgressSections: string[]; // extra Blueprint spec sections treated as progress bookkeeping (everything unknown counts as contract)
  protectedPaths: string[]; // extra credential locations agents may not read/search (relative to $HOME or absolute)
  sandbox: { required: boolean }; // when true, ESSPI refuses to proceed as if sandboxed if the OS sandbox is unavailable or bypassed
  previewEnvFiles: string[]; // developer-approved local env files copied (never read or logged) into a worktree for preview
}

export const DEFAULT_CONFIG: Config = {
  maxRepairAttempts: 2,
  pollIntervalSeconds: 60,
  previewPortStart: 3001,
  protectedBranches: ["main", "master", "develop", "release"],
  mergeStrategy: "merge",
  workspaceManager: { enabled: false, maxRoots: 6 },
  worktreeSetup: false,
  maxPreviews: 3,
  previewReadyTimeoutSeconds: 90,
  previewEnvFiles: [],
  specProgressSections: [],
  protectedPaths: [],
  sandbox: { required: true },                       // secure by default for the beta: ESSPI refuses to start work until the OS sandbox is ready. ESSPI_SANDBOX_REQUIRED=0 (developer/CI env only) changes just this default.
};

export const teamKey = (n: string | number): string => String(n).replace(/^team/i, "");
