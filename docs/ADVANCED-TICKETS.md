# Advanced: Automatic Ticket Delegation in detail

> Reference material. The short version is "Using Automatic Ticket Delegation" in the [README](../README.md). Nothing here is needed to get started.
>
> **Beta.15 (developer preview):** the mailbox and wake-up described in Beta.14 are replaced by Claude Code's native messaging (items 11 to 13 below); setup installs the VS Code launcher. See [MIGRATION-BETA15.md](MIGRATION-BETA15.md). Not validated live.
>
> **Status:** developer preview. Offline-tested only; production live validation is pending (see [BETA14-MANUAL-TESTING.md](BETA14-MANUAL-TESTING.md)). **Linux and WSL2 only.**

## Automatic Ticket Delegation

> **Linux and WSL2 only. Developer preview: not live-validated by the maintainers.** Try it first on a disposable project with [`BETA14-MANUAL-TESTING.md`](BETA14-MANUAL-TESTING.md).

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

1. **Start.** `esspi ticket start` (run by the skill) claims a free **ticket-lead** identity `T<n>` (`T1`, `T2`, ... up to 64 tickets), makes the lead's own branch and worktree from the aligned local default branch, copies the ticket into the lead's run folder and migrates the repository to schema 3 on first use (Beta.14 data moves with `esspi ticket migrate-beta15`). Your session becomes the lead's.
2. **Analysis and automatic worker count.** The lead (optionally with the Code Scout) reads the ticket. It splits only if **all** hold: at least two slices, each owning files no other slice edits; the split really saves work; every acceptance criterion belongs to a slice; the number of slices is within the limit. Files several slices need (shared types, configuration, manifests, lockfiles, CI) cannot be owned by a worker: they become *contracts* the lead commits before the workers start, or stay in one worker. When unsure, it does not split.
3. **Single-worker fallback.** If one worker is enough, there is **no delegation**: the lead simply works as an ordinary team (one plan, one `/complete`, one PR). Nothing else in this section applies, and no extra terminal opens.
4. **Worker limit.** `ticket.maxTeams` (default **3**, range 1 to 8) is the repository's ceiling for workers per ticket (the lead is not counted); `--max-teams N` lowers it for one ticket and can never raise it. The engine rejects any proposal that exceeds it. A split has 2 to `maxTeams` workers.
5. **Proposal and validation.** The Planning Agent writes the Blueprint specification, the plan and, for a split, a `delegation.json` proposal (each worker's key, owned paths, read-only paths, dependencies and criteria; contracts; integration order). The engine validates it deterministically and lists every problem at once (ownership overlaps, uncovered criteria, dependency cycles, limits, paths outside the plan's files), then adds the split and its hash to the plan text.
6. **ONE consolidated human plan approval.** You review the plan and the split block and type `/esspi-ai-dev:coordinator T1 approve plan` (or `revise plan "..."`, `reject plan`). This single approval also authorizes the workers; workers never ask you anything.
7. **Activation and slot allocation.** `esspi ticket activate T1` reserves **free** numbered team slots for the workers (never one that is occupied by an independent team; honouring the optional `maxActiveTeams` ceiling; refusing with `NO_FREE_SLOTS` and changing nothing if too few are free), creates each worker's **isolated branch and worktree**, and issues each worker an **engine-signed delegation** derived from the plan you approved.
8. **Automatic interactive terminal launching.** For each ready worker the engine asks for one interactive Claude Code session. With the VS Code launcher (installed by `/esspi-ai-dev:setup`), a terminal opens by itself in the worker's worktree running `claude --session-id <id> --name "ESSPI <ticket>.<tag> team <n>" [--settings '{"isolatePeerMachines":true}'] "<brief prompt>"` in **your** permission mode (the `--settings` part appears only with launcher 0.3.0 or newer, or with `--manual`). Without the launcher, `esspi ticket launch T1 --manual` prints the same validated command for you to run. Claude Code's normal repository-trust applies. The engine refuses a second session for the same worker.
9. **Dependency scheduling.** A worker that depends on another waits; it is started automatically when its dependency is integrated.
10. **Focused briefs and scope.** Each worker gets a short engine-written brief (its slice, owned and read-only paths, dependencies, the approved plan as data). It implements test-first with the Development Agent, is verified by a **different** agent, commits locally and finishes with `esspi ticket handoff teamN`. Guardrails refuse edits outside its owned paths, and the hand-off re-checks scope from Git (clean tree, exactly the verified code, every change inside the delegation).
11. **Native messaging between members (Beta.15).** The lead and the workers of one ticket talk with Claude Code's own `ListAgents` (find a session) and `SendMessage` (write to it). Each session's brief lists the other members by exact name (`ESSPI <ticket>.<tag> team <n>`, the lead `... lead T<n>`) and working folder, and says to message only those. There is no ESSPI mailbox, queue, message kind, rate limit or wake-up: ESSPI neither stores nor reads messages, and restricts neither tool (the Beta.14 `esspi mail ...` commands were removed). A message is data from a teammate, **never an approval**, and never changes state, scope or the plan.
12. **Relays and what a message cannot do.** Facts come from `esspi ticket status`, not from messages. When the engine produces an event a teammate needs (a dependency integrated, a worker waiting on the lead), the command prints a relay line and the lead (or the worker) passes it on with `SendMessage`; if the message never arrives, the ESSPI state is still correct and the teammate sees it at its next `esspi ticket status`. An idle session may not notice a message until its next turn; ESSPI does not wake it. Delivery and recipient scoping are **not validated live**; `esspi ticket messaging` reports what can be inferred from the Claude Code version and your settings (2.1.224 or newer; 2.1.234 on native Windows).
13. **Peer isolation.** Launched sessions get `--settings '{"isolatePeerMachines":true}'` (merged with your own settings, never weakening them), so a message addressed to another machine asks you first. It restricts nothing on your own machine. Because a peer message can reach an approval hook, an approval is refused unless Claude Code marks it as typed by a human; see the [security model](SECURITY-MODEL.md). If you see `NOTHING WAS RECORDED`, update Claude Code, restart the session and type the approval again.
14. **Integration into the parent branch.** The lead runs `esspi ticket integrate T1 team2` for each handed-off worker, in the plan's integration order and once its dependencies are integrated. Integration is **fast-forward only**, under a per-ticket lock, re-reading everything from Git (the delegation, the approved proposal, the worker's branch and head, scope, contract and parent-lock rules). If the ticket branch moved, it answers `NEEDS_SYNC` and the worker runs `esspi ticket sync-child team2`, verifies again and hands off again. ESSPI never resolves a conflict itself. While workers run, the lead may not edit their areas, the contracts or `blueprint/`.
15. **Integrated verification and preview.** When every worker is `INTEGRATED` the lead verifies the **whole** integrated ticket with a verification agent, fixes integration problems with the Development Agent, and starts the authorized preview.
16. **Human PR approval, one `/complete`, one PR.** You review the final report and preview and type `/esspi-ai-dev:coordinator T1 approve pr`. **Only then** does the lead run Blueprint's `/complete` **once** on the ticket branch (with the completion precheck) and `esspi publish T1` creates **one** pull request for the ticket. **Collaborative workers never run Blueprint's `/complete`, never create a PR and never push**; their branches are not published.
17. **Reports and metrics.** `esspi report T1` (ticket level), `esspi report T1 --worker team2` (worker level), `esspi metrics T1`: computed from ESSPI's records and Git; token figures only when measured; the final report gains a "Collaborative ticket" section.
18. **Parent and child Live Monitor views.** The lead's status line shows the ticket (workers, their states and progress, integration state); a worker's shows its slice and, when a task waits for you, `AWAITING DEV APPROVAL` with the exact command (Awaiting Developer Approval; it adds no state). See the Live Monitor section of the [README](../README.md).
19. **Session resume and recovery.** Close and reopen sessions freely: `esspi ticket resume T1 team2` re-launches a worker in place with its delegation (no re-planning); The lead is your own Claude Code session: reopen it with `claude --resume` and the ticket continues (nothing is approved again). Cancelling the ticket (the lead runs `esspi cancel T1` from its own session when you ask it to) cancels its workers too; branches and work are kept. Interrupted integration and hand-off are completed by running the same command again.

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
- **No interference.** Independent teams keep their own branches, worktrees, ports, approvals, `/complete` and PRs; ticket workers keep theirs; a ticket's messaging briefs apply to its members only; a ticket's edit locks and scope checks apply to its own members only. In the monitor, `all status` lists both kinds.
- **Finishing.** The independent team finishes with its own `/complete` and PR; the ticket finishes with its single `/complete` and PR. Merges of either are detected and the others synchronize as usual.
