# Release-readiness report: ESSPI AI-Dev `0.1.0-beta.1` (private Beta)

> **HISTORICAL (0.1.0-beta.1). Not current.** This describes the ESSPI-managed OS sandbox that was **removed in 0.1.0-beta.2**. Its results do **not** apply to Beta.2 and give no protection there. It is kept so the security findings (agent shells could read credentials and write outside the project without OS confinement, cross-worktree access, unconfined `esspi` and preview processes) stay on record. Current posture: [../SECURITY-REVIEW.md](../SECURITY-REVIEW.md).


Date: 2026-12-03. Nothing has been pushed, published or installed into any real Claude Code configuration. Your global Claude Code settings were not changed.
All verification below was run on Ubuntu 24.04 / WSL2 with Claude Code 2.1.335, Node 24, bubblewrap 0.9.0, socat 1.8.0.

## Verdict
**No code blockers.** The release candidate is ready for a private Beta **once you resolve the two decisions under "Blockers"** (repository owner, and your approval to create and push).
Three things I would not skip before inviting testers are listed under "Before the first tester".

## Evidence

| Check | Result |
|---|---|
| Full test suite | **175 / 175 pass**, 0 skipped, 0 todo. Ran 5 times in a row in a clean environment (empty `HOME`, no global git identity) and 2 times in the development tree. |
| Concurrency | Concurrency, lock, lease and double-claim tests are part of the 175 and passed in every run. One transient failure was seen once (see "What the review found", item 7); it did not recur in 5 later full runs. |
| Security tests | `security-review`, `shell-guard` (about 200 attempts), `excluded-commands` (9), `sandbox`, `search`, `gates`: all pass. |
| Type check | `tsc --noEmit` (strict, `erasableSyntaxOnly`): **0 errors**, from a fresh clone after `npm install`. |
| Plugin validation | `claude plugin validate --strict` passes for the marketplace, the plugin, `skills/` and `agents/`; `npm run validate` also passes its 6 portability and hygiene tests. |
| TODO review | 0 TODO/FIXME markers; 0 skipped or todo tests (the "remaining TODO tests" no longer exist; every test is live). |
| Clean-environment install | In an empty `HOME` and `CLAUDE_CONFIG_DIR`: `claude plugin marketplace add <clone>`, then `claude plugin install esspi-ai-dev@esspi-marketplace` succeeded (`Version: 0.1.0-beta.1`, enabled). The installed `esspi` ran in a fresh git repo: `help` works, `start` is **refused** while the sandbox is not configured (the fail-closed default), `sandbox-check` reports exactly what is missing. The clone's own `npm test` and `npm run validate` pass. |
| Git hygiene | Release-candidate rehearsal at `v0.1.0-beta.1`: 90 files; **0** sensitive file names; **0** secret-shaped strings; **0** personal data or machine-specific paths. `.gitignore` covers credentials, runtime state, worktrees, run folders, logs, `.code-workspace` files and benchmark output (checked by a test). |
| Sandbox | Verified earlier on real sessions (docs/SANDBOX-TEST.md) and re-verified for the exclusion in the Beta work: untyped privileged verb refused, typed accepted once, reuse refused; chained commands after `esspi` stay sandboxed. |

## Requirements checklist

| # | Requirement | Status |
|---|---|---|
| 1 | Tests, concurrency, security, types, validation | Done (above). |
| 2 | TODO tests and release blockers | None remaining; blockers below. |
| 3 | Security review of `excludedCommands: ["esspi *"]` | Done: docs/EXCLUDED-COMMANDS.md. Found and fixed an unconfined file read (item 1). |
| 4 | Agents cannot bypass the sandbox via privileged verbs or self-approve | Done and tested: typed-request gate, approvals only from the hook, sandbox policy changes need a typed request. |
| 5 | Private-GitHub-ready configuration | Done: relative plugin source, repository and homepage URLs set. **The GitHub source itself has not been exercised** (see Blocker 3). |
| 6 | Clean-environment install | Done from a local folder source (see Blocker 3 for why not from GitHub). |
| 7 | Credentials, runtime state, worktrees, logs excluded from Git | Done and tested. |
| 8 | Documentation | README (install, setup, sandbox configuration, commands, recovery, update, cleanup, uninstall, limitations), CHANGELOG.md, docs/EXCLUDED-COMMANDS.md, SECURITY-REVIEW.md, SANDBOX-TEST.md, PUBLISHING.md, this report. |
| 9 | Limitations documented | The four you listed are at the top of the README, in the CHANGELOG and in docs/EXCLUDED-COMMANDS.md. |
| 10 | Fail-closed sandbox for the Beta | Done: required by default; `start`, `publish`, `preview` and queued activation refuse until ready; relaxing it needs a typed request. |
| 11 | Architecture preserved | Yes. No new agents, no new workflow. Added only `engine/authorize.ts` (the typed-request gate) and small hardening edits. |

## Blockers (need you)

1. **Repository owner.** You named `https://github.com/warren-equinan/esspi-ai-dev`, a personal account, but earlier described a *company-owned* private marketplace. The URL appears in `plugin.json`, the README and the install commands. If the owner changes, it is a one-line edit in each place. Please confirm.
2. **Your approval to create the private repository and push.** I have not created it, added a remote or pushed. After approval the steps are in docs/PUBLISHING.md.
3. **The GitHub-sourced install has not been tested**, and cannot be before the push. Claude Code 2.1.335 rejected `file://` and bare-repository sources, so the clean-environment install used a local folder; the plugin and marketplace manifests are identical for both and pass strict validation, but I have not proven the `owner/repo` path with your credentials. **Plan:** after the push, repeat the clean install from `warren-equinan/esspi-ai-dev` in a throwaway `CLAUDE_CONFIG_DIR` before telling anyone to use it.

## Before the first tester (not blockers for the repository, but not optional for use)
- **Apply the sandbox settings.** I changed nothing global. Each developer merges `esspi sandbox-check --settings` into their own settings and installs `bubblewrap` and `socat`. Without that, ESSPI will (correctly) refuse to start work.
- **Try `publish` against a throwaway private repository.** Real GitHub PR publishing is untested; only the fake provider and a stub `gh` were exercised.
- **Run one authenticated Storyblok operation under the sandbox** (untested), and use only Ubuntu/WSL2 machines (native Windows and macOS unvalidated).

## What the review found and fixed
1. **Unconfined file read in an excluded command.** `esspi verify-record <team> <file>` read any path an agent named, outside the sandbox. Now confined to the team's own run folder and worktree (symlinks resolved); parse errors no longer echo content. Test added.
2. **Git hooks could run outside the sandbox** (agent-writable worktrees plus `git merge`/`push` by `esspi`). All ESSPI git calls now run with hooks disabled. Test added and shown to fail without the fix.
3. **Agent-reachable policy downgrade and unconfined verbs** (`preview`, `workspace`, `sandbox optional`, `setup --apply`). Now need a request the developer typed; signed, single-use, time-limited, flag-scoped. Tests added; verified live.
4. **Sandbox was optional by default.** Now required by default.
5. **`npm run check:types` failed in a fresh clone** (missing `@types/node`). Dev dependencies declared with a lockfile; the plugin itself still has none.
6. **Tests depended on the developer's machine**: a prerelease version string, a `HOME` outside `/home`, a global git identity, a `TMPDIR` restore bug that polluted later tests, and **fixed preview ports 3001 and up**. All made hermetic.
7. **Transient failure, root cause not fully established.** One full-suite run in the clean tree failed one preview test and later runs showed ports 3001 and 3002 held by two leftover stub dev servers. The tests assumed those ports were free (now fixed) and a *failing* preview test can leave its stub server running. No server was left by any passing run. I could not reproduce the original failure in 5 subsequent full runs, so I am reporting it rather than claiming it is explained.

## Residual risks (accepted for the Beta, documented)
- Excluded commands run outside the sandbox. An authorized `preview` (and `--install`) runs agent-written project code with your file access; read the diff first.
- The shell guard and hooks are guardrails, not a security boundary; GitHub branch protection and a least-privilege token are.
- `esspi` and the agents share your OS user.
- No real benchmark has been run; there are no measured savings figures.
- No LICENSE file: acceptable for a private repository (`"private": true` in the dev package).

## Housekeeping on this machine
- Two stub dev servers left by my failed test reruns are still running (`node server.js --port 3001` and `--port 3002`, PIDs 528734 and 531954, working directories under `/tmp/esspi-test-*`). My attempt to stop them was declined, so I left them; they harm nothing but occupy those two ports. Stop them yourself with `kill 528734 531954` if you want the ports back.
- Scratch copies for the clean-install rehearsal are in `/var/tmp/esspi-clean`, `/var/tmp/esspi-rc2` and `/var/tmp/esspi-rc3`; they are outside the project and safe to delete.
