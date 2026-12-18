# ESSPI Launcher (VS Code)

A deliberately small extension (one file, no dependencies, no network) that opens the interactive Claude Code terminals of an ESSPI collaborative ticket's workers and, **since 0.4.0**, closes exactly those terminals again once the ticket is finished. **It decides nothing.** Authorization, validation and orchestration are done by the ESSPI engine (`esspi ticket ...`).

Since ESSPI Beta.15 the extension is **installed for you by `/esspi-ai-dev:setup`**: the plugin carries the verified package (`launcher/` inside the plugin folder), setup shows the version and checksum in its proposal, and installs it after you approve that proposal. Decline with `--without-launcher`. You never need to download or locate the `.vsix`; the manual commands below are the fallback.

The extension is optional. Independent teams (`/esspi-ai-dev:team`) never need it, and a collaborative ticket works without it too: `esspi ticket launch T<n> --manual` prints the same validated command for you to run in a terminal of your own.

## What it does

1. Watches the launch inbox (`~/.esspi-ai-dev/launch/inbox`, or `$ESSPI_STATE_HOME/launch/inbox`) for request files the engine wrote.
2. For a request that belongs to a folder of **this** VS Code window, runs the fixed command `esspi ticket launch-spec --request <id>`. The engine checks the single-use nonce, the approved plan and the worker's delegation, that the worktree is in place, and that **no session is already running** for that worker or in its worktree. It answers with the exact command line.
3. Checks the answer against a strict allow-list: a `claude` executable with an absolute path, working directory inside the repository, and exactly
   `--session-id|--resume <uuid> --name "ESSPI <ticket>.<tag> team <n>" [--settings '{"isolatePeerMachines":true}'] "<fixed prompt naming the task id>"`.
   The settings value is compared byte for byte; any other option is refused. `isolatePeerMachines` only makes Claude Code ask before a message reaches **another machine**; it restricts nothing on this one.
4. Opens one terminal with `createTerminal({ shellPath, shellArgs, cwd })` and reports the result with `esspi ticket launch-report`.
5. Writes `launcher-heartbeat.json` in ESSPI's state folder every 30 seconds: its version, its process, and the folders of this window. Setup reads it only to tell "installed" from "running for this repository"; nothing is decided from it.

The session starts in its own worktree, in **your** permission mode (no permission flag and no `--plugin-dir` is ever passed), with the installed ESSPI plugin. Claude Code's own repository trust applies exactly as if you had started the session by hand; the launcher never edits any Claude file or setting. A worker's brief reaches its session through ESSPI's `SessionStart` hook. Workers and the lead talk through Claude Code's own `SendMessage` / `ListAgents`; this extension has no part in that.

## Closing finished workers' terminals (0.4.0, protocol `close1`)

When a ticket's pull request is **merged** (confirmed by the provider), every worker is integrated and the short final summary has been shown, the engine may ask this extension to close the worker terminals it opened. The extension:

1. Runs the fixed command `esspi ticket close-spec --request <id>`; the engine re-checks the ticket, the worker, its immutable task / launch / session ids and its worktree, that no newer session exists, that it is not the lead's session, and that the worker **provably finished its last turn** (a quiet conversation file alone is never proof). It answers with the exact terminals that may be closed.
2. Proves **on its own side** that each terminal is the one it opened for exactly that launch (the VS Code terminal object; after a restart, the recorded process id, name and session). One unproven terminal means none is touched.
3. Runs `esspi ticket close-check --request <id>`: **immediately before disposal** the engine repeats every check, so a session that became active in the meantime is never closed. Only its go-ahead (the same terminals) lets the extension continue.
4. Closes with VS Code's own `terminal.dispose()` (no process is killed, no key is sent), then **waits for VS Code to confirm** that the terminal ended, and only then runs `esspi ticket close-report --request <id> --result closed`. A dispose that is not confirmed is reported as *left open*.

The lead's terminal, terminals you opened yourself, independent teams' terminals and anything this extension cannot prove stay open, and the reason is recorded (`esspi ticket cleanup`). Worktrees, branches, transcripts, reports and history are never touched. Switch it off with the setting `esspi.autoClose`; an older launcher (0.3.0) or a stopped one simply leaves the terminals for you to close, and nothing waits for it.

**Removed in 0.3.0:** the command *ESSPI: Restart ticket lead* and the messaging deny policy. The lead is your own Claude Code session.

## What it never does

- Run a command, path or text taken from a request file (only the request id and the repository folder are read, and both are validated).
- Send keystrokes or text to a terminal (`sendText` is never called), kill a process, or close a terminal it did not open for that exact launch.
- Start a second session (the engine refuses; a request can be used once, also across restarts of the extension).
- Do anything in an untrusted workspace (`capabilities.untrustedWorkspaces.supported = false`).
- Contact the network, run a shell string, or read a settings or permission file.

Turn automatic launching off with the setting `esspi.autoLaunch`, and automatic closing off with `esspi.autoClose`.

## Requirements

- **Linux or WSL2** (collaborative tickets are not available on native Windows or macOS in this release).
- **VS Code on Windows must use Remote-WSL** (open the project from inside WSL, with *WSL: Reopen Folder in WSL* or `code .` run in the WSL terminal). The extension is a *workspace* extension: it is installed and runs on the WSL side, where the ESSPI state folder, `esspi` and `claude` live. Installing it only on the Windows side does nothing.
- The `code` command available in your **WSL** terminal (it is VS Code's remote CLI, added when you open a WSL window; `which code` should print a path under `~/.vscode-server/`).
- Claude Code installed in WSL (`claude --version`) and the ESSPI plugin Beta.15 (`claude plugin list`).
- The workspace folder **trusted** in VS Code (Workspace Trust). The extension does nothing in an untrusted workspace.
- No Marketplace account and no internet access are needed for the extension itself.

## Build, install, update, uninstall

The package is built with Node alone (no `vsce`, no `npm install`, no network). From the repository root:

```bash
node extensions/esspi-launcher/scripts/build-vsix.mjs        # writes extensions/esspi-launcher/dist/esspi-launcher-<version>.vsix (Git ignores dist/)
```

The build is reproducible (explicit file list, fixed order and timestamps, stored entries): the same sources give the same bytes and the same sha256, which the command prints.

**Install by hand** (setup does this for you; in a terminal of your own; with VS Code Remote-WSL run it **inside the WSL distribution**, where `code` is the remote CLI; the extension declares `extensionKind: workspace`, so it is installed on the WSL side where the state folder and `claude` are):

```bash
code --install-extension /path/to/esspi-launcher-<version>.vsix
```

Then run *Developer: Reload Window*. Check it in the Extensions view (`esspi-local.esspi-launcher`) and in *Output → ESSPI Launcher*. Trust the workspace when VS Code asks (the extension does nothing in an untrusted one).

**Update:** raise `version` in `package.json` (any change to `extension.js` needs a new version), build again, then `code --install-extension <new.vsix> --force` and reload the window.

**Uninstall:** `code --uninstall-extension esspi-local.esspi-launcher` and reload the window. Nothing else is left behind: the extension keeps no state, and the ESSPI engine, state folder and plugin are not touched.

**Verify the file before installing** (the release notes and `SHA256SUMS` next to the `.vsix` carry the expected value):

```bash
sha256sum esspi-launcher-<version>.vsix
```

If the checksum differs, do not install it. You can also rebuild it yourself from the sources with the command above; the same sources give the same bytes.

Do not publish this package to the public VS Code Marketplace. Its publisher `esspi-local` is a local identity, not a registered one.

## Zero-model smoke test

```bash
node extensions/esspi-launcher/scripts/smoke.mjs        # [--vsix <file>] [--home <state folder>] [--code <command>] [--extensions-dir <dir>] [--max-age <seconds>]
```

It starts no Claude Code session and sends no model request. It checks, and prints PASS / FAIL / SKIP for each: the `.vsix` equals what the sources build now (the builder is reproducible); `code --list-extensions --show-versions` lists this extension at this version; the installed `extension.js` is the repository's; the extension **activated** (it writes `launcher-heartbeat.json` in ESSPI's state folder when VS Code loads it, then every 30 seconds; the heartbeat holds a version, a process id and a time, no secret, and nothing in ESSPI reads it for a decision); the engine answers the launcher's own fixed command and refuses an unknown request cleanly (this runs in a throwaway repository with a throwaway state folder); and `launcher.json` has the right owner and capabilities. A check that cannot be made on this machine is SKIP with the reason, never PASS.

## Manual launch fallback (no extension needed)

Everything the extension does can be done by hand, and a ticket never depends on it:

```bash
esspi ticket launch T1 --manual        # prints the exact, validated command for each ready worker
```

Run each printed command in a terminal of your own (one terminal per worker, started from a shell where your SSH agent is loaded). The engine applies the same checks (single use, nonce, no second session for the same worker); only the terminal opening is manual. Independent teams (`/esspi-ai-dev:team`) never need the extension.

## Troubleshooting

| Symptom | Check |
|---|---|
| `code: command not found` in the terminal | Open a VS Code window connected to WSL once (*WSL: Connect to WSL*), then open a new WSL terminal; or use VS Code's integrated terminal |
| The extension is listed but nothing happens | *Output, ESSPI Launcher*; is the workspace trusted? is `esspi.autoLaunch` on? run `node extensions/esspi-launcher/scripts/smoke.mjs` (`activated` needs a heartbeat under two minutes old) |
| It is installed in the Windows side only | `code --list-extensions --show-versions` inside WSL must list `esspi-local.esspi-launcher`; install it from the WSL terminal |
| No terminal opens when a ticket is activated | The request belongs to a repository folder that is **not open in this window**; or the engine refused (`esspi ticket status T1` names the reason, e.g. `LAUNCH_PENDING` for a terminal opened a moment ago, or a live session already running); use the manual fallback above |
| A second click does nothing | Intended: the engine refuses a second session for the same worker (duplicate-launch prevention) |
| The terminal opens but `claude` asks to trust the folder | Claude Code's own repository-trust dialog; answer it yourself. The extension never edits Claude's files or settings |
| A finished ticket's worker terminals stay open | By design when the launcher is older than 0.4.0 or not running, `esspi.autoClose` is off, the worker could not be proven idle, or the terminal was not opened by this launcher: `esspi ticket cleanup` lists each terminal with its reason. Close it yourself; its work is integrated and kept |
| After an update the old behaviour remains | Same version number? Reinstall with `--force`, then *Developer: Reload Window* |
| "launcher.json does not name an 'esspi' command" or the engine cannot be started | The extension runs the absolute `esspi` path that the engine records in `launcher.json` (in ESSPI's state folder, written with the first launch request, owner-only). After moving or reinstalling the plugin, the next `esspi ticket activate` rewrites it; until then use the manual fallback |

## Platforms

Linux and WSL (the same scope as ticket mode). Native Windows and macOS are not supported in this release.
