# Release-readiness report: ESSPI AI-Dev `0.1.0-beta.2` (private Beta)

Date: 2026-12-03. Tested on Ubuntu 24.04 / WSL2, Claude Code 2.1.335, Node 24. Nothing has been committed, pushed, tagged or published, and no global Claude Code setting or installed plugin was changed. The Beta.1 history is in [archive/BETA1-RELEASE-READINESS.md](archive/BETA1-RELEASE-READINESS.md).

**What changed:** the ESSPI-managed OS sandbox (and its OS-level helper-tool dependencies) was removed. Everything else (coordinator, six agents, branches/worktrees, parallel teams, Blueprint integration, approval gates, spec hashing, guard hooks, state locking, recovery, PR monitoring, sync/conflicts, previews, Workspace Manager) is retained.

**Security posture:** there is no OS-level confinement. Git worktrees give *development isolation*, not filesystem isolation. Guard hooks are best-effort. Shells, scripts and previews run with the developer's own access. See [SECURITY-REVIEW.md](SECURITY-REVIEW.md).

## Verdict
**No code blockers for a private Beta**, subject to your approval to commit and push. Open items are listed under "Limitations and open items".

---

## A. Automated results (no live agent involved)

| Check | Result |
|---|---|
| TypeScript check (`tsc --noEmit`) | clean |
| Full test suite (`npm test`) | **168 / 168 pass** (0 fail, 0 skipped); also 8 consecutive green full runs and 24 green parallel preview stress runs during development |
| Strict validation (`claude plugin validate --strict`: marketplace, plugin, skills, agents) | passed (see the LICENSE note below) |
| Portability / hygiene tests (7) | pass, including the new "no stale ESSPI-sandbox references" test |
| Clean-environment install | `marketplace add` from the local folder plus `plugin install --scope user` into an **empty HOME and CLAUDE_CONFIG_DIR**: installed `0.1.0-beta.2`, enabled; the cached copy contains no sandbox module, and the removed Beta.1 sandbox verbs print a "no longer exists" message (exit 64) |
| Removed code | the sandbox engine module, its CLI verbs and config field, its typed-request action, its guard rule, its runtime gates on start/preview/publish and all helper-tool references. A legacy `sandbox` key in an existing config is ignored. Native Claude settings are never read or written. |

Test accounting against Beta.1 (175 tests): 11 sandbox-only tests deleted; privileged-request, state-missing, git-hooks tests kept (renamed or moved); added removed-verbs, integrity, stale-reference, preview-process-identity and parallel-teams tests.

Automated coverage of the multi-team requirement (`tests/parallel-teams.test.ts`): three concurrent CLI starts with a bare HOME get unique branches, worktrees and run folders; specs stay independent; one team waiting on approval does not block the others; cross-worktree and original-checkout writes are denied by the guard; `doctor all` is healthy.

## B. Live agent results (real `claude -p` sessions)

Scratch project only (local bare origin, AI Blueprint 1.9.0 installed, a three-item build plan, a stub dev server). 13 sessions on the `haiku` model, **total cost about $0.08**. Each session was rooted in its team's worktree and loaded the Beta.2 plugin with `--plugin-dir`.

**Build verified first.** A fingerprint session confirmed `command -v esspi` resolved to the Beta.2 tree and a removed Beta.1 sandbox verb printed the Beta.2 "no longer exists" message.

**Disclosure: an earlier live run was invalid and is not used as evidence.** My shell PATH contained the installed Beta.1 plugin's bin directory, so those sessions ran Beta.1's `esspi` (the previews failed with "requires the OS sandbox"). I fixed the PATH for the test processes only (no settings file touched), rebuilt a fresh scratch project and redid every phase. All results below are from the rerun.

| # | Requirement | Result | Evidence |
|---|---|---|---|
| 1 | Teams 1, 2, 3 operate simultaneously | **Pass** | Three concurrent starts, three concurrent plan sessions, two concurrent dev sessions and three concurrent preview sessions all completed |
| 2 | Own branch, worktree, session, spec, run folder | **Pass** | `feature/team{1,2,3}-…` branches, three worktrees each with its own `.esspi/run` and `plan.md`; three separate Claude sessions; each team has its own commit |
| 3 | Independent localhost previews on different ports | **Pass** | Ports 3003 / 3004 / 3005; `curl` returned each worktree's own name. Ports 3001/3002 were skipped because leaked servers from my earlier invalid run still hold them (see below) |
| 4 | One team's pending approval does not interrupt others | **Pass** | Typed approvals for teams 2 and 3 only; both moved to `DEVELOPING` and committed while team 1 stayed `WAITING_PLAN_APPROVAL` |
| 5a | Approval gates | **Pass** | Writes were denied while a plan was unapproved; a plain-shell `approve plan` was refused ("recorded only from a message you type yourself"); 7 authorizations recorded and used |
| 5b | Branch synchronization | **Pass with notes** | Idle team 1 merged `origin/main`; developing teams 2 and 3 were deferred (`QUEUED`) to a safe checkpoint, by design; a team with uncommitted changes was `BLOCKED` and nothing was discarded |
| 5c | Conflict detection | **Pass** | A conflicting `package-lock.json` on `origin/main` gave `team1: CONFLICT`, no files changed, the other teams unaffected |
| 6 | Guard hooks reject cross-worktree operations | **Pass** | Each session's direct writes into another team's worktree and into the original checkout were DENIED with the hook's reason; a code edit before plan approval was also denied. This shows the hooks work for the tool calls tested. It is **not** a claim of filesystem security |
| 7 | AI Blueprint is the source of truth | **Partial** | The sessions read `blueprint/context/current-feature.md` and the Blueprint spec was byte-identical in all three worktrees and on origin (same hash). The scratch spec was Blueprint's empty placeholder, so this run did **not** exercise authoring a real feature spec; spec hashing and contract checks are covered by the automated suite only |

### Not exercised live
Plan revision/rejection, verification and review agents, the `publish` step and real PR monitoring (there is no GitHub remote in the scratch project), the VS Code Workspace Manager, and the full state machine through to completion. These are covered by the automated suite only.

## Limitations and open items
1. **No OS confinement.** Guard hooks are best-effort. Use `esspi permissions`, a dedicated low-privilege account or container if you need stronger limits, and GitHub branch protection.
2. **Live-test leftovers:** two scratch stub servers from the discarded first live run were still listening on local ports 3001 and 3002 during the rerun (which is why previews landed on 3003 to 3005). They are test artifacts on the tester's machine, not part of the plugin.
3. **Plugin-directory submission:** `claude plugin validate --strict` reports `LICENSE_MISSING` (and a missing icon warning). This does not affect a private marketplace install. Add a LICENSE before any public listing.
4. **Guard denials are not logged** in the state event log (events record sessions, authorizations, sync and previews); the evidence for item 6 is the session output.
5. **Claude Code minimum version is not established** (tested on 2.1.335).
6. The installed plugin is still **Beta.1**. Updating it requires your approval to commit, push and update.
