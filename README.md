# ESSPI AI-Dev

`0.1.0-beta.8` · Public Beta · GitHub

ESSPI AI-Dev is a Claude Code plugin that coordinates AI development teams using [AI Blueprint](https://ai-blueprint.dev). Assign features and fixes to independent Claude sessions, manage their progress through a shared TypeScript coordinator, and review verified changes in local previews before publishing pull requests.

Each team has its own branch, Git worktree, specification, approvals and preview port. Teams can work in parallel without sharing a single Claude conversation.

It automates the **workflow**, not the decision to develop or publish unapproved code.

> AI Blueprint defines how a feature is developed. ESSPI AI-Dev coordinates who performs the work, when it runs and which approvals are required. ESSPI does not automatically merge pull requests.

## Contents

- [Features](#features)
- [Agent architecture](#agent-architecture)
- [How it works](#how-it-works)
- [Parallel development](#parallel-development)
- [Installation and setup](#installation-and-setup)
- [Quick start](#quick-start)
- [Command reference](#command-reference)
- [Isolation and security](#isolation-and-security)
- [Update and uninstall](#update-and-uninstall)
- [Beta limitations](#beta-limitations)
- [Development and documentation](#development-and-documentation)

## Features

| Feature | What it means for developers |
| --- | --- |
| Spec-driven development | Plan and approve the feature before implementation. Reuse AI Blueprint specifications and development practices. |
| Multi-session orchestration | Assign tasks to independent Claude sessions with shared coordinator state, separate branches, worktrees and approvals. |
| Task ownership and dependencies | Reserve build-plan items for individual teams and queue dependent tasks until prerequisite PRs merge. |
| Consolidated agent responsibilities | Combine related planning and verification work to reduce handoffs, with advanced review when risk warrants it. |
| One-PR setup | Setup judges your committed baseline and lands Blueprint install/adoption, overview, Verify and `git.landing: "pull-request"` through ONE setup PR you approve and merge; resumable, with safe automatic cleanup after the merge. Teams cannot start before the landing policy is merged. |
| Developer-controlled approvals | Plan Approval, conditional Revision Approval, PR Creation Approval and manual GitHub merge. Setup and exceptional actions have their own authorization. |
| Independent verification | Review implementation against the approved specification and run validation before publishing. |
| GitHub integration | Track pull requests, detect merges and synchronize eligible branches safely. |
| Automatic local preview | After verification the approved localhost preview starts by itself and its URL arrives with the final report. Each team keeps its own port. |
| Feedback loop | Ask for changes after looking at the preview. Small ones are applied automatically; bigger ones come back for approval. Unlimited cycles. |
| Automatic monitoring | A background monitor tracks CI, reviews and merges, notifies the other teams and synchronizes safe ones, with no slash command needed. |
| VS Code workspace | Optionally view the main project and team worktrees in one multi-root workspace. |
| Recovery | Inspect worktree health, recover committed work and runtime files, and recover false spec-drift failures after Blueprint archives an approved specification. |
| Live workflow monitor | A native Claude Code status line under the prompt shows every stage of the team's workflow, which one is running, what waits for you, per-stage times, the current activity, tokens, elapsed time and the Git branch, refreshed every 2 seconds in place. On by default through setup; off with one command. |
| Metrics | Inspect actual task time, revision cycles, agent calls and available token totals. |

### Optimization benefits

ESSPI is designed to reduce manual workflow management, repeated context, unnecessary model calls and branch-switching overhead. Predictable operations such as status tracking, approval validation, Git synchronization and workspace management use deterministic code rather than model reasoning.

Parallel development may reduce elapsed time, but can increase total model usage. No real benchmark has been run yet; token, cost and time savings are **not measured claims**. See the [benchmark harness](bench/README.md).

## Agent architecture

ESSPI separates AI reasoning from predictable workflow operations. The shared TypeScript coordinator manages team ownership, lifecycle state, approvals, task dependencies, Git synchronization, preview management, PR tracking and recovery. AI agents focus on development tasks rather than repeating these operations in prompts.

The following describes the intended division of responsibilities, not a count of agent invocations or a list of source filenames. See [Architecture](docs/ARCHITECTURE.md) for implementation details.

| Role | Responsibility |
| --- | --- |
| Setup Agent | Discover project configuration, Blueprint readiness and required setup changes. |
| Code Scout | Explore existing code, conventions and relevant project context. |
| Planning Agent | Analyze requirements, design the solution, prepare the implementation plan and write the specification. |
| Development Agent | Implement the approved plan, follow test-driven development (TDD) and apply authorized revisions. |
| Verification Agent | Independently verify acceptance criteria, review code and run validation checks. |
| Advanced review (conditional) | Perform deeper review when task complexity or risk warrants it. |
| TypeScript Coordinator | Enforce workflow rules and manage state, approvals, Git, previews and the PR lifecycle. |

```mermaid
flowchart TD
    DEV["Developer"] --> SETUP["Setup Agent · Sonnet"]
    SETUP --> READY{"Blueprint baseline ready?"}
    READY -->|No| SETPR["Approve setup proposal · setup PR · human merge"]
    SETPR --> READY
    READY -->|Yes| COORD
    DEV -->|"Assign tasks and typed approvals"| COORD

    subgraph CORE["ESSPI AI-Dev · Shared deterministic coordination"]
        COORD["Main Coordinator · TypeScript CLI and hooks"]
        STATE[("Shared state · signed approvals · locks · events")]
        GIT["Git worktrees · task reservations · dependencies · safe sync"]
        PREVIEW["Preview manager · optional VS Code workspace"]
        MON["Background PR monitor · notifications"]
        GUARD["Best-effort guard hooks · recovery · metrics"]
        COORD --- STATE
        COORD --- GIT
        COORD --- PREVIEW
        COORD --- MON
        COORD --- GUARD
    end

    BP["AI Blueprint · specifications · TDD · completion<br/>Minimum 1.12.0 · recommended 1.17.0<br/>git.landing: pull-request"]
    BP -.-> SETUP
    COORD --> T1["Team 1 · independent Claude session"]
    COORD --> T2["Team 2 · independent Claude session"]
    COORD --> TN["Team N · independent Claude session"]
    T1 --> FLOW
    T2 --> FLOW
    TN --> FLOW
    BP -.-> FLOW

    subgraph FLOW["Reusable workflow · executed independently per team"]
        ISO["Own branch · worktree · spec · approvals · preview port"]
        ISO --> SC{"Code Scout needed?"}
        SC -->|Yes| A["Code Scout · Haiku"]
        SC -->|No| B["Planning Agent · Sonnet"]
        A --> B
        B --> P{"Developer: Plan Approval"}
        P -->|Revise| B
        P -->|Approve| D["Development Agent · Sonnet · TDD"]
        D --> V["Safe sync and Verification Agent · Sonnet"]
        V --> R{"Advanced review needed?"}
        R -->|Yes| X["Advanced Review Agent · Opus"]
        R -->|No| O{"Verification outcome"}
        X --> O
        O -->|Routine repair| D
        O -->|Substantive finding or conflict| REV{"Developer: Revision Approval"}
        REV -->|Approve| D
        O -->|Passed| H["Safe sync · authorized local preview · final report (spec still active)"]
        H --> Q{"Developer: PR Creation Approval"}
        Q -->|Minor feedback| D
        Q -->|Substantive feedback| REV
        Q -->|Material requirements change| B
    end

    Q -->|Approve| PUB["ESSPI publishes approved branch and opens PR"]
    PUB --> GH["GitHub CI and human review"]
    GH --> MERGE["Developer manually merges PR in GitHub"]
    MERGE -->|Merge detected| MON
    MON -->|Notify and safely synchronize eligible teams| GIT
```

Combining related responsibilities is intended to reduce repeated context processing, agent handoffs and maintenance effort. Independent verification and conditional advanced review preserve separation between implementation and review. These are architectural goals, not measured performance or quality improvements; see [Benchmarks](bench/README.md).

## How it works

```mermaid
flowchart TD
    A[Assign task to a team] --> B[Isolated branch and worktree]
    B --> C[Blueprint specification, plan and preview command]
    C --> D{{"Developer: Plan Approval"}}
    D -->|Revise| C
    D -->|Approve| E[Automatic: TDD, tests, safe sync and verification]
    E --> F{Verification outcome}
    F -->|Routine failure| E
    F -->|Substantive finding or conflict| G{{"Developer: Revision Approval"}}
    G -->|Approved| E
    F -->|Passed| H[Safe sync, automatic preview and final report · spec still active]
    H --> I{{"Developer: PR Creation Approval after preview review"}}
    I -->|Feedback| J{Classify change}
    J -->|Minor| E
    J -->|Substantive| G
    J -->|Material| C
    I -->|Approve| Z[COMPLETING: Blueprint /complete, one work commit, no landing]
    Z --> W{Engine validates the Git state}
    W -->|Valid| K[Push approved branch and open GitHub PR]
    W -->|Failed| R[Stop: no PR, exact reason reported]
    W -->|Code changed or target moved| J
    K --> L[GitHub CI and human review]
    L --> M{{"Developer: manual merge in GitHub"}}
    M --> N[Detect merge, notify and sync eligible teams]
    D -->|Reject| P[Stop safely]
    I -->|Reject with no feedback| Q[Pause and ask what to change]
```

**Order after verification (Beta.8).** The Blueprint spec (`current-feature.md`) stays active through development, verification, the preview and every revision. ESSPI synchronizes, starts the authorized preview and prepares the final report with a "What your approval does" section. Only **after PR Creation Approval** does the orchestrator run AI Blueprint's `/complete` (the state is `COMPLETING`): it archives the verified spec, checks off the build-plan item, makes one work commit and stops before landing. ESSPI then validates the Git result itself (one new commit on the reviewed head, only Blueprint's bookkeeping paths, the approved spec archived, no open P0/P1 finding) and only then pushes and opens the PR. If `/complete` fails, **no PR is created** and the exact reason is reported; it is retried only when you ask. If `/complete` changed reviewed code, or the target branch moved, the approval is invalidated and the change is reviewed and approved again; a completion that is still valid is never run twice. No new approval gate: PR Creation Approval covers both. Tasks started under the earlier order (archive before the report) continue and are not run again. A material requirements change still needs a fresh Plan Approval.

ESSPI alone pushes and opens the PR after PR Creation Approval. See [Beta limitations](#beta-limitations) for live workflow validation that remains outstanding.

| Decision | When it is needed |
| --- | --- |
| Plan Approval | Before implementation or after a material requirements change. |
| Revision Approval | When a substantive revision or conflict resolution needs approval. |
| PR Creation Approval | After reviewing the final report and preview, where applicable. It authorizes Blueprint's `/complete` and the push and PR together. |
| Manual merge in GitHub | After required CI checks and human review. ESSPI never merges a PR. |

There is no separate preview or QA approval. These are the normal development decision points, not a limit on setup or exceptional authorization requests.

**PR Creation Approval is not Merge Approval.** The `approve pr` command only authorizes Blueprint's `/complete` (archive and one work commit, locally) and then publishing the approved branch and opening a pull request. A human reviews and merges the PR in GitHub.

## Parallel development

```mermaid
flowchart TD
    C[Shared TypeScript coordinator] --> T1[Team 1: Claude session 1]
    C --> T2[Team 2: Claude session 2]
    T1 --> W1[Header branch and worktree]
    T2 --> W2[Footer branch and worktree]
    W1 --> A1[Own plan, agents and approvals]
    W2 --> A2[Own plan, agents and approvals]
    A1 --> P1[Own localhost preview]
    A2 --> P2[Own localhost preview]
    P1 --> G1[Header pull request]
    P2 --> G2[Footer pull request]
    G1 --> M[Human merges in GitHub]
    G2 --> M
    M --> C
```

Start each team in a separate Claude Code session. The sessions have independent conversation contexts and task lifecycles, with shared coordinator state. You can review one team's preview or approve its PR while another team continues working, unless a dependency or synchronization issue blocks it.

This is cross-session orchestration, rather than only parallel subagents within one Claude session. Each team has its own checked-out source files and runtime directory. Git worktrees provide development isolation, not filesystem security: see [Isolation and security](#isolation-and-security).

## Installation and setup

### 1. Prerequisites

- Access to this private GitHub repository and your own GitHub credentials.
- Claude Code. Tested on **2.1.335**; the minimum supported version has not been established.
- Node.js **22.18+** and Git **2.38+**.
- GitHub CLI (`gh`). GitHub is the only supported remote publishing provider in this Beta.
- Linux or WSL2. Ubuntu 24.04 on WSL2 is the tested environment; native Windows and macOS are not validated. No extra system packages are needed.

The plugin runs TypeScript directly. No plugin build step or npm runtime dependencies are required.

### 2. Install the plugin

Make sure your own Git credentials can clone the private repository (GitHub CLI authentication, SSH or a Git credential helper).

Inside Claude Code, run:

```text
/plugin marketplace add warren-equinan/esspi-ai-dev
```

```text
/plugin install esspi-ai-dev@esspi-marketplace
```

Alternatively, from a normal terminal:

```bash
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

Check that ESSPI AI-Dev is enabled and shows the expected version. Restart Claude Code if needed. These GitHub installation commands require the marketplace repository to have been published and your account to have access.

### 3. Review your security policy (recommended)

ESSPI needs no system configuration, but it does not confine what agents or project scripts can do on your machine. Read [Isolation and security](#isolation-and-security) and decide which protections your organization requires before you start a feature. Project-specific policies may still need to be configured.

### 4. Set up your project

Open your existing project in VS Code or a terminal and start Claude Code there. Run the following yourself:

```text
/esspi-ai-dev:setup
```

Setup performs read-only discovery first, checks AI Blueprint and GitHub readiness, and applies only approved changes. Its report ends with the proposed **live workflow monitor** (a single `statusLine` entry in your user settings; see [Live workflow monitor](#live-workflow-monitor)); typing the setup request also covers it, and `/esspi-ai-dev:monitor disable` turns it off for good. Run it once per project; it is safe to run again when checking readiness.

**Setup is one pull request, judged from your committed branch.** Team Mode needs AI Blueprint **1.12.0 or later** (tested and recommended: **1.17.0**) with `git.landing: "pull-request"` and a completed Blueprint onboarding on the branch every team starts from. Setup reads that **committed** branch (not your working tree, and never a globally installed Blueprint CLI, which may be any old version), shows what is missing, and proposes everything as ONE change with an id:

```text
ESSPI Team Mode readiness: AWAITING YOUR APPROVAL
  committed target origin/main (9c009421)
  NEED AI Blueprint installed on the committed target: not on origin/main (a local, uncommitted install does not count ...)
  NEED Blueprint onboarding complete (AGENTS.md tuned to this project): AGENTS.md is missing
  NEED A Verify command, or a documented exception: none defined
  warn A CI workflow runs Verify: no .github/workflows file ... (not blocking)
  ok   Roadmap (build plan): no roadmap yet: that is fine, teams can start from a free task title; ESSPI never invents roadmap entries
  Proposed setup (needs your approval):
    * Install AI Blueprint 1.17.0 for Claude Code (npx create-ai-blueprint@1.17.0 --yes --claude; never @latest, never --force, only the Claude adapter). Your existing AGENTS.md/CLAUDE.md are kept as they are.
    * Set "git": { "landing": "pull-request" } in blueprint/config.json; every other key is preserved.
    * Run Blueprint's /onboard for this new project (asks only what cannot be determined).
    * Define ONE Verify command and matching CI with Blueprint's /ci, reusing the checks the project already has.
  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve 3fa91c20
```

You approve exactly that proposal by typing it yourself (`/esspi-ai-dev:setup approve 3fa91c20`). ESSPI then, in its own worktree started from the committed target:

1. installs or updates Blueprint with the pinned installer and sets `git.landing` (deterministic; an existing `AGENTS.md` is set aside for the installer and restored byte for byte, an existing `CLAUDE.md` only gains `@AGENTS.md`);
2. prints a **setup brief** (project name, stack, scripts, existing files, and the answers to Blueprint's usual questions: commit the Blueprint files, current stack is intentional) and lets the Setup Agent run Blueprint's own `/adopt` (existing code) or `/onboard` (new project), `/overview` (only when the plans are real) and `/ci` (when Verify is missing). ESSPI does not reimplement them, never asks for a roadmap, and never invents roadmap items or a test suite; with no meaningful check the agent asks once for a reason, recorded as a **documented verification exception** in the committed `.esspi-ai-dev.json`;
3. validates (required items satisfied, only allowed files changed, none of your own files deleted or gutted, Blueprint's pinned `status --json` agrees), commits, pushes **only** `esspi/setup-blueprint-landing` (never the target branch, never forced) and opens **one** pull request. **You review and squash-merge it.**

The approval id hashes *what* will be done, not the commit it starts from: an unrelated commit on the target keeps it valid (setup carries on from the new base); if the committed target changes what has to be done, ESSPI asks you to approve the new proposal. Setup is resumable and idempotent: an interrupted run continues from where it stopped without a second install, and two requests at once run one after the other. After GitHub confirms that the setup PR was **merged into the expected target branch**, the monitor removes ESSPI's own setup worktree and local branch (merge, squash or rebase), and only if the worktree is clean and the branch is exactly what was pushed; the remote branch is left to GitHub, and team worktrees are never touched.

Readiness has six states: **READY**, **READY with warnings** (no CI workflow, no roadmap yet, an older but compatible Blueprint), **SETUP REQUIRED** (setup in progress), **AWAITING YOUR APPROVAL**, **AWAITING PR MERGE**, **BLOCKED**. A missing roadmap or CI workflow never blocks a team: you can always start one with a free task title. Until the landing policy is on the merged baseline `/esspi-ai-dev:team` refuses with `BASELINE_NOT_READY`. Existing teams, branches and recovery are never blocked by this check.

## Quick start

### 1. Assign a task

In VS Code Terminal 1, inside Claude Code:

```text
/esspi-ai-dev:team 1 "Develop the header"
```

For a build-plan feature, ESSPI reserves the item for the assigned team; a second team cannot reserve it. Use `--feature <number|title>` when you need to select a specific item. ESSPI uses Blueprint's feature branch naming (`feature/<kebab-title>`, no team number) and creates an isolated worktree.

For a standalone fix or content change, describe the task in the same team command, for example (choose a free team number):

```text
/esspi-ai-dev:team 3 "Update the home page heading"
```

The team should classify the work appropriately. A fix without a build-plan item can be archived under `blueprint/history/fixes/`. Confirm the task classification and specification before approving. No separate Feature Mode command is needed.

If your local default branch is merely behind the remote, ESSPI fast-forwards it first. It refuses rather than resetting or overwriting a branch with uncommitted changes, unpushed commits or divergence. The plan includes a **Local preview** block: the exact dev command, dependency installation approach and env files to copy.

### 2. Approve the plan

Review the specification, the acceptance criteria and the Local preview block. When satisfied:

```text
/esspi-ai-dev:coordinator team1 approve plan
```

Plan Approval also authorizes the preview shown in the plan to start by itself after verification. To decline that, ask for "no automatic preview" before approving.

From here the team works without further commands: implementation with TDD, tests, independent verification (plus advanced review when risk warrants it), safe synchronization and routine repair of lint, format, type or unit-test failures. It stops for you only if a substantive revision or a merge conflict resolution needs your approval (`approve revisions`).

### 3. Start another independent feature (optional)

In VS Code Terminal 2, start a separate Claude session in the same project and assign:

```text
/esspi-ai-dev:team 2 "Develop the footer"
```

Team 2 has its own plan, branch, worktree, port and approvals. One team can continue while another waits for approval, provided there is no blocking dependency.

### 4. Review the preview and the report

After verification and synchronization, review the final development report, PR Creation Approval request and **working localhost URL** when a preview is applicable. The URL is shown only after the server answers. Open it and inspect the implementation. To check progress at any time:

```text
/esspi-ai-dev:coordinator all status
```

### 5. Approve PR creation, or ask for changes

```text
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:coordinator team1 revise pr "make the logo link to the home page"
/esspi-ai-dev:coordinator team1 reject pr
```

`approve pr` authorizes the push and PR creation only; ESSPI then pushes, opens the PR and reports the real URL. For this Beta, first exercise publishing on a disposable private repository.

`revise pr "..."` sends your words to the Development Agent and starts another cycle. Minor changes inside the approved plan are made and verified automatically, the preview is refreshed on the same port, and you get an updated URL, a summary of the revisions and a fresh PR request. Substantive changes are proposed first for Revision Approval; changes to the original requirements go back to Plan Approval. There is no limit on the number of cycles. `reject pr` with no feedback pauses the task and asks what to change.

### 6. Review and merge in GitHub

Review CI and required approvals, then manually merge the PR in GitHub. ESSPI never merges. It watches CI, reviews and the merge in the background, tells your other teams and synchronizes the ones that are safe to update.

## Command reference

Run slash commands **inside Claude Code**. Commands beginning with `esspi` or `claude` without a slash are terminal commands.

Examples use `team1` and `team2`; substitute the team you intend to manage. Type one command at a time.

### Project setup and team assignment

```text
/esspi-ai-dev:setup
/esspi-ai-dev:team 1 "Develop the header"
/esspi-ai-dev:team 2 "Develop the footer"
```

To queue a dependent feature, ask the orchestrator to use `--after team1`. The dependent worktree is created only after GitHub confirms the prerequisite merge.

### Monitor teams

```text
/esspi-ai-dev:coordinator all status
/esspi-ai-dev:coordinator all pending
/esspi-ai-dev:coordinator team1 status
/esspi-ai-dev:coordinator team1 logs
/esspi-ai-dev:coordinator team1 report
/esspi-ai-dev:coordinator team1 metrics
/esspi-ai-dev:coordinator team1 pr status
```

| Action | Purpose |
| --- | --- |
| `status` | See current workflow stage and team health. |
| `pending` | See decisions awaiting developer action. |
| `logs` | Inspect recorded activity. |
| `report` | Read the team's development and verification report. |
| `metrics` | View recorded timing, agent calls, revision cycles and available de-duplicated token counts. Missing measurements are shown as `n/a`. |
| `pr status` | Check the pull request's status. |

### Live workflow monitor

Inside a team's worktree, Claude Code's own status line shows the whole workflow under the prompt (this is the layout at 120 columns and 45 lines):

```text
ESSPI AI-DEV | TEAM 1                                                          ● LIVE
Task: Add dark mode toggle to the settings page
────────────────────────────────────────────────────────────────────────────────────
✓ Code Scout                                                                     12s
✓ Planning Agent                                                              01m 34s
✓ Plan Approval                                                              Approved
◐ Development Agent                                                           02m 34s
○ Verification Agent                                                          Pending
○ Advanced Review                                                         Conditional
– Local Preview                                                          Not required
○ PR Creation Approval                                                        Pending
○ Blueprint Completion                                                        Pending
○ PR Creation                                                                 Pending
○ Awaiting Merge                                                              Pending
○ Task Completion                                                             Pending
Activity: Editing Theme.tsx
Tokens: 24,820 (in 23.0k · out 1,820) · session 53,000                 Elapsed: 03m 28s
Branch: feature/add-dark-mode-toggle
```

Colours: green ✓ completed, blue (animated) running, yellow waiting for you (with the exact command to type), grey ○ pending, grey – skipped, red failed or interrupted. A step that needs your approval shows `Waiting for you: Plan Approval → /esspi-ai-dev:coordinator team1 approve plan`. When the task ends, the monitor shows a final summary.

```text
/esspi-ai-dev:monitor status       # is it on, which mode, what it would change
/esspi-ai-dev:monitor enable       # typed by you: adds the statusLine entry to your Claude Code user settings
/esspi-ai-dev:monitor disable      # typed by you: removes it and restores your previous status line exactly
/esspi-ai-dev:monitor compact      # three lines instead of every stage
/esspi-ai-dev:monitor detailed     # every stage (default)
```

- **Where the data comes from.** Stages and approvals are derived from ESSPI's own task state; agent start/stop times, the current activity (a tool name plus a file's base name or a command's first word, never prompts, code or arguments) and token counts come from events Claude Code already reports to hooks and from its own transcripts. Nothing is asked of any agent, nothing is estimated (a value ESSPI cannot know shows `n/a`), and no extra model request is made.
- **Tokens.** The task total is read incrementally from the session and sub-agent transcripts linked to the task, de-duplicated by message id (the same rule as `esspi metrics`); the figure after "session" is Claude Code's own count for the current session; per-agent tokens appear beside a finished agent.
- **Teams are isolated.** The monitor looks up the task for the directory the session runs in; a session outside a team's worktree shows nothing, and two teams never see each other.
- **Adapts to the terminal.** It uses the terminal's width and height: full layout with separators, then without them, then finished stages folded into one row, then a three-line view, then one line. Claude Code reserves a few rows, so the monitor never exceeds what Claude Code will show (checked on 2.1.340: 45 lines show 17 rows, 30 show 10, 24 show 7).
- **What it changes on your machine.** One `statusLine` entry in your **user-level** Claude Code settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR`), written when you approve setup or type `/esspi-ai-dev:monitor enable`. Nothing else in the file changes; a backup is saved as `settings.json.esspi-backup`. A status line you already had keeps working (shown above the monitor) and is restored exactly on `disable`. ESSPI never edits project or managed (company) settings, and it does not install the monitor where managed settings already set a status line or restrict hooks. A plugin cannot ship a status line itself, which is why this one entry is needed. `disable` is remembered: setup will not turn it back on.
- **Limits.** A plugin uninstall cannot remove the settings entry, so run `/esspi-ai-dev:monitor disable` first. After an abrupt terminal close, resuming the same session marks its running agents interrupted at once; a different new session within 2 minutes still sees them as running until the first session's transcript goes quiet.
- **Cost.** Drawing it runs a small script every 2 seconds (about 30 ms of Node start-up, outside a team worktree about 20 ms and no file reads beyond one small index). The hooks that record activity run asynchronously and never block a tool call; in sessions outside a team's worktree they exit before loading any ESSPI code.
- **Naming.** `esspi statusline ...` is the command behind `/esspi-ai-dev:monitor`; the existing `esspi monitor` command is the background pull-request monitor.

### Approvals and revisions

```text
/esspi-ai-dev:coordinator team1 approve plan
/esspi-ai-dev:coordinator team1 approve revisions
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:coordinator team1 revise pr "what to change"
/esspi-ai-dev:coordinator team1 reject pr
```

| Approval target | Meaning |
| --- | --- |
| `plan` | Authorize implementation of the approved specification. |
| `revisions` | Authorize substantive proposed fixes, including merge conflict resolutions, when required. (`approve conflicts` still works and means the same.) |
| `pr` | Authorize pushing the approved code and creating or updating its PR. Never a merge. |

**What needs Revision Approval, and what does not.** A change you ask for after the preview, and a routine repair of a failed lint, format, type or unit check, are authorized work when they are small and inside the approved plan; they need no Revision Approval. ESSPI enforces the bounds itself, whatever the model says:

- only files in the plan, in the branch's existing footprint, or test files;
- never dependency manifests or lockfiles, CI, config or env files, or security-sensitive code (auth, sessions, secrets, payments, middleware and similar);
- at most 5 files and 150 changed lines per cycle, and 10 files and 300 lines in total since your last approval, so a substantive change cannot be split into small ones to avoid approval;
- no change to the approved spec contract. Material changes to the requirements return to Plan Approval.

The limits are configurable (`minorChange` in the ESSPI config) but they are only upper bounds: they never override the scope, security, functionality or acceptance-criteria checks. An over-limit cycle is escalated to Revision Approval with the exact code.

The coordinator also supports revision requests with feedback and rejection for these approval stages. Follow the pending decision's instructions for the exact revision syntax. Approval for one team does not authorize another team's work.

### Pause, resume or cancel

```text
/esspi-ai-dev:coordinator team1 stop
/esspi-ai-dev:coordinator team1 resume
/esspi-ai-dev:coordinator team1 cancel
```

Cancel retains the branch and worktree. It does not discard edits.

### Git synchronization and conflicts

```text
/esspi-ai-dev:coordinator all conflicts
/esspi-ai-dev:coordinator all sync
/esspi-ai-dev:coordinator team1 sync
```

- `all conflicts` checks for potential merge conflicts without merging the team branches.
- `all sync` requests safe synchronization for eligible active teams.
- `team1 sync` requests synchronization for one team.

Git synchronization is different from workspace synchronization. Work is preserved at safe checkpoints, and changed code is reverified as required. These commands are for you to force a check; during normal operation ESSPI synchronizes by itself: teams are synchronized before verification and before the final report, and when another team's PR merges, ESSPI notifies the other teams and merges the target branch into the ones that are idle (waiting for plan approval, with a clean worktree). A conflict is never resolved automatically: it is proposed as a revision and needs `approve revisions`.

### Branch monitoring (automatic)

A small background monitor starts by itself when a team starts or a session opens. It follows CI, reviews and merges for every active PR, notifies the affected teams ("Since you last looked: ...") and synchronizes safe ones. You do not type anything for this. `status` always says whether it is running:

```text
/esspi-ai-dev:coordinator all status
```

If monitoring is **INACTIVE** the status line says why (disabled, not running, stopped, or GitHub unreachable). To manage it explicitly:

```text
/esspi-ai-dev:coordinator monitor status
/esspi-ai-dev:coordinator monitor start
/esspi-ai-dev:coordinator monitor stop
```

Limit: a Claude session that is sitting idle cannot be woken by ESSPI. Idle teams are synchronized and notified, and every team's orchestrator re-synchronizes at its next checkpoint.

### Local preview

The authorized preview starts **automatically** after verification and Blueprint completion. It is controlled by Plan Approval:

- the plan shows the exact dev command, how dependencies would be installed and which env files would be copied;
- `approve plan` records a task-scoped authorization for exactly that plan version. It does not authorize anything else;
- the preview is **required** for a project that has a dev command: the final report is refused until it answers for the current code. Automatic starts retry a bounded number of times, then say why they stopped. If you stop it yourself it stays stopped until you type `preview` or resume the team. To skip it for a task, ask for "no preview" at plan time with a reason (shown in the plan). The authorization is revoked when the task is cancelled or completed;
- ESSPI refuses to start it by itself if the dev command changed, dependency files changed outside the plan, or the env files differ from what the plan showed. It then explains why and prints the manual fallback; a refusal to auto-start is not itself authorization to skip preview validation;
- each team has its own port (a team keeps its port across refreshes when it is free), and the URL is printed only after the server answers;
- the authorization is used only for `preview start teamN --auto`. `--live`, `--install`, `--allow-shared-services` and `--port` still need a request you type.

```text
/esspi-ai-dev:coordinator team1 preview
/esspi-ai-dev:coordinator team1 preview status
/esspi-ai-dev:coordinator team1 preview stop
```

The typed `preview` command remains available for a manual start or for options the plan did not cover. If automatic startup fails, use the reported fallback or an explicitly approved preview exception. The original release documentation is inconsistent about whether a failed automatic start can block PR preparation; confirm the exact fallback behavior against the coordinator before relying on an exception. Supported preview frameworks: Next.js and Vite. Automatic preview is on by default (`autoPreview` in the ESSPI config). A preview runs the project's own dev command, which may be code an agent wrote, with your own access: read the plan's preview block and the diff.

### VS Code multi-root workspace (optional)

```text
/esspi-ai-dev:coordinator workspace enable
/esspi-ai-dev:coordinator workspace open
/esspi-ai-dev:coordinator workspace status
/esspi-ai-dev:coordinator workspace sync
/esspi-ai-dev:coordinator workspace remove team2
/esspi-ai-dev:coordinator workspace add team2
/esspi-ai-dev:coordinator workspace disable
```

Workspace management is off by default. It generates a `.code-workspace` file for the original checkout and selected team worktrees. Removing a folder from the workspace does not delete its branch, worktree or task. Workspace sync updates the editor's folder list, not Git branches.

### Independent review

```text
/esspi-ai-dev:review
```

Runs a read-only independent review. Fixes go through the team workflow.

### Health and recovery (terminal)

```bash
esspi doctor all
esspi doctor team1
esspi spec-check team1
esspi paths
```

If a worktree was manually removed, inspect the proposed recovery from the main checkout:

```bash
esspi recover team1 --dry-run
```

Then, if appropriate:

```bash
esspi recover team1
```

Recovery uses the existing branch and archived run files, never forces or overwrites, reports missing data and leaves the task paused. Deleted uncommitted changes and unarchived files may be unrecoverable.

**Blueprint completion after approval (Beta.8).** After `approve pr` the task is `COMPLETING`. These commands are for the orchestrator and for inspection; normally you never type them:

```bash
esspi complete-status team1     # phase read from Git (not-started, archiving, committed), lease, attempts, any failure
esspi complete-begin team1      # take the lease (one session at a time); --retry only at your request after a failure
esspi complete-record team1 --token T   # validate the Git result and unlock publishing
esspi complete-fail team1 --token T --reason "..." [--needs-changes]
```

A second session cannot run `/complete` while a lease is live (15 minutes, renewed); an interrupted completion resumes from what Git shows and never makes a second commit or archive. A stopped, recovered or resumed team keeps its record. If you cancel the task, the lease is cleared.

**A team sent back to planning after AI Blueprint's `/complete`.** (Applies to earlier builds and to a requirements change after the archive.) `/complete` archives the approved spec under `blueprint/history/` and resets `blueprint/context/current-feature.md`. ESSPI validates that archive against the contract you approved (committed, staged, modified or untracked; features and fixes; only the text before Blueprint's completion annotation counts, and that annotation's byte length and SHA-256 must match the archived spec). An earlier build could incorrectly return such a team to `PLANNING` ("Fresh Plan Approval needed"). For an eligible team, use the recovery command rather than repeating development or manually editing ESSPI state:

```bash
esspi spec-check team1      # shows whether the spec, or its archive, matches the approved contract
esspi spec-recover team1    # resumes the task where it stopped
```

`spec-recover` works only when the spec or its archive matches the approved contract exactly and the approval of that exact plan is still valid. It puts the task back in the state it was interrupted in, restores the earlier passed verification only when its archived record is intact and the code (committed, staged or uncommitted) is unchanged (otherwise the task goes back to `VERIFYING`), records no approval and can never publish. If the requirements really changed it refuses and shows the difference; that needs a fresh Plan Approval. Each team is recovered separately, in its own worktree. `esspi status` shows the command for a team that needs it.

## Isolation and security

Git worktrees give every team its own branch, files and runtime folder. That is **development isolation, not complete filesystem security isolation**. ESSPI does not run or require an operating-system sandbox, and its guard hooks are **best-effort safeguards**, not a security boundary.

**What ESSPI does**

- Guard hooks refuse direct tool and shell actions that touch another team's worktree, the original checkout, ESSPI's private state or common credential folders, and refuse publishing commands outside the approval flow.
- Approvals (plan, revisions, PR creation) are recorded only from messages you type yourself, bound to the exact content, and invalidated when it changes. Agents cannot approve for you, and ESSPI never merges.
- Opening or changing the workspace view, applying setup and any preview beyond the plan need a request you typed. The signed request is single-use and limited to the action, team and flags you typed; it expires after 10 minutes (60 for setup). The one exception is the automatic preview, which uses the authorization recorded by your Plan Approval for that exact plan and nothing else.
- Minor changes are bounded by the engine (paths, files, lines, cumulative budget), not by the model's own judgement; see [Approvals and revisions](#approvals-and-revisions).
- ESSPI's own Git calls run with Git hooks disabled, files that agents name to `esspi` are read only from that team's folders, and `esspi doctor` warns if `esspi` does not come from a trusted location.
- The live monitor is the one place ESSPI writes a Claude Code setting: a single `statusLine` entry in your user settings, with your consent (setup approval or a typed `/esspi-ai-dev:monitor enable`), reversible and never in project or managed settings (see [Live workflow monitor](#live-workflow-monitor)).
- `esspi permissions` prints recommended Claude Code deny rules (credentials, ESSPI state, publishing commands). It prints only; you decide what to adopt.

**What ESSPI does not do**

- Shells, Node and Python scripts, project scripts and dev servers run with your own operating-system access. They can read or write outside a worktree, reach the network and use credentials your account can use. The guard cannot see commands that a script builds at runtime.
- A preview runs the project's own dev command, which may be code an agent wrote. Approving a plan authorizes the preview shown in it, so read the Local preview block and the planned files before you approve.
- Same-user signed files and hooks are best-effort protection, not a guarantee against a process that can tamper with local files.

**Claude Code's own sandbox is your choice.** ESSPI never reads, enables, disables or changes it (the only Claude Code setting it writes is the live monitor's `statusLine` entry described above). If you use it, your policy applies to ESSPI's sessions too; allow `esspi *` to reach its state folder (otherwise ESSPI stops with a "state missing" error rather than starting from an empty state) and allow localhost binding for previews.

**Recommended for company use:** GitHub branch protection, required reviews and CI, least-privilege credentials, a disposable test repository for first trials, no production secrets in the project, and your security team's approval before wider rollout. An optional Claude Code setting, `permissions.blockWritesOutsideWorkingDirectories`, restricts the Write, Edit and NotebookEdit tools (not Bash); ESSPI does not enable it, and because run files live in `<worktree>/.esspi/run` it needs no extra directory.

- [Security review](docs/SECURITY-REVIEW.md)

## Update and uninstall

### Update the plugin

Inside Claude Code:

```text
/plugin marketplace update esspi-marketplace
/plugin update esspi-ai-dev@esspi-marketplace
```

Restart Claude Code to apply the update. Releases require a version bump in the plugin manifest. Task state, approvals and logs are stored outside the plugin in `~/.esspi-ai-dev/`. For private marketplaces, use your own credentials. Background auto-update may require `GITHUB_TOKEN` or `GH_TOKEN`; manual updates avoid that additional requirement.

### Uninstall

First finish or cancel active teams and stop previews. Type `/esspi-ai-dev:monitor disable` to remove the live monitor's `statusLine` entry from your Claude Code settings (it restores your previous status line); a plugin uninstall does not remove a settings entry. If you want to remove local worktrees or state, follow the cleanup steps below **before** uninstalling.

Inside Claude Code:

```text
/plugin uninstall esspi-ai-dev@esspi-marketplace
```

To remove the marketplace registration as well:

```text
/plugin marketplace remove esspi-marketplace
```

If installed at project or local scope, uninstall at the corresponding scope. Uninstalling does not undo source changes or remove branches, PRs, worktrees or local ESSPI records.

<details>
<summary>Clean up local worktrees and records (optional)</summary>

1. Check `all status`; finish or cancel unfinished tasks using the coordinator.
2. Stop team previews with `team1 preview stop`, substituting each active team.
3. From the project, run `esspi cleanup team1` for a completed or cancelled team. Cleanup removes only clean worktrees and never forces removal. Delete retained branches yourself only when safe.
4. Disable the workspace with `/esspi-ai-dev:coordinator workspace disable` if enabled.
5. Run `esspi paths` to locate local state, worktrees and run folders. Back up anything needed before removing records. Deleting state removes local tasks, signed approvals and logs.
6. Remove only empty ESSPI-created worktree/run directories if appropriate, and run `git worktree prune`. Review any ESSPI-specific entries in `.git/info/exclude` before removing them.

These steps do not delete remote repositories or merged code.

</details>



## Beta limitations

- The Beta.8 order (`/complete` after PR Creation Approval) is tested against fixtures that mimic Blueprint 1.17.0's archive layout and recovery contract, not live against the real Blueprint skill and GitHub. Treat the first real runs as validation.
- Blueprint's own commit and landing questions are skill text. ESSPI cannot enforce them in code; it refuses to push, open a PR or merge unless the Git state it validates is what a correct `/complete` leaves.
- The Verify command that `/complete` re-runs cannot be observed by ESSPI; a code change it makes is detected afterwards and sent back for review.
- After a code change made following the archive, Blueprint's recorded `head` and `sourceTree` describe an earlier commit, and a merge of the target after the work commit adds an extra commit; either can stop Blueprint's optional post-merge recovery proof (ESSPI's own provider evidence of the merge still stands).
- A requirements change after the spec was archived blocks publishing: Blueprint will not archive the same feature twice, so it needs your decision.
- A build-plan item is matched by its title; parent items are handled only for dotted-number prefixes.
- A task approved with no Blueprint spec has no completion step ("not applicable").
- Live workflow validation, a full multi-day run and unattended long-running use remain outstanding.

## Development and documentation

<details>
<summary>Install from a local checkout</summary>

```bash
git clone https://github.com/warren-equinan/esspi-ai-dev.git
cd esspi-ai-dev
claude plugin marketplace add "$PWD"
claude plugin install esspi-ai-dev@esspi-marketplace
```

For a one-session test without permanent installation:

```bash
claude --plugin-dir plugins/esspi-ai-dev
```

The marketplace manifest uses the relative plugin path `./plugins/esspi-ai-dev`, so local and GitHub distribution use the same self-contained plugin directory.

</details>

<details>
<summary>Share the marketplace through project settings</summary>

With repository and administrator approval, merge the following into the project's `.claude/settings.json` to make the marketplace and plugin available to teammates. Preserve existing keys and policies. Each developer still needs repository access.

```json
{
  "extraKnownMarketplaces": {
    "esspi-marketplace": {
      "source": {
        "source": "github",
        "repo": "warren-equinan/esspi-ai-dev"
      }
    }
  },
  "enabledPlugins": {
    "esspi-ai-dev@esspi-marketplace": true
  }
}
```

The original configuration also suggested `Bash(esspi *)` as an allow rule. That is not needed in this distribution example; review any broad permission separately under your organization's security policy.

</details>

### Develop the plugin

```bash
npm install
npm test
npm run validate
npm run check:types
```

Development dependencies are for tooling only. The supplied Beta.5 release report records **235 tests** with none skipped or TODO, using local Git repositories, a fake provider and a stub GitHub CLI. This is reported automated coverage, not live production validation. Run the checks again before each release.

### Technical documentation

| Document | Description |
| --- | --- |
| [Master prompt](docs/MASTER-PROMPT.md) | The product specification the plugin implements |
| [Architecture](docs/ARCHITECTURE.md) | System design and responsibilities |
| [Release readiness](docs/RELEASE-READINESS.md) | Release checks and open blockers |
| [Publishing](docs/PUBLISHING.md) | Distribution and live-validation checklist |
| [Security review](docs/SECURITY-REVIEW.md) | Security findings and controls |
| [Archive](docs/archive/) | Historical Beta.1 sandbox documents (removed feature) |
| [Phase 0](docs/PHASE0.md) | Initial technical findings |
| [Benchmarks](bench/README.md) | Measurement tooling and methodology |
| [Changelog](CHANGELOG.md) | Release history |

The benchmark harness is development tooling, not part of the installed plugin. Release version: `0.1.0-beta.8`. Confirm the current repository publication status and manifest version before distribution.
