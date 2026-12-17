# ESSPI AI-Dev

`0.1.0-beta.13` · Beta · Claude Code

ESSPI AI-Dev is a Claude Code plugin that coordinates AI development teams using AI Blueprint. It supports specification-driven development, independent verification, parallel tasks, local previews and pull requests on **GitHub** and **Bitbucket Cloud** (one plugin, one setup command, the same approval gates).

Each team runs in a separate Claude session with its own Git branch, worktree, specification, approvals and preview port. A shared TypeScript coordinator manages the workflow while developers retain control over approvals and PR merges.

## Key features

- **Automated setup** — Discover the project, install or configure Blueprint, reuse existing standards and verification commands, and prepare one setup PR when required.
- **Spec-driven development** — Refine requirements, approve a technical plan, implement with TDD where applicable, and independently verify the result.
- **Parallel teams** — Work on independent tasks with isolated branches and worktrees, shared coordination and dependency tracking.
- **Safer parallel completion** — Teams run Blueprint's `/complete` at the same time in their own worktrees, with no repository-wide lock. A mandatory precheck validates what Blueprint is about to commit, a stale approval can never publish, and a failed, unpublished completion can be repaired on your typed request. See "Parallel completion" below for what is and is not validated.
- **Developer approvals** — Approve plans, substantive revisions and PR creation. ESSPI never merges pull requests.
- **Automatic local previews** — Review verified changes before publishing. Supported frameworks: Next.js and Vite.
- **GitHub and Bitbucket Cloud integration** — Track PRs and CI every 15 seconds (reviews where the host reports them); detect merges, synchronize eligible teams and handle merge conflicts, including on open PRs. The host is detected from the Git remote; Bitbucket Data Center / Server is recognised and refused, not supported. See "Bitbucket Cloud" below for what is verified.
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

## Installation and setup

### Prerequisites

- Access to the ESSPI AI-Dev marketplace repository on Bitbucket Cloud (`eye-clinic-practice-env/esspi-ai-dev`) and valid Git credentials, preferably an SSH key added under Bitbucket Personal settings, SSH keys. Bitbucket's SSH host is `ssh.bitbucket.org`.
- Claude Code (tested CLI versions include 2.1.335 and 2.1.340).
- Node.js 22.18+ and Git 2.38+.
- For **GitHub** repositories: the authenticated GitHub CLI (`gh`). For **Bitbucket Cloud** repositories: your own Git access (SSH key or credential helper) and a Bitbucket API token in a credential file you create (see "Bitbucket Cloud" below); `gh` is not used.
- Linux or WSL2 (Ubuntu 24.04 on WSL2 tested). Native Windows and macOS are not validated.

GitHub and Bitbucket Cloud are the supported hosting providers in this beta. Bitbucket Data Center / Server is not supported. No plugin build step or additional npm runtime dependencies are required.

### Install

Run in your terminal:

```bash
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

The company distribution repository is Bitbucket Cloud. If you use HTTPS credentials instead of SSH, add the marketplace with `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git`. If you installed ESSPI AI-Dev earlier from GitHub, run `claude plugin marketplace remove esspi-marketplace` first, because both sources use the same marketplace name. The GitHub repository `warren-equinan/esspi-ai-dev` holds an identical copy of the code, tags and releases and stays available as a backup.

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

ESSPI prepares one setup PR in an isolated worktree. Review and merge it on your Git host (GitHub or Bitbucket). The coordinator validates readiness and safely removes the temporary setup resources after confirming the merge.

Existing project instructions and checks are reused. Setup asks only for necessary missing information; no roadmap is required. Missing CI is a warning, while a missing verification command requires configuration or a documented exception. Setup can be repeated safely. Team mode requires a ready committed baseline.

The native live monitor is configured through setup authorization by default, subject to developer preferences and managed policies. Local settings are not committed in the setup PR.

## Bitbucket Cloud

The same plugin, setup command, approval gates, monitoring, history and conflict handling work on Bitbucket Cloud; the host is detected from the repository's selected Git remote. Full guide: [`docs/BITBUCKET-SETUP.md`](docs/BITBUCKET-SETUP.md). The dated test record is in [`docs/BITBUCKET-LIVE-TEST.md`](docs/BITBUCKET-LIVE-TEST.md).

**Two separate credentials**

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

Review CI and required approvals on your Git host, then merge the PR manually. ESSPI detects the merge, updates the task and notifies other teams. Synchronization happens automatically at safe checkpoints. When two teams add different features at the same place in `blueprint/build-plan.md` and nothing else conflicts, ESSPI keeps both entries in ascending ID order without renumbering; any other conflict requires approval.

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

Completion, repair and dependency commands (Beta.13). The first three are run by the team's orchestrator; the repair runs only after you type the request shown:

```bash
esspi complete-precheck team1 --token <lease token>   # validate the STAGED completion before the one commit
esspi complete-repair team1 --plan                    # read-only: what a repair would do and whether it is possible
esspi complete-repair team1 [--resume]                # after you type: /esspi-ai-dev:coordinator team1 repair completion
esspi deps-check team1                                # read-only dependency readiness
esspi deps-prepare team1                              # frozen install of what the approved plan listed
esspi report team1 --final                            # the team's current, redacted final report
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

Restart Claude Code to load the update. Update manually with these commands: whether Claude Code's background auto-update works for a private Bitbucket marketplace is not confirmed. For project- or local-scope installations, use the matching scope. Task state and approvals are stored outside the plugin under `~/.esspi-ai-dev/`.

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
- Conflict resolution was live-tested on throwaway repositories only (on Bitbucket, only queue mode was run live; the headless worker was not); the budget cap is checked between turns, so a headless run can end slightly above it, and an idle interactive Claude session cannot be woken (queue mode waits for its next checkpoint). `claude plugin validate --strict` reports one claude.ai-directory-only warning about the `bin/` folder; Claude Code loads the plugin normally.
- Beta.10 history, and Beta.9 completion and build-plan tests use Blueprint fixtures; live Blueprint/GitHub integration, multi-day and unattended workflows are not fully validated in this source README. Blueprint's own approval questions are skill instructions, not engine-enforced gates. ESSPI validates the Git result before publishing.
- Requirements changes after archiving can require manual resolution; a late code or target change can invalidate Blueprint's optional recovery proof. Build-plan parent handling is limited to dotted-number prefixes.
- Abrupt session closure may temporarily leave stale running indicators in a different session; resuming the original session corrects them. Disable the monitor before uninstalling to restore the previous status line.
- **Beta.13 has not been validated live.** The new completion precheck, repair, parallel-completion and target-change handling, publishing re-checks and dependency readiness are covered by the automated suite (581 tests) and type checking only. No real Blueprint `/complete` was run in parallel by two teams, and nothing new was exercised against a live GitHub or Bitbucket Cloud repository; the tests use simulated Blueprint output, a fake provider and local Git repositories. The target looks during publishing narrow a race window and cannot eliminate it. Use a disposable repository first.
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
