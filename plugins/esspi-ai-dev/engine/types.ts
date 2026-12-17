// Shared types and constants for the ESSPI coordinator.
import type { ProviderId } from "./provider.ts";

export const STATES = [
  "IDLE", "QUEUED", "INITIALIZING", "ANALYZING", "PLANNING", "WAITING_PLAN_APPROVAL", "DEVELOPING",
  "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING",
  "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "COMPLETING", "PUBLISHING", "PR_CREATED", "WAITING_CI",
  "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "PAUSED", "BLOCKED", "FAILED", "CANCELLED", "COMPLETED",
  "DONE_CHILD", "INTEGRATED",                                                  // Beta.14, ticket children only: verified and ready to integrate / integrated into the ticket branch
] as const;
export type TaskState = (typeof STATES)[number];

export const TERMINAL_STATES: readonly TaskState[] = ["COMPLETED", "CANCELLED", "INTEGRATED"];   // INTEGRATED: a ticket worker whose commits are in the ticket branch; its slot is free again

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
  /** Phase 9: where the typed message came from (the Claude Code session and the transcript entry that carried it). Added next to the signed fields, not inside them, so records signed before Phase 9 still verify; `viaSig` covers it separately. */
  via?: { session: string; prompt: string };
  viaSig?: string;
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
  /** Bitbucket (Beta.12): the provider's "updated" stamp of the PR, and when CI was last read. They let the monitor re-read CI only when something changed, or when the settled interval has passed (a pipeline rerun on the same commit changes neither the SHA nor the PR stamp reliably). */
  stamp?: string;
  ciCheckedAt?: string;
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
  /** Beta.12: which provider and repository this task was started against ("workspace/repo"). Absent on tasks created before Beta.12. Never a credential. */
  /** Which Git host and repository this task (and so its PR) belongs to; fixed when the task starts and never rewritten. Beta.11 tasks have none until a reconnect backfills it. */
  hosting?: { provider: ProviderId; host?: string; repo?: string };
  targetRef: string; // e.g. origin/main
  baseSha: string;
  createdAt: string;
  updatedAt: string;
  plan?: { version: number; hash: string; file: string; submittedAt: string; files: string[]; specHash?: string; specContract?: { hash: string; names: string[]; unclassified: string[] }; preview?: PlanPreview; deps?: DepsPlan };
  /** Beta.13: the last successful `esspi deps-prepare` (for status; not an approval). */
  deps?: { at: string; pm: string; command: string; scripts: boolean; lockSha?: string };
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
  /** Beta.13: completion repairs of earlier completion records of this task (a repair that could not keep the approval drops the record; the two-repair limit still counts them). */
  repairLog?: RepairEntry[];
  preview?: PreviewRecord;
  feature?: FeatureReservation;
  /** The build-plan registration approved WITH the plan (Beta.9): computed at plan-submit, shown in the plan text, ensured by the engine when the developer approves the plan. */
  registration?: Registration;
  /** Every time ESSPI itself settled an addition-only build-plan conflict while synchronizing (kept both sides' new entries, renumbered nothing). Append-only; shown in the report. */
  reconciliations?: Array<{ at: string; via: "sync" | "precomplete"; kept: string[]; head: string; target: string }>;
  previewAttempts?: { codeId: string; n: number };
  /** Jira ticket keys this task is about (from `--jira` or the title). Validated; used only to find related earlier work. */
  jira?: string[];
  /** Beta.14: set only on the parent and the children of a collaborative ticket (schema 2). */
  ticket?: TicketInfo;
  /** The related-history context written for the agents at start (Beta.10): where it is, how big, how long it took. Reference data only. */
  historyContext?: { at: string; ok: boolean; file?: string; records: number; chars: number; ms: number; target?: string; note?: string };
  /** What a read-only merge simulation said about merging the target into this branch, for ONE (branch head, target) pair. Cached so the monitor simulates each pair once, not every poll. */
  mergeCheck?: MergeCheck;
  /** The one conflict-resolution job for this task's current (branch head, target) pair (Beta.11). Bookkeeping, not a workflow stage: it reuses the existing conflict, revision and verification flow. */
  conflictJob?: ConflictJob;
  /** Settled or superseded conflict jobs, newest last (bounded). Resolved ones are also written to outcome.json for the history. */
  conflictLog?: ConflictRecord[];
  /** Blueprint's /complete for this task (Beta.8): authorized by PR Creation Approval, run once, validated by the engine before anything is pushed. Absent on tasks started under the older order (completion came before the report). */
  completion?: CompletionRecord;
}

export interface MergeCheck { targetSha: string; headSha: string; status: "clean" | "reconciled" | "conflict" | "unknown"; files?: string[]; why?: string; at: string; kind?: "minor" | "substantive"; reasons?: string[] }

export const JOB_STATES = ["queued", "running", "needs-approval", "proposed", "resolved", "published", "failed", "superseded"] as const;
export type JobState = (typeof JOB_STATES)[number];

/**
 * ONE job per (task, branch head, target SHA): the key is that triple, so repeated polling, a manual sync and a second coordinator all arrive at the same record and nothing
 * is created twice. A new head or target supersedes it. The lease says who is working on it; a lease is a claim with a fencing token, never proof that nobody else is working.
 */
export interface ConflictJob {
  key: string;
  targetSha: string; headSha: string; files: string[];
  kind: "minor" | "substantive"; reasons: string[];            // the engine's deterministic classification (path, scope and size rules)
  unclassified?: boolean;                                       // Beta.13: the merge check carried no classification, so the job is treated as needing the developer (never as minor)
  auto?: boolean;                                               // Beta.13: whether the developer's config authorized automatic resolution of minor conflicts when the job was last looked at (display only; the engine re-reads the config before acting)
  state: JobState;
  attempts: number;
  createdAt: string; updatedAt: string;
  lease?: { token: string; mode: "interactive" | "headless"; pid?: number; pidStart?: string; at: string; heartbeatAt: string; expiresAt: string };
  origState?: TaskState;                                        // the task state the job started from (restored if the job is given up before anything was committed)
  startHead?: string;                                           // the branch head when the engine started the merge: only a merge that provably started here is ever aborted by ESSPI
  merging?: boolean;                                            // the engine started a merge that is not committed yet
  prMeta?: { title: string; bodyFile: string };                 // the report title/body of the work being updated, so a new report can be prepared without asking the model
  via?: "auto" | "approved"; newHead?: string; resolvedAt?: string;
  failure?: { at: string; reason: string };
  runs?: Array<{ role: string; at: string; ms: number; ok: boolean; costUsd?: number }>;
  dispatchedAt?: string;
  comment?: { postedAt: string; pr: number };                   // the one PR comment for this job (never posted twice)
  commentClaim?: string; commentTries?: number;                  // a process that is posting it right now (so two never do), and how many times posting failed
  published?: { at: string; head: string };
}

export interface ConflictRecord { at: string; key: string; state: JobState; kind: "minor" | "substantive"; via?: "auto" | "approved"; files: string[]; targetSha: string; headSha: string; newHead?: string; note?: string }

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
  /**
   * Beta.13: the PRECHECK STAMP. `esspi complete-precheck` validated exactly what the index would commit (the same rules `complete-record` applies to the finished commit) and
   * recorded what it looked at. The guard allows the completion `git commit` only while every field still matches; `complete-record` requires the commit's tree to equal `indexTree`.
   * It lives in this task's own record: a team's stamp can never be used by, or invalidated by, another team.
   */
  precheck?: { at: string; head: string; indexTree: string; reportHash: string; specHash: string; lease: string; archive: string; archiveSha256: string };
  /**
   * Beta.13: set on every completion the engine claims (and on an older record the moment its /complete is started afresh). While set, `complete-record` refuses a commit that has no
   * precheck stamp. Only a record WITHOUT this marker (one that was already mid-completion under Beta.12 when the engine was upgraded) may be recorded without a stamp.
   */
  precheckRequired?: boolean;
  /** Beta.13: controlled repairs of an INVALID, never-published completion (`esspi complete-repair`). At most two per task; the last one whose phase is not done/aborted is the repair in progress. */
  repairs?: RepairEntry[];
  /** Beta.13: the newest target tip noticed while this completion was in flight, and the stage it was noticed in (informational; publishing re-checks everything). */
  targetSeen?: { sha: string; at: string; stage: string };
}

/**
 * One repair of a failed completion: the evidence is kept first (a local ref under refs/esspi/recovery/<task>/<n> and the patch in the task's run folder), then the invalid completion
 * commit(s) are rolled back to the reviewed head with only Blueprint's bookkeeping paths restored, so Blueprint's own /complete can run again from a clean start. The phase makes it resumable.
 */
export interface RepairEntry {
  n: number; phase: "evidence" | "reset" | "restore" | "verify" | "done" | "aborted";
  at: string; updatedAt: string;
  reviewedHead: string; fromHead: string; evidenceRef: string; patch?: string;
  paths: Array<{ status: string; path: string }>;      // exactly what the rolled-back commits changed: the only paths the repair touches
  reason: string;                                       // the failure that made the repair necessary
  targetSha?: string;                                   // the freshly fetched target when the repair started
  approvalKept?: boolean; note?: string; doneAt?: string;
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

/** Beta.13: what the plan says about dependencies (worked out by ESSPI, shown in the plan, part of its hash). `other` stacks are detect-only. */
export interface DepsPlan {
  stack: "node" | "other"; pm?: "npm" | "pnpm" | "yarn" | "bun"; lockfile?: string; lockSha?: string;
  installable: boolean; noLockfile?: boolean; scripts: "off" | "on"; scriptsReason?: string; scriptsDefined?: string[]; detected?: string[];
  command?: string; note: string;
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
export interface AutoRevision { kind: "feedback" | "routine" | "conflict"; baseCodeId: string; at: string; approvalId?: string }
export interface RevisionEntry {
  n: number; at: string; source: "feedback" | "routine" | "revisions" | "conflict"; class: "minor" | "routine" | "substantive" | "conflict";
  feedback?: string; baseCodeId: string; codeId: string; files: string[]; lines: number;
}
export interface VerificationEntry { n: number; at: string; codeId: string; passed: boolean; requiredCount: number; findings: number; hash: string; file?: string }

export interface Notification { id: string; at: string; team?: string; level: "info" | "warn"; text: string; delivered?: string[] }

export interface TeamSlot { id: string; activeTaskId: string | null; lastTaskId?: string }

export interface RepoMeta {
  provider: ProviderId;
  remote: string;
  host?: string;
  owner?: string;
  repo?: string;
  targetRef: string;
  validatedAt?: string;
  account?: string;
  /** Set when the selected remote's URL now points somewhere else than the identity above (for example a GitHub-to-Bitbucket move). Nothing is redirected: this identity stays in force until the developer revalidates (setup-check --apply). */
  drift?: { provider: ProviderId; host?: string; owner?: string; repo?: string; since: string };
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
  adoption: "adopt" | "onboard" | null; overview: boolean; verify: "ci" | "pipelines" | "exception" | null;
  pinned: string; fromVersion?: string;
}

/** A developer-typed request for an action that starts project code or changes the developer's environment (see authorize.ts). */
export interface Authorization {
  id: string; action: "preview" | "workspace" | "setup-apply" | "statusline" | "complete-repair"; scope: string; flags: string[];
  at: string; expiresAt: string; consumedAt?: string; sig: string;
  /** Phase 9: the session and transcript entry of the typed message (see Approval.via). */
  via?: { session: string; prompt: string };
  /** Task-scoped authorization granted by approving a plan: bound to one task and one plan version, reusable until the plan changes or the task ends. */
  taskId?: string; planHash?: string;
}

/** Beta.14: what makes a task part of a collaborative ticket. Absent on every independent team's task (and on every Beta.13 task). */
export interface TicketInfo {
  role: "parent" | "child";
  ticketId: string;                 // one id for the whole ticket; a child and its parent must agree
  parent?: string;                  // child: the parent task's id
  key?: string;                     // child: its key in delegation.json
  children?: string[];              // parent: child task ids
  ticketSha256?: string;            // parent: hash of the ticket file the plan was made from
  ticketFile?: string;              // parent: where the ticket text was copied to (inside the lead's run folder)
  /** Parent: the split that was activated, and the head of the ticket branch the children were cut from. */
  proposalHash?: string; activatedAt?: string;
  /** parent: the developer's own ceiling for THIS ticket (esspi ticket start --max-teams N); never above the repository's ticket.maxTeams. */
  maxTeams?: number;
  /** Parent: the ticket-branch head after the last integration (any other head means an out-of-band edit). */
  lastIntegratedHead?: string;
  integrations?: Array<{ child: string; childHead: string; parentBefore: string; parentAfter: string; at: string }>;
  /** Child: its worktree has not been created yet (reserved, crash-resumable). */
  pending?: boolean;
  /** Child (and the parent, for the split it activated): the ticket-branch commit the children were cut from. Child: the ticket-branch head last merged into it, and the head that was verified. */
  forkSha?: string; syncedHead?: string; verifiedHead?: string;
  /** Phase 6: the messaging restriction last observed on this member's REAL running session (judged from its command line, messaging.ts). Never an approval. */
  messaging?: { level: "session" | "settings" | "unverified"; at: string; sessionId?: string; why?: string };
  /** Phase 6: a worker was paused by the engine because its session carried no messaging restriction. A session that proves the restriction resumes it. */
  policyPaused?: boolean;
  /** Phase 6, parent: the ticket's own record of the communication policy in force when workers were created (for the report). */
  policy?: { requireMessagingDeny: boolean; at: string };
  /** Phase 8, parent: the lead's own Claude Code session as last observed (its id, and the process that carried it): what a restart resumes, and how a still-running one is recognised. */
  leadSession?: { sessionId?: string; pid?: number; startTime?: string; at: string };
}

/**
 * Engine-issued authority for ONE child worker, derived from the human-approved plan of its parent. It is NOT a human approval: it is stored apart from
 * state.approvals, signed with its own domain, never read by isApproved, and carries `approver: "engine:ticket-plan"`. It lets a child start and bounds what
 * the child may change; it can never approve a plan, a revision, a conflict resolution, a pull request or anything else a person must decide.
 */
export interface Delegation {
  id: string; v: 1;
  ticketId: string; parentTaskId: string; parentApprovalId: string; parentPlanHash: string; ticketSha256: string; proposalHash: string;
  childKey: string; childTaskId: string; childTeam: string; worktree: string; branch: string; forkSha: string;
  ownership: string[]; readOnly: string[]; dependsOn: string[]; scopeHash: string;
  pluginVersion: string;
  approver: "engine:ticket-plan";
  status: "active" | "superseded" | "revoked";
  issuedAt: string; endedAt?: string; endedReason?: string;
  sig: string;
}

/** Record of the one-way move to schema 2 (see compat.ts). */
export interface SchemaMigration { toSchema: 2; at: string; fromRev: number; backup: string; backupSha256: string; by: string }

export interface State {
  /** 1 = Beta.12/13 layout. 2 = a state that holds ticket (Beta.14) data: Beta.13 engines refuse it (see compat.ts) instead of rewriting records they do not understand. */
  schema: 1 | 2;
  rev: number;
  repo: RepoMeta | null;
  teams: Record<string, TeamSlot>;
  tasks: Record<string, Task>;
  approvals: Approval[];
  authorizations?: Authorization[];
  /** Phase 9: typed messages already used as a decision or a request (session + transcript entry), so one message can never be applied twice. Bounded; see provenance.ts. */
  promptLedger?: Array<{ k: string; at: string; outcome: string }>;
  monitor: {
    lastTickAt?: string; nextTickAfter?: string; failures: number; targets: Record<string, string>; watcher?: WatcherRecord;
    /** Provider API health (GitHub or Bitbucket), separate from git fetch: consecutive failures and when the next scheduled attempt is allowed. Absent = healthy. */
    api?: { failures: number; kind: string; lastError: string; nextAfter: string; since: string };
    /** Beta.11 name of `api` (read for backward compatibility, removed on the next write). */
    gh?: { failures: number; kind: string; lastError: string; nextAfter: string; since: string };
    /** Provider request budget (Bitbucket): how the scheduled PR reads are paced right now. Absent = no budget in play. Numbers only. */
    pace?: { state: "normal" | "stretched" | "paused"; intervalSeconds: number; baseSeconds: number; used: number; budget: number; /** Requests kept back for publishing, comments and manual checks. */ reserve?: number; since: string };
    /** Keys of events already announced (a merge seen by a team, a conflict found), kept across restarts so nothing is announced twice. Bounded. */
    seen?: string[];
    /** Real request counts since `since` (git fetches, provider PR reads (the field is still called prView), PR reads reused instead of requested again, scheduled checks that were not due). */
    calls?: { fetch: number; prView: number; prReused: number; prNotDue: number; since: string; /** CI reads and batch reads (Beta.12). */ ciRead?: number; batchRead?: number };
  };
  notifications?: Notification[];
  setup?: SetupLanding;
  /** Beta.14 (schema 2 only). */
  delegations?: Delegation[];
  migration?: SchemaMigration;
  /** Beta.14 Phase 4 (schema 2 only): the ticket-scoped mailbox and the interactive-session launch records. */
  mailbox?: MailboxState;
  launches?: Record<string, LaunchEntry>;
}

// ------------------------------------------------------------------------------------------------------------------ Beta.14 Phase 4: mailbox
/** Kinds a TEAM may send. A ticket's members talk about contracts, blockers and conflicts; routine progress is `status`/`progress` (never wakes anyone). */
export const AGENT_MAIL_KINDS = ["dependency-request", "contract", "finding", "blocker", "shared-file", "conflict", "integration-feedback", "completion", "escalation", "status", "progress"] as const;
/** Kinds only the ENGINE sends (a dependency became satisfied in Git, the plan changed, the ticket was cancelled). No agent can send these. */
export const ENGINE_MAIL_KINDS = ["dependency-satisfied", "pause", "resume", "cancel", "escalation-notice", "handoff-notice"] as const;
export type MailKind = (typeof AGENT_MAIL_KINDS)[number] | (typeof ENGINE_MAIL_KINDS)[number];
/** Messages of these kinds never wake a session and need no acknowledgement: they are shown at the next natural interaction and in the live monitor. */
export const ROUTINE_MAIL_KINDS: readonly MailKind[] = ["status", "progress"];

export interface MailParty { team: string; taskId: string; role: "lead" | "worker" | "engine" }
export interface MailMessage {
  id: string; v: 1;
  /** Strictly increasing over the whole ticket mailbox: delivery order is send order. */
  seq: number;
  ticketId: string; kind: MailKind; actionable: boolean;
  /** Taken from engine state (the caller's own task), never from anything the message says. */
  from: MailParty; to: { team: string; taskId: string };
  /** Sanitised text. Untrusted data: it is shown to the recipient as a teammate's note, never as an instruction from the developer. */
  body: string; bodyHash: string; dedupeKey: string; replyTo?: string; depth: number;
  /** queued: not yet shown. delivered: shown (at least once) and waiting for an acknowledgement. acked: acknowledged (or routine and shown). closed: ended with the ticket. */
  status: "queued" | "delivered" | "acked" | "closed";
  /** Bytes of the body already shown; a message longer than one delivery is shown in ordered parts. */
  offset: number; deliveries: number; firstDeliveredAt?: string; lastDeliveredAt?: string; ackedAt?: string; escalated?: boolean;
  /** Set once a delivery was shown again as a reminder: a reminder never wakes a session. */
  reminder?: boolean;
  createdAt: string; closedReason?: string;
}
export interface WakeRecord {
  /** Automatic wake-ups this session has used (a wake is a model turn: it is counted, limited and visible). */
  count: number; lastAt?: string; exhausted?: boolean; exhaustedAt?: string;
  /** Phase 6: ids of actionable messages whose automatic wake-up was held back by the rate limit (unique, bounded; the messages themselves stay queued). */
  limited?: string[];
  /** The one waiter currently armed for this session (a newer one replaces it). */
  waiter?: { token: string; sessionId?: string; armedAt: string; expiresAt: string };
}
/** One delivery that has been chosen and is being handed to a session but is not yet recorded as shown (mailbox.ts, two-phase delivery). */
export interface MailInflight { token: string; at: string; tier: string; picks: Array<{ id: string; from: number; to: number }> }
export interface MailboxState { v: 1; seq: number; messages: MailMessage[]; wake: Record<string, WakeRecord>; inflight?: Record<string, MailInflight> }

// ------------------------------------------------------------------------------------------------------------------ Beta.14 Phase 4: launches
export type LaunchStatus = "requested" | "spec-issued" | "launched" | "confirmed" | "failed" | "superseded";
/** How an interactive session that is no longer running ended, decided by deterministic rules (liveness.ts). Unknown never means "relaunch". */
export type EndClass = "running" | "expected" | "recoverable" | "unexpected" | "unknown" | "not-started";
export interface LaunchRecord {
  taskId: string; ticketId: string; team: string; key: string;
  /** 1 for the first interactive session of this worker, +1 for every later one. */
  generation: number; mode: "start" | "resume";
  sessionId: string; requestId: string;
  /** sha-256 of the single-use nonce in the request file; the nonce itself is never kept in state. */
  nonceHash: string; expiresAt: string;
  /** Phase 6: the session-only option the engine put on this session's command line (the policy JSON's sha-256), or absent when it could not (opt-out). */
  policy?: { sha256: string };
  /** Phase 8: this launch is the ticket LEAD's restart (not a worker's session). `identity` is what the restarted session's own SessionStart showed: the resumed id kept ("preserved") or a different one ("changed"). */
  role?: "lead"; identity?: "preserved" | "changed"; observedSessionId?: string;
  status: LaunchStatus; requestedAt: string; specAt?: string; reportedAt?: string; reason?: string; confirmedAt?: string; transcript?: string;
  liveness?: { at: string; class: EndClass; note?: string };
}
export interface LaunchEntry { current: LaunchRecord; previous: LaunchRecord[] }

export interface WatcherRecord { pid: number; pidStart?: string; startedAt: string; heartbeatAt: string; intervalSeconds: number; stoppedAt?: string; note?: string; /** Beta.14: the plugin folder and file digest of the engine that runs this watcher (capability.ts). Absent = started by an older version. */ engine?: { root: string; digest: string; capabilities: string[]; version: string } }

export interface Config {
  maxRepairAttempts: number;
  pollIntervalSeconds: number; // how often the target branch is fetched (git fetch). Default 15, minimum 5
  prPollSeconds: number; // how often each tracked PR is read from the provider (GitHub: gh pr view; Bitbucket: one batch read). Default 15, minimum 5; also read at once when the target moves
  /** Bitbucket: provider requests ESSPI may spend per hour on one credential (shared by every repository on this machine). Default 800 of Bitbucket Cloud's documented 1,000. At 80% scheduled PR reads slow down visibly; at 100% they pause. */
  rateBudgetPerHour: number;
  /** Bitbucket: how often CI is re-read for a PR whose CI already settled (a pipeline rerun on the same commit is noticed within this). Default 60, minimum 15. CI that is not settled is read every PR poll. */
  ciRefreshSeconds: number;
  /** Explicit provider for every host of this repository ("github" | "bitbucket-cloud" | "bitbucket-dc"), and per-host overrides for company hosts and SSH aliases. Detection never guesses. */
  provider?: string;
  providerHosts?: Record<string, string>;
  /** Which Git remote this project uses when several exist and none is connected yet (e.g. `github` and `bitbucket` side by side). A connected repository keeps the remote it was connected with. */
  remote?: string;
  /** Beta.11 setting, still honoured: extra host names that are GitHub Enterprise. */
  githubHosts?: string[];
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
  /** Proactive conflict handling (Beta.11). */
  conflicts: ConflictConfig;
  /** Collaborative ticket mode (Beta.14). Inert until a ticket is started; independent teams never read it. */
  ticket: TicketConfig;
  /** Ticket-scoped mailbox limits (Beta.14). Limits shape WHEN and HOW MUCH is delivered; they never cause an actionable message to be dropped. */
  mailbox: MailboxConfig;
  /** Optional ceiling on development teams working at the same time across the whole repository (tickets and independent teams together). Absent = no ceiling, exactly as in Beta.13. */
  maxActiveTeams?: number;
}

export interface TicketConfig {
  /** Implementation workers per ticket (the ticket lead is not counted). Default 3, range 1 to 8. */
  maxTeams: number;
  /** Refuse to launch workers or activate a ticket unless the sessions are really restricted from SendMessage and ListAgents (a session-only deny rule from ESSPI's launch, or the developer's own settings), not just by ESSPI's guard, whose firing for those tools is unverified. Default TRUE since Phase 6; false is an explicit, warned opt-out to the guard-only level. */
  requireMessagingDeny: boolean;
}

export interface MailboxConfig {
  /** Shortest time between two automatic wake-ups of the same idle session. Default 300 seconds, range 30 to 3600. */
  wakeIntervalSeconds: number;
  /** Automatic wake-ups one session may receive per ticket. Default 6, range 0 to 50. 0 turns automatic wake-up off (next-interaction delivery still works). When it is used up, pending messages stay queued, are shown as unread in the live monitor, and are delivered at the session's next interaction. */
  maxWakesPerSession: number;
  /** Largest message body delivered in ONE wake-up or hook delivery, in bytes. Default 2048, range 256 to 16384. A longer message is split over several deliveries in order; nothing is truncated away or dropped. */
  maxMessageBytes: number;
  /** Unread messages one session may have queued. Default 100, range 10 to 1000. Past it the SENDER is told to stop (the message is refused with a reason), so the cap never silently discards anything. */
  maxQueuedMessages: number;
}

export interface ConflictConfig {
  detect: boolean;                                    // simulate the merge for every active team when the target moves (read only, no tokens)
  dispatch: "queue" | "headless";                     // queue: announced to the session at its next prompt (default). headless: ESSPI starts a bounded `claude -p` worker when the team is idle
  autoMinor: boolean;                                 // the developer's explicit authorization: an engine-classified MINOR conflict may be resolved without Revision Approval (always re-verified, never published without PR Creation Approval)
  syncOpenPrs: "conflicts" | "always" | "never";      // teams whose PR is already open: act on conflicts only (default), also merge clean target updates, or only notify
  comment: boolean;                                   // post one short comment on the PR after an authorized update that resolved a conflict
  headless: { maxBudgetUsd: number; timeoutMinutes: number; quietSeconds: number; allowedTools: string[]; model?: string };
}

export const DEFAULT_CONFIG: Config = {
  maxRepairAttempts: 2,
  pollIntervalSeconds: 15,
  prPollSeconds: 15,
  rateBudgetPerHour: 800,
  ciRefreshSeconds: 60,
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
  conflicts: { detect: true, dispatch: "queue", autoMinor: false, syncOpenPrs: "conflicts", comment: true, headless: { maxBudgetUsd: 2, timeoutMinutes: 20, quietSeconds: 120, allowedTools: ["Read", "Glob", "Grep", "Edit", "MultiEdit", "Write", "Bash"] } },
  ticket: { maxTeams: 3, requireMessagingDeny: true },
  mailbox: { wakeIntervalSeconds: 300, maxWakesPerSession: 6, maxMessageBytes: 2048, maxQueuedMessages: 100 },
};

export const teamKey = (n: string | number): string => String(n).replace(/^team/i, "");
