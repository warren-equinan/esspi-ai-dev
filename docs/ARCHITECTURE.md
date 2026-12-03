# ESSPI AI-Dev: architecture (as built, Phases 0-4)

## Ownership
- **Main Coordinator** = the `esspi` CLI (`engine/*.ts`) + hooks. Deterministic TypeScript, **no model calls**, no daemon. One logical authority
  per repository via a cross-process lock; state at `~/.esspi-ai-dev/<repoId>/` (`repoId` = hash of the git common dir, identical from every worktree).
- **Team Orchestrator** = the Claude session of each team (the `team` skill). It spawns on-demand agents: `code-scout` (Haiku), `planning`,
  `development`, `verification` (Sonnet), `advanced-review` (Opus, only when risk warrants), `setup`. Git automation is scripts.
- **GitHub** is the real boundary for remote actions. Hooks are guardrails (see "Limits").

```mermaid
flowchart TB
  Dev["Developer"] --> S1["Terminal 1: Claude session, team 1 (worktree 1)"]
  Dev --> S2["Terminal 2: Claude session, team 2 (worktree 2)"]
  S1 & S2 --> CLI["esspi CLI: lock + atomic state"]
  S1 & S2 -.every tool call.-> G["PreToolUse guard"]
  Dev -.typed decisions.-> A["UserPromptSubmit approvals hook"] --> CLI
  CLI --> ST[("state.json, events.jsonl, signed approvals")]
  CLI --> GIT["git: worktrees, merge-tree, merge"]
  CLI --> P["Provider: GitHub via gh"]
```

## Gates (all enforced in code, fail closed)
```mermaid
stateDiagram-v2
  [*] --> INITIALIZING
  INITIALIZING --> PLANNING
  PLANNING --> WAITING_PLAN_APPROVAL: plan-submit
  WAITING_PLAN_APPROVAL --> DEVELOPING: human approve plan
  DEVELOPING --> VERIFYING
  VERIFYING --> PROPOSING_REVISIONS: findings or failed required check
  PROPOSING_REVISIONS --> WAITING_REVISION_APPROVAL
  WAITING_REVISION_APPROVAL --> REVISING: human approve revisions
  REVISING --> VERIFYING: bounded retries
  VERIFYING --> PREPARING_FINAL_REPORT: required checks passed
  PREPARING_FINAL_REPORT --> WAITING_PR_CREATION_APPROVAL
  WAITING_PR_CREATION_APPROVAL --> PUBLISHING: human approve pr
  PUBLISHING --> WAITING_CI: esspi publish (push + PR)
  WAITING_CI --> WAITING_HUMAN_REVIEW
  WAITING_HUMAN_REVIEW --> WAITING_HUMAN_MERGE
  WAITING_HUMAN_MERGE --> COMPLETED: GitHub confirms merge (human merged)
```
- An approval record = (task, type, **hash of the exact version**, decision, signature). New plan/proposal/code/target/head => new hash => old
  approval no longer matches. Records are written only by the UserPromptSubmit hook from text the developer typed; the CLI has no approve command.
- `esspi publish` is the only code that runs `git push` / `gh pr create`; it re-derives the approved hash from the live worktree + freshly fetched target,
  and refuses (and invalidates the approval) on any difference, on lost auth, or when the remote can't be reached. Never force-pushes; never merges.
- `COMPLETED` is reachable only when the provider reports `MERGED` with `mergedAt`.

## Synchronization
Monitor (lazy, one poll at a time via lock): fetch target, query tracked PRs, mark teams STALE when the target moved, deduplicated by ref+sha.
`esspi sync` simulates with `git merge-tree --write-tree` (committed snapshots only), acts only at a safe checkpoint (agent idle, worktree clean),
merges the target into the branch (no rebase, no force), and invalidates report/verification. Conflicts need `approve conflicts`, bound to
(proposal, target sha, head sha); a target move makes the proposal stale.

## Runtime (run) folder per team
`<worktree>/.esspi/run/` holds a team's scratch files: the plan summary it submits, Code Scout findings, verification output, the PR body draft. It is:
- **inside the team's own worktree**, so it is within the session's working directory (strict "no writes outside the working directory" settings need no extra
  configuration) and travels with the team;
- **private to the team**: the guard lets only the owning task's session read or write it (other teams' sessions are refused for Read, Glob, Grep and writes; an unbound
  developer-level session may read but not write); read-only agents (verification, scout, advanced review) may write only there; `.esspi/.gitignore` is ESSPI's, not
  the agents'. Ownership comes from each task's recorded `runDir`, so tasks created before this layout keep working. Glob/Grep are checked only when given an explicit
  path; a search rooted above several worktrees is not intercepted (best-effort, like the other string checks);
- **out of Git and out of the code identity**: ignored by the repo-local exclude *and* by a self-ignoring `.esspi/.gitignore` (so it stays out even if the exclude is lost);
  the identity hash is computed on a throwaway index with `blueprint/`, `.claude/` and `.esspi/` removed, so scratch files never change "what was verified";
- **not a source of truth**: everything an approval depends on is copied into the coordinator's central state at submission (`tasks/<id>/plan.vN.md`, `spec.vN.md`,
  `revisions.vN.md`, report and PR body) and hashed there; editing the run-folder copy afterwards changes nothing. The plan hash also covers Blueprint's
  `current-feature.md`, so changing the specification invalidates the approval;
- **preserved before cleanup**: `cancel` and `cleanup` first copy the run folder (symlinks skipped, size-capped) to `tasks/<id>/run-archive/` in central state, then remove the
  worktree only if it is clean (ignored run files do not block removal).
Coordinator state (tasks, signed approvals, events, locks, previews, workspace file) stays centralised under `~/.esspi-ai-dev/<repoId>/`; no state lives in a worktree.

## Dependency queuing
`esspi start N "<title>" --after <team|taskId>[,...]`: the task claims its team slot but is `QUEUED` with **no** branch, worktree or run folder. When the provider
reports every dependency MERGED (`COMPLETED`), the next poll (`monitor`/`status`/`activate`) fetches the target and creates the worktree from it, so it already contains
the merged work. A cancelled dependency BLOCKS the waiting task (never silently starts it); unknown, self and cancelled dependencies are refused; a dependency that
already merged starts normally. Shared-file overlap between teams is surfaced as warnings at plan time; queuing is the developer's choice.

## Local preview (Phase 5)
`esspi preview start|status|stop teamN` (`engine/preview.ts`). Deterministic, on request only, one server per task, in the task's own worktree.
- **What it shows:** the *verified* code. The preview records the code identity it started from; if the code changes, status flips to `STALE`
  (never shown as current). `--live` is an explicitly labelled UNSTABLE view of unverified work. No branch is ever switched.
- **Safety:** binds `127.0.0.1`; free port from 3001 (reserved under the state lock so two teams never collide; unrelated listeners are
  skipped, never killed); the dev server gets a sanitized environment (no tokens/secrets from your shell); env files are only copied if
  Git-ignored and approved in config, and are never read or logged; production-looking endpoints (`.env*` host contains prod/production/live)
  block the start (names shown, never values); dependencies are never installed unless you pass `--install` (lockfile-exact).
- **Process ownership:** pid + start time are recorded; `stop` kills only that process group and refuses if the pid was reused. After a crash
  or restart the next `status` reconciles the record to `STOPPED`. `cancel`/`cleanup` stop the owned server before touching a worktree.
  `team stop` leaves a preview running (you may still be QA-ing).
- **Readiness:** a URL is reported only after the server answers HTTP (< 500); early exit or timeout => `FAILED` with the log tail.
- **Frameworks:** Next.js and Vite via the project's own `dev` script. Anything else gets manual instructions, not a guess.
- Preview state (`NOT_STARTED/STARTING/READY/STALE/STOPPED/FAILED`) is independent of workflow state and approvals.

## Optional VS Code Workspace Manager (Phase 6)
`esspi workspace enable|status|sync|open|remove teamN|add teamN|disable` (`engine/workspace.ts`). An editor VIEW only: no agent, no workflow
stage, no approval, no Git or worktree operation, no model calls. **Off by default; opt-in** (`workspace enable`, or `setup-check --apply --enable-workspace`).
- **One owned file** `esspi-ai-dev.code-workspace` in the state directory (outside tracked source, so it can never be committed), plus a sidecar
  recording what ESSPI generated. Contents: the original checkout + each active registered worktree, labelled like `Team 1 — Header`.
  Paths are relative to the file when they share a deep ancestor, absolute otherwise. No secrets.
- **Your edits are safe.** Reconcile merges instead of overwriting: unknown keys, `settings`, your own roots, and labels you renamed are preserved;
  a hand-edited file is detected (hash) and backed up before any rewrite; an unparsable file is refused (never overwritten) until you fix it or
  pass `--rebuild`. Duplicate roots collapse by canonical path (symlinks and `..` aliases included). Written atomically under the repo-scoped lock,
  so simultaneous team starts produce one valid file.
- **Safe lifecycle.** Updated after team start, cancel, cleanup and confirmed merge. Stopped/waiting/blocked teams stay visible. A finished task leaves
  the view only when its worktree is gone or clean (a dirty one is preserved). Paths outside the registered worktrees folder (symlink escape) or missing
  are rejected with a warning. `remove`/`add` hide or restore a task in the VIEW only (per task, persisted); nothing is stopped or deleted. Root limit
  (default 6) reports what is not shown.
- **Never claims more than it knows.** `open` runs `code --new-window <file>` only when you ask (never replaces the window you are working in); with
  no CLI it prints manual steps. An already-open window does not refresh by itself: `status` says so and suggests reload / Add Folder to Workspace.
- **Failures are isolated:** a workspace error is recorded and shown in `status`, and never blocks development or publishing.
- **Not a boundary:** the guard hook still blocks cross-team and original-checkout writes even though every worktree appears in one window.

## Metrics and benchmark (Phase 7)
- **In-product metrics** (`esspi metrics`): every state a task enters is timestamped, so elapsed time splits exactly into active / approval wait /
  CI-review-merge wait / stopped. Approvals, revision cycles, retries, agent calls by role and verification counts come from recorded facts.
  Tokens come from the session transcripts that hooks linked to the task (sub-agent transcripts included), restricted to the task's time window and
  **de-duplicated by message id** (a message is written as several records; naive summing over-counts ~3x on real transcripts). Cost is never estimated.
- **Benchmark harness** (`bench/`): identical snapshots, same caps/model/tools for every arm, same endpoint (verified, nothing pushed), quality re-measured by the
  harness, failures kept, no ratio unless both arms completed with real costs. Safe by default (`--dry-run`, `--yes-spend`, per-call and per-task caps).
  Built and tested with a simulated `claude`; **never run against real models yet**, so no results exist. See bench/README.md.

## Limits (be honest)
- Hooks and string checks are **guardrails, not a security boundary**: a determined agent could disguise a shell command. Use GitHub branch protection,
  required reviews/CI and a least-privilege token as the real boundary. Claude Code >= 2.1.314 adds `blockWritesOutsideWorkingDirectories` (tested: blocks Write/Edit incl. sub-agents; does
  not block Bash writes; works with ESSPI as is because each team's run folder is inside its worktree). ESSPI manages no OS sandbox (removed in 0.1.0-beta.2); Claude Code's own sandbox is the developer's separate choice.
- **Isolation:** Git worktrees give each team its own branch, files and run folder. That is development isolation, not filesystem security: shells, scripts and previews run with the developer's own access.
- Merge simulation cannot see uncommitted edits, future conflicts or semantic regressions: a clean merge still requires re-verification (enforced).
- Monitoring happens only when `esspi`/a session runs (no daemon); after downtime the next poll reconciles.
- **Not built / not done:** a real benchmark run (needs a project, tasks and a spend decision), detached "snapshot" previews of in-progress work, Storyblok sandbox provisioning (only a warning), providers other than GitHub (excluded for now; the `Provider` interface is the extension point),
  Storyblok-aware preview, benchmark harness. Token/time metrics are not recorded yet (no invented numbers).
- Not verified here: native Windows; interactive terminal-closure survival; subagent inheritance of deny rules.

## Test coverage (`npm test`; no skipped or todo tests; findings in docs/SECURITY-REVIEW.md)
Concurrency (6 simultaneous same-team starts => 1 winner; two teams concurrently), stale-lock recovery, corrupt state fails closed, linked-worktree
state root, gates (no edits before approval; plan change re-gates; forged/stale/cross-task approvals refused), guard (isolation, forbidden commands,
role rules), full lifecycle against a real bare remote, stale approval on target/code change, auth/offline failure, no duplicate PR, bounded retries,
monitor (merged incl. squash, closed-unmerged, unknown, offline, dedupe), sync (clean, deferral, dirty block, conflict, stale proposal, resolution),
preview (two teams on distinct ports while a third develops, unverified/stale/failed/timeout/busy-port/secrets/production-env/ownership/cancel), workspace manager (opt-in, concurrent creation, preserved user edits/renames/roots, dedupe incl. symlinks, lifecycle, hide/restore, bad paths, symlink escape, broken file, CLI absent/new-window only, isolation, limit, crash resilience), run folder inside the worktree (Git exclusion, identity unaffected, per-team isolation incl. Read/Glob/Grep, legacy tasks, spec protection, recovery archive, 4-way concurrency), dependency queue (claims slot with no disk footprint, activates from the updated target on confirmed merge, blocks on cancelled dependency, validation, CLI), metrics (timeline arithmetic, transcript de-duplication, hook linking), benchmark harness via a simulated claude (safeguards, accounting, quality judged by the harness, stalls/budget, parallel, report honesty, Isaac probe stops on unreadable status), process-group cleanup regression, gh adapter via stub CLI, credential redaction, non-GitHub hosts blocked honestly, setup idempotence.
