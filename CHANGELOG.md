# Changelog

## 0.1.0-beta.17: developer preview (adaptive parallel-first ticket delegation and completion cleanup)

Makes Automatic Ticket Delegation split work in parallel by default, shows each role the view it needs, integrates and synchronizes workers by itself, and cleans up after a merged ticket: a final summary, READY FOR NEXT TASK, retired monitor views and, with launcher 0.4.0, closed worker terminals. Independent team development is unchanged. Implemented and approved phase by phase (six phases).

**Release status: developer preview. Live validation is PENDING and has NOT been performed by the maintainers.** What was done instead:
- The full offline regression passed **994 of 994** tests (run sequentially at concurrency 1; 0 failed, 0 skipped, 0 cancelled) before the version change. They use the real engine, real Git, fake Claude sessions, fake providers and a fake VS Code. After the version change the release, portability, launcher and rollback tests were run again, together with type checking, strict validation of the marketplace, plugin, skills and agents, and the launcher bundle and checksum checks. The full suite was not repeated, because no production code changed after it other than the version stamp.
- A targeted **rollback compatibility test** runs the real Beta.16 engine (extracted from the Beta.16 release commit) against a repository whose ticket Beta.17 completed and cleaned up: it reads, reports and rewrites the state without losing a Beta.17 field, starts work in the freed slots, and Beta.17 still understands what it wrote.
- **Not done:** no live model ran a parallel ticket, no status line was observed in a real terminal, no merge happened on GitHub or Bitbucket under Beta.17, and launcher 0.4.0 was never installed into a real VS Code (the offline tests install only into temporary folders). The manual checklist is `docs/BETA17-MANUAL-TESTING.md`.

### Phase 1: role-specific monitor
- The ticket lead's and a worker's status lines follow their own stages (the lead: plan, approval, workers, integration, re-verification, verification, preview, PR approval, PR, merge, summary; a worker: its slice only). Workers never show lead steps.

### Phase 2: adaptive, parallel-first delegation
- The orchestrator looks for independent work areas first and splits when the areas are really independent; one area still means one worker and no delegation. `ticket.maxTeams` is now **6 by default and configurable from 1 to 8** (a ceiling, never a target; `--max-teams` can only lower it).
- New read-only command `esspi ticket capacity [T<n>]`: the limit, the slots occupied by independent teams and other tickets, and what a plan may use now. Activation reserves free slots atomically or changes nothing.

### Phase 3: automatic integration, synchronization and re-verification
- When a worker hands off, the engine integrates it itself (plan order, dependencies integrated) through the same checks as `esspi ticket integrate`. When the ticket branch moved, a handed-off worker is brought up to date (clean merge only; a conflict is never resolved automatically), its verification is invalidated and it is verified again before it is integrated; the monitor shows "re-verify after sync". `ticket.autoIntegrate: false` keeps manual integration.

### Phase 4: completion cleanup
- After a provider-confirmed merge the engine archives the ticket's final facts, shows a **completed-ticket summary** (`ticket.summarySeconds`, default 15 s, 5 to 300), then **READY FOR NEXT TASK** on the lead's view, and retires only that ticket's monitor views (`ticket.retireMonitor`). History, reports, metrics, branches and worktrees are kept. A new ticket in the same lead slot gets a fresh view. `esspi ticket cleanup [T<n>]` shows what happened. The cleanup is idempotent, bound to the ticket's lead, id and merge time, and an interrupted one is finished by the next pass.

### Phase 5: worker terminal closing (protocol close1)
- The engine asks the launcher to close the terminals it opened for the finished ticket's workers (`ticket.closeWorkerTerminals`, VS Code setting `esspi.autoClose`). The launcher-only commands `esspi ticket close-spec`, `close-check` and `close-report` are refused to Claude sessions. The lead's terminal, manual terminals and independent teams are never named. Anything unproven is left open with the reason (`MANUAL`, `LEFT_OPEN`); nothing waits for the launcher, and it cannot block completion, slot reuse or other teams.

### Phase 6: final hardening, launcher 0.4.0, documentation
- **Idleness needs positive proof.** A quiet conversation file alone is never accepted: the monitor's `Stop` hook records the end of each turn (and any sub-agent still running); the engine requires it and that nothing was written afterwards.
- **Revalidation immediately before disposal** (`close-check`, state `CLOSING`), and **requesting is not closing**: `CLOSED` only after VS Code confirms the terminal ended; an unconfirmed dispose is left open.
- **Bounded watcher:** unfinished closing work keeps the background watcher alive for at most about 21 minutes after the summary; there is no permanent watcher.
- **Launcher 0.4.0** (SHA-256 `4ed1463c419e126cb9339ee197dc11cc0f34439b63d335b6bd9165963767c1a0`): packaged reproducibly, bundled in the plugin with its manifest and copied to `extensions/esspi-launcher/release/` with `SHA256SUMS`. `/esspi-ai-dev:setup` installs or updates it under the same Setup Approval (an installed 0.3.0 is offered the update, a newer one is never downgraded); Beta.16's VS Code Server fallback is unchanged. Launcher 0.3.0 keeps working: it opens workers, never reads a close request, and its terminals are recorded as yours to close.
- **Documentation:** README (parallel-first delegation, worker limits 6 to 8, role-specific monitors, automatic integration, cleanup, launcher 0.4.0, commands, troubleshooting), architecture diagrams that distinguish independent teams from Automatic Ticket Delegation, advanced ticket, workflow, configuration and command references, the security model, the GitHub and Bitbucket guides, and `docs/BETA17-MANUAL-TESTING.md`.

### Compatibility and rollback
- The state schema number is unchanged; Beta.17 adds optional fields only (the ticket `cleanup` record, close-request and launch fields, `idle/` evidence, a ready marker in the monitor index). The real Beta.16 engine reads, reports and rewrites such a repository without losing them (targeted test). Rollback point: tag `v0.1.0-beta.16` (never moved). Beta.16 does not retire monitors or close terminals; a ticket completed under Beta.17 stays as it was left. Beta.14 state must still be migrated with `esspi ticket migrate-beta15` first, as before.
- New `ticket` settings: `autoIntegrate`, `closeWorkerTerminals`, `retireMonitor`, `summarySeconds`; `maxTeams` default 6, maximum 8. See `docs/ADVANCED-CONFIGURATION.md`.

### Known limitations
- **Everything above is offline-tested only.** Live behaviour of a parallel ticket under a real model, real status-line rendering, a real merge, and launcher installation and terminal closing in a real VS Code (including after a window reload) are unverified.
- The idle proof is best-effort: it depends on the monitor's hooks running, and input VS Code has not yet written to the conversation at the moment of the check cannot be seen (a window of seconds; the check is repeated immediately before closing). Code running as your OS user can forge any file-based guardrail.
- Guardrails are application-level, not OS isolation. Use branch protection and required reviews on your Git host.

## 0.1.0-beta.16: developer preview (approvals proven after the hook; launcher install without a window connection)

Fixes the two problems found in the first live test of Beta.15 in a real GitHub project: **a typed approval was refused** because ESSPI looked for it in the session transcript before Claude Code had written it, and **the automatic launcher installation failed** with `connect ENOENT` on a VS Code socket that no longer existed. Independent teams, ticket delegation, native messaging, Blueprint completion, GitHub and Bitbucket support and the guardrails are unchanged; no state migration is needed. Published as a **beta pre-release**. Notes and the manual checklist: `docs/BETA16-NOTES.md`.

**Release status: developer preview. The behaviour of real Claude Code and VS Code sessions under Beta.16 is pending manual validation and has NOT been exercised by the maintainers.** What was done instead:
- The full offline regression passed **925 of 925** tests (run sequentially at concurrency 1; 0 failed, 0 skipped, 0 cancelled). They use the real engine, real Git, real transcript files written in the order Claude Code really uses, fake providers and a fake VS Code (fake command, fake server folders, fake process list), so no real VS Code, model or network was involved.
- `tsc --noEmit` is clean, `claude plugin validate --strict` passes for the marketplace, the plugin, its skills and its agents, and the bundled launcher package (unchanged: launcher 0.3.0, SHA-256 `82c299f14583a9996d12ac6483cff7e95a60bee723ac4b209898edb29f2707d1`) is verified against a fresh reproducible build.
- **Not done:** nothing was installed into a real VS Code, no real approval was typed in a Claude Code session under Beta.16, Reload Window after a server-command install was not observed, and no live ticket was run. The VS Code window's extension host is never queried by ESSPI (only the server build and its extensions folder are checked).

### Approvals are proven after the hook returns
- **Cause.** Claude Code runs the `UserPromptSubmit` hook *before* it writes the typed message into the transcript (the entry is stamped 10 to 30 ms later, and a new session's transcript file does not exist yet). Beta.15 waited 4 seconds for something that could not appear: the first attempt was always refused, and a retyped identical message only worked because it matched the previous entry.
- **Claim, then proof.** The hook now records a signed, two-minute, task- and hash-bound **claim** that grants nothing. `esspi settle` (also run by every `esspi` command, the next prompt, a session start and the background watcher) looks for a fresh, unused transcript entry that Claude Code marked as typed by a person, with exactly the claimed text, in the same session, stamped at or just after the claim. Only then is the decision recorded, against the exact task, approval type and plan or report version the claim names. You type an approval **once**.
- **Fail closed.** Forged, edited, expired, replayed, duplicated, peer-session and agent-generated messages are refused with the reason; a stale plan or report is refused and the message used up. The message is used up and the claim moved to *settling* in one locked write, so two processes cannot both apply it.
- **Ambiguity.** If one typed message could settle claims that ask for different things (another team, ticket or version), it is used up and **none** is applied (nothing is auto-chosen); type it again. Copies of one identical request apply once.
- **Interrupted settlement.** A settlement that stopped half way is recovered after 60 seconds: if the approval is already on record under that message the claim is marked done and nothing is applied again; otherwise exactly one process re-applies it; after two takeovers it fails closed. A claim is never stuck and never applied twice.
- **Binding.** A claim whose binding disagrees with the message it carries (another team, operation or approval type) is refused. The unused `consumePrompt` helper was removed.
- **Visible.** The Live Monitor keeps **AWAITING DEV APPROVAL** until the proof is seen ("(verifying your message…)", then the reason if it failed); `esspi pending`, `esspi status` and the new `esspi provenance-check` say the same. Other teams are never held.

### The launcher installs without VS Code's window connection
- **Cause.** On WSL with `systemd=true` the system removes `/run/user/<id>` when no login session is left while the VS Code server keeps running, so `$VSCODE_IPC_HOOK_CLI` points to a deleted folder.
- ESSPI checks the connection before using it (not set, folder gone, file gone, not a socket, nobody listening) and then uses the **server's own command** (`~/.vscode-server/bin/<commit>/bin/code-server`), which needs no window. The command must sit in this account's `~/.vscode-server`, be executable and match its `product.json` commit, and must belong to a build that is **running now** (read from the process list); this terminal's own build decides when several run, and when that cannot be established nothing is installed automatically. A server started with its own extensions folder gets the same `--extensions-dir`. A Windows-side `code` is never used.
- **Unchanged:** the same Setup Approval (no new gate), checksum, version and no-downgrade rules, a list check after the install. Installed, activated and ready are three separate lines in `esspi setup-check`; a fresh install needs Developer: Reload Window. A failed install is retryable (`/esspi-ai-dev:setup approve <id>`) and never blocks setup. ESSPI never changes systemd or linger, restarts WSL, stops VS Code or any process, or needs administrator rights; the manual routes (Install from VSIX, the server command, the optional linger or `wsl --shutdown` repair) are spelled out.

### Known limitations
- The transcript ordering was measured on Claude Code 2.1.352; a Claude Code that changes its transcript format makes approvals fail closed until ESSPI is updated (`esspi provenance-check` shows why). Resuming a session under a new session id is untested.
- Whether Reload Window picks up an extension installed through the server command, and `code-server` against a real server, are unverified.
- Guardrails are application-level, not OS isolation; same-OS-user code is outside them. Use branch protection and required reviews on your Git host.

## 0.1.0-beta.15: developer preview (native messaging and automatic launcher setup)

Simplifies Automatic Ticket Delegation: ticket members talk through **Claude Code's own messaging** instead of an ESSPI mailbox, and **`/esspi-ai-dev:setup` installs the VS Code launcher** for you. Independent teams, approvals, delegation authority, Blueprint completion, GitHub and Bitbucket support and the guardrails are unchanged. Published as a **beta pre-release**. Migration guide: `docs/MIGRATION-BETA15.md`. Manual test checklist: `docs/BETA15-MANUAL-TESTING.md`.

**Release status: developer preview. Real native messaging, the automatic extension installation and a live ticket run are pending manual validation and have NOT been performed by the maintainers.** What was done instead:
- The full offline regression passed **877 of 877** tests (86 files, run sequentially at concurrency 1; 0 failed, 0 skipped, 0 cancelled). They use the real engine and real Git with fake Claude sessions, fake providers and a fake `code`, so no real VS Code, model or network was involved.
- `tsc --noEmit` is clean, `claude plugin validate --strict` passes for the marketplace, the plugin, its skills and its agents, and the bundled launcher package is verified against a fresh reproducible build and its SHA-256 (`82c299f14583a9996d12ac6483cff7e95a60bee723ac4b209898edb29f2707d1`).
- **Not done:** no real message was exchanged between two Claude Code sessions under Beta.15, no `code --install-extension` was run against a real VS Code, no complete collaborative ticket was run with a live model, and nothing new was exercised against a live GitHub or Bitbucket repository. **Automatic Ticket Delegation still supports Linux and WSL2 only.**

### Native communication replaces the ESSPI mailbox
- Ticket members use Claude Code's `ListAgents` and `SendMessage` (Claude Code 2.1.224 or newer; 2.1.234 on native Windows). Each session's brief lists its teammates by exact name and working folder, and the lead relays important engine events as plain messages.
- A message is untrusted text: it never approves anything and never changes state, scope or ownership. ESSPI state, engine-signed delegations and your typed approvals remain the only authority. Recipient scoping is a rule in the brief, **not an enforced boundary**.
- Launched sessions get `isolatePeerMachines: true` (only with launcher 0.3.0 or `--manual`, and never against your own settings). `esspi ticket messaging` reports availability (read-only; it never tests delivery); `esspi ticket messaging-record` is a developer-only note.
- **Removed:** the ESSPI mailbox and its `esspi mail send|inbox|ack|status` commands (the command now only explains), the wake-up hooks (`ticket-mail`, `ticket-wake`, including the `asyncRewake` waiter), the messaging deny policy and the `LEAD_UNRESTRICTED` refusal, `esspi ticket lead-launch`, the VS Code command *ESSPI: Restart ticket lead*, and the settings `mailbox.*` and `ticket.requireMessagingDeny` (ignored if present). Tickets are started from your ordinary Claude Code session.

### Automatic VS Code launcher installation (launcher 0.3.0)
- The launcher package (`esspi-launcher-0.3.0.vsix`, SHA-256 above, 27,839 bytes) is bundled in the plugin (`plugins/esspi-ai-dev/launcher/`, with a manifest). `/esspi-ai-dev:setup` shows an **ESSPI Launcher** section and installs or updates it under the existing Setup Approval: the approval id names the package (version and checksum). Only `code --install-extension <bundled file>` is run: no download, no `--force`, no VS Code or Claude Code setting changed, no downgrade, no pull request or commit.
- Installed and activated are reported separately. A `code` that points to the Windows host from WSL is refused. `esspi setup-check --without-launcher` / `--with-launcher` (developer-only) decline or allow it; manual installation remains a fallback.
- Launcher 0.3.0 no longer restarts the lead and accepts only the fixed launch command (optionally with exactly `--settings {"isolatePeerMachines":true}`); it writes a heartbeat listing the open workspaces.

### Status and approvals
- **Awaiting Developer Approval** (compact: `AWAITING DEV APPROVAL`): one status in the Live Monitor, `esspi status`, `esspi pending`, session start and setup, naming the approval, the reason and the exact command. It adds no state or gate and is per task. A failed, never-published completion with repairs left now reads as awaiting your repair request.
- **Hardened developer approval provenance:** an approval needs a transcript entry marked human-typed. A transcript with no origin markers is refused when peer messages are possible (Claude Code 2.1.224 or newer, or an unreadable version); nothing is recorded, the message is not used up and the operation keeps waiting. Developer-only commands (including the launcher choice) are refused to Claude sessions.

### Compatibility and migration
- Ticket state moves to **schema 3**. An unfinished Beta.14 ticket is never converted silently; `esspi ticket migrate-beta15` (developer-only, every Beta.14 session closed) moves it with a byte-exact backup and keeps old mailbox messages as history only. Independent-team state is untouched.
- Beta.13 and Beta.14 cannot read schema 3; there is no automatic downgrade.

### Documentation
- README, architecture, security model, configuration, command and ticket references, and the GitHub and Bitbucket setup guides updated (automatic launcher installation, Pipelines, repository access tokens, native Windows vs Linux/WSL, updating, troubleshooting). New: `docs/MIGRATION-BETA15.md`, `docs/BETA15-MANUAL-TESTING.md`, `docs/BETA15-PLAN.md`.
- `esspi help` lists the launcher setup options and `ticket messaging-record`; setup wording uses "Awaiting Developer Approval (Setup Approval)".

### Known limitations
- Real delivery, ordering and recipient behaviour of native messages are unverified; an idle session may not read a message until its next turn (ESSPI does not wake it).
- A failed completion with repairs left shows as awaiting your repair request even when `esspi complete-repair --plan` would say no repair is possible.
- Guardrails are application-level, not OS isolation; same-OS-user code is outside them. Use branch protection and required reviews on your Git host.

## 0.1.0-beta.14: developer preview (automatic ticket delegation and collaborative development)

Adds **Automatic Ticket Delegation**: hand ESSPI a ticket file and it works it as one collaborative task, with one plan approval, isolated worker branches and worktrees, integration into one ticket branch, **one** Blueprint `/complete` and **one** pull request. Beta.14 **extends** Beta.13: independent teams, manual team assignment, completion precheck and repair, dependency preparation, the Live Monitor, reporting and metrics and GitHub and Bitbucket Cloud support are unchanged and need none of the new parts. No new AI agent was added: the Team Orchestrator runs as the ticket lead, and workers follow a dedicated procedure. Beta.13 (`v0.1.0-beta.13`) remains available as a rollback.

**Release status: developer preview. Production live validation was intentionally deferred to manual developer testing (see `docs/BETA14-MANUAL-TESTING.md`) and has NOT been performed by the maintainers.** What was done instead:
- The full Phase 9 offline regression passed **892 of 892** tests (88 files, run sequentially at concurrency 1; 0 failed, 0 skipped), after a first run that found and fixed one regression (the benchmark harness's scripted approvals, see "Security hardening"). These tests use the real engine and real Git with fake Claude sessions, fake GitHub/Bitbucket servers and a fake VS Code; no model and no real remote were involved.
- **Simulated end-to-end testing passed** (multi-worker tickets, mixed independent and collaborative teams, recovery and resume, GitHub and Bitbucket flows against fakes).
- **Earlier feasibility experiments passed** (live, supervised, about 287,000 tokens): a hand-built VSIX installs and activates in Remote-WSL and opens terminals; an interactive `claude --session-id` starts in its worktree with the hooks seeing that id; repository trust is inherited by worktrees; a plugin `asyncRewake` hook wakes an idle session.
- `tsc --noEmit` is clean and `claude plugin validate --strict` passes for the marketplace, the plugin, its skills and its agents.
- **Not done:** no complete collaborative ticket has been run with a live model, no real Blueprint `/complete` was run on an integrated ticket branch, the production VSIX was not installed by the maintainers, and wake-up and `--resume` behaviour were not exercised over a production-length run. **Do not read the offline results as proof that the live experience works.**
- **Automatic Ticket Delegation currently supports Linux and WSL2 only.** Native Windows and macOS: independent teams are not validated there and tickets are refused with a clear message. Independent-team functionality remains supported on Linux and WSL2 without the VS Code extension.

### Automatic Ticket Delegation
- `/esspi-ai-dev:ticket <ticket file> [--id KEY] [--max-teams N] [--target BRANCH]`: the lead identity `T<n>` (a namespace separate from numbered teams), a lead branch and worktree, the ticket text kept as data. Analysis decides the worker count: **one worker is the default**, a split only when slices own disjoint files, save work and cover every acceptance criterion. `ticket.maxTeams` (default 3, 1 to 8) is the ceiling and `--max-teams` only lowers it. A single-worker ticket is an ordinary team (single-worker fallback).
- **One consolidated Plan Approval**, typed by you, for the whole ticket and its split (the plan shows the split and its hash). A material change after approval needs a new approval.
- **Engine-signed delegation authority**: each worker acts under a `Delegation` derived from the approved plan (owned paths, read-only paths, dependencies). It is never a human approval. Slots are allocated **around occupied team slots** (`NO_FREE_SLOTS` changes nothing); an optional `maxActiveTeams` caps teams working at once.
- **Isolated worker branches and worktrees**, **dependency scheduling** (a dependent worker starts when its dependency is integrated), **worker scope enforcement** by guardrails and by re-checking Git at hand-off and integration, a lead edit lock while workers run, and a **parent lock** that finds anything committed around the guard.
- **Parent-branch integration**: fast-forward only, in the plan's order, under a per-ticket lock, with `NEEDS_SYNC`/`sync-child` when the ticket branch moved; ESSPI never resolves a conflict. Then **integrated verification and preview**, **human PR Creation Approval**, **one Blueprint `/complete` by the lead** and **one PR** for the ticket. Workers never run `/complete`, never push and never open a PR; their `esspi ticket handoff` is an internal operation.
- **Ticket-scoped mailbox** (`esspi mail send|inbox|ack|status`, 11 agent kinds, ticket members only) with **automatic idle wake-up** by a Claude Code hook (`mailbox.wakeIntervalSeconds` 300, `maxWakesPerSession` 6, `maxMessageBytes` 2048, `maxQueuedMessages` 100; batching, splitting and rate limits never drop an actionable message) and an always-on fallback at the next prompt, tool call or session start. **Messaging restrictions**: sessions are launched with a session-only deny rule for native `SendMessage`/`ListAgents` (`ticket.requireMessagingDeny`, default true) and the guard refuses them too.
- **Session management**: a session registry with process identity, duplicate-session prevention, `esspi ticket launch|resume`, `esspi ticket lead-launch` (restricted restart of the lead that resumes only a conversation ESSPI itself observed and asks for no second plan approval), crash-safe resumable activation and integration.
- **Parent and child Live Monitor views**, ticket and worker **reports and metrics** (`esspi report T1 [--worker teamN]`, `esspi metrics T1`).
- **State management**: schema 2 (ticket data) is created only when the first ticket starts; Beta.13 state, approvals and history are kept; an older plugin refuses to operate on a repository with an active ticket.
- **VS Code companion extension** `esspi-launcher` 0.2.0 (optional; one dependency-free file): opens each worker's interactive terminal, fixed-command pull protocol with a single-use nonce, "ESSPI: Restart ticket lead", an activation heartbeat, a zero-model smoke test (`scripts/smoke.mjs`) and a reproducible dependency-free VSIX builder (`scripts/build-vsix.mjs`). Not published to the Marketplace. `esspi ticket launch T1 --manual` is the fallback.

### Security hardening (Phases 8 and 9)
- **Human approval provenance.** The approvals hook now records a decision only when it can show the message was typed in a real, interactive, same-repository Claude Code session: the typed text must be the latest human-origin entry of that session's transcript (under `~/.claude/projects` or a folder you list in `transcript-roots`), and each message can be used once (replay-protected). Approvals are bound to session, task, repository, type and plan hash; old approvals still verify. Anything unprovable is refused with "NOTHING WAS RECORDED". Claude Code gives hooks no unforgeable proof of human input, so this is a layered check, not a guarantee against code running as your OS user.
- **Engine-level caller authentication** for ticket and mailbox operations, completion, publishing, plan submission, stop/resume/cancel and session launch: the engine identifies the calling Claude session (via `/proc`, with the executable verified, so `exec -a claude` no longer passes), checks registration, staleness, task ownership and role, and refuses impersonation and cross-ticket use with `CALLER_NOT_AUTHENTICATED`.
- Shell-guard and Git-provenance fixes found by a security review (alias and `-c` tricks, `git --attr-source`, dashed `git-push`, here-strings into shells, `eval`, ref plumbing, replace refs, plugin-tree writes, hook scripts and nested `claude -p`, `Monitor`/MCP/`EnterWorktree` matchers, merge provenance in the parent lock, net-diff scope), a stale-lock recovery race fix, and writes to Claude transcripts denied to agents.
- **Benchmark approvals cannot authorize production operations.** The benchmark harness (`bench/`) used to feed approvals through the production hook; it now records its scripted approvals itself, in its own throw-away state folder (which has its own approval key), and the production hook has **no** scripted route: a marker file, environment variable or input field cannot make it record anything without proof (tests enforce this).
- **Limits, stated plainly.** ESSPI provides **application-level guardrails, not OS-level isolation**; code running as the same OS user can still forge transcripts, edit ESSPI's files or plant a program named `claude`. Use branch protection and required reviews as your real boundary. A stronger developer-controlled approval channel is future work. The full list with severity, mitigation and future work is in `docs/BETA14-ATD-PROPOSAL.md` section 28.5.

### Documentation
- README rewritten for Beta.14 (architecture, platform table, ticket workflow, mixed mode, installation and update, configuration and command references); new `docs/GITHUB-SETUP.md`, `docs/SSH-SETUP.md`, `docs/BETA14-MANUAL-TESTING.md`; `docs/BITBUCKET-SETUP.md` extended (SSH setup, marketplace update troubleshooting); `docs/BETA14-LIVE-VALIDATION-PLAN.md` kept as a reference for manual testing.

### Compatibility and upgrade
- Update with `claude plugin marketplace update esspi-marketplace` and `claude plugin update esspi-ai-dev@esspi-marketplace`, then restart Claude Code. Pushing a release to GitHub does not update a marketplace configured to use Bitbucket.
- Beta.14's approvals hook needs the Claude Code transcript; with a non-default Claude configuration folder, list its `projects` folder in `<ESSPI state folder>/transcript-roots`. A transcript that is late (over 4 s) or in an unknown format makes approvals fail closed (retype the decision).
- The VS Code extension is installed separately (see `extensions/esspi-launcher/README.md`); SHA-256 in the release notes and `extensions/esspi-launcher/release/SHA256SUMS`.

## 0.1.0-beta.13: private Beta (safer parallel completion)

Makes Blueprint's `/complete` safer when several teams complete at the same time, without serializing them. No new agent, stage, approval gate, server, database or runtime dependency; the three human approvals and the manual merge are unchanged, and every Beta.12 guardrail stays in force. Beta.12 (`v0.1.0-beta.12`) remains available as a rollback.

**Not validated live.** All of this is covered by the automated suite (581 tests, run at test concurrency 1) and TypeScript type checking. **No real Blueprint `/complete` was run in parallel by two teams, and no Beta.13 change was exercised against a live GitHub or Bitbucket Cloud repository.** The concurrency, target-change, repair and publishing-race tests use simulated Blueprint output, a fake hosting provider (and a fake `gh` for the GitHub adapter) and real Git against local bare repositories; a few tests use real `esspi` processes sharing one state file. A planned live validation was deliberately skipped to avoid model spend. Treat the points listed under "Remaining limitations" as unproven.

### Completion precheck (`engine/completion.ts`)
- New `esspi complete-precheck teamN --token <lease token>`: before Blueprint's one work commit, ESSPI checks the STAGED changes with the same rules `complete-record` applies afterwards (only Blueprint bookkeeping, the approved spec archived with an intact annotation, the item checked off, the active spec reset, the branch not on the remote, Blueprint's `baseCommit` an ancestor of HEAD). Problems are listed together with the supported place for any note; a failed precheck spends no attempt and changes no state.
- A pass stores a per-task **stamp** (head, index tree, report and spec hashes, lease, archive). The shell guard allows the completion `git commit` only while the stamp still matches, and `complete-record` requires the commit's tree to equal the stamped tree. A stamp belongs to one task: one team's precheck never unlocks, blocks or invalidates another's.
- Every completion the engine claims carries `precheckRequired`: a commit with no stamp (made around the guard, or a lost stamp) is a failed completion. Only a record that was already mid-completion under Beta.12 may be recorded without a stamp; it is still judged by every other rule and logged as `completion-without-precheck` (`legacy: true`).

### Completion repair (`engine/repair.ts`)
- New `esspi complete-repair teamN [--plan | --resume]`, run only on the developer's typed `/esspi-ai-dev:coordinator teamN repair completion` (one use, 15 minutes, that team only). It takes back a FAILED, provably unpublished completion commit so Blueprint's own `/complete` can run again: evidence first (`refs/esspi/recovery/<task>/<n>` plus a patch in the run folder), then the one `git reset --soft` ESSPI performs, bookkeeping paths restored, and the result verified. Resumable by phase; at most two repairs per task; refused when anything may have been published (remote branch, PR, remote branches containing the commit), when a lease is live, when the worktree has other changes, or when the commit changed more than Blueprint's bookkeeping (that is the revision loop). ESSPI never edits Blueprint's archive.
- **Approval preservation:** the PR Creation Approval is kept only if everything it was given for still holds (signed plan and PR approvals, reviewed head and code, passed verification, unchanged target, same repository). Otherwise the task goes back to PREPARING_FINAL_REPORT for a new report and approval.
- A repair in one team does not touch another team's lease, stamp, worktree or completion.

### Parallel completion and target changes
- There is **no repository-wide completion lock**. Leases, stamps, repair markers, publish and dependency locks are all per task; only brief locks protect shared state, registration and Git refs, and none is held during model-driven completion, tests or network calls. Blueprint's own parallel model (plain Git plus the host) is unchanged.
- A target branch that moves while a team completes never blocks the local commit: the precheck records `completion.targetSeen` and logs one `completion-target-moved` event per target commit and stage. The binding checks stay where they were: `complete-record` invalidates the approval (back to PREPARING_FINAL_REPORT, completion kept, never re-run) and `publish` re-fetches the target and refuses a stale approval (`STALE_APPROVAL`) before any push or PR.
- **Publishing looks at the target again** immediately before the push, after the push and before the PR is created (a move invalidates the approval; nothing is created), and once more after the PR exists (a move is recorded as `publish-target-moved`, the sync state becomes STALE and `esspi publish` prints a note). This narrows the window; it does not eliminate it, and a move after the last look is found only by the monitor's next poll. The push is a plain fast-forward, so a concurrent push to the task's branch is refused by the host and never forced.
- Build-plan changes from other teams' merges reconcile addition-only (`planMerge`) without renumbering any feature ID; anything else goes through the conflict flow, fresh verification and a new signed approval.

### Verification reuse
- A sync, precomplete or merge that changes ONLY a closed list of Blueprint bookkeeping files (`blueprint/build-plan.md`, other features' archives under `blueprint/history/`, `blueprint/context/project-overview.md`) keeps the passed independent verification of the same code; a new report and PR Creation Approval are still required. Anything else re-verifies.

### Dependency readiness (`engine/deps.ts`)
- New `esspi deps-check teamN` (read-only) and `esspi deps-prepare teamN`. npm, pnpm, yarn and bun use the project's own lockfile and a frozen install (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable|--frozen-lockfile`, `bun install --frozen-lockfile`) with install scripts OFF unless the approved plan says they are needed (`plan-submit --deps-scripts "<why>"`). The plan shows a "Dependencies" block (part of its hash). Never at `esspi start`, never before plan approval; one task's own worktree under a per-task lock; a symlinked or foreign `node_modules` is refused; the install may not change `package.json` or the lockfile. Other stacks are detect-only.
- A Node project **with no lockfile** is never silently "ready": the plan, `deps-check` and `deps-prepare` carry an explicit warning, ESSPI installs nothing and never generates a lockfile.

### Smaller improvements
- `esspi report teamN --final` prints the team's current redacted final report to its own session.
- One guardrail message format (what was blocked, rule, task state, why, what to do instead, the typed approval when one exists), in `engine/guardmsg.ts`.
- One conflict vocabulary (minor-auto, minor-needs-decision, substantive, unclassified) in jobs, the monitor and sync output.
- One rule for notes in the specification (step checkboxes, header Status / Build attempt / Branch, `## Build loop`, `## Notes for the AI`); drift reports name the `[step N]` and the supported place.
- `esspi setup-check` exit codes (0 = nothing found, 2 = blockers, 5 = waiting / not saved yet); `advance VERIFYING` while already VERIFYING is an announced no-op.
- Short registration descriptions end on a whole word, never mid-word.

### Compatibility
- Every new field is optional. A state written by Beta.12 loads unchanged (`tests/beta12-compat.test.ts`); tasks started under Beta.12 keep working, and a Beta.12 completion already in flight may finish without a stamp as described above. The shared `tests/completion-world.ts` is a fixture module, not a test.

### Tests
- New: completion concurrency (13, covering two and three teams, real processes, target changes at every stage, repair beside an active team, GitHub and Bitbucket), publish hardening (17: target races during the real push and PR creation, comment de-duplication, interrupted publishing), Beta.12 compatibility (7), completion repair (6), dependency readiness (7), verification reuse, guard messages, conflict classes, spec notes, final report, state transitions. Existing tests that committed a completion without the precheck now follow the real order. 581 tests, 0 failures.

### Remaining limitations
- Real Blueprint `/complete` in parallel, real timing between concurrent sessions, and real GitHub / Bitbucket behaviour for these changes are untested live. The comment-de-duplication tests use a fake provider and a fake `gh`; the Bitbucket adapter has its own existing tests.
- Publishing's target looks narrow a race window and cannot close it; a target move after the last look is found by the monitor.
- Repair covers bookkeeping-only, unpublished completions; anything published or touching reviewed code is outside it by design.
- GitHub was not re-tested end to end for this release.

## 0.1.0-beta.12: private Beta (Bitbucket Cloud alongside GitHub)

One plugin, one `/esspi-ai-dev:setup`, the same workflow, approval gates, monitoring, task history, parallel teams and automatic conflict resolution. No new agent, stage, approval gate, server, database, dependency or MCP server. **Verification status:** the Bitbucket flows listed under "Verified live" in `docs/BITBUCKET-LIVE-TEST.md` were run by hand against a real Bitbucket Cloud account (one private sandbox repository, free plan, one developer); request pacing, the reserve, 429 handling, batch reads for several teams, a server-side 401, headless dispatch and remote re-pointing were tested **offline only**; repository access tokens, the email + Basic form and the minimum token scopes are **unverified**. GitHub behaviour is unchanged and covered by the automated suite; it was not re-tested end to end on GitHub for this release. Details: `docs/BITBUCKET-SETUP.md` and `docs/BITBUCKET-LIVE-TEST.md`.

### Providers (`engine/provider.ts`, `engine/hosting.ts`, `engine/bitbucket.ts`)
- Provider detection from the `origin` remote: GitHub, **Bitbucket Cloud** (`bitbucket.org`, `altssh.bitbucket.org`, https / scp-style / `ssh://`). A company host is never guessed: name it in `config.json` (`provider`, `providerHosts`). **Bitbucket Data Center is recognised (`/scm/KEY/repo.git`) and refused with a clear message; it is not implemented.**
- The Bitbucket adapter is plain TypeScript over the REST API 2.0 (no CLI, no dependency): repository check, PR read, batch read, lookup by branch, create PR, one de-duplicated comment, CI from commit statuses. Unavailable data is `UNKNOWN`, never "passing" or "clean".
- Neutral wording ("GitHub" / "Bitbucket" / "the Git host") in setup, publish, monitor, status, hooks, skills and agents; slash commands and the `esspi` CLI are unchanged. Tasks and `outcome.json` record the host; older records show "not recorded".

### Credentials and request safety (`engine/credentials.ts`, `httpallow.ts`, `httpsync.ts`, `httpworker.ts`)
- A developer-created credential file (`~/.config/esspi-ai-dev/credentials.json`, `%APPDATA%\esspi-ai-dev\credentials.json`, or `ESSPI_CREDENTIALS_FILE`), refused when other users can read it (POSIX owner/mode/symlink/folder checks; Windows ACL check with `icacls`). Repository access tokens and scoped user API tokens (Atlassian email + token). Environment variables are only a flagged fallback and are removed from the environment of every process ESSPI starts, including the headless conflict worker.
- HTTP goes through a short-lived helper process that receives the credential on stdin only (never argv, environment, a file or a log). **Allow-list**: only `GET` repository, `GET/POST` pull requests, `GET` one PR, `GET/POST` PR comments, `GET` statuses. Merge, decline, approve, edit and delete are not reachable (Bitbucket's pull-request write permission can also merge, so this is enforced in code, twice). Redirects are never followed; pagination links must pass the same allow-list.
- Secrets are redacted everywhere (`registerSecret`, Atlassian token patterns).
- New read-only `esspi credentials check` (never prints a token).
- Shell guard: agents cannot call the Bitbucket API or send credentials to Bitbucket (curl, wget, httpie, xh, raw socket clients), run Bitbucket CLI-like tools' pull-request/repository/auth/API commands, name `ESSPI_BITBUCKET_*`, dump the environment while those are set, or read the credential folder; the engine's HTTP modules cannot be run directly. `esspi permissions` recommends matching deny rules. These are guardrails, not an OS sandbox (see docs/SECURITY-REVIEW.md section 16).

### Monitoring and rate limits (`engine/monitor.ts`, `ratebudget.ts`)
- `git fetch` stays 15 s and the PR poll stays 15 s; the Live Workflow Monitor still redraws every 2 s from local files.
- One **batch** PR read when two or more PRs are due; CI is read **only when it can have changed** (pending, new head, first look, target moved, manual, or the settled interval `ciRefreshSeconds`, default 60, which also notices a Pipelines re-run on an unchanged commit). `Retry-After` is honoured.
- A **shared rolling hourly request budget** (`rateBudgetPerHour`, default 800) per credential, counting pages, retries, CI reads, comments and PR creation, shared by all ESSPI repositories on the machine. The PR schedule stretches smoothly above 80% and pauses at the budget; the adjusted interval is shown in `esspi monitor status` and the Live Workflow Monitor. `git fetch`, local conflict detection, publishing and manual checks are never slowed. `monitor.gh` (Beta.11) is still read and migrated to `monitor.api`.

### Setup and CI
- **CI is proposed whenever it is missing, even when a Verify command already exists**, on both providers: GitHub reuses Blueprint's `/ci`, Bitbucket uses ESSPI's new `bitbucket-ci` skill (`skills/bitbucket-ci/SKILL.md`, read by the Setup Agent from the brief; not a command, not a Blueprint file). The existing Verify command is reused unchanged and existing CI is never overwritten. The proposal is **optional** (`scope.verify: "ci"` / `"pipelines"`, shown as an optional proposal with the usual id): it needs the same typed Setup Approval and travels in the ONE setup pull request; declining it leaves the project READY (with a warning) and teams can start. No proposal for a documented verification exception, Data Center, an unknown host or no provider. A CI-only setup is refused if it changes the Verify line (`VERIFY_CHANGED`), and ends harmlessly (`NO_CHANGE`) if no safe CI could be proposed.
- Bitbucket pipelines: `bitbucket-pipelines.yml` joins the setup allow-list for Bitbucket only (workflow files for GitHub only); an existing pipeline file is never changed or deleted; a proposed one must pass `pipelineProblems` (pinned image, no paid or deploying options, no secrets). ESSPI never enables Pipelines or changes repository settings.
- Setup discovery reports hosting, credential, repository and pull-request read checks.

### Remote selection and drift (`engine/hosting.ts`)
- Provider detection, `credentials check`, setup, monitoring, sync and publishing all use the **selected remote** (`--remote`, the connected remote, `config.remote`, `origin`, the only remote; ambiguity is reported, never guessed). GitHub and Bitbucket remotes can coexist.
- A remote **re-pointed** to another host or repository (for example a GitHub-to-Bitbucket migration) is detected by the monitor and the coordinator and **changes nothing by itself**: `repo.drift` is recorded and announced once; new teams, publishing, setup preparation and queued-team activation pause (`HOSTING_CHANGED`) before any request or push. Existing PRs keep being read from their own provider and repository; tasks record their hosting (`task.hosting` now includes the host; Beta.11 tasks are backfilled on a switch); conflict comments only go to the repository their PR lives in.
- `setup-check --apply` revalidates: supported provider, credential and repository read access first; on any failure the old repository stays connected. After a switch a task of the old repository is refused (`TASK_HOSTING_MISMATCH`, never redirected); approvals, history and state are preserved; the PR approval hash covers the repository, so it cannot carry over.

### Request budget: reserve, 429 and retries (`engine/ratebudget.ts`, `bitbucket.ts`, `coordinator.ts`)
- A **reserve** (10% of `rateBudgetPerHour`, 1 to 50; 50 of the default 800) is kept back: scheduled PR reads are paced against budget minus reserve, so approved publishing, PR comments and manual checks always have requests left. Shown with the adjusted interval; the 15 s git fetch and PR schedules are unchanged.
- A **429** is remembered per credential: its `Retry-After` (60 s if absent, at most an hour) is honoured by the monitor, publishing and comments, which send nothing until it ends; a manual check still makes one attempt. Publishing reports `RATE_LIMITED` with the wait at the auth, lookup and create steps; the approval and pushed branch survive.
- No duplicates: publishing looks the PR up by branch before creating; an unconfirmed create says the PR MAY exist and the retry adopts it; comments are de-duplicated by marker.

### Found and fixed during the live Bitbucket test (throwaway repository)
- **Bitbucket moved Git over SSH to `ssh.bitbucket.org`.** It is now recognised as `bitbucket.org` (with `altssh.bitbucket.org`), in scp-style and `ssh://` remotes (`tests/hosting.test.ts`).
- **Literal `${hostNoun()}` / `${noun}` printed** in `setup-finish`, monitor and landing output: plain `"..."` strings that contained a placeholder. Fixed, and `tests/template-strings.test.ts` (TypeScript AST) now fails on any plain string literal in `engine/` or `scripts/` that contains `${...}`.
- **A resumed setup reused a stale worktree**, so the agent could not see files pushed to the target since it was prepared (and the merge guard rightly stopped it from merging by hand). The engine now fast-forwards a clean worktree that holds nothing of its own (`setup-worktree-refreshed` event, noted in the brief), never moves one that holds work, and re-bases the recorded `baseSha` when the developer removed the worktree by hand.
- **`setup-finish` could not finish an approved setup while the plans were still Blueprint's template.** The approved plan and the agent's brief say the overview step is skipped with a note then, but finish still demanded it. Finish now defers ONLY the overview, ONLY when it was in the approved scope, and ONLY while `blueprint/project-plan.md` is provably a placeholder (missing, empty, or its problem section unfilled); it is listed as a warning in the setup pull request. Every other required item still blocks, and a real project plan without an overview still refuses. Known consequence: readiness still reports the overview as required until the plans are filled in and `/overview` is run (a one-line free-title feature is enough to make plans count as "real"; unchanged since Beta.11).
- **A merged setup PR from an earlier setup was taken for the new one.** Both hosts' "find the PR for this branch" returns the newest PR of ANY state, and the setup branch name is reused, so after the first setup merged, the second `setup-finish` recorded the OLD merged PR (#1) as its own, pushed the pipeline commit, and never opened a pull request. Cleanup was safe (it refuses to remove a branch whose tip is not the head the host merged), but nothing could ever merge. Finish now reuses an existing PR only if it is OPEN (or already merged this very head), and a recorded PR that is closed or merged with a different head, merged before this setup was published, is forgotten automatically by cleanup (or by `setup-finish`; event `setup-pr-foreign`): the setup goes back to prepared and `setup-finish` opens the real PR without force-pushing, with no new approval for an unchanged scope. Affects GitHub too (Beta.11).
- **An approved conflict resolution could be erased by `esspi sync`.** After the developer's `approve revisions` on a conflict proposal the task is REVISING with the sync state SYNCING; that state is what lets the Development Agent run its merge in the worktree. `esspi sync` treated the REVISING task as busy and overwrote SYNCING with QUEUED (and with UP_TO_DATE once the merge was committed), so the agent's merge was refused, `conflict-job begin` kept saying the proposal awaited a decision, and `sync-complete` found no resolution in progress: the approved resolution could not be applied. A sync check now leaves an approved resolution alone. When an older version already overwrote it, it is restored from the developer's signed Revision Approval, only if that approval is bound to the current conflict proposal and the target has not moved since (event `sync-approval-restored`). Affects GitHub too (Beta.11). Found in the Section E live test; 2 new tests in `tests/feedback-loop.test.ts`.
- **The conflict-update PR comment claimed more than ESSPI knew.** It said "both sides' changes were kept" even when the developer had approved a resolution that kept only one side. The claim is now made only for an engine-checked minor resolution; an approved resolution is described as "as the developer approved in the resolution proposal". Live observation (Bitbucket): the comment was posted once on the existing PR, the update was one regular commit on the same PR, and the hidden marker `<!-- esspi-conflict-update:... -->` is stored in the comment but Bitbucket RENDERS it as visible text (and links the SHAs). It is therefore found again for idempotence, but it is not invisible on Bitbucket.
- **A stale CI result could be mistaken for the current one.** With the credential missing, `esspi status` showed `#5 UNKNOWN ci:PASSING`. A CI result (and a review decision) next to a pull request that could not be read is now labelled: `#5 UNKNOWN (last known ci:PASSING)`; `esspi report` does the same (`engine/display.ts`, `tests/display.test.ts`). Decisions never used the stale value; this is display only.
- **The shell guard refused a harmless command with a misleading reason.** `env | grep ... | sed 's/=.*/=<set>/'` was refused with "would reach the repository's git hooks/config" because the sed script was judged as a path. Only the script or pattern operand of `sed`, `awk` and the grep family is now exempt; file operands, `-f` script files and recursive searches above a protected folder are judged exactly as before. The new test fails without the fix.
- **The monitor's request counter** was reported as naming `gh pr view` on Bitbucket. That was the old Beta.11 binary; Beta.12 prints "provider PR reads". Comments were made neutral and a test guards the wording.
- **Documentation corrected** (`docs/BITBUCKET-SETUP.md`): what the live test actually used (a scoped Atlassian API token with four scopes, recorded as type `repository-access-token`); repository access tokens, the email + Basic form and the minimum scopes are stated as UNVERIFIED; a live-tested / offline-tested / unverified list and the known limitations were added. The Bitbucket live-test results are in `docs/BITBUCKET-LIVE-TEST.md`.

### Other
- Git read-only subcommands retry on timeout and `resolveRepo` reports `GIT_BUSY` instead of "not a repository" when git is merely too busy to answer (found while investigating a flaky concurrent three-team start test under extreme load; the Beta.11 baseline behaves the same way).
- `config/default.json` aligned with the code defaults (`pollIntervalSeconds` 15, `prPollSeconds` 15, `rateBudgetPerHour` 800); the unused `githubHosts` default was removed (the setting is still honoured).
- Docs: `docs/BITBUCKET-SETUP.md`, `docs/BITBUCKET-LIVE-TEST.md`; ARCHITECTURE, SECURITY-REVIEW and PUBLISHING updated. README not changed yet.

### Tests
- Added since: `tests/bitbucket-ci.test.ts` (12), `tests/remote-hosting.test.ts` (7), `tests/api-budget.test.ts` (7). A `hostedAs()` helper in `tests/helpers.ts` gives fixtures a GitHub or Bitbucket URL served from the local bare repository, so provider detection can be tested without changing production checks.
- 440 tests at the first Beta.12 snapshot (30 new): `tests/bitbucket.test.ts` (15, against the fake API `tests/fake-bitbucket.mjs` running in its own process), `tests/bitbucket-flow.test.ts` (5), `tests/hosting.test.ts` (10). Existing tests updated only where the behaviour changed on purpose (`monitor.gh` -> `monitor.api`, the unsupported-host message, `intervals()` also returns `ciMs`).

## 0.1.0-beta.11: private Beta (PR monitoring and proactive conflict resolution)

No new agent, workflow stage, approval gate, server or database.

### Monitoring (`engine/monitor.ts`, `engine/watcher.ts`, `engine/provider.ts`)
- `git fetch` and `gh pr view` both default to **15 s** (`pollIntervalSeconds`, `prPollSeconds`, floor 5 s); the separate 60 s PR poll is removed. One monitor per repository, never overlapping cycles; the Live Workflow Monitor's 2 s refresh is unchanged.
- One `gh pr view` per PR per cycle (shared across teams), reuse of a read another process just made, an immediate read when the target moves, failed reads retried, GitHub failures classified (rate limit / network / auth) with exponential back-off (cap 15 min) while git monitoring continues, and one notice on loss and one on recovery.
- Persistent notification dedupe (`monitor.seen`) across monitor restarts and session recovery; request counters in `esspi monitor status`.
- Fixed: a conflict was erased from a team's sync state on every cycle because the same target was re-marked STALE.

### Conflict jobs (`engine/conflictjob.ts`, `conflictcheck.ts`, `conflictlease.ts`, `conflictrun.ts`)
- One job per (task, branch head, target SHA); supersede on change; history in `conflictLog` and `outcome.json` (`conflicts`).
- `conflicts.dispatch`: `queue` (default) or `headless`; `conflicts.autoMinor` (default false); `conflicts.syncOpenPrs`: `conflicts` (default) | `always` | `never`; `conflicts.comment`; `conflicts.headless.{maxBudgetUsd, timeoutMinutes, quietSeconds, allowedTools, model}`; `maxRepairAttempts` bounds retries.
- Commands: `esspi conflict-job status|begin|finish|fail|abort|run|doctor|dispatch|comment [teamN]`.
- Publishing is hardened (`REMOTE_DIVERGED`, push skipped when already on the remote, publish lock, one idempotent PR comment).

### Found and fixed during live testing (throwaway repository, Enterprise login)
- **Guard hooks are proved, not assumed.** Before any job work the headless worker runs a one-call canary (about $0.006); the session-start and guard hooks each leave evidence for the canary's token (`jobhooks/`). No evidence: nothing is started, the job goes to the developer (`needs-approval`), one notice, no re-dispatch. After every agent run the worker also requires that the guard ran during it. `esspi conflict-job doctor --live [teamN]` runs the canary on demand.
- The worker passes `--plugin-dir` (this plugin's own folder), so engine, guard hooks, agents and the `esspi` command always match the coordinator that started it.
- The watcher's interval is now start-to-start (it was measured from the end of a cycle, so a 15 s setting behaved like about 20 s); a PR's "last read" time is the time it was read (a slow cycle made every second read look not due: reads drifted to 30 s); a network or login failure stops the cycle's remaining PR requests.
- When a headless worker dies, the leftovers of its process group (an orphaned agent run) are stopped before the merge is aborted; stale evidence files are swept after a day.
- Plugin icon added (`.claude-plugin/icon.png`).

### Known validation limitation (not a Claude Code compatibility problem)
`claude plugin validate plugins/esspi-ai-dev --strict` exits 1 because of one warning: `bin: claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it`. It concerns only publishing to the claude.ai plugin directory; Claude Code loads the plugin and its `esspi` command normally (verified live). The directory profile also reports a missing LICENSE, which is a licensing and ownership decision that has not been made. `bin/esspi` and the CLI architecture are intentionally unchanged; the marketplace manifest, skills and agents validate cleanly.

### Tests
- `tests/conflict-polling.test.ts` (10), `tests/conflict-jobs.test.ts` (17), `tests/conflict-headless.test.ts` (11, against the stub `tests/fake-claude-conflict.mjs`: no model, no tokens).

## 0.1.0-beta.10: private Beta (task history and context retrieval)

Agents now start a task knowing what was already built here. No new agent, workflow stage, approval gate, server or database: the Main Coordinator retrieves it deterministically (no model call, no extra network) and hands it to the existing Code Scout and Planning agents.

### Related earlier work at start (`engine/history.ts`, `engine/historytext.ts`)
- `esspi start` (and the activation of a queued team) writes `<runDir>/history-context.md` and prints a `History:` line. Two sources, always labelled: **LOCAL** (this machine's ESSPI tasks of this repository, with the team that ran them) and **SHARED** (Blueprint's committed `blueprint/history/{features,fixes}` archives on the target branch, i.e. other developers' merged work; Git is the transport). A local task and the archive of the same branch are one record.
- History is **task-based**: a team number is reused freely; every task keeps its own unique id, record and artifacts (the team is only an attribute), so Team 1's Task A and Task B are both always retrievable.
- Ranking is deterministic: same ticket, same files, a **verified** feature identity (a matching build-plan ID counts only when the title, ticket or files agree; an ID alone is flagged "not verified" and never selects a record), shared words, then merged status and recency. Only merged work is `ESTABLISHED`; `UNMERGED`, `IN_PROGRESS`, `ABANDONED` and `FAILED` are labelled and never presented as decisions.
- Every record is validated against the **current** target (do its files exist, did later commits touch them: `CURRENT` / `CHANGED_SINCE` / `OUTDATED` / `UNKNOWN`).
- Bounded and best effort: default 6 records and 4,000 characters (`history.maxRecords`, `history.maxChars`, `history.maxCandidates`, `history.enabled` in the repo config, clamped), 6 s budget, any failure becomes a note and `start` carries on. It reads only refs the start's own fetch already updated.
- **Untrusted by construction**: identifiers (ticket, path, SHA, branch, PR, feature id) are re-validated against strict grammars; free text appears only in three short fields, is normalized (NFKC, invisible/bidi characters, markup, links, e-mail, local paths, credentials) and is **withheld entirely** when it reads like an instruction, an ESSPI command or a decision marker; each record is one JSON-encoded line. The fixed notice and the agents' own definitions say it is reference data, but nothing relies on that alone.
- Agent definitions and `skills/team` tell the Code Scout and Planning agents to read it as reference data, verify it against the code, and state whether the task extends, modifies or fixes earlier work.

### Commands
- `esspi history [terms]` with `--team N`, `--ticket KEY`, `--status established|unmerged|in-progress|abandoned|failed`, `--since YYYY-MM-DD`, `--local` / `--shared`, `--limit N`, `--json`, `--fetch` (explicit opt-in, reuses the existing fetch); `esspi history <task id|prefix|archive file>` shows one record in full; `esspi history context teamN [--files a,b] [--print]` refreshes the agents' file. Available from Claude Code as `/esspi-ai-dev:coordinator all|teamN history ...`.
- `esspi start --jira KEY` (keys in the title are detected too); `report`, `logs` and `status` accept a task id; `team1 report|logs` falls back to the team's latest task; **`logs history` now shows the latest task (it returned the oldest)**.

### `outcome.json` (`engine/outcome.ts`)
- `tasks/<id>/outcome.json` keeps what is otherwise lost when a worktree is cleaned up: agent roles and counts, token totals, duration, PR and merge SHAs, plan files, verification and revision counts. No transcripts, paths or free text. Saved before the monitor view can be deleted (`removeView`, `cleanup`, `checkpointRunDir`, merge detection, cancel, plan rejection, retry exhaustion); idempotent, atomic, never downgraded from final to open, validated on read.

### Tests
- `tests/history.test.ts` (26 tests): retrieval, team reuse, cross-team, shared archives, status honesty, identity, freshness, corrupt and missing records, limits, isolation, secrets, prompt injection, outcome, concurrency, cleanup survival, commands, queue and Beta.9 compatibility. Two recovery assertions now expect `history-context.md` among the run files.

## 0.1.0-beta.9: private Beta (build-plan registration, completion recovery and deterministic build-plan reconciliation)

Fixes the recurring completion failure `changes that are not Blueprint's completion bookkeeping: blueprint/build-plan.md: lines were added or removed (only checking off an item is part of completion)`: a new feature had never been registered in `blueprint/build-plan.md`, so Blueprint's `/complete` added a new, already checked line instead of checking one off. The strict completion validator is unchanged. No new workflow stage, agent, approval or manual command.

### Plan Approval now guarantees the registration (`engine/registration.ts`)
- `esspi start` reserves a free build-plan ID for a new feature under the state lock (above every ID on the target and every ID another active team holds), prints it, and a second team can never take it.
- `plan-submit` computes the registration deterministically (existing item / new item / not required for a fix or a task without a feature spec), shows it as a read-only block in the plan (so it is part of the plan hash and of what the developer approves), and refuses a spec whose `From build-plan: feature <id>` disagrees with it. It also fetches, so a feature another developer registered on another machine is reused instead of duplicated.
- Approving the plan makes the registration a fact before development: the engine commits the exact approved line, unchecked, in ONE path-limited commit (`git commit --only blueprint/build-plan.md`; staged, unstaged and untracked files and every existing entry are preserved). Other uncommitted build-plan edits, a taken ID or a conflicting entry refuse the approval (nothing recorded, nothing committed). The gate into DEVELOPING needs the registration ensured for exactly the approved plan hash.

### COMPLETING checks the target first (precomplete)
- `complete-begin`, while it holds the lease and only before `/complete` has started, fetches and compares the target. If it moved it merges it at the safe checkpoint (clean worktree, conflict-free simulation, same git primitives as `esspi sync`), validates the registration on the result, restores a missing line in its own commit (never inside `/complete`'s bookkeeping commit), and, because the branch changed, invalidates the approval: the task goes to VERIFYING and the existing report and PR Creation Approval path is used again. `/complete` is not run.
- A text conflict, a feature ID another developer registered, or a feature already completed by someone else is never merged, renumbered or duplicated: it goes through the existing conflict flow (`conflict-propose`, the developer decides). What cannot be repaired blocks with the exact reason; blocked pre-checks spend no attempt, add no commit and need `--retry`.
- Archived but the registration is missing: blocked with an exact diagnosis and a recovery procedure using existing mechanisms only (`complete-fail --needs-changes` now works without a token once no lease is live, one approved revision that restores the checked line, the normal gates; the completion is adopted from Git evidence). History is never rewritten and `/complete` is never repeated.
- `report-prepare` and `publish` look at the freshly fetched target once more and refuse a feature that was registered under another ID, taken by another feature, or completed by someone else; the completion validator reports duplicate entries.

### Deterministic build-plan reconciliation (`engine/planmerge.ts`)
- Two teams that register different new features at the same place of `blueprint/build-plan.md` no longer collide: when that file is the only conflict, both entries are kept (unique IDs and titles, ordered by ascending ID, existing entries, formatting, titles and checkbox states untouched). It is never a union merge and never renumbers.
- One implementation for `esspi sync`, the monitor's automatic sync and precomplete. Any other conflicted file, a duplicate ID or title, a modified or deleted entry or anything ambiguous routes the whole sync through the existing conflict flow.
- Branch HEAD and the target SHA are explicitly revalidated before applying (and again right before the fast-forward); a failed apply rolls back. A reconciled merge invalidates the approval like any branch change and is recorded in the sync note, the event log, `task.reconciliations` and the final report.

### Tests
- `tests/planmerge.test.ts` (12 tests): safe reconciliation (CRLF, mid-plan insertions, three teams in a row, monitor auto-sync, precomplete) and every unsafe case, including a moved target or HEAD between planning and applying.
- `tests/registration.test.ts` (23 tests), including the exact live failure. Existing tests were adjusted only where their fixtures encoded a spec ID that disagreed with the reserved build-plan item, and where "target moved before /complete" now synchronizes instead of only refusing.

## 0.1.0-beta.8: private Beta (Blueprint completion after PR Creation Approval)

Blueprint's `/complete` now runs **after PR Creation Approval and before the branch is pushed and the PR created**. No new agent, no new approval gate: PR Creation Approval now explicitly covers Blueprint completion and PR creation.

New order: development, verification, advanced review, sync, preview, final report, developer review and revisions, **PR Creation Approval**, **`/complete`** (state `COMPLETING`), validation, push and PR, manual merge, automatic merge detection, COMPLETED (only when GitHub confirms the merge).

### Changed
- `current-feature.md` stays the active, real spec through development, verification, the preview and revisions. The final report no longer needs an archive and has a "What your approval does" section.
- New workflow state `COMPLETING` (Live Workflow Monitor stage "Blueprint Completion": running, validated, already done, blocked, changed code, no spec). The guard's `blueprint/` write window is now the planning states plus `COMPLETING` (no longer the report stage); `prototypes/` deletion is allowed only when the approved spec names it.
- `approve pr` claims the completion in the same atomic state write as the approval (`task.completion`); a completion that already exists in Git (older-order tasks, work re-reviewed after changes) is adopted from evidence and never run twice.
- `publish` refuses (`NOT_COMPLETED`) until the engine has validated the completion; the approval hash still binds the reviewed head and code, and the validated completion commit is accepted only for that very approval.
- Skills, agent text, MASTER-PROMPT, ARCHITECTURE, SECURITY-REVIEW and README describe the new order; diagrams updated.

### Added
- `engine/completion.ts` and the commands `esspi complete-begin | complete-status | complete-record | complete-fail` (orchestrator only).
- A completion lease (token, heartbeat, 15 minute expiry) so two sessions never run `/complete` together; the phase is read from Git, so an interrupted completion resumes without a duplicate commit or archive; bounded attempts; retry only at the developer's request.
- Engine-side validation of the result: exactly one new commit whose sole parent is the reviewed head, only Blueprint's bookkeeping paths, the approved spec archived and matching the contract, the task's own build-plan item checked, no unresolved P0/P1 finding or pending review, nothing pushed.
- Material changes (code changed by `/complete`, target moved) invalidate the approval and route to review; a failure blocks the PR with the exact reason, and a failure that needs code goes into the revision loop.
- `tests/complete-after-approval.test.ts` (20 tests, including six real concurrent processes).

### Compatibility
- In-flight tasks started under the previous order continue. Setup Agent, multi-team, shared state, Git sync, recovery, Live Monitor, PR monitoring, manual merge and merge detection are unchanged.

### Known limitations
See README "Beta limitations".

## 0.1.0-beta.7: private Beta (setup automation and reliability)

Setup becomes one automatic, resumable pull request judged from the **committed** baseline. No new agent, no new approval gate (the existing typed `/esspi-ai-dev:setup approve <id>`), no new dependency; the Live Workflow Monitor, background PR monitoring, approval gates and the guard are unchanged.

### Fixed (found in Beta.6)
- Installing Blueprint was treated as configured; a project with Blueprint's skills but an untuned `AGENTS.md` was reported "working". Onboarding (no `<!-- blueprint:onboarding-required -->` marker, `AGENTS.md` present) is now required.
- `/adopt` and `/overview` were never run and their output would have landed uncommitted in the local checkout. They now run inside the setup worktree and land in the setup PR.
- A missing Verify command was only a note. A Verify command or a **documented exception** (`.esspi-ai-dev.json`) is now required; a missing CI workflow is a non-blocking warning.
- "Ready" came from an incomplete check (landing + manifest version). Readiness now lists required items and warnings and is reported as READY / READY with warnings / SETUP REQUIRED / AWAITING YOUR APPROVAL / AWAITING PR MERGE / BLOCKED.
- An outdated global `create-ai-blueprint` (e.g. 1.9.0) misreported a valid 1.17 project; it is no longer consulted. Blueprint is judged from the committed target and verified with the pinned `npx create-ai-blueprint@1.17.0 status --json`.
- A local, uncommitted Blueprint install made setup look done (or "upgrade version unknown") while the committed baseline had none; only the committed target counts, and a missing Blueprint is now installed by the same approved setup instead of "install first".
- The setup branch and worktree were never removed (`SETUP_BRANCH_EXISTS` on every rerun). They are removed after GitHub confirms the merge into the expected branch.
- `npx create-ai-blueprint --yes` without an adapter flag installs all five adapters; setup passes `--claude`. The installer refuses an existing `AGENTS.md` (it would need `--force`); setup sets it aside and restores it byte for byte.

### Added
- `engine/setup-plan.ts` (committed-ref assessment, scope, id, readiness items, allow-list), `engine/setup-cleanup.ts`, and the consolidated flow in `engine/setup-landing.ts`: `esspi setup-prepare`, `setup-finish`, `setup-exception`, `setup-cleanup`; `setup-landing plan|apply` keeps working for the policy-only case.
- Approval id = hash of the **scope** (not the base commit). Same scope on a moved target: continue; changed scope: renewed approval naming the new proposal. Applies to prepare, resume and finish.
- State `setup.phase` (prepared, published, merged, cleaned) recorded **before** anything is created; one setup at a time (`setup` lock); a repeat call resumes without reinstalling.
- Safeguards at finish: allowed files only; none of the developer's own files deleted, emptied or reduced by more than half (smaller edits are warnings); the commit is rebased onto a moved target before pushing; Blueprint's own status must agree.
- Cleanup (also run by the monitor tick): only for a PR that GitHub reports MERGED into the expected branch, with a clean worktree and the local branch tip equal to the pushed head (so squash and rebase merges work); never `--force`; the remote branch and team worktrees are never touched.
- Role rules: `setup-prepare`, `setup-landing` and `setup-cleanup` are orchestrator-only; `setup-finish` and `setup-exception` are open to the Setup Agent.

### Tests
- `tests/setup-beta7.test.ts` (23): fresh, existing-code, partially and fully configured projects; existing `CLAUDE.md`/`AGENTS.md`; developer-file protection; documented exception; interruption and resume; push failure; concurrent requests; target change after approval (same and different scope); merge/squash/rebase cleanup, wrong base branch, closed/unknown PR, dirty or ahead worktree, tick-driven cleanup with a running team; outdated global CLI ignored; role rules. Two tests in `tests/blueprint-landing.test.ts` changed on purpose (a leftover attempt is now resumed instead of refused; a missing Blueprint is installed, not "install first"). Total 291.

### Verified live (no GitHub): the real pinned `create-ai-blueprint@1.17.0` installer and status cross-check on fresh and existing-`AGENTS.md`/`CLAUDE.md` projects, and one real model run (Sonnet, $0.18) of the brief: it onboarded, refused to invent a roadmap, test suite or CI, and proposed the documented exception.

### Known limitations
- Adoption quality depends on Blueprint's skills and the model; ESSPI checks the result (marker gone, Verify or exception, files preserved) but cannot judge the content. A developer's own `AGENTS.md` is kept as it is, so it may not mention Blueprint's workflow until they add it.
- Not run against a real GitHub repository (no scratch repository authorized): the PR provider is exercised through the test double and the existing `gh` wrappers.
- If the pinned installer cannot be fetched (offline), prepare fails with `INSTALL_FAILED` and resumes later; the status cross-check is skipped with a warning when offline.
- A setup PR that is closed without merging keeps its branch and worktree and blocks a new run until the developer reopens, merges or removes them.

## 0.1.0-beta.6: private Beta

The **live workflow monitor**: a native Claude Code status line that shows the whole workflow of the team in the current worktree, in place, refreshed every 2 seconds. No new approval step, no new agent, no extra model request; Blueprint's workflow and the existing guard hook are untouched.

### Added
- `statusline/esspi-statusline.mjs`: dependency-free, read-only renderer (detailed by default: every stage vertically with right-aligned times, title/task, activity, tokens, elapsed, branch, separators, ANSI colours; compact mode: three lines). Adapts to terminal width and height (measured on Claude Code 2.1.340: visible rows = floor((LINES-8)/2)-1). Prints nothing outside a team's worktree.
- `engine/livemon.ts`: stage derivation from the coordinator's own state, agent start/stop, activity and an incremental, de-duplicated token tally, written under `<state>/monitor/<task>/`; a post-commit projection in `Store.mutate`; an index so the renderer needs no Git or state scan. Async hooks (`hooks/monitor.mjs`): SessionStart, SessionEnd, SubagentStart, SubagentStop, PreToolUse, Stop; outside a team worktree they exit before loading any ESSPI code.
- `esspi statusline status|plan|enable|disable|compact|detailed` and `/esspi-ai-dev:monitor`. `enable`/`disable` need a request the developer typed (new single-use `statusline` authorization). Setup's report proposes the monitor and the typed setup request covers it; `esspi start` mentions it once when it is not enabled.
- Install into the user-level `statusLine` only: other settings preserved, backup file, an existing status line is chained and restored exactly, managed/company settings are never overridden, project-level settings that would hide it are reported, an unparsable settings file is never rewritten, and a developer's `disable` is remembered. The renderer lives at a stable path in ESSPI's state folder and is refreshed at SessionStart.
- Cleanup removes a task's monitor files and index entry.
- Tests: `tests/statusline.test.ts` (25). The shared test fixture now points `CLAUDE_CONFIG_DIR` at a throwaway folder so no test can read or write the real `~/.claude`.

### Hardened after the final review
- **Guard**: a team session can no longer read or change the monitor's `statusline.mjs`, `statusline.json` (which can name a command that runs every 2 seconds) or `monitor-index.json`, nor the developer's own Claude Code user settings (task-bound sessions only; your own session can still edit its settings). Both the file tools and the shell guard enforce it.
- Activity text skips `NAME=value` prefixes of a shell command (they can carry secrets).
- Resuming the same session after a crash or closed terminal now marks the agents it had running as interrupted (live-verified); a transcript line larger than a whole read chunk no longer stalls the token tally; hook lock waits (7 s, inside the hook's 10 s limit) no longer drop agent events under bursts (60 simultaneous hook processes across three teams, repeated: 0 lost); an entry that already points at our renderer but has no record is never saved as "the developer's original"; a typed `/esspi-ai-dev:monitor` request needs the slash command (plain text such as "monitor disable logging" records nothing); the token tally tables moved to `tally.json` so `tokens.json` stays small for the renderer and the commit hook.
- Tests: `tests/statusline.test.ts` now has 33.

### Verified
- In a real interactive Claude Code 2.1.340 session (tmux, scratch team, `--settings` only): detailed layout, in-place refresh every 2 s, live resize (full, folded, compact), real sub-agent start/stop with its own time and tokens, activity, tokens. The incremental token tally equalled the full-transcript oracle exactly on that real session (including the sub-agent). The first live run found an off-by-one in the row budget (the last line was cut off); fixed and re-checked.

### Known limitations
- Liveness is judged from hook events and the session transcript's modification time: after an abrupt close, a *different* new session started within 2 minutes still sees the old agent as running until the first session's transcript goes quiet or that session is resumed; the same session resumed is corrected at once.
- A plugin uninstall does not remove the `statusLine` entry from your settings (Claude Code offers no uninstall hook); run `/esspi-ai-dev:monitor disable` first. Left behind it only draws inside a team worktree that still has monitor files, and prints nothing elsewhere.
- Same-user trust: a process running as you can edit the monitor files or your settings; the guard blocks agent sessions from doing so, best-effort like the rest of the guard.

### Not verified
- Not run against a real multi-team Beta.4/5 flow with GitHub (needs an authorized scratch repository); the monitor was exercised with a scratch team created through the engine. Interruption by killing a terminal was tested through the hook events, not by killing a live Claude Code process.
- `npm run validate` fails under `--strict` on a warning that predates this release (`bin/` files are refused by claude.ai plugin directories); it fails identically on Beta.5.

## 0.1.0-beta.5: private Beta

A fix release for the Beta.4 workflow: Blueprint's `/complete` no longer sends a team back to planning, plus a recovery command and a start-up race fix. No new approval step, no new agent, Blueprint's workflow is not modified.

### Fixed
- **A spec archived by Blueprint's `/complete` could be reported as a changed requirement**, returning the team to `PLANNING` and asking for a second Plan Approval. Three causes, all reproduced with Blueprint 1.17's real spec and archive layout: (1) an archive that was `git add`ed but not yet committed (the pause for Blueprint's commit approval) was found by neither the committed-diff nor the untracked-files lookup; (2) Blueprint's `<!-- blueprint:completion {...} -->` annotation is appended right after the spec bytes, so it was counted as scope text whenever the spec's last `##` section was a contract section or the file had no trailing newline; (3) the failure message diffed against Blueprint's empty stub and reported a meaningless `(feature)` change.
- Now: archives are found committed, staged, modified or untracked (an archive already on the target branch never counts); only the text before the annotation is the spec, and when the annotation records `specBytes`/`specSha256` they must match it (strict: an archive edited after `/complete` is rejected, independently of the contract comparison); the contract comparison itself is unchanged and still decides. A real work item in the active spec file that differs from the approved contract is drift even when an old archive matches (the archive is evidence only after Blueprint's reset). The failure message names where ESSPI looked. Fix specs (`# Fix:`) and `history/fixes` work the same way.
- **New `esspi spec-recover teamN`** resumes a team the spec check returned to planning, in its own worktree: only when the spec or archive matches the approved contract exactly and the approval of that exact plan is valid; back to the state it was interrupted in (recorded as `task.specDrift`, or derived from the state history for teams stuck by an earlier build); the passed verification is restored only if its archived record's hash and the code identity (including uncommitted changes) match, otherwise `VERIFYING`; no approval is recorded and it can never reach `PUBLISHING`. Revising cycles resume only with the approval or authorization they already had. `status` and `spec-check` point to it.
- **Simultaneous teams**: `git fetch` contention ("cannot lock ref") when several teams start or poll at the same moment is retried instead of being reported as "cannot verify" (this made one start in about six fail).
- Tests: `tests/spec-complete.test.ts` (18).

### Not verified
- Automated suite only (235 tests, scratch Git repositories). Not run against a live `/complete`; the live multi-session test of the Beta.4/Beta.5 flow is still pending your approval of a scratch GitHub repository.

## 0.1.0-beta.4: private Beta (commit 636e37d; superseded by beta.5)

AI Blueprint's pull-request landing becomes the standard Team Mode setup, parallel teams follow Blueprint's multiple-developer workflow, and Blueprint's `/complete` moves to after verification. The four human stops are unchanged (Plan Approval, conditional Revision Approval, PR Creation Approval, manual merge). No agent was added.

### Added
- **Standard Blueprint landing policy.** Team Mode requires `git.landing: "pull-request"` and AI Blueprint **1.12.0 or later** (tested and recommended: **1.17.0**) on the baseline every team starts from. `esspi setup-landing plan` (read-only) detects what is missing and proposes the change with an 8-character proposal id; `esspi setup-check` and `esspi status` report it ("Blueprint landing: READY / NOT READY").
- **Setup approval for the landing change.** You approve by typing `/esspi-ai-dev:setup approve <id>`. The authorization is single-use and bound to that exact proposal. `esspi setup-landing apply` then works in a dedicated worktree on the branch `esspi/setup-blueprint-landing` made from the fetched target, runs the **pinned** updater (`create-ai-blueprint@1.17.0 update --yes`, only when the installed version is below 1.12.0, never `@latest`), merges **only** `git.landing` into `blueprint/config.json` (other keys, their order and indentation are preserved), checks that every changed path is on an allowlist, pushes that one branch (never the target, never forced) and opens **one** pull request. You merge it.
- **Readiness gate.** No team worktree is created (start or queued activation) and nothing is published unless the freshly fetched baseline (the target and the remote default branch) carries the policy. An unreachable remote means "cannot verify" and refuses. Recovery, cancel, backup and status are never gated.
- **Parallel teams as Blueprint expects.** `esspi start N "Title" [--feature <number|title>]` reserves one build-plan item per team atomically (a second team for the same item is refused). The branch is Blueprint's own `<featureBranchPrefix><kebab-title>` with no team number; in-flight tasks keep their stored branch names. `plan-submit` refuses a spec whose `**Branch:**` differs from the task branch (`BRANCH_MISMATCH`). One canonical build plan; one feature spec per worktree.
- **Safe local-default alignment.** Blueprint accepts a pre-created worktree only if its HEAD equals the local default branch. ESSPI fast-forwards the local default branch when it is merely behind (serialized, so simultaneous starts are safe) and refuses when it is dirty, ahead or diverged. It never resets or overwrites. Config `fastForwardDefault` (default true).
- **Required preview, bounded.** The preview is required when a dev command is detected, `autoPreview` is on and the plan has no opt-out (`plan-submit --no-preview "<reason>"`, shown in the plan block). `report-prepare` refuses (`PREVIEW_REQUIRED`) until it is READY for the current code. Automatic starts retry a bounded number of times per code version (config `previewRetries`, default 2, then `PREVIEW_RETRIES_EXHAUSTED`). A manual `preview stop` is respected (`STOPPED_BY_YOU`) until you type `preview` or resume the team. The task's preview authorization is revoked on cancel, completion or failure.
- `tests/blueprint-landing.test.ts` (22 tests).

### Changed
- **Workflow order.** develop (plain local commits) → sync → verify and revisions → sync → Blueprint `/complete` **once** (archives the spec, checks off the build-plan item, commits; it stops before landing; Plan Approval is the commit authorization) → required preview → `report-prepare` → one message with URL, report and PR request. Feedback cycles after the archive do not run `/complete` again. ESSPI alone pushes and opens the PR; Blueprint's own commit and landing questions are not asked a second time.
- The guard allows `blueprint/` writes and commits in the final-report state (for `/complete`) while code edits, push, `gh pr create` and merge stay denied.
- The setup install proposal is pinned to `@1.17.0`. Blueprint skill names `doctor` and `status` are also recognized as `blueprint-doctor` and `blueprint-status` (renamed in Blueprint 1.17).
- Skills `team` and `setup` and the setup, planning and development agents describe the new flow. The test fixture now commits the standard baseline.

### Kept
- Everything from Beta.3: four human stops, automatic preview under the Plan Approval, the feedback loop and its bounds, monitoring and safe synchronization, signed single-use approvals, independent worktrees. ESSPI still never merges and never pushes to the target branch.

### Not verified
- Automated suite: 235 tests, with fake provider and stub `gh` and local Git repositories. The pinned real 1.17.0 updater was run (no model) on a scratch Blueprint 1.9.0 project, and three simultaneous starts, feature reservation and alignment were run with the real CLI against a scratch origin.
- **Not tested live:** Blueprint 1.17's `/complete` in pull-request mode with pre-existing local commits; whether the model really skips Blueprint's commit and landing questions (skill text, not enforceable in code); a material change after the spec was archived (a second `/complete` may be refused); the post-merge `/complete` verification (only if the session is still alive); real GitHub publishing and merge detection; three simultaneous real Claude sessions. These need your approval of a cost limit first.

## 0.1.0-beta.3: private Beta (released as tag v0.1.0-beta.3)

A simplified human-in-the-loop workflow. The developer now decides at four points only: **Plan Approval**, **Revision Approval** (only for substantive changes), **PR Creation Approval** and the manual PR merge. Native Claude Code permissions and organizational controls are untouched.

### Added
- **Automatic local preview.** `plan-submit` appends a "Local preview" block (dev command, install policy, env files) to the plan, so it is covered by the plan hash. `approve plan` records a task-scoped authorization for exactly that plan version; after verification the orchestrator runs `esspi preview start teamN --auto`, which prints the URL only after the server answers. It refuses (and says why) when the dev command, dependency files or env files differ from the plan. `--auto` cannot be combined with `--live`, `--install`, `--allow-shared-services` or `--port`; the typed one-shot preview request is unchanged. Each team keeps its own port, and a refresh keeps the same port when free. Turn off with config `autoPreview: false` or by asking for "no automatic preview" at plan time.
- **Post-preview feedback loop.** `revise pr "..."` (or `reject pr "text"`) is forwarded to the Development Agent and routed with `esspi feedback-route teamN minor|substantive|material`. Minor, plan-bounded changes are authorized work with no Revision Approval; substantive ones go to Revision Approval; changes to the original requirements return to Plan Approval. Feedback cycles are unlimited; autonomous repair attempts stay bounded. `reject pr` with no feedback pauses and asks. Each cycle invalidates the earlier PR approval.
- **Engine-enforced minor-change bounds** (`engine/minor.ts`): allowed paths only (plan files, the branch footprint, tests); never manifests, lockfiles, CI, config, env or security-sensitive paths; 5 files / 150 lines per cycle and 10 files / 300 lines cumulative since the last human-approved baseline, so substantive work cannot be split to avoid approval; no spec-contract change. Configurable (`minorChange`) but only as upper bounds. Over-limit cycles escalate to Revision Approval with the exact code.
- **Routine repair.** A failed lint, format, type or unit-test check with no substantive finding is repaired automatically within the same bounds and the bounded repair budget, then verified again from scratch.
- **Revision history.** Append-only `revisionLog` and `verificationLog` (each verification archived as `verification.N.json`), shown in the final report.
- **Automatic branch monitoring.** A background `esspi monitor --daemon` (one per repo) starts with `start`, SessionStart and ordinary prompts, tracks CI, reviews and merges, notifies the other teams and synchronizes the safe ones (waiting for plan approval, clean worktree). Others synchronize at their orchestrator's next checkpoint. `esspi status` and SessionStart say plainly when monitoring is INACTIVE and why. New `esspi monitor status|start|stop`; knobs `ESSPI_NO_WATCHER`, `ESSPI_WATCH_INTERVAL_MS`, `ESSPI_WATCH_MAX_MINUTES`; config `monitorWatcher`, `autoSyncOnMerge`. Notifications ("Since you last looked") are delivered once per team.
- `docs/MASTER-PROMPT.md`: the product specification, updated for Beta.2 and Beta.3.

### Changed
- **Conflict resolutions are decided as revisions** (`approve revisions`); the legacy `approve conflicts` still works and means the same. A clean sync never needs a decision.
- The PR approval hash now also covers the plan hash. A rejected PR without feedback no longer changes the workflow state.
- The team and coordinator skills and the planning, development and verification agents describe the new lifecycle. No agent was added.

### Kept
- Independent worktrees, localhost previews, team sessions, all other slash commands, the guard hooks, signed single-use approvals, spec contract and code identity, recovery and the Workspace Manager. ESSPI still never merges.

### Not verified
- No live multi-session run of the Beta.3 flow has been done; verification is the automated suite (195 tests) with a fake provider and stub `gh`.

## 0.1.0-beta.2: private Beta (not yet committed, pushed or released)

### Removed (breaking)
- **The ESSPI-managed OS sandbox, completely.** No bubblewrap or socat prerequisite, no readiness checks, no `esspi sandbox-check` or `esspi sandbox` (they now print a clear "no longer exists" message), no `sandbox` configuration or `ESSPI_SANDBOX_REQUIRED`, no SessionStart sandbox warning, and no checks that block team creation, publishing, queued activation or previews because of a sandbox. A legacy `sandbox` key in an old config file is ignored.
- The rule that denied `dangerouslyDisableSandbox`. ESSPI no longer owns that policy.
- ESSPI never reads, enables, disables or changes Claude Code's own sandbox settings; they remain entirely yours.

### Kept
- Everything else: the Main Coordinator, six agents, worktrees and parallel teams, all approval gates, spec contract and code identity, guard hooks, `esspi permissions`, locking and ownership, recovery, GitHub PR monitoring, sync and conflicts, previews and the Workspace Manager.
- The typed-request gate (preview, workspace, setup), Git hooks disabled for ESSPI's own Git calls, confined reads of agent-named files, and the missing-state check. Only their wording changed.

### Fixed
- **A preview could not always be stopped.** ESSPI recognised its own dev server by the wall-clock start time from `ps`, which can shift by seconds when the clock is adjusted (seen on WSL2); it then refused to stop the server as "not the one we started" and left it running. The process is now identified by the kernel's own start time from `/proc` (with `ps` as the fallback where there is no `/proc`). Records made by Beta.1 are still understood, and a process that does not match is still never touched.
- Preview tests no longer depend on ports 3001 and up being free (they use a free high port block), which made the suite flaky on busy machines.

### Changed
- The trusted-binary checks (empty or relative `PATH` entries, `esspi` inside the repository or temp folder) moved into `esspi doctor` as advisory warnings.
- `esspi setup-check` also runs a read-only `git ls-remote` against the remote, so Git transport problems appear next to the `gh` checks. It changes no authentication.
- README: new "Isolation and security" section. Git worktrees are development isolation, not filesystem security, and the guard hooks are best-effort. Beta.1's sandbox documents moved to `docs/archive/`, labelled historical.
- Tests: 11 sandbox-only tests removed; the permissions, missing-state, Git-hook, typed-request and binary-integrity tests kept and moved; new tests for three simultaneous teams with no sandbox, the removed verbs, an old config, untouched native Claude Code settings, and stale references.

### Known limitations
- No OS-level confinement: shells, scripts and previews run with the developer's own access. Protection rests on best-effort hooks, `esspi permissions` deny rules and GitHub branch protection.
- Actual GitHub PR publishing and authenticated Storyblok operations have not been tested; native Windows and macOS are not validated; no real benchmark has been run.

## 0.1.0-beta.1: first private Beta (tag `v0.1.0-beta.1`; kept as history)

First private Beta of ESSPI AI-Dev, a Claude Code plugin that coordinates parallel AI dev teams on AI Blueprint.

### Included
- Deterministic TypeScript Main Coordinator (`esspi`), per-team worktrees, six agents, and mandatory gates: Plan Approval, Revision Approval, PR Creation Approval. Merging is always manual and confirmed from GitHub.
- Independent verification; code identity = git tree hash (includes `.claude/`, excludes `blueprint/` and `.esspi/`); spec-contract drift detection against Blueprint's `current-feature.md`.
- GitHub PR monitoring (lazy polling) and safe branch sync; dependency queuing (`--after`); local preview; optional VS Code Workspace Manager; metrics (real token totals, never estimated cost); benchmark harness (simulated only).
- Recovery: `esspi doctor`, `esspi recover`; run folders live in each worktree and are archived centrally at checkpoints.
- Shell/file/search guard hooks; `esspi permissions`; OS-sandbox readiness (`esspi sandbox-check`).
- Marketplace `esspi-marketplace` with a relative plugin source; plugin is self-contained, no npm dependencies.

### Added during release preparation
- **Sandbox required by default (fail closed).** `esspi start`, `publish`, `preview start` and queued activation refuse until the OS sandbox is ready; the policy can be relaxed only by a request the developer types.
- **Typed-request gate** (`engine/authorize.ts`) for `preview` start, `workspace open|enable|disable`, `sandbox require|optional` and `setup --apply`: signed, single-use, time-limited, scoped to what was typed; agents and sub-agents cannot create one.
- **Git hooks in agent-writable worktrees can no longer run outside the sandbox** (all ESSPI git processes use `core.hooksPath=/dev/null`).
- **`verify-record` file read confined** to the team's own run folder and worktree (it was unconfined); parse errors never echo file content.
- `esspi sandbox-check` also flags empty/relative `PATH` entries and an `esspi` that resolves inside the repository or `$TMPDIR`.
- Tests made portable: a prerelease version string, a non-`/home` `HOME`, no global git identity; `TMPDIR` restore bug fixed; `npm run check:types` now works from a fresh clone (dev dependencies declared; the plugin still has none).
- Documentation: install from a private GitHub repository, setup, sandbox configuration, recovery, update, cleanup, uninstall, known limitations, exclusion review, release-readiness report.

### Known limitations
- Actual GitHub PR publishing has not been tested against a real repository.
- Authenticated Storyblok operations have not been tested.
- Native Windows and macOS have not been validated (verified on Ubuntu 24.04 / WSL2 only).
- Excluded commands (`esspi *`) execute outside the sandbox; an authorized preview runs agent-written project code outside it as well.
- No real benchmark has been run.
