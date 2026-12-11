// Shared types and constants for the ESSPI coordinator.

export const STATES = [
  "IDLE", "QUEUED", "INITIALIZING", "ANALYZING", "PLANNING", "WAITING_PLAN_APPROVAL", "DEVELOPING",
  "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING",
  "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "COMPLETING", "PUBLISHING", "PR_CREATED", "WAITING_CI",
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
  stoppedBy?: "user"; // a deliberate stop: automatic start never restarts it against the developer's intent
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
  plan?: { version: number; hash: string; file: string; submittedAt: string; files: string[]; specHash?: string; specContract?: { hash: string; names: string[]; unclassified: string[] }; preview?: PlanPreview };
  planFeedback?: string;
  /** Set when the spec-contract check returned this task to PLANNING: the state it interrupted, so `spec-recover` can resume exactly there once the spec validates again. */
  specDrift?: { from: TaskState; at: string; where: string; via: string; why: string };
  revisions?: { version: number; hash: string; file: string; codeId: string; submittedAt: string; kind?: "conflict" };
  revisionFeedback?: string;
  retries: number; // AUTONOMOUS repair cycles only; developer-requested feedback cycles are never counted here
  feedback?: PreviewFeedback; // the developer's latest typed change request on a verified report (signed approval record), until routed
  autoRevision?: AutoRevision; // set while a REVISING cycle is authorized WITHOUT Revision Approval (minor feedback or routine repair)
  minor?: { baselineCodeId: string; files: string[]; spentLines: number }; // cumulative minor-change budget since the last human-approved baseline
  feedbackCycles?: number;
  revisionLog?: RevisionEntry[]; // append-only history of every revision cycle
  verificationLog?: VerificationEntry[]; // append-only history of every recorded verification
  clarification?: { at: string; reason: string }; // PR declined without feedback: waiting for the developer to say what to change
  verification?: { codeId: string; headSha: string; passed: boolean; requiredCount: number; at: string; checks: Check[]; findings: Finding[]; hash: string };
  report?: { uncovered?: string[]; file: string; title: string; bodyFile: string; codeId: string; headSha: string; targetSha: string; targetRef: string; hash: string; preparedAt: string };
  conflict?: { version: number; hash: string; file: string; targetSha: string; headSha: string; files: string[]; submittedAt: string };
  sync: { state: SyncState; targetSha?: string; headSha?: string; checkedAt?: string; note?: string; conflictFiles?: string[] };
  pr?: PrRecord;
  preview?: PreviewRecord;
  feature?: FeatureReservation;
  /** The build-plan registration approved WITH the plan (Beta.9): computed at plan-submit, shown in the plan text, ensured by the engine when the developer approves the plan. */
  registration?: Registration;
  /** Every time ESSPI itself settled an addition-only build-plan conflict while synchronizing (kept both sides' new entries, renumbered nothing). Append-only; shown in the report. */
  reconciliations?: Array<{ at: string; via: "sync" | "precomplete"; kept: string[]; head: string; target: string }>;
  previewAttempts?: { codeId: string; n: number };
  /** Jira ticket keys this task is about (from `--jira` or the title). Validated; used only to find related earlier work. */
  jira?: string[];
  /** The related-history context written for the agents at start (Beta.10): where it is, how big, how long it took. Reference data only. */
  historyContext?: { at: string; ok: boolean; file?: string; records: number; chars: number; ms: number; target?: string; note?: string };
  /** Blueprint's /complete for this task (Beta.8): authorized by PR Creation Approval, run once, validated by the engine before anything is pushed. Absent on tasks started under the older order (completion came before the report). */
  completion?: CompletionRecord;
}

/**
 * The record of Blueprint's /complete. `claimed` is created atomically by the developer's PR Creation Approval (so two sessions cannot both start it); the lease says which
 * session is running it now. `validated` is set only by `esspi complete-record`, after the engine checked Git itself.
 */
export interface CompletionRecord {
  state: "claimed" | "validated";
  reportHash: string;                // the approved report this run belongs to
  approvalId?: string;
  reviewedHead: string;              // the head the developer reviewed (the commit /complete builds on)
  reviewedCodeId: string;
  targetSha: string;
  claimedAt: string;
  attempts: number;
  lease?: { token: string; at: string; heartbeatAt: string };
  failure?: { at: string; kind: "gate" | "error" | "shape" | "material"; reason: string };
  // set when validated
  finalHead?: string; finalCodeId?: string; archive?: string; archiveSha256?: string; validatedAt?: string;
  adopted?: boolean;                 // validated from Git evidence alone (an earlier order, or work that was re-reviewed after a material change)
}

/**
 * Whether and how this task's feature is registered in blueprint/build-plan.md. `existing` = the item is already in the plan; `new` = ESSPI adds the exact `line`
 * (unchecked) in its own path-limited commit when the plan is approved; `not-required` = a fix or a task without a Blueprint feature spec. /complete only ever CHECKS OFF
 * this item; it never adds one.
 */
export interface Registration {
  mode: "existing" | "new" | "not-required";
  id?: number;
  title: string;
  line?: string;                     // the exact build-plan line (unchecked) that is registered, or restored when it goes missing
  reason?: string;                   // why no registration is required
  planVersion?: number;
  registeredFor?: string;            // the plan hash the registration was ensured for (set at Plan Approval; the gate to DEVELOPING needs it to match the approved plan)
  registeredHead?: string;           // the head that carries the registration
  committed?: boolean;               // ESSPI made the registration commit (false = the item was already committed)
  registeredAt?: string;
}

export interface PlanPreview {
  command: string | null; // the exact dev command ESSPI would run, with the port left to ESSPI ("<auto>"); null = none detected
  framework?: string;
  install: "none" | "lockfile"; // what installing dependencies would run (never anything else)
  envFiles: string[];
  note?: string;
  /** true = the plan requires a healthy preview before the PR request; false = the plan (or the project) has none. */
  required?: boolean;
  optOut?: string; // the reason the planning agent gave for having no preview
}

export interface PreviewFeedback { approvalId: string; text: string; reportHash: string; codeId: string; at: string; routed?: "minor" | "substantive" | "material" }
export interface AutoRevision { kind: "feedback" | "routine"; baseCodeId: string; at: string; approvalId?: string }
export interface RevisionEntry {
  n: number; at: string; source: "feedback" | "routine" | "revisions" | "conflict"; class: "minor" | "routine" | "substantive" | "conflict";
  feedback?: string; baseCodeId: string; codeId: string; files: string[]; lines: number;
}
export interface VerificationEntry { n: number; at: string; codeId: string; passed: boolean; requiredCount: number; findings: number; hash: string; file?: string }

export interface Notification { id: string; at: string; team?: string; level: "info" | "warn"; text: string; delivered?: string[] }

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
  /** Non-secret evidence that the required Blueprint policy was verified on the baseline (never a substitute for re-checking). */
  blueprint?: { checkedAt: string; ref: string; sha: string; landing: string; version?: string };
}

/** The one Blueprint work item a team owns (reserved atomically at start). */
export interface FeatureReservation { key: string; id?: number; title: string; branch: string; planned: boolean }

/** The setup branch/PR that lands the Blueprint landing policy (and a pinned Blueprint upgrade). Not a team. */
export interface SetupLanding {
  hash: string; branch: string; worktree: string; baseSha: string; preparedAt: string; pr?: { number: number; url: string }; publishedAt?: string;
  /** Beta.7 consolidated setup (install / adopt / overview / verify / landing in ONE setup PR). Absent on records written by the legacy `setup-landing apply`. */
  flow?: "consolidated";
  phase?: "prepared" | "published" | "merged" | "cleaned";
  /** The scope id the developer approved (hash of WHAT will be done, not of the commit it starts from). */
  approvedId?: string; scope?: SetupScope; target?: string;
  /** "landing" = only the policy (install/update/config); "full" = also adoption, overview and Verify. */
  mode?: "full" | "landing";
  /** The exact head that was pushed; cleanup removes the local branch only when its tip is this commit. */
  headSha?: string; mergedAt?: string; cleanedAt?: string; note?: string;
}
/** What a setup run will do. Hashing THIS (never the base commit) makes the approval survive an unrelated change of the target branch and expire when the scope changes. */
export interface SetupScope {
  install: boolean; update: boolean; config: boolean;
  adoption: "adopt" | "onboard" | null; overview: boolean; verify: "ci" | "exception" | null;
  pinned: string; fromVersion?: string;
}

/** A developer-typed request for an action that starts project code or changes the developer's environment (see authorize.ts). */
export interface Authorization {
  id: string; action: "preview" | "workspace" | "setup-apply" | "statusline"; scope: string; flags: string[];
  at: string; expiresAt: string; consumedAt?: string; sig: string;
  /** Task-scoped authorization granted by approving a plan: bound to one task and one plan version, reusable until the plan changes or the task ends. */
  taskId?: string; planHash?: string;
}

export interface State {
  schema: 1;
  rev: number;
  repo: RepoMeta | null;
  teams: Record<string, TeamSlot>;
  tasks: Record<string, Task>;
  approvals: Approval[];
  authorizations?: Authorization[];
  monitor: { lastTickAt?: string; nextTickAfter?: string; failures: number; targets: Record<string, string>; watcher?: WatcherRecord };
  notifications?: Notification[];
  setup?: SetupLanding;
}

export interface WatcherRecord { pid: number; pidStart?: string; startedAt: string; heartbeatAt: string; intervalSeconds: number; stoppedAt?: string; note?: string }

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
  previewEnvFiles: string[]; // developer-approved local env files copied (never read or logged) into a worktree for preview
  autoPreview: boolean; // Plan Approval also authorizes the planned preview to start automatically after verification
  monitorWatcher: boolean; // keep a background watcher running while teams are active
  autoSyncOnMerge: boolean; // after a confirmed merge, merge the new target into teams that are idle at a safe checkpoint
  fastForwardDefault: boolean; // fast-forward the LOCAL default branch to the target when it is merely behind (Blueprint requires them equal); never resets
  previewRetries: number; // automatic preview start attempts per verified code version before the PR request is blocked
  minorChange: { maxFiles: number; maxLines: number; totalFiles: number; totalLines: number; excludePatterns: string[] };
  /** Related-task history handed to the Code Scout and Planning agents at start (Beta.10). Best effort; never blocks a task. */
  history: { enabled: boolean; maxRecords: number; maxChars: number; maxCandidates: number };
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
  autoPreview: true,
  monitorWatcher: true,
  autoSyncOnMerge: true,
  fastForwardDefault: true,
  previewRetries: 2,
  // Per-cycle limits, plus cumulative limits since the last human-approved baseline so a substantive change cannot be split into many small ones.
  // These are only UPPER bounds: scope, security, dependency, spec and verification checks always apply as well.
  minorChange: { maxFiles: 5, maxLines: 150, totalFiles: 10, totalLines: 300, excludePatterns: [] },
  history: { enabled: true, maxRecords: 6, maxChars: 4000, maxCandidates: 24 },
};

export const teamKey = (n: string | number): string => String(n).replace(/^team/i, "");
