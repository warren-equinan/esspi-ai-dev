# Beta.15 implementation plan (approved)

Status: **all phases approved; release prepared as `0.1.0-beta.15` (beta pre-release).** The release is prepared in the working tree; the commit, tag, push and GitHub release are performed by the maintainer. See section 12.

Goal: a simpler ESSPI AI-Dev. Collaborative ticket sessions talk through Claude Code's own `SendMessage` / `ListAgents`; the ESSPI Mailbox is removed; the ESSPI Launcher VS Code extension is installed during `/esspi-ai-dev:setup`. The deterministic TypeScript coordinator keeps every decision that matters.

## 1. Principles

1. AI agents communicate and reason. The TypeScript coordinator validates and controls the workflow.
2. A native message is untrusted text. It can never be evidence of approval, plan approval, scope change, file ownership, development, verification, handoff, integration, PR approval or merge. The engine never reads message text. Every transition is decided from ESSPI state, Git and the approved plan.
3. No hybrid messaging, no replacement mailbox, no AI polling, no model call to detect anything.
4. User-defined permissions and organisation-managed policy are never weakened. If the developer's own settings restrict native messaging, ESSPI reports it; it does not bypass it.
5. ESSPI does not claim ticket isolation that it cannot verify (section 3).

## 2. Approved decisions

| Id | Decision |
|---|---|
| D1 | Remove the mailbox and every ESSPI-imposed restriction on `SendMessage` / `ListAgents`. Keep `isolatePeerMachines: true` on launched sessions as an additional safeguard. Keep a ticket-recipient check in the guard only if live validation shows that hooks can enforce it reliably. |
| D2 | The ticket lead relays important engine notifications through native messaging. Authoritative dependency, pause, cancel, delegation and integration states stay stored and enforced by ESSPI; workers re-check state at their existing checkpoints; a missed message never permits unauthorised work. Recovery instructions are printed when the lead is unavailable or a message is not delivered. |
| D3 | The bundled launcher VSIX is installed by `/esspi-ai-dev:setup` under the existing setup approval. Opt-out: `--without-launcher`. No setup PR or Git commit for a launcher-only change. |
| D4 | Launcher extension `0.3.0`. Plugin version unchanged until release preparation is approved. |

## 3. Native messaging: what is known

Detected from documentation and settings (not yet verified by live delivery):

- Works on Claude Code 2.1.224 or later (Linux, WSL 2), nothing to enable. A session reaches other local sessions over a per-session socket restricted to the same OS user.
- A message arrives as plain text, marked as from another session. It cannot approve anything; slash commands inside it do not run; permission prompts still fire. Idle sessions are woken by a new turn. The receiver rate-limits repeats, drops identical repeats and queues at most 50 messages.
- WSL 2 and native Windows sessions on the same computer cannot reach each other.
- Controls that exist: deny rules for the two tools, `crossSessionInbound` (`accept` / `hold` / `refuse`), `isolatePeerMachines`. None can restrict messaging to one ticket.

Not documented, therefore **not verified** (needs the maintainer's live validation): whether PreToolUse hooks run for these tools and what their input contains; whether any hook sees an incoming message; real cross-worktree delivery between launched sessions.

Consequence: ticket-scoped isolation of native messaging is **not enforced**. Sessions are named `ESSPI <ticket> team <N>` and `ESSPI <ticket> lead T<N>` so that they can be addressed, and workers are told to message only members of their own ticket. That is guidance, not enforcement.

## 4. Architecture

Removed: the mailbox module and its message/wake state, the `esspi mail` commands, the `ticket-mail` and `ticket-wake` hooks (including the `asyncRewake` waiter), the messaging deny policy and its session verification, the lead-restart flow, the `mailbox` config block and `ticket.requireMessagingDeny`, unread / wake rows in every view.

Kept: history, events, the session registry, liveness, launch records, delegation, ownership, handoff, integration, conflict handling, approvals, monitor, reporting.

Engine notifications (D2): the engine records every notification-worthy change as authoritative state and as an event. `esspi ticket integrate`, `pause`, `cancel` print what the lead should relay. Workers see the same facts through `esspi ticket status`, at session start, and at the handoff / sync checkpoints, where the engine re-validates from state and Git.

## 5. State compatibility and migration

Beta.14 reads state schemas 1 and 2 and refuses anything else; its sessions register an engine identity whose capabilities are re-derived from the plugin files.

- **Schema 3** = collaborative state written by a Beta.15 engine. Beta.14 engines refuse it by themselves (unsupported schema), so a Beta.14 session cannot operate on a Beta.15 ticket.
- Beta.15 moves a state to schema 3 only through the same guarded move that Beta.14 uses for schema 2: pre-flight (every Claude session in the repository and every linked worktree must verify as Beta.15-capable, capability `schema3`; unknown means refuse), content-addressed byte-exact backup, one atomic write.
- **Active Beta.14 tickets are never converted silently.** On a schema-2 state with a ticket that is not finished, Beta.15 refuses every ticket-scoped operation and says how to proceed: finish the ticket with Beta.14 (recommended), or close its sessions and run `esspi ticket migrate-beta15`, then restart each worker with `esspi ticket resume`.
- Independent teams are not affected while the state is schema 1 or 2.
- Historical mailbox data stays in `state.json`, byte for byte, and is never used for communication. Its **contents are not shown to agents**: `esspi ticket status` shows counts only. The developer can read `state.json` directly.
- Obsolete config keys (`mailbox`, `ticket.requireMessagingDeny`) are ignored; a one-time warning names them.
- Beta.13 still cannot read ticket state. There is no automatic downgrade.

## 6. Launcher installation (Phase 3)

- A versioned, verified VSIX is bundled inside the plugin folder (`launcher/`), with a manifest holding publisher/identity, version and SHA-256. The engine resolves it from the installed plugin, never from the project.
- Setup assesses: VS Code CLI, extension host (native Linux, Windows, Remote-WSL), installed identity and version, activation. A launcher change is part of the setup proposal and is covered by the existing approval id (package hash and version included).
- Installed and activated are reported separately; a stale heartbeat or the wrong workspace is never "ready"; a required window reload is stated.
- A newer installed version is never downgraded. Missing CLI, invalid VSIX, policy block or failure keep manual worker launching.
- Never downloads packages. Never changes SSH or provider credentials.

## 7. Phases

| Phase | Content |
|---|---|
| 1 | Remove mailbox, wake hooks and messaging policy. Schema 3 and the Beta.14 / Beta.15 guard. Migration notices. Adapt or retire tests. |
| 2 | Native communication: briefs, lead relay, availability report, `isolatePeerMachines`, guard decision after the hook question is answered. |
| 3 | Launcher 0.3.0, bundled VSIX, setup scope, installer, host detection, reporting. Developer-approval security and the **Awaiting Developer Approval** status. **Implemented, awaiting review (uncommitted).** See section 9. |
| 4 | Documentation: README (provider, SSH, credential and CI instructions preserved), architecture, security, migration guide. **Done, approved (uncommitted)**; see section 10. |
| 5 | Sequential regression (`--test-concurrency=1`), then a manual live-validation checklist for the maintainer. **Done, awaiting review (uncommitted)**; see section 11. |

Results, defects, security implications, compatibility results and remaining limitations are reported after each phase.

## 8. Testing policy

Offline engine tests; fake Claude and fake VS Code processes for launch and install paths; sequential runs only. Results are labelled: **proven offline**, **simulated**, or **needs live validation**. No paid model experiments, no installation into the maintainer's real VS Code, no stress tests.

## 9. Phase 3 as implemented (awaiting review; nothing committed, tagged, pushed or released; plugin version still `0.1.0-beta.14`)

**Developer-approval security.** `verifyPrompt` already required a transcript entry marked `origin.kind = "human"`. Phase 3 closes the one remaining shape-only path: a transcript in which *no* message carries an origin (an older Claude Code) used to be accepted by shape alone. With native cross-session messaging (Claude Code 2.1.224 or later, or a version that cannot be read) a message from another session can reach the same hook, so that path is now refused with an explicit instruction (update Claude Code, restart the session, type it again); nothing is recorded, the message is not used up, and the operation keeps waiting. A Claude Code that cannot deliver such messages keeps the old rule. Messages never approve plans, revisions, conflicts, PRs, repairs or setup, whatever origin they claim.

**Awaiting Developer Approval.** One pure module (`awaiting.ts`) names the approval a task owes: Plan, Revision, Conflict Resolution, PR Creation, Completion Repair, the spec-check decision, and (in setup) the Setup Approval. Compact monitor: `AWAITING DEV APPROVAL`; detailed monitor, reports, `esspi status` and `esspi pending`: `Awaiting Developer Approval`, always with the approval's name, the reason and the exact command. It is a view over existing state: no new state, transition, gate or identifier. It is per task, so one team waiting never pauses another; dependency waiting, failed verification and external PR review/merge are not reported as approval waits. `stages.json` is rewritten on every committed state change, so the status clears itself after a valid approval.

**Launcher 0.3.0.** Legacy mailbox/wake/messaging-policy code and the lead restart are gone. It accepts the five-argument launch spec, or seven arguments with exactly `--settings {"isolatePeerMachines":true}`; anything else is refused. Terminal creation, worktree selection, session identity, duplicate prevention and explicit resume are unchanged. Its heartbeat now also lists its window's folders, so setup can tell whether it runs for *this* repository.

**Bundled and installed by setup.** `plugins/esspi-ai-dev/launcher/` holds the reproducible VSIX and `manifest.json` (id, version, sha-256, size); `extensions/esspi-launcher/scripts/bundle-launcher.mjs` writes it and `--check` proves it equals a fresh build. `engine/launchersetup.ts` re-verifies the checksum, finds the VS Code CLI (never a Windows-side one), lists installed extensions, decides install / update / none / keep-newer (never a downgrade) / manual / declined, installs with `code --install-extension <file>` only (no `--force`, no setting touched), verifies by listing, and reports *installed* and *activated* separately (activated = fresh heartbeat, this version, this repository). The Setup Approval id is `sha(scope id | id@version#sha256)`: approving a proposal approves exactly that package. `setup-prepare` installs right after the approval is used; a launcher-only change is installed by `setup-check --apply` only when the typed request named the package, with no pull request, branch or commit. `--without-launcher` / `--with-launcher` (developer only) remember the choice in ESSPI's state. Every failure leaves manual launching and independent teams untouched.

**Known limits.** A real `code --install-extension`, window reload, and message delivery are not verified offline (live validation by the maintainer). Recipient scoping of `SendMessage` is still a brief-level rule, not an enforced one. The `code` found from a shell outside VS Code may have no live connection (stale IPC socket); setup then says to run it from VS Code's own terminal.

## 10. Phase 4 as written (awaiting review; nothing committed, tagged, pushed or released; plugin version still `0.1.0-beta.14`)

Documentation only: **no production code, hook, skill, agent, config or test file was changed in Phase 4.**

**README** keeps its structure. Changed: Beta.15 status note (unreleased; native delivery and automatic install not live-validated); step 1 (VS Code needed only for tickets; Windows vs WSL wording); Bitbucket repository-access-token and **Enable Pipelines** instructions; step 4 now describes automatic launcher installation under the Setup Approval, `--without-launcher` / `--with-launcher`, installed vs activated and Reload Window; Option B no longer asks for a restricted lead and describes native `SendMessage` / `ListAgents` (messages are notes, `isolatePeerMachines`, delivery and scoping unverified); the VS Code section is now "VS Code launcher" (automatic first, manual fallback second); Live Monitor drops unread/wake wording and gains **Awaiting Developer Approval**; approvals table and a developer-approval-provenance paragraph; commands table (`pending`, `ticket messaging`, `setup-check`, `doctor`, `recover`, `ticket resume`) and how developer-only commands are run; Updating (launcher update through setup, Beta.14 to Beta.15 notes); troubleshooting rows for launcher, "NOTHING WAS RECORDED", messaging and the removed mailbox (the "Lead session is unrestricted" row is gone); platform table.

**Diagrams.** README Option B and `ARCHITECTURE.md` (component, ticket flow): mailbox and wake-up replaced by Claude Code native messaging; launcher installation under Setup; the TypeScript coordinator remains the authority; approval gates, Blueprint, GitHub/Bitbucket, independent teams and ticket delegation are kept.

**Technical docs.** `ARCHITECTURE.md` (components, module table, a Beta.15 section), `SECURITY-MODEL.md` (provenance, native messaging, launcher installation), `ADVANCED-CONFIGURATION.md` (removed keys, launcher choice), `ADVANCED-COMMANDS.md` (ticket and setup/launcher commands, removed commands), `ADVANCED-TICKETS.md` (items 1, 8, 11 to 13, 18, 19), `ADVANCED-WORKFLOW.md`, `GITHUB-SETUP.md` and `BITBUCKET-SETUP.md` (state names, launcher paragraph, anchors), `GITHUB-ADVANCED.md`, `BITBUCKET-ADVANCED.md`, `PUBLISHING.md`, `DEVELOPMENT.md`, a historical banner on `BETA14-MANUAL-TESTING.md`, and the new `MIGRATION-BETA15.md`.

**Not done in Phase 4.** No CHANGELOG entry: `tests/release.test.ts` requires the newest entry to be the released version, so the entry was written during release preparation (section 12), together with the version bump. `BETA14-*` design and test records are historical and were not rewritten.

**Validation.** All 129 relative links and anchors in 26 documents resolve (scripted). Every documented `esspi` verb and `esspi ticket` subcommand exists in the CLI; the only remaining mentions of `esspi mail` and `esspi ticket lead-launch` are the "removed" statements. Mermaid diagrams checked structurally (no renderer installed). Targeted offline tests after the edits: `release` 4/4, `portability` 7/7, `extension-package` 8/8, `beta15-phase3` 20/20, `ticket-skills` 14/14, `bitbucket-ci` 25/25. The full regression was not run (Phase 5).

**Findings for review (production text, not changed).** `esspi help` does not list `setup-check --without-launcher|--with-launcher|--apply` or `ticket messaging-record`, and its `ticket` line omits `launch-spec` / `launch-report` (internal). `skills/setup/SKILL.md` line 16 still says "AWAITING YOUR APPROVAL" for the waiting state while the engine now prints "Awaiting Developer Approval (Setup Approval)".

## 11. Phase 5 as run (awaiting review; nothing committed, tagged, pushed or released; plugin version still `0.1.0-beta.14`)

**Consistency fixes (before the regression).** `esspi help` now lists `setup-check [--apply] [--without-launcher|--with-launcher]` and `ticket ... messaging-record [--note TEXT]`. `skills/setup/SKILL.md` says "Awaiting Developer Approval (Setup Approval)" instead of "AWAITING YOUR APPROVAL" (the setup guides were fixed in Phase 4). A sweep of plugin, extension, hook and skill text found no other user-facing reference to the mailbox, wake hooks, lead restart or `requireMessagingDeny`; what remains is migration/legacy handling, code comments, the `esspi mail` explanation stub and the two inert hook stubs. Historical docs (`BETA14-*`, `MASTER-PROMPT`, `SECURITY-REVIEW`) are kept.

**Results (all offline, sequential `--test-concurrency=1`, no model, no network, no real VS Code).**
- First full run: 877 tests, 876 pass, 1 fail, 0 skipped, 0 cancelled. The failure was a **stale assertion**, not a regression: `tests/complete-after-approval.test.ts` still expected the Blueprint Completion stage to read `failed / Blocked` after a non-material, never-published completion failure. Phase 3 deliberately shows that wait (repair attempts left) as `Awaiting Developer Approval`, and `tests/beta15-phase3.test.ts` already pins it. The assertion now expects `awaiting` / `Awaiting Developer Approval`. No check was removed or loosened.
- Final full run after the fix and the text changes: **877 tests, 877 pass, 0 fail, 0 skipped, 0 cancelled** (86 files, about 8.4 minutes).
- `tsc --noEmit` clean. `claude plugin validate --strict` passed for the marketplace, the plugin, its skills and its agents.
- Extension: `bundle-launcher.mjs --check` (bundle equals a fresh reproducible build), `sha256sum -c release/SHA256SUMS` OK, plugin bundle and `manifest.json` carry the same SHA-256 (`6729fcd6...1140 (Phase 5 build; the release build is 82c299f1...07d1 after the extension README update)`, 27,839 bytes); `smoke.mjs --vsix` reports the VSIX identical to a fresh build (its install and activation checks fail only because the real VS Code still has the older 0.2.0 files, which is expected before setup updates it). Launcher install, update, decline, keep-newer and failure paths are covered by `beta15-phase3`, `launcher-extension`, `launcher-smoke` and `extension-package` with fake `code`.
- Documentation: 133 relative links and anchors in 27 files resolve; every documented `esspi` verb and `esspi ticket` subcommand exists; the only `esspi mail` and `lead-launch` mentions are "removed" statements.
- Plugin version, tag `v0.1.0-beta.14` (4061ad1) and HEAD (c27a603) unchanged. CHANGELOG untouched (release preparation).

**Coverage map (existing suites, all green).** Independent teams: `flow`, `gates`, `core`, `queue`, `verification-reuse`. Tickets: `ticket-lifecycle`, `ticket-wiring`, `ticket-skills`, `ticket-security`, `ticket-lock`, `delegation*`, `worker-scope`, `parentlock-merges`, `e2e-ticket`, `e2e-mixed`. Parallel: `parallel-teams`, `completion-concurrency`, `e2e-scenarios`. Native messaging: `beta15-phase2`. Developer-only approval and provenance: `beta15-phase3`, `phase8-security`, `phase9-security`, `privileged-requests`, `guardrails-beta14`, `e2e-security`. Awaiting status: `beta15-phase3`, `statusline`, `ticket-monitor`, `complete-after-approval`. Launcher: `beta15-phase3`, `launcher*`, `extension-package`, `setup-beta7`. GitHub and Bitbucket: `provider`, `bitbucket*`, `hosting`, `remote-hosting`, `api-budget`, `publish-hardening`. PR monitoring and conflicts: `monitoring`, `sync`, `conflict-*`, `planmerge`. Blueprint completion, precheck and repair: `complete-after-approval`, `complete-repair`, `spec-*`, `blueprint-landing`. History, reports, metrics, recovery: `history`, `report-final`, `metrics`, `ticket-report-metrics`, `e2e-metrics`, `recover`, `e2e-recovery`. Migration and compatibility: `beta15-phase1`, `schema-migration`, `beta14-compat`, `beta12-compat`, `identity`. Guardrails: `shell-guard`, `guard-messages`, `permissions`, `security-review`, `integrity`.

**Manual checklist:** `docs/BETA15-MANUAL-TESTING.md`.

**Remaining limitations.** Real native message delivery and recipient behaviour; a real `code --install-extension`, window reload and terminal creation; a real ticket with live models and a real PR on GitHub and Bitbucket; Windows-native behaviour; Claude Code versions other than the one on this machine. A completion failure with repairs left is displayed as awaiting the developer's repair request even when `esspi complete-repair --plan` would say a repair is not possible; the reason line points to that read-only plan.

## 12. Release preparation (version `0.1.0-beta.15`; commit, tag, push and release are the maintainer's)

- Version `0.1.0-beta.14` -> `0.1.0-beta.15` in `package.json`, `package-lock.json` (two places), `plugin.json`, the README header and install check, the setup guides' version checks, the Bitbucket marketplace verification steps and the engine's delegation stamp (`PLUGIN_VERSION`). Test fixtures that model a Beta.14 plugin keep `0.1.0-beta.14` on purpose. The launcher extension stays `0.3.0`.
- CHANGELOG entry `0.1.0-beta.15` added, with the 877/877 result and the pending-manual-validation disclosure. `docs/PUBLISHING.md` has the Beta.15 release checklist. The "in development" banners in the docs were replaced by "developer preview".
- Cleanup: the two inert hook stubs (`hooks/ticket-mail.mjs`, `hooks/ticket-wake.mjs`) are left for the maintainer's `git rm`; the two tests that look at them accept a missing file. The shell guard's name list still includes them (harmless, a protective pattern). Legacy handling of Beta.14 mailbox data is kept on purpose for the migration.
- Final checks run (targeted only, as instructed): version consistency (`release`), type check, strict validation, `release` and `portability` tests, the launcher bundle check and checksum, the delegation and ticket suites that touch the changed constant, and the documentation link and command checks. The full regression was not re-run: production behaviour is unchanged (a version string and a test that now tolerates deleted stubs).

