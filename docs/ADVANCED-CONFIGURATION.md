# Advanced: configuration reference

> ESSPI works with no configuration. This page is for developers who want to change a default.

ESSPI works with no configuration. Settings are **defaults built into the plugin** plus **optional overrides** you write yourself; an override only needs the keys you change, everything else keeps its default. Numbers are clamped to the documented range (a typo can neither switch a safety limit off nor make it unusable).

**Where.** Per repository, in a developer-only `config.json` in the ESSPI state folder: `~/.esspi-ai-dev/<repoId>/config.json` (`esspi paths` prints the exact location). Agents cannot edit it. Defaults ship in the plugin (`config/default.json` and the engine); the plugin's files are never your place to edit. **State directory:** `~/.esspi-ai-dev/` by default; set the environment variable `ESSPI_STATE_HOME` to move it (also useful to keep experiments away from real state).

```json
{
  "ticket":  { "maxTeams": 2 },
  "maxActiveTeams": 4
}
```

| Setting | Default | Range / values | Meaning |
| --- | --- | --- | --- |
| `ticket.maxTeams` | 6 | 1 to 8 | **Maximum worker count** per ticket (the lead is not counted). It is a ceiling, never a target: the orchestrator sizes each split to the work (simple 1, moderate 2-3, complex 4-6) and may use fewer. `--max-teams N` on one ticket can lower it, never raise it. `esspi ticket capacity [T<n>]` shows what is usable now |
| `ticket.autoIntegrate` | true | true / false | Beta.17. ESSPI integrates a handed-off worker into the ticket branch itself, when it is its turn (plan order, dependencies integrated), through the same checks as `esspi ticket integrate`; when the ticket branch moved it brings the worker up to date (a clean merge only, never a conflict resolution) and requires a fresh verification before integrating. `false` keeps Beta.16's manual integration by the lead |
| `ticket.retireMonitor` | true | true / false | Beta.17. After the merge, the final summary is shown and the finished ticket's monitor views are retired (its history, reports and metrics are kept). `false`: the final views stay |
| `ticket.closeWorkerTerminals` | true | true / false | Beta.17. After the merge and the summary, ask the VS Code launcher (0.4.0 or newer) to close the worker terminals it opened. `false`: nothing is requested and each terminal is listed as kept for you. A value that is not a real boolean keeps the default |
| `ticket.summarySeconds` | 15 | 5 to 300 | How long a finished ticket's final summary stays before the lead's view shows READY FOR NEXT TASK and the monitor is retired |
| `maxActiveTeams` | unset (no ceiling) | 1 to 64 | **Global active-team limit** across independent teams and ticket workers together; invalid values mean "no ceiling" |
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

**Removed in Beta.15.** The `mailbox.*` keys (`wakeIntervalSeconds`, `maxWakesPerSession`, `maxMessageBytes`, `maxQueuedMessages`) and `ticket.requireMessagingDeny` no longer exist: the mailbox, the wake-up and the messaging deny policy were removed, and ESSPI does not restrict Claude Code's `SendMessage` / `ListAgents`. An old `config.json` that still contains them is not an error: the keys are ignored, and `esspi ticket status` mentions them once. Use the [migration guide](MIGRATION-BETA15.md). There is nothing to configure for native messaging; `esspi ticket messaging` reports what ESSPI can tell about it.

**Launcher setting.** Whether setup offers the VS Code launcher is a choice you make with the developer-only commands `esspi setup-check --without-launcher` and `--with-launcher`; it is kept in ESSPI's own state folder (`launcher-install.json`) and never in a VS Code or Claude Code setting. The environment variable `ESSPI_LAUNCHER_CODE` can name the `code` executable to use (an empty value means "none"; it is meant for tests and unusual installs).

**Session recovery settings.** There are no tuning knobs: resume and recovery are commands (`esspi ticket resume`, `esspi recover`) and are bounded by the rules described above. The VS Code launcher has two settings, `esspi.autoLaunch` (default on: open worker terminals) and, since launcher 0.4.0, `esspi.autoClose` (default on: close the terminals it opened once their ticket is finished; off leaves them open for you).

**Platform requirements:** Node.js 22.18+, Git 2.38+, Claude Code; Linux or WSL2 for tickets (see the platform table in the [README](../README.md)).
