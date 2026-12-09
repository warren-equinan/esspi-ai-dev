---
name: setup
description: One-time, idempotent setup of a repository for ESSPI AI-Dev: read-only discovery, AI Blueprint detection, GitHub readiness, then only the changes you approve. Type /esspi-ai-dev:setup.
argument-hint: "[approve <proposal id>]"
disable-model-invocation: true
allowed-tools: Bash(esspi *)
---

1. Run `esspi setup-check` (read-only). ESSPI does not manage an OS sandbox; do not propose sandbox settings. The only Claude Code setting it ever touches is one `statusLine` entry in the developer's user settings for the live workflow monitor: the report ends with a "Live workflow monitor" section that shows exactly what would change (an existing status line of theirs is kept and chained, never replaced). It is applied by step 5 with the same typed setup request, unless they turned the monitor off (`/esspi-ai-dev:monitor disable`). Never install packages for them without approval. Show the developer the report, what it proposes to change, which files are affected and the risks.
2. **Ask for approval only for what needs it:** installing or upgrading AI Blueprint, new dependencies, significant project or CI
   changes, installing the GitHub CLI, anything destructive. If nothing needs approval, skip the question.
   - Blueprint missing: propose the official method pinned to the tested version (`npx create-ai-blueprint@1.17.0`), never `@latest`.
   - Installed but unconfigured: configure only what is missing (`/onboard` for a fresh scaffold, `/adopt` for an existing codebase),
     by following the skill files as the Setup Agent.
   - Working: reuse it and skip. Incompatible: report and propose; never upgrade or overwrite automatically.
   - **Pull-request landing (standard for Team Mode, needs Blueprint 1.12.0 or later):** the report ends with a "Blueprint pull-request landing" section. If it says READY, nothing to do. If not, it shows the exact proposal and its 8-character id:
     a pinned upgrade to 1.17.0 only when the installed version is older than 1.12.0 (a compatible version is never touched), and one key, `git.landing: "pull-request"`, merged into `blueprint/config.json` with every other key preserved. Show it and tell the developer
     to approve exactly that by typing `/esspi-ai-dev:setup approve <id>`. Then run `esspi setup-landing apply`: it prepares a dedicated branch and worktree, runs the pinned updater itself, pushes only that branch and opens ONE setup PR. Give them the PR URL;
     they squash-merge it in GitHub, then run `/esspi-ai-dev:setup` again to confirm READY. Teams cannot start until it is landed. Do not run the updater, push or open the PR yourself, and never push to the default branch.
3. After approval, start the `esspi-ai-dev:setup` agent to apply ONLY the approved changes.
4. GitHub: authentication is the developer's own: if the report says it is missing, give them `gh auth login --hostname <host> --web`
   to run in their own terminal. Never ask them to paste anything here.
5. Re-run `esspi setup-check --apply` (it saves nothing while the landing policy is not landed on the baseline; this works only because the developer typed `/esspi-ai-dev:setup` in the last hour; if esspi says it needs their request, ask them to type it again). If it reports no blockers it saves non-secret repository metadata (provider, remote, target
   branch). If the report found the VS Code CLI, mention once that an optional multi-root editor view exists and is OFF; enable it only if the
   developer says yes (`esspi workspace enable`, or re-run with `--enable-workspace`). Then say team 1 is ready. No sessions are started and nothing is pushed.

Setup is repeatable: a second run changes nothing that already works.
