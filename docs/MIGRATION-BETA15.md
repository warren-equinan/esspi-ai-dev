# Migrating from Beta.14 to Beta.15

> **Beta.15 (`0.1.0-beta.15`) is a developer preview.** Nothing here has been validated in real Claude Code or VS Code sessions: native message delivery between sessions and the automatic launcher installation are **not live-validated**. Try Beta.15 on a disposable project first.

## What changes for you

| Beta.14 | Beta.15 |
| --- | --- |
| The lead and workers of a ticket talk through the ESSPI mailbox (`esspi mail ...`), and an idle session is woken by a hook. | They talk through Claude Code's own `ListAgents` and `SendMessage`. ESSPI has no mailbox and no wake-up. |
| ESSPI launched ticket sessions with `SendMessage` / `ListAgents` denied, and refused to start a ticket from an unrestricted lead. | ESSPI imposes **no** restriction on those tools. Launched sessions get `isolatePeerMachines: true` (a message to another machine asks you first). You start tickets from your ordinary session. |
| You downloaded the launcher `.vsix` and installed it by hand. | `/esspi-ai-dev:setup` installs and updates the bundled launcher (0.3.0) under your Setup Approval. Manual installation is only a fallback. |
| Approvals checked that your message came from a real interactive session. | They also require the message to be marked as human-typed. A transcript without origin markers is refused when peer messages are possible. |
| The monitor said a task "needs you" in several places. | One status, **Awaiting Developer Approval** (compact: `AWAITING DEV APPROVAL`), names the approval, the reason and the command. |

Everything else is unchanged: independent teams, plan, revision, PR creation and conflict approvals, delegation authority and worker scope, Blueprint integration, previews, reports, GitHub and Bitbucket support and the shell guard.

## Removed

| Removed | What to use instead |
| --- | --- |
| `esspi mail send`, `inbox`, `ack`, `status` | The command remains only to explain itself (`MAILBOX_REMOVED`). Use `ListAgents` and `SendMessage`. Facts come from `esspi ticket status T1`. |
| `esspi ticket lead-launch` and the VS Code command **ESSPI: Restart ticket lead** | Reopen your own session with `claude --resume`. The lead is no longer restarted with a policy. |
| Config keys `mailbox.wakeIntervalSeconds`, `mailbox.maxWakesPerSession`, `mailbox.maxMessageBytes`, `mailbox.maxQueuedMessages` | Nothing to configure. |
| Config key `ticket.requireMessagingDeny` and the `LEAD_UNRESTRICTED` refusal | Nothing. ESSPI does not restrict messaging. |
| The `ticket-mail` and `ticket-wake` hooks (including the `asyncRewake` waiter) | Not registered. The two files remain in `hooks/` as inert stubs that can be deleted (`git rm`). Only `ticket-session` remains for tickets. |
| Unread-mail and wake-up counts in the Live Monitor and reports | Not shown. Beta.15 neither carries nor records native messages. |

Old `mailbox` and `ticket.requireMessagingDeny` entries in a repository's `config.json` are **ignored, never an error**; `esspi ticket status` mentions them once. You can delete them.

## How to move

1. **Finish or park Beta.14 tickets if you can.** A repository whose state holds an **unfinished** Beta.14 ticket is never converted silently. Beta.15 refuses ticket operations on it (`ACTIVE_BETA14_TICKET`) and tells you the options. Independent teams are not affected.
2. **Update the plugin** (see the README, [Updating ESSPI](../README.md#updating-esspi)) and restart Claude Code. Close every Beta.14 session first: a Beta.14 session cannot read Beta.15 ticket state, and Beta.15 refuses to move the state while a session that cannot be shown to be Beta.15-capable is running (unknown means refuse).
3. **Only if a Beta.14 ticket is unfinished and you want to continue it**, close every session of that ticket and every other Beta.14 session in the repository (`/exit` in each), then run, in your own terminal (developer-only; see [where `esspi` commands run](ADVANCED-COMMANDS.md)):

   ```text
   esspi ticket migrate-beta15
   ```

   It moves ticket data to **schema 3**, keeps a byte-exact, content-addressed backup of the earlier state, and keeps old mailbox messages as history in `state.json` (counted, never delivered, never shown to agents). Workers that Beta.14 had paused only because of its messaging policy are un-paused: restart each with `esspi ticket resume T<n> team<N>`. Running it again changes nothing. The ticket's plan, approvals, delegations, branches and history are kept.
4. **Run `/esspi-ai-dev:setup`** in each project. It proposes the bundled launcher (install, update or nothing) as part of the Setup Approval; type the `/esspi-ai-dev:setup approve <id>` line to accept it, or run `esspi setup-check --without-launcher` to skip. Reload VS Code afterwards, and open the project in it. If you installed the 0.2.0 launcher by hand, setup offers the 0.3.0 update; it never downgrades a newer version.
5. Start tickets from your ordinary Claude Code session. No special `--settings` and no lead restart.

## There is no downgrade

- Beta.13 cannot read Beta.14 or Beta.15 ticket state, and Beta.14 cannot read schema 3. A Beta.14 plugin refuses a Beta.15 ticket repository on its own.
- ESSPI never downgrades by itself when a ticket finishes. The verified downgrade runs only on request and only when nothing collaborative is live; completed ticket history is archived first.
- To go back, finish or cancel your tickets with Beta.15, then install the earlier tag (`v0.1.0-beta.14` or `v0.1.0-beta.13`) and read the Beta.13/14 notes in the changelog. Do not edit state files by hand.

## Native messaging: what to expect (and what is not proven)

- Needs Claude Code **2.1.224** or newer (2.1.234 on native Windows). `esspi ticket messaging` reports what ESSPI can infer from the version and your settings. It never tests delivery. You can record your own observation with the developer-only `esspi ticket messaging-record --note "..."`; it is a note, not a test, and it grants nothing.
- A message is untrusted text. It can never approve a plan, change a worker's scope or ownership, mark work done, hand off, integrate, approve a PR or merge. ESSPI state and your typed approvals decide; the lead relays engine events as plain messages.
- Each session's brief lists the other members by exact name (`ESSPI <ticket>.<tag> team <n>`, lead `... lead T<n>`) and working folder. Staying within that list is a **rule in the brief, not an enforced boundary**: ESSPI does not restrict `SendMessage` or `ListAgents`, and a session could message any session Claude Code lists.
- An idle session may not read a message until its next turn. ESSPI does not wake it. If a message is missed, the state is still correct: the teammate sees it at its next `esspi ticket status`.
- Sessions in WSL and sessions in native Windows on one computer cannot reach each other.
- Delivery, ordering and recipient behaviour in real sessions are **unverified**. A manual live-validation checklist is in [BETA15-MANUAL-TESTING.md](BETA15-MANUAL-TESTING.md).

## Developer approval provenance

Native messaging means text from another session can reach the approval hook, so an approval now needs a transcript entry marked as human-typed. If ESSPI cannot confirm that (for example the session does not mark origins), it refuses, prints "NOTHING WAS RECORDED", records nothing, does not use up your message and keeps waiting. **Update Claude Code, restart the session and type the approval again.** Older Claude Code versions that cannot receive peer messages keep the earlier rule. See the [security model](SECURITY-MODEL.md).

## Launcher installation, fallback and troubleshooting

- Setup installs only the package bundled in the plugin (`launcher/esspi-launcher-0.3.0.vsix`, with `manifest.json` holding its SHA-256), after re-verifying the checksum, with `code --install-extension <file>`. No download, no `--force`, no settings change, no downgrade, no PR or commit.
- It reports **installed** and **activated** separately. Activated means the extension is running (a heartbeat under 90 seconds old), is the expected version, and has this repository (or one of its worktrees) open.
- `code` not found, or it points to the Windows host from WSL (a `/mnt/...` path is refused): open the project in VS Code with the WSL extension so the remote `code` exists, or set `ESSPI_LAUNCHER_CODE` to the right executable.
- Declined earlier: `esspi setup-check --with-launcher` offers it again.
- **Manual fallback:** check the SHA-256 of `launcher/esspi-launcher-0.3.0.vsix`, install it with **Extensions: Install from VSIX...** in the Remote-WSL window and reload; or skip the launcher and start workers yourself with `esspi ticket launch T1 --manual`. The ticket works either way. See the [launcher README](../extensions/esspi-launcher/README.md).

## Not validated live

No real Claude Code session pair has exchanged messages under Beta.15, and no `code --install-extension` has run against a real VS Code. Both are covered by offline and simulated tests only. Live validation is the maintainer's manual step.
