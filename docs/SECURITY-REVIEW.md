# Security and integrity review: findings, what was fixed, what remains

Status (2026-12-03, release candidate 0.1.0-beta.1): findings 1 to 5 below are **implemented and tested**; the OS sandbox (item 6) was **installed by you and tested** (docs/SANDBOX-TEST.md), is required by default in the Beta, and the `esspi *` exclusion has its own review (docs/EXCLUDED-COMMANDS.md). Evidence comes from real runs on Claude Code
2.1.335 plus the test suites named below. ESSPI does **not** claim complete isolation: see "Remaining limitations".

## 1. Code identity (tests/identity.test.ts, tests/security-review.test.ts)
- The temporary index never touches the developer's real staging area (index hash, `diff --cached` and `status` are identical before/after; no temp files remain).
- **`.claude/` is now part of the verified identity** (skills, settings and hooks are executable behavior). Excluded: `blueprint/` (Blueprint's own bookkeeping) and `.esspi/` (ESSPI runtime).
- **Runtime files can never be published:** `report-prepare` and `publish` inspect the *committed tree* (`ls-tree` and the branch diff) and refuse any `.esspi/`, `.claude/worktrees/` or `.claude/esspi-runs/` path, however it got there; `git add -f` and anything under `.esspi` is also denied by the guard.
- **Uncovered files are named:** the report has a "Files NOT covered by verification" section (the changed `blueprint/` files) and the approval prompt says how many.

## 2. Glob/Grep isolation (tests/search.test.ts)
Verified live: Glob accepts absolute-path patterns that escape the working directory. A task-bound session may now search its own worktree (the default), its own run folder, and anything outside ESSPI's managed locations
(e.g. `docs/` in the original checkout, global caches). It may not search another team's worktree or run folder, any folder *above* them that would return their files (repository root, `.claude/worktrees`), ESSPI's state or credential stores. Absolute,
`~` and `..` patterns, Grep's `glob`, and search depth are resolved before judging. Credential stores (`~/.ssh`, `~/.config/gh`, `~/.aws`, ...) are refused for Read/Write/Glob/Grep in every session; add more in config `protectedPaths`.

## 3. Spec contract (tests/spec-contract.test.ts; engine/spec.ts is read-only with respect to Blueprint)
Plan Approval covers the spec's **contract**: Goal, Design reference, In/Out of scope, Build steps with their *Done when* criteria (checkbox state ignored), Files/areas, Data/contracts, Testing, and the feature identity. Blueprint's progress edits (Status, Build attempt, ticked steps, notes, Build loop) never trigger anything.
Unknown sections count as contract (fail closed); declare bookkeeping sections in config `specProgressSections`. Checked at `advance`→VERIFYING, `verify-record`, `report-prepare` and `publish`. A changed contract returns the task to PLANNING with the exact diff, discards verification/report, blocks code edits, and requires a fresh Plan Approval.
After `/complete` (which archives the verified spec to `blueprint/history/` and resets the active file) the check validates the archived copy, ignoring the annotation sections Blueprint appends. A task approved with no spec is reported as "not protected".

## 4. Runtime recovery (tests/recover.test.ts)
`esspi doctor` and `esspi status` diagnose a missing worktree; every command that needs one now says so and names `esspi recover teamN`. **Recover** (run it from the main checkout; `--dry-run` first) rebuilds the worktree from the existing branch (or from `origin/<branch>`), restores archived run files **without overwriting anything**, discards verification/report if the restored code differs from what was verified, stops a stale preview, and leaves the task PAUSED.
It never forces: an unrelated folder at the path, or a worktree switched to another branch, is refused and left untouched; a branch that exists nowhere BLOCKS the task and points at the archived plan. Two terminals recovering at once: one rebuilds, the other finds it healthy. It always lists what cannot be recovered (uncommitted changes; run files created after the last checkpoint).
Run folders are snapshotted centrally (atomically) at safe checkpoints: each approval request (plan, revisions, report), `stop`, `cancel`, `cleanup` and confirmed merge.

## 5. Shell isolation (tests/shell-guard.test.ts; engine/shellguard.ts)
The regex list was replaced by a quote-aware parser that judges *what is run*: the git subcommand (skipping `-c`, `-C`, `--no-pager`, ...), gh group/verb (`gh api` with fields is a POST), curl/wget to GitHub with data, wrapped `sh -c` payloads and `$(...)` substitutions (parsed recursively), dynamic command names or subcommands, environment hijacks (`ESSPI_*`, `HOME`, `PATH`, `GIT_DIR`, tokens), direct use of ESSPI's engine, `esspi` run by path (role rules still apply), and **resolved paths** (relative, `cd`-tracked, `~`/`$HOME`, globs) against credential stores, ESSPI state, git hooks/config and other teams. Commit messages that merely mention `git push` are no longer false alarms. Before plan approval, write commands are blocked except into the team's own run folder (and `blueprint/` while planning).
The original 42-attempt catalogue: **27 not stopped before, 0 now**; the new suite adds ~200 further attempts and legitimate commands.
**Permission rules:** `esspi permissions` prints Claude Code deny rules (never written for you). Tested live: `Read(...)` incl. the `~/` form, `Bash(git push *)` family, `gh pr merge/create`; the rules do not block `esspi publish`.

## 6. OS sandbox (installed by you; tested: see docs/SANDBOX-TEST.md)
`esspi sandbox-check` (read-only) reports readiness and the exact install text. `esspi sandbox require` makes it mandatory: ESSPI then refuses to start teams until ready, the SessionStart hook warns, and the guard refuses any command that asks to run with the sandbox disabled; Claude Code's own `sandbox.failIfUnavailable: true` makes it refuse to run unsandboxed (default is to warn and run unconfined). **Tested in an isolated sample project on 2.1.335:** OS-level write confinement (project + `$TMPDIR` only), cross-team and credential protection (including the Python runtime-built path that nothing else could stop), network allow-list (GitHub unreachable from agent shells), Next.js dev/build/test inside the sandbox, git commits in worktrees, fail-closed behavior and the no-bypass controls. The test also found and fixed one ESSPI problem (hidden state looked like "no tasks").

## 7. Beta release review (docs/EXCLUDED-COMMANDS.md)
- New: **typed-request gate** (`engine/authorize.ts`) for verbs that run unconfined or change policy; **secure-by-default** sandbox requirement; **git hooks disabled** for every ESSPI git call; `verify-record` can read only from the team's own folders. Each has a test in `tests/excluded-commands.test.ts`.
- Credential audit of the unconfined code: no environment printing, no reads of credential files; output is redacted.

## Remaining limitations (honest)
- **Excluded commands run outside the sandbox**, and a preview you authorize runs agent-written project code with your file access (docs/EXCLUDED-COMMANDS.md, "Known gaps").
- **Command-text analysis cannot see runtime assembly.** A base64-decoded command, a script file's contents, `make`/`npm run` targets: all allowed by design (asserted in the tests). The built-in deny rules have the same blind spot; they additionally miss `sh -c '...'` wrappers, which our parser catches.
- **Same OS user.** Agents run as you and can read anything you can unless the OS sandbox (or a separate user/container) confines them. With the sandbox configured as tested, shell commands cannot write outside the project, read denied folders, or reach GitHub; without it, ESSPI's protection is only as strong as the Read/Write/Glob/Grep checks, the shell parser and Claude Code's deny rules. `esspi`, hooks and anything in `excludedCommands` run unconfined by design.
- Hooks themselves run outside Claude Code's sandbox (by design), so the guard stays effective even when the sandbox is on.
- Glob/Grep checks apply to task-bound sessions; an unbound developer-level session may search the project (never credentials/state).
- GitHub branch protection, required reviews/CI and a least-privilege token remain the real boundary for publishing.
