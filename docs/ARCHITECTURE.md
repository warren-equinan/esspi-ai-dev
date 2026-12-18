# ESSPI AI-Dev: architecture

> Technical reference for people who maintain or audit ESSPI. You do **not** need it to install or use ESSPI: start with the [README](../README.md).

## Part 1. Overview: components, diagrams and design

### How it works: AI where reasoning helps, deterministic code everywhere else

ESSPI is a hybrid:

- **AI agents** (Claude Code sub-agents) do the reasoning: analysing a requirement or ticket, technical planning, implementation and verification.
- **Deterministic TypeScript** (the *Main Coordinator*, the `esspi` command and Claude Code hooks, with zero runtime dependencies) does everything that must be predictable: workflow state, authorization and approvals, scheduling and dependencies, monitoring, Git and the hosting provider's API. Conversation between sessions is **not** part of it: since Beta.15 it is Claude Code's own `SendMessage` / `ListAgents`. These operations make **no model calls**.

**Beta.14 extends Beta.13; it does not replace it.** Everything from Beta.13 (independent parallel teams, completion precheck and repair, dependency preparation, Live Monitor, GitHub and Bitbucket support) works exactly as before and needs none of the new parts. Collaborative tickets are an additional mode that you opt into per ticket with `/esspi-ai-dev:ticket`.

> **Beta.17 (developer preview; offline-tested, not live-validated).** Adds adaptive parallel-first ticket delegation, role-specific monitor views, automatic integration, synchronization and re-verification, and a completion cleanup that retires the ticket's monitor and asks launcher 0.4.0 to close the worker terminals. The Beta.17 additions are summarised in the section "Beta.17: adaptive delegation and completion cleanup" at the end of this document, with diagrams.
>
> **Beta.16.** Beta.16 (`0.1.0-beta.16`) is Beta.15 plus approvals proven after the hook (`engine/claims.ts`) and a launcher install that does not need VS Code's window connection; see [BETA16-NOTES.md](BETA16-NOTES.md).
>
> **Beta.15.** Beta.15 removes the ESSPI mailbox and wake-up mechanism in favour of Claude Code's native messaging, and installs the VS Code launcher from `/esspi-ai-dev:setup`. See [MIGRATION-BETA15.md](MIGRATION-BETA15.md). **Native message delivery between real sessions and the automatic extension installation have not been validated live.**
>
> **Developer preview, not live-validated.** Beta.14 passed 892 of 892 offline and simulated tests (real engine and real Git with fake Claude sessions and fake providers), a strict plugin validation and TypeScript type checking, and its mechanisms were proven in earlier live feasibility experiments. **Production live validation of Automatic Ticket Delegation was intentionally deferred to manual developer testing** and has not been done by the maintainers: no complete collaborative ticket has been run with a live model. Use a disposable project first and follow [`BETA14-MANUAL-TESTING.md`](BETA14-MANUAL-TESTING.md). **Automatic Ticket Delegation supports Linux and WSL2 only**; independent-team mode is unchanged. See the [security model](SECURITY-MODEL.md).

### Components

| Component | Kind | Responsibility |
| --- | --- | --- |
| **Main Coordinator** | Deterministic TypeScript (`esspi` CLI + hooks) | Workflow state and schema migration, approvals and authorization, guardrails, delegation authority, dependency scheduling, worker scope enforcement, session management and launching, native-messaging briefs and relays (it never routes or reads a message), parent-branch integration, the Awaiting Developer Approval display, VS Code launcher installation under the Setup Approval, monitoring, Git, previews, PRs, reports and metrics |
| **Team Orchestrator** | AI (the Claude session of each team; the `team` skill) | Runs one team's workflow and calls the agents below. In ticket mode the same orchestrator, running as the **ticket lead** `T<n>` (the `ticket` skill), analyses the ticket and proposes the split; a worker session follows the `ticket-worker` procedure. It is not a new agent |
| **Setup Agent** | AI | Discover the repository, stack and Blueprint readiness; propose and apply approved setup changes |
| **Code Scout** (optional) | AI | Read-only exploration of existing code, patterns, reuse and conflicts |
| **Planning Agent** | AI | Refine requirements, design the solution, write the specification and plan (for a ticket: the plan and the proposed split) |
| **Development Agent** | AI | Implement the approved plan test-first; apply authorized revisions |
| **Verification Agent** | AI | Independently test and review; never fixes code |
| **Advanced Review Agent** (optional) | AI | Deeper review when risk justifies it |
| **AI Blueprint** | External | Specification, build plan and the `/complete` lifecycle that ESSPI drives and validates; ESSPI never edits Blueprint's own files |
| **VS Code launcher extension** (optional, installed by setup) | JavaScript, one file, bundled in the plugin (0.4.0) | Opens the interactive terminals of a ticket's workers and, since 0.4.0, closes exactly those terminals once the ticket is finished. It decides nothing, restarts nothing, kills nothing and touches no setting |
| **Claude Code native messaging** | Claude Code (`SendMessage`, `ListAgents`) | Conversation between a ticket's lead and workers. ESSPI does not restrict, route, store or wake on it; a message is a note, never an approval |
| **Hosting providers** | Adapters | GitHub (through `gh`) and Bitbucket Cloud (REST API, your API token) |

```mermaid
flowchart TB
    Dev([Developer]) -->|typed approvals, commands| CC[Claude Code sessions]
    CC -->|hooks and esspi CLI| MC
    subgraph MC [Main Coordinator: deterministic TypeScript, no model calls]
      ST[State and schema migration]
      AP[Approvals and authorization]
      GD[Guardrails and caller authentication]
      DL[Delegation authority and scope enforcement]
      SC[Dependency scheduling and integration]
      NM[Native-messaging briefs and relays]
      LI[Launcher install under Setup Approval]
      AD[Awaiting Developer Approval display]
      LM[Live Monitor, reports, metrics]
      GP[Git, previews, PR monitoring]
    end
    CC --> TO[Team Orchestrator, or ticket lead T-n]
    TO --> AG[Setup, Code Scout, Planning, Development, Verification, Advanced Review agents]
    AG --> BP[AI Blueprint]
    MC --> GH[(GitHub or Bitbucket Cloud)]
    MC -.->|launch requests| EXT[VS Code launcher, optional]
    EXT -->|opens terminals| CC
    LI -->|code --install-extension, bundled VSIX, after Setup Approval| EXT
    CC <-->|ticket members only, notes not approvals| NM2[Claude Code native messaging: SendMessage and ListAgents]
```

**Two ways to work, in the same repository, at the same time.**

- *Independent teams* (`/esspi-ai-dev:team N "task"`): you assign each task to a numbered team. Each team has its own branch, worktree, specification, approvals, Blueprint `/complete` and **its own PR**.
- *Collaborative tickets* (`/esspi-ai-dev:ticket <file>`): one ticket becomes one parent (ticket) branch, one plan approval and one PR. When the work really splits, **workers** (ordinary numbered teams) develop and verify slices on their own worker branches and worktrees; the engine integrates them fast-forward-only into the ticket branch, the lead verifies the whole, and the **lead alone** runs Blueprint's `/complete` once and publishes one PR. A worker's `esspi ticket handoff` is an internal engine operation, **not** Blueprint's `/complete`, and workers never create pull requests.

```mermaid
flowchart TD
    T[Ticket file] --> L[Ticket lead T-n: analysis by the Team Orchestrator]
    L --> D{Split worth it?}
    D -->|no: one worker| ONE[Ordinary single-team workflow, one plan, one PR]
    D -->|yes| P[Plan + proposed delegation.json]
    P --> V[Engine validates the proposal: ownership, dependencies, limits]
    V --> A{ONE human plan approval, typed by you}
    A -->|approved| ACT[esspi ticket activate: free team slots, worktrees, engine-signed delegations]
    ACT --> W1[Worker team 2: own branch and worktree]
    ACT --> W2[Worker team 3: own branch and worktree]
    W1 -->|develop, verify, handoff| IN
    W2 -->|develop, verify, handoff| IN
    W1 <-->|SendMessage / ListAgents, native Claude Code| W2
    L <-->|SendMessage / ListAgents, native Claude Code| W1
    IN[Parent-branch integration: fast-forward only, in plan order] --> IV[Integrated verification and preview]
    IV --> R{PR Creation Approval, typed by you}
    R --> C[Blueprint /complete, once, by the lead]
    C --> PR[One PR for the ticket; a human merges]
```

**Other parts of the design, in one place.**

- **State management and schema migration.** State lives outside the repository in `~/.esspi-ai-dev/<repoId>/` (or `$ESSPI_STATE_HOME`). The Beta.13 state format stays unchanged until you start your first ticket; that moves the repository to schema 2 (ticket data), checked so that a session running an older plugin refuses to operate instead of corrupting it. Existing tasks, approvals and history are kept.
- **Delegation authority.** A worker acts only under a `Delegation` that the engine **signs** from the plan you approved. It names the worker's owned paths, read-only paths and dependencies. It is **not** a human approval and can never stand in for one.
- **Worker scope enforcement.** Guardrails refuse edits outside a worker's owned paths, the lead's editing of a worker's area while that worker runs, and git operations that would publish or rewrite refs. Integration re-checks scope from Git itself.
- **Session management.** The engine knows which Claude sessions exist (a registry with process identity), prevents duplicate sessions for one worker, resumes a worker or the lead in place, and identifies a calling session at the engine boundary for sensitive operations.
- **Human approval gates.** Setup Approval, Plan Approval, Revision Approval, conflict and completion-repair approvals, PR Creation Approval and the merge are yours. The approvals hook records a decision only when it can show the message was typed by a human in a real interactive Claude Code session; since Beta.15 it also refuses a transcript that cannot show where a message came from when peer messages are possible (see the [security model](SECURITY-MODEL.md)).
- **The workflow authority is the TypeScript coordinator.** Messages, agent output and hook text are data. State, signed delegations and recorded approvals decide what is allowed.


---

## Part 2. Detailed architecture (as built)

### ESSPI AI-Dev: architecture (as built; original text 0.1.0-beta.8, later sections per release; Beta.14 section at the end)

## Ownership
- **Main Coordinator** = the `esspi` CLI (`engine/*.ts`) + hooks. Deterministic TypeScript, **no model calls**. One logical authority
  per repository via a cross-process lock; state at `~/.esspi-ai-dev/<repoId>/` (`repoId` = hash of the git common dir, identical from every worktree).
- **Team Orchestrator** = the Claude session of each team (the `team` skill). It spawns on-demand agents: `code-scout` (Haiku), `planning`,
  `development`, `verification` (Sonnet), `advanced-review` (Opus, only when risk warrants), `setup`. Git automation is scripts.
- **GitHub** is the real boundary for remote actions. Hooks are guardrails (see "Limits").

```mermaid
flowchart TB
  Dev["Developer"] --> S1["Terminal 1: Claude session, team 1 (worktree 1)"]
  Dev --> S2["Terminal 2: Claude session, team 2 (worktree 2)"]
  S1 & S2 --> CLI["esspi CLI: lock + atomic state"]
  S1 & S2 -.every tool call.-> G["PreToolUse guard"]
  Dev -.typed decisions.-> A["UserPromptSubmit approvals hook"] --> CLI
  CLI --> ST[("state.json, events.jsonl, signed approvals")]
  CLI --> GIT["git: worktrees, merge-tree, merge"]
  CLI --> P["Provider: GitHub via gh"]
  W["Background monitor (esspi monitor --daemon, one per repo)"] --> CLI
  W --> N["Notifications to teams"]
```

## Gates (all enforced in code, fail closed)
```mermaid
stateDiagram-v2
  [*] --> INITIALIZING
  INITIALIZING --> PLANNING
  PLANNING --> WAITING_PLAN_APPROVAL: plan-submit
  WAITING_PLAN_APPROVAL --> DEVELOPING: human approve plan
  DEVELOPING --> VERIFYING
  VERIFYING --> PROPOSING_REVISIONS: substantive finding or failed required check
  VERIFYING --> REVISING: routine repair (lint, format, type, unit), bounded, no approval
  PROPOSING_REVISIONS --> WAITING_REVISION_APPROVAL
  WAITING_REVISION_APPROVAL --> REVISING: human approve revisions
  REVISING --> VERIFYING: engine checks the cycle (paths, files, lines, spec)
  VERIFYING --> PREPARING_FINAL_REPORT: required checks passed
  PREPARING_FINAL_REPORT --> WAITING_PR_CREATION_APPROVAL: report + automatic preview URL
  WAITING_PR_CREATION_APPROVAL --> PROPOSING_REVISIONS: revise pr (feedback)
  PROPOSING_REVISIONS --> REVISING: feedback-route minor (authorized, bounded)
  PROPOSING_REVISIONS --> PLANNING: feedback-route material
  WAITING_PR_CREATION_APPROVAL --> COMPLETING: human approve pr (authorizes Blueprint /complete AND the PR; claim + lease)
  WAITING_PR_CREATION_APPROVAL --> PUBLISHING: human approve pr when /complete is not needed or already valid
  COMPLETING --> PUBLISHING: complete-record validated from Git
  COMPLETING --> PROPOSING_REVISIONS: /complete changed reviewed code, or needs a code change
  COMPLETING --> PREPARING_FINAL_REPORT: target moved or approval stale (no second /complete)
  PUBLISHING --> WAITING_CI: esspi publish (push + PR)
  WAITING_CI --> WAITING_HUMAN_REVIEW
  WAITING_HUMAN_REVIEW --> WAITING_HUMAN_MERGE
  WAITING_HUMAN_MERGE --> COMPLETED: GitHub confirms merge (human merged)
```
- An approval record = (task, type, **hash of the exact version**, decision, signature). New plan/proposal/code/target/head => new hash => old
  approval no longer matches. Records are written only by the UserPromptSubmit hook from text the developer typed; the CLI has no approve command.
- `esspi publish` is the only code that runs `git push` / `gh pr create`; it re-derives the approved hash from the live worktree + freshly fetched target, and looks at the target again immediately before the push, after the push and before the PR is created (a move there invalidates the approval; before the PR exists nothing is created), and once more after the PR exists (a move there cannot be undone: it is recorded as `publish-target-moved`, the sync state becomes STALE and `publish` prints a note). These looks narrow the window; they do not close it: no operation makes "check the target, push, create the PR" atomic on a hosting service, and a move after the last look is found only by the monitor's next poll. The push is a plain fast-forward, so a concurrent push to the task's own branch is refused by the host and never forced. Covered by `tests/publish-hardening.test.ts`,
  and refuses (and invalidates the approval) on any difference, on lost auth, or when the remote can't be reached. Never force-pushes; never merges.
- `PUBLISHING` is reachable only after PR Creation Approval AND, for a task with an approved Blueprint spec, a validated completion (`workflow.ts` gate `GATE_COMPLETION`; `publish` re-reads Git and refuses with `NOT_COMPLETED`).
- `COMPLETED` is reachable only when the provider reports `MERGED` with `mergedAt`.

## The simplified human-in-the-loop lifecycle (0.1.0-beta.3; ordering revised in 0.1.0-beta.4, see the next section)
The developer decides at four points only: **Plan Approval**, **Revision Approval** (only for substantive changes and conflict resolutions), **PR Creation Approval** and the
manual merge. Between them the Team Orchestrator runs development, TDD, tests, independent verification, conditional advanced review, safe sync, the preview, the report
and, after `approve pr`, the push and PR creation. There is no QA or preview gate.

**Authorized-minor mode.** REVISING can be entered without Revision Approval in exactly two ways, both recorded in `task.autoRevision`:
`kind: "feedback"` (opened by `esspi feedback-route teamN minor` after the developer's own signed `revise pr` record; the route verifies that record and the report hash) and
`kind: "routine"` (opened by `verify-record` for failed lint, format, type or unit checks when nothing substantive was found and the bounded repair budget is not used up).
The engine, not the model's classification, enforces the bounds (`engine/minor.ts`):
- allowed paths only: plan files, files already in the branch footprint, test files;
- never dependency manifests or lockfiles, CI, config or env files, or security-sensitive paths. The guard denies these at write time; `evaluateCycle` re-checks the whole cycle at `advance REVISING -> VERIFYING` and refuses (`MINOR_LIMIT`);
- per-cycle caps (default 5 files, 150 changed lines) **and** cumulative caps since the last human-approved baseline (default 10 files, 300 lines; union of files, summed lines), so a substantive change cannot be split into small ones;
- the spec contract may not change; a change to it already returns the task to PLANNING;
- config `minorChange` sets the caps; they are upper bounds only and never override those checks. An over-limit cycle escalates in place with `feedback-route substantive` (the exact code goes to Revision Approval).
Every cycle appends to `task.revisionLog`; each verification result is archived (`verification.N.json`, `task.verificationLog`), and the final report shows the revision history. Feedback cycles are unbounded (`feedbackCycles`; `retries` reset), autonomous repair attempts are bounded (`maxRepairAttempts`).

**Feedback loop.** The approvals hook turns `revise pr "..."` (or `reject pr "text"`) into `task.feedback` and moves to PROPOSING_REVISIONS. The orchestrator forwards the text to the Development Agent and routes it:
`minor` (authorized work), `substantive` (one consolidated proposal -> Revision Approval), `material` (changes the requirements -> PLANNING and a fresh Plan Approval). `reject pr` with no text sets `task.clarification`, leaves the state unchanged and refuses publish; the orchestrator asks the developer.
Each cycle changes the code identity, so the PR hash (which now also covers the plan hash) changes and the earlier PR approval no longer matches. Other teams are unaffected.

**Conflicts through revisions.** `conflict-propose` creates a revision of `kind: "conflict"` and waits in WAITING_REVISION_APPROVAL; `approve revisions` (or the legacy `approve conflicts`, mapped to it) moves to REVISING with the sync marked SYNCING; `sync-complete` returns to VERIFYING.

## Synchronization and monitoring
`esspi sync` simulates with `git merge-tree --write-tree` (committed snapshots only), acts only at a safe checkpoint (agent idle, worktree clean),
merges the target into the branch (no rebase, no force), and invalidates report/verification. A clean merge needs no decision; conflicts need `approve revisions` (the one exception, authorized by the developer and limited to minor conflicts, is the Beta.11 section below), bound to
(proposal, target sha, head sha); a target move makes the proposal stale.

**Automatic monitoring (`engine/watcher.ts`, `engine/notify.ts`).** A detached, per-repository `esspi monitor --daemon` process polls the target (`git fetch`) every `pollIntervalSeconds` and each open PR (`gh pr view`) every `prPollSeconds` (both default 15 s, floor 5 s; `ESSPI_WATCH_INTERVAL_MS` overrides both for tests) and runs the same `monitor.tick` as before (fetch target, query PRs, mark STALE, dedupe by ref+sha). It is started by `esspi start`, by SessionStart and by the ambient prompt hook (`ensureWatcher`), so no slash command is needed. It writes a heartbeat to `state.monitor.watcher`, exits when no team is active, when stopped (`esspi monitor stop`), when replaced or after `ESSPI_WATCH_MAX_MINUTES`, and is disabled by `ESSPI_NO_WATCHER=1` or config `monitorWatcher: false`.
`monitorStatus` always reports ACTIVE or INACTIVE with a reason (disabled, not running, stopped, GitHub unreachable); `status` and SessionStart print it and the ambient hook warns when monitoring is inactive.
On a merge or target move, `monitor.tick` records notifications (`state.notifications`, delivered once per recipient, a team number or `main`, shown as "Since you last looked" in `status` and in hook context) and, when `autoSyncOnMerge` is on, merges the target only into teams in WAITING_PLAN_APPROVAL with a clean worktree. All other teams are notified and their orchestrators synchronize at the checkpoints before verification and before the report. **Limit:** an idle model session cannot be woken; ESSPI says so instead of claiming otherwise.

## Pull-request monitoring and conflict jobs (0.1.0-beta.11)
- **One shared monitor per repository**, one cycle at a time (`tryLock(monitor)`), every 15 s by default for BOTH `git fetch` and `gh pr view` (`pollIntervalSeconds`, `prPollSeconds`). The old separate 60 s PR poll is gone. A PR is read when its schedule is due, when the target moved (immediate check), or when a GitHub back-off ends; never twice in a cycle, and a read made a moment ago by another process is reused. A rate limit stops further PR requests in that cycle and backs off exponentially (60 s base, 15 min cap); git keeps going. The Live Workflow Monitor's 2 s redraw reads local files only.
- **Notification dedupe** is deterministic: event keys (`moved:<task>:<sha>`, `merged:<task>:<pr>`, `conflict:<jobkey>`, ...) are kept in `state.monitor.seen` (bounded, persisted), so a monitor restart or session recovery re-announces nothing; only a new target SHA, PR or job is announced.
- **Conflict jobs** (`engine/conflictjob.ts`): one `ConflictJob` per task with key `taskId:branchHead:targetSha`. A new head or target supersedes it (kept in `conflictLog`). Detection reuses the merge simulation (`assessMerge`, cached per head/target pair) and `classifyConflict` (deterministic path, scope and size rules; manifests, lockfiles, CI, configuration and security-sensitive paths are never minor).
- **Dispatch**: `queue` (default) shows the job in SessionStart/status and waits for a session at a safe checkpoint (`esspi conflict-job begin`); `headless` (opt-in) lets the watcher start one detached `esspi conflict-job run teamN` that runs the existing Development and Verification agents with `claude -p` (no new agent, `--permission-mode acceptEdits`, `--max-budget-usd`, timeout, bounded attempts, no `--dangerously-skip-permissions`).
- **Minor conflicts** skip Revision Approval only when `conflicts.autoMinor` is true in the developer-only `config.json`. The ENGINE starts the merge, the agent edits only the conflicted files (guard-enforced), and the ENGINE checks the result (`conflictcheck.ts`: no markers, no wholesale one-sided take, every line only one side added survives, nothing outside the conflicted files) and commits it. Verification always runs afterwards; PR Creation Approval is always asked again. Everything else goes through the existing proposal and Revision Approval.
- **Leases** (`conflictlease.ts`): a fencing token, the worker's pid and heartbeat. A live lease keeps every other session out (guard `exclusiveDeny`); an expired lease is not proof the worker stopped, so a takeover needs the holder to be provably gone (or an interactive holder that has been quiet), and it changes the token so the old worker cannot finish. COMPLETING and publishing are never interrupted.
- **Publishing** an update is `publish` as before, hardened: a per-task lock, `REMOTE_DIVERGED` when the remote branch holds commits that are not in HEAD (never forced), no push when the remote already has HEAD, the existing PR is reused, and one idempotent comment (hidden marker plus a persisted claim) is posted after a successful push.

## Runtime (run) folder per team
`<worktree>/.esspi/run/` holds a team's scratch files: the plan summary it submits, Code Scout findings, verification output, the PR body draft. It is:
- **inside the team's own worktree**, so it is within the session's working directory (strict "no writes outside the working directory" settings need no extra
  configuration) and travels with the team;
- **private to the team**: the guard lets only the owning task's session read or write it (other teams' sessions are refused for Read, Glob, Grep and writes; an unbound
  developer-level session may read but not write); read-only agents (verification, scout, advanced review) may write only there; `.esspi/.gitignore` is ESSPI's, not
  the agents'. Ownership comes from each task's recorded `runDir`, so tasks created before this layout keep working. Glob/Grep are checked only when given an explicit
  path; a search rooted above several worktrees is not intercepted (best-effort, like the other string checks);
- **out of Git and out of the code identity**: ignored by the repo-local exclude *and* by a self-ignoring `.esspi/.gitignore` (so it stays out even if the exclude is lost);
  the identity hash is computed on a throwaway index with `blueprint/`, `.claude/` and `.esspi/` removed, so scratch files never change "what was verified";
- **not a source of truth**: everything an approval depends on is copied into the coordinator's central state at submission (`tasks/<id>/plan.vN.md`, `spec.vN.md`,
  `revisions.vN.md`, report and PR body) and hashed there; editing the run-folder copy afterwards changes nothing. The plan hash also covers Blueprint's
  `current-feature.md`, so changing the specification invalidates the approval;
- **preserved before cleanup**: `cancel` and `cleanup` first copy the run folder (symlinks skipped, size-capped) to `tasks/<id>/run-archive/` in central state, then remove the
  worktree only if it is clean (ignored run files do not block removal).
Coordinator state (tasks, signed approvals, events, locks, previews, workspace file) stays centralised under `~/.esspi-ai-dev/<repoId>/`; no state lives in a worktree.

## Blueprint landing and parallel teams (0.1.0-beta.4)
`engine/blueprint.ts` and `engine/setup-landing.ts`. AI Blueprint is the workflow for the product work; ESSPI adds orchestration around it and never duplicates it.

**Policy and readiness.** `judge(files)` reads `blueprint/config.json`, `blueprint/.state/manifest.json` and the build plan from a Git ref (`git show ref:path`, never the working tree) and fails closed. The policy is `git.landing: "pull-request"` with Blueprint >= `MIN_BLUEPRINT` 1.12.0 (`PINNED_BLUEPRINT` 1.17.0 is the tested version used for upgrades). `checkBaseline` fetches and checks the target ref and the remote default branch when they differ; `assertBaselineReady` throws `BASELINE_NOT_READY` and is called by `startTeam` (non-queued), `activateQueued` (a failing queued task is *held* with the reason, not failed) and `publish`. A failed fetch means "cannot verify" and refuses. Recovery, cancel, backup, status and `setup-check` are never gated. `esspi status` prints "Blueprint landing: READY/NOT READY" from local refs only.

**Setup flow (reuses the setup approval mechanism).** `esspi setup-landing plan` is read-only and yields an 8-hex proposal id (a hash of the baseline sha, the versions and the steps). The developer types `/esspi-ai-dev:setup approve <id>`; `engine/hooks.ts` records the typed `setup-apply` authorization with flag `hash:<id>`. `applyLanding` consumes it, creates the worktree `esspi/setup-blueprint-landing` from the fetched target, runs the pinned updater when the version is below 1.12.0, merges only `git.landing` (`mergeLanding`: text-level, keys, order and indentation preserved), checks the changed paths against an allowlist, commits, pushes that branch only (never the target, never forced), opens one pull request through the provider and records `state.setup`. The developer merges it; teams can start once the merged baseline passes `judge`.

**Parallel teams.** `start N "Title" [--feature <number|title>]`: `planFeature` picks one build-plan item (or a new title) and derives Blueprint's branch `<featureBranchPrefix><kebab-title>`; the reservation (`task.feature`) is claimed with the team slot under the state lock and `assertFeatureFree` refuses a second non-terminal task for the same item. In-flight tasks keep their stored branch names. `alignLocalDefault` (under the `align-default` lock) fast-forwards the local default branch only when it is merely behind, because Blueprint accepts a pre-created worktree only if HEAD equals the local default branch. `plan-submit` refuses a spec whose `**Branch:**` is not the task branch. Planning runs `/feature <number>` (or the exact reserved title), which finds the pre-created worktree; the build plan stays the single canonical copy and each worktree holds its own `current-feature.md`.

**Consolidated setup (0.1.0-beta.7)** (`engine/setup-plan.ts`, `engine/setup-landing.ts`, `engine/setup-cleanup.ts`). One setup pull request replaces the Beta.4 "landing only" change.
- *Assessment* (`assessCommitted`): everything is read from the committed target ref with `git ls-tree`/`git show` (installed, version, `git.landing`, `AGENTS.md` present and free of Blueprint's onboarding marker, Verify command in `AGENTS.md` or documented exception in `.esspi-ai-dev.json`, plans real or placeholder, overview generated, CI workflow present). Required items (installed, >= 1.12.0, landing, onboarding, Verify or exception, overview when plans are real) versus warnings (no CI, no roadmap, older compatible version, unreadable `.esspi-ai-dev.json`). The build plan is never required to have items: placeholder plans are a warning and free task titles always work; the team-start gate (`assertBaselineReady`) still checks only landing and version.
- *Scope and id*: `SetupScope = {install, update, config, adoption: adopt|onboard|null, overview, verify: ci|exception|null, pinned}`; the 8-hex approval id hashes the scope, not the base commit.
- *Phases* in `state.setup`: `prepared` (recorded before the worktree exists), `published`, `merged`, `cleaned`. `prepareSetup` (typed approval for the id; resume with the same scope needs none, a changed scope needs a new one) creates or reuses the ESSPI-owned worktree and runs the deterministic steps idempotently (pinned `npx create-ai-blueprint@1.17.0 --yes --claude`, with an existing `AGENTS.md` set aside and restored byte for byte; pinned `update --yes` only below 1.12.0; `mergeLanding`), then prints the brief. The Setup Agent follows Blueprint's own `/adopt` or `/onboard`, `/overview`, `/ci` skill files there. `finishSetup` revalidates the scope against the fresh target (renewed approval if it changed), enforces the allow-list and the own-files rule (delete/empty/>50% loss blocks, smaller loss warns), judges the staged tree with the same assessment plus the pinned `status --json`, commits, rebases the unpublished commit onto a moved target, pushes only the setup branch, opens or finds ONE PR. All of it under the `setup` lock.
- *Cleanup* (`cleanupSetup`, called by `tick` and `setup-check`): provider says MERGED with a merge time **and** `baseRef` equals the expected target branch; worktree and branch are the recorded ones; worktree clean (untracked included); local tip equals the pushed head (and the PR head when reported). Then `git worktree remove` (no force), `git branch -D` (the head commit, not ancestry, is the proof, so squash and rebase merges work), prune. Anything else is kept and explained.

**Spec lifecycle across `/complete` (0.1.0-beta.5)** (`engine/spec.ts`, `specStatus`). The contract approved at Plan Approval is stored (`spec-contract.vN.json`). Order of evidence: (1) the active spec, if its contract matches; (2) a real work item in the active file that differs is drift, whatever the history folder holds; (3) otherwise (missing, empty or Blueprint's reset stub) an archive under `blueprint/history/{features,fixes,rollbacks}/` that this branch added or changed, found whether committed, staged, modified or untracked, never one already on the target. `splitArchive` takes only the text before Blueprint's completion annotation as the spec and, when the annotation carries `specBytes` and `specSha256`, requires them to match (an edited archive is rejected); the contract is then compared on its own against the approved sections. Failures say where ESSPI looked. When the check does fire, `enforceSpecContract` records `task.specDrift` (the state it interrupted) and returns the task to PLANNING; `esspi spec-recover` (`specRecover`) is the way back: it re-runs the same check, requires the exact plan approval to still be valid, re-enters the interrupted state through `transition(..., {reason:"spec-recover"})` (allowed targets are listed in `SPEC_RECOVER_TARGETS`; PUBLISHING and COMPLETED are not among them; the gates on DEVELOPING and REVISING still apply), and restores the task's passed verification only when the archived `verification.N.json` hashes to the logged hash and `codeIdentity` (which includes uncommitted changes) equals the verified one. It records no approval.

**Completion order (0.1.0-beta.8).** develop (plain local checkpoint commits, spec still active) -> sync -> verify and revisions -> sync -> required preview -> `report-prepare` (clean tree; the report's "What your approval does" section) -> one message (URL, report, PR request) -> developer review and any revisions (spec still active) -> `approve pr` (authorizes Blueprint's `/complete` AND the PR) -> `COMPLETING`: `complete-begin` (lease) -> Blueprint `/complete` through its single work commit, stopping before landing -> `complete-record` (engine validates Git) -> `PUBLISHING`: `publish` pushes and opens the PR -> manual merge -> monitor notifies and synchronizes -> Blueprint's post-merge `/complete` recovery (verification and cleanup) if the session is alive. The guard's `blueprintWritable` window is now PLANNING states plus `COMPLETING` (it was the report stage); code edits, push, `gh pr create` and merge stay denied everywhere.

## Dependency readiness (0.1.0-beta.13, `engine/deps.ts`)
`planDeps` (called by `planSubmit`) records `plan.deps` and, when there is anything to authorize or to say (a lockfile, conflicting lockfiles, no lockfile at all, another stack), appends a "Dependencies" block between `esspi:deps` markers; the block is part of the plan text and so of the plan hash (`--deps-scripts "<why>"` flips install scripts ON and changes the hash). Package manager: the single lockfile present (`package-lock.json`/`npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`/`bun.lockb`) or `packageManager` in `package.json` when several exist; a disagreement or no lockfile means ESSPI installs nothing. A Node project with NO lockfile is never silently treated as ready: the plan block carries `NO_LOCKFILE_WARNING` (dependency readiness cannot be established, versions are unpinned, ESSPI installs nothing and never generates a lockfile), `esspi deps-check` reports it and is not `ok` even when a hand-installed `node_modules` exists ("UNVERIFIED"), and `deps-prepare` refuses (`DEPS_NOT_AUTHORIZED`) with the same text. Adding a lockfile is a separate change the developer decides on. Frozen installs only (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable --mode=skip-build` for Yarn Berry or `--frozen-lockfile` for classic, `bun install --frozen-lockfile`), with `--ignore-scripts` plus `npm_config_ignore_scripts` / `YARN_ENABLE_SCRIPTS=false` unless the approved plan says scripts are needed. `esspi deps-prepare teamN` requires the signed plan approval, a task state of DEVELOPING/REVISING/VERIFYING/ADVANCED_REVIEW, a plan that carries an installable `deps` block and a detection that still matches it (package manager, lockfile and its hash unless the lockfile is one of the plan's files). It validates the real worktree (own git toplevel and branch; `node_modules` absent or a real folder inside it; a symlinked or foreign `node_modules` is refused and never written through), runs under a per-task lock `deps-<task>` (no repository-wide lock), uses the same secret-free environment as the preview, writes its log under the state directory, refuses when the install changed `package.json` or the lockfile, and checks that every declared dependency exists afterwards. `esspi start`, hooks and the monitor never install. Other stacks are detect-only. Preview's own `--install` path is unchanged.

## Blueprint completion after approval (0.1.0-beta.8)
`engine/completion.ts`. Verified against the pinned Blueprint 1.17.0 `/complete` skill and its `completion-archive.md` / `completion-recovery.md` references (read as text; not run live).

- **Claim.** `approval.ts` calls `onPrApproved` inside the signed-approval write. `completionStatus` reads Git (never a session's word): `not-applicable` (no spec was approved with the plan), `none` (the approved spec is still active), `partial` (an archive exists but is staged/uncommitted or the tree is dirty), `valid` (archive committed and matching the approved contract, annotation for this branch, active spec reset, build-plan item checked, no open P0/P1, no pending review, clean tree) or `invalid`. `none`/`partial`/`invalid` create `task.completion = {state: "claimed", reportHash, reviewedHead, reviewedCodeId, targetSha, attempts}` and move to `COMPLETING`; `valid` adopts the evidence (also how tasks started under the older order continue) and moves to `PUBLISHING`.
- **Lease.** `beginCompletion` hands out a token valid `LEASE_MINUTES` (15) after the last renewal, under the state lock. A second session is refused (`COMPLETION_IN_PROGRESS`); an expired lease can be taken over; `stop` and `recover` clear it. It re-checks that the head, tree, code identity and target still equal what the developer reviewed when `/complete` has not started (else `STALE_APPROVAL`, `/complete` NOT run), reads the phase from Git (`not-started`, `archiving`, `committed`) and tells the orchestrator to run `/complete` (resuming through Blueprint's own recovery contract), or not to. A recorded failure needs `--retry` (the developer's request); `MAX_ATTEMPTS` bounds it.
- **Validation.** `recordCompletion` (token required): exactly one new commit whose sole parent is the reviewed head; every changed path is on Blueprint's own bookkeeping list (one new archive; the task's own build-plan item and its numeric parents checked off, nothing else; `current-feature.md` reset; findings/review files; the overview's `blueprint:source-hash` value; `prototypes/` deletions only when the approved spec names that folder); the archive's annotation names this branch and a head in this history; no P0/P1 finding open or fixed; the branch is not already on the remote. A non-bookkeeping path is `material`: the approval is invalidated and the task goes to `PROPOSING_REVISIONS`. Other problems keep the task in `COMPLETING` with the exact reason (PR creation blocked). A moved target keeps the valid completion but invalidates the approval.
- **Precheck and stamp (Beta.13).** `completePrecheck` (`esspi complete-precheck`, lease token required, the verb is team-bound) validates the STAGED index before the commit exists: nothing unstaged or untracked, only bookkeeping paths in the staged delta (`deltaCheck(..., "index")`, same rules as the post-commit check), the approved spec archived with an intact annotation (`archiveReasons`, which also requires `baseCommit` to be an ancestor of HEAD, the only safe check because Blueprint takes it from the LOCAL default branch), the active spec reset, the branch not on the remote. Problems are listed together (`driftText` gives the exact lines and the supported place for a note); a failed precheck spends no attempt, changes no state and clears any stamp. A pass stores `completion.precheck` = head, index tree, report hash, spec hash, lease token, archive path and hash. `commitGate` (called by `shellguard.gitVerdict` for a bound session in `COMPLETING`) denies `git commit` unless that stamp still matches head, lease, report, spec, worktree cleanliness and index tree, so a second or amended commit, or anything changed after the check, needs a new precheck. `recordCompletion` additionally requires the commit's tree to equal the stamped tree. Every record the Beta.13 engine claims carries `precheckRequired` (an older record gets it at the next `complete-begin` while nothing exists yet): for such a record `complete-record` treats a commit with no stamp (made around the guard, or a lost or cleared stamp) as a failed completion (`shape`), never as an exemption. Only a record WITHOUT the marker, that is one that was already mid-completion under Beta.12 when the engine was upgraded, may be recorded without a stamp: it is still judged by every other rule and logged as `completion-without-precheck` (`legacy: true`). The commit guard demands the stamp for any new commit either way. Covered by `tests/beta12-compat.test.ts`. Stamps are per task, so concurrent teams never unlock, block or invalidate each other.
- **Target changes while completing (Beta.13).** No repository-wide completion lock exists; each team's lease, stamp and archive are its own. If the target branch moves, `noteTargetMoved` records `completion.targetSeen` and one `completion-target-moved` event at the stage where it was first seen (precheck) as information only. The local commit is unaffected. The binding rules: `complete-record` clears the approval and returns to PREPARING_FINAL_REPORT; `publish` re-fetches the target and raises `STALE_APPROVAL` before any push or PR when the approved target SHA differs; a PR already created is never duplicated (a second publish is `NOT_APPROVED`). Build-plan additions from other merged teams reconcile with `planMerge`; anything else routes to the conflict flow, fresh verification and a new signed approval. Covered by `tests/completion-concurrency.test.ts`.
- **Repair (Beta.13, `engine/repair.ts`).** `esspi complete-repair teamN` takes back a FAILED, never-published completion commit so Blueprint's own `/complete` can run again; ESSPI never edits or forges a Blueprint archive. `--plan` is read-only. The repair itself needs a request the developer typed (`/esspi-ai-dev:coordinator teamN repair completion`, `authorize.ts` action `complete-repair`, scope = that team, one use). `inspect` refuses unless: the commits after the reviewed head are Blueprint bookkeeping only (`blueprint/**`, `prototypes/` deletions), the worktree is otherwise clean, no live completion lease exists, fewer than two repairs were done, and publication can be ruled out after a fresh fetch (`assertRemoteWorkAllowed` repository identity, no PR recorded or found by branch, no remote branch of that name, no remote branch containing the first completion commit; any lookup failure or unreachable host is "unknown" and refuses). Order: evidence first (`refs/esspi/recovery/<task>/<n>` + `<runDir>/recovery/<n>/completion.patch`), then `git reset --soft <reviewedHead>` (the only reset in ESSPI, never reachable by agents), then `git rm`/`git restore` of exactly the recorded paths, then proof (reviewed head, clean tree, reviewed code identity, approved spec active again). Each phase is recorded in `completion.repairs[]` first, so `--resume` continues; while a repair is open, `complete-begin`, `complete-precheck`, `complete-record`, `git commit` and the task's edit tools are refused (`repairActive`). The approval is kept only if the signed PR and plan approvals are valid, report head and code and the passed verification equal the reviewed ones, the freshly fetched target equals the recorded one and the repository identity holds; otherwise the report and completion record are dropped (`task.repairLog` keeps the count) and the task goes to PREPARING_FINAL_REPORT. Scope: one task's record and worktree under a per-task lock (`repair-<task>`); no repository-wide lock, no other team read or changed.
- **Approval binding.** `prHash` is unchanged: it binds the REVIEWED head and code identity. `publish` accepts the final head only if it is the validated `finalHead` (and `finalCodeId`) of a completion for this very approval, otherwise the reviewed head.
- **Never skipped silently.** After an invalidation the next approval re-reads Git: a completion that is still consistent is not repeated; one that is not (`invalid`) blocks publishing. Nothing re-archives a feature (Blueprint refuses to).
- **Limits.** Blueprint's own commit question is skill text; ESSPI refuses to publish unless Git shows what a correct `/complete` leaves. After a post-archive code change the archive's recorded `head` and `sourceTree` describe the earlier commit, so Blueprint's own post-merge recovery proof can stop (ESSPI's provider evidence stands). A target merge after the work commit is an extra commit for the same reason.

## Dependency queuing
`esspi start N "<title>" --after <team|taskId>[,...]`: the task claims its team slot but is `QUEUED` with **no** branch, worktree or run folder. When the provider
reports every dependency MERGED (`COMPLETED`), the next poll (`monitor`/`status`/`activate`) fetches the target and creates the worktree from it, so it already contains
the merged work. A cancelled dependency BLOCKS the waiting task (never silently starts it); unknown, self and cancelled dependencies are refused; a dependency that
already merged starts normally. Shared-file overlap between teams is surfaced as warnings at plan time; queuing is the developer's choice.

## Local preview (Phase 5, automatic since 0.1.0-beta.3, required and bounded since 0.1.0-beta.4)
`esspi preview start|status|stop teamN` (`engine/preview.ts`). Deterministic, one server per task, in the task's own worktree. A typed request still starts a preview manually; since Beta.3 the orchestrator also starts it by itself after verification.
- **Task-scoped authorization.** `plan-submit` computes a `PlanPreview` (command, framework, install policy, env files) and appends a "Local preview" block to the plan (`<!-- esspi:preview:begin/end -->`), so it is part of the plan hash the developer approves. When the hook records `approve plan`, `recordTaskPreviewAuth` stores a signed authorization bound to the task and plan hash (reusable, 90-day expiry; flag `install` only if the plan showed a lockfile install). `preview start teamN --auto` (`startAutoPreview`) requires it for the *current approved* plan hash, refuses if the dev command, the manifests (outside `plan.files`) or the env files differ from the plan (`autoPreviewProblems`), and then calls the normal verified-mode `startPreview`. `--auto` cannot be combined with `--live`, `--install`, `--allow-shared-services` or `--port`; the one-shot typed-request authorization is untouched and ignores task authorizations. Config `autoPreview: false` turns it off.
- **Port retention.** `startPreview` prefers the team's previous port when free, so a refresh after feedback keeps the URL; each team still gets its own port.
- **What it shows:** the *verified* code. The preview records the code identity it started from; if the code changes, status flips to `STALE`
  (never shown as current). `--live` is an explicitly labelled UNSTABLE view of unverified work. No branch is ever switched.
- **Safety:** binds `127.0.0.1`; free port from 3001 (reserved under the state lock so two teams never collide; unrelated listeners are
  skipped, never killed); the dev server gets a sanitized environment (no tokens/secrets from your shell); env files are only copied if
  Git-ignored and approved in config, and are never read or logged; production-looking endpoints (`.env*` host contains prod/production/live)
  block the start (names shown, never values); dependencies are never installed unless you pass `--install` (lockfile-exact).
- **Process ownership:** pid + start time are recorded; `stop` kills only that process group and refuses if the pid was reused. After a crash
  or restart the next `status` reconciles the record to `STOPPED`. `cancel`/`cleanup` stop the owned server before touching a worktree.
  `team stop` leaves a preview running (you may still be QA-ing).
- **Readiness:** a URL is reported only after the server answers HTTP (< 500); early exit or timeout => `FAILED` with the log tail.
- **Frameworks:** Next.js and Vite via the project's own `dev` script. Anything else gets manual instructions, not a guess.
- Preview state (`NOT_STARTED/STARTING/READY/STALE/STOPPED/FAILED`) is independent of workflow state and approvals.
- **Required (Beta.4).** `plan.preview.required` is true when a dev command is detected, `autoPreview` is on and the plan carries no opt-out (`plan-submit --no-preview "<reason>"`, shown in the plan block and covered by the plan hash). `report-prepare` calls `previewGate` and refuses (`PREVIEW_REQUIRED`) unless the preview is READY for the current code identity. Automatic starts are bounded per code version (`config.previewRetries`, default 2, then `PREVIEW_RETRIES_EXHAUSTED`). `preview stop` records `stoppedBy: "user"`; automatic starts then refuse (`STOPPED_BY_YOU`) until a typed `preview` request or team `resume`. `releaseSlot` revokes the task's unconsumed authorizations on cancel, completion and failure.

## Optional VS Code Workspace Manager (Phase 6)
`esspi workspace enable|status|sync|open|remove teamN|add teamN|disable` (`engine/workspace.ts`). An editor VIEW only: no agent, no workflow
stage, no approval, no Git or worktree operation, no model calls. **Off by default; opt-in** (`workspace enable`, or `setup-check --apply --enable-workspace`).
- **One owned file** `esspi-ai-dev.code-workspace` in the state directory (outside tracked source, so it can never be committed), plus a sidecar
  recording what ESSPI generated. Contents: the original checkout + each active registered worktree, labelled like `Team 1 — Header`.
  Paths are relative to the file when they share a deep ancestor, absolute otherwise. No secrets.
- **Your edits are safe.** Reconcile merges instead of overwriting: unknown keys, `settings`, your own roots, and labels you renamed are preserved;
  a hand-edited file is detected (hash) and backed up before any rewrite; an unparsable file is refused (never overwritten) until you fix it or
  pass `--rebuild`. Duplicate roots collapse by canonical path (symlinks and `..` aliases included). Written atomically under the repo-scoped lock,
  so simultaneous team starts produce one valid file.
- **Safe lifecycle.** Updated after team start, cancel, cleanup and confirmed merge. Stopped/waiting/blocked teams stay visible. A finished task leaves
  the view only when its worktree is gone or clean (a dirty one is preserved). Paths outside the registered worktrees folder (symlink escape) or missing
  are rejected with a warning. `remove`/`add` hide or restore a task in the VIEW only (per task, persisted); nothing is stopped or deleted. Root limit
  (default 6) reports what is not shown.
- **Never claims more than it knows.** `open` runs `code --new-window <file>` only when you ask (never replaces the window you are working in); with
  no CLI it prints manual steps. An already-open window does not refresh by itself: `status` says so and suggests reload / Add Folder to Workspace.
- **Failures are isolated:** a workspace error is recorded and shown in `status`, and never blocks development or publishing.
- **Not a boundary:** the guard hook still blocks cross-team and original-checkout writes even though every worktree appears in one window.

## Metrics and benchmark (Phase 7)
- **In-product metrics** (`esspi metrics`): every state a task enters is timestamped, so elapsed time splits exactly into active / approval wait /
  CI-review-merge wait / stopped. Approvals, revision cycles, retries, agent calls by role and verification counts come from recorded facts.
  Tokens come from the session transcripts that hooks linked to the task (sub-agent transcripts included), restricted to the task's time window and
  **de-duplicated by message id** (a message is written as several records; naive summing over-counts ~3x on real transcripts). Cost is never estimated.
- **Benchmark harness** (`bench/`): identical snapshots, same caps/model/tools for every arm, same endpoint (verified, nothing pushed), quality re-measured by the
  harness, failures kept, no ratio unless both arms completed with real costs. Safe by default (`--dry-run`, `--yes-spend`, per-call and per-task caps).
  Built and tested with a simulated `claude`; **never run against real models yet**, so no results exist. See bench/README.md.

## Live workflow monitor (0.1.0-beta.6)
- **Shape.** Claude Code's native multiline `statusLine` runs `statusline/esspi-statusline.mjs` (copied to `<state home>/statusline.mjs`) every 2 s (`refreshInterval`) with the session JSON on stdin and `COLUMNS`/`LINES` set. The renderer is read-only and imports nothing from the engine: it finds the task for the session's directory through `<state home>/monitor-index.json` (worktree to state folder and task id), reads `stages.json`, `agents.json`, `activity.json`, `tokens.json` under `<state>/monitor/<task>/`, formats and prints. No Git, no GitHub, no transcript scan, no state-document parse.
- **Write side (`engine/livemon.ts`).** `stages.json` is a projection of the task: `deriveStages` maps the task's history, approvals, preview, PR and verification onto the fixed stage list; it is rewritten (only when something visible changed) by a post-commit hook in `Store.mutate`, so every coordinator change is reflected without a second workflow definition. Hooks add facts the coordinator cannot know: agent start/stop (keyed by `agent_id`, duplicates and untyped helper agents ignored, a session's end or a new session interrupts agents of a session that is no longer alive), the last tool as a sanitized phrase, and tokens (byte-offset incremental tally per transcript, message-id de-duplication, attributed by file: main transcript is the session, `subagents/agent-<id>.jsonl` is that agent).
- **Isolation.** Everything is keyed by task id and found by the worktree prefix of the session's `cwd`; two teams, the main checkout and unrelated projects never share a view. Cleanup removes the view and the index entry.
- **Installation.** A plugin cannot ship a `statusLine`; ESSPI writes one entry to the user-level settings (`engine/statusline-setup.ts`), chaining a custom one, refusing managed settings and unparsable files, restoring only if the entry is unchanged. Authorization: the setup request the developer typed, or a typed `/esspi-ai-dev:monitor enable|disable` (`statusline` action in `authorize.ts`).
- **Terminal fit.** Visible rows were measured as floor((LINES-8)/2)-1 (Claude Code 2.1.340); the layout steps down (separators, folded finished stages, three lines, one line) to stay inside it, and widths are clipped to the columns.
- **Cost (measured here, Node 24).** Renderer 32 ms per refresh in a team worktree (bare Node start 21 ms; the rendering itself 0.09 ms), 21 ms elsewhere; async hook 84 ms per tool call in a team worktree (never blocks), 19 ms elsewhere.

## Git hosts: GitHub and Bitbucket Cloud (Beta.12)
- **Remote and drift** (`hosting.ts`, `coordinator.connectRepo`, `monitor.ts`): one *selected remote* (`--remote`, connected, `config.remote`, `origin`, the only one) drives detection, credentials, setup, monitoring, sync and publishing. If its URL later identifies another provider, host or repository, `noteDrift` records `repo.drift` and nothing else; `assertRemoteWorkAllowed` then stops new teams, publishing and setup before any request; existing PRs are read through `providerById` from the identity recorded on each task (`Task.hosting`); `connectRepo(revalidate)` switches only after read-only auth and repository checks pass, and a task of the old repository is never published to the new one.
- **Detection** (`provider.ts`, `hosting.ts`): `config.providerHosts[host]` > `config.provider` > `config.githubHosts` > known hosts (`github.com`, `bitbucket.org`, SSH aliases) > URL shape (Data Center `/scm/KEY/repo.git`, recognised but unsupported) > unknown. The result is stored in `RepoMeta.provider` and on each task (`Task.hosting`). `providerFor()` returns an adapter for `github` and `bitbucket-cloud` only; anything else gives the "not a supported Git host" message, local work stays available and remote publishing is blocked.
- **Provider interface**: `authStatus`, `validateRepo`, `getPr`, `findPrByBranch`, `createPr`, optional `commentPr`, `getPrs` (batch), `getCi` (separate CI read) and `budgetKey`. There is deliberately no merge, decline or approve operation.
- **Bitbucket requests** (`bitbucket.ts` -> `httpsync.ts` -> `httpworker.ts`): the engine is synchronous, so each request runs in a short-lived child Node process that receives method, URL, body and the Authorization value on stdin. The parent and the child both check `httpallow.ts`; redirects are not followed; response size and time are capped; the child gets a minimal environment.
- **Credentials** (`credentials.ts`): the file, most specific key first (`host/workspace/repo`, `host/workspace`, `host`), then a flagged environment fallback. `apiBase` exists only in the file (https, or http to loopback for tests).
- **Request budget** (`ratebudget.ts`): one counter file per credential identity under the state home (minute buckets over 60 minutes). `paceFor(used, budget, baseMs)` gives normal / stretched / paused. Only scheduled PR reads are paced.
- **Monitor step 4** reads due PRs with one batch request when the provider has one, falls back to single reads for leftovers, then reads CI only where it can have changed. State: `monitor.api` (Beta.11's `monitor.gh` is still read), `monitor.pace`, `PrRecord.stamp` / `ciCheckedAt`.
- **Normalisation**: OPEN / MERGED (needs a time) / DECLINED and SUPERSEDED as CLOSED; CI from the latest status per key (none = UNKNOWN); review from participants when they were returned; `mergeable` always UNKNOWN (the local `git merge-tree` simulation decides conflicts). Bitbucket abbreviates SHAs, so head/target comparisons use `sameSha()`.
- **Setup**: Blueprint's `/ci` generates GitHub Actions only, so Bitbucket setups use `scope.verify: "command"`; `allowedFor(provider)` excludes `.github/workflows` for Bitbucket; Pipelines is optional and reused.
- Not implemented: Bitbucket Data Center / Server, auto-generated Pipelines, review/branch-restriction evaluation, merge-queue features.

## Limits (be honest)
- Hooks and string checks are **guardrails, not a security boundary**: a determined agent could disguise a shell command. Use GitHub branch protection,
  required reviews/CI and a least-privilege token as the real boundary. Claude Code >= 2.1.314 adds `blockWritesOutsideWorkingDirectories` (tested: blocks Write/Edit incl. sub-agents; does
  not block Bash writes; works with ESSPI as is because each team's run folder is inside its worktree). ESSPI manages no OS sandbox (removed in 0.1.0-beta.2); Claude Code's own sandbox is the developer's separate choice.
- **Isolation:** Git worktrees give each team its own branch, files and run folder. That is development isolation, not filesystem security: shells, scripts and previews run with the developer's own access.
- Merge simulation cannot see uncommitted edits, future conflicts or semantic regressions: a clean merge still requires re-verification (enforced).
- Monitoring runs in a background process that exists only while a team is active; after downtime or when it is disabled, the next poll reconciles and `status` says it is INACTIVE. An idle Claude session cannot be woken by ESSPI.
- **Plan Approval now also authorizes the preview shown in the plan**, which runs project code (possibly agent-written) with the developer's own access. Authorized-minor changes are bounded by the engine, but those bounds are limits on size and location, not a proof that a change is harmless.
- **Not built / not done:** a real benchmark run (needs a project, tasks and a spend decision), detached "snapshot" previews of in-progress work, Storyblok sandbox provisioning (only a warning), providers other than GitHub and Bitbucket Cloud (Bitbucket Data Center is recognised and refused; the `Provider` interface is the extension point),
  Storyblok-aware preview, benchmark harness. Token/time metrics are not recorded yet (no invented numbers).
- Not verified here: native Windows; interactive terminal-closure survival; subagent inheritance of deny rules.

## Test coverage (`npm test`; no skipped or todo tests; findings in docs/SECURITY-REVIEW.md)
Concurrency (6 simultaneous same-team starts => 1 winner; two teams concurrently), stale-lock recovery, corrupt state fails closed, linked-worktree
state root, gates (no edits before approval; plan change re-gates; forged/stale/cross-task approvals refused), guard (isolation, forbidden commands,
role rules), full lifecycle against a real bare remote, stale approval on target/code change, auth/offline failure, no duplicate PR, bounded retries,
monitor (merged incl. squash, closed-unmerged, unknown, offline, dedupe), sync (clean, deferral, dirty block, conflict, stale proposal, resolution),
feedback loop (`tests/feedback-loop.test.ts`: minor/substantive/material routing, bounds, cumulative budget, splitting, unlimited cycles, bounded repairs, reject without feedback, stale PR approval, revision history), automatic preview (`tests/auto-preview.test.ts`: authorization scope, refusals, port retention), monitoring and notifications (`tests/monitoring.test.ts`), skill/agent wording (`tests/workflow-skills.test.ts`),
preview (two teams on distinct ports while a third develops, unverified/stale/failed/timeout/busy-port/secrets/production-env/ownership/cancel), workspace manager (opt-in, concurrent creation, preserved user edits/renames/roots, dedupe incl. symlinks, lifecycle, hide/restore, bad paths, symlink escape, broken file, CLI absent/new-window only, isolation, limit, crash resilience), run folder inside the worktree (Git exclusion, identity unaffected, per-team isolation incl. Read/Glob/Grep, legacy tasks, spec protection, recovery archive, 4-way concurrency), dependency queue (claims slot with no disk footprint, activates from the updated target on confirmed merge, blocks on cancelled dependency, validation, CLI), metrics (timeline arithmetic, transcript de-duplication, hook linking), benchmark harness via a simulated claude (safeguards, accounting, quality judged by the harness, stalls/budget, parallel, report honesty, Isaac probe stops on unreadable status), process-group cleanup regression, gh adapter via stub CLI, credential redaction, non-GitHub hosts blocked honestly, setup idempotence.

**Build-plan registration and completion recovery (0.1.0-beta.9).** A new feature's build-plan ID is reserved at `start` (state lock), proposed by `plan-submit` (a read-only block in the plan, so part of the plan hash), and ensured when the plan is approved: one path-limited commit of the approved line, or reuse of the existing item; the gate into DEVELOPING needs it bound to the approved plan. In `COMPLETING`, `complete-begin` first runs a precomplete step under the lease and the state lock (only while `/complete` has not started): fetch, merge a moved target at the safe checkpoint when the simulation is clean and the build plan stays consistent, restore a missing registration line in its own commit, and invalidate the approval when the branch changed (task to VERIFYING, normal report and PR Creation Approval). Conflicts, duplicate or foreign IDs and an already completed feature route to the existing conflict flow or block; nothing is renumbered, rewritten or duplicated. The completion validator is unchanged. No new stage, agent or approval.

**Deterministic build-plan reconciliation (0.1.0-beta.9, `engine/planmerge.ts`).** `planMerge` simulates the merge of the target (`git merge-tree --write-tree`); if the only conflicted file is `blueprint/build-plan.md` and every conflict block is a pure, ID-unique insertion of item lines on both sides, it builds the result (existing lines untouched, new entries ordered by ascending ID) and returns a plan bound to the branch HEAD and the target SHA. `applyMerge` revalidates both SHAs (twice, the second time immediately before the fast-forward), builds the merge commit with plumbing, fast-forwards, verifies and rolls back on any mismatch. `syncTask` (esspi sync and the monitor's automatic sync) and `precomplete` both call this one pair; anything else is the existing conflict flow. Reconciliations are recorded in `task.reconciliations`.

**Task history and context retrieval (0.1.0-beta.10, `engine/history.ts`, `historytext.ts`, `outcome.ts`).** History is task-based (unique task id; the team is an attribute, so reusing a team number never overwrites a record). `startTeam` / `activateQueued` call `writeHistoryContext` after the task exists, outside the state lock: `searchHistory` reads LOCAL records from `state.json` (+ `tasks/<id>/` artifacts of the few records shown) and SHARED records from Blueprint archives on the target ref (`git ls-tree` + `git grep -l` prefilter + one `git cat-file --batch`, validated with `splitArchive` and the completion annotation), merges a local task with the archive of its branch, ranks (ticket, files, verified feature identity, words, status, recency), validates freshness against the current target, and renders `history-context.md` (one JSON line per record, within `history.maxChars`). `outcome.json` is written by `removeView` and at every task end, before the monitor view's agent and token data can be deleted. No network beyond the fetch the caller already did; no model call; every failure is a note.

## Collaborative tickets and Automatic Ticket Delegation (introduced in 0.1.0-beta.14)
Full design and phase-by-phase implementation record: `docs/BETA14-ATD-PROPOSAL.md` (sections 20 to 28). This section is the summary.

**Ownership is unchanged**: the Main Coordinator (deterministic TypeScript, no model calls) enforces; the Team Orchestrator and the agents reason. Beta.14 adds **no new agent**: in ticket mode the Team Orchestrator runs as the **ticket lead** `T<n>` (skill `ticket`), and a worker session follows the internal `ticket-worker` procedure with the same Planning (lead only), Development and Verification agents.

| Part | Where | What it does |
|---|---|---|
| Ticket lead identity `T<n>` | `ticket.ts`, `state.ts` | Separate namespace from numbered teams; own branch and worktree; the ticket text is data |
| Schema migration | `state.ts`, `compat.ts`, `identity.ts` | Schema 2 (ticket data) only when the first ticket starts; plugin identity and capability check so an older plugin refuses to operate; Beta.13 state is kept |
| Delegation | `delegation.ts`, `delegate.ts`, `capability.ts` | The AI's `delegation.json` is a **proposal** the engine validates (ownership, dependencies, limits, criteria); `Delegation` is **engine-signed** from the approved plan and is never a human approval |
| Worker scope and parent lock | `workerscope.ts`, `parentlock.ts`, `guard.ts`, `shellguard.ts` | Guardrails refuse out-of-scope edits and git operations that publish or rewrite refs; hand-off and integration re-check scope, contracts and merge provenance from Git |
| Slots and dependency scheduling | `ticket.ts` | Free numbered slots only (never an occupied one; optional `maxActiveTeams`); dependents start when a dependency is integrated |
| Integration | `ticket.ts` | `integrate`: per-ticket lock, fast-forward only, `NEEDS_SYNC`/`sync-child`, crash-safe and repeatable |
| Sessions and launching | `platform.ts`, `sessions.ts`, `launch.ts`, `liveness.ts` | Linux/WSL `/proc` process identity (executable verified); registry; duplicate prevention; the pull-model launch protocol (fixed command, single-use nonce) used by the VS Code launcher and by `--manual` |
| VS Code launcher | `extensions/esspi-launcher/` (0.4.0) | One dependency-free file that runs the fixed `esspi ticket launch-spec` command and opens terminals; decides nothing. Heartbeat file reports the open workspaces; capability `launch1` |
| Launcher installation | `launchersetup.ts`, `plugins/esspi-ai-dev/launcher/` (VSIX + `manifest.json`), `scripts/bundle-launcher.mjs` | Under the Setup Approval: re-verify the bundled package's SHA-256, locate `code` (a Windows-host `/mnt/...` path is refused; WSL uses the remote `code`), list installed extensions, install or update with `code --install-extension <file>` only (no `--force`, no setting touched, never a downgrade), verify by listing again; **installed** and **activated** are reported separately. The developer's decline is kept in ESSPI's own `launcher-install.json` |
| Native messaging | `native.ts` | Per-ticket member names, the brief that lists teammates by exact name and folder, `isolatePeerMachines` for launched sessions (launcher 0.3.0 or `--manual`), the availability report (`esspi ticket messaging`), and the lead's relays of engine events. It reads and writes no message |
| Awaiting Developer Approval | `awaiting.ts`, `livemon.ts`, `statusline/esspi-statusline.mjs` | A read-only projection of an existing approval wait (label, reason, exact command) for the monitor, `esspi status`, `esspi pending`, session start and setup. Adds no state and no gate |
| Approval provenance | `claims.ts`, `provenance.ts`, `hooks.ts`, `approvalcore.ts` | The hook only records a signed, expiring claim bound to task, type and approval hash (Beta.16); a decision is recorded when the claim is proven: the hook was started by a real interactive session, a fresh unused entry of its transcript has the typed text and is marked as human-origin; a transcript with no origin markers is refused when peer messages are possible (Claude Code 2.1.224 or newer, or an unreadable version); replay ledger; signed `via` on the record |
| Caller authentication | `callerauth.ts`, `cli.ts` | Every store-using engine command: which session owns the caller, is it registered and not stale, does the command match its task and role; `CALLER_NOT_AUTHENTICATED` and no change otherwise |
| Live Monitor, reports, metrics | `ticketview.ts`, `livemon.ts`, `report`, `metrics` | Parent and child views; ticket and worker reports; measured tokens only |

**Lifecycle of a ticket**: `ticket start` (lead T<n>) -> analysis (default one worker) -> plan and proposal -> **one** Plan Approval -> `ticket activate` (slots, worktrees, signed delegations, launch requests) -> workers develop, verify and hand off -> `ticket integrate` in plan order -> integrated verification and preview -> PR Creation Approval -> **one** Blueprint `/complete` by the lead -> `publish`: **one** PR.

**Limits.** Guardrails are **application-level**, not OS isolation; same-OS-user code is outside them (proposal 28.5). Ticket mode needs Linux or WSL2 (`/proc`). **Not live-validated** (see CHANGELOG and `docs/BETA14-MANUAL-TESTING.md`).

## Beta.15: native communication and automatic launcher setup
Plan and per-phase record: [BETA15-PLAN.md](BETA15-PLAN.md). Migration: [MIGRATION-BETA15.md](MIGRATION-BETA15.md).

- **Native communication replaces the mailbox.** The lead and workers use Claude Code's `SendMessage` and `ListAgents`. ESSPI adds no restriction on those tools (the Beta.14 deny policy is gone), no storage, and no wake-up hook (`hooks/ticket-mail.mjs` and `hooks/ticket-wake.mjs` remain as inert, unregistered stubs). ESSPI's contribution is limited to: per-ticket member names, a brief that lists the teammates (name and working folder), `isolatePeerMachines: true` on launched sessions, an availability report, and the lead relaying engine events.
- **Limitations of native messaging.** Delivery depends on Claude Code (2.1.224 or newer; 2.1.234 on native Windows) and on the sessions being alive; an idle session may not read a message until its next turn. Recipient scoping is a rule in each brief, not an enforced boundary. **Neither delivery nor scoping has been validated in real sessions.** ESSPI state, not a message, decides every transition; `esspi ticket messaging` reports only what can be inferred from the version and settings.
- **Developer approval provenance.** See the security model: human-origin entry required; a transcript without origin markers is refused where peer messages are possible; nothing is recorded and the operation keeps waiting.
- **Launcher in Setup.** The VSIX and its manifest are bundled in the plugin and re-verified by checksum. The approval id the developer types names the package (`id@version#sha256`), so approving setup approves exactly that package. A launcher-only change is applied by `esspi setup-check --apply` with no PR, branch or commit. `--without-launcher` / `--with-launcher` are developer-only.
- **Awaiting Developer Approval** is a display of existing approval waits; it adds no state.
- **Schema 3.** Beta.14 ticket data moves with `esspi ticket migrate-beta15` (byte-exact backup kept). Beta.13 and Beta.14 cannot read schema 3; there is no downgrade.

## Beta.17: adaptive delegation and completion cleanup

### Independent teams versus Automatic Ticket Delegation

```mermaid
flowchart TB
    subgraph IND["Independent Team Development (unchanged)"]
        direction LR
        D1[Developer assigns task A] --> T1x[Team slot 1: own branch, worktree, plan] --> PR1[Own PR 1]
        D2[Developer assigns task B] --> T2x[Team slot 2: own branch, worktree, plan] --> PR2[Own PR 2]
    end
    subgraph ATD["Automatic Ticket Delegation (Beta.17)"]
        direction LR
        TKT[Ticket file] --> LEAD["Lead T-n: analysis, ONE plan, ONE approval"]
        LEAD --> CAP["Capacity: free slots, ticket.maxTeams (default 6, max 8)"]
        CAP --> WRK["Workers: only independent areas, each in its own branch and worktree"]
        WRK --> AUTO["Engine: automatic integration in plan order, sync, re-verification"]
        AUTO --> FINAL["Integrated verification, preview, your PR approval"] --> ONEPR["ONE PR"]
    end
    IND --- SLOTS[(Numbered team slots shared by both modes; a lead identity T-n is separate)]
    ATD --- SLOTS
```

Independent teams never wait for, or are touched by, a ticket: slots, worktrees, approvals and PRs are separate, and cleanup only ever names the finished ticket's own lead and workers.

### Adaptive worker count (`ticketcapacity.ts`, `delegation.ts`)

`esspi ticket capacity` is a read-only count: the configured ceiling (`ticket.maxTeams`, 1 to 8, default 6), minus the slots occupied by independent teams and other tickets' workers (and the optional `maxActiveTeams`), with the free slots listed. The Planning Agent proposes a split into independent work areas (parallel-first); the engine validates ownership, contracts, dependencies, criteria and the limit, and activation reserves free slots atomically or changes nothing. The number of workers is therefore bounded by the ticket's complexity, the capacity at that moment and the number of independent areas; it is never a target.

### Automatic integration and re-verification (`ticketauto.ts`)

A bounded engine pass (run by the monitor and by every `esspi` command) integrates each handed-off worker in plan order through the same function as `esspi ticket integrate`; when the ticket branch moved it syncs a handed-off worker (clean merge only; a conflict stops and is reported), which invalidates that worker's verification, so the worker is re-verified and handed off again. Everything that makes a worker not integrable stays in the engine's checks (delegation, scope, dependencies, parent lock); `ticket.autoIntegrate: false` restores manual integration.

### Role-specific views (`ticketview.ts`, `livemon.ts`, `statusline/esspi-statusline.mjs`)

`deriveStages` yields different stage lists for the lead and for a worker. The renderer is a pure read of view files (no Git, no model): it finds a session's view through the worktree index; the lead's view shows the final summary and READY FOR NEXT TASK, a worker's never does.

### Completion cleanup (`ticketcleanup.ts`)

```mermaid
stateDiagram-v2
    [*] --> COMPLETED: provider-confirmed merge (monitor)
    COMPLETED --> SUMMARY: gate ok: archive ticket-final.json + run folder checkpoint
    SUMMARY --> RETIRING: summary window (15 s) over
    RETIRING --> RETIRED: lead and worker views retired (index entry kept as READY for the lead)
    SUMMARY --> KEPT: ticket.retireMonitor false
```

The cleanup is one idempotent state machine under a per-lead lock; every step re-reads the state, a crash is finished by the next pass, and the record is bound to the lead's id, ticket id and merge time (`cleanupIdOf`) so a delayed pass can never act on a newer ticket that took the same slot. It deletes only the finished ticket's own view folders; history, reports, metrics, branches, worktrees and transcripts are kept.

### Terminal closure, protocol close1 (`launchclose.ts`, launcher 0.4.0)

```mermaid
sequenceDiagram
    participant E as Engine
    participant I as Launch inbox (C-id.json)
    participant L as Launcher (VS Code)
    participant H as Stop-hook evidence (idle.ts)
    E->>I: request (id, repo, ticket, nonce) after the summary window
    L->>E: close-spec --request id
    E->>E: re-check merge, cleanup, worker, ids, worktree, newer sessions, lead, idle proof
    H-->>E: end of last turn, no running sub-agent, nothing written since
    E-->>L: exact terminals (single-use)
    L->>L: prove ownership of each terminal (object identity, or process id + name + session)
    L->>E: close-check --request id
    E->>E: re-check everything again, state CLOSING
    E-->>L: go-ahead (same terminals)
    L->>L: terminal.dispose(), wait for VS Code to confirm
    L->>E: close-report closed (or left-open with a reason)
```

Safeguards: a quiet transcript is **not** proof of idleness (the Stop hook's end-of-turn record for that session is required, with no running sub-agent and no conversation entry written after it); the check is repeated immediately before disposal; requesting a closure (state `CLOSING`) is distinct from confirming it (`CLOSED` is accepted only from `CLOSING`, after VS Code confirms); every unproven case ends as `LEFT_OPEN` / `MANUAL` with the reason; a request is single-use, expires after 10 minutes and a go-ahead after 2 minutes; the launcher disposes only terminals it opened (the lead's and the developer's are never named); a missing, old (0.3.0) or stopped launcher means `MANUAL` with no waiting. The cleanup never holds a slot (slots are released when a worker is INTEGRATED) and never blocks completion. The background watcher counts unfinished terminal work only within a bound (`CLOSE_WATCH_MS`, about 21 minutes after the summary), so retries and expiry never need a permanent process; after the bound the next `esspi` command ends what is left.
