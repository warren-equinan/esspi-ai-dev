# Beta.16 notes: launcher install without a window connection, and approvals proven after the hook

Status: release prepared as `0.1.0-beta.16` in the working tree (commit, tag and push are the maintainer's). Verified offline only; the items under "Manual validation" need a real VS Code and a real Claude Code session.

Both changes come from the first live test of Beta.15 in a real GitHub project.

## 1. The launcher installs when VS Code's window connection is gone

**What happened.** `code --install-extension` failed with `connect ENOENT /run/user/1000/vscode-ipc-….sock`. On WSL with `systemd=true` the system removes `/run/user/<id>` when no login session is left, while the VS Code server keeps running. The terminal still carries `$VSCODE_IPC_HOOK_CLI` pointing into the deleted folder, so VS Code's remote `code` command cannot reach its window. Reloading the window does not help while the folder is missing (the server chose that folder from `$XDG_RUNTIME_DIR` when it started).

**What ESSPI does now** (`engine/launchersetup.ts`):

1. It checks the connection **before** using it: not set, folder gone, file gone, not a socket, or a socket nobody listens on (`ipcStatus`).
2. If the connection is unusable, or `code` fails like that, it uses the **matching VS Code Server's own command** (`~/.vscode-server/bin/<commit>/bin/code-server`). That command installs into the same extension folder and needs no window. It is trusted only when it sits in this account's `~/.vscode-server`, is executable, and its `product.json` commit equals its folder's commit (`serverCliFor`). A Windows-side `code` is never used.
   **It must also belong to the build that is running** (`chooseServer`): the process list (`/proc`, this user's processes whose program is that build's own `node`) must contain it, and its extension host is reported. If the newest command on disk is an older build, the running build is used when it passes the same checks; if several builds run (several windows), the build named by this terminal's own environment (`PATH`, `VSCODE_*`) decides; if that is unknown or not running, nothing is installed automatically and the manual steps are shown with the reason. A server started with `--extensions-dir`, `--server-data-dir` or `VSCODE_AGENT_FOLDER` gets the same `--extensions-dir` for the list, the install and the check afterwards; two different folders fail closed. With no server running at all the install is allowed and says it takes effect when VS Code starts. The window's extension host itself is never queried: only the server build and the extensions folder are checked, and the heartbeat after the reload is what proves activation.
3. Everything else is unchanged: the **same Setup Approval** (no second gate), the bundle checksum, version detection, no `--force` (so no downgrade), a list check after the install, and "installed" is never reported unless VS Code lists the bundled version.
4. Installed, activated and ready are three lines in `esspi setup-check` (`Installed: yes (0.3.0); Activated: no (not activated); Ready to open worker terminals: no`). A fresh install needs **Developer: Reload Window**.
5. Every `setup-check` re-assesses from scratch; only your explicit decline is remembered. A failed install leaves nothing behind and prints the exact `/esspi-ai-dev:setup approve <id>` to retry.
6. When neither command works, the message names the reason and gives a manual route that does not use the broken connection: **Extensions view → "..." → Install from VSIX…** (always works), or the server command spelled out.

**What ESSPI never does:** change systemd, enable linger, restart WSL, stop VS Code or any process, or need administrator rights. The repair of the connection is described to you as your own choice (`sudo loginctl enable-linger <you>`, then reload; or `wsl --shutdown` from Windows, which closes every VS Code window).

## 2. A typed approval is proven after the hook returns

**What happened.** Claude Code runs the `UserPromptSubmit` hook **before** it writes the typed message into the session transcript (the entry is stamped 10–30 ms after the hook returns; a new session's transcript file does not exist yet). Beta.15's hook looked for the message in the transcript and waited up to 4 seconds for something that could not appear. So the first attempt was always refused, and a retyped identical message only worked because it matched the *previous* entry.

**What ESSPI does now** (`engine/claims.ts`, `engine/provenance.ts`, `engine/hooks.ts`):

1. **Claim.** The hook checks everything it can about the origin (an interactive Claude Code session in this repository, not a worker, not print mode, the session's own transcript path under a trusted folder) and records a **claim**: session, transcript, the exact text, the time, and what the message is about. A decision claim is bound to the **task, approval type and approval hash** (plan version, report version) current at that moment; a request claim for a team is bound to that team's task. The hook returns at once and says "RECEIVED BUT IS NOT VERIFIED YET … run `esspi settle`". **A claim grants nothing.**
2. **Proof.** When ESSPI next runs (`esspi settle`, any `esspi` command, the next prompt, a session start, the background watcher) it looks for the proof: an entry in that session's transcript that Claude Code marked as typed by a person (`origin.kind = "human"`), with exactly the claimed text, stamped at or just after the claim (an older identical message is never accepted; one already in the transcript counts only while it is still the latest thing you typed), and not used before.
3. **Apply.** The entry is used up and the claim moved to *settling* in **one locked write**, so two processes settling at once cannot both apply it; only the winner applies the decision. It is applied against the bound task and hash: a plan or report that changed meanwhile is refused as stale and nothing is approved.
4. **Fail closed.** A claim expires after 2 minutes. Messages from another session (`origin` peer, notification, tool result, hand-back), forged or edited claims (each is signed), expired or replayed messages, and a transcript without origin markers where peer messages are possible are all refused with the reason. A message you typed twice is applied once.
5. **Visible.** The Live Monitor keeps showing **AWAITING DEV APPROVAL** until the proof is seen: "(verifying your message…)" while a claim waits, "(last message NOT verified)" with the reason after a failure. `esspi pending` / `esspi status` say the same. Other teams are not held. `esspi provenance-check` lists recent claims, trusted transcript folders and recent refusals.

You type an approval **once**. The agent's next step (its instructions now say so) is `esspi settle`; even if it does not, the next `esspi` command, the next prompt or the watcher settles it.

### Hardening added before release
- **One message, one claim.** Claims proven by the same transcript entry are grouped. Identical requests (same task, operation and version) apply once and the copies end silently. Requests that ask for different things (another team, ticket or version; a forged claim bound to a newer hash racing yours) are **ambiguous**: the message is used up, **no** claim is applied, and you are told to type it again. ESSPI never chooses one.
- **Claim binding is re-checked against the words.** A decision claim must name the same team and approval type as the message, a request claim the same operation and team; otherwise it is refused before anything is recorded.
- **Interrupted settlement.** The claim stores the entry that proved it. A claim stuck in *settling* for over 60 seconds is recovered: if an approval or authorization already carries that entry (`via`), the claim is marked applied and nothing is applied again; otherwise one process (a compare-and-set on the claim) re-applies it; after two takeovers, or if the claim's signature or its ledger entry is missing, it fails closed. Re-applying is safe because the decision is still bound to the task and hash. One residue: a plan approval that stopped before its derived "Local preview" authorization was written does not re-create it; type the preview request.
- **Old entries.** An entry in another session's transcript, stamped far after the claim, already used, or superseded by a later message you typed never authorizes a new claim. Typing a message again always works (a new entry).

## Limits (unchanged in kind from Beta.14/15)

- Code running as the same operating-system user can still write a transcript or edit ESSPI's files. This protects against an AI session's tool calls and other sessions' messages, not against arbitrary local code.
- An agent that runs the hook script from inside a session can create claims (they grant nothing and expire); it can fill the claim list (40 kept) and so make you type an approval again, never approve.
- A claim that finds your message before you finish typing another identical one can take it first; both have the same effect, bound to the same hash.
- A message already used and a duplicate hook run (two copies of the hook) end silently.
- If Claude Code changes its transcript format, proof fails closed (approvals stop until ESSPI is updated); `esspi provenance-check` shows why.

## Manual validation (needs your machine)

1. In a WSL window whose `/run/user/<id>` is gone (the state the live test was in): `esspi setup-check` should show "VS Code Server's own command, used because this terminal's window connection is not usable", and after approving, the launcher installed; then **Developer: Reload Window** and `esspi setup-check` shows activated/READY.
2. Type `/esspi-ai-dev:setup` as the **first** message of a fresh session, then the approval once: no second typing, no "transcript does not exist".
3. Type a Plan Approval and a PR Creation Approval once each; the monitor shows "(verifying…)" for a moment and then clears.
4. Check the real behaviour of Reload Window after a server-command install on your VS Code version (not verifiable offline).
5. With a new Claude Code than 2.1.352, or after resuming a session (`--resume`, which may change the session id), type one approval and confirm it is applied; `esspi provenance-check` explains a refusal.
6. With two VS Code windows on different server builds, run `esspi setup-check` from a terminal in each: it should name this terminal's build, or refuse with the manual steps; it must never install into the other window's build.
7. Two teams awaiting approval at once: type each approval once; each applies to its own team only.
8. Kill `esspi` in the middle of an approval (rare): after a minute the claim is recovered and the approval exists exactly once.
