# Beta.14 manual testing guide (developer preview)

> **Historical document: it describes Beta.14.** Beta.15 removes the ESSPI mailbox (`esspi mail ...`), its wake-up and the messaging restrictions, drops *ESSPI: Restart ticket lead* and `esspi ticket lead-launch`, and installs the VS Code launcher (0.3.0) from `/esspi-ai-dev:setup`. The mailbox, wake-up, restricted-lead and `0.2.0` VSIX steps below do **not** apply to Beta.15. See [MIGRATION-BETA15.md](MIGRATION-BETA15.md) and the current checklist, [BETA15-MANUAL-TESTING.md](BETA15-MANUAL-TESTING.md).

Beta.14 was released **without automated live validation**: the 892-test offline and simulated suite passed, and the earlier feasibility experiments proved the mechanisms (VS Code extension activation and terminal launching, interactive `--session-id` sessions, repository-trust inheritance, hook-based wake-up), but **no complete collaborative ticket has been run with a live model by the maintainers.** This guide is what you do to validate it yourself. Nothing here runs automatically. Every step is yours, in your own terminal and Claude Code sessions; every model turn costs tokens on your account.

Scope reminders: **Automatic Ticket Delegation supports Linux and WSL2 only.** Independent teams are the Beta.13 workflow and need neither the VS Code extension nor the mailbox. Use a **disposable project and a throwaway repository** (not your real work), and expect problems; report what you see with the exact message. The command-level reference plan (stages, costs) is [`BETA14-LIVE-VALIDATION-PLAN.md`](BETA14-LIVE-VALIDATION-PLAN.md). Token use is not capped by ESSPI (it cannot stop a model turn); watch Claude Code's own usage display between steps and stop when you want to.

## 0. Install or update (your terminal)

```bash
claude plugin marketplace list                          # confirm the esspi-marketplace source (Bitbucket or GitHub)
claude plugin marketplace update esspi-marketplace
claude plugin update esspi-ai-dev@esspi-marketplace
claude plugin list                                      # must show esspi-ai-dev 0.1.0-beta.14
```
Quit every running Claude Code session and start a new one (the update applies after a restart). Fresh install and troubleshooting: the README ([section 5](../README.md#3-install-esspi-ai-dev) and [section 12](../README.md#updating-esspi)), [`BITBUCKET-SETUP.md`](BITBUCKET-SETUP.md), [`GITHUB-SETUP.md`](GITHUB-SETUP.md).

**VS Code companion extension** (needed only for automatic terminal launching; VS Code on Windows must use **Remote-WSL**, with the extension installed *in WSL*):
```bash
sha256sum esspi-launcher-0.2.0.vsix                     # compare with the checksum in the release notes
code --install-extension '/path/to/esspi-launcher-0.2.0.vsix'    # add --force to reinstall the same version
```
Then *Developer: Reload Window* and open your **trusted** workspace folder. Check it with `node extensions/esspi-launcher/scripts/smoke.mjs` from a clone of the repository (no model calls; it reports `PASS`, `FAIL` or `SKIP` per check and never starts Claude). Without the extension every ticket still works: `esspi ticket launch T1 --manual` prints the command for each session and you open the terminals yourself.

## 1. Prepare a project
1. A small Git project (a few files and a test command), with a remote you may push scratch PRs to.
2. Start Claude Code from a terminal where your SSH agent is loaded (`ssh-add -l` lists your key) and run `/esspi-ai-dev:setup`; approve the setup PR if one is proposed, merge it, then rerun until READY.
3. Note where ESSPI keeps state: `esspi paths`.

## 2. Independent teams (the Beta.13 workflow)
| Test | Do | Expected |
|---|---|---|
| Team 1 | `/esspi-ai-dev:team 1 "Add a /health endpoint"` then `/esspi-ai-dev:coordinator team1 approve plan` | its own branch and worktree; plan approval gate; development, independent verification, preview, report |
| Several teams | In a second terminal: `/esspi-ai-dev:team 2 "Add a footer"`; third terminal for team 3 | each team has its own branch, worktree and preview port; `/esspi-ai-dev:coordinator all status` lists them |
| Finish one | `/esspi-ai-dev:coordinator team1 approve pr` | Blueprint's `/complete` runs once for team 1, then ONE PR for team 1; ESSPI never merges |

## 3. Tickets
A ticket is any Markdown file up to 1 MB; the ticket id comes from `--id`, a Jira-style key in the file name or the first key in the text (`ABC-123`), and the title from its first line. Sample file `ABC-101.md`:
```markdown
# ABC-101 Add a health endpoint and a status page

## Requirements
- `GET /health` returns `{"status":"ok"}` with HTTP 200 (API).
- A page `/status` shows that status using the endpoint (UI).

## Acceptance criteria
- C1: a unit test covers `/health`.
- C2: the status page renders "ok" and has a test.
```
Pick tickets of the right size: a clearly two-slice ticket for the collaborative test, a one-slice ticket for the fallback.

| Test | Do | Expected |
|---|---|---|
| **Single-worker ticket** | `/esspi-ai-dev:ticket ABC-100.md` (a ticket with one small slice) | the lead `T1` decides "one worker", writes ONE plan; after `/esspi-ai-dev:coordinator T1 approve plan` it works as an ordinary team (no workers, no extra terminals), one `/complete`, one PR |
| **Collaborative ticket, two workers** | `/esspi-ai-dev:ticket ABC-101.md --max-teams 2` | the lead analyses, proposes a split (owned paths, dependencies), and shows one plan with the split and its hash; **one** `approve plan` (typed by you) authorizes the workers |
| **Three workers** | a ticket with three independent slices, default limit (`ticket.maxTeams` is 3), then with `--max-teams 2` | the split never exceeds the limit; `--max-teams` only lowers it |
| **Automatic terminal launching** | after approval the lead runs `esspi ticket activate T1` | with the extension, one interactive terminal per ready worker opens in that worker's worktree (`claude --session-id <id> ...`); without it, `esspi ticket launch T1 --manual` prints the commands. A worker waiting for a dependency starts when it is integrated |
| **Repository trust** | the first worker terminal | worktrees inherit the repository's trust; if Claude Code asks for trust again, say so in your notes (feasibility experiments showed inheritance, production use is unverified) |
| **Workers' work** | watch each worker | implements only its owned paths; verification by a separate agent; `esspi ticket handoff teamN` (this is **not** Blueprint's `/complete`); no worker pushes or opens a PR |
| **Scope enforcement** | ask a worker to edit another worker's file | refused by ESSPI's guard; the worker sends the lead a `contract`/`blocker` message |
| **Integration** | the lead runs `esspi ticket integrate T1 team2` in plan order | fast-forward only into the ticket branch; if the branch moved: `NEEDS_SYNC` and the worker runs `esspi ticket sync-child team2` |
| **Integrated verification, preview, PR** | after every worker is `INTEGRATED` | one verification of the whole ticket, one preview, one final report, `/esspi-ai-dev:coordinator T1 approve pr` typed by you, then **one** Blueprint `/complete` and **one** PR for the ticket |
| **Reports and metrics** | `esspi report T1`, `esspi report T1 --worker team2`, `esspi metrics T1` | ticket-level and worker-level figures from ESSPI's records and Git; tokens shown only when measured |

## 4. Mixed mode (independent and collaborative at the same time)
1. Start an independent team: `/esspi-ai-dev:team 1 "Fix the header"` (occupies slot 1).
2. In another terminal start `/esspi-ai-dev:ticket ABC-101.md --max-teams 2`. The lead is `T1` (a separate identity from team 1) and its workers are allocated to the **free** numbered slots (2 and 3), never to team 1's.
3. Expect: `/esspi-ai-dev:coordinator all status` shows team 1, lead T1 and workers team2, team3; team 1 finishes with its own `/complete` and PR while the ticket produces its own; neither affects the other's worktrees, branches or approvals. If fewer free slots exist than the split needs, `esspi ticket activate` refuses with `NO_FREE_SLOTS` and changes nothing.
4. Optional: set `"maxActiveTeams": 3` in the developer-only `config.json` (see [ADVANCED-CONFIGURATION.md](ADVANCED-CONFIGURATION.md)) to cap the teams working at once across independent and ticket work.

## 5. Mailbox, wake-up and messaging restrictions
| Test | Do | Expected |
|---|---|---|
| Inter-team message | worker: `esspi mail send T1 --kind blocker --body "need the Health type"`; lead: `esspi mail inbox`, `esspi mail ack <id>` | delivered once, shown in the lead's session and `esspi mail status`; ticket members only |
| Automatic idle wake-up | let the lead sit idle, then send a `blocker` | the idle session wakes at most once per `mailbox.wakeIntervalSeconds` (300 s) and at most `mailbox.maxWakesPerSession` (6) times; routine `status`/`progress` messages never wake it; after the limit, mail waits and is delivered at the next interaction. Wake-up depends on a Claude Code hook behaviour (`asyncRewake`) proven only in feasibility tests: report if it does not wake |
| Native messaging restrictions | in a ticket session ask for `SendMessage` or `ListAgents` | refused (Claude Code's session-only deny rule from ESSPI's launch; ESSPI's guard is a second layer); `esspi ticket status` shows the messaging level. Sub-agents: ask the lead to start a sub-agent that tries `SendMessage` and report the result |
| Restricted lead restart | if `esspi ticket activate` says `LEAD_UNRESTRICTED`: `/exit`, then *ESSPI: Restart ticket lead* (or the printed `esspi ticket lead-launch T1` command) | the same conversation resumes with the policy; no second plan approval. Record whether the session id stayed the same (`identity: preserved` or `changed`) |
| Approval provenance | type `/esspi-ai-dev:coordinator T1 approve plan` when nothing is waiting, then again | the first reaches the engine and is judged on state; the second is ignored as a replay. If you see "NOTHING WAS RECORDED ... could not prove", note the exact reason: it means Claude Code's transcript was not readable in time or its format differs (approvals fail closed) |

## 6. Live Monitor, resume and recovery
- **Live Monitor:** the lead's status line shows the ticket (workers, states, unread mail); a worker's shows its slice. `/esspi-ai-dev:monitor status` shows the monitor mode.
- **Resume a worker:** close a worker terminal (`/exit`), then `esspi ticket resume T1 team2` (or launch it again from the VS Code command); it resumes in its worktree with its delegation, no re-planning.
- **Lead resume:** `esspi ticket status T1`, `esspi ticket lead-launch T1` (refused while the lead is running).
- **Cancel:** ask the lead (in its session) to run `esspi cancel T1`; it cancels the workers too and keeps their branches and work. (Engine caller checks refuse ticket operations from a plain terminal that has no Claude session of the ticket.)
- **State folder problems:** `esspi doctor team2` and `esspi recover team2 --dry-run` (a worker is an ordinary numbered team to these commands).

## 7. What to report
For each failure: the command or step, the exact message, `esspi ticket status T1`, `esspi ticket messaging` (Beta.14: `esspi mail status`), and the relevant lines of the Live Monitor. Do not paste tokens, passwords or private keys. Known limitations are in the [SECURITY-MODEL.md](SECURITY-MODEL.md) and the README ([section 14](../README.md#platform-support)) and the CHANGELOG.
