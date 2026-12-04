# Release-readiness report: ESSPI AI-Dev `0.1.0-beta.3` (private Beta)

Date: 2026-12-04. Tested on Ubuntu 24.04 / WSL2, Node 24. Nothing has been committed, pushed, tagged or published, and no global Claude Code setting or installed plugin was changed (the installed plugin is still Beta.2). The Beta.2 and Beta.1 reports are in git history and [archive/](archive/).

**What changed in Beta.3:** the simplified human-in-the-loop workflow. The developer decides at four points only (Plan Approval, conditional Revision Approval, PR Creation Approval, manual merge). After Plan Approval, development, TDD, testing, independent verification, conditional advanced review and safe sync are automatic; the approved localhost preview then starts by itself and its URL arrives with the final report and the PR request. Feedback after the preview is routed as minor (automatic, bounded), substantive (Revision Approval) or material (Plan Approval), with unlimited cycles. Branch monitoring, notification and safe synchronization run in the background without commands. See [CHANGELOG.md](../CHANGELOG.md).

**Security posture:** unchanged from Beta.2 (no OS confinement; guard hooks are best-effort) with two new trust decisions documented in [SECURITY-REVIEW.md](SECURITY-REVIEW.md) section 8: Plan Approval authorizes the preview shown in the plan, and engine-bounded minor changes run without a second approval.

## Verdict
**No code blockers found by the automated suite for a private Beta**, subject to your approval to commit and push. The Beta.3 flow has **not** been exercised in a live multi-session Claude run; that is an open item, not a pass.

---

## A. Automated results (no live agent involved)

| Check | Result |
|---|---|
| TypeScript check (`tsc --noEmit`) | clean |
| Full test suite (`npm test`) | **195 / 195 pass** (0 fail, 0 skipped, 0 todo), two consecutive full runs after the last change. One flaky test (the watcher crash test could kill the watcher while it held the state lock, and a lock left by a dead owner is recovered only after its 30 s lease) was made deterministic and rerun 8 times green |
| New Beta.3 tests | `feedback-loop` (11), `auto-preview` (7), `monitoring` (6), `workflow-skills` (3) |
| Strict validation (`npm run validate`: marketplace, plugin, skills, agents, portability) | passed (the LICENSE note below still applies) |
| Leaked background monitors after the suite | 0 (tests set `ESSPI_NO_WATCHER=1`; the watcher tests start and stop their own) |

Covered by the automated suite with a fake provider, stub `gh` and local Git repositories:
- minor feedback applied without Revision Approval; substantive and material routing; unlimited feedback cycles; bounded autonomous repair; `reject pr` without feedback pauses and refuses publish; a stale PR approval after every cycle; the revision and verification history in the report;
- the minor-change bounds, including out-of-bounds and security-sensitive files, the per-cycle and cumulative caps, and splitting a substantive change into small ones;
- the task-scoped preview authorization: required, bound to the plan hash, refused when the command, manifests or env files differ, not combinable with `--live`, `--install`, `--allow-shared-services` or `--port`; port retention on refresh;
- conflicts decided as revisions (`approve conflicts` alias); the watcher's ACTIVE/INACTIVE reporting, notifications delivered once, auto-sync restricted to idle clean teams and conflicts never auto-resolved;
- skill and agent text for the four-stop lifecycle (no invented stops, no added agents).

## B. Live agent results
**None for Beta.3.** The Beta.2 live results (13 `haiku` sessions, about $0.08) do not cover the new flow and are not evidence for it. A live multi-session test needs your approval first.

## Limitations and open items
1. **No live run of the Beta.3 flow** (feedback loop, automatic preview with real agents, the monitor with a real GitHub remote). Real GitHub publishing and authenticated Storyblok operations remain untested.
2. **The monitor cannot wake an idle Claude session.** Idle teams are notified and, when safe, synchronized; each orchestrator re-synchronizes at its next checkpoint. `esspi status` states plainly when monitoring is inactive.
3. **Minor-change bounds limit size and location, not intent**; security-sensitive path detection is name-based. A fresh independent verification and a fresh PR approval always follow.
4. **Plan Approval authorizes running the plan's preview command** (possibly agent-written code) with your own access. Read the Local preview block.
5. **No OS confinement** (since Beta.2). Use `esspi permissions`, a low-privilege account or container for stronger limits, and GitHub branch protection.
6. **Plugin-directory submission:** `claude plugin validate --strict` reports `LICENSE_MISSING`; add a LICENSE before any public listing.
7. **Claude Code minimum version is not established**; native Windows and macOS are not validated.
8. The installed plugin is still **Beta.2**. Updating it requires your approval to commit, push and update.
