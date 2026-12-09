# ESSPI AI-Dev — Architecture and Development Requirements (v6 — standard Blueprint pull-request landing, plugin 0.1.0-beta.6)

> **Revision note (v6).** This document is v5 revised for plugin release 0.1.0-beta.4, which implements the "standard setup" specification: (1) AI Blueprint's `git.landing: "pull-request"` is part of standard Team Mode setup (Section 4A); (2) parallel teams follow Blueprint's multiple-developer workflow: unique feature reservation, Blueprint-compatible branch names, one canonical build plan, independent feature specifications (Section 5A); (3) Blueprint's `/complete` runs once, after verification and synchronization, and the preview is required and bounded (Sections 6, 7); (4) one Blueprint-and-ESSPI authorization model, with ESSPI the sole owner of remote publishing (Sections 8, 10). The four human stops, the feedback loop, monitoring and everything not named here are unchanged from v5. No agent was added.

> **Revision note (v5).** This document is v4 revised for plugin releases 0.1.0-beta.2 and 0.1.0-beta.3. Changes: (1) the ESSPI-managed OS sandbox was removed in Beta.2, so no requirement below relies on one; guard hooks are best-effort and Claude Code's own sandbox is the developer's separate choice. (2) Beta.3 simplifies the workflow: the developer decides at only **Plan Approval, conditional Revision Approval, PR Creation Approval and the manual merge**; development, TDD, testing, verification, conditional advanced review, safe synchronization, the local preview, the report and (after PR approval) the push and PR creation are automatic. (3) Post-preview feedback has an unlimited, bounded-autonomy loop. (4) Branch monitoring, notification and safe synchronization are automatic. Sections 6, 7, 8, 9A and 13 changed; the rest is unchanged except for the sandbox wording. The Downloads original v4 is not modified.

## 1. Objective and business goals

Design a lightweight Claude Code plugin named `esspi-ai-dev` that uses actual AI agents alongside AI Blueprint to automate software delivery. AI Blueprint remains the development framework; ESSPI AI-Dev coordinates execution, teams, approvals, Git, GitHub authentication, PR monitoring, safe branch synchronization, local preview and optional VS Code multi-root workspace management. It is not a new AI model.

Goals: reduce development time, repeated context, unnecessary agent calls and unnecessary approval requests; maintain independent verification, developer control, security and maintainability; allow multiple independent teams to execute concurrently. Cover requirements refinement, technical design, TDD, unit and integration tests, code reviews and Git management. The business target is 50% of tickets with five story points or below developed using AI by Q1 2027. Proposed POC: SGH or EyeClinic website.

## 2. Reference research

Review these references and the actual installed versions before making architecture claims:

- Isaac's AI-Dev: https://github.com/tayisaac/ai-dev — reference for Blueprint integration, agents, rules, hooks, approvals and worktrees.
- Oh My Claude Code: https://github.com/Yeachan-Heo/oh-my-claudecode — reference for team coordination, parallel execution and sessions.
- Claude Code: https://code.claude.com/docs/en/agent-teams and https://code.claude.com/docs/en/how-claude-code-works — verify supported agents, skills, permission controls, sessions and process management.
- AI Blueprint: inspect the installed version, official installation source and documented commands. Do not guess its interfaces.
- Git worktrees: https://git-scm.com/docs/git-worktree
- Git merge simulation: https://git-scm.com/docs/git-merge-tree
- GitHub CLI: https://cli.github.com/manual/gh_auth_login , https://cli.github.com/manual/gh_auth_status , https://cli.github.com/manual/gh_pr_view , https://cli.github.com/manual/gh_repo_view
- VS Code multi-root workspaces: https://code.visualstudio.com/docs/editing/workspaces/multi-root-workspaces and CLI: https://code.visualstudio.com/docs/configure/command-line
- Next.js CLI: https://nextjs.org/docs/app/api-reference/cli/next

Isaac already supports Blueprint-based orchestration, guarded approvals, parallel worktrees, dependency checks, status and landing verification. OMC already supports team orchestration and isolated worktree modes. Compare actual verified capabilities and trade-offs; do not imply those patterns are unique to ESSPI. Proposed benefits to benchmark are reduced specialist handoffs, default Sonnet/conditional Opus review, cross-terminal lifecycle controls, company-specific integration, preview and optional editor view. Treat unverified reference capabilities as unknown, not absent. Do not install the reference plugins as required dependencies or duplicate their entire architecture. Prefer supported native Claude Code capabilities. Distinguish verified capabilities from proposed behavior and assumptions.

## 3. Architecture and ownership

Use one plugin, one Main Coordinator, one shared development workflow and reusable agent definitions. Team Mode is the only development mode; Team 1 is the default logical team and additional teams are created on explicit request. Do not start idle agents or create a separate Single Feature Mode. Every task has its own plan, specification, state, approvals, session, branch, worktree, verification report and PR. A team ID can be reused after completion; task IDs and approvals cannot.

Shared components: AI Blueprint skills, agent definitions, deterministic coordinator and rules engine, permission and safety hooks, persistent local state, Git automation, GitHub adapter, PR monitor, branch synchronization manager, preview manager and optional Workspace Manager. The coordinator owns task scheduling and gate enforcement; the main Claude session for each team acts as its Team Orchestrator (Sonnet by default), coordinating the assigned task using on-demand actual subagents. The Team Orchestrator manages agents within its own team; the Main Coordinator manages teams and enforces workflow rules across teams. The Main Coordinator is deterministic TypeScript logic, not another always-running AI agent. Use scripts for routine operations rather than model calls. Keep one clear owner per operation to avoid duplicate Blueprint and ESSPI workflows.

### Agent definitions

| Agent | Default model | Responsibilities |
|---|---|---|
| Setup Agent | Sonnet | Combine Surveyor + CI Engineer; inspect project, propose setup, configure approved changes, validate readiness. |
| Code Scout | Haiku | Optional focused code analysis; identify relevant files, patterns, dependencies and conflicts; return concise reusable findings. |
| Planning Agent | Sonnet | Combine Analyst + Planner + Designer + Spec Writer; refine requirements, acceptance criteria, technical design, UI design when needed, test strategy, Blueprint feature specification and plan. |
| Development Agent | Sonnet | Builder; implement approved scope using TDD; apply approved revisions; refactor and test. |
| Verification Agent | Sonnet | Combine Verifier + Reviewer + Correctness, Security, Performance and Quality reviewers; independently test and review; report findings, not substantive fixes. |
| Advanced Review Agent | Opus | Optional deeper security, architecture, performance and correctness review; validate critical findings when justified. |
| Git Automation | Scripts + Team Orchestrator | Lander responsibilities; branch, worktree, commit, approved push, PR creation/update, conflict detection and safe cleanup. |

The Main Coordinator is deterministic software; the Team Orchestrator is the main Claude session per active team, not an additional specialist agent definition. Models are configurable. Fewer agent definitions do not guarantee fewer tokens. Keep development and verification independent. Only invoke optional agents when justified by the task. For simple tasks, shorten the plan and context, but never skip mandatory approval or verification.

## 4. Setup and AI Blueprint detection

Command: `/esspi-ai-dev:setup`.

Start with read-only discovery: new/existing project, stack, architecture, standards, dependencies, tests, CI, Git, installed Blueprint version/configuration and current ESSPI configuration. Also identify the approved development server command, framework, local environment requirements, workspace layout, available preview capabilities and safe test services.

- New project: identify required stack and approved company templates; propose architecture, dependencies, Blueprint configuration, tests and CI. Do not invent company standards. Seek approval before installation or major configuration changes.
- Existing project: preserve current architecture, documentation, dependencies, feature specifications and configuration. Identify only missing requirements.
- Blueprint missing: propose an approved compatible version and official installation method; install only after approval.
- Blueprint installed but not configured: configure only missing requirements; use official onboarding/adoption where appropriate.
- Blueprint fully working: reuse existing version, skills and documentation. Skip installation and setup of working components.
- Incompatible version: report and propose a compatible version; never upgrade or overwrite automatically.
- ESSPI already configured: validate and skip completed steps.

Present setup report, proposed modifications, affected files and risks. Ask approval for Blueprint install/upgrade, new dependencies, significant project or CI configuration, and destructive actions. If no approval-required changes exist, skip the gate. Validate Blueprint access, required skills, tools, Git, tests, CI, coordinator, rules and preview configuration. If required checks fail, report and stop. Preview unsupported for a particular project should be reported separately, not silently fabricated; allow manual preview instructions if feasible. Setup must be idempotent. Team 1 becomes available without starting unnecessary sessions.

### GitHub integration during initial setup

Support GitHub only for the MVP, including company-approved GitHub Enterprise hosts if required. Do not implement GitLab, a GitHub MCP server, a custom credential store or a dedicated authentication backend in this MVP. The developer authenticates with the official GitHub CLI; the plugin does not request a raw personal access token or send credentials to Claude.

1. Detect Git repository, remote URL, GitHub host, owner/repository and actual target branch. Use `git remote -v` (redact embedded credentials before logging), inspect configured remotes and verify selected remote; ask only when multiple candidates or target branches are ambiguous. For new repositories without a remote, request the approved repository connection; do not create or change a remote silently.
2. Check `gh --version` and Git version; propose approved CLI installation if missing. Check `gh auth status --hostname <host>` without revealing tokens. If already authenticated to the correct host/account, reuse it. Otherwise let the developer run `gh auth login --hostname <host> --web` in a human-controlled terminal/browser; handle company SSO, device authorization and permission restrictions. Never automate the user's login or ask for passwords, codes or tokens in chat. Do not use insecure credential storage; if secure storage is unavailable, follow approved company authentication policy or block setup.
3. Validate selected repository with an explicit host/owner/repo: `gh repo view <host>/<owner>/<repo> --json nameWithOwner,defaultBranchRef,viewerPermission`. Check read access to branches, PRs and CI results, and required permissions without performing a test push or creating a test PR. Repository permission metadata does not guarantee all write operations are allowed. Validate Git transport separately (existing SSH or approved HTTPS credential helper; read-only `git ls-remote` against approved remote). Request approval before changing Git authentication configuration, e.g. `gh auth setup-git` if needed. Never silently switch users or hosts.
4. Save non-secret metadata only: repository identity, remote, target ref, selected account/host, validation status and last check. The coordinator's trusted scripts use the approved local CLI session. All teams may reuse it only when running under the same authorized local account/runtime; verify WSL/Windows environment and do not copy credentials between environments. Keep credentials out of agent context, state, logs and subprocess output. Restrict agent shell access to remote publishing via the trusted coordinator gate; do not claim hooks alone are a hard security boundary. Use enterprise permissions, GitHub protections and least privilege.
5. Initialize local PR monitoring and synchronization state. Verify network connectivity and API access. Report actual readiness; if authentication expires, SSO fails or access is revoked, pause remote operations, request reauthentication and reconcile after recovery. No automatic approval, push or PR creation during setup.

## 4A. Standard Blueprint pull-request landing (setup requirement)

**Requirement.** Team Mode requires AI Blueprint **1.12.0 or later** (the first version with `git.landing`; **1.17.0** is the initial tested and recommended version) and `git.landing: "pull-request"` in `blueprint/config.json`, landed on the baseline every team starts from. Rationale: ESSPI is the sole owner of pushing and PR creation; with Blueprint's default `local-merge` landing a Blueprint `/complete` would merge locally and bypass the PR gate.

**Detection (read-only, deterministic, fails closed).** Read `blueprint/config.json`, `blueprint/.state/manifest.json` and the build plan from the freshly fetched target ref (and the remote default branch when it differs), never from the working tree. Missing, unparsable, older or unknown means NOT READY. A fetch failure means "cannot verify", never "assume fine".

**Proposal and approval (reuses the existing Setup Approval).** Present one proposal with an 8-character id: upgrade Blueprint to the pinned **approved** version (never `@latest`), only when the installed version is below 1.12.0 (an already compatible version is never upgraded without need and approval); set `git.landing` to `"pull-request"`; and open ONE pull request from a dedicated branch. Preserve specifications, history, custom rules and every unrelated configuration key (and their order and formatting). The developer approves exactly that proposal by typing `/esspi-ai-dev:setup approve <id>`; the authorization is single-use and bound to the proposal hash. Nothing is pushed to the target branch. The pull request is published only after that explicit approval and covers exactly the setup changes (an allowlist of paths is enforced before commit). The developer merges it.

**Readiness gate.** Before any team worktree is created (start and queued activation) and before publishing, verify the landed policy on the fetched baseline. Not ready, or unverifiable: refuse with the reason. **Recovery, cancel, backup and status are never gated**, so existing work (including teams started before the policy) is preserved and can always be recovered.

## 5. Teams and coordinator

Proposed commands:

```text
/esspi-ai-dev:team 1 "Develop the header"
/esspi-ai-dev:team 2 "Develop the footer"
/esspi-ai-dev:team 3 "Develop the hero banner"
/esspi-ai-dev:coordinator all status
/esspi-ai-dev:coordinator all pending
/esspi-ai-dev:coordinator team1 status
/esspi-ai-dev:coordinator team1 logs
/esspi-ai-dev:coordinator team1 report
/esspi-ai-dev:coordinator team1 pending
/esspi-ai-dev:coordinator team1 approve plan
/esspi-ai-dev:coordinator team1 approve revisions
/esspi-ai-dev:coordinator team1 approve pr
/esspi-ai-dev:coordinator team1 revise plan "Reuse existing components"
/esspi-ai-dev:coordinator team1 revise revisions "Use a simpler solution"
/esspi-ai-dev:coordinator team1 revise pr "Fix mobile header layout"
/esspi-ai-dev:coordinator team1 reject plan
/esspi-ai-dev:coordinator team1 reject revisions
/esspi-ai-dev:coordinator team1 reject pr
/esspi-ai-dev:coordinator team1 stop
/esspi-ai-dev:coordinator team1 resume
/esspi-ai-dev:coordinator team1 cancel
/esspi-ai-dev:coordinator team1 preview
/esspi-ai-dev:coordinator team1 preview status
/esspi-ai-dev:coordinator team1 preview stop
/esspi-ai-dev:coordinator team3 preview
/esspi-ai-dev:coordinator all sync
/esspi-ai-dev:coordinator all conflicts
/esspi-ai-dev:coordinator team1 pr status
/esspi-ai-dev:coordinator team2 sync
/esspi-ai-dev:coordinator team2 approve revisions
/esspi-ai-dev:coordinator monitor status
/esspi-ai-dev:coordinator workspace open
/esspi-ai-dev:coordinator workspace sync
/esspi-ai-dev:coordinator workspace status
/esspi-ai-dev:coordinator workspace remove team2
/esspi-ai-dev:coordinator workspace add team2
/esspi-ai-dev:review
```

These interfaces are proposed; verify supported skill argument handling and session/process APIs. The existing `approve pr` command means PR Creation Approval (or approval to update an already-created PR), never approval to merge. `revise pr "<what to change>"` and `reject pr` refer to the same publishing gate; `revise pr` carries the developer's change request to the Development Agent (Section 6, steps 11-13). `approve conflicts` is kept as an alias of `approve revisions` because conflict resolutions are decided as revisions. `monitor status|start|stop` manages the automatic background monitor (Section 9A). Agent-only verbs such as `feedback-route` are not developer commands. Keep these command names for compatibility. The developer manually merges in GitHub; there is no automatic merge command. `review` uses the Verification Agent in read-only mode and sends any requested fixes through Team Mode.

Coordinator checks readiness, team availability, dependencies and likely shared-file conflicts; creates isolated task branches/worktrees and independent sessions; tracks actual stages, pending approvals, checkpoint and PR state; handles pause/resume/cancel safely. It must not fabricate progress percentages. Use deterministic status/log and approval operations. Approvals are independent: Team 2 can continue while Team 1 or 3 waits or is being previewed. Waiting teams should checkpoint and remain idle. An occupied team must not silently replace its active task.

### Cross-terminal execution contract

Explicitly support Terminal 1 running `/esspi-ai-dev:team 1 "Develop the header"` and Terminal 2 running `/esspi-ai-dev:team 2 "Develop the footer"` concurrently from Claude Code. Both resolve the same canonical repository identity and persistent coordinator state root, regardless of current worktree. Use a shared lock/lease strategy, atomic updates, unique task IDs, per-task ownership, deduplicated monitor ownership and safe stale-lock recovery. Prove that simultaneous startup cannot create duplicate teams or coordinators that race. A shared coordinator means one logical authority; choose a singleton local process or locked CLI plus an elected monitor after feasibility research. No required server backend. Ensure the actual agent session and tool execution are rooted in the registered task worktree; a shell `cd` in one tool invocation does not prove later Claude calls use that directory. If supported session APIs cannot safely re-root, launch/attach a Claude session from the worktree using approved native mechanisms; show the developer exact fallback instructions. Never edit the original checkout or another team's files. Enforce canonical path checks and tool permissions through best-effort guard hooks, and reject out-of-scope paths/symlinks. ESSPI does not manage an OS sandbox and never reads or changes Claude Code's own sandbox settings. Git worktrees and hooks alone are not a security boundary; shells, scripts and previews run with the developer's own access. The VS Code active editor, terminal selection and branch display are not inputs to task ownership. An active team continues if another terminal is selected; closing its owning process may pause it. Test Windows/WSL behavior rather than assuming detached sessions survive closure.

Verify native Agent Teams limitations, including one team per session/no nested teams where applicable, session recovery, background execution and communication. A logical ESSPI team may use a separate top-level lead session with on-demand actual subagents as a simpler MVP; if native Agent Teams are required, validate separate top-level sessions for each team. Explain the distinction and do not claim unsupported capabilities. Preserve enterprise permissions and avoid unsafe background execution workarounds.

## 5A. Parallel teams under Blueprint's multiple-developer workflow

- **Unique features.** Each team works on exactly one Blueprint build-plan item (chosen with `--feature <number|title>`, or a new title). The reservation is claimed atomically with the team slot; a second non-terminal team for the same item is refused. One canonical build plan; each team has its own `current-feature.md` in its own worktree.
- **Blueprint-compatible branches.** `<featureBranchPrefix><kebab-title>` exactly as Blueprint's `/feature` plans it (no team number). Tasks already in flight keep their stored branch names. The specification's `**Branch:**` must equal the task branch (`BRANCH_MISMATCH` otherwise).
- **Local default branch.** Blueprint accepts a pre-created worktree only if HEAD equals the local default branch. ESSPI fast-forwards it when permitted and necessary (merely behind, serialized across simultaneous starts); it never overwrites uncommitted work and never resets a dirty, ahead or diverged branch: it blocks with the exact command for the developer.
- **Independent previews, branches, approvals and sessions** per team, as before.

## 6. Development workflow per task

**Human intervention points (the only ones):** Plan Approval; Revision Approval, only when a substantive change or a conflict resolution is needed; PR Creation Approval; and the manual PR merge in GitHub. Between them the Team Orchestrator runs everything itself in its own session, without asking the developer to type commands, and never invents another stop (no separate "preview approval" or "QA approval").

1. **Initialize:** refresh the configured target ref, check dependencies, queue conflicts, create isolated branch/worktree before feature-local writes, and initialize task state and session. Start the background monitor if it is not running (Section 9A).
2. **Analyze:** Team Orchestrator invokes Code Scout if necessary; reuse findings rather than repeat scans.
3. **Plan:** Planning Agent prepares a team/task-specific plan and Blueprint feature specification. Include requirements, acceptance criteria, affected files, proposed solution, architecture, dependencies, testing strategy and risks. Clarify important gaps. Use Blueprint's documentation format; avoid duplicate plan files. ESSPI appends a **Local preview** block to the plan (exact dev command, framework, how dependencies would be installed, which env files would be copied) so the developer sees, and approves, what will run later.
4. **Mandatory Plan Approval:** present the exact plan version and its hash. Developer may approve, revise, reject or cancel. No implementation/TDD code edits before approval. Revised plans require fresh approval. Material changes in requirements, scope, architecture or dependencies during implementation return to this gate. **Approving the plan also authorizes the preview shown in it, for that plan version only** (Section 7); the developer may decline it ("no automatic preview").
5. **Develop (automatic):** implement within the approved plan, following Blueprint and RED, GREEN, REFACTOR TDD. Routine iterations, test execution, lint and formatting within approved scope need no approval. Make plain local commits; never push. Blueprint's `/complete` is **not** run here (since Beta.4 it runs once, in step 9).
6. **Verify (automatic):** a safe synchronization checkpoint first (clean merge = no decision). Then the independent Verification Agent runs the required unit/integration tests, acceptance criteria, correctness, security, performance, quality and regression checks. Invoke the Opus Advanced Review Agent only when risk warrants (auth, payments, personal data, large architectural change). Record real results; missing or failed required checks are never reported as passed.
7. **Routine repair (automatic, bounded):** a failed lint, format, type or unit-test check with no substantive finding is repaired by the Development Agent without approval, within the plan's files and the minor-change bounds below, then verified again from scratch. The number of autonomous repair attempts is bounded; when exhausted the failure becomes a revision proposal.
8. **Conditional Revision Approval:** consolidate substantive issues (and merge conflict resolutions) into ONE proposal with severity, affected files, proposed changes, impact and test plan. The developer approves all or selected revisions (`approve revisions`), requests a revised proposal, or rejects. Only approved items are applied; the whole change is then verified again. Required unresolved issues block publication. Retries are bounded; report failure and stop when exhausted.
9. **Synchronize, complete, and prepare the final report (automatic).** *Spec lifecycle:* Blueprint's `/complete` archives the verified spec to `blueprint/history/{features,fixes}/` and resets the active file. ESSPI treats that as the same approved requirements only if the archived spec (the text before Blueprint's completion annotation, whose recorded byte length and SHA-256 must match it) equals the contract approved at Plan Approval; the archive is recognised committed, staged, modified or untracked. A real change still needs a fresh Plan Approval. A task wrongly returned to planning is resumed with `esspi spec-recover teamN`, which records no approval, restores the earlier verification only for identical code and never publishes. *Then:* reconcile the latest target branch (Section 9A) and re-verify if it merged anything. Then run Blueprint's `/complete` **once**, stopping before its landing step: it archives the specification, checks off the build-plan item and commits the work (Plan Approval is the commit authorization; Blueprint's own commit and landing questions are not asked again, and ESSPI alone publishes). Feedback cycles after this point do not run `/complete` again; after a *material* change the archived specification must be restored by planning (a second `/complete` may be refused: an open item, see Section 13). After the PR is merged, Blueprint's post-merge `/complete` (verification and cleanup) is run if the session is still alive. The report includes completed requirements, changed files, exact diff/code identity, test and review evidence, known limitations, the revision history, source/target branches, PR title/description, and actual time and token metrics where available.
10. **Required local preview, then PR Creation Approval, in one message** (the report is refused, `PREVIEW_REQUIRED`, until the required preview is ready for the current code; a failed start is retried a bounded number of times and then blocks PR readiness with the reason; a manual `preview stop` is respected; the task's preview authorization is revoked on cancellation or completion; a plan may opt out with a stated reason): the Team Orchestrator starts the approved preview of the verified code itself (Section 7) and presents, together: the **working localhost URL** (shown only after the server really answers), the final report and the PR Creation Approval request for the exact verified code, target branch and PR metadata. If the preview cannot start (no dev command, dependency or env files changed outside the plan, limit reached, declined) it says exactly why and gives the manual fallback; a missing preview never blocks the PR request. The developer can `approve pr`, `revise pr "<what to change>"` after looking at the preview, or `reject pr`.
11. **Feedback loop (unlimited cycles, bounded autonomy).** `revise pr "..."` (or `reject pr "<reason>"`) is the developer's own feedback; ESSPI forwards it to the Development Agent. It is classified and routed:
    - **Minor** change (explicitly requested, within the approved requirements and acceptance criteria, small, inside the plan's files): authorized work, **no Revision Approval**. The Development Agent changes only what was asked and commits locally; ESSPI synchronizes, verifies independently, refreshes the preview on the same port when possible and presents the updated URL, a summary of the revisions completed and a fresh PR Creation Approval request.
    - **Substantive** change (a bigger technical change that still meets the original requirements): one consolidated revision proposal and **Revision Approval** before any code is written.
    - **Material** change (alters the original requirements or acceptance criteria): back to the Planning Agent, a new plan version and **Plan Approval**.
    - When unsure, the stricter route is used. `reject pr` with no feedback does not approve anything: the task pauses and the Team Orchestrator asks what to change or whether to cancel.
12. **Minor-change bounds are enforced by ESSPI, not by the model's classification.** A minor or routine cycle may touch only plan files, files already in the branch footprint and test files; never dependency manifests or lockfiles, CI, configuration or environment files, or security-sensitive code (authentication, sessions, secrets, payments, middleware and similar); and may not change the approved specification contract. Default thresholds are 5 files and 150 changed lines per cycle and 10 files and 300 lines cumulatively since the last human-approved baseline, so a substantive change cannot be split into small requests to avoid approval. Thresholds are configurable (`minorChange`) but are upper bounds only: they never override the scope, security, functionality or acceptance-criteria checks. A cycle that exceeds a bound is escalated to Revision Approval with the exact code.
13. **Every cycle invalidates earlier approvals of the changed artifact.** Any change to code, plan or specification makes the previous PR approval stale and a new PR Creation Approval is always requested after verification. Revision history, feedback and each verification result are preserved append-only and shown in the report. Other teams are not affected. The loop repeats until the developer approves or cancels.
14. **PR Creation Approval is mandatory and automatic afterward:** only after explicit `approve pr` does ESSPI push the feature branch (never force), create the PR in GitHub and report the **real PR URL and number**. Local commits may occur earlier; remote publication cannot. If approval is withheld, nothing is pushed. This approval authorizes PR creation, not PR review approval or merge.
15. **GitHub PR, CI and human review (monitored automatically):** required CI checks and human review take place in GitHub. ESSPI monitors them in the background and reports failures and review requests. Substantive changes return through the revision loop, are verified again and need a fresh PR approval before the same PR is updated. Do not create a duplicate PR.
16. **Manual merge (human):** once required CI checks and human reviews pass, an authorized developer manually merges the PR in GitHub, subject to branch protection, required reviews, code-owner rules and the current target branch. ESSPI never merges and never pushes to the target branch directly. PR Creation Approval does not authorize merging.
17. **Complete and cleanup:** ESSPI detects the merge from the provider, notifies the other teams and synchronizes the ones that are safe to update (Section 9A), saves the task report and approval history, stops owned preview processes, safely cleans up the worktree and releases the team. Never discard uncommitted changes or remove remote branches without authorization/policy.

## 7. Local Preview (automatic) and Developer QA

### Goal and user experience

Developer can test completed features locally while other teams continue. Example: Team 1 header is verified, Team 2 footer is developing, Team 3 hero banner is verified. After verification each verified team's preview **starts by itself** and its URL arrives with the final report; the coordinator commands (`team1 preview`, `team3 preview`) remain available for a manual start or for options the plan did not cover. Team 1 might use `http://localhost:3001`, Team 3 `http://localhost:3003`; Team 2 continues without any branch switching or interruption. Ports are examples, not hardcoded requirements. The main project may still run on port 3000. Each preview shows that task's code, not a combined integration of all teams.

### Preview manager responsibilities

- Resolve team and task ID to the actual worktree and known development command. Validate path belongs to the registered task; do not switch or force-checkout branches in an active team worktree or the main repository.
- Prefer stable preview of the verified code version. If a task is still developing, either clearly label a live preview as unstable and avoid disrupting the agent, or offer a separate detached snapshot if feasible. Do not silently treat active edits as verified.
- Check dependencies and configuration. Reuse approved local development configuration; never automatically install unapproved packages or expose credentials. Avoid reading/copying secrets into logs or prompts. Use safe development, mock or sandbox CMS/database/API services; do not use production endpoints or mutate production data. Separate worktrees and ports do not isolate shared external services.
- Use the project's existing package manager and dev command; support Next.js first for the POC and detect other frameworks. Do not assume every app has `npm run dev`. Validate approved scripts and avoid arbitrary shell injection. For Next.js, a manual fallback is:

```sh
git worktree list
cd <registered-team-worktree>
npm run dev -- --port 3001 --hostname 127.0.0.1
```

- Allocate an available port with collision handling. Bind to localhost by default. Avoid exposing the server to the network without explicit permission. Support Windows/WSL and other supported local runtimes where practical; report hostname/forwarding limitations honestly.
- **Start automatically after verification, under a task-scoped authorization.** The plan shows the preview command and configuration; the developer's Plan Approval records a signed authorization for exactly that task and plan version (reusable across feedback cycles of the same approved plan; a changed plan needs a new one). The automatic start refuses and explains why if the development command, dependency manifests (outside the plan's files) or environment files differ from what the plan showed, and it runs only verified code in verified mode. It cannot be combined with live (unverified) previews, dependency installation outside the plan's declared policy, shared external services or a chosen port; those still need a request the developer types. Protection for unrelated privileged operations is unchanged. Configurable off (`autoPreview`). Track process ownership, task ID, worktree, port, URL, log location, start time and verified commit/hash. Repeated preview commands should reuse a matching healthy preview instead of starting duplicate servers. Readiness must be confirmed before returning a successful URL. Report startup failure and logs rather than invent a running server.
- Provide preview status and stop commands. Stop only processes owned by the requested preview; never terminate an unrelated process simply because it owns a port. Stopping preview does not stop the team; stopping a team must preserve progress and define preview lifecycle separately.
- Save preview metadata in local state. Mark the preview stale or stop it when verified code changes. Reverify and refresh before treating the preview as current. The preview is not an approval gate and a successful browser preview is not a substitute for automated verification or a publishing approval. Any source or diff changes invalidate previous publishing approval.
- Preserve worktrees for developer QA until merge/completion or explicit safe cancellation. Stop owned server processes before removing worktrees. Clean up generated artifacts safely; do not discard developer changes. Recover or report stale preview process records after restart.
- Status report should display preview state (`NOT_STARTED`, `STARTING`, `READY`, `STALE`, `STOPPED`, `FAILED`), actual URL if ready, verified code identity, logs and task stage. Preview state is separate from the development workflow stage and approval state.
- Use deterministic process management; don't make an AI model call just to start/stop/status a known local server. Enforce sensible resource limits: only teams that have just been verified get an automatic preview, each on its own port, and a refresh after feedback keeps the team's port when it is free.

### Storyblok-aware preview (when applicable)

Detect Storyblok integration in the project rather than assuming every project uses it. Reuse approved Storyblok skills with existing Planning, Development and Verification agents; no permanent CMS agent is needed. Validate React component, component registration, schema and draft test content. Use authorized per-team sandbox spaces/environments where available, or coordinated shared development space with separate test stories and serialized schema writes. Verify actual company plan, permissions and visual editor setup. Use HTTPS and trusted local certificates for embedded Visual Editor previews when required; return real editor links only if configured. Git worktrees alone do not isolate CMS state. Do not write to production or modify shared schemas, delete blocks, sync production schemas or publish content without explicit authorization. Include CMS changes in the approved plan and final review. Test combined widgets in a shared integration environment after appropriate synchronization. Preview failures must be reported honestly.

## 7A. Optional VS Code Workspace Manager (V4)

### Purpose and scope

Provide one optional multi-root VS Code workspace for viewing the original project and active team worktrees without switching branches or interrupting active Claude sessions. This is a developer-experience feature, not a new agent, workflow, approval gate, Git operation or mandatory VS Code dependency. Use deterministic TypeScript and VS Code's native `.code-workspace` JSON/JSONC format. No custom VS Code extension is required for the MVP. A multi-root workspace is an editor view, not a security boundary, and does not change a running Claude session's directory, branch or permissions.

### Setup, lifecycle and commands

- Detect VS Code / `code` CLI and host/runtime compatibility (Windows, WSL, remote); opt in during setup, disabled by default. Offer manual open/add-folder fallback when CLI is absent. Never install VS Code or extensions, change trust settings or open a window without explicit request.
- Maintain a dedicated plugin-owned `esspi-ai-dev.code-workspace` file outside tracked source, in the canonical local state directory or other approved local location. Exclude it from commits by design; use canonical registered worktree paths, relative to the file when portable, and validated platform-appropriate absolute paths otherwise. Do not include secrets. Use JSON serialization, atomic writes and the same repository-scoped lock. Do not overwrite arbitrary existing workspace files or user settings. Preserve unknown keys/settings and user-added roots in the owned file; detect manual edits, merge safely or ask instead of discarding them. Deduplicate canonical paths and reject unregistered/unsafe paths.
- On successful team creation or safe cleanup, reconcile the managed folder list if enabled: original checkout plus active registered worktrees, human-readable labels such as `Team 1 — Header` and `Team 2 — Footer`. No creation/deletion of worktrees or branch changes by the Workspace Manager. If a team is stopped, waiting or blocked, keep its worktree visible unless explicitly hidden. Completed/cancelled tasks may be removed from view only after safe lifecycle reconciliation; preserve dirty worktrees and user files. Removing from view never stops a team, removes files, discards changes or stops a preview.
- `workspace open`: create/reconcile the owned file then open with approved VS Code CLI (e.g. `code <file>`), only on explicit request; avoid replacing an active window/interrupting terminals without developer consent. `workspace sync`: reconcile managed roots from verified coordinator state. `workspace status`: display actual generated file path, roots, hidden teams, last update, detected editor support, errors and pending refresh. `workspace remove team2`: hide the registered team root from this managed view, persisting the preference until explicitly restored (support `workspace add team2` or equivalent). These are subcommands of `/esspi-ai-dev:coordinator`. Never claim the running VS Code Explorer has refreshed just because the file changed; verify actual supported behavior and offer manual reload/reopen or Add Folder to Workspace when necessary. Do not automatically reload a window containing active terminals.
- Manual example: use File → Add Folder to Workspace for each registered worktree, then File → Save Workspace As. Generated file example (paths relative to the workspace file; resolve actual paths):

```json
{"folders":[{"name":"Project — Main","path":"../project"},{"name":"Team 1 — Header","path":"../worktrees/team1"},{"name":"Team 2 — Footer","path":"../worktrees/team2"}],"settings":{}}
```

- Display only; each team's session, branch, approvals, dependency state and preview remain independent. The developer may inspect any team's code while another runs. Manual edits during an active agent run can race; pause the owning team, checkpoint, then reverify and invalidate affected approvals. Do not present multi-root indexing/watchers, duplicate extensions or dev-server resource use as free; limit active roots and previews, offer opt-out. Workspace failure must not block otherwise healthy development or publication; report it separately.
- Verify behavior on simultaneous creation and cleanup, duplicate roots, same team ID reuse with different task/worktree, user settings preservation, invalid/missing paths, symlink escape, unsupported CLI/remote, WSL path mapping, external edits, crash/restart, active terminals during view changes, explicit remove/add, and no unauthorized writes or LLM calls for routine file management. Validate that Team 2 continues working while the developer views Team 1; neither agent can edit the other team's worktree through the multi-root view.

## 8. Approval policy and enforcement

The developer's approval stages are exactly: **Plan Approval**, **Revision Approval** (conditional: only for substantive revisions and merge conflict resolutions), **PR Creation Approval** (authorizes pushing and opening the PR in GitHub) and the **manual merge** by an authorized developer in GitHub after required CI and reviews. There is no QA gate and no preview gate; the preview is automatic and is not an approval. Setup and production deployment approvals are separate. PR Creation Approval and the merge are distinct and cannot substitute for one another. Native Claude Code permissions and organizational security controls are preserved; ESSPI adds to them, never replaces them.

| Action | Policy |
|---|---|
| Read-only analysis, team creation, branch/worktree creation | Automatic within authorized scope |
| Install/upgrade Blueprint, major config/CI changes, new unapproved dependencies | Manual approval. The standard landing setup (pinned Blueprint upgrade when below 1.12.0, `git.landing`, one setup PR) is ONE Setup Approval: the typed `/esspi-ai-dev:setup approve <id>`, single-use and bound to the proposal |
| Technical plan and Blueprint specification for each task (including the preview command and configuration it shows) | Mandatory Plan Approval before implementation |
| Development/TDD, tests, routine formatting/lint, independent verification, conditional advanced review | Automatic within approved scope |
| Routine repair of failed lint, format, type or unit checks | Automatic, bounded attempts, inside plan files and the minor-change bounds |
| Minor change the developer asked for after the preview, within the approved requirements and the bounds in Section 6 | Automatic: the developer's feedback is the authorization; no Revision Approval |
| Substantive post-review or post-preview revisions, over-limit or out-of-bounds changes | Manual Revision Approval |
| Material change to the original requirements, scope, acceptance criteria or architecture | Back to Planning; fresh Plan Approval |
| Read-only PR polling, fetch and merge simulation | Automatic within authorized repository access |
| Conflict-free local synchronization | Automatic at safe checkpoint within approved scope; reverify |
| Substantive conflict resolution | Manual Revision Approval of the resolution (`approve revisions`; `approve conflicts` is an alias); fresh plan approval for material scope changes |
| Local commit | Automatic within authorized project policy |
| Preview start, refresh, status, stop | Automatic after verification for the plan's approved preview (task-scoped authorization from Plan Approval); typed request for live, install, shared-service or port options |
| Unsafe preview config, network exposure, anything not shown in the approved plan | Manual approval or block according to policy |
| Remote push and PR creation | Mandatory PR Creation Approval for the exact code/version, target and PR metadata; then automatic |
| Remote push to an existing PR | Fresh developer PR update/publishing approval for the exact changed version; update the same PR |
| Background monitoring, notifications and synchronization of idle clean teams | Automatic; conflicts are never resolved automatically |
| Merge | Human, manual, in GitHub; provider protections apply. ESSPI never merges |
| Destructive operations, discard uncommitted edits, production deployment | Manual approval; provider protections apply |

Persist approval records with team ID, task ID, type, version/hash, decision, timestamp, approver identity if available and feedback. The PR hash binds the exact code, target, PR metadata **and the plan hash**. No AI agent can approve on behalf of a developer, and an agent cannot open a minor-change cycle without the developer's own signed feedback record. Modified plan, revision proposal or code must invalidate its affected approval. Never reuse approvals from another team/task. Fail closed if approval is missing or cannot be verified. Use deterministic transitions, supported hooks, permissions and Git protections; do not rely only on prompt instructions. Test that Blueprint's combined skills cannot bypass publishing or implementation gates through the normal team workflow. Do not silently modify Blueprint source to remove safeguards.

## 9. State, safety and Git management

Keep runtime state separate from plugin source in a safe local state directory; do not commit secrets or sensitive logs. Avoid external database or service unless justified. Use atomic writes and locking for multiple sessions. Persist task/teams, session IDs, branch/worktree, plan and approval records, reports, actual stages, errors, checkpoints, test results, PR links and reliable usage metrics. Prevent duplicate execution on repeated commands. Resume only from validated safe checkpoints. Preserve work on stop and cancel.

Suggested workflow states: IDLE, QUEUED, INITIALIZING, ANALYZING, PLANNING, WAITING_PLAN_APPROVAL, DEVELOPING, VERIFYING, ADVANCED_REVIEW, WAITING_REVISION_APPROVAL, REVISING, PREPARING_FINAL_REPORT, WAITING_PR_CREATION_APPROVAL, PUBLISHING, PR_CREATED, WAITING_CI, WAITING_HUMAN_REVIEW, WAITING_HUMAN_MERGE, PAUSED, BLOCKED, FAILED, CANCELLED, COMPLETED. Preview has independent state as specified above. No preview state transition is required for publication. Beta.3 also uses PROPOSING_REVISIONS and REVISING for the feedback loop (a developer's `revise pr` moves WAITING_PR_CREATION_APPROVAL to PROPOSING_REVISIONS; authorized-minor work moves it to REVISING without Revision Approval).

One isolated worktree and unique branch per active task; detect shared files such as package configuration, global styles, shared types, component factory, API utilities and Blueprint build-plan documentation. Worktree isolation is not automatic conflict prevention. Queue dependencies and coordinate overlap. Recheck target branch and verify/approve material conflict resolutions before publishing. Respect repository protection, CI, credential handling, and corporate policies. No unapproved pushes, merges, destructive operations, production deployments or changes outside approved scope.

## 9A. GitHub PR monitoring, branch synchronization and conflict management

### Goal and ownership

When Team 1's PR is merged, remaining teams should detect the updated target branch without the developer manually notifying them. The Main Coordinator owns a lightweight local GitHub PR monitor and branch synchronization manager implemented in TypeScript and Git scripts. No permanent merge-conflict, authentication or monitoring agent is needed. The Team Orchestrator requests Development Agent reasoning only for conflicts or failed checks that require reasoning; the Verification Agent independently verifies affected behavior. GitHub is the only remote provider in the MVP.

### Monitoring and recovery

- Poll tracked open PRs and configured target refs periodically (example: configurable, 60 seconds, not a guaranteed latency) from a detached per-repository background monitor that starts automatically with the first team and with each session, so **no slash command is required during normal operation**. Use `gh pr view <number> --repo <host>/<owner>/<repo> --json state,mergedAt,mergeCommit,baseRefName,headRefOid,mergeable,reviewDecision,statusCheckRollup` and Git fetch. Check target ref changes even when another developer's untracked PR or direct authorized update changes the base. Verify supported JSON fields against installed CLI. A CLOSED but unmerged PR is not complete. Treat UNKNOWN mergeability or API errors as unknown, not clean. For squash merges confirm provider merge status and target commit; do not rely on feature SHA ancestry.
- Track actual PR number/URL, state, base/head SHA, last observed target SHA, CI status, last successful check, last processed event and errors. Scope all API calls to the approved repository; validate host/account. Use bounded concurrency, caching/backoff on rate limits or outages and deduplicate events by repository/ref/SHA and task. Avoid repeated fetches across teams sharing the same Git object database. Polling, status and ordinary Git operations use no model calls when implemented as scripts. Polling may consume API quota and compute, not LLM tokens.
- **Report monitoring honestly.** Status always says whether monitoring is ACTIVE or INACTIVE and why (disabled, not running, stopped, GitHub unreachable). `monitor status|start|stop` exist for explicit control, and the monitor stops when no team is active. Notifications are recorded once per recipient team and shown the next time that team's session or status is read.
- Monitoring stops when the coordinator/computer is offline. On restart, query PRs again, fetch target refs, compare persisted state and reconcile missed changes before resuming. If authentication or network fails, show stale/unknown status and block publication until current state can be verified. Never claim a PR is merged without provider evidence. Webhooks or event-stream integration may be evaluated later; do not require a reachable webhook server for the MVP.

### Safe synchronization workflow

1. Detect updated target ref (e.g. `origin/main`, but use actual configured target). Notify affected teams and mark their sync status stale. Never modify the main developer checkout or actively edited worktree behind the agent's back.
2. Fetch latest approved remote. Use a read-only merge simulation relative to working tree/index, for example `git merge-tree --write-tree <target-ref> <team-head>` on supported Git versions. This can create Git objects but does not alter the working tree or index. Interpret exit 0 as clean, 1 as conflicted, other errors as unknown/failure. Simulate committed snapshots only; cannot detect uncommitted edits, future conflicts or semantic regressions. Record exact tested target/head SHAs and recheck after checkpoint. If command unsupported, choose a safe isolated simulation or report unsupported; never test by merging into an actively edited worktree.
3. Schedule synchronization at safe checkpoints: team acknowledges pause, no concurrent file edits/verification/preview-sensitive writes, acquire per-task lock, verify clean worktree or create an explicitly safe local checkpoint without discarding edits. If unsafe, defer or mark BLOCKED. A waiting team must not use an old plan approval if changes invalidate the plan. Keep other independent teams running.
4. Clean merge: synchronize locally using company-approved merge strategy; default to merge target into feature branch rather than rewriting published history. No automatic rebase/force-push. No remote writes. Record new head/base and invalidate affected reports, preview freshness and publishing approval. Recheck required tests and behavioral compatibility; no conflict does not mean no regression. When pre-implementation plan is affected, replan and request fresh approval before any code edits.
5. Conflict: Development Agent examines base, incoming changes and task intent, then proposes consolidated resolution (files, risks, behavior, tests). Do not blindly choose ours/theirs or discard another team's work. Ask developer to approve substantive or ambiguous resolutions as a **revision** (`approve revisions`; `approve conflicts` is kept as an alias), tied to proposal hash and exact base/head; if material scope changes, obtain new plan approval too. Resolve only approved changes; stop and report unresolved conflicts or retry limit. Use existing Verification Agent to test integrated changes. Routine mechanical resolution within authorized scope may be scripted only if unambiguous and policy allows it. No extra permanent agent.
6. After successful verification, regenerate final report and optional preview of the new version. Any source/diff/base/head/target change affecting the approved publication invalidates publishing approval; require fresh approval before push or PR update. Existing remote PR remains unchanged until approved. Recheck latest target and approved head just before push, and rely on required CI and GitHub branch protection/human review for final merge. Handle races by blocking or rechecking; never guarantee absence of future conflicts. Do not merge PRs automatically.
7. Synchronize when starting a task, when a target change is observed at next safe checkpoint, before verified preview and final publication, and when an existing PR becomes stale. On a detected merge or target move, notify the affected teams and, automatically, merge the target only into idle teams whose worktree is clean (for example waiting for plan approval); every other team is synchronized by its own orchestrator at its next checkpoint (before verification and before the report). An idle model session cannot be woken by ESSPI and this limit is reported, not hidden. Avoid constant repeated sync while main changes rapidly; coalesce events and revalidate newest target. Before merge, validate against latest target via provider protections. Complete merged team only after confirmed merge, preserve work until safe cleanup, and release team independently.

### Coordinator commands and state

Use `/esspi-ai-dev:coordinator all sync`, `all conflicts`, `team2 sync`, `team1 pr status`, `team2 approve revisions` (alias `approve conflicts`) and `monitor status|start|stop` under the same command namespace. Read status/conflicts without disturbing worktrees; explicit sync queues safe local synchronization, never grants permission to push. Track per-task sync state separately (`UP_TO_DATE`, `STALE`, `CHECKING`, `QUEUED`, `SYNCING`, `CONFLICT`, `WAITING_CONFLICT_APPROVAL`, `VERIFYING`, `BLOCKED`, `UNKNOWN`). Persist last target/head SHA, conflict report, approval record, checkpoint, PR status and monitoring timestamps. Conflict resolutions use the revision approval type in Section 8's versioned records. Reuse local locking, bounded retries and recovery rules.

## 10. AI Blueprint integration

Proposed mappings (verify actual installed version, invocation mechanism and skill permissions): setup `/onboard`, `/adopt`; planning `/feature` and feature spec; development `/implement`; verification `/tests`, `/check`; advanced review `/audit`; completion `/complete`. Reuse skills with correct ownership, not duplicate plans, tests, reviews, Git operations or approval systems. **Ownership split (since Beta.4):** Blueprint owns the specification, the build plan and its check-off, and the work commit through `/complete`; ESSPI owns approvals, reservation of work items, worktrees, previews and **all remote publishing** (push and PR creation, once, under PR Creation Approval). Blueprint's commit and landing questions are not asked a second time: the existing ESSPI authorization is the answer. This is skill text the model follows, not code ESSPI can enforce; the guard denies push, PR creation and merge for team sessions regardless. Blueprint 1.17 renamed the `doctor` and `status` skills to `blueprint-doctor` and `blueprint-status`; accept both. Verify whether each agent can load/invoke skills and how to split combined operations safely. Block implementation and publication until the relevant approval even if a Blueprint skill would otherwise perform them. Report incompatibility instead of bypassing safeguards.

## 11. Token and performance optimization

Reduce repeated context by combining related roles, reusing concise Scout findings, loading only relevant files and skills, avoiding duplicate planning/testing/review workflows and using deterministic scripts for Git, state, status, approval, GitHub polling, merge simulation, conflict-free synchronization and preview management. Invoke Scout only when needed, Sonnet for normal planning/build/verification, and Opus for justified advanced review. Use bounded retries, checkpointing and idle waiting. Create teams and preview servers only when requested; close unused sessions. Separate native teammates add context/communication cost; parallelism may reduce elapsed time while increasing total tokens. Lower-cost models can reduce cost per token, not necessarily token count. Do not promise savings without measurement.

## 12. Suggested repository structure

```text
esspi-ai-dev/
  .claude-plugin/plugin.json
  agents/{setup,code-scout,planning,development,verification,advanced-review}.md
  skills/{setup,team,coordinator,review}/SKILL.md
  engine/{coordinator,team-manager,team-orchestrator,workflow,approval,session,state,rules}.ts
  scripts/{detect-blueprint,setup-project,git-worktree,git-automation,verification,preview-manager,github-adapter,pr-monitor,branch-sync,workspace-manager}.ts
  hooks/
  config/
  tests/
  docs/
  README.md
```

This is illustrative, not a strict file list. Choose the simplest maintainable design. Use TypeScript for deterministic logic if appropriate. Avoid unnecessary dependencies or a second agent execution framework.

## 13. Testing and benchmarking

Test setup on new/existing projects with missing, incomplete, working or incompatible Blueprint; repeated setup and rejected setup changes. Test simple/standard/complex tasks; plan revision/rejection; verification failure; approval of selected revisions; bounded retries; PR rejection/update and CI failure. Test independent team concurrency, blocked dependencies, shared-file conflicts, stop/resume/cancel, new task IDs and state recovery.

Preview tests: Team 1 and Team 3 ready, Team 2 still developing; simultaneous previews with distinct ports; port occupied by unrelated process; repeated start; wrong/missing dependencies or environment; failed startup and readiness timeout; local binding; no branch switch; stale preview after revisions; preview stop without stopping team; safe cleanup after merge; restart recovery; no secrets in logs; shared test service conflicts; unsupported framework fallback. Verify the automatic preview does not create an extra approval, does not bypass verification or publish gates, runs only what the approved plan showed, is refused when the command, manifests or env files differ, and keeps each team's port across refreshes.

Feedback-loop tests: minor change applied without Revision Approval; substantive and material routing; paths, files, lines and cumulative limits; splitting a substantive change into small requests; out-of-bounds and security-sensitive files; unlimited developer feedback cycles with bounded repair attempts; `reject pr` without feedback pauses; PR approval stale after every cycle; revision and verification history preserved; other teams unaffected. Monitoring tests: automatic start, ACTIVE/INACTIVE reporting, notification once per team, auto-sync only of idle clean teams, conflicts never auto-resolved.

GitHub setup and synchronization tests: no CLI, authenticated correct account, incorrect host/account, expired or revoked auth, SSO required, read-only access, missing remote, multiple remotes, non-GitHub remote, SSH vs HTTPS transport, credential redaction, no setup write to remote. Test tracked PR merged (including squash), closed unmerged, unrelated target branch update, duplicate events, rate limiting, offline/restart reconciliation and stale state. Test committed clean and conflicted merge simulation without modifying active worktree, unsupported Git/error status, dirty worktree deferral, simultaneous agent edits, conflict proposal approval/rejection, stale conflict proposal, semantic regression despite clean merge, target changes after approval, re-verification, preview invalidation and fresh PR creation/update approval, published branch without force-push, missed merge events, no AI calls for deterministic polling/sync checks. Test Storyblok sandbox or coordinated draft preview when applicable.

Cross-terminal and workspace tests: execute two independent Claude sessions in the same repository at once, concurrent team claim, canonical state-root resolution from linked worktrees, monitor election, lock recovery, task-scoped tool execution, manual edit invalidation and editor view changes; execute the Workspace Manager test cases in Section 7A.

Safety tests: implementation without plan approval, cross-team/task approval reuse, changed plan or code after approval, unapproved review revisions, unauthorized push/PR/update/merge, an agent opening a minor-change cycle without the developer's own feedback record, rejected PR creation approval, PR creation approval incorrectly reused as merge approval, missing human merge or failed required CI, direct main push, destructive operation, overwriting another team, Blueprint bypass, process ownership violations and corrupted state. Fail safely.

Blueprint-landing tests (Beta.4): policy detection from the fetched ref for missing, malformed, old (below 1.12.0), wrong-value, local-only and remote-default-differs baselines; offline "cannot verify"; the typed proposal approval (wrong id, replay); config merge preserving unrelated keys, order and indentation; the pinned updater with stray changes refused; one setup PR and nothing pushed to the target; existing setup branch refused; readiness gate for start and queued activation with recovery never gated; unique feature reservation and Blueprint branch naming under simultaneous starts; local default fast-forward versus dirty, ahead and diverged; required preview, bounded retries, opt-out, manual stop and authorization revocation; the `/complete` guard window. **Live items not yet verified (open):** Blueprint 1.17 `/complete` in pull-request mode with pre-existing local commits; the model skipping Blueprint's commit and landing questions; a material change after the specification was archived; post-merge `/complete` recovery; real GitHub publishing and merge detection; three simultaneous real sessions. These require an approved cost limit.

Benchmark against Isaac's workflow on identical project snapshots and tasks with comparable model configurations. Measure input/output/cache tokens, model cost if available, agent calls, total and active elapsed time, approval wait, developer QA time, revisions, test results, regressions, PR success, conflicts and human intervention. Compare single-team and parallel execution separately; report measured results and quality alongside speed. Include preview resource use separately from model usage. Use actual numbers, not illustrative savings as results.

## 13A. Live workflow monitor (added in 0.1.0-beta.6)

Show the whole workflow of the team in the current worktree inside the Claude Code terminal, using Claude Code's native multiline `statusLine` with ANSI colours: title and team, task, every applicable stage vertically (Setup Agent when it ran, Code Scout, Planning Agent, Plan Approval, Development Agent, Verification Agent, Advanced Review when conditional, Local Preview, PR Creation Approval, PR Creation, Awaiting Merge, Task Completion) with completed (green check), running (blue), awaiting approval (yellow, with the exact command), pending (grey), conditional, skipped, failed and interrupted states, per-stage times aligned on the right, separators, then current activity, tokens, total elapsed time and Git branch. Refresh every 2 seconds in place, adapt to the terminal's width and height, detailed by default with an optional compact mode. Data only from real coordinator state, hook events and Claude Code's transcripts (never asked of an agent, never estimated; `n/a` when unknown; session, agent and task tokens kept distinct and de-duplicated); no extra model request; lightweight read-only renderer; hooks asynchronous and cheap outside team worktrees. Install only one `statusLine` entry in the user's settings through the existing setup approval or a typed enable command, preserve and chain a custom status line, never override managed settings, remember the user's disable, and restore on disable. Verify the layout in a real interactive Claude Code terminal before declaring it done.

## 14. Required initial planning deliverables

Your first task is read-only research and feasibility analysis. Review references and installed tools. Verify Blueprint detection, skill reuse, agent and session capabilities, worktree isolation, approval enforcement, local preview process management and recovery, GitHub CLI authentication (including enterprise policy), PR polling, target-ref tracking, merge-tree support, safe synchronization and stale approval invalidation. Identify risks, unsupported functionality, duplicate workflow steps and simplest reliable MVP. Explain trade-offs in simple English.

Present:

- Complete architecture, roles and ownership, with verified capabilities clearly separated from assumptions.
- Mermaid diagrams: overall system, setup detection/approval, parallel teams, per-team development and revision loops, independent approvals, coordinator state, local preview and QA lifecycle, optional multi-root workspace lifecycle, GitHub setup/authentication, PR merge monitoring and branch synchronization/conflict resolution.
- Exact GitHub-only authentication, monitoring and synchronization design, including offline recovery, safe checkpoints, conflict approval and least-privilege enforcement.
- Exact plan for the optional VS Code Workspace Manager, including safe file generation, opt-in, lifecycle, explicit open, platform support, view refresh limits, isolation and test strategy.
- Exact plan for preview manager including port allocation, safe environments, process ownership, readiness checks, stale code and cleanup.
- Technical implementation plan and repository structure, with minimal dependencies, MVP scope and phased rollout.
- Safety and permission strategy, test matrix, benchmarking strategy, limitations, and open decisions for the developer.

Suggested implementation phases after approval: discovery and architecture → setup and Blueprint integration → core agents and independent verification → coordinator/approval and Git controls (GitHub authentication, PR monitoring and safe branch synchronization) → parallel sessions/worktrees, local preview and optional VS Code workspace → supporting review/reporting/recovery → POC and benchmark. Challenge unnecessary complexity. Prefer a small proven MVP before scaling.

Do not install dependencies, modify project files, create the plugin, launch development servers, push changes or create PRs during this initial planning stage. Stop after presenting your technical plan and wait for my explicit approval before implementing anything.
