# Advanced: full command reference

> The beginner command list is in the [README](../README.md) ("Available commands"). This page keeps everything else: ticket terminal commands, internal engine commands, conflict jobs, recovery and completion commands.
>
> **Where `esspi ...` commands run.** The `esspi` command is on the PATH **inside Claude Code sessions** while the plugin is enabled (it is the plugin's `bin/esspi`). A normal terminal does not have it. The agents run these commands for you. To run one yourself, ask Claude Code to run it for you in your session. As an alternative, in a normal terminal call the plugin's file by its full path: `~/.claude/plugins/cache/esspi-marketplace/esspi-ai-dev/<version>/bin/esspi` (this needs Node.js 22.18 or newer). Some commands refuse to run unless they come from the session that owns the task; that is by design.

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

**Approvals are only recorded when you type them** in your own Claude Code session. `approve plan` and `approve pr` for a ticket are typed with the lead identity, for example `/esspi-ai-dev:coordinator T1 approve plan`. A decision typed where ESSPI cannot show a person typed it (a print-mode run, a script, a sub-agent) is refused with "NOTHING WAS RECORDED".

### Ticket commands (`esspi ...`)

Normally run by the ticket lead or a worker session as the skills instruct; you can run the **developer** ones yourself. Every one is checked by the engine for *who is calling* (see the [security model](SECURITY-MODEL.md)).

| Command | Who | Purpose and restrictions |
| --- | --- | --- |
| `esspi ticket start <file> [--id KEY] [--max-teams N] [--title T] [--target BRANCH]` | developer (not from a task session) | Claim lead `T<n>`, create its worktree. Linux/WSL only |
| `esspi ticket activate T1` | the ticket's own lead (or developer) | After plan approval: reserve free slots, create worker worktrees, issue delegations, request launches |
| `esspi ticket launch T1 [--manual]` / `esspi ticket resume T1 [team2] [--manual]` | lead or developer | Launch / re-launch worker sessions; `--manual` prints the command instead of asking the extension |
| `esspi ticket messaging` | anyone | Read-only: what ESSPI can tell about Claude Code's native messaging here (version, settings). Never a delivery test |
| `esspi ticket messaging-record [--note TEXT]` | developer only | Records **your** note that you saw a message arrive between two sessions. A note, not a test: it grants nothing |
| `esspi ticket migrate-beta15` | developer only (every Beta.14 session closed) | Move unfinished Beta.14 ticket data to schema 3 with a byte-exact backup; un-pauses workers Beta.14 had paused for its messaging policy |
| `esspi ticket integrate T1 team2` | the ticket's own lead | Fast-forward a handed-off worker into the ticket branch. Since Beta.17 the engine does this itself when a worker hands off (`ticket.autoIntegrate`); the manual command stays available and runs the same checks |
| `esspi ticket capacity [T1] [--json]` | anyone (read-only) | Beta.17. The worker limit (`ticket.maxTeams`, default 6, up to 8), the slots occupied by independent teams and other tickets, and how many workers a plan may use now |
| `esspi ticket cleanup [T1] [--json]` | anyone (it runs one cleanup pass, the same deterministic pass the monitor runs) | Beta.17. A finished ticket's cleanup in words: final summary, retired views, and each worker terminal (`CLOSED`, `GONE`, `MANUAL`, `KEPT`, `LEFT_OPEN`, `NOT_OURS`) with its reason. Also finishes an interrupted cleanup |
| `esspi ticket handoff team2` / `esspi ticket sync-child team2` | that worker's own session | Internal hand-off to the lead (**not** Blueprint's `/complete`); bring the worker's branch up to date (done by the engine after a hand-off since Beta.17; a worker that is still working runs it itself) |
| `esspi ticket status [T1]` | anyone | Ticket, workers, delegations, launches, messaging availability |
| `esspi report T1 [--worker team2] [--json]`, `esspi metrics T1` | anyone | Ticket and worker reports and metrics |
| `esspi cancel T1` (also `stop`, `resume`) | the ticket lead's own session | Cancel the ticket and its workers (work is kept). A plain terminal without a Claude session of the ticket is refused for ticket operations |

**Removed in Beta.15:** `esspi mail send|inbox|ack|status` (the command now only explains that the mailbox was removed and points to `ListAgents` / `SendMessage`), `esspi ticket lead-launch`, and the VS Code command *ESSPI: Restart ticket lead*. See the [migration guide](MIGRATION-BETA15.md).

**Launcher-only commands (Beta.17, protocol close1).** `esspi ticket close-spec --request <id>`, `esspi ticket close-check --request <id>` and `esspi ticket close-report --request <id> --result closed|not-found|left-open [--reason <code>]` (next to Beta.15's `launch-spec` / `launch-report`) are run **only by the VS Code launcher extension**, a program outside every task's worktree. A Claude Code session, bound or not, is refused by the engine and by the shell guard, and a request is single-use, expiring and bound to a nonce only the engine and the launcher's inbox hold. You never type them.

### Setup and launcher commands

| Command | Who | Purpose |
| --- | --- | --- |
| `esspi setup-check` | anyone (read-only) | Readiness, the one setup proposal and the **ESSPI Launcher** section (bundled package, installed version, installed vs activated, the exact approval line) |
| `esspi setup-check --json` | anyone | The same, machine-readable, including a `launcher` object |
| `esspi setup-check --apply` | the developer, after typing `/esspi-ai-dev:setup` | Save the repository metadata and set up the monitor; installs or updates the launcher only if the typed request named the exact package (`/esspi-ai-dev:setup approve <id>`). No PR, branch or commit for a launcher-only change |
| `esspi setup-check --without-launcher` / `--with-launcher` | developer only | Decline / allow the launcher offer (kept in ESSPI's state folder; never both) |
| `esspi pending` | anyone | What waits for you: **Awaiting Developer Approval**, with the reason and the exact commands |

If automatic installation fails, ESSPI changes nothing else; install the bundled `launcher/esspi-launcher-<version>.vsix` yourself (see the [launcher README](../extensions/esspi-launcher/README.md)) or use `esspi ticket launch T1 --manual`.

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

Recovery does not grant approval, publish changes or restore deleted uncommitted work. Do not manually edit coordinator state. An idle **independent-team** session cannot be woken automatically; it processes pending information when resumed or at its next checkpoint (Beta.15 has no ESSPI wake-up for ticket members either: they use Claude Code's native messaging, which does not wake an idle session).
