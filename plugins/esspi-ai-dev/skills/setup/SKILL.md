---
name: setup
description: One-time, idempotent setup of a repository for ESSPI AI-Dev: read-only discovery, AI Blueprint detection, GitHub readiness, then only the changes you approve. Type /esspi-ai-dev:setup.
disable-model-invocation: true
allowed-tools: Bash(esspi *)
---

1. Run `esspi setup-check` (read-only). The beta REQUIRES a fail-closed OS sandbox (`esspi sandbox-check` shows readiness and the exact settings): if it is not ready, tell the developer
   what is missing and how to fix it; ESSPI will refuse to start teams until it is. Never edit their Claude Code settings or install packages for them. Show the developer the report, what it proposes to change, which files are affected and the risks.
2. **Ask for approval only for what needs it:** installing or upgrading AI Blueprint, new dependencies, significant project or CI
   changes, installing the GitHub CLI, anything destructive. If nothing needs approval, skip the question.
   - Blueprint missing: propose the official method (`npx create-ai-blueprint@latest`) at a compatible version.
   - Installed but unconfigured: configure only what is missing (`/onboard` for a fresh scaffold, `/adopt` for an existing codebase),
     by following the skill files as the Setup Agent.
   - Working: reuse it and skip. Incompatible: report and propose; never upgrade or overwrite automatically.
3. After approval, start the `esspi-ai-dev:setup` agent to apply ONLY the approved changes.
4. GitHub: authentication is the developer's own: if the report says it is missing, give them `gh auth login --hostname <host> --web`
   to run in their own terminal. Never ask them to paste anything here.
5. Re-run `esspi setup-check --apply` (this works only because the developer typed `/esspi-ai-dev:setup` in the last hour; if esspi says it needs their request, ask them to type it again). If it reports no blockers it saves non-secret repository metadata (provider, remote, target
   branch). If the report found the VS Code CLI, mention once that an optional multi-root editor view exists and is OFF; enable it only if the
   developer says yes (`esspi workspace enable`, or re-run with `--enable-workspace`). Then say team 1 is ready. No sessions are started and nothing is pushed.

Setup is repeatable: a second run changes nothing that already works.
