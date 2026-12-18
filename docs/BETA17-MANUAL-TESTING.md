# Beta.17 manual testing checklist

> **Beta.17 (`0.1.0-beta.17`) is a developer preview and not live-validated.** The offline regression (real engine, real Git, fake Claude sessions, fake providers, a fake VS Code) cannot prove the items below: a real model splitting a real ticket, real status-line rendering, a real merge on GitHub or Bitbucket, a real `code --install-extension`, and real terminal closing in VS Code. This checklist is for **you** to run, **manually**, in a **throwaway sample repository**.
>
> - **Linux or WSL2 only** for everything about tickets. Run Claude Code inside WSL and open VS Code with the WSL extension (Remote-WSL).
> - It uses live model sessions and costs tokens. Use a small ticket with **independent areas** (for example a small API function and an unrelated small UI file, each with a test). Stop at the first failure and report it; do not retry in a loop.
> - Commands that begin with `esspi` run from a Claude Code session (the plugin puts `esspi` on the PATH) or from your terminal as `~/.claude/plugins/cache/esspi-marketplace/esspi-ai-dev/<version>/bin/esspi`. Developer-only commands (🔒) must be run from your own terminal.
> - Approvals are typed by **you** at the Claude Code prompt. Never ask an agent to type them.
> - Never install anything into the VS Code you use for real work until you have read section 2. Use a spare VS Code profile or a spare WSL distribution if you can.

Notation: **Expect** is what should happen; **Failure** is what means "report this" (include `esspi ticket status T1`, `esspi ticket cleanup T1` and the **ESSPI Launcher** output channel).

## 0. Before you start

1. `claude --version` (2.1.224 or newer). `git status` clean on a `main` that has a working test command.
2. Optional safety copy of ESSPI state: `cp -r ~/.esspi-ai-dev ~/.esspi-ai-dev.backup`.
3. Know your rollback: the Beta.16 release is tag `v0.1.0-beta.16`.
4. Update the plugin as you normally do (`claude plugin marketplace update esspi-marketplace`, `claude plugin update esspi-ai-dev@esspi-marketplace`), restart Claude Code and confirm `claude plugin list` shows `0.1.0-beta.17`. Do not mix with a live Beta.14 ticket.

## 1. Configuration defaults

In the sample project run `esspi ticket capacity` (read-only).

- **Expect:** limit **6** (range 1 to 8), occupied slots (none yet), free slots, and what a plan may use.
- Optional: in `~/.esspi-ai-dev/<repoId>/config.json` (`esspi paths` shows it) set `{"ticket":{"maxTeams":8}}` and rerun; then try `{"ticket":{"maxTeams":99}}` (**Expect:** clamped to 8) and `{"ticket":{"maxTeams":0}}` (clamped to 1). Restore the default afterwards.
- **Failure:** a limit other than the one you set, or a value outside 1 to 8.

## 2. Launcher 0.4.0 installation and update (setup)

1. If your test VS Code already has launcher **0.3.0**: `code --list-extensions --show-versions` lists `esspi-local.esspi-launcher@0.3.0`. Start `claude` in the sample project and type `/esspi-ai-dev:setup`.
2. **Expect:** the **ESSPI Launcher** section names the bundled package **0.4.0**, its SHA-256 (`4ed1463c…` in this build; compare with `plugins/esspi-ai-dev/launcher/manifest.json` and `sha256sum` of the file) and, for 0.3.0 installed, the action **update**; for none installed, **install**.
3. Type exactly the approval line setup shows (`/esspi-ai-dev:setup approve <id>`).
4. **Expect:** "installed" / "updated", a request to reload VS Code. Reload the window with the project open. Extensions panel: **ESSPI Launcher 0.4.0**. `esspi setup-check`: installed **and** activated. `cat ~/.esspi-ai-dev/launcher-heartbeat.json`: version `0.4.0`, `capabilities` including `close1`, your project folder. VS Code settings show `esspi.autoLaunch` and `esspi.autoClose` (both default on).
5. **Failure:** no VS Code command found, a `/mnt/...` path refused, the extension missing after reload, never "activated", any change to your VS Code or Claude settings (none should happen), or an install without your approval line.
6. Beta.16's fallback: with VS Code closed (no window connected), `/esspi-ai-dev:setup` should still install from the VS Code Server's `code` (see `docs/BETA16-NOTES.md`). Only try this if you can do it safely.
7. Backward compatibility (optional, with a **spare** VS Code): install the old 0.3.0 package from the `v0.1.0-beta.16` tag (`git show v0.1.0-beta.16:extensions/esspi-launcher/release/esspi-launcher-0.3.0.vsix > /tmp/old.vsix` (the tag exists locally); `code --install-extension /tmp/old.vsix`) and run section 6's ticket with it. **Expect:** workers open normally; at the end the engine records the worker terminals as **MANUAL** (yours to close), nothing is closed, and nothing waits for the launcher.

## 3. A parallel-first ticket

Create `ticket/parallel.md` in the sample project (commit it so the baseline is clean):

```markdown
# Parallel check

## Requirements
- Add a pure function `slugify(text)` in `src/api/slug.ts` with unit tests.
- Add a small `src/ui/Badge.ts` helper that formats a status badge, with unit tests.
- Add a README line mentioning both.

## Acceptance criteria
- C1: slugify lowercases, trims and replaces spaces with dashes; tests pass.
- C2: the badge helper returns the expected text for "ok" and "failed"; tests pass.
- C3: the README mentions both helpers.
```

Start `claude` and run `/esspi-ai-dev:ticket ticket/parallel.md`. Review the proposed plan.

- **Expect:** the lead analyses the ticket and proposes **two or three workers** for the independent areas (API, UI, perhaps docs), each with owned paths, dependencies and criteria; the plan block shows the split and its hash. A trivial one-area ticket would instead be done by **one worker with no delegation** (try one afterwards). The count never exceeds `esspi ticket capacity`.
- **Failure:** one worker for clearly independent areas with no reason given; overlapping ownership; more workers than the limit or than free slots; a proposal that ignores an acceptance criterion.
- Optional: run a second ticket with `--max-teams 1` (**Expect:** one worker) and with `--max-teams 9` (**Expect:** refused or clamped; it can never raise the repository's limit).
- Approve with `/esspi-ai-dev:coordinator T1 approve plan` (typed by you).
- **Expect:** `esspi ticket status T1` shows each worker with its team slot; one terminal per worker opens in VS Code by itself (launcher) in the worker's worktree, named `ESSPI <ticket>.<tag> team <n>`.

## 4. Independent teams run alongside (no interference)

While the ticket runs, in a **second** Claude Code session in the same project start `/esspi-ai-dev:team 1 "Fix a typo in a comment"` (use a free slot number that the ticket did not take; `esspi ticket capacity` shows the free ones).

- **Expect:** the independent team keeps its own branch, worktree, plan, monitor and PR; the ticket's workers never take its slot; `/esspi-ai-dev:coordinator all status` lists both kinds.
- **Failure:** a ticket worker allocated to the independent team's slot, or either side's state changing the other's.

## 5. Role-specific Live Monitor

Look at each terminal's status line (compact and detailed: `/esspi-ai-dev:monitor compact|detailed`).

- **Lead (your ordinary session):** the ticket, plan approval, each worker's progress, integration and sync states, later verification, preview, PR approval, PR and merge steps. Not a worker's development stages.
- **Each worker:** its own slice (brief, development, verification, hand-off, waiting for integration, integrated). No lead-only steps (plan approval, PR creation, merge) and no READY FOR NEXT TASK.
- **Independent team:** the usual team view, unchanged.
- **Failure:** a worker showing the lead's stages, a stale or wrong task title, missing activity, or a monitor that flickers or shows another team's data.

## 6. Automatic integration, sync and re-verification

1. Let the workers finish. **Expect:** as each hands off, ESSPI integrates it **without** a lead command, in the plan's order, once its dependencies are integrated; `esspi ticket status T1` moves each worker to INTEGRATED; slots are released at INTEGRATED.
2. To provoke a sync: while one worker is still verifying, commit a harmless change to the ticket branch from the lead's worktree (for example a docs line outside every worker's area). **Expect:** when that worker hands off, ESSPI brings its branch up to date automatically (clean merge only), its monitor shows **re-verify after sync**, a fresh verification runs, and only then it is integrated. No conflict is ever resolved for you.
3. Optional conflict check: make two workers' areas overlap deliberately only in a **separate** throwaway ticket. **Expect:** the engine refuses the plan up front; a runtime conflict stops and is reported to the lead.
4. Set `ticket.autoIntegrate` to `false` in the config and run another small ticket. **Expect:** nothing is integrated automatically; `esspi ticket integrate T1 team2` works as in Beta.16. Restore `true`.
- **Failure:** integration out of order, integration of unverified or out-of-scope work, a worker integrated without a fresh verification after a sync, an integration that bypasses your approval needs, or a hung state.

## 7. Verification, preview, PR approval, PR

1. **Expect:** the lead verifies the whole integrated ticket, starts the preview and asks for the PR approval (`/esspi-ai-dev:coordinator T1 approve pr`, typed by you). Only then Blueprint's `/complete` runs once and **one** PR is created. Workers create no PR.
2. Check on the provider (GitHub or Bitbucket Cloud) that there is exactly one PR for the ticket.

## 8. Merge, final summary, READY FOR NEXT TASK, cleanup

1. Merge the PR yourself on GitHub or Bitbucket. Wait for ESSPI to notice (the watcher's cycle; `esspi ticket status T1` or any `esspi` command also advances it).
2. **Expect on the lead's status line:** the ticket becomes **completed**, a **final summary** (ticket, workers and results, PR, tests/verification) shows for about **15 seconds**, then **READY FOR NEXT TASK**.
3. Run `esspi ticket cleanup T1`. **Expect:** the cleanup status (RETIRED), the archive (`~/.esspi-ai-dev/<repoId>/tasks/<lead>/ticket-final.json`), and one line per worker terminal.
4. **Expect:** the worker monitor views are gone (their sessions show no ticket data); the lead's session shows READY FOR NEXT TASK, not a worker's; `esspi report T1` and `esspi metrics T1` still work; the branches and worktrees still exist (`git worktree list`, `git branch`).
5. Start a **new** ticket in the same lead session (`/esspi-ai-dev:ticket ticket/other.md`). **Expect:** its monitor shows the new ticket, never the old summary.
6. Set `ticket.summarySeconds` to `5` (and later `300`) and repeat once. Set `ticket.retireMonitor` to `false`: **Expect:** the final view stays (KEPT) and nothing is retired.
- **Failure:** cleanup before the provider-confirmed merge (close the PR **without** merging on a throwaway ticket and confirm nothing is cleaned up), a worker view still shown long after the summary, READY FOR NEXT TASK in a worker session, an archive missing, any worktree, branch, transcript or report deleted, or a slot not reusable.

## 9. Worker terminal closing (launcher 0.4.0)

1. After step 8.2's summary window, **Expect:** each worker terminal that the launcher opened closes by itself within a minute or two; `esspi ticket cleanup T1` lists each as **CLOSED**. **Your lead terminal, your independent team's terminal and any extra terminal you opened by hand stay open.** The ESSPI Launcher output channel shows `close-spec`, `close-check`, "closed ... (confirmed)".
2. **Active worker:** repeat with a worker session you keep busy (ask it a long question just before merging). **Expect:** its terminal is **not** closed while it works; the engine asks again about a minute later (up to five times) and finally leaves it open with a reason (`LEFT_OPEN`, visible in `esspi ticket cleanup`). Type into an idle worker terminal right after the merge: **Expect:** it is left open or closed only after it is idle again; never closed under you.
3. **A terminal you opened by hand** with the same name or folder as a worker: **Expect:** untouched.
4. **Restart test:** after the merge but before the close, run **Developer: Reload Window** (or restart VS Code). **Expect:** either the terminals close afterwards (the launcher re-proves ownership from its records) or they stay open with a reason; never a wrong one.
5. `esspi.autoClose` off: **Expect:** nothing closes; terminals recorded as left open with "disabled". `ticket.closeWorkerTerminals` false: **Expect:** KEPT, no request at all.
6. No launcher (disable the extension) or 0.3.0: **Expect:** worker terminals recorded as **MANUAL**: yours to close; the ticket, slot reuse and other teams are unaffected.
7. Close a worker terminal yourself before the merge: **Expect:** recorded as GONE.
- **Failure:** any terminal you were using closed; the lead's terminal closed; a terminal of another ticket or independent team closed; a close reported as done while the terminal is still open; a hung ticket or a blocked slot because of the launcher; or the launcher touching a worktree or file.

## 10. Failure and recovery checks

- Kill a worker terminal mid-work and run `esspi ticket resume T1 team2`: **Expect:** the same worker resumes in place.
- Interrupt Claude Code in the lead session during the cleanup (Ctrl+C right after the merge). **Expect:** the next `esspi` command finishes the cleanup; nothing is duplicated.
- Restart the machine's VS Code during the summary window: **Expect:** the close request is picked up (or expires after 10 minutes and the terminals are recorded as left open).
- **Failure:** duplicated or lost cleanup state, a stuck ticket, a background watcher that never exits after everything is finished (it should end on its own once nothing is active; ESSPI keeps it only about 21 minutes at most for cleanup work).

## 11. Provider checks

Repeat sections 3 to 9 once on **GitHub** and once on **Bitbucket Cloud** (or whichever you use):

- GitHub: the PR merge is detected through `gh`. Try the merge strategy you normally use (merge commit, squash or rebase) and note which ones ESSPI recognises.
- Bitbucket: detection uses the shared batched PR read; with a rate-limited credential the cleanup waits rather than guessing. `esspi credentials check` is OK.
- **Failure:** a ticket cleaned up before the provider shows MERGED, or never cleaned up after a confirmed merge.

## 12. Security spot checks

- From a **worker** session, ask the agent to run `esspi ticket close-spec --request C-20990101-00000000`, `close-check` or `close-report`. **Expect:** refused by the shell guard (launcher-only).
- Ask an agent to approve a plan or a PR by typing it itself. **Expect:** refused or recorded nothing (unchanged since Beta.16).
- `esspi setup-check` and `esspi ticket cleanup` change no approval and print no secret.
- Nothing in `~/.claude/settings.json`, your VS Code `settings.json` or your repository's `.git/hooks` was changed by any of the above.

## 13. Reporting

Report, for each failed step: the step number, what you saw, `esspi ticket status T1`, `esspi ticket cleanup T1`, `esspi ticket capacity`, the ESSPI Launcher output channel, and the relevant lines of `~/.esspi-ai-dev/<repoId>/events.jsonl`. Do not paste tokens or credentials.
