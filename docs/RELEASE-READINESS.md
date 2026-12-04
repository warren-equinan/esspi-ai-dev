# Release-readiness report: ESSPI AI-Dev `0.1.0-beta.5` (private Beta)

Date: 2026-12-04. Tested on Ubuntu 24.04 / WSL2, Node 24. Nothing from Beta.4 has been committed, pushed, tagged or published, and no global Claude Code setting or installed plugin was changed (the installed plugin is Beta.3). Earlier reports are in git history and [archive/](archive/).

**What changed in Beta.4:** AI Blueprint's `git.landing: "pull-request"` is the standard Team Mode setup (Blueprint 1.12.0 or later, tested 1.17.0, pinned upgrade, one setup PR bound to a typed proposal id), parallel teams follow Blueprint's multiple-developer workflow (unique feature reservation, Blueprint's branch naming, one build plan, safe fast-forward of the local default branch), Blueprint's `/complete` runs once after verification, and the preview is required and bounded. See [CHANGELOG.md](../CHANGELOG.md).

**Security posture:** unchanged from Beta.2 (no OS confinement; guard hooks are best-effort) plus the trust decisions in [SECURITY-REVIEW.md](SECURITY-REVIEW.md) section 9: a pinned `npx` updater run with developer access, a setup PR authorized by a proposal-bound typed request, and Blueprint's own questions being skill text.

## Verdict
**No code blockers found by the automated suite for a private Beta**, subject to your approval to commit and push. The Beta.4 flow has **not** been exercised in a live multi-session Claude run; that is an open item, not a pass.

---

## A. Automated results (no live agent involved)

| Check | Result |
|---|---|
| TypeScript check (`tsc --noEmit`) | clean |
| Full test suite (`npm test`) | **235 / 235 pass** (0 fail, 0 skipped, 0 todo) |
| Spec lifecycle fix (new in Beta.5) | `tests/spec-complete.test.ts` (18): archives found committed/staged/modified/untracked, no trailing newline, fix specs, strict annotation, real changes still drift, `spec-recover` (gates, verification restoration, legacy stuck tasks, parallel worktrees, CLI). The simultaneous-start test was flaky (1 in 6) because of `git fetch` ref-lock contention; fixed and 0 failures in 15 stress runs |
| New Beta.4 tests | `blueprint-landing` (22): policy judge and merge, readiness gate (wrong value, old version, local-only edit, offline), queued hold, recovery not gated, feature reservation, branch mismatch, fast-forward / dirty / ahead / diverged, required preview and bounded retries and opt-out, manual stop, authorization revocation, setup plan and apply (typed approval naming the proposal, one PR, nothing pushed to the target, stray updater changes refused, existing setup branch refused), malformed config, the `/complete` guard window, skill text, and three simultaneous starts while the local default is behind |
| Strict validation (`npm run validate`) | passed (the LICENSE note below still applies) |
| Leaked background processes after the suite | 0 |

## A2. Real-component checks without a model (scratch repositories only)
- The **real pinned `create-ai-blueprint@1.17.0` updater** was run through `applyLanding` on a scratch project at Blueprint 1.9.0: the diff stayed inside the allowlist, `blueprint/config.json` kept its custom keys and gained `git.landing: "pull-request"`, the branch was pushed to a scratch origin and its main was unchanged. The scratch project then reported "Blueprint landing: READY" at 1.17.0.
- With the real CLI on that 1.17.0 baseline: three simultaneous `start` calls while the local default was behind all succeeded with distinct Blueprint-style branches and left local main equal to origin/main (this found and fixed a race, now covered by a test); a second team for an already reserved feature was refused.
- Real Blueprint 1.17 renamed the `doctor` and `status` skills to `blueprint-doctor` and `blueprint-status`; ESSPI now accepts both.

## B. Live agent results
**None for Beta.4.** Earlier live results do not cover the new flow. A live test needs your approval of a cost limit first.

## Limitations and open items
1. **No live run of the Beta.4 flow.** Not tested live: Blueprint 1.17's `/complete` in pull-request mode with pre-existing local commits; whether the model skips Blueprint's commit and landing questions (skill text, not enforceable; the guard still denies push, PR creation and merge); a material change after the spec was archived (the archived spec must be restored and a second `/complete` may be refused); the post-merge `/complete` verification (only if the session is still alive); real GitHub publishing and merge detection; three simultaneous real Claude sessions with previews and feedback.
2. **The monitor cannot wake an idle Claude session.** Idle teams are notified and, when safe, synchronized; each orchestrator re-synchronizes at its next checkpoint.
3. **Minor-change bounds limit size and location, not intent.**
4. **Plan Approval authorizes running the plan's preview command** with your own access. Read the Local preview block.
5. **The setup flow runs a pinned `npx` package with your access** and opens a pull request you must still review and merge.
6. **No OS confinement** (since Beta.2). Use `esspi permissions`, a low-privilege account or container, and GitHub branch protection.
7. **Plugin-directory submission:** `claude plugin validate --strict` reports `LICENSE_MISSING`; add a LICENSE before any public listing.
8. **Claude Code minimum version is not established**; native Windows and macOS are not validated. Blueprint versions other than 1.9 to 1.17 are untested.
9. The installed plugin is still **Beta.3**. Updating it requires your approval to commit, push and update.
