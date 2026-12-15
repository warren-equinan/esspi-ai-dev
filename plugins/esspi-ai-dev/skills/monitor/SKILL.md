---
name: monitor
description: The live workflow monitor shown under the Claude Code prompt inside a team's worktree. Usage /esspi-ai-dev:monitor <status|enable|disable|compact|detailed>.
argument-hint: <status|enable|disable|compact|detailed>
disable-model-invocation: true
allowed-tools: Bash(esspi *)
---

Arguments: `$ARGUMENTS`

The monitor is Claude Code's native status line, drawn by ESSPI from its own state files: every stage of the team's workflow, which one is running, what waits for the developer, per-stage
times, the current activity, tokens, elapsed time and the Git branch. It refreshes every 2 seconds and updates in place. It makes no model request and reads no Git, Git-host or transcript data when drawing.

- `status` (or no argument): run `esspi statusline status` and show it.
- `compact` / `detailed`: run `esspi statusline compact` or `esspi statusline detailed`. Detailed (the default) shows every stage; compact shows three lines.
- `enable` / `disable`: these change the `statusLine` entry in the developer's own Claude Code user settings, so `esspi` refuses unless the developer typed this exact command (the hook records it:
  one use, 10 minutes). Run `esspi statusline enable` or `esspi statusline disable` and show the result. Enabling keeps any status line they already had (shown above the monitor) and disabling
  restores it exactly. Setup (`/esspi-ai-dev:setup`) enables the monitor too unless the developer disabled it.

If `esspi` says it needs the developer's request, ask them to type the command themselves. Never edit their Claude Code settings by hand.
