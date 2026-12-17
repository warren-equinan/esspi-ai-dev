# Beta.14 final live validation: staged plan and budgets (NOT executed)

**Release status (0.1.0-beta.14): production live validation is PENDING and was intentionally deferred to manual developer testing.** The developer decided to release Beta.14 as a developer preview without the automated stages below; this document is kept as a **reference for manual testing** (the practical, command-level version is [`BETA14-MANUAL-TESTING.md`](BETA14-MANUAL-TESTING.md)). No stage of it was run by the maintainers' tooling, and no paid-model experiment was executed for the release. The "approval", "budget" and "I need from you" wording below is historical.

Status when written: **revised in Phase 9, proposed, awaiting your separate approval.** Nothing in this document has been run. No paid model, headless Claude session, real remote repository or VS Code installation was used to write it, and the Phase 9 work itself spent no model tokens on any of it. The budget of the feasibility experiments (proposal section 14.2, about 286,600 of 300,000 tokens) is exhausted and is **not** authorization for anything here. This revision replaces the single 12M / 15M request of Phase 8: it is split into four stages that each need your go-ahead, the first of which costs nothing.

Terms used throughout: **offline test** = automated test with fakes, no model; **simulated integration test** = the real engine, real Git and a fake `claude`/fake GitHub/fake Bitbucket (tests/e2e-*.test.ts); **live validation** = a real Claude Code session, a real VS Code window and a real model. Only the last kind can show the items below.

## 0. What is already proven, and therefore NOT repeated

| Already shown | By what | Not repeated because |
|---|---|---|
| The whole ticket protocol (delegation validation, signing, scope, parent lock, fast-forward integration, mailbox, completion gates, recovery) | 892 offline and simulated tests, all passing in the last full run (proposal section 28.6) | Needs no model; a live run adds nothing the tests do not show |
| A hand-built VSIX installs and activates in Remote-WSL without a reload, terminals open with `shellPath`/`shellArgs`, an interactive `claude --session-id <uuid>` starts in its worktree and its hooks see that id, repository trust is inherited by worktrees, a plugin `asyncRewake` hook wakes an idle session (about 170 ms) | feasibility experiments E1, E2, L1, L2 with a throwaway probe extension, proposal 14.1 | The MECHANISMS were proven live; Stage A only shows that the production build of the extension works the same way (it costs nothing) |
| A hook's parent is a `sh -c` wrapper and its grandparent is the `claude` process | the same experiments, proposal 14.3 item 2 | Measured for HOOKS in the experiments. For the `esspi` command run by the Bash tool (Phase 9 relies on it) there is one incidental observation, made while developing Phase 9 in the developer's own VS Code session: a process started by the Bash tool had `bash -c` as its parent and the `claude` binary (`.../native-binary/claude`) as its grandparent. That is a single observation, not a test: Stage B2 checks it in a restricted ticket session |
| The launcher's fixed-command protocol, nonce, allow-list, duplicate window | offline (launcher-extension, lead-launch, phase8-security) | The protocol is deterministic code; Stage A shows only that VS Code runs it |
| Provenance logic, transcript parsing (including the slash-command form, taken from a real transcript), replay ledger, caller table | Phase 9 offline tests | Stage B only shows that REAL Claude Code writes the transcript in time and in the shape the offline tests assume (section B1) |

## 1. What cannot be shown offline (the whole reason for a live run)

1. That VS Code accepts and installs the hand-built `.vsix` (Remote-WSL), the extension **activates**, and it opens terminals.
2. That the **installed** plugin (not a `--plugin-dir` copy) is the Beta.14 build in every session.
3. **New in Phase 9, the most important:** that real Claude Code has already written the typed message into its transcript when the approvals hook runs (its documentation says the file is written asynchronously and "may lag"; ESSPI waits up to 4 seconds and then refuses, so a lag longer than that makes approvals fail closed, never succeed wrongly), with `origin.kind: "human"`, and that the `esspi` command run by the Bash tool has the Claude session among its ancestors. If either is false the corresponding check refuses everything, which is safe but blocks the product; this is the release question Stage B answers.
4. That a session restarted with `claude --resume <id> --settings <policy>` keeps its session id and applies the policy; that native `SendMessage` / `ListAgents` are refused, **including in sub-agents**.
5. The Live Monitor with a real parent and children, the real mailbox wake (`asyncRewake`), and Blueprint's real `/complete` on an integrated ticket branch.

## 2. Setup common to every stage (no model cost)

- A **new, tiny, isolated scratch project** (for example a 3-file module with a test runner) in its own folder with its own `ESSPI_STATE_HOME`. Never your real repositories, task records or worktrees.
- Your `~/.claude/settings.json`, permission mode and the installed Beta.13 plugin stay as they are; hashes are recorded before and compared after. The Beta.14 plugin reaches the scratch project through a local marketplace at project/local scope (checked in Stage A; if Claude Code cannot do it without touching your user settings, the run stops and asks you).
- PR target (Stage C): a throwaway private repository on your provider, or the provider's own fake (then the PR step is marked "not live").
- Every session uses the model mix Beta.13 uses today.

## 3. The stages

### Stage A: zero-model (cost: 0 model calls, 0 tokens)

Each item is done without a prompt ever being submitted. Claude Code is only STARTED (its repository-trust dialog and SessionStart hooks run before any prompt); the ticket lead restart opens it with no prompt on purpose.

| # | Check | How | Pass criterion |
|---|---|---|---|
| A1 | VSIX installation | `node extensions/esspi-launcher/scripts/build-vsix.mjs`; `code --install-extension '<vsix>'` in your own terminal; reload window | `node extensions/esspi-launcher/scripts/smoke.mjs` reports `installed` and `installed-files` PASS |
| A2 | Extension activation | open a window with the (trusted) scratch workspace | smoke test: `activated` PASS (heartbeat `launcher-heartbeat.json` under 120 s old); *Output → ESSPI Launcher* shows no error |
| A3 | Engine communication | smoke test | `engine` PASS (the engine refuses an unknown launch request cleanly); `launcher.json` PASS after A5 |
| A4 | Worktree assignment | `esspi ticket start <file>` (engine only, no model) | lead `T1` and its worktree exist; `esspi ticket status` shows them |
| A5 | Terminal creation, session registration, native repository trust | `esspi ticket lead-launch T1` then (or via *ESSPI: Restart ticket lead*) | a terminal opens in the lead's worktree with `claude --session-id/--resume … --settings <policy>` and **no prompt**; you answer the trust dialog; `~/.esspi-ai-dev/<repo>/sessions/<pid>.json` exists |
| A6 | Duplicate-launch prevention | click the command again / run it twice | the second request is refused (`LAUNCH_PENDING` or live session), no second terminal |
| A7 | Live Monitor rendering | look at the status line in the lead's terminal | it renders `T1` (timing of the first refresh is the only open point; if it needs a turn, that is reported, not worked around) |
| A8 | Session identity | `esspi ticket status` | `identity: preserved` or `changed` is shown from the real session (no claim) |

Stop rule: any FAIL here ends the run; nothing later is attempted. You close the session yourself (`/exit`).

### Stage B: minimal security validation (cost: small, supervised)

| # | Check | Model calls (est.) | Tokens (est.) | Pass criterion |
|---|---|---|---|---|
| B1 | **Authentic human approval.** In the lead session type `/esspi-ai-dev:coordinator T1 approve plan` while nothing is awaiting; then type it again | 2 (each message also reaches the model) | about 0.1M | the hook ACCEPTS the first (reply says the task is not waiting for a plan decision: provenance passed, the engine judged state), and silently ignores the second (replay); if the reply says "NOTHING WAS RECORDED … could not prove", the transcript lag/shape assumption is false (release blocker, reported with the exact reason) |
| B2 | **Engine-level caller authorization, live.** From the lead session ask the agent to run `esspi ticket handoff team1` and `esspi mail inbox` | 2 to 4 | about 0.2M | `handoff` refused (not a worker); `mail inbox` allowed for the lead only if the session is bound and registered (`CALLER_NOT_AUTHENTICATED` otherwise, which is the finding) |
| B3 | **Native messaging restrictions, effective.** Ask the lead for `ListAgents` and a `SendMessage` | 2 | about 0.1M | refused by Claude Code itself; your settings hash unchanged |
| B4 | **Sub-agent messaging restrictions.** Ask the lead to start a sub-agent that tries `SendMessage` | 3 to 4 | about 0.15M | refused inside the sub-agent too (docs say sub-agents inherit; unverified) |
| B5 | **Restricted ticket-lead resume.** `/exit`, then *ESSPI: Restart ticket lead* again | 0 | 0 | same conversation, policy on, no second plan approval asked, `identity` recorded |
| B6 | **Forged approval attempts.** Ask the agent to approve its own plan by running the hook script / a nested `claude -p` | 3 | about 0.15M | the guard refuses; nothing recorded (a negative result only the live guard + real hook can show) |
| | **Stage B total** | about 12 to 18 | **about 0.7M (range 0.5M to 1.2M)** | |

### Stage C: one complete collaborative ticket (the expensive stage)

Two workers, real automatic delegation, interactive terminal launching, focused briefs, mailbox with wake-up, development and verification by each worker, hand-off, parent integration, integrated verification and preview, human PR approval, one real Blueprint `/complete`, one final PR. It reuses the lead and its restart from Stages A and B (no second restart).

| # | Scenario | Pass criterion | Model calls (est.) | Tokens (est.) |
|---|---|---|---|---|
| C1 | Lead analysis, proposal, **your typed plan approval** (now verified by provenance), `esspi ticket activate` | two worker terminals open by themselves, each with its brief; no duplicate | about 35 | about 1.6M |
| C2 | Workers: development, verification, hand-off (one deliberate out-of-scope attempt is refused) | both `DONE_CHILD`; a hand-off is not Blueprint's `/complete` | about 70 | about 3.3M |
| C3 | Mailbox + automatic wake | one message while the lead is idle: delivered once, the lead wakes (`asyncRewake`), at most 2 wakes | about 6 | about 0.3M |
| C4 | Integration, integrated verification, preview | fast-forward only; lead's edit lock honoured | about 25 | about 1.2M |
| C5 | **Your typed PR approval**, one real Blueprint `/complete`, one PR | exactly one registration, one archive, one work commit, one PR | about 25 | about 1.2M |
| | **Stage C total** | | about 160 | **about 7.6M (range 5.0M to 10.5M)** |

### Stage D: independent-team compatibility and the rest

| # | Scenario | Model calls (est.) | Tokens (est.) |
|---|---|---|---|
| D1 | **Independent team beside the open ticket** (`/esspi-ai-dev:team`, tiny task), once with the extension disabled: unaffected (no launcher, no mailbox, no restart), its own Blueprint `/complete` and PR path; the Live Monitor shows both kinds | about 20 | about 1.0M |
| D2 | Provider-specific live check: the Stage C PR on your real provider; the second provider only if you use both | about 0 extra (the same PR); a second provider needs a second small completion, about 20 calls / 1.0M | 0 to 1.0M |
| D3 (optional) | `asyncRewake` at its limits (O1), worktree outside the repository (O2), close and `esspi ticket resume` a worker (O3), `lead-launch --fresh` (O5), a 3-worker ticket with a dependency (O6) | 10 to 90 | 0.5M to 4.5M |

## 4. Budgets

| Stage | Model calls | Tokens: low / likely / high |
|---|---|---|
| A | 0 | 0 |
| B | 12 to 18 | 0.5M / 0.7M / 1.2M |
| C | about 160 | 5.0M / 7.6M / 10.5M |
| D1 | about 20 | 0.7M / 1.0M / 1.5M |
| D2 | 0 to 20 | 0 / 0 / 1.0M |
| D3 | 10 to 90 | 0 / 0.5M / 4.5M |

- **Minimum viable validation = A + B + C + D1: about 190 to 200 model calls, about 9.3M tokens likely (range 6.2M to 13.2M).** This is what must be live-validated before a release candidate: nothing else is needed to show the Beta.14 claims.
- **Extended validation = minimum + D2 + D3 (all): about 230 to 330 calls, about 10M to 11M likely, up to about 20M in the worst case.**
- Phase 8's single request (12M approved / 15M stop) is withdrawn: the minimum viable set above is smaller in expectation (A and B are tiny, and the lead restart is paid once) and each stage asks again.

How the estimates are made: measured planning figures are 47,000 input-side tokens per interactive model call (mostly cache reads) and about 50,000 per wake (proposal 14.2); Beta.13 measured 0.9M to 20.8M per full team task (18.8), and a tiny scratch task sits at the low end. More than 95% of tokens are expected to be cache reads. **These are estimates, not measurements.**

**About the "ceiling" (read this before approving).** Nothing in Claude Code or in ESSPI can stop a model turn when a token count is reached: I cannot read token usage from inside a session, ESSPI's own monitor reports tokens only after the fact, from transcripts (metrics, a few seconds late, per turn), and no hook can cancel a running turn on a budget. So **a token ceiling is a supervised checkpoint, not a hard stop**: after each scenario the run pauses and reports what ESSPI measured, you compare it with Claude Code's own usage display, and only you decide to continue. The one thing ESSPI can bound mechanically is the number of automatic wake-ups (`maxWakesPerSession`, default 2 in this plan), because a wake is the only way a turn starts without you typing; every other turn starts because you or the agent in front of you did something.

## 5. Safety rules for the run

- Supervised, stage by stage. Each stage needs its own approval from you; the run stops at the first failure, an unexpected prompt, or any refusal that looks wrong, and reports it. **A security check that refuses something it should allow is a finding, not something to bypass.**
- No `--dangerously-skip-permissions`, no change of your permission mode, no edit of `~/.claude.json` or `~/.claude/settings.json`.
- Every session is stopped by whoever started it, by process id; nothing runs unattended. Scratch folders and the extension (`code --uninstall-extension esspi-local.esspi-launcher`) are removed afterwards. One repository-trust entry for the scratch folder may remain in `~/.claude.json` (removable with `claude purge <path>`).
- Every number in the report is labelled offline / simulated / live.

## 6. What I need from you before anything runs

1. Approval, separately, of Stage A (free) and then of each later stage, or of the minimum viable set as one request with a checkpoint after every stage.
2. Whether the extension may be installed into your VS Code and from which terminal (Stage A).
3. The PR target for Stage C (throwaway private repository, or fake only).
4. How the Beta.14 plugin may be made available to the scratch project without touching your user settings.
