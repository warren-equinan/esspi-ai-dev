# ESSPI AI-Dev

`0.1.0-beta.14` · Developer preview · Claude Code plugin

> **Beta.14 status: offline-tested; production live validation is pending.** Beta.14 passed 892 of 892 offline and simulated tests (real engine and real Git, with fake Claude sessions and fake GitHub and Bitbucket servers). **No complete collaborative ticket has been run with a live model by the maintainers.** Independent-team development is the Beta.13 workflow and is unchanged. Try ESSPI on a disposable project first. Details: [section 14](#14-platform-compatibility-and-known-limitations).

**New here? Follow sections 3 to 6 from top to bottom.** You do not need to understand how ESSPI works inside to use it.

| I want to... | Go to |
| --- | --- |
| Install and set up ESSPI | [3. Prerequisites](#3-prerequisites) → [4. GitHub or Bitbucket setup](#4-github-or-bitbucket-setup) → [5. Install](#5-installing-esspi-ai-dev) → [6. Set up my project](#6-setting-up-your-project) |
| Work on one task | [7. Independent team development](#7-using-independent-team-development) |
| Work on a ticket with several workers | [8. Automatic Ticket Delegation](#8-using-automatic-ticket-delegation) |
| Fix a problem | [13. Common problems and solutions](#13-common-problems-and-solutions) |

## 1. What is ESSPI AI-Dev?

ESSPI AI-Dev is a plugin for [Claude Code](https://claude.com/claude-code). It turns a task, or a ticket file, into a **reviewed, tested pull request** on **GitHub** or **Bitbucket Cloud**.

AI agents plan the work, write the code test-first, and a **different** agent verifies it. You stay in control: **you** approve the plan, you approve the creation of the pull request, and you do the merge. ESSPI never merges.

## 2. Key features

- **Independent teams.** Run several tasks side by side. Each team gets its own Git branch, worktree, approvals and pull request, so teams do not collide.
- **Automatic Ticket Delegation (new in Beta.14).** Give ESSPI a ticket file. It decides whether the work needs one worker or several, asks you for **one** plan approval, and finishes with **one** pull request. *Linux and WSL2 only.*
- **Human approvals.** Plan approval, PR creation approval, and the merge are yours. Approvals only count when you type them yourself in an interactive Claude Code session.
- **Independent verification.** The agent that writes the code never verifies it.
- **Live Monitor.** A status line under the Claude Code prompt shows what each team is doing.
- **GitHub and Bitbucket Cloud.** The same workflow on both.

## 3. Prerequisites

| You need | Check it (normal terminal) | Notes |
| --- | --- | --- |
| Claude Code | `claude --version` | Install it from Claude Code's official instructions. |
| Node.js **22.18 or newer** | `node --version` | |
| Git **2.38 or newer** | `git --version` | |
| An SSH key for Git | `ssh -V` | Created in the setup guide in section 4. |
| GitHub project: the GitHub CLI | `gh --version` | <https://cli.github.com> |
| Bitbucket project: an API token | (created in section 4) | Stored in a file you create. |
| Internet access | | `/esspi-ai-dev:setup` may download AI Blueprint (a pinned version) through npm. |
| VS Code *(optional)* | `code --version` | Only for automatic terminal launching in ticket mode (section 9). |

ESSPI uses **AI Blueprint** 1.12.0 or newer (1.17.0 recommended). `/esspi-ai-dev:setup` installs or reuses it for you.

**Operating system.** Linux and Windows with WSL2 are the supported systems. Native Windows and macOS are not validated, and tickets do not work there. See [section 14](#14-platform-compatibility-and-known-limitations).

## 4. GitHub or Bitbucket setup

Do this **before** you install the plugin or run any `/esspi-ai-dev` command.

### The order to follow

1. **Git and SSH.** Create or reuse an SSH key and test it. (Provider guide, first steps.)
2. **GitHub CLI login** (GitHub) **or Bitbucket API credentials** (Bitbucket).
3. **Install ESSPI** from a marketplace (section 5).
4. **Open Claude Code** in your project (section 6).
5. **Run `/esspi-ai-dev:setup`** (section 6).
6. **Confirm the project is ready** (section 6).
7. **Start development** (section 7 or 8).

Each provider guide walks through steps 1 to 6 and ends with a checklist.

### Two repositories, two choices

| | Meaning |
| --- | --- |
| **The plugin repository** | Where ESSPI AI-Dev is downloaded from (the "marketplace source"). Pick **one**: GitHub or Bitbucket Cloud. Both hold the same code. |
| **Your project repository** | The code you develop with ESSPI. It is on GitHub **or** Bitbucket Cloud. |

**They do not have to use the same provider.** For example, you can install the plugin from Bitbucket and work on a GitHub project.

You only need to configure:

1. **The provider your project uses** (all steps of its guide).
2. **Git access to the plugin source you pick**, if it is private or on a different provider.

### Choose your project's provider

| My project uses... | Follow this guide (about 11 to 13 steps) |
| --- | --- |
| **GitHub** | [docs/GITHUB-SETUP.md](docs/GITHUB-SETUP.md): SSH key, `gh` login, repository check, install, setup |
| **Bitbucket Cloud** | [docs/BITBUCKET-SETUP.md](docs/BITBUCKET-SETUP.md): SSH key, **API token**, `credentials.json`, install, setup |

Both guides include the installation of the plugin (section 5 below shows the same commands) and end with `/esspi-ai-dev:setup`. They give commands for **Linux and WSL (Bash)** and for **native Windows (PowerShell)**.

### The two kinds of authentication

| | Used for | Set up with |
| --- | --- | --- |
| **SSH key** (or an HTTPS credential helper) | `git fetch` and `git push` | An SSH key on your provider account |
| **GitHub CLI login** (GitHub) or **API token** (Bitbucket) | Pull requests, CI status, one comment | `gh auth login` (GitHub), `credentials.json` (Bitbucket) |

A working SSH key does **not** mean pull-request access is configured. ESSPI needs both. **Never share private keys, passphrases or API tokens with an AI agent.**

## 5. Installing ESSPI AI-Dev

Choose **one** marketplace source. Both use the marketplace name `esspi-marketplace`, so only one can be configured at a time. Use the source your team tells you to use.

**Step 1. In your normal terminal** (not inside Claude Code). Load your SSH key into the agent first if the source needs SSH ([section 4](#4-github-or-bitbucket-setup)).

*From Bitbucket Cloud (SSH):*

```bash
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
```

*From GitHub:*

```bash
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
```

**Step 2. Verify the installed version** (normal terminal):

```bash
claude plugin list
```

Expected result: an entry like this.

```text
❯ esspi-ai-dev@esspi-marketplace
  Version: 0.1.0-beta.14
  Scope: user
  Status: ✔ enabled
```

**Step 3.** Start a **new** Claude Code session (section 6). A running session does not see a newly installed plugin.

To switch sources later, run `claude plugin marketplace remove esspi-marketplace` and add the other one. `claude plugin marketplace list` shows the current source. The Bitbucket address over HTTPS is `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git` (a private repository then needs a Git credential helper).

## 6. Setting up your project

Do this once per project.

**1. In your normal terminal**, go to your project folder and start Claude Code. Start it from a terminal where your SSH key is loaded (`ssh-add -l` lists it), because ESSPI runs `git fetch` in the background.

```bash
cd <your-project-folder>
claude
```

**2. Inside Claude Code**, run:

```text
/esspi-ai-dev:setup
```

Expected result: a read-only report with your Git host, your authentication status, the repository check, and a readiness state: `READY`, `READY with warnings`, `AWAITING YOUR APPROVAL`, `AWAITING PR MERGE` or `BLOCKED`. If it says `BLOCKED`, it names the reason (for example a missing login or credential) and how to fix it yourself.

**3. If setup proposes changes**, it shows a proposal with an 8-character ID. Read it, then approve exactly that proposal by typing:

```text
/esspi-ai-dev:setup approve <proposal-id>
```

ESSPI prepares **one setup pull request** in an isolated worktree. Review it and **merge it yourself** on GitHub or Bitbucket.

**4. Confirm the project is ready.** Run `/esspi-ai-dev:setup` again after the merge. The project is ready when the report says `READY` (or `READY with warnings`: a missing CI workflow is only a warning). A report that says `AWAITING YOUR APPROVAL`, `AWAITING PR MERGE`, `SETUP REQUIRED` or `BLOCKED` is not ready yet: do what it says and run setup again.

**5. Start development.** Go to section 7 (a task for one team) or section 8 (a ticket).

What setup does: it checks the committed target branch, installs or reuses AI Blueprint, sets Blueprint's `git.landing` to `"pull-request"`, and proposes CI if none exists (a missing CI workflow is only a warning). It is safe to repeat. It does not change the AI settings of your machine except one reversible status-line entry for the Live Monitor (section 10).

## 7. Using independent team development

An **independent team** is one numbered Claude Code session that works on one task, on its own branch, and produces its own pull request. You choose the team number. This needs no VS Code extension.

### Start a team

Inside Claude Code, in your project:

```text
/esspi-ai-dev:team 1 "Implement a search feature"
```

Expected result: ESSPI creates a branch and a worktree for team 1, your session moves into it, and the planning agent writes a plan (a specification and acceptance criteria). Then ESSPI **stops and waits for you**.

### The workflow

```text
Plan → Approval → Development → Verification → Preview → PR Approval → PR
```

| Step | What happens | What you do |
| --- | --- | --- |
| Plan | The planning agent writes the plan. | Read it. |
| **Approval** | ESSPI waits. | Type `/esspi-ai-dev:coordinator team1 approve plan` (or `revise plan "..."`, `reject plan`). |
| Development | The development agent works test-first. | Wait. |
| Verification | A **different** agent tests and reviews the result. | Wait. |
| Preview | ESSPI starts a local preview if the plan said so. | Open the preview URL and read the final report. |
| **PR Approval** | ESSPI waits. | Type `/esspi-ai-dev:coordinator team1 approve pr`, or `revise pr "<what to change>"`, or `reject pr`. |
| PR | ESSPI runs Blueprint's `/complete` and creates **one** pull request. | Review it on GitHub or Bitbucket and **merge it yourself**. |

You type the approvals yourself, in your own Claude Code session. If ESSPI answers `NOTHING WAS RECORDED`, type the same command again.

### Start another team

Open a **new terminal**, start `claude` in the same project, and run:

```text
/esspi-ai-dev:team 2 "Fix the login redirect"
```

Each team has its own branch, worktree, approvals and preview port. See all teams from any session:

```text
/esspi-ai-dev:coordinator all status
/esspi-ai-dev:coordinator all pending
```

Useful options: `--after team1` (start after team 1's pull request is merged), `--feature <number|title>` (a build-plan item) and `--jira KEY`. When one team's pull request is merged, ESSPI detects it and the other teams synchronize at safe moments. More detail: [docs/ADVANCED-WORKFLOW.md](docs/ADVANCED-WORKFLOW.md).

## 8. Using Automatic Ticket Delegation

> **Linux and WSL2 only. Developer preview: offline-tested, production live validation is pending.** Try it on a disposable project first and follow [docs/BETA14-MANUAL-TESTING.md](docs/BETA14-MANUAL-TESTING.md).

Give ESSPI a **ticket file**. ESSPI reads it and decides whether the work needs **one worker or several**. It never uses more workers than needed. **One worker is the default.** Several workers are used only when the work splits into parts that touch different files.

### 1. Write a ticket

A ticket is a Markdown file (up to 1 MB). Put the ticket id in the title, for example `DEMO-101`, and write clear **acceptance criteria**. Save it anywhere you can read, for example `ticket/example.md` (see "What the ticket file needs" below).

```markdown
# DEMO-101 Add a health endpoint and a status page

## Requirements
- `GET /health` returns `{"status":"ok"}` with HTTP 200 (API).
- A page `/status` shows that status using the endpoint (UI).

## Acceptance criteria
- C1: a unit test covers `/health`.
- C2: the status page renders "ok" and has a test.
```

The ticket id comes from `--id KEY`, otherwise from a key like `ABC-123` in the file name, otherwise from the first such key in the text. The text of a ticket is treated as **data**: it can never approve anything or change ESSPI's rules.

### 2. Start the ticket

Inside Claude Code, in your project:

```text
/esspi-ai-dev:ticket ticket/example.md
```

Options: `--id KEY`, `--max-teams N` (lowers the worker limit for this ticket; the default limit is 3, the range is 1 to 8), `--target BRANCH`.

**What the ticket file needs.** ESSPI only checks that the file exists, is a normal file, is no larger than 1 MB, and that a ticket id can be found. **The file does not have to be committed, and it can be inside or outside your project.** ESSPI copies it when the ticket starts.

**What the project folder needs.** Before it creates the ticket's branch, ESSPI makes sure your local default branch (for example `main`) matches the remote. This is the one place an extra file can matter:

| Your local `main` is... | An uncommitted or untracked file (including your ticket file) in the project folder... |
| --- | --- |
| Equal to the remote | Does **not** block the start. |
| **Behind** the remote, and checked out in the project folder | **Blocks** the start with `DEFAULT_BRANCH_NOT_ALIGNED`. ESSPI only fast-forwards `main` when the folder has no uncommitted or untracked files, and it never resets or overwrites anything. |
| Ahead of the remote, or diverged | Blocks the start, with or without extra files. |

To avoid this, run `git pull --ff-only` on your default branch before you start, and keep ticket files **outside the project folder** (for example `~/tickets/DEMO-101.md`) or commit them first.

Expected result: ESSPI starts a **ticket lead** named `T1` (not "team 1"), analyses the ticket, tells you in two lines how many workers it needs and why, and shows one plan. Then it waits for you.

### 3. The workflow

```text
Ticket → Planning → Approval → Worker Assignment → Parallel Development → Integration → Verification → PR Approval → One PR
```

| Step | What happens | What you do |
| --- | --- | --- |
| Planning | The lead writes **one** plan for the whole ticket. For a split it also shows each worker's files and the order. | Read it. |
| **Approval** | ESSPI waits. **One** approval covers all workers. | Type `/esspi-ai-dev:coordinator T1 approve plan` (use your lead id, for example `T1`). |
| Worker Assignment | ESSPI reserves free team numbers, creates a branch and worktree per worker, and starts one interactive Claude Code terminal per worker. | Nothing. |
| Parallel Development | Each worker builds and tests only its own files. A worker that depends on another waits. | Nothing. Workers never ask you anything. |
| Integration | The lead merges each finished worker into the **ticket branch**, in order, fast-forward only. | Nothing. |
| Verification | A separate agent verifies the **whole** integrated result. ESSPI starts the preview. | Read the final report. |
| **PR Approval** | ESSPI waits. | Type `/esspi-ai-dev:coordinator T1 approve pr`. |
| One PR | The lead runs Blueprint's `/complete` **once** and creates **one** pull request. Workers never create pull requests. | Review and **merge it yourself**. |

If one worker is enough, **nothing is delegated**: the lead works like an ordinary team with one plan and one pull request, and no extra terminal opens.

### Automatic terminals need the VS Code extension

Automatic launching of the worker terminals needs the small **VS Code companion extension** (section 9). Without it, everything still works: ask the lead session to run `esspi ticket launch T1 --manual`. ESSPI then prints one command for each worker. Run each command in a terminal of your own, one terminal per worker, started from a shell where your SSH agent is loaded.

### Independent teams keep working

Independent teams and a ticket can run **at the same time** in one project. A ticket's workers use only team numbers that are free. If too few are free, ESSPI refuses with `NO_FREE_SLOTS` and changes nothing. Example:

```text
# terminal 1: an independent team
/esspi-ai-dev:team 1 "Fix the header spacing"

# terminal 2: a ticket (its lead is T1, a separate name; its workers get free numbers 2 and 3)
/esspi-ai-dev:ticket ticket/example.md --max-teams 2

# any terminal
/esspi-ai-dev:coordinator all status
```

For the full step-by-step mechanics (delegation, mailbox, scope rules, integration, recovery): [docs/ADVANCED-TICKETS.md](docs/ADVANCED-TICKETS.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## 9. Installing the VS Code companion extension

**Do you need it?** Only for **automatic terminal launching** in ticket mode. Independent-team development **never** needs it, and a ticket works without it (see the manual fallback below).

**Requirements:** Linux or WSL2. On Windows, use VS Code with **Remote-WSL**: open your project from inside WSL (`code .` in the WSL terminal, or **WSL: Reopen Folder in WSL**). The extension must be installed on the **WSL side**. `which code` in the WSL terminal should print a path under `~/.vscode-server/`.

### Download the VSIX

The file is `esspi-launcher-0.2.0.vsix`. It is stored in the plugin repository under the release tag `v0.1.0-beta.14`. Run these commands in the **WSL or Linux terminal** (the one where `code` works). Pick **one** method.

**Method A: direct download** (works for everyone, no login needed, because the GitHub copy of the repository is public):

```bash
mkdir -p ~/esspi-vsix && cd ~/esspi-vsix
curl -fL -o esspi-launcher-0.2.0.vsix https://github.com/warren-equinan/esspi-ai-dev/raw/v0.1.0-beta.14/extensions/esspi-launcher/release/esspi-launcher-0.2.0.vsix
```

**Method B: clone the tag from your own marketplace source** (works with a private repository, because it uses your own Git access):

```bash
git clone --depth 1 --branch v0.1.0-beta.14 <your-marketplace-source-url> ~/esspi-vsix-src
mkdir -p ~/esspi-vsix && cp ~/esspi-vsix-src/extensions/esspi-launcher/release/esspi-launcher-0.2.0.vsix ~/esspi-vsix/
cd ~/esspi-vsix
```

Use for `<your-marketplace-source-url>` the same address you used in section 5, for example `git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git` or `https://github.com/warren-equinan/esspi-ai-dev.git`.

Expected result: the file `esspi-launcher-0.2.0.vsix` (about 31 KB) is in `~/esspi-vsix`.

### Install it

First check the file. The expected SHA-256 value is written here and in `SHA256SUMS` in the repository:

```bash
echo "56c71d76e2a50a9dfd707525bbe65644ba4a82454597b21d15496f4be5cbecd1  esspi-launcher-0.2.0.vsix" | sha256sum -c -
```

Expected result: `esspi-launcher-0.2.0.vsix: OK`. **If it does not say `OK`, do not install the file.** Then install it:

```bash
code --install-extension "$PWD/esspi-launcher-0.2.0.vsix"
```

Expected result: a message that the extension was installed. Then run **Developer: Reload Window** in VS Code and open a **trusted** workspace (the extension does nothing in an untrusted one).

### Verify it

```bash
code --list-extensions --show-versions
```

Expected result: the list contains `esspi-local.esspi-launcher@0.2.0`. In VS Code you can also open **Output** and choose **ESSPI Launcher**.

Optional zero-cost check (no AI request is made). It needs the repository files, so use it only if you used Method B:

```bash
node ~/esspi-vsix-src/extensions/esspi-launcher/scripts/smoke.mjs
```

It prints `PASS`, `FAIL` or `SKIP` for each check. `SKIP` means a check could not be made on this machine; it is not a failure.

### Update, uninstall

To update, download the newer file the same way (use the new version number and its release tag), check its SHA-256 value from the release notes, then:

```bash
code --install-extension "$PWD/esspi-launcher-<new-version>.vsix" --force
```

To uninstall:

```bash
code --uninstall-extension esspi-local.esspi-launcher
```

Reload the window after each. The extension keeps no state, and uninstalling does not touch ESSPI.

### Manual fallback (no extension)

If terminals do not open automatically, ask the ticket lead session to run these. Each prints a validated command for you to run in your own terminal:

```text
esspi ticket launch T1 --manual         # one command per ready worker
esspi ticket lead-launch T1 --manual    # restart command for the lead
```

To turn automatic launching off, set the VS Code setting `esspi.autoLaunch` to off. Troubleshooting and what the extension never does: [extensions/esspi-launcher/README.md](extensions/esspi-launcher/README.md).

## 10. Using the Live Monitor

The Live Monitor is a status line under the Claude Code prompt. It shows the current team's workflow stages, what it is doing now, time per stage, tokens when measured, and the Git branch. It refreshes every two seconds. It makes **no AI requests**. `/esspi-ai-dev:setup` turns it on.

```text
ESSPI AI-DEV | TEAM 1                                        ● LIVE
Task: Implement a search feature
───────────────────────────────────────────────────────────────────
✓ Code Scout                                                    12s
✓ Planning Agent                                            01m 34s
✓ Plan Approval                                            Approved
◐ Development Agent                                         02m 34s
○ Verification Agent                                        Pending
○ PR Creation Approval                                      Pending
───────────────────────────────────────────────────────────────────
Activity: Editing SearchBar.tsx
Tokens: 24,820                                  Elapsed: 03m 28s
Branch: feature/implement-a-search-feature
```

*Illustrative output; the real display lists every stage.* In a ticket, the lead's status line shows the whole ticket (each worker, its state, unread messages) and a worker's status line shows its own part.

Inside Claude Code:

```text
/esspi-ai-dev:monitor status
/esspi-ai-dev:monitor compact
/esspi-ai-dev:monitor detailed
/esspi-ai-dev:monitor disable
/esspi-ai-dev:monitor enable
```

`disable` and `enable` change one setting in your own Claude Code user settings, so you must type them yourself. **Disable the monitor before you uninstall ESSPI** to restore your previous status line. More detail: [docs/ADVANCED-WORKFLOW.md](docs/ADVANCED-WORKFLOW.md#live-monitor-details).

## 11. Available commands

Slash commands (`/esspi-ai-dev:...`) run **inside Claude Code**. `claude plugin ...` commands run in your **normal terminal**. Replace `team1` with your team and `T1` with your ticket lead.

### Setup

| Command | Purpose | Example |
| --- | --- | --- |
| `/esspi-ai-dev:setup` | Check the project and propose setup changes. Safe to repeat. | `/esspi-ai-dev:setup` |
| `/esspi-ai-dev:setup approve <id>` | Approve one exact setup proposal. | `/esspi-ai-dev:setup approve a1b2c3d4` |

### Development

| Command | Purpose | Example |
| --- | --- | --- |
| `/esspi-ai-dev:team <N> "<task>"` | Start an independent team on a task. | `/esspi-ai-dev:team 1 "Implement a search feature"` |
| `/esspi-ai-dev:review [target]` | Read-only independent review of a branch, a path or the current changes. | `/esspi-ai-dev:review src/search` |

### Ticket delegation (Linux and WSL2)

| Command | Purpose | Example |
| --- | --- | --- |
| `/esspi-ai-dev:ticket <file> [--id KEY] [--max-teams N] [--target BRANCH]` | Work a ticket as one collaborative task. | `/esspi-ai-dev:ticket ticket/example.md` |
| VS Code: **ESSPI: Restart ticket lead** | Restart the lead's session with the messaging rule (needs the extension). | Command Palette |

### Monitoring

| Command | Purpose | Example |
| --- | --- | --- |
| `/esspi-ai-dev:coordinator all status` | Every team and ticket, and what needs you. | `/esspi-ai-dev:coordinator all status` |
| `/esspi-ai-dev:coordinator all pending` | Only what waits for your decision. | `/esspi-ai-dev:coordinator all pending` |
| `/esspi-ai-dev:coordinator team1 pr status` | Pull request and CI state. | `/esspi-ai-dev:coordinator team1 pr status` |
| `/esspi-ai-dev:coordinator team1 preview` | Start, show (`preview status`) or stop (`preview stop`) the local preview. | `/esspi-ai-dev:coordinator team1 preview status` |
| `/esspi-ai-dev:monitor <status\|enable\|disable\|compact\|detailed>` | The Live Monitor status line. | `/esspi-ai-dev:monitor compact` |

### Approval and recovery

| Command | Purpose | Example |
| --- | --- | --- |
| `/esspi-ai-dev:coordinator <team\|T1> approve plan` | Approve the plan (also `revise plan "..."`, `reject plan`). | `/esspi-ai-dev:coordinator team1 approve plan` |
| `/esspi-ai-dev:coordinator <team\|T1> approve revisions` | Approve a substantive revision or a conflict resolution. | `/esspi-ai-dev:coordinator team1 approve revisions` |
| `/esspi-ai-dev:coordinator <team\|T1> approve pr` | Approve pull request creation (also `revise pr "..."`, `reject pr`). | `/esspi-ai-dev:coordinator team1 revise pr "Make the logo link home"` |
| `/esspi-ai-dev:coordinator team1 stop` / `resume` / `cancel` | Pause, continue, or cancel a team. Cancel keeps the branch and worktree. | `/esspi-ai-dev:coordinator team1 stop` |
| `/esspi-ai-dev:coordinator team1 sync` | Bring a team's branch up to date. | `/esspi-ai-dev:coordinator all sync` |
| `/esspi-ai-dev:coordinator team1 repair completion` | Ask for a repair after Blueprint's completion commit was rejected and nothing was published. One use, 15 minutes. | `/esspi-ai-dev:coordinator team1 repair completion` |
| `/esspi-ai-dev:coordinator all doctor` | Check every team's worktree health. | `/esspi-ai-dev:coordinator all doctor` |
| `/esspi-ai-dev:coordinator team1 recover --dry-run` | Rebuild a team's missing worktree (run without `--dry-run` to do it). Run from the main checkout. | `/esspi-ai-dev:coordinator team1 recover --dry-run` |

To continue a team after closing its terminal, resume it from its own worktree:

```bash
git worktree list                     # find the team's worktree path
cd "<path shown by git>"
claude --resume
```

### Reports and metrics

| Command | Purpose | Example |
| --- | --- | --- |
| `/esspi-ai-dev:coordinator team1 report` | The team's report. | `/esspi-ai-dev:coordinator T1 report` |
| `/esspi-ai-dev:coordinator team1 metrics` | Real measurements: time, approvals, agent calls, tokens (`n/a` if not measured). | `/esspi-ai-dev:coordinator team1 metrics` |
| `/esspi-ai-dev:coordinator team1 logs` | Recent log of a team. | `/esspi-ai-dev:coordinator team1 logs` |
| `/esspi-ai-dev:coordinator all history <words>` | Search earlier tasks ("what did we already build?"). | `/esspi-ai-dev:coordinator all history header` |

### Plugin updates (normal terminal)

| Command | Purpose |
| --- | --- |
| `claude plugin marketplace update esspi-marketplace` | Refresh the marketplace from its source. |
| `claude plugin update esspi-ai-dev@esspi-marketplace` | Update the plugin. |
| `claude plugin list` | Show the installed version. |

The terminal `esspi ...` commands (ticket and mailbox commands, engine commands, recovery, conflict jobs) are for the agents and for advanced use. They are listed in [docs/ADVANCED-COMMANDS.md](docs/ADVANCED-COMMANDS.md).

## 12. Updating ESSPI AI-Dev

**In your normal terminal** (load your SSH key first if your marketplace source uses SSH):

```bash
claude plugin marketplace update esspi-marketplace
claude plugin update esspi-ai-dev@esspi-marketplace
claude plugin list
```

Expected result: `claude plugin list` shows the new version.

**Then quit every running Claude Code session and start a new one.** An update is applied after a restart. Close active teams at a safe checkpoint first.

- **Update manually.** Whether Claude Code's background auto-update works for a private Bitbucket marketplace is not confirmed.
- **Update the VS Code extension** too if its version changed (section 9).
- **Beta.13 to Beta.14.** Your tasks, approvals and history are kept and independent teams work as before. Ticket data appears only when you start your first ticket.
- **Roll back** by installing the tag `v0.1.0-beta.13`. A repository with an **active ticket** cannot be operated by Beta.13, so finish or cancel tickets first.
- **Publishing a release to one provider does not update a marketplace configured to use the other.** `claude plugin marketplace list` shows which source you use.

**Uninstall.** Finish or cancel active tasks and tickets and stop previews first. Inside Claude Code run `/esspi-ai-dev:monitor disable`. Then in your terminal:

```bash
claude plugin uninstall esspi-ai-dev@esspi-marketplace
claude plugin marketplace remove esspi-marketplace     # optional
code --uninstall-extension esspi-local.esspi-launcher  # only if you installed the extension
```

Uninstalling does not remove your project files, Blueprint, branches, pull requests, worktrees or ESSPI's records in `~/.esspi-ai-dev/`.

## 13. Common problems and solutions

| Problem | Likely cause | Solution |
| --- | --- | --- |
| `Permission denied (publickey)` | The provider does not know your key, the key is not loaded, or SSH offers a different key. | Run `ssh-add -l`. Run `ssh -vT git@github.com` (or `git@ssh.bitbucket.org`) and check the key offered. Add the **public** key to your **account** and load the key. See your setup guide. |
| `Could not open a connection to your authentication agent` (SSH agent not running) | No agent in this terminal. | `eval "$(ssh-agent -s)"`, then `ssh-add ~/.ssh/<key-name>`. Windows: start the `ssh-agent` service ([SSH-SETUP.md](docs/SSH-SETUP.md#b4-start-the-windows-ssh-agent-service-and-load-the-key)). |
| `The agent has no identities` (no SSH identities loaded) | The agent runs but no key is loaded. | `ssh-add ~/.ssh/<key-name>`. Use your real key filename. |
| Works in your terminal, fails inside Claude Code | Claude Code was started without your SSH agent. | Quit Claude Code. In the terminal where `ssh-add -l` lists your key, start `claude` again. |
| Incorrect Git remote (`origin` is wrong or `https://`) | The remote points to the wrong repository or the wrong URL form. | `git remote -v`. Fix it yourself: `git remote set-url origin git@github.com:<owner>/<repo>.git` or `git@ssh.bitbucket.org:<workspace>/<repo>.git`. ESSPI never edits remotes. |
| `Not authenticated to github.com` or `GitHub CLI (gh) not found` | `gh` is not logged in or not installed. | In your own terminal: `gh auth login --hostname github.com --web`, then `gh auth status --hostname github.com`. ([GITHUB-SETUP.md](docs/GITHUB-SETUP.md)) |
| ESSPI says there is no Bitbucket credential, or pull-request status is `UNKNOWN` | `credentials.json` is missing, in the wrong place, has no entry for this repository, or the token is wrong or expired. | Follow Steps 8 to 11 of [BITBUCKET-SETUP.md](docs/BITBUCKET-SETUP.md). Windows and WSL have separate home folders. |
| `Refusing to use ... credentials.json` (invalid credential file permissions) | Other users can read the file. | `chmod 700 ~/.config/esspi-ai-dev && chmod 600 ~/.config/esspi-ai-dev/credentials.json` (Windows: see Step 10 of the Bitbucket guide). |
| `claude plugin marketplace update` fails (marketplace update failing) | Claude Code cannot reach your SSH key or agent, or the source is not the one you think. | `claude plugin marketplace list`. In the same terminal run `ssh -T git@ssh.bitbucket.org` (or `git@github.com`). Fix the agent. More: [docs/BITBUCKET-ADVANCED.md](docs/BITBUCKET-ADVANCED.md#marketplace-update-troubleshooting-the-esspi-marketplace-is-a-bitbucket-ssh-remote). |
| Plugin version does not change after an update | You ran only one of the two update commands, did not restart Claude Code, or your marketplace source was not updated (a release pushed to GitHub does not update a Bitbucket marketplace). | Run both update commands, `claude plugin list`, then quit and restart every Claude Code session. |
| VS Code terminals for workers do not open | Extension not installed on the WSL side, workspace not trusted, `esspi.autoLaunch` off, or the folder is not open in this window. | Run the smoke test (section 9). Use the manual fallback `esspi ticket launch T1 --manual`. See [extensions/esspi-launcher/README.md](extensions/esspi-launcher/README.md). |
| A repository trust prompt appears in a worker terminal | Claude Code's own trust check for a folder. | Answer it yourself. ESSPI never edits Claude's files or settings. In maintainers' experiments worktrees inherited trust; this is not confirmed for production use. |
| `LEAD_UNRESTRICTED` when the ticket is activated | The lead session was started without ESSPI's messaging restriction. | Close the lead session yourself (`/exit`). Run **ESSPI: Restart ticket lead** in VS Code (or the command ESSPI prints). It resumes the same conversation; no plan is approved again. |
| `CALLER_NOT_AUTHENTICATED`, or a ticket command is refused | The command ran from a session or folder that does not own that task. | Run it from the session that owns the task (the ticket lead or the worker). |
| Native `SendMessage` / `ListAgents` refused in a ticket session | Intended: ticket sessions use ESSPI's own mailbox. | Nothing to fix. |
| `NO_FREE_SLOTS` | Fewer free team numbers than the split needs. | Finish or cancel an independent team, or use `--max-teams` with a lower number. |
| `NOTHING WAS RECORDED ... could not prove that you typed this message` | An approval was not typed in an interactive session, or Claude Code's transcript was late. | Type the decision again yourself. If it keeps happening, read the reason in the message. |
| `BASELINE_NOT_READY` or `DEFAULT_BRANCH_NOT_ALIGNED` | The project is not set up, or the local default branch is dirty, ahead or diverged. | Run `/esspi-ai-dev:setup`. Fix your local default branch. |
| I closed a session or a worktree is missing (session restart and recovery) | Normal. Your work is on its branch. | Resume with `git worktree list`, `cd` to the worktree, `claude --resume` (section 11). For a missing worktree: `/esspi-ai-dev:coordinator team1 recover --dry-run` from the main checkout. Ticket workers: ask the lead to run `esspi ticket resume T1 team2`. |
| Ticket commands say the platform is not supported (unsupported operating system) | Tickets need Linux or WSL2. | Use WSL2, or use independent teams. |

## 14. Platform compatibility and known limitations

### Platform compatibility

Setting up Git access on a platform is **not** the same as ESSPI supporting that platform. The provider guides show PowerShell commands so you can prepare access, but that does not make native Windows an ESSPI platform.

| On native Windows (PowerShell) | Status |
| --- | --- |
| Create an SSH key, start the SSH agent, log in to `gh` or create Bitbucket API credentials | Works with the PowerShell commands in the provider guides. This is only authentication setup. |
| Run ESSPI independent teams | **Not validated** by the maintainers. |
| Automatic Ticket Delegation | **Not supported.** Linux and WSL2 only. |
| VS Code companion extension | **Not supported** on native Windows. Use VS Code with Remote-WSL. |

**Recommendation for Windows developers:** install WSL2, install Claude Code inside WSL, and follow the **Bash** commands inside WSL. Keys, agents, `gh` logins and `credentials.json` files made in Windows are not visible in WSL, so do the setup in WSL.

| Platform | Independent teams | Automatic Ticket Delegation | VS Code extension |
| --- | --- | --- | --- |
| **Linux** | Supported (primary platform) | **Supported** | Supported |
| **Windows with WSL2** (Claude Code and ESSPI run inside WSL; Ubuntu 24.04 tested) | Supported | **Supported** | Supported with **Remote-WSL** |
| **Native Windows (PowerShell)** | Not validated | **Not supported** | Not supported |
| **macOS** | Not validated | **Not supported** | Not supported |

Tickets need a process table ESSPI can read (`/proc`). On other systems `/esspi-ai-dev:ticket` stops with a clear message and changes nothing. Windows and WSL are separate environments: SSH keys, agents, `gh` logins and `credentials.json` files made in one are **not** available in the other. Bitbucket Data Center / Server is **not** supported.

### Beta.14 test status

- **Offline-tested:** 892 of 892 offline and simulated tests passed, plus type checking and strict plugin validation. They use the real engine and real Git with fake Claude sessions and fake providers.
- **Live-validated earlier:** supervised feasibility experiments proved the pieces (VS Code extension launching terminals, interactive sessions, repository-trust inheritance, hook-based wake-up).
- **Production live validation is pending.** No complete collaborative ticket has been run with a live model by the maintainers, no real Blueprint `/complete` was run on an integrated ticket branch, and nothing new was exercised against a live GitHub or Bitbucket repository for Beta.13 or Beta.14. Use a disposable project first.
- **Bitbucket:** the Beta.12 live test covered setup, a task to a pull request, merges, CI and a conflict. Some parts (for example the exact token forms and minimum scopes, rate-limit pacing) are not live-verified. See [docs/BITBUCKET-ADVANCED.md](docs/BITBUCKET-ADVANCED.md#verification-status-of-beta12-on-bitbucket-cloud).
- **GitHub:** covered by the automated suite; not re-tested end to end for Beta.13 or Beta.14.

### Security in one minute

- ESSPI provides **application-level guardrails, not operating-system isolation**. Code that runs as your own user (a script you run, a bad dependency) can read the same files ESSPI uses. The guardrails are best-effort safeguards against an AI session acting outside its role.
- **Your real security boundary is your Git host.** Turn on **branch protection and required reviews**. ESSPI never merges, never force-pushes and never pushes to a protected branch.
- Approvals are recorded only when ESSPI can show **you** typed them in an interactive Claude Code session. They are tied to the exact approved content.
- Use a **disposable repository first**, least-privilege credentials, and keep production secrets out of the project.
- Never give an AI session your private key, passphrase, API token or `gh` login code.

### Other known limitations

- Automatic idle wake-up of ticket sessions depends on a Claude Code hook behaviour proven only in short experiments. If it does not wake, mail is delivered at the session's next interaction.
- An idle **independent-team** session cannot be woken automatically; it processes pending information when you resume it or at its next safe point.
- Approvals can fail closed (you retype them) if Claude Code's transcript is late, missing or in an unknown format.
- Blueprint's own approval questions are instructions to the AI, not engine-enforced; ESSPI validates the Git result before it publishes.
- Parallel work may finish sooner but can use **more tokens**. Time and cost savings are not established benchmarks.
- A Node project **without a lockfile** is not treated as dependency-ready: ESSPI installs nothing and does not create a lockfile.
- Abrupt session closure can leave a stale "running" indicator in another session until you resume the original one.

The full list with severity, mitigations and future work: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) and the [Beta.14 design record, section 28.5](docs/BETA14-ATD-PROPOSAL.md).

## 15. Advanced documentation

You do not need these to use ESSPI.

| Document | What is in it |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, diagrams, state, schema migration, engine authorization, delegation validation, mailbox |
| [docs/ADVANCED-WORKFLOW.md](docs/ADVANCED-WORKFLOW.md) | Independent-team lifecycle in detail: completion precheck and repair, dependency preparation, task history, conflicts |
| [docs/ADVANCED-TICKETS.md](docs/ADVANCED-TICKETS.md) | Automatic Ticket Delegation step by step, authority, mailbox and wake-up, integration, recovery |
| [docs/ADVANCED-CONFIGURATION.md](docs/ADVANCED-CONFIGURATION.md) | Every setting and its default, state folder, provider configuration |
| [docs/ADVANCED-COMMANDS.md](docs/ADVANCED-COMMANDS.md) | Terminal and engine commands, conflict jobs, recovery |
| [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md) · [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) | Security guardrails, approval provenance, caller authentication, known limitations |
| [docs/BITBUCKET-ADVANCED.md](docs/BITBUCKET-ADVANCED.md) · [docs/GITHUB-ADVANCED.md](docs/GITHUB-ADVANCED.md) | Provider details, token types, API request budget, verification history |
| [docs/SSH-SETUP.md](docs/SSH-SETUP.md) | SSH keys, agents, several keys, Windows and WSL |
| [docs/BETA14-MANUAL-TESTING.md](docs/BETA14-MANUAL-TESTING.md) · [docs/BETA14-LIVE-VALIDATION-PLAN.md](docs/BETA14-LIVE-VALIDATION-PLAN.md) | How to validate Beta.14 yourself |
| [docs/BETA14-ATD-PROPOSAL.md](docs/BETA14-ATD-PROPOSAL.md) | Beta.14 design and implementation record |
| [extensions/esspi-launcher/README.md](extensions/esspi-launcher/README.md) | The VS Code extension in detail |
| [CHANGELOG.md](CHANGELOG.md) · [docs/PUBLISHING.md](docs/PUBLISHING.md) · [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Release notes, publishing checklist, working on the plugin itself |
