# ESSPI AI-Dev

**Spec-driven development with Claude Code and AI Blueprint.**

`0.1.0-beta.5` · Private Beta · GitHub

ESSPI AI-Dev is a Claude Code plugin that coordinates AI development teams using [AI Blueprint](https://ai-blueprint.dev). It manages the development process, from feature planning and developer approval to implementation, verification, local preview and pull request creation.

It automates the **workflow**, not the decision to develop or publish unapproved code.

> AI Blueprint defines how a feature is developed. ESSPI AI-Dev coordinates who performs the work, when it runs and which approvals are required. ESSPI does not automatically merge pull requests.

## Contents

- [Features](#features)
- [How it works](#how-it-works)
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
| Parallel teams | Run independent features in separate Claude sessions, branches and Git worktrees, following AI Blueprint's multiple-developer workflow: one build plan, one reserved feature per team, Blueprint's branch names. |
| Standard pull-request landing | Setup puts AI Blueprint's `git.landing: "pull-request"` on your baseline through one setup PR you approve and merge. Teams cannot start before it is landed. |
| Few, meaningful approvals | You decide at four points only: Plan Approval, Revision Approval (only for substantive changes), PR Creation Approval and the manual merge in GitHub. Everything between is automatic. |
| Independent verification | Review implementation against the approved specification and run validation before publishing. |
| GitHub integration | Track pull requests, detect merges and synchronize eligible branches safely. |
| Automatic local preview | After verification the approved localhost preview starts by itself and its URL arrives with the final report. Each team keeps its own port. |
| Feedback loop | Ask for changes after looking at the preview. Small ones are applied automatically; bigger ones come back for approval. Unlimited cycles. |
| Automatic monitoring | A background monitor tracks CI, reviews and merges, notifies the other teams and synchronizes safe ones, with no slash command needed. |
| VS Code workspace | Optionally view the main project and team worktrees in one multi-root workspace. |
| Recovery | Inspect worktree health, recover committed work and restore archived runtime files. |
| Metrics | Inspect actual task time, revision cycles, agent calls and available token totals. |

### Optimization benefits

ESSPI is designed to reduce manual workflow management, repeated context, unnecessary model calls and branch-switching overhead. Predictable operations such as status tracking, approval validation, Git synchronization and workspace management use deterministic code rather than model reasoning.

Parallel development may reduce elapsed time, but can increase total model usage. No real benchmark has been run yet; token, cost and time savings are **not measured claims**. See the [benchmark harness](bench/README.md).

## How it works

```mermaid
flowchart TD
    A[Assign feature to a team] --> B[Isolated branch and worktree]
    B --> C[AI Blueprint specification, plan and preview command]
    C --> D{{"Developer: Plan Approval"}}
    D -->|Revise| C
    D -->|Approve| E[Automatic: TDD, tests, independent verification, safe sync]
    E --> F{Routine failure?}
    F -->|Lint, format, type, unit| E
    F -->|Substantive finding or conflict| G{{"Developer: Revision Approval"}}
    G -->|Approved| E
    F -->|Passed| H[Automatic: localhost preview, final report]
    H --> I{{"Developer: PR Creation Approval, after looking at the preview"}}
    I -->|Feedback| J{Classify the change}
    J -->|Minor| E
    J -->|Substantive| G
    J -->|Material| C
    I -->|Approve| K[Automatic: push, open GitHub PR, report URL]
    K --> L[GitHub CI and human review, monitored in the background]
    L --> M{{"Developer: manual merge in GitHub"}}
    M --> N[Automatic: detect merge, notify and sync other teams]
    D -->|Reject| P[Stop safely]
    I -->|Reject with no feedback| Q[Pause and ask what to change]
```

**Order after verification.** AI Blueprint's `/complete` runs once, after verification and synchronization (it archives the spec, checks off the build-plan item and commits the work, and stops before landing). Then the required preview starts, and one message carries the URL, the report and the PR request. ESSPI alone pushes and opens the PR; AI Blueprint's own commit and landing questions are not asked a second time. Feedback cycles after that do not run `/complete` again.

**The four human stops** are Plan Approval, Revision Approval (only when a substantive change is needed), PR Creation Approval and the manual merge. There is no separate preview or QA approval: the preview is simply there when you review the final report.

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

Each team has its own checked-out source files and runtime directory. The coordinator manages shared state and team ownership. Git worktrees separate development changes. That is development isolation, not filesystem security: see [Isolation and security](#isolation-and-security).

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

Setup performs read-only discovery first, checks AI Blueprint and GitHub readiness, and applies only approved changes. Run it once per project; it is safe to run again when checking readiness.

**AI Blueprint pull-request landing is the standard.** Team Mode needs AI Blueprint **1.12.0 or later** (tested and recommended: **1.17.0**) with `git.landing: "pull-request"` on the branch every team starts from. Setup detects what is missing and shows a proposal with an id, for example:

```text
Blueprint pull-request landing (Team Mode standard, needs AI Blueprint >= 1.12.0): NOT READY
  baseline origin/main (9c009421): Blueprint 1.9.0, git.landing not set
  Proposed change (needs your approval):
    * Upgrade AI Blueprint 1.9.0 to the pinned 1.17.0 (never @latest) ...
    * Set "git": { "landing": "pull-request" } in blueprint/config.json; every other key is preserved.
    * Do it on a dedicated branch (esspi/setup-blueprint-landing) in its own worktree ... push only that branch and open ONE pull request. Nothing is pushed to origin/main. You merge the PR in GitHub.
  To approve exactly this proposal, type:  /esspi-ai-dev:setup approve 3fa91c20
```

You approve exactly that proposal by typing it yourself:

```text
/esspi-ai-dev:setup approve 3fa91c20
```

ESSPI then makes the change in a separate worktree, pushes only the branch `esspi/setup-blueprint-landing` (never the target branch) and opens one pull request. **You review and merge it.** Teams can start once the merged baseline passes the check; until then `/esspi-ai-dev:team` refuses with `BASELINE_NOT_READY` and says what is missing. An already compatible version is never upgraded. `esspi status` shows "Blueprint landing: READY / NOT READY" (the upgrade step appears only when the installed Blueprint is older than 1.12.0). Existing teams, branches and recovery are never blocked by this check.

## Quick start

### 1. Assign a feature

In VS Code Terminal 1, inside Claude Code:

```text
/esspi-ai-dev:team 1 "Develop the header"
```

ESSPI claims the team, reserves one AI Blueprint build-plan item for it (a second team cannot take the same item; pick one with `--feature <number|title>`), creates Blueprint's own branch name (`feature/<kebab-title>`, no team number) and worktree, and prepares the feature plan. If your local default branch is merely behind the remote, ESSPI fast-forwards it first, because AI Blueprint needs them equal; it refuses, and never resets or overwrites, when that branch has uncommitted changes, unpushed commits or has diverged. The plan includes a **Local preview** block (the exact dev command, how dependencies would be installed and which env files would be copied).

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

After verification you get one message with the **working localhost URL**, the final development report and the PR Creation Approval request. The URL is shown only after the server really answers. Open it and look at the feature. To check progress at any time:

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

The preview starts **automatically** after verification; you do not type a command. It is controlled by Plan Approval:

- the plan shows the exact dev command, how dependencies would be installed and which env files would be copied;
- `approve plan` records a task-scoped authorization for exactly that plan version. It does not authorize anything else;
- the preview is **required** for a project that has a dev command: the final report is refused until it answers for the current code. Automatic starts retry a bounded number of times, then say why they stopped. If you stop it yourself it stays stopped until you type `preview` or resume the team. To skip it for a task, ask for "no preview" at plan time with a reason (shown in the plan). The authorization is revoked when the task is cancelled or completed;
- ESSPI refuses to start it by itself if the dev command changed, dependency files changed outside the plan, or the env files differ from what the plan showed. It then explains why and prints the manual fallback; it never blocks the PR request;
- each team has its own port (a team keeps its port across refreshes when it is free), and the URL is printed only after the server answers;
- the authorization is used only for `preview start teamN --auto`. `--live`, `--install`, `--allow-shared-services` and `--port` still need a request you type.

```text
/esspi-ai-dev:coordinator team1 preview
/esspi-ai-dev:coordinator team1 preview status
/esspi-ai-dev:coordinator team1 preview stop
```

The typed `preview` command remains available for a manual start or for options the plan did not cover. Supported preview frameworks: Next.js and Vite. Automatic preview is on by default (`autoPreview` in the ESSPI config). A preview runs the project's own dev command, which may be code an agent wrote, with your own access: read the plan's preview block and the diff.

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

**A team sent back to planning after AI Blueprint's `/complete`.** `/complete` archives the approved spec under `blueprint/history/` and resets `blueprint/context/current-feature.md`. ESSPI validates that archive against the contract you approved (committed, staged, modified or untracked; features and fixes; only the text before Blueprint's completion annotation counts, and that annotation's byte length and SHA-256 must match the archived spec). An earlier build could return such a team to `PLANNING` ("Fresh Plan Approval needed"). Resume it without a new Plan Approval, without losing work and without editing any state:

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
- `esspi permissions` prints recommended Claude Code deny rules (credentials, ESSPI state, publishing commands). It prints only; you decide what to adopt.

**What ESSPI does not do**

- Shells, Node and Python scripts, project scripts and dev servers run with your own operating-system access. They can read or write outside a worktree, reach the network and use credentials your account can use. The guard cannot see commands that a script builds at runtime.
- A preview runs the project's own dev command, which may be code an agent wrote. Approving a plan authorizes the preview shown in it, so read the Local preview block and the planned files before you approve.
- Same-user signed files and hooks are best-effort protection, not a guarantee against a process that can tamper with local files.

**Claude Code's own sandbox is your choice.** ESSPI never reads, enables, disables or changes it. If you use it, your policy applies to ESSPI's sessions too; allow `esspi *` to reach its state folder (otherwise ESSPI stops with a "state missing" error rather than starting from an empty state) and allow localhost binding for previews.

**Recommended for company use:** GitHub branch protection, required reviews and CI, least-privilege credentials, a disposable test repository for first trials, no production secrets in the project, and your security team's approval before wider rollout. An optional Claude Code setting, `permissions.blockWritesOutsideWorkingDirectories`, restricts the Write, Edit and NotebookEdit tools (not Bash); ESSPI does not enable it, and because run files live in `<worktree>/.esspi/run` it needs no extra directory.

- [Security review](docs/SECURITY-REVIEW.md)
- [Beta.1 sandbox documents](docs/archive/) (historical: the removed Beta.1 sandbox and its findings)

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

Known limits of this release:

- Actual PR publishing against GitHub has not yet been tested; the publishing path was tested with a fake provider and stub `gh`.
- Authenticated Storyblok operations have not been tested.
- Native Windows and macOS have not been validated. Ubuntu 24.04 on WSL2 is the tested environment.
- Beta.3's feedback loop, automatic preview and background monitor and Beta.4's Blueprint landing flow are covered by automated tests (fake provider, stub `gh`, local Git). The real pinned 1.17.0 updater and simultaneous starts were checked in scratch repositories without a model. **Not yet exercised in a live multi-session Claude run:** AI Blueprint 1.17's `/complete` in pull-request mode, whether the model skips Blueprint's commit and landing questions (skill text, not enforceable; ESSPI still denies push, PR creation and merge), a material change after the spec was archived, the post-merge `/complete`, and real GitHub publishing and merge detection.
- Setup runs a pinned `npx create-ai-blueprint@1.17.0` with your access when an upgrade is needed. Review the setup PR before merging it. Other Blueprint versions are untested.
- The monitor cannot wake an idle Claude session: idle teams are notified and (when safe) synchronized, and each orchestrator re-synchronizes at its next checkpoint. `status` says plainly when monitoring is inactive.
- The minor-change classification is the model's, but its bounds (paths, 5 files / 150 lines per cycle, 10 files / 300 lines cumulative, no manifests, config, CI or security-sensitive files) are enforced by ESSPI. They are limits, not a proof that a change is minor.
- ESSPI does not manage an OS sandbox: shells, scripts and authorized previews run with your own access. See [Isolation and security](#isolation-and-security).
- Live agent/skill behavior is not fully verified, and there are no real cost or token benchmark results.
- GitHub is the only supported remote publishing host; unsupported hosts may still perform local work but cannot publish remotely through ESSPI.

See [release readiness](docs/RELEASE-READINESS.md) and [publishing notes](docs/PUBLISHING.md). Use a disposable private test project first and follow organization security policies. This is a Beta, not a production security certification.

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

Development dependencies are for tooling only. The release report records 235 tests with none skipped or TODO, using local Git repositories, a fake provider and a stub GitHub CLI. Run the checks again before each release.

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

The benchmark harness is development tooling, not part of the installed plugin. Release version: `0.1.0-beta.5`. Confirm the current repository publication status and manifest version before distribution.
