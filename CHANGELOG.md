# Changelog

## 0.1.0-beta.1: private Beta (unreleased; nothing has been pushed or published)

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
