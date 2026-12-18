---
name: coordinator
description: Status, pending approvals, logs, reports, stop/resume/cancel, PR status and branch sync across teams. Approvals are typed here too. Usage /esspi-ai-dev:coordinator <all|teamN> <status|pending|logs|report|history|stop|resume|cancel|sync|conflicts|pr status|approve ...|revise ...|reject ...>.
argument-hint: <all|teamN> <command> [plan|revisions|pr|conflicts] ["feedback"]
disable-model-invocation: true
allowed-tools: Bash(esspi *)
---

Arguments: `$ARGUMENTS`

**Requests that need the developer's own typed message.** `preview` (start) outside the plan's authorization, `workspace open|enable|disable` and `setup` start project code or change
the developer's environment, so `esspi` refuses them unless the developer typed that exact request (the hook notes it and `esspi settle` / the next `esspi` command confirms it: one use, 10 minutes, only the flags typed). If `esspi` answers
"needs YOUR explicit request", relay the exact command to the developer and stop. Never add `--install`, `--live` or `--allow-shared-services` on your own, and never look for another way.
`team<N> repair completion` is the same kind of request (one use, 15 minutes, that team only): it lets `esspi complete-repair team<N>` roll back a FAILED completion commit that was never published, so Blueprint's `/complete` can run again. `esspi complete-repair team<N> --plan` is read-only and needs nothing; run it to show the developer what would happen before asking them to type the request.
The one exception is the **automatic preview**: approving a plan that shows a "Local preview" block authorizes `esspi preview start team<N> --auto` for that task (verified code, localhost,
exactly what the plan showed). It cannot be combined with `--live`, `--install` or `--allow-shared-services`.

**Decisions (approve / revise / reject).** If the arguments contain `approve`, `revise` or `reject`, do NOT run any command.
A hook has already read the message you typed and recorded the decision, and added a line starting with `[esspi]` to your
context. Repeat that line to the developer exactly. If there is no such line, say the decision was NOT recorded and
nothing was approved. You can never approve on a developer's behalf.
If this session is that team's Team Orchestrator (it started the team with `/esspi-ai-dev:team`), carry on with the workflow right after repeating the line, as `/esspi-ai-dev:team`
describes (develop after `approve plan`, run Blueprint's completion (`esspi complete-begin`) and then publish after `approve pr`, apply approved revisions after `approve revisions`, route the request after `revise pr`). Do not ask the developer
to type another command to continue. A conflict resolution is decided with `approve revisions` (the older `approve conflicts` is accepted too).

**Everything else:** run exactly one command and print its output unchanged, with no extra analysis:

`esspi coordinator $ARGUMENTS`

Examples: `all status`, `all pending`, `team1 logs`, `team1 report`, `all history header`, `team1 history`, `all history T-20261209-d7d62990`, `all history --ticket ABC-123 --status established`, `team1 stop`, `team1 resume`, `team1 cancel`,
`team1 pr status`, `all sync`, `all conflicts`, `team2 sync`. `team1 preview`, `team1 preview status`, `team1 preview stop`, `all preview status`. A preview starts only when the developer
asked, shows the **verified** code on `127.0.0.1` (refused if unverified; add `--live` only if they ask for an explicitly
unstable view of work in progress), and never installs packages unless they ask for `--install`. If it reports a possibly
production endpoint, relay that and do NOT add `--allow-shared-services` on your own. 
`all doctor` checks every team's worktree health; `team1 recover` (try `--dry-run` first) rebuilds a worktree that was removed by hand from its branch, restores archived run files, never forces or overwrites anything, lists what cannot be recovered, and leaves the team PAUSED for you to resume. Run recover from the main checkout.
`monitor status` says whether the background monitor is ACTIVE or INACTIVE and why; `monitor start` / `monitor stop` control it. Monitoring starts by itself while teams are active, so these are for
troubleshooting only. `esspi conflict-job status|doctor|abort|dispatch|comment [teamN]` shows or manages a conflict job (one per task, branch head and target; headless dispatch is opt-in). `status` also lists what happened since the developer last looked (merges, automatic syncs, conflicts).
`history` is read-only and answers "what did we already build here?": `all history [terms]` ranks earlier tasks by relevance (`--ticket KEY`, `--team N`, `--status established|unmerged|in-progress|abandoned|failed`, `--since YYYY-MM-DD`,
`--local` or `--shared`, `--limit N`, `--json`), `all history <task id>` shows one task in full (team, branch, PR, merge commit, verification, agents, tokens, report path), and `team1 history context --files a,b` refreshes the
related-history file the agents read. LOCAL records are this machine's ESSPI tasks (with their team; a team number is reused, the task id is the key); SHARED records are Blueprint archives committed to the target branch.
`logs` and `report` also accept a task id (`team1 logs` now falls back to that team's latest task, and `logs history` shows the latest task, not the oldest).
`all activate` starts queued teams whose dependencies have merged (it also happens automatically on each status/monitor poll).
`team1 metrics` / `all metrics` show real measurements for a task: elapsed split into active vs waiting, approvals, revision cycles, agent calls, and
tokens from the linked session transcripts. Anything not measured prints `n/a`; cost is never estimated.

**Editor view (optional, off by default):** `workspace enable` (opt-in), `workspace status`, `workspace sync`, `workspace open`,
`workspace remove team2`, `workspace add team2`, `workspace disable`. `open` launches VS Code in a NEW window and only when the
developer asked; never run it on your own. It is a read-only view of the team worktrees: it does not change any team, branch,
approval or preview, and it is not a security boundary. Stop preserves progress. Cancel keeps the worktree and branch and never discards edits.

If the output says a team needs a decision, show the exact commands it lists.
