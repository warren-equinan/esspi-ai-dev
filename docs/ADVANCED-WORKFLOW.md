# Advanced: how an independent team works (detail)

> Reference material. The short version is "Using independent team development" in the [README](../README.md). Nothing here is needed to get started.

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


## Live Monitor: details

Detailed mode is the default. The monitor uses local coordinator state, Claude Code hooks and transcripts; it makes no additional AI requests. Missing measurements show `n/a`. It writes one reversible user-level `statusLine` setting with authorization, preserves existing custom status lines and respects managed policies. The disabled preference is retained.

The display relies on Claude Code's terminal status line; a standalone terminal monitor or custom graphical VS Code extension display is not documented as supported in this version. The background PR monitor is a separate feature.

**Ticket views.** For a collaborative ticket the lead's status line shows the **parent view**: the ticket, each worker with its state and progress, integration and verification stages, and which worker is **Awaiting Developer Approval** (compact: `AWAITING DEV APPROVAL`, with the approval's name, the reason and the exact command; a display of an existing wait, not a new state). A worker's status line shows its own **child view** (its slice, delegation state, hand-off). Independent teams keep the view above. These are counts and states from ESSPI's own records; they make no model calls.


## Setup: details

The README explains what to do. These are the rules behind `/esspi-ai-dev:setup`.

Setup checks the committed target branch and proposes only required changes. It installs or reuses AI Blueprint (minimum 1.12.0; recommended 1.17.0), uses the Claude adapter only, runs applicable `/adopt`, `/onboard`, `/overview` and `/ci` steps, and configures `git.landing: "pull-request"`.

If a setup proposal is required, approve the ID shown in the report:

```text
/esspi-ai-dev:setup approve <proposal-id>
```

ESSPI prepares one setup PR in an isolated worktree. Review and merge it on your Git host (GitHub or Bitbucket). The coordinator validates readiness and safely removes the temporary setup resources after confirming the merge.

Existing project instructions and checks are reused. Setup asks only for necessary missing information; no roadmap is required. Missing CI is a warning, while a missing verification command requires configuration or a documented exception. Setup can be repeated safely. Team mode requires a ready committed baseline. The native live monitor is configured through setup authorization by default, subject to developer preferences and managed policies. Local settings are not committed in the setup PR.

## Independent teams and Automatic Ticket Delegation side by side (Beta.17)

```mermaid
flowchart LR
    subgraph A["Independent teams: YOU split the work"]
        direction TB
        a1["/esspi-ai-dev:team 1 task A"] --> a2["Team 1: branch, worktree, plan, approvals"] --> a3["PR A (your merge)"]
        b1["/esspi-ai-dev:team 2 task B"] --> b2["Team 2: branch, worktree, plan, approvals"] --> b3["PR B (your merge)"]
    end
    subgraph B["Automatic Ticket Delegation: ESSPI proposes the split"]
        direction TB
        t1["/esspi-ai-dev:ticket file.md"] --> t2["Lead: ONE plan, ONE approval"] --> t3["Workers in parallel (default max 6, up to 8)"] --> t4["Automatic integration, sync, re-verification"] --> t5["ONE PR (your merge)"] --> t6["Summary, READY FOR NEXT TASK, cleanup"]
    end
```

Both kinds share the numbered team slots (an independent team's slot is never given to a ticket worker) and nothing else. A finished ticket's cleanup (summary, monitor retirement, worker terminal closing) only ever names that ticket's own lead and workers: an independent team's monitor, terminal, branch, worktree and PR are never touched, and a manually opened terminal is never closed.
