# ESSPI AI-Dev

`0.1.0-beta.11` · Beta · Claude Code

ESSPI AI-Dev is a Claude Code plugin that coordinates AI development teams using AI Blueprint. It supports specification-driven development, independent verification, parallel tasks, local previews and GitHub pull requests.

Each team runs in a separate Claude session with its own Git branch, worktree, specification, approvals and preview port. A shared TypeScript coordinator manages the workflow while developers retain control over approvals and PR merges.

## Key features

- **Automated setup** — Discover the project, install or configure Blueprint, reuse existing standards and verification commands, and prepare one setup PR when required.
- **Spec-driven development** — Refine requirements, approve a technical plan, implement with TDD where applicable, and independently verify the result.
- **Parallel teams** — Work on independent tasks with isolated branches and worktrees, shared coordination and dependency tracking.
- **Developer approvals** — Approve plans, substantive revisions and PR creation. ESSPI never merges pull requests.
- **Automatic local previews** — Review verified changes before publishing. Supported frameworks: Next.js and Vite.
- **GitHub integration** — Track PRs, CI and reviews every 15 seconds; detect merges, synchronize eligible teams and handle merge conflicts, including on open PRs.
- **Live workflow monitor** — See running agents, workflow stages, approval requests, execution time and available token usage inside the Claude Code terminal.
- **Recovery and editor support** — Resume interrupted tasks, recover eligible worktrees and optionally use a VS Code multi-root workspace.

## Agent architecture

| Role | Responsibility |
| --- | --- |
| Setup Agent | Discover the repository, technology stack and Blueprint readiness; configure the project. |
| Code Scout (when needed) | Explore existing code, architecture and conventions. |
| Planning Agent | Refine requirements, design the solution, break down implementation steps and write the specification. |
| Development Agent | Implement the approved plan, follow TDD and apply authorized changes. |
| Verification Agent | Independently review code, validate acceptance criteria and run project checks. |
| Advanced Review Agent (conditional) | Perform deeper review for complex or high-risk changes. |
| Main Coordinator (TypeScript) | Manage team state, dependencies, approvals, Git, previews, PRs and recovery. |

Agents perform reasoning and development. The coordinator enforces workflow rules and handles predictable operations without additional model calls for those operations.

## Development workflow

```mermaid
flowchart TD
    A[Assign task to a team] --> B[Isolated branch and worktree]
    B --> C[Code Scout if needed and Planning Agent]
    C --> D{Plan Approval}
    D -->|Revise| C
    D -->|Approve| E[Development and TDD]
    E --> F[Safe sync and independent verification]
    F --> G{Advanced review if needed and verification outcome}
    G -->|Routine repair| E
    G -->|Substantive change or conflict| R{Revision Approval}
    R -->|Approve| E
    G -->|Passed| H[Safe sync, local preview and final report]
    H --> I{PR Creation Approval}
    I -->|Minor feedback| E
    I -->|Substantive feedback| R
    I -->|Material requirements change| C
    I -->|Approve| J[Blueprint /complete]
    J --> K{Completion validation}
    K -->|Passed| L[Push branch and create PR]
    K -->|Failed| S[Stop and report reason]
    K -->|Reviewed code changed or target moved| T[Re-sync, re-verify and request fresh approval]
    T --> H
    L --> M[Human review and manual GitHub merge]
    M --> N[Detect merge, mark completed and notify teams]
```

| Approval | When required |
| --- | --- |
| Plan Approval | Before implementation and after material requirements changes. |
| Revision Approval | Before substantive revisions or conflict resolutions. |
| PR Creation Approval | After reviewing the final report and preview, where applicable. Authorizes completion and PR creation, not merging. |

**Blueprint completion:** The active specification remains available during development, preview and revisions. Only after PR Creation Approval does ESSPI run `/complete`, validate its archive, work commit and allowed bookkeeping changes, then publish the PR. If completion fails, publishing is blocked. Changes to the reviewed implementation or target branch invalidate approval. A valid completion is not repeated. Tasks without a Blueprint spec skip completion.

**Build-plan registration:** A new feature gets its `blueprint/build-plan.md` entry when the plan is approved. ESSPI reserves the ID, shows the entry in the plan, and commits only that line after approval, so `/complete` checks off an existing item instead of adding one. If the target branch moved before `/complete`, ESSPI synchronizes first and asks for PR Creation Approval again.

**Task history:** When a task starts, ESSPI looks up related earlier work and writes it to the task's run folder for the Code Scout and Planning agents. It combines this machine's earlier ESSPI tasks, with the team that ran them, and the Blueprint archives committed to the target branch, which hold other developers' merged work. Records are reference data only: they grant nothing, and only merged work counts as established. Each is checked against the current code. A matching build-plan ID alone is not treated as the same feature, and instruction-like or sensitive text is withheld. Reusing a team number never overwrites an earlier task. History is capped (6 records, 4,000 characters by default), uses no extra network, and never blocks a task. Search it with `/esspi-ai-dev:coordinator all history <terms>` (filters `--team`, `--ticket`, `--status`, `--since`, `--local`, `--shared`) or open one task by id. Start a task with `--jira KEY` to match by ticket.

**Monitoring and conflicts:** One background monitor per repository fetches the target branch and reads each open PR every 15 seconds (both configurable, never below 5), reads a PR immediately when the target moves, and backs off when GitHub rate-limits or is unreachable. Each merge or conflict is announced once, including after a monitor restart. A conflict becomes exactly one job per task, branch head and target commit; a newer head or target replaces it. By default the job waits for the team's session to take it up at a safe checkpoint. A *minor* conflict (a few plain-text files inside the approved plan, never manifests, lockfiles, CI, configuration or security-sensitive files) skips Revision Approval only if the developer enabled `conflicts.autoMinor`; ESSPI then starts the merge itself, lets the Development Agent edit only the conflicted files, checks that both sides' changes survive, and commits. Verification always runs again and PR Creation Approval is always requested again before ESSPI pushes the update to the existing PR branch and PR (no new PR, no force-push) and posts one short comment. Everything else goes through Revision Approval as before.

The task is marked `COMPLETED` only after GitHub confirms the merge. Revisions within the approved scope may be applied automatically within engine-enforced limits; material requirements changes require a new plan approval.

## Installation and setup

### Prerequisites

- Access to the GitHub marketplace repository and valid Git credentials.
- Claude Code (tested CLI versions include 2.1.335 and 2.1.340).
- Node.js 22.18+, Git 2.38+ and authenticated GitHub CLI (`gh`).
- Linux or WSL2 (Ubuntu 24.04 on WSL2 tested). Native Windows and macOS are not validated.

GitHub is the supported publishing provider in this beta. No plugin build step or additional npm runtime dependencies are required.

### Install

Run in your terminal:

```bash
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

### Set up a project

Open Claude Code from the project directory:

```bash
claude
```

Then run inside Claude Code:

```text
/esspi-ai-dev:setup
```

Setup checks the committed target branch and proposes only required changes. It installs or reuses AI Blueprint (minimum 1.12.0; recommended 1.17.0), uses the Claude adapter only, runs applicable `/adopt`, `/onboard`, `/overview` and `/ci` steps, and configures `git.landing: "pull-request"`.

If a setup proposal is required, approve the ID shown in the report:

```text
/esspi-ai-dev:setup approve <proposal-id>
```

ESSPI prepares one setup PR in an isolated worktree. Review and merge it in GitHub. The coordinator validates readiness and safely removes the temporary setup resources after confirming the merge.

Existing project instructions and checks are reused. Setup asks only for necessary missing information; no roadmap is required. Missing CI is a warning, while a missing verification command requires configuration or a documented exception. Setup can be repeated safely. Team mode requires a ready committed baseline.

The native live monitor is configured through setup authorization by default, subject to developer preferences and managed policies. Local settings are not committed in the setup PR.

## Quick start

### 1. Assign a task

Inside Claude Code:

```text
/esspi-ai-dev:team 1 "Develop the header"
```

Use a feature number or title with `--feature <number|title>` when selecting a specific build-plan item. Standalone fixes and content changes can use the same team command; review the task classification in the plan.

### 2. Approve the plan

Review the specification, acceptance criteria and proposed preview configuration:

```text
/esspi-ai-dev:coordinator team1 approve plan
```

Development, verification and the authorized preview then run automatically. Plan Approval also authorizes the preview described in the plan. Request no automatic preview before approval if needed.

### 3. Run another team (optional)

Open a separate Claude Code session in the same project:

```text
/esspi-ai-dev:team 2 "Develop the footer"
```

Each team has its own conversation, branch, worktree and preview port. Dependent tasks can be queued with `--after team1` through the orchestrator and start after the prerequisite PR merges. Build-plan items are reserved per team.

### 4. Review and publish

Open the local preview URL and review the final report. Choose one of the following:

```text
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:coordinator team1 revise pr "Make the logo link to the home page"
/esspi-ai-dev:coordinator team1 reject pr
```

Approving runs Blueprint completion, validates the result and opens the PR. Revision requests restart the appropriate development and verification steps and produce a new report and approval request.

Review CI and required approvals in GitHub, then merge the PR manually. ESSPI detects the merge, updates the task and notifies other teams. Synchronization happens automatically at safe checkpoints. When two teams add different features at the same place in `blueprint/build-plan.md` and nothing else conflicts, ESSPI keeps both entries in ascending ID order without renumbering; any other conflict requires approval.

## Live workflow monitor

The native Claude Code terminal status line is enabled by default through setup authorization. It displays the current team's workflow, activity, stage durations, available tokens and Git branch, refreshing in place every two seconds. It adapts to terminal size and shows a final summary after completion.

```text
ESSPI AI-DEV | TEAM 1                                        ● LIVE
Task: Develop the header
───────────────────────────────────────────────────────────────────
✓ Code Scout                                                    12s
✓ Planning Agent                                            01m 34s
✓ Plan Approval                                            Approved
◐ Development Agent                                         02m 34s
○ Verification Agent                                        Pending
○ Advanced Review                                       Conditional
○ Local Preview                                             Pending
○ PR Creation Approval                                      Pending
○ Blueprint Completion                                      Pending
○ PR Creation                                               Pending
○ Awaiting Merge                                            Pending
○ Task Completion                                           Pending
───────────────────────────────────────────────────────────────────
Activity: Editing Header.tsx
Tokens: 24,820                                  Elapsed: 03m 28s
Branch: feature/develop-the-header
```

*Illustrative terminal output.*

```text
/esspi-ai-dev:monitor status
/esspi-ai-dev:monitor compact
/esspi-ai-dev:monitor detailed
/esspi-ai-dev:monitor disable
/esspi-ai-dev:monitor enable
```

Detailed mode is the default. The monitor uses local coordinator state, Claude Code hooks and transcripts; it makes no additional AI requests. Missing measurements show `n/a`. It writes one reversible user-level `statusLine` setting with authorization, preserves existing custom status lines and respects managed policies. The disabled preference is retained.

The display relies on Claude Code's terminal status line; a standalone terminal monitor or custom graphical VS Code extension display is not documented as supported in this version. The background PR monitor is a separate feature.

## Command reference

Run slash commands inside Claude Code. Replace `team1` with the intended team.

### Status and approvals

```text
/esspi-ai-dev:coordinator all status
/esspi-ai-dev:coordinator all pending
/esspi-ai-dev:coordinator team1 status
/esspi-ai-dev:coordinator team1 logs
/esspi-ai-dev:coordinator team1 report
/esspi-ai-dev:coordinator team1 metrics
/esspi-ai-dev:coordinator all history header navigation
/esspi-ai-dev:coordinator all history --ticket ABC-123 --status established
/esspi-ai-dev:coordinator all history T-20261209-d7d62990
/esspi-ai-dev:coordinator team1 pr status
/esspi-ai-dev:coordinator team1 approve plan
/esspi-ai-dev:coordinator team1 approve revisions
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:review
```

### Team controls and synchronization

```text
/esspi-ai-dev:coordinator team1 stop
/esspi-ai-dev:coordinator team1 resume
/esspi-ai-dev:coordinator team1 cancel
/esspi-ai-dev:coordinator team1 sync
/esspi-ai-dev:coordinator all sync
/esspi-ai-dev:coordinator all conflicts
```

Conflict jobs (queue mode by default; optional headless dispatch, see below):

```text
esspi conflict-job status team1
esspi conflict-job doctor
esspi conflict-job doctor --live team1
```

`conflict-job doctor` checks the Claude Code version, login and plugin without spending tokens; `--live` runs one tiny canary (about one cent) that proves the guard hooks load in a headless run.

To let a background worker resolve eligible conflicts when a team is idle, set this in the repository's developer-only `config.json` (in the ESSPI state folder; agents cannot edit it):

```json
{ "conflicts": { "dispatch": "headless", "autoMinor": true,
    "headless": { "maxBudgetUsd": 2, "timeoutMinutes": 20, "model": "optional" } },
  "maxRepairAttempts": 2 }
```

The worker uses your own Claude login (no API key, no `--dangerously-skip-permissions`), the existing Development and Verification agents, bounded attempts, a per-run budget cap and a timeout. It refuses to start unless the guard hooks are proved to load, and it stops at the first human gate. `conflicts.syncOpenPrs` is `conflicts` (default: only conflicts are handled on open PRs), `always` or `never`.

Cancellation preserves the branch and worktree. The background PR monitor starts automatically; manage it if necessary:

```text
/esspi-ai-dev:coordinator monitor status
/esspi-ai-dev:coordinator monitor start
/esspi-ai-dev:coordinator monitor stop
```

### Preview and optional VS Code workspace

```text
/esspi-ai-dev:coordinator team1 preview
/esspi-ai-dev:coordinator team1 preview status
/esspi-ai-dev:coordinator team1 preview stop
/esspi-ai-dev:coordinator workspace enable
/esspi-ai-dev:coordinator workspace open
/esspi-ai-dev:coordinator workspace status
/esspi-ai-dev:coordinator workspace sync
/esspi-ai-dev:coordinator workspace disable
```

Previews start automatically after verification and safe sync, before `/complete`. The preview must answer before its URL is reported. Changed commands, dependencies or env files outside the approved plan require authorization; follow the reported fallback if startup fails. Workspace management is off by default and does not change Git branches.

### Resume and recovery

After closing a session, locate its worktree and resume from that directory:

```bash
git worktree list
cd "/actual/path/to/team-worktree"
claude --resume
```

Use the actual path shown by Git. Check the team status after resuming. If a worktree is missing or damaged, use the terminal recovery commands from the main checkout:

```bash
esspi doctor team1
esspi paths
esspi recover team1 --dry-run
esspi recover team1
```

For completion inspection or an eligible archived-spec recovery:

```bash
esspi complete-status team1
esspi spec-check team1
esspi spec-recover team1
```

Recovery does not grant approval, publish changes or restore deleted uncommitted work. Do not manually edit coordinator state. An idle Claude session cannot be woken automatically; it processes pending information when resumed or at its next checkpoint.

## Update and uninstall

### Update

Run in the terminal:

```bash
claude plugin marketplace update esspi-marketplace
claude plugin update esspi-ai-dev@esspi-marketplace
claude plugin list
```

Restart Claude Code to load the update. For project- or local-scope installations, use the matching scope. Task state and approvals are stored outside the plugin under `~/.esspi-ai-dev/`.

### Uninstall

Finish or safely cancel active tasks, stop previews and disable the live monitor **before** uninstalling. Inside Claude Code:

```text
/esspi-ai-dev:monitor disable
```

Then in the terminal:

```bash
claude plugin uninstall esspi-ai-dev@esspi-marketplace
```

Optionally remove the marketplace:

```bash
claude plugin marketplace remove esspi-marketplace
```

Plugin uninstallation does not remove project files, Blueprint, branches, PRs, worktrees or ESSPI records. Before uninstalling, use `esspi cleanup team1` for eligible completed or cancelled teams if local cleanup is needed. Back up required records and never force-delete uncommitted or unpublished work.

## Security and beta limitations

- Git worktrees isolate development files, not operating-system access. Guard hooks are best-effort safeguards, not a sandbox or security boundary. Project scripts and preview servers run with the developer's access.
- Approvals must be typed by the developer and are tied to the approved content. ESSPI does not automatically merge PRs.
- Use branch protection, required reviews, least-privilege credentials and a disposable repository for initial testing. Avoid production secrets and follow company security policies.
- Beta.11 conflict resolution was live-tested on a throwaway repository only; the budget cap is checked between turns, so a headless run can end slightly above it, and an idle interactive Claude session cannot be woken (queue mode waits for its next checkpoint). `claude plugin validate --strict` reports one claude.ai-directory-only warning about the `bin/` folder; Claude Code loads the plugin normally.
- Beta.10 history, and Beta.9 completion and build-plan tests use Blueprint fixtures; live Blueprint/GitHub integration, multi-day and unattended workflows are not fully validated in this source README. Blueprint's own approval questions are skill instructions, not engine-enforced gates. ESSPI validates the Git result before publishing.
- Requirements changes after archiving can require manual resolution; a late code or target change can invalidate Blueprint's optional recovery proof. Build-plan parent handling is limited to dotted-number prefixes.
- Abrupt session closure may temporarily leave stale running indicators in a different session; resuming the original session corrects them. Disable the monitor before uninstalling to restore the previous status line.
- Parallel work may reduce elapsed time but increase token usage. Performance and cost savings are not established benchmarks.

## Development

For plugin contributors:

```bash
npm install
npm test
npm run check:types
npm run validate
```

Run the checks before releasing a new version.

Further documentation: [Architecture](docs/ARCHITECTURE.md) · [Security review](docs/SECURITY-REVIEW.md) · [Changelog](CHANGELOG.md)
