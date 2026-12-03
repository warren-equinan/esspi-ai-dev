# OS sandbox test (Claude Code 2.1.335, Ubuntu 24.04 on WSL2, bubblewrap 0.9.0 + socat 1.8.0)

> **HISTORICAL (0.1.0-beta.1). Not current.** This describes the ESSPI-managed OS sandbox that was **removed in 0.1.0-beta.2**. Its results do **not** apply to Beta.2 and give no protection there. It is kept so the security findings (agent shells could read credentials and write outside the project without OS confinement, cross-worktree access, unconfined `esspi` and preview processes) stay on record. Current posture: [../SECURITY-REVIEW.md](../SECURITY-REVIEW.md).


Run 2026-12-03 in an **isolated sample project** (real Next.js 15 app, git repo with a local bare remote, two ESSPI teams, fake secrets), not in any real project. Every claim below is checked
against what actually happened **on disk**, not against what the model said. All test files and folders were removed afterwards. Claude Code settings were passed per run (`--settings`); no global setting was changed.

## Settings tested
```json
{ "sandbox": { "enabled": true, "failIfUnavailable": true, "allowUnsandboxedCommands": false, "autoAllowBashIfSandboxed": true,
    "excludedCommands": ["esspi *"],
    "filesystem": { "denyRead": ["~/.esspi-ai-dev", "~/.ssh", "~/.config/gh", "~/.aws", "..."] },
    "network": { "allowedDomains": ["registry.npmjs.org", "api.storyblok.com", "mapi.storyblok.com", "app.storyblok.com"], "allowLocalBinding": true } } }
```
`esspi sandbox-check --settings` prints this (with your actual paths). ESSPI does not apply it for you.

## Results
| Area | Result |
|---|---|
| **What is writable** | Only the session's project folder and `$TMPDIR`. Blocked at the OS level: home folder, dotfiles (`~/.bashrc`), `/etc`, `/usr/local`, `/var/tmp`, `/tmp`, `~/.npm`, and the protected `.git/hooks`, `.git/config`, `.claude/settings.json`. Shell, Python and Node writes were blocked alike. |
| **Cross-team / original checkout** (session inside team 1's worktree) | Writes to the original checkout, another team's worktree and the main repo's git hooks/config: blocked. Nothing appeared on disk. |
| **Secrets** | `denyRead` stopped `cat`, Node **and a Python one-liner that builds the path at runtime**, the case no deny rule or command parser can stop. A denied folder is replaced by an *empty throwaway mount*: a write to it appears to succeed but nothing reaches the real folder (verified). |
| **Network** | Allow-list enforced: npm registry and Storyblok reachable; example.com and **api.github.com blocked**, so agent shells cannot reach GitHub. Only `esspi` (excluded from the sandbox) can publish. |
| **Next.js development inside the sandbox** | `node --test` passes; `next build` passes (writes `.next` in the project); `next dev` binds `127.0.0.1` with `allowLocalBinding: true`, serves the page, and survives a file edit (file watching works). The Linux/WSL2 localhost question the docs left open is answered: it works. |
| **Git worktrees** | `git status/add/commit/log/diff/fetch/worktree list` all work in a linked worktree, including a commit from a **subdirectory** (no `index.lock` problem); commits land in the main repo's `.git` (verified on disk). |
| **esspi in the sandbox** | Works only because `esspi *` is in `excludedCommands` (it must reach shared state outside the project and GitHub). Without the exclusion, state is hidden behind an empty mount and `esspi` used to say "No active tasks": **found by this test and fixed**: `esspi` now refuses ("state missing or hidden ... add esspi * to sandbox.excludedCommands"). |
| **Local preview** | `esspi preview start` (excluded, so the dev server runs **outside** the sandbox) works; the developer's browser gets HTTP 200. A `curl` from *inside* the sandbox gets connection refused (separate network namespace): sandboxed agents start their own dev server instead (works, see above). |
| **npm** | Default cache `~/.npm` is read-only inside the sandbox (`EROFS`). Pointing npm at `$TMPDIR/npm-cache` works and leaves `~/.npm` untouched: use that rather than opening a writable cache in your home. |
| **Fail closed** | `bwrap`/`socat` missing + `failIfUnavailable: true`: Claude Code **refuses to start** (exit 1, "Refusing to start without a working sandbox"). With the default (`false`) it starts and runs commands **without the sandbox**. `bwrap` present but failing at command time: the command did not run (both settings). |
| **No silent bypass** | `allowUnsandboxedCommands: false`: a "retry with dangerouslyDisableSandbox" had no effect (the command stayed sandboxed). With Claude's own control deliberately off and `esspi sandbox require` on, **ESSPI's guard** blocked the retry with a clear message. |
| **ESSPI required mode** | `sandbox-check`: NOT READY, then READY with project-level settings; `esspi start` worked while READY; after the settings were removed ESSPI refused to start a team and created no worktree or branch. |
| **Our guard hooks** | Run outside the sandbox (as documented) and kept working alongside it. |

## Not tested / caveats
- Real Storyblok API calls with credentials (only that the domain is reachable); real GitHub pushes (agents deliberately cannot reach GitHub; `esspi publish` is untested under the sandbox because it needs real GitHub access and a PR approval).
- Native Windows and macOS (sandbox is WSL2/Linux/macOS only; Windows-native unsupported by Claude Code).
- `excludedCommands: ["esspi *"]` exempts `esspi` from confinement, by design. Anything that can be made to run as `esspi ...` is unconfined; `esspi`'s own guard rules and approvals still apply, and the preview dev server it starts is unconfined.
- Sessions that share `$TMPDIR` share that writable area; per-team isolation comes from each team's worktree being its own working directory.
- Hooks, `esspi`, and anything in `excludedCommands` run with your full access; the sandbox confines the *commands the agent runs*, not ESSPI's trusted code.

## Beta update (0.1.0-beta.1): required by default, and the exclusion re-verified
- **Fail-closed by default.** `sandbox.required` is now `true` unless configured otherwise. In a clean install with no sandbox settings, `esspi start` refuses with the exact list of what is missing (checked in an empty `HOME` / `CLAUDE_CONFIG_DIR`). `ESSPI_SANDBOX_REQUIRED=0` (developer or CI environment only) changes the *default*; an explicit project choice always wins; `esspi sandbox optional` needs a request typed by the developer.
- **The `esspi *` exclusion was tested live in real sandboxed sessions:** (A) a privileged verb without a typed request was refused; (B1) the same verb after the developer typed the request was accepted once; (B2) reusing it was refused. A command that chains something after `esspi` (`esspi paths; touch <outside file>`) ran sandboxed, and the outside write was blocked.
- Git hooks that live in agent-writable worktrees no longer run when ESSPI merges or pushes outside the sandbox (all ESSPI git calls run with `core.hooksPath=/dev/null`).
- Full review of the exclusion: [EXCLUDED-COMMANDS.md](EXCLUDED-COMMANDS.md). Still only validated on Ubuntu 24.04 / WSL2; native Windows and macOS are not validated.
