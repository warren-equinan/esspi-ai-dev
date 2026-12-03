# ESSPI AI-Dev

**Spec-driven development with Claude Code and AI Blueprint.**

`0.1.0-beta.1` · Private Beta · GitHub

ESSPI AI-Dev is a Claude Code plugin that coordinates AI development teams using [AI Blueprint](https://ai-blueprint.dev). It manages the development process, from feature planning and developer approval to implementation, verification, local preview and pull request creation.

It automates the **workflow**, not the decision to develop or publish unapproved code.

> AI Blueprint defines how a feature is developed. ESSPI AI-Dev coordinates who performs the work, when it runs and which approvals are required. ESSPI does not automatically merge pull requests.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Installation and setup](#installation-and-setup)
- [Quick start](#quick-start)
- [Command reference](#command-reference)
- [Security and sandbox setup](#security-and-sandbox-setup)
- [Update and uninstall](#update-and-uninstall)
- [Beta limitations](#beta-limitations)
- [Development and documentation](#development-and-documentation)

## Features

| Feature | What it means for developers |
| --- | --- |
| Spec-driven development | Plan and approve the feature before implementation. Reuse AI Blueprint specifications and development practices. |
| Parallel teams | Run independent features in separate Claude sessions, branches and Git worktrees. |
| Developer approval gates | Approve plans, substantive revisions, conflict resolutions and PR creation. Merge manually in GitHub. |
| Independent verification | Review implementation against the approved specification and run validation before publishing. |
| GitHub integration | Track pull requests, detect merges and synchronize eligible branches safely. |
| Local preview | Inspect verified features on separate local ports without switching branches. |
| VS Code workspace | Optionally view the main project and team worktrees in one multi-root workspace. |
| Recovery | Inspect worktree health, recover committed work and restore archived runtime files. |
| Metrics | Inspect actual task time, revision cycles, agent calls and available token totals. |

### Optimization benefits

ESSPI is designed to reduce manual workflow management, repeated context, unnecessary model calls and branch-switching overhead. Predictable operations such as status tracking, approval validation, Git synchronization and workspace management use deterministic code rather than model reasoning.

Parallel development may reduce elapsed time, but can increase total model usage. No real benchmark has been run yet; token, cost and time savings are **not measured claims**. See the [benchmark harness](bench/README.md).

## How it works

```mermaid
flowchart TD
    A[Assign feature to a team] --> B[Create isolated branch and worktree]
    B --> C[AI Blueprint feature specification and plan]
    C --> D{Developer Plan Approval}
    D -->|Revise| C
    D -->|Approve| E[Implement using TDD]
    E --> F[Independent verification]
    F --> G{Substantive revisions needed?}
    G -->|Yes| H[Developer Revision Approval]
    H -->|Approved fixes| E
    G -->|No| I[Sync target branch and reverify if changed]
    I --> J[Optional local preview and developer QA]
    J --> K{PR Creation Approval}
    K -->|Request changes| H
    K -->|Approve| L[Push approved branch and open GitHub PR]
    L --> M[GitHub CI and human review]
    M --> N[Human approval and manual merge]
    N --> O[Monitor merge and synchronize eligible teams]
    D -->|Reject| P[Stop safely]
    K -->|Reject| P
```

**PR Creation Approval is not Merge Approval.** The `approve pr` command only authorizes publishing the approved branch and opening a pull request. A human reviews and merges the PR in GitHub.

### Parallel development example

```text
                    Shared Main Coordinator
                   /                       \
          Team 1 /                         \ Team 2
         Claude session 1               Claude session 2
         Header worktree                Footer worktree
         Own spec and approvals         Own spec and approvals
         Own preview port               Own preview port
                   \                       /
                    Human-merged GitHub PRs
```

Each team has its own checked-out source files and runtime directory. The coordinator manages shared state and team ownership. Git worktrees separate development changes; operating-system sandboxing is a separate security layer.

## Installation and setup

### 1. Prerequisites

- Access to this private GitHub repository and your own GitHub credentials.
- Claude Code **2.1.335+**.
- Node.js **22.18+** and Git **2.38+**.
- GitHub CLI (`gh`). GitHub is the only supported remote publishing provider in this Beta.
- Linux or WSL2 with the [required Beta sandbox](#security-and-sandbox-setup) ready before starting teams, publishing or previewing. Ubuntu 24.04 on WSL2 is the tested environment.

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

### 3. Configure your development environment

The private Beta requires a ready sandbox by default. This is a one-time environment configuration, not something to install for every team. Follow the [security setup](#security-and-sandbox-setup) before starting a feature. Project-specific policies may still need to be configured.

### 4. Set up your project

Open your existing project in VS Code or a terminal and start Claude Code there. Run the following yourself:

```text
/esspi-ai-dev:setup
```

Setup performs read-only discovery first, checks AI Blueprint and GitHub readiness, and applies only approved changes. Run it once per project; it is safe to run again when checking readiness.

## Quick start

### 1. Assign a feature

In VS Code Terminal 1, inside Claude Code:

```text
/esspi-ai-dev:team 1 "Develop the header"
```

ESSPI claims the team, creates a branch and worktree, and prepares the feature plan.

### 2. Approve the plan

Review the specification and acceptance criteria. When satisfied:

```text
/esspi-ai-dev:coordinator team1 approve plan
```

Implementation and independent verification proceed through the team's workflow. Substantive revisions require developer approval when needed.

### 3. Start another independent feature (optional)

In VS Code Terminal 2, start a separate Claude session in the same project and assign:

```text
/esspi-ai-dev:team 2 "Develop the footer"
```

Team 2 has its own plan, branch, worktree and approvals. One team can continue while another waits for approval, provided there is no blocking dependency.

### 4. Check progress and preview

```text
/esspi-ai-dev:coordinator all status
/esspi-ai-dev:coordinator team1 report
```

When Team 1 has verified code, optionally start a local preview:

```text
/esspi-ai-dev:coordinator team1 preview
```

Open the localhost URL returned by ESSPI. Review the changes and request revisions if necessary.

### 5. Approve PR creation

```text
/esspi-ai-dev:coordinator team1 approve pr
```

This authorizes the push and PR creation only. For this Beta, first exercise publishing on a disposable private repository; real GitHub publishing was not validated in the supplied release report.

### 6. Review and merge in GitHub

Review CI and required approvals, then manually merge the PR in GitHub. ESSPI monitors merge status and can synchronize remaining eligible teams.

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

### Approvals and revisions

```text
/esspi-ai-dev:coordinator team1 approve plan
/esspi-ai-dev:coordinator team1 approve revisions
/esspi-ai-dev:coordinator team1 approve conflicts
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:coordinator team1 reject pr
```

| Approval target | Meaning |
| --- | --- |
| `plan` | Authorize implementation of the approved specification. |
| `revisions` | Authorize substantive proposed fixes, when required. |
| `conflicts` | Authorize proposed substantive conflict resolutions, when required. |
| `pr` | Authorize pushing the approved code and creating or updating its PR. |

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

Git synchronization is different from workspace synchronization. Work should be preserved at safe checkpoints, and changed code must be reverified as required.

### Local preview

```text
/esspi-ai-dev:coordinator team1 preview
/esspi-ai-dev:coordinator team1 preview status
/esspi-ai-dev:coordinator team1 preview stop
```

Supported preview frameworks: Next.js and Vite. ESSPI allocates a free localhost port for each preview. Preview is optional and is not an additional approval gate. The developer authorizes starting the preview, which runs outside the sandbox.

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

## Security and sandbox setup

The sandbox is not a separate AI agent or development framework. It is an OS-level security layer used to restrict shell commands and subprocesses that run during development. Git worktrees alone do not prevent cross-team filesystem access or credential exposure.

**Current Beta policy:** sandbox required by default. ESSPI refuses to start teams, publish or preview when the required sandbox is not ready. Installation itself does not require running a team. ESSPI does not automatically install system packages or change Claude settings.

<details>
<summary>Configure the sandbox on Linux / WSL2 (required by default)</summary>

### 1. Check and install prerequisites

From a terminal, once the ESSPI CLI is available:

```bash
esspi sandbox-check
```

On Ubuntu/Debian or WSL2, if approved by your organization and the packages are missing:

```bash
sudo apt-get install bubblewrap socat
```

### 2. Review the settings for your environment

```bash
esspi sandbox-check --settings
esspi permissions
```

Review the generated policy and merge it into the applicable Claude Code settings file (`~/.claude/settings.json` or the project's `.claude/settings.json`). Preserve existing settings and company policy.

The tested configuration uses `failIfUnavailable: true` and `allowUnsandboxedCommands: false`, restricts filesystem and network access, allows local dev-server binding, and excludes `esspi *` so trusted coordinator operations can reach shared state and GitHub. The excluded commands and authorized preview server run outside the sandbox; this is an important limitation, not full isolation.

Use a writable temporary npm cache in the sandbox, with `TMPDIR` set:

```bash
export npm_config_cache="$TMPDIR/npm-cache"
```

### 3. Verify readiness

```bash
esspi sandbox-check
```

Expected result: `RESULT: READY`. If it is not ready, resolve the reported prerequisites before starting a team. Do not silently run without the required sandbox.

</details>

<details>
<summary>Additional security controls and policy details</summary>

The developer can explicitly change the project sandbox policy using `sandbox require` or `sandbox optional` via the coordinator. Optional mode is an opt-out from the Beta's OS-level protection, not an equivalent secure configuration. It is not the recommended mode for company repositories or projects containing credentials. Agents cannot opt out on their own.

An additional Claude Code setting, `permissions.blockWritesOutsideWorkingDirectories`, can restrict Write, Edit and NotebookEdit tools. It does not cover Bash writes. ESSPI does not enable this setting automatically. Team run files live at `<worktree>/.esspi/run`, so this setting does not require granting access to an additional runtime directory.

Privileged operations such as starting previews, opening/enabling/disabling the workspace, changing sandbox policy and applying setup require a developer-typed request on the first line of a message. The signed request is single-use and limited to the requested action, team and flags; it expires after 10 minutes (60 minutes for setup).

ESSPI guards and hooks are not complete security boundaries. Use GitHub branch protection, required reviews and least-privilege credentials. Review the trusted coordinator and preview execution boundary before wider deployment.

- [Security review](docs/SECURITY-REVIEW.md)
- [Sandbox test results](docs/SANDBOX-TEST.md)
- [Excluded command review](docs/EXCLUDED-COMMANDS.md)

</details>

## Update and uninstall

### Update the plugin

Inside Claude Code:

```text
/plugin marketplace update esspi-marketplace
/plugin update esspi-ai-dev@esspi-marketplace
```

Restart Claude Code to apply the update. Releases require a version bump in the plugin manifest. Task state, approvals and logs are stored outside the plugin in `~/.esspi-ai-dev/`. For private marketplaces, use your own credentials; the supplied release README notes that background auto-update may require `GITHUB_TOKEN` or `GH_TOKEN`. Manual updates avoid that additional requirement.

### Uninstall

First finish or cancel active teams and stop previews. If you want to remove local worktrees or state, follow the cleanup steps below **before** uninstalling.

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

The supplied release report records the following limits:

- Actual PR publishing against GitHub has not yet been tested; the publishing path was tested with a fake provider and stub `gh`.
- Authenticated Storyblok operations have not been tested.
- Native Windows and macOS have not been validated. Ubuntu 24.04 on WSL2 is the tested environment.
- Excluded ESSPI commands and authorized preview processes run outside the sandbox.
- Live agent/skill behavior is not fully verified, and there are no real cost or token benchmark results.
- GitHub is the only supported remote publishing host; unsupported hosts may still perform local work but cannot publish remotely through ESSPI.

See [release readiness](docs/RELEASE-READINESS.md) and [publishing notes](docs/PUBLISHING.md) for blockers. Use a disposable private test project first and follow organization security policies. This is a Beta, not a production security certification.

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

Development dependencies are for tooling only. The supplied release report records 175 tests with none skipped or TODO, using local Git repositories, a fake provider and a stub GitHub CLI. Run the checks again before each release.

### Technical documentation

| Document | Description |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | System design and responsibilities |
| [Release readiness](docs/RELEASE-READINESS.md) | Release checks and open blockers |
| [Publishing](docs/PUBLISHING.md) | Distribution and live-validation checklist |
| [Security review](docs/SECURITY-REVIEW.md) | Security findings and controls |
| [Sandbox tests](docs/SANDBOX-TEST.md) | OS-level isolation and compatibility results |
| [Excluded commands](docs/EXCLUDED-COMMANDS.md) | Privileged execution boundary |
| [Phase 0](docs/PHASE0.md) | Initial technical findings |
| [Benchmarks](bench/README.md) | Measurement tooling and methodology |
| [Changelog](CHANGELOG.md) | Release history |

The benchmark harness is development tooling, not part of the installed plugin. Release version: `0.1.0-beta.1`. Confirm the current repository publication status and manifest version before distribution.
