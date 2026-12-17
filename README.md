# ESSPI AI-Dev

`0.1.0-beta.14` · Developer preview · Claude Code

ESSPI AI-Dev is a Claude Code plugin that coordinates AI development teams on top of AI Blueprint specifications. It turns a task or a ticket into a reviewed, tested pull request on **GitHub** or **Bitbucket Cloud**, with a human approving every decision that matters: the plan, substantive revisions, and the creation of the pull request. ESSPI never merges.

**What it is for.** Developers who want AI agents to plan, implement and independently verify work, in parallel, without giving up control: every team works on its own Git branch and worktree, every gate is enforced by code rather than by a prompt, and the whole process is visible in a live monitor.

**Benefits.**
- *Parallel work without collisions:* isolated branches, worktrees, ports and approvals per team; safe synchronization when another team's pull request merges.
- *Spec-driven, independently verified work:* a planning agent writes the plan and specification, a development agent implements it test-first, a **different** agent verifies it.
- *Humans decide, code enforces:* approvals are typed by you, tied to the exact approved content, and checked deterministically; guardrails keep agents inside their task.
- *One ticket, several workers (new in Beta.14):* hand ESSPI a ticket file and it can split the work across collaborating workers, integrate their results into one ticket branch, and finish with **one** Blueprint `/complete` and **one** pull request.

## How it works: AI where reasoning helps, deterministic code everywhere else

ESSPI is a hybrid:

- **AI agents** (Claude Code sub-agents) do the reasoning: analysing a requirement or ticket, technical planning, implementation and verification.
- **Deterministic TypeScript** (the *Main Coordinator*, the `esspi` command and Claude Code hooks, with zero runtime dependencies) does everything that must be predictable: workflow state, authorization and approvals, scheduling and dependencies, the mailbox between workers, monitoring, Git and the hosting provider's API. These operations make **no model calls**.

**Beta.14 extends Beta.13; it does not replace it.** Everything from Beta.13 (independent parallel teams, completion precheck and repair, dependency preparation, Live Monitor, GitHub and Bitbucket support) works exactly as before and needs none of the new parts. Collaborative tickets are an additional mode that you opt into per ticket with `/esspi-ai-dev:ticket`.

> **Developer preview, not live-validated.** Beta.14 passed 892 of 892 offline and simulated tests (real engine and real Git with fake Claude sessions and fake providers), a strict plugin validation and TypeScript type checking, and its mechanisms were proven in earlier live feasibility experiments. **Production live validation of Automatic Ticket Delegation was intentionally deferred to manual developer testing** and has not been done by the maintainers: no complete collaborative ticket has been run with a live model. Use a disposable project first and follow [`docs/BETA14-MANUAL-TESTING.md`](docs/BETA14-MANUAL-TESTING.md). **Automatic Ticket Delegation supports Linux and WSL2 only**; independent-team mode is unchanged. See "Security model and limitations".

**Guides:** [GitHub setup](docs/GITHUB-SETUP.md) · [Bitbucket Cloud setup](docs/BITBUCKET-SETUP.md) · [SSH keys](docs/SSH-SETUP.md) · [Beta.14 manual testing](docs/BETA14-MANUAL-TESTING.md) · [Architecture](docs/ARCHITECTURE.md) · [Security review](docs/SECURITY-REVIEW.md) · [Changelog](CHANGELOG.md)

## Contents

[Architecture](#architecture) · [Platform compatibility](#platform-compatibility) · [Installation and updates](#installation-and-updates) · [Independent team development](#independent-team-development) · [Automatic Ticket Delegation](#automatic-ticket-delegation-beta14) · [Mixed mode](#mixed-development-modes) · [Live monitor](#live-workflow-monitor) · [GitHub and Bitbucket](#github-and-bitbucket-cloud) · [Configuration](#configuration-reference) · [Command reference](#command-reference) · [Security and limitations](#security-model-and-limitations) · [Development](#development)

## Architecture

| Component | Kind | Responsibility |
| --- | --- | --- |
| **Main Coordinator** | Deterministic TypeScript (`esspi` CLI + hooks) | Workflow state and schema migration, approvals and authorization, guardrails, delegation authority, dependency scheduling, worker scope enforcement, session management and launching, ticket mailbox and wake-up, parent-branch integration, monitoring, Git, previews, PRs, reports and metrics |
| **Team Orchestrator** | AI (the Claude session of each team; the `team` skill) | Runs one team's workflow and calls the agents below. In ticket mode the same orchestrator, running as the **ticket lead** `T<n>` (the `ticket` skill), analyses the ticket and proposes the split; a worker session follows the `ticket-worker` procedure. It is not a new agent |
| **Setup Agent** | AI | Discover the repository, stack and Blueprint readiness; propose and apply approved setup changes |
| **Code Scout** (optional) | AI | Read-only exploration of existing code, patterns, reuse and conflicts |
| **Planning Agent** | AI | Refine requirements, design the solution, write the specification and plan (for a ticket: the plan and the proposed split) |
| **Development Agent** | AI | Implement the approved plan test-first; apply authorized revisions |
| **Verification Agent** | AI | Independently test and review; never fixes code |
| **Advanced Review Agent** (optional) | AI | Deeper review when risk justifies it |
| **AI Blueprint** | External | Specification, build plan and the `/complete` lifecycle that ESSPI drives and validates; ESSPI never edits Blueprint's own files |
| **VS Code companion extension** (optional) | JavaScript, one file | Opens the interactive terminals of a ticket's workers and restarts the ticket lead on your command. It decides nothing |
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
      MB[Ticket mailbox and wake-up]
      LM[Live Monitor, reports, metrics]
      GP[Git, previews, PR monitoring]
    end
    CC --> TO[Team Orchestrator, or ticket lead T-n]
    TO --> AG[Setup, Code Scout, Planning, Development, Verification, Advanced Review agents]
    AG --> BP[AI Blueprint]
    MC --> GH[(GitHub or Bitbucket Cloud)]
    MC -.->|launch requests| EXT[VS Code extension, optional]
    EXT -->|opens terminals| CC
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
    W1 <-->|ticket mailbox| W2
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
- **Human approval gates.** Plan Approval, Revision Approval, PR Creation Approval and the merge are yours. In Beta.14 the approvals hook records a decision only when it can show the message was typed in a real interactive Claude Code session (see "Security model and limitations").

## Platform compatibility

| Platform | Independent teams (Beta.13 workflow) | Automatic Ticket Delegation | VS Code companion extension |
| --- | --- | --- | --- |
| **Linux** | Supported (the primary development platform) | **Supported** | Supported |
| **Windows with WSL2** (run Claude Code and ESSPI inside WSL; Ubuntu 24.04 tested) | Supported | **Supported** | Supported, with VS Code **Remote-WSL** (the extension runs on the WSL side) |
| **Native Windows (PowerShell)** | Not validated (no known blocker is claimed, none was tested) | **Not supported** | Not supported |
| **macOS** | Not validated | **Not supported** | Not supported |

Ticket mode needs a process table it can read (`/proc`) to identify sessions; on other platforms `esspi ticket start` stops with a clear message and changes nothing. Git, SSH and credential instructions for Windows and macOS in the setup guides do **not** imply collaborative-ticket support on those platforms. Independent-team mode needs neither the VS Code extension, the mailbox nor the ticket messaging restrictions.

Prerequisites everywhere: Claude Code (`claude`), Node.js 22.18+, Git 2.38+, and for **GitHub** repositories the authenticated GitHub CLI (`gh`); for **Bitbucket Cloud** repositories your own Git access (SSH key) plus a Bitbucket API token in a credential file you create. Bitbucket Data Center / Server is not supported. AI Blueprint 1.12.0 or newer (1.17.0 recommended) is installed or reused by `/esspi-ai-dev:setup`.

## Installation and updates

ESSPI AI-Dev is distributed as a Claude Code **marketplace** named `esspi-marketplace` containing the plugin `esspi-ai-dev`. The company distribution repository is **Bitbucket Cloud** (`eye-clinic-practice-env/esspi-ai-dev`); `warren-equinan/esspi-ai-dev` on GitHub holds an identical copy of the code, tags and releases. Pick **one** source: both use the marketplace name `esspi-marketplace`. Run these commands in your own terminal, from a terminal where your SSH key is loaded in your agent ([`docs/SSH-SETUP.md`](docs/SSH-SETUP.md)).

### Fresh installation

```bash
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git   # register the marketplace (Bitbucket, SSH)
claude plugin install esspi-ai-dev@esspi-marketplace                                           # install the plugin
claude plugin list                                                                              # verify: esspi-ai-dev, version 0.1.0-beta.14
```

HTTPS form for Bitbucket: `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git` (a private repository then needs a credential helper). From GitHub instead: `claude plugin marketplace add warren-equinan/esspi-ai-dev`. To switch sources run `claude plugin marketplace remove esspi-marketplace` first; ESSPI never changes your marketplace source for you. `claude plugin marketplace list` shows the configured source. Start a new Claude Code session after installing.

### Updating (and Beta.13 to Beta.14)

```bash
claude plugin marketplace update esspi-marketplace     # refresh the marketplace from its configured source
claude plugin update esspi-ai-dev@esspi-marketplace    # update the plugin
claude plugin list                                     # verify the installed version: 0.1.0-beta.14
```

**Quit every running Claude Code session and start a new one**: an update is applied after a restart (close teams at a safe checkpoint first). Update manually: whether Claude Code's background auto-update works for a private Bitbucket marketplace is not confirmed. For project- or local-scope installations use the matching scope. If the refresh fails, see [`docs/BITBUCKET-SETUP.md`](docs/BITBUCKET-SETUP.md) ("Marketplace update troubleshooting"): publishing a release to GitHub does **not** update a marketplace configured to use Bitbucket, and a missing SSH key or agent is the usual cause of a failed refresh.

**Beta.13 to Beta.14.** Task state, approvals and history are kept under `~/.esspi-ai-dev/` and keep working; independent teams behave as before. Ticket data (schema 2) appears only when you start your first ticket. Beta.14's approvals hook reads Claude Code's session transcript to prove you typed a decision: with the default `~/.claude` nothing to configure; if you keep Claude's configuration elsewhere, see "Security model and limitations". To roll back, install tag `v0.1.0-beta.13`; a repository with an **active ticket** cannot be operated by Beta.13 (it refuses clearly), so finish or cancel tickets first.

### VS Code companion extension (optional, Linux and WSL)

The extension opens each ticket worker's interactive terminal for you. Without it everything still works: `esspi ticket launch T1 --manual` prints the command for each session. Requirements, the manual fallback and troubleshooting are in [`extensions/esspi-launcher/README.md`](extensions/esspi-launcher/README.md). **With VS Code on Windows use Remote-WSL** (the extension is installed on the WSL side).

The package is `esspi-launcher-0.2.0.vsix` (attached to the GitHub release and committed under `extensions/esspi-launcher/release/` with its `SHA256SUMS`). Verify and install it yourself:

```bash
cd extensions/esspi-launcher/release && sha256sum -c SHA256SUMS                       # integrity check
code --install-extension "$PWD/esspi-launcher-0.2.0.vsix"                              # install (inside WSL: the remote CLI)
code --install-extension "$PWD/esspi-launcher-0.2.0.vsix" --force                      # update / reinstall the same or a newer version
code --uninstall-extension esspi-local.esspi-launcher                                  # uninstall
```

Then run *Developer: Reload Window* and open a **trusted** workspace. `node extensions/esspi-launcher/scripts/smoke.mjs` checks installation, activation and engine communication without starting any Claude Code model turn. It can be rebuilt reproducibly with `node extensions/esspi-launcher/scripts/build-vsix.mjs` (Node only; no `vsce`, no network). It is **not** published to the VS Code Marketplace.

### Set up a project

Open Claude Code from the project directory (from a terminal where your SSH agent is loaded):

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

ESSPI prepares one setup PR in an isolated worktree. Review and merge it on your Git host (GitHub or Bitbucket). The coordinator validates readiness and safely removes the temporary setup resources after confirming the merge.

Existing project instructions and checks are reused. Setup asks only for necessary missing information; no roadmap is required. Missing CI is a warning, while a missing verification command requires configuration or a documented exception. Setup can be repeated safely. Team mode requires a ready committed baseline. The native live monitor is configured through setup authorization by default, subject to developer preferences and managed policies. Local settings are not committed in the setup PR.

### Uninstall

Finish or safely cancel active tasks and tickets, stop previews and disable the live monitor **before** uninstalling. Inside Claude Code:

```text
/esspi-ai-dev:monitor disable
```

Then in the terminal:

```bash
claude plugin uninstall esspi-ai-dev@esspi-marketplace
claude plugin marketplace remove esspi-marketplace     # optional
code --uninstall-extension esspi-local.esspi-launcher  # if you installed the VS Code extension
```

Plugin uninstallation does not remove project files, Blueprint, branches, PRs, worktrees or ESSPI records. Before uninstalling, use `esspi cleanup team1` for eligible completed or cancelled teams if local cleanup is needed. Back up required records and never force-delete uncommitted or unpublished work.

## Independent team development

This is the Beta.13 workflow and it is unchanged in Beta.14. You assign each task to a numbered team yourself (`/esspi-ai-dev:team N "task"`); the teams run side by side and never share a branch, worktree, specification, approval or pull request.

- **Manual team assignment.** You pick the team number and the task. Each team runs in its **own Claude Code session** (its own terminal), with its own branch, worktree and preview port.
- **Parallel independent development.** Teams proceed concurrently. Dependent tasks can be queued with `--after team1` and start after the prerequisite PR merges. Build-plan items are reserved per team.
- **Separate Blueprint lifecycles and PRs.** Each team runs Blueprint's `/complete` for its own feature and publishes **its own** PR after its own PR Creation Approval.
- **Human approval gates, completion precheck and recovery, dependency preparation, PR monitoring, conflict handling and the Live Monitor** all apply per team, as described below.

**Example: three independent teams at once**, each in its own terminal, started from the project directory:

```text
# terminal 1                                           # terminal 2                                  # terminal 3
/esspi-ai-dev:team 1 "Develop the header"              /esspi-ai-dev:team 2 "Develop the footer"      /esspi-ai-dev:team 3 "Fix the login redirect"
```

Each team shows its plan and waits. Approve each one separately (`/esspi-ai-dev:coordinator team1 approve plan`, `team2`, `team3`); from any session `/esspi-ai-dev:coordinator all status` lists every team and `/esspi-ai-dev:coordinator all pending` lists what is waiting for you. When team 1's PR is merged, ESSPI detects it, and the others synchronize at safe checkpoints. Nothing about this uses the mailbox, the VS Code extension or ticket mode.

### Lifecycle, approvals and Beta.13 details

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
    I -->|Approve| J[Blueprint /complete with mandatory precheck]
    J --> K{Completion validation}
    K -->|Passed| L[Push branch and create PR]
    K -->|Failed| S[Stop and report reason]
    K -->|Reviewed code changed or target moved| T[Re-sync, re-verify and request fresh approval]
    T --> H
    L --> M[Human review and manual merge on GitHub or Bitbucket]
    M --> N[Detect merge, mark completed and notify teams]
```

| Approval | When required |
| --- | --- |
| Plan Approval | Before implementation and after material requirements changes. |
| Revision Approval | Before substantive revisions or conflict resolutions. |
| PR Creation Approval | After reviewing the final report and preview, where applicable. Authorizes completion and PR creation, not merging. |

**Blueprint completion:** The active specification remains available during development, preview and revisions. Only after PR Creation Approval does ESSPI run `/complete`, validate its archive, work commit and allowed bookkeeping changes, then publish the PR. If completion fails, publishing is blocked. Changes to the reviewed implementation or target branch invalidate approval. A valid completion is not repeated. Tasks without a Blueprint spec skip completion.

**Completion precheck (Beta.13):** Before the one work commit, the orchestrator stages Blueprint's changes and runs `esspi complete-precheck teamN --token <lease token>`. ESSPI validates the *staged* changes with the same rules it applies to the finished commit (only Blueprint bookkeeping, the approved spec archived with an intact annotation, the item checked off, the active spec reset, the branch not on the remote, Blueprint's `baseCommit` an ancestor of HEAD) and lists every problem at once. A failed precheck spends no attempt. A pass records a per-task stamp, and the shell guard allows the completion `git commit` only while that stamp still matches what is staged; `complete-record` then requires the commit to be exactly the checked tree. A commit made around the guard is a failed completion, never accepted without the stamp. Only a completion that was already mid-run under Beta.12 when you upgrade may be recorded without one (it is logged as such and still judged by every other rule).

**Parallel completion and target changes (Beta.13):** Each team completes in its own worktree with its own lease, stamp, archive and approval record, so several teams can run Blueprint's `/complete` at the same moment. There is no repository-wide completion lock; only brief locks protect shared state, and none is held while a model, a test run or the network is in use. If another team's PR is merged while a team is completing, the local commit is not blocked: ESSPI notes the move (`completion.targetSeen`), keeps the valid completion (it is never run again), invalidates the PR Creation Approval at `complete-record`, and refuses to publish a stale approval. `esspi publish` also looks at the target again right before the push, before the PR is created and once more after it exists; a move found before the PR creates nothing, and one found after is recorded and reported for the normal sync. These looks narrow the race window but cannot close it: a move after the last look is found by the monitor's next poll. Build-plan lines added by other teams are reconciled addition-only without renumbering any feature; any other conflict goes through the conflict flow and a fresh signed approval.

**Verification reuse (Beta.13):** If a sync changes only a closed list of Blueprint bookkeeping files (`blueprint/build-plan.md`, other features' archives under `blueprint/history/`, `blueprint/context/project-overview.md`), the independent verification of the same code is kept. You still receive a new report and are asked for PR Creation Approval again, because an approval never survives a target change. Any other change re-verifies.

**Completion repair (Beta.13):** If `complete-record` rejects Blueprint's work commit and nothing was published, you can ask for a repair by typing `/esspi-ai-dev:coordinator team1 repair completion` (one use, 15 minutes, that team only). `esspi complete-repair team1 --plan` shows what would happen without changing anything. The repair keeps the rejected commit as evidence (`refs/esspi/recovery/...` and a patch in the run folder), rolls the branch back to the reviewed head with a soft reset (the only reset ESSPI performs), restores Blueprint's bookkeeping paths and verifies the result, so Blueprint's own `/complete` can run again. Your approval is kept only if everything it was given for still holds (plan and PR approvals, reviewed head and code, passed verification, unchanged target, same repository); otherwise a new report and approval are needed. It is resumable (`--resume`), limited to two per task, never touches another team, and refuses anything that may have been published or changed more than Blueprint's bookkeeping.

**Dependency readiness (Beta.13):** After Plan Approval, `esspi deps-check team1` reports whether the team's worktree has its dependencies, and `esspi deps-prepare team1` installs what the approved plan listed. npm, pnpm, yarn and bun use the project's own lockfile and a frozen install (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable` or `--frozen-lockfile`, `bun install --frozen-lockfile`) with install scripts off unless the plan says they are needed (`plan-submit --deps-scripts "<why>"`). The plan shows a "Dependencies" block. ESSPI never installs at `esspi start`, never before approval, never through a symlinked or foreign `node_modules`, and never rewrites the lockfile. A Node project **without a lockfile** is not treated as ready: you get an explicit warning, ESSPI installs nothing and does not generate a lockfile. Other stacks (PHP, Python, Ruby, Go, Rust, Java) are detect-only.

**Build-plan registration:** A new feature gets its `blueprint/build-plan.md` entry when the plan is approved. ESSPI reserves the ID, shows the entry in the plan, and commits only that line after approval, so `/complete` checks off an existing item instead of adding one. If the target branch moved before `/complete`, ESSPI synchronizes first and asks for PR Creation Approval again.

**Task history:** When a task starts, ESSPI looks up related earlier work and writes it to the task's run folder for the Code Scout and Planning agents. It combines this machine's earlier ESSPI tasks, with the team that ran them, and the Blueprint archives committed to the target branch, which hold other developers' merged work. Records are reference data only: they grant nothing, and only merged work counts as established. Each is checked against the current code. A matching build-plan ID alone is not treated as the same feature, and instruction-like or sensitive text is withheld. Reusing a team number never overwrites an earlier task. History is capped (6 records, 4,000 characters by default), uses no extra network, and never blocks a task. Search it with `/esspi-ai-dev:coordinator all history <terms>` (filters `--team`, `--ticket`, `--status`, `--since`, `--local`, `--shared`) or open one task by id. Start a task with `--jira KEY` to match by ticket.

**Monitoring and conflicts:** One background monitor per repository fetches the target branch and reads each open PR every 15 seconds (both configurable, never below 5), reads a PR immediately when the target moves, and backs off when the host rate-limits or is unreachable (on Bitbucket it also keeps to a shared hourly request budget, with a reserve for publishing and manual checks). The monitor reads pull requests only for active tasks. Each merge or conflict is announced once, including after a monitor restart. A conflict becomes exactly one job per task, branch head and target commit; a newer head or target replaces it. By default the job waits for the team's session to take it up at a safe checkpoint. A *minor* conflict (a few plain-text files inside the approved plan, never manifests, lockfiles, CI, configuration or security-sensitive files) skips Revision Approval only if the developer enabled `conflicts.autoMinor`; ESSPI then starts the merge itself, lets the Development Agent edit only the conflicted files, checks that both sides' changes survive, and commits. Verification always runs again and PR Creation Approval is always requested again before ESSPI pushes the update to the existing PR branch and PR (no new PR, no force-push) and posts one short comment. Everything else goes through Revision Approval as before.

The task is marked `COMPLETED` only after the hosting service (GitHub or Bitbucket) confirms the merge. Revisions within the approved scope may be applied automatically within engine-enforced limits; material requirements changes require a new plan approval.

### Quick start (independent team)

#### 1. Assign a task

Inside Claude Code:

```text
/esspi-ai-dev:team 1 "Develop the header"
```

Use a feature number or title with `--feature <number|title>` when selecting a specific build-plan item. Standalone fixes and content changes can use the same team command; review the task classification in the plan.

#### 2. Approve the plan

Review the specification, acceptance criteria and proposed preview configuration:

```text
/esspi-ai-dev:coordinator team1 approve plan
```

Development, verification and the authorized preview then run automatically. Plan Approval also authorizes the preview described in the plan. Request no automatic preview before approval if needed.

#### 3. Run another team (optional)

Open a separate Claude Code session in the same project:

```text
/esspi-ai-dev:team 2 "Develop the footer"
```

Each team has its own conversation, branch, worktree and preview port. Dependent tasks can be queued with `--after team1` through the orchestrator and start after the prerequisite PR merges. Build-plan items are reserved per team.

#### 4. Review and publish

Open the local preview URL and review the final report. Choose one of the following:

```text
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:coordinator team1 revise pr "Make the logo link to the home page"
/esspi-ai-dev:coordinator team1 reject pr
```

Approving runs Blueprint completion, validates the result and opens the PR. Revision requests restart the appropriate development and verification steps and produce a new report and approval request.

Review CI and required approvals on your Git host, then merge the PR manually. ESSPI detects the merge, updates the task and notifies other teams. Synchronization happens automatically at safe checkpoints. When two teams add different features at the same place in `blueprint/build-plan.md` and nothing else conflicts, ESSPI keeps both entries in ascending ID order without renumbering; any other conflict requires approval.

## Automatic Ticket Delegation (Beta.14)

> **Linux and WSL2 only. Developer preview: not live-validated by the maintainers.** Try it first on a disposable project with [`docs/BETA14-MANUAL-TESTING.md`](docs/BETA14-MANUAL-TESTING.md).

You hand ESSPI a **ticket file** and it works the ticket as one collaborative task. The Team Orchestrator analyses the ticket and decides how many workers it really needs (**never more than necessary; one worker is the default**), proposes the split, and asks you for **one** plan approval. Deterministic code then validates and runs everything else.

```text
/esspi-ai-dev:ticket ABC-101.md
/esspi-ai-dev:ticket tickets/ABC-101.md --id ABC-101 --max-teams 2 --target main
```

### The ticket file

Any Markdown file up to 1 MB. Its text is **data**: it can describe requirements but can never grant an approval or change ESSPI's rules. The ticket id is `--id KEY` (letters, digits, `.`, `_`, `-`, for example `ABC-123`), otherwise a Jira-style key in the file name, otherwise the first such key in the text. The title is the first line. Write clear requirements and **acceptance criteria**; ESSPI maps every criterion to a slice.

```markdown
# ABC-101 Add a health endpoint and a status page

## Requirements
- `GET /health` returns `{"status":"ok"}` with HTTP 200 (API).
- A page `/status` shows that status using the endpoint (UI).

## Acceptance criteria
- C1: a unit test covers `/health`.
- C2: the status page renders "ok" and has a test.
```

### What happens, step by step

1. **Start.** `esspi ticket start` (run by the skill) claims a free **ticket-lead** identity `T<n>` (`T1`, `T2`, ... up to 64 tickets), makes the lead's own branch and worktree from the aligned local default branch, copies the ticket into the lead's run folder and migrates the repository to schema 2 on first use. Your session becomes the lead's.
2. **Analysis and automatic worker count.** The lead (optionally with the Code Scout) reads the ticket. It splits only if **all** hold: at least two slices, each owning files no other slice edits; the split really saves work; every acceptance criterion belongs to a slice; the number of slices is within the limit. Files several slices need (shared types, configuration, manifests, lockfiles, CI) cannot be owned by a worker: they become *contracts* the lead commits before the workers start, or stay in one worker. When unsure, it does not split.
3. **Single-worker fallback.** If one worker is enough, there is **no delegation**: the lead simply works as an ordinary team (one plan, one `/complete`, one PR). Nothing else in this section applies, and no extra terminal opens.
4. **Worker limit.** `ticket.maxTeams` (default **3**, range 1 to 8) is the repository's ceiling for workers per ticket (the lead is not counted); `--max-teams N` lowers it for one ticket and can never raise it. The engine rejects any proposal that exceeds it. A split has 2 to `maxTeams` workers.
5. **Proposal and validation.** The Planning Agent writes the Blueprint specification, the plan and, for a split, a `delegation.json` proposal (each worker's key, owned paths, read-only paths, dependencies and criteria; contracts; integration order). The engine validates it deterministically and lists every problem at once (ownership overlaps, uncovered criteria, dependency cycles, limits, paths outside the plan's files), then adds the split and its hash to the plan text.
6. **ONE consolidated human plan approval.** You review the plan and the split block and type `/esspi-ai-dev:coordinator T1 approve plan` (or `revise plan "..."`, `reject plan`). This single approval also authorizes the workers; workers never ask you anything.
7. **Activation and slot allocation.** `esspi ticket activate T1` reserves **free** numbered team slots for the workers (never one that is occupied by an independent team; honouring the optional `maxActiveTeams` ceiling; refusing with `NO_FREE_SLOTS` and changing nothing if too few are free), creates each worker's **isolated branch and worktree**, and issues each worker an **engine-signed delegation** derived from the plan you approved.
8. **Automatic interactive terminal launching.** For each ready worker the engine asks for one interactive Claude Code session. With the VS Code extension, a terminal opens by itself in the worker's worktree running `claude --session-id <id> --name "ESSPI <ticket> team <n>" --settings '<messaging policy>' "<brief prompt>"` in **your** permission mode. Without the extension, `esspi ticket launch T1 --manual` prints the same validated command for you to run. Claude Code's normal repository-trust applies. The engine refuses a second session for the same worker.
9. **Dependency scheduling.** A worker that depends on another waits; it is started automatically when its dependency is integrated.
10. **Focused briefs and scope.** Each worker gets a short engine-written brief (its slice, owned and read-only paths, dependencies, the approved plan as data). It implements test-first with the Development Agent, is verified by a **different** agent, commits locally and finishes with `esspi ticket handoff teamN`. Guardrails refuse edits outside its owned paths, and the hand-off re-checks scope from Git (clean tree, exactly the verified code, every change inside the delegation).
11. **Ticket-scoped mailbox.** Members of one ticket can send each other short structured messages (`esspi mail send`, `inbox`, `ack`, `status`). Kinds: `dependency-request`, `contract`, `finding`, `blocker`, `shared-file`, `conflict`, `integration-feedback`, `completion`, `escalation` (these are *actionable*) and `status`, `progress` (*routine*). Messages are data from teammates, **never approvals**. Mail is private to the ticket and unavailable to independent teams.
12. **Automatic idle wake-up.** An idle session with an actionable unread message is woken automatically by a Claude Code hook, so nobody has to poll. Limits (configurable, see "Configuration reference"): at most one wake per `mailbox.wakeIntervalSeconds` (default 300 s), at most `mailbox.maxWakesPerSession` per session (default 6; 0 turns it off); routine mail never wakes. When the limit is used up, mail stays queued, is shown as unread in the monitor and is delivered at the session's next interaction. **Batching and rate limits:** at most `mailbox.maxMessageBytes` (default 2,048) are delivered at once (a longer message is split over several deliveries in order; nothing is truncated or dropped), a single message body is limited to 16,384 bytes, and a session may have at most `mailbox.maxQueuedMessages` (default 100) unread; past that the *sender* is told to stop. Wake-up relies on a Claude Code hook behaviour proven only in feasibility experiments; the always-on fallback is delivery at the next prompt, tool call or session start.
13. **Messaging restrictions.** Claude Code's native `SendMessage` and `ListAgents` bypass the mailbox, so ESSPI launches ticket sessions with a session-only deny rule for them (passed with `--settings`; it merges with your rules and can never weaken them) and its guard refuses them too. `ticket.requireMessagingDeny` (default **true**) makes ESSPI refuse to activate a ticket or launch workers unless the sessions are really restricted. If the lead session was started without the rule, activation says `LEAD_UNRESTRICTED`: close it yourself (`/exit`) and run **ESSPI: Restart ticket lead** in VS Code or `esspi ticket lead-launch T1` in a terminal; it resumes the same conversation with the policy and **no plan is approved again**. ESSPI never ends a session.
14. **Integration into the parent branch.** The lead runs `esspi ticket integrate T1 team2` for each handed-off worker, in the plan's integration order and once its dependencies are integrated. Integration is **fast-forward only**, under a per-ticket lock, re-reading everything from Git (the delegation, the approved proposal, the worker's branch and head, scope, contract and parent-lock rules). If the ticket branch moved, it answers `NEEDS_SYNC` and the worker runs `esspi ticket sync-child team2`, verifies again and hands off again. ESSPI never resolves a conflict itself. While workers run, the lead may not edit their areas, the contracts or `blueprint/`.
15. **Integrated verification and preview.** When every worker is `INTEGRATED` the lead verifies the **whole** integrated ticket with a verification agent, fixes integration problems with the Development Agent, and starts the authorized preview.
16. **Human PR approval, one `/complete`, one PR.** You review the final report and preview and type `/esspi-ai-dev:coordinator T1 approve pr`. **Only then** does the lead run Blueprint's `/complete` **once** on the ticket branch (with the completion precheck) and `esspi publish T1` creates **one** pull request for the ticket. **Collaborative workers never run Blueprint's `/complete`, never create a PR and never push**; their branches are not published.
17. **Reports and metrics.** `esspi report T1` (ticket level), `esspi report T1 --worker team2` (worker level), `esspi metrics T1`: computed from ESSPI's records and Git; token figures only when measured; the final report gains a "Collaborative ticket" section.
18. **Parent and child Live Monitor views.** The lead's status line shows the ticket (workers, their states and progress, unread mail, integration state); a worker's shows its slice. See "Live workflow monitor".
19. **Session resume and recovery.** Close and reopen sessions freely: `esspi ticket resume T1 team2` re-launches a worker in place with its delegation (no re-planning); `esspi ticket lead-launch T1` restarts the lead (refused while it is running; it resumes only a conversation ESSPI itself observed, never guessing; `--fresh` starts a new conversation while the ticket, plan and approvals stay). Cancelling the ticket (the lead runs `esspi cancel T1` from its own session when you ask it to) cancels its workers too; branches and work are kept. Interrupted integration and hand-off are completed by running the same command again.

**Authority, honestly.** The engine-signed delegation says what a worker may do; it is not a human approval and cannot satisfy one. Human decisions are only: Plan Approval, Revision Approval (only when a substantive change is needed, for example a different split), PR Creation Approval and the merge. A worker that needs a change of scope, ownership or split escalates to the lead; the lead writes a new plan version and asks you for a fresh approval.

## Mixed development modes

Independent teams and a collaborative ticket coexist in one repository. Example:

```text
# Terminal 1: an independent team claims numbered slot 1
/esspi-ai-dev:team 1 "Fix the header spacing"

# Terminal 2: a ticket. The lead is T1 (a separate identity, not team 1); its two workers are
# allocated to the FREE numbered slots, here 2 and 3
/esspi-ai-dev:ticket ABC-101.md --max-teams 2

/esspi-ai-dev:coordinator all status        # lists team1 (independent), T1 (ticket lead) and its workers team2 and team3
```

- **Team slots.** Numbered slots (`team1`, `team2`, ...) belong to development work, independent or worker; lead identities `T<n>` are a separate namespace, so a ticket never takes a numbered slot for its lead and never collides with an independent team. Activation reserves only slots that are free **at that moment**; if team 1 is busy the workers take 2 and 3; if too few are free it refuses and changes nothing. The optional `maxActiveTeams` caps how many teams work at once across tickets and independent teams together (unset by default: no ceiling, exactly as in Beta.13).
- **No interference.** Independent teams keep their own branches, worktrees, ports, approvals, `/complete` and PRs; ticket workers keep theirs; mail and messaging restrictions apply to ticket members only; a ticket's edit locks and scope checks apply to its own members only. In the monitor, `all status` lists both kinds.
- **Finishing.** The independent team finishes with its own `/complete` and PR; the ticket finishes with its single `/complete` and PR. Merges of either are detected and the others synchronize as usual.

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

**Ticket views (Beta.14).** For a collaborative ticket the lead's status line shows the **parent view**: the ticket, each worker with its state and progress, integration and verification stages, and unread mailbox messages (including sessions that used up their automatic wake-ups). A worker's status line shows its own **child view** (its slice, delegation state, hand-off). Independent teams keep the view above. These are counts and states from ESSPI's own records; they make no model calls.

## GitHub and Bitbucket Cloud

The same plugin, setup command, approval gates, monitoring, history and conflict handling work on both hosts; the host is detected from the repository's selected Git remote (`origin` unless you choose another). **Dedicated setup guides, including SSH keys on Linux, WSL, macOS and Windows, authentication troubleshooting and marketplace updates:**

- **[GitHub setup](docs/GITHUB-SETUP.md)**: SSH access, the GitHub CLI (`gh auth login`, `gh auth status`), organization SSO, protected branches, CI status.
- **[Bitbucket Cloud setup](docs/BITBUCKET-SETUP.md)**: SSH access (`ssh.bitbucket.org`), API tokens, credential file, Pipelines, rate budget, marketplace update troubleshooting.
- **[SSH keys](docs/SSH-SETUP.md)**: shared reference for keys, the agent, several keys and Windows/WSL differences.

**Git authentication and API authentication are separate.** SSH (or HTTPS) lets `git` fetch and push; `gh` (GitHub) or an API token (Bitbucket) lets ESSPI read and create pull requests and read CI. A working SSH key does not authenticate API calls, and an API token does not provide SSH access. ESSPI needs both, and never reads your SSH key.

**GitHub.** ESSPI uses the authenticated GitHub CLI for reads (login, repository permission, pull requests, checks, comments) and, after PR Creation Approval, to create one PR and post at most one comment. It never merges, closes, edits or reviews a PR. It was covered by the automated suite; it was not re-tested end to end on GitHub for Beta.13 or Beta.14.

### Bitbucket Cloud

The same plugin, setup command, approval gates, monitoring, history and conflict handling work on Bitbucket Cloud; the host is detected from the repository's selected Git remote. Full guide: [`docs/BITBUCKET-SETUP.md`](docs/BITBUCKET-SETUP.md). The dated test record is in [`docs/BITBUCKET-LIVE-TEST.md`](docs/BITBUCKET-LIVE-TEST.md).

**Two separate credentials** (details in the guide)

1. **Git over SSH** (fetch and push), your own key and never read by ESSPI. Use `git@ssh.bitbucket.org:<workspace>/<repo>.git` (the older `bitbucket.org` SSH host no longer accepts connections; ESSPI treats `ssh.bitbucket.org` as `bitbucket.org`). A repository *Access key* is read-only, so to push add the key as a personal SSH key (or use HTTPS with a credential helper). ESSPI fetches every 15 seconds, so a passphrase-protected key needs a running `ssh-agent` in the terminal you start Claude Code from: `eval "$(ssh-agent -s)"; ssh-add <key>`.
2. **Bitbucket API token** (pull requests, CI status, one comment), used only by ESSPI's engine. Create the token yourself and put it in `~/.config/esspi-ai-dev/credentials.json` (outside every repository; `$XDG_CONFIG_HOME` is honoured):

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/<workspace>/<repo>": { "type": "repository-access-token", "token": "<paste the token>" }
  }
}
```

or, for a personal API token with scopes: `"bitbucket.org": { "type": "user-api-token", "email": "<your Atlassian email>", "token": "<paste the token>" }`.

Lock the file down (`chmod 600 ~/.config/esspi-ai-dev/credentials.json && chmod 700 ~/.config/esspi-ai-dev`); ESSPI refuses a file other users can read and never prints, stores or sends a token anywhere else. Never paste a token into the chat, a command line or a repository file. Check it with `esspi credentials check` (path, permissions and the matching entry; the token is never displayed). Intended minimum scopes for a scoped API token: `read:repository:bitbucket`, `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`.

**What ESSPI does on Bitbucket:** reads pull requests, commit statuses and comments; after PR Creation Approval it pushes the branch with your own Git credentials, creates **one** pull request and may post **one** conflict-update comment. It **never** merges, declines, approves, edits or deletes a pull request or touches branch restrictions: those API paths are not in its allow-list, and the agent shell guard refuses direct Bitbucket API calls, `curl`/`wget` merges and the credential folder. A human merges in Bitbucket.

**Verification status (Beta.12)**

- **Live-tested** on one private sandbox repository, free Bitbucket Cloud plan, one developer typing every approval: setup and its PR; a task from plan to PR with no branch or PR before PR Creation Approval; merge-commit and squash merges, and a declined PR (never completes the task); CI from a real Pipelines run, including a re-run; a conflict merged into `main` while a PR was open, resolved through Revision Approval, re-verification and a fresh PR Creation Approval (one regular push, one comment, nothing merged); a missing or too-open credential file (refused, recovers by itself); an agent asked to merge by `curl` or print the token (both refused). About 75 API requests an hour in normal use.
- **Offline-tested only** (fake API): request-budget pacing and reserve, HTTP 429 and `Retry-After`, batch pull-request reads for several teams, a server-side 401 on a revoked token (the monitor was idle when the token was revoked), headless conflict dispatch, interrupting and recovering `/complete`, and re-pointing the remote or choosing between several remotes.
- **Unverified:** repository access tokens and their permissions; the email + Basic (`user-api-token`) form against the real API; the minimum scopes (the live test used a scoped API token with `write:repository:bitbucket` as well, recorded as type `repository-access-token`); whether the pull-request list returns review participants; the `X-OAuth-Scopes` header; whether Bitbucket refuses a second open PR for the same branches.
- **GitHub:** unchanged behaviour. It is covered by the automated suite; it was not re-tested end to end on GitHub for this release (two defects found in the Bitbucket test also affected GitHub and are fixed).
- **Known limitations:** Bitbucket Data Center / Server is refused, not implemented. Bitbucket shows ESSPI's hidden comment marker as visible text (it still prevents a duplicate comment). The free plan used for testing showed 50 Pipelines build minutes a month (a Verify run took about 5 seconds). A repository without a Pipelines run shows CI as unknown, never passing.

## Configuration reference

ESSPI works with no configuration. Settings are **defaults built into the plugin** plus **optional overrides** you write yourself; an override only needs the keys you change, everything else keeps its default. Numbers are clamped to the documented range (a typo can neither switch a safety limit off nor make it unusable).

**Where.** Per repository, in a developer-only `config.json` in the ESSPI state folder: `~/.esspi-ai-dev/<repoId>/config.json` (`esspi paths` prints the exact location). Agents cannot edit it. Defaults ship in the plugin (`config/default.json` and the engine); the plugin's files are never your place to edit. **State directory:** `~/.esspi-ai-dev/` by default; set the environment variable `ESSPI_STATE_HOME` to move it (also useful to keep experiments away from real state).

```json
{
  "ticket":  { "maxTeams": 2 },
  "mailbox": { "wakeIntervalSeconds": 600, "maxWakesPerSession": 4 },
  "maxActiveTeams": 4
}
```

| Setting | Default | Range / values | Meaning |
| --- | --- | --- | --- |
| `ticket.maxTeams` | 3 | 1 to 8 | **Maximum worker count** per ticket (the lead is not counted). `--max-teams N` on one ticket can lower it, never raise it |
| `maxActiveTeams` | unset (no ceiling) | 1 to 64 | **Global active-team limit** across independent teams and ticket workers together; invalid values mean "no ceiling" |
| `ticket.requireMessagingDeny` | `true` | `true`/`false` | **Messaging restriction**: refuse to activate a ticket or launch workers unless sessions are really restricted from native `SendMessage`/`ListAgents`. Only an explicit `false` opts out to the guard-only level (warned) |
| `mailbox.wakeIntervalSeconds` | 300 | 30 to 3600 | **Wake-up interval**: shortest time between two automatic wake-ups of one idle session |
| `mailbox.maxWakesPerSession` | 6 | 0 to 50 | **Maximum automatic wake-ups** per session and ticket; 0 turns automatic wake-up off (delivery at the next interaction still works) |
| `mailbox.maxMessageBytes` | 2048 | 256 to 16384 | **Message payload limit** per delivery (longer messages are split, never dropped); one message body is capped at 16,384 bytes |
| `mailbox.maxQueuedMessages` | 100 | 10 to 1000 | Unread messages one session may have queued; past it the sender is refused with a reason |
| `pollIntervalSeconds` / `prPollSeconds` | 15 / 15 | minimum 5 | How often the monitor fetches the target branch / reads each open PR |
| `ciRefreshSeconds` | 60 | minimum 15 | Bitbucket: how often settled CI is re-read |
| `rateBudgetPerHour` | 800 | | Bitbucket API request budget per hour (shared per credential) |
| `monitorWatcher` | `true` | | Keep the background PR watcher running while teams are active |
| `autoSyncOnMerge` | `true` | | After a confirmed merge, sync idle teams at a safe checkpoint |
| `autoPreview` | `true` | | Plan Approval also authorizes the planned preview |
| `previewPortStart` / `maxPreviews` | 3001 / 3 | | Preview ports and concurrent previews |
| `protectedBranches` | `main`, `master`, `develop`, `release` | | Never pushed to by ESSPI |
| `maxRepairAttempts` | 2 | | Bounded routine repair loop |
| `history.*` | enabled, 6 records, 4,000 characters | | Related-task history handed to the Code Scout and Planning agents |
| `conflicts.dispatch`, `conflicts.autoMinor`, `conflicts.syncOpenPrs`, `conflicts.headless.*` | `queue`, `false`, `conflicts`, budget $2 / 20 min | | Conflict handling (see below) |
| `workspaceManager.enabled` | `false` | | Optional VS Code multi-root workspace |

**Provider configuration.** The host is detected from the selected Git remote. `remote` (which remote when several exist), `provider` and `providerHosts` (name a company host or SSH alias explicitly, for example `{"providerHosts": {"git.example.com": "bitbucket-cloud"}}`) and `githubHosts` (GitHub Enterprise hosts) override detection; ESSPI never guesses.

**Authentication configuration.** *GitHub:* the GitHub CLI's own login (`gh auth login`); no ESSPI credential file. *Bitbucket Cloud:* `~/.config/esspi-ai-dev/credentials.json` (outside every repository, `$XDG_CONFIG_HOME` honoured, owner-only permissions required) holding a repository access token or an Atlassian API token with scopes; `esspi credentials check` verifies it without printing the token (see [`docs/BITBUCKET-SETUP.md`](docs/BITBUCKET-SETUP.md)). *Git itself:* your own SSH key or credential helper; ESSPI never reads it.

**Live Monitor settings.** The status line is a user-level Claude Code setting toggled with `/esspi-ai-dev:monitor enable|disable|compact|detailed|status` (detailed is the default); the background PR watcher is `monitorWatcher` above.

**Session recovery settings.** There are no tuning knobs: resume, recovery and the lead restart are commands (`esspi ticket resume`, `esspi ticket lead-launch`, `esspi recover`) and are bounded by the rules described above. The VS Code extension has one setting, `esspi.autoLaunch` (default on).

**Platform requirements:** Node.js 22.18+, Git 2.38+, Claude Code; Linux or WSL2 for tickets (see "Platform compatibility").

## Command reference

Run slash commands inside Claude Code. Replace `team1` with the intended team and `T1` with the ticket lead. Terminal commands (`esspi ...`) are run by you in a terminal where the `esspi` command is available, or by the agents through Claude Code's Bash tool.

### Public developer commands (you type these)

| Command | Purpose |
| --- | --- |
| `/esspi-ai-dev:setup` and `/esspi-ai-dev:setup approve <id>` | Discover the project and configure it for ESSPI; approve one exact setup proposal |
| `/esspi-ai-dev:team <N> "<task>" [--feature <n\|title>] [--jira KEY] [--after teamM]` | Start an **independent team** on a task |
| `/esspi-ai-dev:ticket <ticket file> [--id KEY] [--max-teams N] [--target BRANCH]` | Start a **collaborative ticket** (Linux and WSL): lead `T<n>`, analysis, one plan |
| `/esspi-ai-dev:coordinator <team\|T<n>\|all> <verb>` | Status, approvals (`approve\|revise\|reject plan\|revisions\|pr\|conflicts`), `stop`, `resume`, `cancel`, `sync`, `preview`, `history`, `repair completion`, `monitor`, `workspace` (below) |
| `/esspi-ai-dev:monitor enable\|disable\|status\|compact\|detailed` | The Live Workflow Monitor status line |
| `/esspi-ai-dev:review` | Independent review of a team's work |
| VS Code: **ESSPI: Restart ticket lead** | Restart the ticket lead's session with the messaging policy (needs the extension; same as `esspi ticket lead-launch`) |

**Approvals are only recorded when you type them** in your own Claude Code session. `approve plan` and `approve pr` for a ticket are typed with the lead identity, for example `/esspi-ai-dev:coordinator T1 approve plan`. A decision typed where ESSPI cannot show a person typed it (a print-mode run, a script, a sub-agent) is refused with "NOTHING WAS RECORDED".

### Ticket and mailbox commands (`esspi ...`)

Normally run by the ticket lead or a worker session as the skills instruct; you can run the **developer** ones yourself. Every one is checked by the engine for *who is calling* (see "Security model and limitations").

| Command | Who | Purpose and restrictions |
| --- | --- | --- |
| `esspi ticket start <file> [--id KEY] [--max-teams N] [--title T] [--target BRANCH]` | developer (not from a task session) | Claim lead `T<n>`, create its worktree. Linux/WSL only |
| `esspi ticket activate T1` | the ticket's own lead (or developer) | After plan approval: reserve free slots, create worker worktrees, issue delegations, request launches |
| `esspi ticket launch T1 [--manual]` / `esspi ticket resume T1 [team2] [--manual]` | lead or developer | Launch / re-launch worker sessions; `--manual` prints the command instead of asking the extension |
| `esspi ticket lead-launch [T1] [--manual] [--fresh]` | developer only | Restart the ticket lead's session with the messaging policy (never ends a session) |
| `esspi ticket integrate T1 team2` | the ticket's own lead | Fast-forward a handed-off worker into the ticket branch |
| `esspi ticket handoff team2` / `esspi ticket sync-child team2` | that worker's own session | Internal hand-off to the lead (**not** Blueprint's `/complete`); bring the worker's branch up to date |
| `esspi ticket status [T1]` | anyone | Ticket, workers, delegations, launches, messaging level |
| `esspi mail send <team\|T1> --kind K --body "..."` / `inbox` / `ack <id>` / `status` | members of one ticket (status: anyone) | The ticket-scoped mailbox. Not available to independent teams |
| `esspi report T1 [--worker team2] [--json]`, `esspi metrics T1` | anyone | Ticket and worker reports and metrics |
| `esspi cancel T1` (also `stop`, `resume`) | the ticket lead's own session | Cancel the ticket and its workers (work is kept). A plain terminal without a Claude session of the ticket is refused for ticket operations |

### Internal engine commands

The workflow agents run these (`plan-submit`, `verify-record`, `report-prepare`, `advance`, `complete-begin`, `complete-precheck`, `complete-record`, `complete-fail`, `complete-repair`, `publish`, `deps-check`, `deps-prepare`, `sync-complete`, `conflict-propose`, `feedback-route`, `revisions-submit`, `setup-exception`, `conflict-job begin|finish|fail`). They are not public commands: the shell guard and the engine's caller check allow each only to the session or role it belongs to, and they cannot be used to approve anything.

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

Completion, repair and dependency commands (Beta.13). The first three are run by the team's orchestrator; the repair runs only after you type the request shown:

```bash
esspi complete-precheck team1 --token <lease token>   # validate the STAGED completion before the one commit
esspi complete-repair team1 --plan                    # read-only: what a repair would do and whether it is possible
esspi complete-repair team1 [--resume]                # after you type: /esspi-ai-dev:coordinator team1 repair completion
esspi deps-check team1                                # read-only dependency readiness
esspi deps-prepare team1                              # frozen install of what the approved plan listed
esspi report team1 --final                            # the team's current, redacted final report
```

Recovery does not grant approval, publish changes or restore deleted uncommitted work. Do not manually edit coordinator state. An idle **independent-team** session cannot be woken automatically; it processes pending information when resumed or at its next checkpoint (ticket members are woken by the mailbox, see Automatic Ticket Delegation).

## Security model and limitations

**What ESSPI is, and is not.** ESSPI provides **application-level guardrails** around AI tool calls: deterministic checks in the `esspi` engine and in Claude Code hooks. It does **not** provide operating-system isolation. Git worktrees isolate development files, not OS access; project scripts and preview servers run with **your** access; and any code that runs as your operating-system user (a script you run, a compromised dependency, a process an agent manages to start outside the guard) can read and write the same files ESSPI uses (its state, keys, transcripts) and is **outside what these guardrails can stop**. The guards are best-effort safeguards against an AI session acting outside its role, not a sandbox or a security boundary.

**Human approval provenance (Beta.14).** Approvals and privileged requests are recorded by a Claude Code `UserPromptSubmit` hook. Claude Code gives hooks no unforgeable proof that a person typed a message, so ESSPI no longer trusts the hook's input: a decision is recorded only when (1) the hook was started by a real, interactive (not print-mode, not nested, not worker, same-repository) Claude Code session, (2) the typed text is the **latest human-origin entry of that session's transcript** under `~/.claude/projects` (or a folder you list, one absolute path per line, in a `transcript-roots` file in ESSPI's state folder if you keep Claude's configuration elsewhere), and (3) that message has not been used before (replay-protected). Otherwise **nothing is recorded** and ESSPI says so. Approvals stay bound to their session, task, repository, type and the exact approved plan; engine-signed delegation can never satisfy a human gate. Consequences you may notice: the transcript is written asynchronously, so ESSPI waits up to 4 seconds and then refuses (safe, but you retype the decision); the transcript format is internal to Claude Code and a future format change makes approvals fail closed until ESSPI is updated; a decision typed in a print-mode run or a script is refused by design. Benchmark runs (`bench/`) do not use the hook: the harness records its scripted approvals itself in its own throw-away state folder, which has its own approval key.

**Engine-level caller authentication (Beta.14).** Sensitive operations (ticket start, activate, launch, resume, integrate, hand-off, sync-child, mailbox send/inbox/ack, verification and completion records, publishing, plan submission, stop/resume/cancel) no longer rely only on the working directory or the external hook guard: the engine finds the Claude session that owns the calling process, checks it is registered and not stale, that its task is active and that the command matches the task it belongs to, and refuses impersonation (worker to worker, worker to lead, cross-ticket, independent teams on ticket operations) with `CALLER_NOT_AUTHENTICATED` and no change. A developer terminal with no Claude session can still run independent-team operations, as in Beta.13. A session is recognised by its executable (`/proc/<pid>/exe`), not just its name. This is still application-level: it stops an AI session or sub-agent from calling the engine as someone else; it does not stop arbitrary same-user code. On platforms without `/proc` the session proof is skipped and the Beta.13 behaviour applies.

**Known limitations in this developer preview** (full list with severity, mitigation and future work: [proposal section 28.5](docs/BETA14-ATD-PROPOSAL.md)):

- **Same-OS-user code** can still forge a transcript, edit ESSPI's files or plant a program named `claude` outside temporary folders (High, inherent). A stronger, developer-controlled approval channel outside the agent's account or machine (a separate OS user or container for agents, or provider-side protected-branch and PR approvals) is the proposed future work. **Use branch protection and required reviews on your Git host; they are your real boundary.**
- A process started with `setsid` or detached can resemble your terminal to the ancestry checks (Medium; the transcript check still applies).
- Sub-agent roles are told apart by the guard, not the engine (Medium).
- Approvals can fail closed (availability, not safety) when Claude Code's transcript is late, absent or in a different format (Medium).
- Smaller items: one worker can flood the lead's mailbox with escalations; expired launch-request files are not removed; delegations have no anti-rollback counter; `launcher.json` is ownership-checked but not pinned; the parent lock accepts any ancestor of the target as merge provenance (Low).
- **Automatic Ticket Delegation is not live-validated** (see the status note at the top), and **automatic idle wake-up** depends on a Claude Code hook behaviour (`asyncRewake`) proven only in feasibility experiments, not in a production-length run. **Automatic Ticket Delegation currently supports Linux and WSL2 only.**
- Approvals must be typed by the developer and are tied to the approved content. ESSPI never merges PRs. Use branch protection, required reviews, least-privilege credentials and a disposable repository for initial testing. Avoid production secrets and follow company security policies.
- Conflict resolution was live-tested on throwaway repositories only (on Bitbucket, only queue mode was run live; the headless worker was not); the budget cap is checked between turns, so a headless run can end slightly above it, and an idle interactive **independent-team** session cannot be woken (queue mode waits for its next checkpoint; only ticket members have the mailbox wake-up). `claude plugin validate --strict` passes for the marketplace, the plugin, its skills and agents.
- Blueprint's own approval questions are skill instructions, not engine-enforced gates; ESSPI validates the Git result before publishing. Requirements changes after archiving can require manual resolution; a late code or target change can invalidate Blueprint's optional recovery proof. Build-plan parent handling is limited to dotted-number prefixes.
- **Beta.13 and Beta.14 test status.** The Beta.13 completion precheck, repair, parallel completion, publishing re-checks and dependency readiness, and all of Beta.14, are covered by the automated suite (892 tests at the Beta.14 release, run at test concurrency 1) and TypeScript type checking, using simulated Blueprint output, fake providers, fake Claude sessions and local Git repositories. No real Blueprint `/complete` was run in parallel by two teams and nothing new was exercised against a live GitHub or Bitbucket repository by the maintainers. The target looks during publishing narrow a race window and cannot eliminate it. Use a disposable repository first.
- Abrupt session closure may temporarily leave stale running indicators in a different session; resuming the original session corrects them. Disable the monitor before uninstalling to restore the previous status line.
- Parallel work may reduce elapsed time but increase token usage. Performance and cost savings are not established benchmarks.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `claude plugin marketplace update` fails | SSH key/agent or wrong source: [`docs/BITBUCKET-SETUP.md`](docs/BITBUCKET-SETUP.md) "Marketplace update troubleshooting", [`docs/SSH-SETUP.md`](docs/SSH-SETUP.md) |
| `Permission denied (publickey)` | [`docs/SSH-SETUP.md`](docs/SSH-SETUP.md) section C; load your key in the terminal where you start `claude` |
| "NOTHING WAS RECORDED ... could not prove that you typed this message" | Retype the decision in your own interactive session. If it persists, the reason in the message names the cause (transcript not found or not yet written, folder not trusted: add it to `transcript-roots`) |
| `CALLER_NOT_AUTHENTICATED` | The command was run by a session that may not run it, or from the wrong directory. Run it from the session that owns the task |
| Ticket commands say the platform is unsupported | Collaborative tickets need Linux or WSL2 |
| `LEAD_UNRESTRICTED` on activate | Close the lead session (`/exit`), run **ESSPI: Restart ticket lead** (or the command it prints), then activate again |
| `NO_FREE_SLOTS` | Fewer free numbered team slots than the split needs: finish or cancel an independent team, or lower the split |
| No terminals open for workers | Extension not installed/trusted/activated: `node extensions/esspi-launcher/scripts/smoke.mjs`; or use `esspi ticket launch T1 --manual` |
| GitHub or Bitbucket authentication | [`docs/GITHUB-SETUP.md`](docs/GITHUB-SETUP.md), [`docs/BITBUCKET-SETUP.md`](docs/BITBUCKET-SETUP.md) |

## Development

For plugin contributors:

```bash
npm install
npm test                 # the whole suite; the maintainers run it with --test-concurrency=1
npm run check:types
npm run validate         # strict plugin validation + portability checks
```

Run the checks before releasing a new version. The VS Code extension builds with `node extensions/esspi-launcher/scripts/build-vsix.mjs` (no dependencies). Further documentation: [Architecture](docs/ARCHITECTURE.md) · [Security review](docs/SECURITY-REVIEW.md) · [Beta.14 design and implementation record](docs/BETA14-ATD-PROPOSAL.md) · [Beta.14 manual testing](docs/BETA14-MANUAL-TESTING.md) · [Live-validation plan (reference)](docs/BETA14-LIVE-VALIDATION-PLAN.md) · [Publishing checklist](docs/PUBLISHING.md) · [Changelog](CHANGELOG.md)
