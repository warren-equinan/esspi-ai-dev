# Security and integrity review: findings, what was fixed, what remains

Status (release candidate 0.1.0-beta.3; sections 1 to 7 are unchanged from Beta.2 except as noted in section 8): findings 1 to 5 and 7 below are **implemented and tested**. **The ESSPI-managed OS sandbox (item 6) was removed in 0.1.0-beta.2**; its findings are kept
below as history. ESSPI does **not** claim filesystem security isolation: Git worktrees isolate development, and the guard hooks are best-effort. See "Current posture" and "Remaining limitations".

## Current posture (Beta.2, still true in Beta.3)
- **Without an ESSPI sandbox, shells, scripts, project code and dev servers run with the developer's own access.** The hooks, `esspi permissions` deny rules and the shell parser reduce accidents and obvious misuse; they cannot see a command that a script builds at runtime, and same-user signed files are best-effort.
- The controls that do not depend on a sandbox are kept and tested: approvals recorded only from the developer's typed message; typed requests for privileged verbs; code identity; spec contract; ownership and state locking; Git hooks disabled for ESSPI's own Git calls; confined reads of agent-named files; the missing-state check; `esspi doctor` warnings about the `esspi` binary location.
- Real boundaries for publishing: GitHub branch protection, required reviews and CI, and least-privilege credentials. Claude Code's own sandbox, if a developer or organization uses it, is a separate choice that ESSPI never reads or changes.
- Beta.1's sandbox test results are **not** evidence for Beta.2. They are archived in `docs/archive/` and labelled historical.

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

## 6. OS sandbox: HISTORICAL (0.1.0-beta.1 only; removed in 0.1.0-beta.2)
Beta.1 offered a required, fail-closed OS sandbox (bubblewrap and socat, with `esspi *` excluded from it). What it showed is kept on record in `docs/archive/BETA1-SANDBOX-TEST.md` and `docs/archive/BETA1-EXCLUDED-COMMANDS.md`:
with OS confinement, shell commands could not write outside the project, could not read credential folders (including through a Python runtime-built path that nothing else stopped), and could not reach GitHub, and
**the excluded `esspi` and any authorized preview ran outside it**. **Beta.2 has none of that confinement.** The risks it addressed (agent shells reading credentials, writing outside the worktree, reaching remote services) are
present again in Beta.2 and are reduced only by the best-effort controls above. The test also found one ESSPI problem that still matters and is kept: hidden state looked like "no tasks" (now the missing-state check).

## 7. Beta release review (kept in Beta.2; historical analysis in docs/archive/BETA1-EXCLUDED-COMMANDS.md)
- **Typed-request gate** (`engine/authorize.ts`) for `preview` start, `workspace open|enable|disable` and `setup --apply`; **Git hooks disabled** for every ESSPI Git call; `verify-record` and the other submit verbs read only from the team's own folders. Tests: `tests/privileged-requests.test.ts`.
- Credential audit of the code that runs with the developer's access: no environment printing, no reads of credential files; output is redacted.

## 8. Beta.3 changes: new trust decisions (tests/auto-preview.test.ts, tests/feedback-loop.test.ts, tests/monitoring.test.ts)
- **Plan Approval now also authorizes the preview shown in the plan.** The preview runs the project's dev command, possibly agent-written code, with the developer's own access. The authorization (`engine/authorize.ts`) is signed, bound to the task and the *plan hash* (which covers the visible "Local preview" block), 90-day expiry. `preview start --auto` refuses when the command, manifests outside `plan.files` or env files differ, cannot be combined with `--live`, `--install`, `--allow-shared-services` or `--port`, and the typed one-shot request path ignores task authorizations. Risk that remains: the plan hash covers the *plan*, not the code that the dev command will later run; the developer should read the planned files. Mitigation: verified-mode only, sanitized environment, localhost bind, production-endpoint block, and `autoPreview: false` / "no automatic preview".
- **Authorized-minor changes run without a second human approval.** Opened only from the developer's own signed `revise pr` record (feedback) or a failed routine check (bounded repair). The model's classification is not trusted: `engine/minor.ts` enforces allowed paths, a blocklist (manifests, lockfiles, CI, config/env, security-sensitive paths), per-cycle and cumulative file/line caps and the spec contract at `advance REVISING -> VERIFYING`, and the guard denies out-of-bounds writes while REVISING. Residual risk: the caps bound size and location, not intent; a small change inside allowed files can still be wrong, which is why a fresh independent verification and a fresh PR approval always follow. Security-sensitive path detection is a name-based regex and can miss unusual names.
- **Feedback routing.** `esspi feedback-route minor` verifies the signed decision record (`genuineDecision`) and the report hash, so an agent cannot start a minor cycle without a developer request. `substantive` and `material` only add approvals.
- **Background monitor.** A same-user detached process that runs the existing, already-gated `monitor.tick`. It never merges PRs, never force-pushes, never resolves conflicts, and auto-syncs only a clean team that is waiting for plan approval. It stores no secrets; its heartbeat is in state. A crashed or disabled watcher is reported as INACTIVE rather than hidden.
- **Conflict resolutions now go through Revision Approval**, with the same hash binding (proposal, target sha, head sha).
- The PR hash binds the plan hash, so a changed plan invalidates a PR approval.

## Remaining limitations (honest)
- **No OS-level confinement.** Agents, scripts, project code and dev servers run as the developer and can read anything the developer can, write outside the project, reach the network and use credentials the account can use. A preview you authorize runs the project's own dev command, which may be agent-written code.
- **Command-text analysis cannot see runtime assembly.** A base64-decoded command, a script file's contents, `make`/`npm run` targets: all allowed by design (asserted in the tests). The built-in deny rules have the same blind spot; they additionally miss `sh -c '...'` wrappers, which our parser catches.
- **Signed approvals and typed requests are same-user, best-effort.** The key lives in the developer's account; a process running as the developer that reads it can forge records.
- Glob/Grep checks apply to task-bound sessions; an unbound developer-level session may search the project (never credentials/state).
- GitHub branch protection, required reviews/CI and a least-privilege token remain the real boundary for publishing.
