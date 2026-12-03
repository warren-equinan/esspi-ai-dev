# Security review: `sandbox.excludedCommands: ["esspi *"]`

> **HISTORICAL (0.1.0-beta.1). Not current.** This describes the ESSPI-managed OS sandbox that was **removed in 0.1.0-beta.2**. Its results do **not** apply to Beta.2 and give no protection there. It is kept so the security findings (agent shells could read credentials and write outside the project without OS confinement, cross-worktree access, unconfined `esspi` and preview processes) stay on record. Current posture: [../SECURITY-REVIEW.md](../SECURITY-REVIEW.md).


**Why the exclusion exists.** `esspi` has to read and write its own state (`~/.esspi-ai-dev/`, which the sandbox hides from agents), talk to GitHub through your `gh`
login, and run `git merge`/`push`. Inside the sandbox it would see an empty state folder and no credentials. Claude Code's `excludedCommands` runs a matching
command outside the sandbox, so `esspi *` is the one deliberate hole. Everything below is about making that hole small.

**Honest summary:** the exclusion is acceptable for the private Beta *because* of the controls below, all covered by tests (`tests/excluded-commands.test.ts`,
`tests/sandbox.test.ts`, `tests/shell-guard.test.ts`) and checked live on Claude Code 2.1.335. It is **not** a hardened boundary: `esspi` runs as you, and
anything it does is outside the sandbox. Treat the sandbox as the second layer and GitHub branch protection as the real boundary for publishing.

## What the exclusion covers (verified live)
Only a command that is *exactly* `esspi <arguments>`. A chain (`a && esspi ...`), pipe, redirect or `$(...)` that contains `esspi` stays **sandboxed**, so nothing can
ride along with an unconfined call. The tested case was `esspi paths; touch <outside file>`: the `touch` was blocked.

## Review by area

| Area | Risk | Control | Evidence |
|---|---|---|---|
| **Command arguments** | An agent passes a path or flag so `esspi` reads or writes something it should not. | Files named on the command line (`plan-submit`, `verify-record`, `revisions-submit`, `report-prepare`, `conflict-propose`) are read **only** from that team's own run folder and worktree, symlinks resolved first, 1 MB cap; parse errors never echo file content. A `verify-record` read was unconfined until this review and is now confined. | `readTaskFile`/`readSubmitted`; test "files an agent names to unconfined esspi..." |
| **Executable integrity** | An agent plants its own `esspi` earlier on `PATH` (in the repo or `$TMPDIR`), or `PATH` has an empty/relative entry, so "esspi *" runs agent code outside the sandbox. | `esspi sandbox-check` (and the readiness gate) flag an `esspi` that resolves inside the repository or `$TMPDIR` and any empty or relative `PATH` entry. The plugin's `bin/` lives in Claude Code's plugin folder, outside the project. | test "integrity of the unconfined binary" |
| **Team ownership** | Team 1's session acts on team 2. | Per-session binding by the worktree the session runs in: team-bound verbs (`plan-submit`, `verify-record`, `advance`, `publish`, `stop`, ...) are refused for another team; a team may not edit another team's worktree or run folder, and may not search it. Role rules decide which agent may call which verb. | `tests/shell-guard.test.ts`, `tests/security-review.test.ts` |
| **Approval enforcement** | An agent approves its own plan, revision or PR. | Approvals are recorded **only** by the `UserPromptSubmit` hook from a line *you typed*, signed with a key under `~/.esspi-ai-dev/keys/` (hidden from agents by `denyRead`), bound to the exact content hash, single-use and revoked when the code changes. Prompts coming from a sub-agent, or text that is not the first line of your message, never create one. `esspi` itself has no approve verb. `approve pr` allows push + PR only; ESSPI never merges. | `tests/gates.test.ts`, `tests/excluded-commands.test.ts` |
| **Privileged verbs (the new gate)** | An agent calls an unconfined verb that widens its own freedom: `preview` (starts project code outside the sandbox), `workspace open/enable/disable`, `sandbox optional` (turns the requirement off), `setup-check --apply`. | Each needs a **typed developer request** recorded by the hook: signed, valid for 10 minutes (60 for `setup --apply`), **one use**, scoped to the team and flags you typed (`--live` does not cover `--install`). Without it `esspi` refuses and prints the exact line to type. | tests "privileged verbs are REFUSED...", "a typed request ... works ONCE, and expires", "cannot be forged or widened", "no other route" |
| **Sandbox downgrade** | An agent switches the requirement off, or starts work while the sandbox is not ready. | The Beta default is **required** (fail closed). `sandbox optional` needs a typed request. `ESSPI_SANDBOX_REQUIRED=0` changes only the *default* (for CI/tests) and never overrides an explicit setting. `start`, `publish`, `preview` and queued activation all re-check readiness; the SessionStart hook warns. | tests "SECURE BY DEFAULT", "every unconfined entry point re-checks..." |
| **Git hooks** | Worktrees are agent-writable, so a `pre-push`/`post-merge` hook there would run **unsandboxed** when `esspi` merges or pushes. | Every git process ESSPI starts runs with `core.hooksPath=/dev/null` through `GIT_CONFIG_*` environment variables. | test "git hooks that live in the (agent-writable) worktree never run..." (proved to fail without the fix) |
| **Credential access** | `esspi` is unconfined, so it could print or read secrets. | Audited: `esspi` never prints the environment or reads credential files; the only secret it uses is the approval key (to sign and verify). It passes the *inherited* environment to `git`/`gh` so your own login works; that environment is not logged, and all logged and shown text is redacted for URL credentials and token shapes. Remote URLs are shown with credentials removed. | grep audit of `engine/`; `redact()` tests |
| **Preview processes** | `preview` starts the team's dev server **outside** the sandbox, and that code (`package.json` scripts, dependencies) was written by an agent. | Requires your typed request; only runs code that passed verification and is unchanged since; binds `127.0.0.1` on a free port; the server environment is scrubbed of tokens and credentials; `--install` and `--allow-shared-services` are separate flags that you must type; capped number of previews; stopped on cancel and cleanup. **Residual risk:** once you type `preview`, that server runs with your user's file access. Read the diff first, or run the project's own dev server inside a sandboxed Claude Code session instead. | `tests/preview.test.ts`, `tests/excluded-commands.test.ts` |

## Known gaps (accepted for Beta, stated plainly)
1. **Preview and `--install` run unsandboxed** after you authorize them (above). This is the largest remaining exposure.
2. **`esspi` reads a few `ESSPI_*` environment variables** (for tests and CI: state location, the default for the sandbox requirement, binary lookup). The guard **denies** any agent command that sets one (`ESSPI_SANDBOX_REQUIRED=0 esspi ...`, `export ESSPI_...`, `env ESSPI_STATE_HOME=... esspi ...`; tested), and a prefixed command is a different command string than `esspi *`. I did not separately test live whether Claude Code applies the exclusion to a command with an environment prefix; the guard denial is what the claim rests on. Variables set in *your own* shell are yours to control.
3. **Guard parsing is a guardrail.** The shell guard judges command text; runtime assembly (a script that builds a command) is out of its sight. The sandbox covers that for filesystem and network, but excluded commands bypass it.
4. **Same OS user.** `esspi` and the agents run as you. A separate user or container is the only complete answer and is out of scope for the Beta.
5. **Native Windows and macOS** are not validated, so the sandbox statements above are verified on Ubuntu 24.04 / WSL2 only.

## What to do as a developer
- Put the settings from `esspi sandbox-check --settings` into your own Claude Code settings (ESSPI never writes global settings).
- Keep `esspi` coming from the plugin install. Do not put a project folder or `$TMPDIR` on `PATH` ahead of it.
- Read a team's diff before typing `preview`.
