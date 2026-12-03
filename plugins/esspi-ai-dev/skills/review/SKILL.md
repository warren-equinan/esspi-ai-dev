---
name: review
description: Read-only independent review of a branch, a path or the current changes, using the Verification Agent. Any fixes it suggests go through a team's gated workflow. Type /esspi-ai-dev:review [target].
argument-hint: [branch | path | PR number]
disable-model-invocation: true
allowed-tools: Bash(esspi *), Bash(git diff *), Bash(git log *)
---

Review target: `$ARGUMENTS` (empty means the current changes).

Start the `esspi-ai-dev:verification` agent in **review mode** with the target. It reads the code, runs the project's real checks,
and writes its findings to a file under `.claude/esspi-runs/` (not into the code; this is the task-less review folder. Team tasks use their own `.esspi/run` inside their worktree). In review mode it records nothing in any
team's task. Show the developer the findings by severity with the evidence behind each.

You change no code. If they want something fixed, tell them to start a team: `/esspi-ai-dev:team <n> "Fix: <finding>"`, so the
fix goes through plan approval, independent verification and PR approval like any other task.
