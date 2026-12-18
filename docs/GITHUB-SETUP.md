# GitHub setup for ESSPI AI-Dev

Use this guide when **your project is hosted on GitHub**. Follow the steps from top to bottom. At the end, ESSPI AI-Dev is installed and your project is ready for `/esspi-ai-dev:setup`.

Your project uses Bitbucket Cloud instead? Use [BITBUCKET-SETUP.md](BITBUCKET-SETUP.md).

## Before you start

**Two different repositories are involved.** They do not have to be on the same provider.

| | What it is | Example |
| --- | --- | --- |
| **The plugin repository** | Where ESSPI AI-Dev itself is downloaded from (the "marketplace source"). You pick GitHub or Bitbucket in Step 10. | `warren-equinan/esspi-ai-dev` (GitHub) or `eye-clinic-practice-env/esspi-ai-dev` (Bitbucket) |
| **Your project repository** | The code you develop with ESSPI. This guide is for a project on **GitHub**. | `<owner>/<repo>` |

**Where to run each command.** Everything in Steps 1 to 10 runs in **your own normal terminal**, not inside Claude Code. Step 11 starts Claude Code. Never ask an AI session to create, load, print or paste an SSH key, a token or a code.

| Your system | Terminal to use |
| --- | --- |
| Linux, or Windows with WSL | Bash (the WSL terminal on Windows) |
| Native Windows | PowerShell (not Git Bash) |

> **Windows and WSL are separate.** A key created in Windows is *not* available in WSL, and a key created in WSL is *not* available in Windows. Do this guide in the environment where you will run Claude Code. If you run Claude Code in WSL, use the Bash commands inside WSL.
>
**Setting up authentication is not the same as ESSPI supporting your system.** This guide shows PowerShell commands so you can prepare Git access on native Windows. That is all they do.

| On native Windows (PowerShell) | Status |
| --- | --- |
| SSH key, SSH agent and `gh` login | Works with the PowerShell commands in this guide. |
| Running ESSPI independent teams | **Not validated** by the maintainers. |
| Automatic Ticket Delegation | **Not supported.** It works on **Linux and WSL2 only**. |
| VS Code launcher (installed by `/esspi-ai-dev:setup`) | **Not supported** on native Windows. Use VS Code with Remote-WSL. |

**Windows developers: the best choice is WSL2.** Install Claude Code inside WSL and follow the Bash commands in WSL. More in the [platform table](../README.md#platform-support).

### Why there are two kinds of authentication

| | Git over SSH | GitHub CLI (`gh`) |
| --- | --- | --- |
| Used for | `git fetch` and `git push` (your code) | Reading pull requests and CI status, creating **one** pull request after you approve it |
| Used by | `git` | ESSPI, through the `gh` command |
| Set up with | An SSH key on your GitHub account (Steps 2 to 6) | `gh auth login` (Steps 7 and 8) |

A working SSH key does **not** log in `gh`, and a `gh` login does **not** give Git an SSH key. ESSPI needs both.

### What can I skip?

| If this already works | You can skip |
| --- | --- |
| `ssh -T git@github.com` says `Hi <you>! You've successfully authenticated` | Steps 2 to 6 |
| `gh auth status --hostname github.com` says you are logged in | Steps 7 and 8 |
| `git ls-remote git@github.com:<owner>/<repo>.git HEAD` prints a commit hash | Step 9 |
| `claude plugin list` shows `esspi-ai-dev` | Step 10 |

Always do Step 1, Step 11 and Step 12.

---

## Step 1. Check the required tools

Run in your normal terminal.

**Linux / WSL (Bash)** and **Windows (PowerShell)**: the same commands.

```text
git --version
ssh -V
gh --version
node --version
claude --version
```

Expected result: each command prints a version. You need **Git 2.38 or newer** and **Node.js 22.18 or newer**.

If something is missing:

- `gh`: install it from <https://cli.github.com> (the page lists the package for your system).
- `ssh` on Windows: see [SSH-SETUP.md](SSH-SETUP.md#b1-check-openssh).
- Claude Code (`claude`): install it from Claude Code's official instructions.

## Step 2. Check whether you already have an SSH key

An SSH key is a **pair of files**: a private key (for example `<key-name>`) and a public key (`<key-name>.pub`). The name can be anything. It does not have to be `id_ed25519`.

**Linux / WSL (Bash)**

```bash
ls -la ~/.ssh
ssh-add -l
```

**Windows (PowerShell)**

```powershell
Get-ChildItem "$env:USERPROFILE\.ssh"
ssh-add -l
```

How to read the result:

- Files that come in pairs, such as `work_key` and `work_key.pub`, are keys. Note the name of the one you want to use. This is your `<key-name>`.
- `ssh-add -l` printing a line with a fingerprint means that key is loaded in your SSH agent.
- `The agent has no identities.` means the agent runs but no key is loaded (Step 5 fixes it).
- `Could not open a connection to your authentication agent.` means no agent is running in this terminal (Step 5 fixes it).
- No key files at all: go to Step 3.

**Is this key already on GitHub?** Print the key's fingerprint and compare it with the list at <https://github.com/settings/keys>:

```text
ssh-keygen -lf ~/.ssh/<key-name>.pub
```

On PowerShell use `ssh-keygen -lf "$env:USERPROFILE\.ssh\<key-name>.pub"`. If the fingerprint is on your GitHub account, **skip Steps 3 and 4**.

## Step 3. Generate an SSH key (only if you need one)

Skip this step if you already have a key you want to use. Use an existing key if it is yours, is modern (Ed25519, or RSA with 3072 bits or more) and has a passphrase.

**Linux / WSL (Bash)**

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/<key-name> -C "github-<your-machine>"
```

**Windows (PowerShell)**

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\<key-name>" -C "github-<your-machine>"
```

Replace `<key-name>` with a name you choose, for example `github_work`. The `-C` text is only a label.

When asked, **enter a passphrase**. It protects the key if the file is ever copied.

Expected result: two new files, `<key-name>` (private) and `<key-name>.pub` (public). The command prints `Your public key has been saved in ...`.

On Linux and WSL the private key must not be readable by others. If SSH later complains about permissions: `chmod 600 ~/.ssh/<key-name>`.

## Step 4. Add the public key to your GitHub account

Copy the **public** key (the `.pub` file). Never copy the private key.

**Linux / WSL (Bash)**: print it and copy the single line, or use one of these:

```bash
cat ~/.ssh/<key-name>.pub
clip.exe < ~/.ssh/<key-name>.pub                       # WSL: copies to the Windows clipboard
xclip -selection clipboard < ~/.ssh/<key-name>.pub     # Linux with xclip installed
```

**Windows (PowerShell)**

```powershell
Get-Content "$env:USERPROFILE\.ssh\<key-name>.pub" | Set-Clipboard
```

Then in your browser:

1. Open <https://github.com/settings/keys>.
2. Click **New SSH key**.
3. Give it a title (for example the machine name), set the key type to **Authentication Key**, and paste the line.
4. Click **Add SSH key**.

Does your organization use single sign-on (SAML)? Next to the new key, click **Configure SSO** and **Authorize** your organization. Without this you get `Permission denied` or `Repository not found` for that organization only.

## Step 5. Start the SSH agent and load your key

The agent holds your unlocked key. This matters for ESSPI: Claude Code cannot type your passphrase, so the key must already be loaded **before** you start Claude Code.

**Linux / WSL (Bash)**

```bash
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/<key-name>
ssh-add -l
```

**Windows (PowerShell)**: the first time, open PowerShell **as administrator** and run the first two lines once. Then use a normal PowerShell for the rest.

```powershell
Get-Service -Name ssh-agent | Set-Service -StartupType Manual     # administrator, one time
Start-Service ssh-agent                                           # administrator
ssh-add "$env:USERPROFILE\.ssh\<key-name>"
ssh-add -l
```

Expected result:

- `ssh-agent -s` prints `Agent pid <number>`.
- `ssh-add` asks for your passphrase and prints `Identity added: ...`.
- `ssh-add -l` lists your key.

**Use the exact filename of your key.** If your key is `~/.ssh/work_key`, run `ssh-add ~/.ssh/work_key`. To make SSH always use that key for GitHub, add this to `~/.ssh/config` (Windows: `$env:USERPROFILE\.ssh\config`):

```text
Host github.com
  User git
  IdentityFile ~/.ssh/<key-name>
  IdentitiesOnly yes
  AddKeysToAgent yes
```

> **Each new Bash terminal needs its own agent.** Run the two lines of this step again in every new terminal, and start `claude` from that same terminal. More options (persistent agents, several keys): [SSH-SETUP.md](SSH-SETUP.md).

## Step 6. Test GitHub SSH authentication

**Linux / WSL (Bash)** and **Windows (PowerShell)**: the same command.

```text
ssh -T git@github.com
```

The first time, SSH asks whether to trust GitHub's host key. Compare the fingerprint shown with the ones in [GitHub's documentation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints) before you type `yes`.

Expected result:

```text
Hi <your-username>! You've successfully authenticated, but GitHub does not provide shell access.
```

The command then ends with exit status 1. **That is normal for this test.**

If you see `Permission denied (publickey)`, see [Troubleshooting](#troubleshooting) below.

## Step 7. Configure GitHub CLI authentication

Run this in your **normal terminal**, not in Claude Code. ESSPI's AI sessions never run `gh auth login` and never ask for a password, token or code.

```text
gh auth login --hostname github.com --web
```

Answer the questions:

- **Preferred protocol for Git operations:** choose **SSH** (you set up an SSH key above).
- **Upload your SSH public key?** Choose to skip it if the key is already on GitHub.
- **How would you like to authenticate?** Choose **Login with a web browser**.

`gh` shows a one-time code. Copy it, press Enter to open the browser, paste the code and approve. Never paste the code or any token into a chat.

Expected result: `✓ Logged in as <your-username>`.

If your organization uses SAML single sign-on, follow the SSO prompt in the browser.

## Step 8. Verify GitHub CLI authentication

```text
gh auth status --hostname github.com
```

Expected result: a line like `✓ Logged in to github.com account <your-username>` and `Active account: true`.

If you are not logged in, the command prints an error and ends with a non-zero exit status. Repeat Step 7.

## Step 9. Verify access to your project repository

Go to your project folder in the terminal and check the Git remote.

```text
git remote -v
```

Expected result: `origin` points to your GitHub repository. For this guide it should be the SSH form: `git@github.com:<owner>/<repo>.git`.

If it shows an `https://` URL, or the wrong repository, change it yourself (ESSPI never edits your remotes):

```text
git remote set-url origin git@github.com:<owner>/<repo>.git
git fetch origin
```

Now check that you can read the repository and that you may write to it:

```text
git ls-remote git@github.com:<owner>/<repo>.git HEAD
gh repo view <owner>/<repo> --json nameWithOwner,viewerPermission
```

Expected result:

- The first command prints one line: a commit hash and `HEAD`.
- The second prints JSON. `viewerPermission` should be `WRITE`, `MAINTAIN` or `ADMIN`. With `READ` or `TRIAGE` you cannot push branches or open pull requests.

`viewerPermission` does not prove every write is allowed. Branch protection and required reviews still apply.

## Step 10. Install ESSPI AI-Dev from a marketplace

Skip this step if `claude plugin list` already shows `esspi-ai-dev` at version `0.1.0-beta.17` or newer.

**Choose ONE marketplace source.** Both contain the same code and use the same marketplace name (`esspi-marketplace`), so only one can be configured at a time. Use the source your team tells you to use. If a source is private, you need your own Git access to it.

**Option A: from GitHub**

```text
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

**Option B: from Bitbucket Cloud (SSH)**. This needs an SSH key on your **Bitbucket** account (a different account from GitHub). In short: add your public key in Bitbucket under **Personal Bitbucket settings, SSH keys** (a *personal* key, not a repository access key), load it into your agent (Step 5 of this guide), and check it with `ssh -T git@ssh.bitbucket.org` (it should say you are authenticated via ssh key). The full steps are Steps 1 to 6 of [BITBUCKET-SETUP.md](BITBUCKET-SETUP.md). You do **not** need its API-token steps for a GitHub project.

```text
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

Expected result of `claude plugin list`: an entry `esspi-ai-dev@esspi-marketplace` with `Version: 0.1.0-beta.17` and `Status: ✔ enabled`.

To switch sources later: `claude plugin marketplace remove esspi-marketplace`, then add the other one. Check the current source with `claude plugin marketplace list`.

## Step 11. Open Claude Code in your project and run setup

Start Claude Code **from the terminal where your SSH agent is loaded** (Step 5), in your project folder.

```text
cd <your-project-folder>
claude
```

Then, **inside Claude Code**, type:

```text
/esspi-ai-dev:setup
```

Expected result: a read-only report that names your host (**GitHub**), your `gh` login, the repository, and a readiness state such as `READY`, `READY with warnings` or `Awaiting Developer Approval (Setup Approval)`.

If a setup proposal is shown, approve exactly that proposal by typing its ID yourself:

```text
/esspi-ai-dev:setup approve <proposal-id>
```

ESSPI then opens **one setup pull request** on GitHub. Review it and merge it yourself. ESSPI never merges. After the merge, run `/esspi-ai-dev:setup` again until it reports `READY`.

**The ESSPI VS Code Launcher.** The setup report also has an **ESSPI Launcher** section. The launcher is the VS Code extension that opens the worker terminals of Automatic Ticket Delegation (Linux and WSL2). It is bundled in the plugin, so there is nothing to download. If it is missing or outdated, the section names the exact package (version and SHA-256 checksum) and the same `/esspi-ai-dev:setup approve <proposal-id>` line approves it together with the rest of setup. No pull request, branch or commit is involved for the launcher, and your VS Code settings are never changed. After it is installed, reload the VS Code window and open the project in it. Launcher 0.4.0 (Beta.17) also closes the worker terminals it opened once a ticket's pull request is merged and the ticket is complete; it closes nothing it cannot prove idle and its own, and the lead's and your own terminals stay open (`esspi.autoClose` switches it off). To skip the launcher, run `esspi setup-check --without-launcher` yourself; independent teams never need it. If installation fails or `code` is not found, see the [README](../README.md#vs-code-launcher) for the manual fallback. Automatic installation has not yet been validated in a real VS Code.

## Step 12. Confirm the project is ready, then start development

The project is **ready** when `/esspi-ai-dev:setup` says `READY`, or `READY with warnings` (a missing CI workflow is only a warning).

If it says anything else, it is not ready yet:

| Report says | What to do |
| --- | --- |
| `Awaiting Developer Approval (Setup Approval)` | Read the proposal, then type `/esspi-ai-dev:setup approve <proposal-id>` yourself. |
| `AWAITING PR MERGE` or `SETUP REQUIRED (in progress)` | Merge the setup pull request on GitHub, then run `/esspi-ai-dev:setup` again. |
| `BLOCKED` | Read the reason. It names what is missing, for example a `gh` login (Steps 7 and 8). |

When the project is ready, start your first task inside Claude Code:

```text
/esspi-ai-dev:team 1 "Implement a search feature"
```

ESSPI writes a plan and waits for your approval. The full walk-through is in [the README](../README.md#option-a--independent-teams). For tickets with several workers (Linux and WSL2 only) see [the README](../README.md#option-b--automatic-ticket-delegation).

**A ticket on GitHub (Beta.17).** A ticket still produces one branch and one pull request, and you merge it yourself on GitHub. After you merge, ESSPI reads the pull request's state through the GitHub CLI (`gh`); only a provider-confirmed merge completes the ticket. ESSPI then shows the final summary, shows READY FOR NEXT TASK in the lead's monitor, retires the finished ticket's monitor views and (with launcher 0.4.0) closes the worker terminals the launcher opened. Everything is the same on GitHub and Bitbucket: nothing is merged, deleted or force-pushed by ESSPI, and worktrees, branches and history are kept. If the merge is not detected yet, nothing is cleaned up. Run `esspi ticket cleanup T1` to see where it stands.

---

## Setup checklist

Tick every line. If one is not true, go back to the step in brackets.

- [ ] `git --version` shows 2.38 or newer, and `node --version` shows 22.18 or newer (Step 1)
- [ ] `claude --version` and `gh --version` print a version (Step 1)
- [ ] My SSH key pair exists, and the **public** key is on my GitHub account (Steps 2 to 4)
- [ ] If my organization uses SSO: the key is authorized for the organization (Step 4)
- [ ] `ssh-add -l` lists my key **in the terminal where I will start Claude Code** (Step 5)
- [ ] `ssh -T git@github.com` says `Hi <my-username>! You've successfully authenticated` (Step 6)
- [ ] `gh auth status --hostname github.com` says I am logged in (Steps 7 and 8)
- [ ] `git remote -v` shows `git@github.com:<owner>/<repo>.git` for `origin` (Step 9)
- [ ] `git ls-remote git@github.com:<owner>/<repo>.git HEAD` prints a commit hash (Step 9)
- [ ] `gh repo view <owner>/<repo> --json nameWithOwner,viewerPermission` shows `WRITE`, `MAINTAIN` or `ADMIN` (Step 9)
- [ ] `claude plugin list` shows `esspi-ai-dev@esspi-marketplace`, version `0.1.0-beta.17`, enabled (Step 10)
- [ ] I started `claude` from my project folder, in the terminal with the loaded key (Step 11)
- [ ] `/esspi-ai-dev:setup` reports `READY` or `READY with warnings`, and any setup pull request is merged (Steps 11 and 12)

---

## Troubleshooting

| Problem | Likely cause | Solution |
| --- | --- | --- |
| `Permission denied (publickey)` | The key is not on your GitHub account, is not loaded, or SSH offers a different key | Run `ssh-add -l` (is the key listed?). Run `ssh -vT git@github.com` and check which key is offered. Add the key (Step 4) or load it (Step 5). |
| `Could not open a connection to your authentication agent` | No agent in this terminal | `eval "$(ssh-agent -s)"` then `ssh-add ~/.ssh/<key-name>` |
| `The agent has no identities` | Agent runs, key not loaded | `ssh-add ~/.ssh/<key-name>` |
| `ssh -T` works but `gh auth status` fails | You are logged in with SSH only | Step 7 |
| `gh auth status` works but `git push` or `git fetch` fails | `gh` does not give Git an SSH key | Add an SSH key (Steps 2 to 6) |
| `Repository not found` | Wrong `<owner>/<repo>`, no access, or SSO not authorized | Check the name; authorize the key for your organization (Step 4) |
| Works in your terminal, not inside Claude Code | Claude Code was started without your agent | Quit Claude Code. In the terminal where `ssh-add -l` lists your key, start `claude` again |
| ESSPI says `Not authenticated to github.com` | `gh` is not logged in | Run Steps 7 and 8 in your own terminal, then `/esspi-ai-dev:setup` again |
| `GitHub CLI (gh) not found` | `gh` is not installed, or not on the PATH of the terminal that starts Claude Code | Step 1 |
| Windows: `ssh -T` works but `git fetch` fails | Git for Windows uses its own `ssh.exe` | `git config --global core.sshCommand "C:/Windows/System32/OpenSSH/ssh.exe"` |
| Windows key does not work in WSL | Windows and WSL do not share keys or agents | Create a separate key inside WSL (Steps 3 to 5) |

More: [SSH-SETUP.md](SSH-SETUP.md) (keys and agent), [README troubleshooting](../README.md#troubleshooting), and [GITHUB-ADVANCED.md](GITHUB-ADVANCED.md) (what ESSPI does on GitHub, protected branches, organization SSO, GitHub Enterprise).
