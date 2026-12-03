# Changelog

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
