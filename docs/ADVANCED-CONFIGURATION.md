# Advanced: configuration reference

> ESSPI works with no configuration. This page is for developers who want to change a default.

ESSPI works with no configuration. Settings are **defaults built into the plugin** plus **optional overrides** you write yourself; an override only needs the keys you change, everything else keeps its default. Numbers are clamped to the documented range (a typo can neither switch a safety limit off nor make it unusable).

**Where.** Per repository, in a developer-only `config.json` in the ESSPI state folder: `~/.esspi-ai-dev/<repoId>/config.json` (`esspi paths` prints the exact location). Agents cannot edit it. Defaults ship in the plugin (`config/default.json` and the engine); the plugin's files are never your place to edit. **State directory:** `~/.esspi-ai-dev/` by default; set the environment variable `ESSPI_STATE_HOME` to move it (also useful to keep experiments away from real state).

```json
{
  "ticket":  { "maxTeams": 2 },
  "mailbox": { "wakeIntervalSeconds": 600, "maxWakesPerSession": 4 },
  "maxActiveTeams": 4
}
```

| Setting | Default | Range / values | Meaning |
| --- | --- | --- | --- |
| `ticket.maxTeams` | 3 | 1 to 8 | **Maximum worker count** per ticket (the lead is not counted). `--max-teams N` on one ticket can lower it, never raise it |
| `maxActiveTeams` | unset (no ceiling) | 1 to 64 | **Global active-team limit** across independent teams and ticket workers together; invalid values mean "no ceiling" |
| `ticket.requireMessagingDeny` | `true` | `true`/`false` | **Messaging restriction**: refuse to activate a ticket or launch workers unless sessions are really restricted from native `SendMessage`/`ListAgents`. Only an explicit `false` opts out to the guard-only level (warned) |
| `mailbox.wakeIntervalSeconds` | 300 | 30 to 3600 | **Wake-up interval**: shortest time between two automatic wake-ups of one idle session |
| `mailbox.maxWakesPerSession` | 6 | 0 to 50 | **Maximum automatic wake-ups** per session and ticket; 0 turns automatic wake-up off (delivery at the next interaction still works) |
| `mailbox.maxMessageBytes` | 2048 | 256 to 16384 | **Message payload limit** per delivery (longer messages are split, never dropped); one message body is capped at 16,384 bytes |
| `mailbox.maxQueuedMessages` | 100 | 10 to 1000 | Unread messages one session may have queued; past it the sender is refused with a reason |
| `pollIntervalSeconds` / `prPollSeconds` | 15 / 15 | minimum 5 | How often the monitor fetches the target branch / reads each open PR |
| `ciRefreshSeconds` | 60 | minimum 15 | Bitbucket: how often settled CI is re-read |
| `rateBudgetPerHour` | 800 | | Bitbucket API request budget per hour (shared per credential) |
| `monitorWatcher` | `true` | | Keep the background PR watcher running while teams are active |
| `autoSyncOnMerge` | `true` | | After a confirmed merge, sync idle teams at a safe checkpoint |
| `autoPreview` | `true` | | Plan Approval also authorizes the planned preview |
| `previewPortStart` / `maxPreviews` | 3001 / 3 | | Preview ports and concurrent previews |
| `protectedBranches` | `main`, `master`, `develop`, `release` | | Never pushed to by ESSPI |
| `maxRepairAttempts` | 2 | | Bounded routine repair loop |
| `history.*` | enabled, 6 records, 4,000 characters | | Related-task history handed to the Code Scout and Planning agents |
| `conflicts.dispatch`, `conflicts.autoMinor`, `conflicts.syncOpenPrs`, `conflicts.headless.*` | `queue`, `false`, `conflicts`, budget $2 / 20 min | | Conflict handling (see below) |
| `workspaceManager.enabled` | `false` | | Optional VS Code multi-root workspace |

**Provider configuration.** The host is detected from the selected Git remote. `remote` (which remote when several exist), `provider` and `providerHosts` (name a company host or SSH alias explicitly, for example `{"providerHosts": {"git.example.com": "bitbucket-cloud"}}`) and `githubHosts` (GitHub Enterprise hosts) override detection; ESSPI never guesses.

**Authentication configuration.** *GitHub:* the GitHub CLI's own login (`gh auth login`); no ESSPI credential file. *Bitbucket Cloud:* `~/.config/esspi-ai-dev/credentials.json` (outside every repository, `$XDG_CONFIG_HOME` honoured, owner-only permissions required) holding a repository access token or an Atlassian API token with scopes; `esspi credentials check` verifies it without printing the token (see [`BITBUCKET-SETUP.md`](BITBUCKET-SETUP.md)). *Git itself:* your own SSH key or credential helper; ESSPI never reads it.

**Live Monitor settings.** The status line is a user-level Claude Code setting toggled with `/esspi-ai-dev:monitor enable|disable|compact|detailed|status` (detailed is the default); the background PR watcher is `monitorWatcher` above.

**Session recovery settings.** There are no tuning knobs: resume, recovery and the lead restart are commands (`esspi ticket resume`, `esspi ticket lead-launch`, `esspi recover`) and are bounded by the rules described above. The VS Code extension has one setting, `esspi.autoLaunch` (default on).

**Platform requirements:** Node.js 22.18+, Git 2.38+, Claude Code; Linux or WSL2 for tickets (see the platform table in the [README](../README.md)).
