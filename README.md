# ESSPI AI-Dev

**Plan, develop, test and review software with Claude Code and AI Blueprint.**

`0.1.0-beta.15` · Developer preview · GitHub & Bitbucket Cloud

ESSPI AI-Dev is a Claude Code plugin that turns tasks into approved plans, coordinates AI development teams, verifies changes and prepares pull requests (PRs).

You stay in control of the important decisions. ESSPI never automatically merges a pull request.

| Independent Team Development | Automatic Ticket Delegation |
| --- | --- |
| Assign a task to a team yourself. | Give ESSPI a ticket and let it decide how to divide the work. |
| Different teams work on different tickets. | Multiple teams can work on the same ticket. |
| Each team creates its own PR. | All workers contribute to one final PR. |

Both modes can run in the same repository.

> **Beta status:** Beta.15 passed the offline regression (877 tests) and simulated end-to-end tests. It replaces the ESSPI mailbox with Claude Code's own messaging (`SendMessage` / `ListAgents`) and installs the VS Code launcher from `/esspi-ai-dev:setup`. **Still pending manual validation: real message delivery between Claude Code sessions, the automatic launcher installation in a real VS Code, and a live ticket run.** Start with a test project and use the [Beta.15 manual testing checklist](docs/BETA15-MANUAL-TESTING.md).

## Getting started

Follow these five steps. Set up your project provider and authenticate to the marketplace you install from.

1. [Install the required tools](#1-install-the-required-tools)
2. [Connect to GitHub or Bitbucket](#2-connect-to-github-or-bitbucket)
3. [Install ESSPI AI-Dev](#3-install-esspi-ai-dev)
4. [Set up your project](#4-set-up-your-project)
5. [Start development](#5-start-development)

After setup, see [AI agents](#ai-agents), [Live Monitor](#live-monitor) and [Common commands](#common-commands).

## 1. Install the required tools

| Tool | Why you need it |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/en/overview) | Runs ESSPI and its AI agents. You need an account that can use Claude Code. |
| [Git](https://git-scm.com/downloads) | Manages branches, worktrees and repository changes. |
| [Node.js](https://nodejs.org/) | Runs the ESSPI engine. Use Node.js 22.18 or newer. |
| [GitHub CLI](https://cli.github.com/) | Required if your project uses GitHub. |
| [VS Code](https://code.visualstudio.com/) | Needed only for Automatic Ticket Delegation. `/esspi-ai-dev:setup` installs the ESSPI Launcher into it, so the `code` command must work (in WSL, use VS Code with the WSL extension). |

Use Git 2.38 or newer. In your normal terminal, check your installations:

```sh
claude --version
git --version
node --version
```

**Windows users:**

- **Independent teams** can also be used in native Windows (PowerShell); the maintainers have not validated them there. See [Platform support](#platform-support).
- **Automatic Ticket Delegation** needs Linux or **WSL2**. Install the tools and configure your credentials inside WSL. Windows and WSL do not share SSH keys or agents.

## 2. Connect to GitHub or Bitbucket

Your account must have access to the project repository and permission to push branches and create PRs.

There are two types of authentication:

| Authentication | What it is used for |
| --- | --- |
| Git (SSH or your Git credential helper) | Clone, fetch, pull and push code. |
| GitHub CLI or Bitbucket API token | Create PRs, check CI and monitor PR status. |

Configure both for your project provider. If the marketplace is hosted elsewhere, you also need Git access to it.

### A. Set up SSH (GitHub or Bitbucket)

Already have a working SSH key? Skip to [GitHub](#b-github-setup) or [Bitbucket](#c-bitbucket-cloud-setup).

**Linux / WSL — Bash**

Check for existing keys:

```bash
ls -la ~/.ssh
```

Only if you need a new key:

```bash
ssh-keygen -t ed25519 -C "your-email@example.com"
```

Choose a filename that does not overwrite an existing key. Use a passphrase. Start the SSH agent and load your private key:

```bash
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/id_ed25519
ssh-add -l
cat ~/.ssh/id_ed25519.pub
```

Replace `id_ed25519` with your actual key filename. Start Claude Code from a terminal that has access to this SSH agent.

**Native Windows — PowerShell**

Check your keys and generate one only if needed:

```powershell
Get-ChildItem "$HOME\.ssh"
ssh-keygen -t ed25519 -C "your-email@example.com"
```

If the SSH agent service is disabled, run these commands in PowerShell **as administrator**, where your organization's policy permits:

```powershell
Set-Service -Name ssh-agent -StartupType Automatic
Start-Service ssh-agent
```

Then, in your normal PowerShell terminal:

```powershell
ssh-add "$HOME\.ssh\id_ed25519"
ssh-add -l
Get-Content "$HOME\.ssh\id_ed25519.pub"
```

Replace the key filename if yours is different. Use the same SSH implementation for Git and the SSH agent. Windows and WSL do not automatically share keys or agents.

**Add your public key to your account:**

| GitHub | Bitbucket Cloud |
| --- | --- |
| Settings → SSH and GPG keys → New SSH key | Personal settings → SSH keys → Add key |
| Paste the `.pub` file contents. | Paste the `.pub` file contents as a personal key, not a read-only repository access key. |

Never share the private key (the file without `.pub`). On the first SSH connection, compare the host fingerprint with the provider's official documentation before accepting it.

### B. GitHub setup

Run these commands in your normal terminal (Bash or PowerShell):

```sh
ssh -T git@github.com
gh auth login
gh auth status
```

The SSH test should say you authenticated successfully. GitHub does not provide shell access, so a successful authentication test can still return exit code 1.

For `gh auth login`, choose GitHub.com, your preferred Git protocol and browser login. If your company uses SSO, complete its authorization requirements. Skip login if `gh auth status` already shows the correct account.

Open your existing project and check access:

```sh
git remote -v
git fetch origin
```

If you want to change the existing project remote to SSH, first confirm that the repository and remote are correct:

```sh
git remote set-url origin git@github.com:YOUR-ORG/YOUR-REPO.git
```

Replace `YOUR-ORG` and `YOUR-REPO`. Do not change a working remote unnecessarily. If your project uses a different selected remote, use that name instead of `origin`.

**GitHub is ready when:** SSH (or your existing Git credentials) works, `gh auth status` shows the right account, and `git fetch` succeeds.

More details: [GitHub setup guide](docs/GITHUB-SETUP.md) · [GitHub SSH guide](https://docs.github.com/en/authentication/connecting-to-github-with-ssh) · [GitHub CLI authentication](https://cli.github.com/manual/gh_auth_login).

### C. Bitbucket Cloud setup

Run these commands in your normal terminal:

```sh
ssh -T git@ssh.bitbucket.org
git remote -v
git fetch origin
```

The SSH test should confirm authentication and explain that shell access is disabled. If you need to change your existing project remote to SSH, verify its destination first:

```sh
git remote set-url origin git@ssh.bitbucket.org:YOUR-WORKSPACE/YOUR-REPO.git
```

Replace the workspace and repository names. Use your actual selected remote if it is not `origin`.

**Create an API token**

1. Open your [Atlassian account security settings](https://id.atlassian.com/manage-profile/security/api-tokens).
2. Create an API token with scopes for Bitbucket. Use a short expiry and the minimum permissions needed.
3. Select these intended ESSPI permissions:
   - `read:repository:bitbucket`
   - `read:pullrequest:bitbucket`
   - `write:pullrequest:bitbucket`
4. Copy the token and store it securely.

The three scopes above are the intended minimum. The token the maintainers tested live also had `write:repository:bitbucket`: if Bitbucket refuses a request with only three scopes, create a **new** token that adds it. Do not grant unnecessary permissions.

**Create your ESSPI credential file**

For Linux / WSL, run:

```bash
mkdir -p ~/.config/esspi-ai-dev
chmod 700 ~/.config/esspi-ai-dev
(umask 077; touch ~/.config/esspi-ai-dev/credentials.json)
chmod 600 ~/.config/esspi-ai-dev/credentials.json
nano ~/.config/esspi-ai-dev/credentials.json
```

If `XDG_CONFIG_HOME` is set, use its `esspi-ai-dev` folder instead. On native Windows, create `%APPDATA%\esspi-ai-dev\credentials.json` and restrict access to your account. See the [Windows permission steps](docs/BITBUCKET-SETUP.md).

Use this format (replace the placeholders yourself, and merge the entry if a credential file already exists):

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/YOUR-WORKSPACE/YOUR-REPO": {
      "type": "repository-access-token",
      "token": "YOUR_API_TOKEN"
    }
  }
}
```

There is **no `email`** in this entry. Despite its name, `repository-access-token` is simply the entry type that sends the token to Bitbucket as a Bearer token. It is the form the maintainers tested live, and it works with the scoped API token you created above and with a real repository access token.

Keep the file private and outside your repository. Never paste the token into Claude Code. The repository key does not limit the token’s permissions on Bitbucket.

**Using a repository access token instead?** If your Bitbucket plan offers **Repository settings → Access tokens**, you can create one there (**Repositories: Read**, **Pull requests: Read and Write**, nothing else) and put it in the same `repository-access-token` entry. ESSPI has not verified a real repository access token live; if the menu does not exist on your plan, use the API token above. A third, untested form (`user-api-token`, which also needs your Atlassian `email`) is described in the [Bitbucket advanced guide](docs/BITBUCKET-ADVANCED.md#token-types-the-full-story).

**Enable Bitbucket Pipelines (optional, done by you).** ESSPI never turns Pipelines on and never changes repository settings. To get CI results in the Live Monitor, open your repository in Bitbucket, go to **Repository settings → Pipelines → Settings**, and switch **Enable Pipelines** on. During setup ESSPI can propose a `bitbucket-pipelines.yml` that runs your project's test command; it is included in the setup PR only after you approve it. Without a pipeline, CI is shown as **unknown** and the project is still ready. See [Bitbucket setup](docs/BITBUCKET-SETUP.md).

**Bitbucket is ready for setup when:** Git access works and the credential file is configured. After installing ESSPI, its setup command checks API read access. PR write access is confirmed when you first approve publishing.

More details: [Bitbucket setup guide](docs/BITBUCKET-SETUP.md) · [Atlassian API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/) · [Token permissions](https://support.atlassian.com/bitbucket-cloud/docs/api-token-permissions/).

## 3. Install ESSPI AI-Dev

Choose **one** marketplace source. It can be different from your project's Git provider.

**Install from GitHub** — normal terminal:

```sh
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
```

**Install from Bitbucket** — normal terminal:

```sh
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
```

For a private marketplace, your own Git credentials must be able to read the repository. Verify installation:

```sh
claude plugin list
```

Look for `esspi-ai-dev@esspi-marketplace`, enabled, at version `0.1.0-beta.15`. Restart Claude Code if it is already running.

Already installed? Go to [Updating ESSPI](#updating-esspi). Do not add both marketplace sources: they share the same marketplace name.

## 4. Set up your project

In your normal terminal, open your existing Git project:

```sh
cd YOUR-PROJECT
claude
```

Inside Claude Code, run:

```text
/esspi-ai-dev:setup
```

ESSPI checks Git, AI Blueprint, your project’s build and test commands, and the ESSPI VS Code Launcher. Approve any required setup changes yourself. If ESSPI creates a setup PR, review and merge it before developing.

**Continue when ESSPI reports that the project is ready.** You can run setup again when you need to recheck the project.

**The VS Code launcher is installed for you.** The launcher (extension `esspi-local.esspi-launcher`) opens the worker terminals of Automatic Ticket Delegation. It ships inside the plugin, so there is nothing to download. Setup shows an **ESSPI Launcher** section that says whether it will install, update or leave the extension alone, and which package (version and SHA-256 checksum) it would install. It is part of the same **Setup Approval**: type the `/esspi-ai-dev:setup approve <id>` line that ESSPI shows. No PR, branch or commit is involved for the launcher.

- ESSPI installs only the bundled package with `code --install-extension`. It never downgrades a newer version and never changes your VS Code settings.
- To skip it, run `esspi setup-check --without-launcher` yourself (to ask again later: `--with-launcher`). This is a developer-only command: see [where `esspi` commands run](#common-commands). Independent teams never need the launcher.
- After installing, reload the VS Code window and open the project (or one of its worktrees) in it. ESSPI reports **installed** and **activated** separately: activated means the extension is running and has reported this project.
- If installation fails or `code` is not found, nothing else is affected. See [the fallback](#vs-code-launcher).
- This automatic installation has not yet been validated in a real VS Code. Check **ESSPI Launcher** in your Extensions panel after setup.

## 5. Start development

### Option A — Independent teams

Best for separate tasks that can be developed independently. No VS Code launcher required.

Inside Claude Code, start Team 1:

```text
/esspi-ai-dev:team 1 "Improve the homepage search"
```

To work on another ticket at the same time, open another Claude Code session in the same project and run:

```text
/esspi-ai-dev:team 2 "Update the footer links"
```

Each team has its own branch, Git worktree (separate checkout), plan and PR. ESSPI manages their progress independently.

```mermaid
flowchart LR
    T1[Team 1] --> A[Feature A] --> P1[PR 1]
    T2[Team 2] --> B[Feature B] --> P2[PR 2]
```

**What happens next:** Review the plan → approve it → development and verification → review the local preview → approve PR creation → ESSPI runs Blueprint completion and opens the PR → you review and merge it.

### Option B — Automatic Ticket Delegation

Best for larger tickets that can be split into separate pieces. ESSPI decides whether to use one worker or several, based on the work involved.

**Before using this mode:** use Linux or WSL, run `/esspi-ai-dev:setup` (it installs the [VS Code launcher](#vs-code-launcher)) and use Claude Code 2.1.224 or newer. You do not need a special lead session or any restart: start the ticket from your ordinary Claude Code session.

Create a Markdown ticket file, for example `ticket/search.md`. Keep your baseline clean before starting; save the ticket as part of your prepared project rather than leaving unrelated edits in the checkout.

```markdown
# Product search improvements

## Requirements
- Improve the search interface and add a clear button.
- Add separate tests for the existing search filtering logic.

## Acceptance criteria
- Users can clear a search and see the full product list.
- Existing filtering behavior still works.
- All relevant tests pass.
```

Inside the dedicated Claude Code session:

```text
/esspi-ai-dev:ticket ticket/search.md
```

To limit the number of workers for this ticket (within the repository's configured limit):

```text
/esspi-ai-dev:ticket ticket/search.md --max-teams 2
```

Approve the combined plan. ESSPI assigns available workers, creates their worktrees and manages dependencies. The lead and the workers talk to each other through **Claude Code's own messaging**: `ListAgents` finds the other sessions and `SendMessage` writes to them. ESSPI no longer has its own mailbox or wake-up mechanism. Each worker is told the exact names and folders of the other members of its ticket.

**Messages are notes, not authority.** A message can never approve a plan, change a team's scope, mark work as done or merge anything. Only ESSPI's own state and your typed approvals do that, and the lead relays important ESSPI events to the workers in plain messages. Beta.15 does not restrict `SendMessage` or `ListAgents`. It only asks launched sessions to isolate themselves from your other, unrelated Claude Code sessions. Whether messages are actually delivered between sessions, and whether a session stays within its recipient list, has **not** been validated in real sessions yet. Run `esspi ticket messaging` to see what ESSPI can tell about messaging on your machine.

```mermaid
flowchart TD
    T[Ticket] --> L[Ticket lead]
    L --> A[Your plan approval]
    A --> W1[Worker 1]
    A --> W2[Worker 2]
    W1 <-->|SendMessage / ListAgents| W2
    L <-->|SendMessage / ListAgents| W1
    L <-->|SendMessage / ListAgents| W2
    W1 --> I[Parent branch integration]
    W2 --> I
    I --> V[Verification and preview]
    V --> H[Your PR approval]
    H --> C[One Blueprint completion]
    C --> P[One final PR]
```

If a ticket does not benefit from a split, ESSPI uses the ordinary single-worker workflow. Collaborative workers do not create individual PRs. They hand their verified changes back to the parent ticket.

Independent teams can keep working while a collaborative ticket runs. ESSPI does not reuse occupied team slots. The ticket lead has its own identity (`T1`, `T2`, etc.).

## VS Code launcher

The ESSPI Launcher opens interactive worker terminals in the correct worktrees. Independent teams do not need it.

**Automatic (default).** `/esspi-ai-dev:setup` installs and later updates the launcher from the copy bundled in the plugin, under your Setup Approval (see [step 4](#4-set-up-your-project)). To update it after a plugin update, run `/esspi-ai-dev:setup` again: it proposes the new package, and you approve it. Reload the VS Code window afterwards. Setup never installs anything you did not approve and never downgrades.

**Manual fallback (only if automatic installation did not work, or you declined it).**

1. Find the package in your plugin installation: `launcher/esspi-launcher-0.3.0.vsix`, with its `manifest.json` (it holds the SHA-256 checksum). A copy is also in `extensions/esspi-launcher/release/` of the plugin repository.
2. Check the checksum of the file yourself (`sha256sum esspi-launcher-0.3.0.vsix`).
3. In VS Code (connected to WSL if you use WSL), open the Command Palette (`Ctrl+Shift+P`), choose **Extensions: Install from VSIX...** and select the file. Then reload the window.
4. Confirm **ESSPI Launcher** appears in Extensions.

To uninstall, use the Extensions panel. If the launcher cannot open workers, use the manual command ESSPI prints (`esspi ticket launch T1 --manual`); do not start duplicate worker sessions.

See [launcher instructions](extensions/esspi-launcher/README.md) for more details.

## AI agents

ESSPI uses a small set of specialist AI agents for both independent teams and collaborative tickets. You do not need to call each agent yourself; ESSPI coordinates them as needed.

| Agent | What it does | When it runs |
| --- | --- | --- |
| Setup Agent | Inspects the project, checks AI Blueprint and prepares approved setup changes. | During project setup. |
| Code Scout | Finds relevant files, existing patterns and dependencies before development. | When extra codebase research is needed. |
| Planning Agent | Refines requirements and prepares the technical plan, specification and test strategy. | Before plan approval. |
| Development Agent | Implements the approved changes and runs development tests. | After plan approval. |
| Verification Agent | Independently reviews the code, runs tests and checks the acceptance criteria. | After development or revisions. |
| Advanced Review Agent | Performs a deeper security, architecture, performance and correctness review. | Optional, for complex or high-risk changes. |

Two components coordinate these agents:

- **AI Team Orchestrator:** analyzes the task, coordinates the specialist agents and, in ticket mode, decides whether and how to divide the work among teams.
- **Main Coordinator (TypeScript):** manages approvals, team slots, worktrees, scheduling, Git operations, monitoring and recovery, and it decides every workflow transition. It is deterministic code, not another AI agent. Conversation between sessions is Claude Code's own messaging; it never decides workflow state.

AI Blueprint provides the underlying spec-driven development workflow. In collaborative ticket mode, workers reuse the existing agent capabilities within their assigned scope; the parent owns the shared specification and final Blueprint completion. There is no separate AI agent for messaging or the Live Monitor: sessions talk to each other through Claude Code's own `SendMessage` and `ListAgents`, and ESSPI's TypeScript coordinator remains the only authority on what is allowed.

## Live Monitor

The ESSPI Live Monitor shows what your team is doing **inside the Claude Code terminal**, using Claude Code's native status line. It is normally enabled during setup, subject to your preferences and managed settings. It refreshes about every two seconds without making additional AI requests for the display.

### Independent team view

The detailed view shows each stage, the active agent, elapsed stage times, pending approvals, current activity, available token usage and the Git branch.

```text
ESSPI AI-DEV | TEAM 1                         ● LIVE
Task: Improve the homepage search
───────────────────────────────────────────────────
✓ Code Scout                                    12s
✓ Planning Agent                            01m 34s
✓ Plan Approval                            Approved
◐ Development Agent                         02m 34s
○ Verification Agent                        Pending
○ Advanced Review                       Conditional
○ Local Preview                             Pending
○ PR Creation Approval                      Pending
○ Blueprint Completion                      Pending
○ PR Creation                               Pending
○ Awaiting Merge                            Pending
○ Task Completion                           Pending
───────────────────────────────────────────────────
Activity: Editing the search component
Tokens: 24,820                  Elapsed: 04m 20s
Branch: feature/improve-homepage-search
```

*Illustrative detailed view; times and token counts are examples, not measured results.*

### Collaborative ticket view

Ticket mode adds a shared view of the parent ticket and its assigned workers. You can see which workers are developing, verifying or waiting for a dependency, which changes are ready to integrate, and which worker is waiting for you.

```text
ESSPI AI-DEV | TEAM 2                         ● LIVE
Ticket T1: Product search improvements
Workers: 2 | Integrated: 0/2
───────────────────────────────────────────────────
Team 1    Verifying
Team 2    AWAITING DEV APPROVAL
───────────────────────────────────────────────────
Activity: Updating search tests
Branch: worker branch for Team 2
```

*Illustrative ticket view, not a screenshot or exact output from a live session. Parent and child rendering still needs manual validation.*

### Awaiting Developer Approval

When a task cannot continue until **you** type an approval, the monitor says so instead of just showing a stage. The compact view shows `AWAITING DEV APPROVAL` and the detailed view, `esspi status` and `esspi pending` show **Awaiting Developer Approval**, followed by the name of the approval, the reason and the exact command to type:

```text
Awaiting Developer Approval: Plan Approval → /esspi-ai-dev:coordinator team1 approve plan
Reason: plan v1 is ready for your decision
```

It is shown per task, so other teams keep working. It appears for Plan Approval, Revision Approval, conflict resolution, PR Creation Approval, completion repair, specification checks and the Setup Approval. It is only a display: it adds no new state or gate, and it disappears by itself once a valid approval has been recorded. A task that is waiting for a dependency, a failed verification, or the merge of its PR on GitHub or Bitbucket is **not** waiting for your approval, and is not shown this way.

### Monitor commands

Run these inside Claude Code:

| Command | What it does |
| --- | --- |
| `/esspi-ai-dev:monitor status` | Check whether the Live Monitor is enabled. |
| `/esspi-ai-dev:monitor detailed` | Show all workflow stages (default). |
| `/esspi-ai-dev:monitor compact` | Show a shorter view for smaller terminals. |
| `/esspi-ai-dev:monitor disable` | Turn off the ESSPI display and restore the previous status line. |
| `/esspi-ai-dev:monitor enable` | Turn the ESSPI display back on. |

If the monitor is not visible, first check its status, then enable it yourself. ESSPI preserves your existing status line and respects managed settings. Missing token measurements are shown as `n/a` rather than estimated.

The Live Monitor is the terminal display. The background PR monitor is a separate deterministic feature that tracks PR status, CI and merges on GitHub or Bitbucket. Neither requires an additional AI agent.

## Human approvals

| When | Your responsibility |
| --- | --- |
| Setup approval | Approve the setup changes and, in the same step, the bundled VS Code launcher package (`/esspi-ai-dev:setup approve <id>`). |
| Plan approval | Confirm the requirements and proposed work. |
| Revision approval (when required) | Review material changes to the approved plan. |
| Conflict resolution and completion repair (when required) | Approve the proposed fix before ESSPI applies it. |
| PR creation approval | Review the verified changes and preview before allowing publishing. |
| PR merge | Review and merge through GitHub or Bitbucket yourself. |

Type the approval command that ESSPI displays yourself. Do not ask an AI agent to approve on your behalf. ESSPI uses approval and session checks; these are guardrails, not a replacement for repository protection rules.

**Developer approval requirements.** An approval counts only if it comes from a message that **you typed** in the Claude Code prompt. A message from another session, an agent, or a tool result can never approve anything, even if it contains the exact command. Because Claude Code's native messaging can deliver text from other sessions, newer Claude Code versions mark where each message came from; when ESSPI cannot confirm that your message came from you, for example in a session that does not mark the origin of messages, it **refuses and records nothing**. The operation keeps waiting and the message is not used up. Update Claude Code, restart the session and type the approval again. Developer-only commands, the setup choice about the launcher among them, are refused to Claude sessions the same way.

## Common commands

Run these inside Claude Code unless marked otherwise.

| Command | Purpose |
| --- | --- |
| `/esspi-ai-dev:setup` | Prepare or recheck the project. |
| `/esspi-ai-dev:team 1 "Task description"` | Assign an independent task to Team 1. |
| `/esspi-ai-dev:ticket ticket/search.md` | Start a ticket with automatic delegation. |
| `/esspi-ai-dev:monitor status` | Check the Live Monitor status. |
| `/esspi-ai-dev:monitor detailed` | Show the detailed Live Monitor. |
| `/esspi-ai-dev:monitor compact` | Show a compact Live Monitor. |
| `/esspi-ai-dev:monitor enable` | Turn on the Live Monitor. |
| `/esspi-ai-dev:monitor disable` | Turn off the Live Monitor display. |
| `esspi status` | Inspect workflow state through the ESSPI engine in Claude Code. |
| `esspi pending` | List what is waiting for your approval and the exact command to type. |
| `esspi report T1` | Inspect a collaborative ticket report through the engine. |
| `esspi metrics T1` | Inspect ticket metrics through the engine. |
| `esspi ticket messaging` | Show what ESSPI can tell about Claude Code's native messaging on this machine (read-only). |
| `esspi setup-check` | Recheck setup and the VS Code launcher without changing anything. |
| `esspi doctor` | Check the health of the active teams' worktrees. |
| `esspi recover team1 --dry-run` | Preview the recovery of a team whose worktree is missing; run it without `--dry-run` from the main checkout when the preview looks right. |
| `esspi ticket resume T1 team2` | Restart a worker session ESSPI reports as stopped (`--manual` prints a command to run yourself). |
| `claude --resume` | Resume a Claude conversation (normal terminal). For ticket workers, use ESSPI's specific resume instructions. |

See the [full command reference](docs/ADVANCED-COMMANDS.md). The `esspi` executable is provided in the Claude Code plugin environment, not necessarily in your normal terminal.

**Developer-only commands** (`esspi setup-check --without-launcher`, `esspi ticket migrate-beta15`, `esspi ticket messaging-record`) are refused to Claude sessions on purpose. Run them yourself in a normal terminal, using the plugin's file by its full path: `~/.claude/plugins/cache/esspi-marketplace/esspi-ai-dev/<version>/bin/esspi` (Node.js 22.18 or newer; replace `<version>` with the folder shown there).

## Updating ESSPI

In a normal terminal with access to the configured marketplace:

```sh
claude plugin marketplace list
claude plugin marketplace update esspi-marketplace
claude plugin update esspi-ai-dev@esspi-marketplace
claude plugin list
```

Close active sessions at a safe checkpoint, then restart Claude Code so new sessions load the updated plugin. Then run `/esspi-ai-dev:setup` in each project: if the plugin carries a newer ESSPI Launcher, setup proposes updating it, and you approve it as part of the Setup Approval. Reload the VS Code window afterwards.

If your marketplace uses Bitbucket, the release must be present on Bitbucket. Updating GitHub alone does not update that marketplace.

Keep existing task state when updating. Do not edit state files manually. Beta.13 cannot operate on Beta.14 or Beta.15 ticket state, and there is no downgrade once a repository holds ticket data.

**Moving from Beta.14 to Beta.15:** close every Beta.14 session first. If a Beta.14 ticket is unfinished, a developer runs `esspi ticket migrate-beta15` once (a byte-exact backup of the earlier state is kept). The ESSPI mailbox and its commands (`esspi mail …`), `esspi ticket lead-launch`, the "Restart ticket lead" VS Code command and the `mailbox.*` and `ticket.requireMessagingDeny` settings no longer exist. Leave `SendMessage` and `ListAgents` available in your sessions. See the [migration guide](docs/MIGRATION-BETA15.md).

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `Permission denied (publickey)` | Run `ssh-add -l` and the provider's SSH test. Load the correct key and start Claude Code from the terminal with the working agent. |
| SSH works, but PR operations fail | Check `gh auth status` or the Bitbucket API credentials and repository permissions. |
| Marketplace update fails | Check the marketplace source, your Git access to that repository and whether the desired release exists there. |
| Plugin still shows an old version | Refresh the marketplace, update the plugin, verify its version and restart Claude Code. |
| `esspi` command not found | Use Claude Code with the plugin loaded; the engine is not normally on your shell PATH. |
| Setup is not ready | Follow the reported setup checks. Merge an approved setup PR if required, then rerun setup. |
| Worker terminals do not open | Run `esspi setup-check` and read its **ESSPI Launcher** section: it says whether the extension is installed and activated. Reload the VS Code window, open the project (or one of its worktrees) in it, and check the WSL connection and repository trust. Otherwise use the manual command from `esspi ticket launch T1 --manual`. |
| Setup says the launcher is not installed | `code` may not be on your PATH (in WSL, use VS Code with the WSL extension, not the Windows `code`), the bundled package may be invalid, or you declined it earlier (`esspi setup-check --with-launcher` asks again). Or use the [manual fallback](#vs-code-launcher). |
| "NOTHING WAS RECORDED" after typing an approval | ESSPI could not confirm the message came from you. Update Claude Code, restart the session and type the approval again yourself. |
| Workers do not answer each other | Run `esspi ticket messaging`. Native messaging needs Claude Code 2.1.224 or newer (2.1.234 on native Windows) and has not been validated live. A message never changes state: use `esspi ticket status T1` for the facts. |
| `esspi mail` says the mailbox was removed | Correct for Beta.15. Use `ListAgents` and `SendMessage`; see the [migration guide](docs/MIGRATION-BETA15.md). |
| Folder trust prompt | Review the repository and accept only if you trust it. Normally one acceptance covers its linked worktrees. |
| A worker stops or conflicts occur | Follow ESSPI's recovery or sync instructions (`esspi doctor`, `esspi recover team1 --dry-run`, `esspi ticket resume T1 team2`). Do not force-push, manually edit state, or bypass approvals. |

See [SSH troubleshooting](docs/SSH-SETUP.md), [GitHub setup](docs/GITHUB-SETUP.md) or [Bitbucket setup](docs/BITBUCKET-SETUP.md) for detailed solutions.

## Platform support

| Environment | Independent teams | Automatic Ticket Delegation |
| --- | --- | --- |
| Linux | Supported | Developer preview |
| Windows with WSL2 | Supported | Developer preview |
| Native Windows (PowerShell) | Available (not validated by the maintainers on native Windows) | Not supported |
| macOS | Existing workflow; see platform requirements | Not supported |

Automatic Ticket Delegation needs Linux or WSL2: the developer-approval session proof and the launcher's session checks rely on Linux process information. On native Windows, use independent teams.

GitHub and Bitbucket Cloud are supported providers. Bitbucket Server / Data Center is not supported. The Linux/WSL environment is the recommended choice.

## How ESSPI works

ESSPI uses AI Blueprint for spec-driven development. AI agents handle reasoning, planning, implementation and verification. A deterministic TypeScript engine manages predictable operations such as approvals, scheduling, Git, communication and monitoring without requiring model reasoning for every step.

The plugin's safeguards help enforce the workflow, but do not isolate arbitrary code running with your OS user's permissions. Use trusted repositories, review changes and maintain provider-side branch protection. Parallel development can reduce elapsed time, but may increase total AI usage; no measured savings are claimed.

## Further documentation

| Guide | What it covers |
| --- | --- |
| [Beta.14 → Beta.15 migration](docs/MIGRATION-BETA15.md) | What changed, what was removed and how to move over. |
| [Beta.15 manual testing](docs/BETA15-MANUAL-TESTING.md) | Step-by-step checklist to try the Beta.15 changes in a test project. |
| [Beta.14 manual testing](docs/BETA14-MANUAL-TESTING.md) | Historical Beta.14 guide (mailbox-based; Beta.15 differs). |
| [Architecture](docs/ARCHITECTURE.md) | Agents, coordinator, native messaging and development workflows. |
| [Configuration](docs/ADVANCED-CONFIGURATION.md) | Team limits, monitoring and the launcher choice. |
| [Advanced commands](docs/ADVANCED-COMMANDS.md) | Complete command reference. |
| [Security model](docs/SECURITY-MODEL.md) | Guardrails and limitations. |
| [Release history](CHANGELOG.md) | Features, fixes and known issues. |

---