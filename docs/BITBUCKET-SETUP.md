# Bitbucket Cloud setup for ESSPI AI-Dev

Use this guide when **your project is hosted on Bitbucket Cloud**. Follow the steps from top to bottom. At the end, ESSPI AI-Dev is installed and your project is ready for `/esspi-ai-dev:setup`.

Your project uses GitHub instead? Use [GITHUB-SETUP.md](GITHUB-SETUP.md). Bitbucket Data Center / Server is **not** supported.

## Before you start

**Two different repositories are involved.** They do not have to be on the same provider.

| | What it is | Example |
| --- | --- | --- |
| **The plugin repository** | Where ESSPI AI-Dev itself is downloaded from (the "marketplace source"). You pick GitHub or Bitbucket in Step 12. | `eye-clinic-practice-env/esspi-ai-dev` (Bitbucket) or `warren-equinan/esspi-ai-dev` (GitHub) |
| **Your project repository** | The code you develop with ESSPI. This guide is for a project on **Bitbucket Cloud**. | `<workspace>/<repo>` |

**Where to run each command.** Everything in Steps 1 to 12 runs in **your own normal terminal**, not inside Claude Code. Step 13 starts Claude Code.

| Your system | Terminal to use |
| --- | --- |
| Linux, or Windows with WSL | Bash (the WSL terminal on Windows) |
| Native Windows | PowerShell (not Git Bash) |

> **Windows and WSL are separate.** A key or a credentials file created in Windows is *not* available in WSL, and the other way round. Do this guide in the environment where you will run Claude Code. If you run Claude Code in WSL, use the Bash commands inside WSL.
>
**Setting up authentication is not the same as ESSPI supporting your system.** This guide shows PowerShell commands so you can prepare SSH and API access on native Windows. That is all they do.

| On native Windows (PowerShell) | Status |
| --- | --- |
| SSH key, SSH agent and the API credentials file | Works with the PowerShell commands in this guide. |
| Running ESSPI independent teams | **Not validated** by the maintainers. |
| Automatic Ticket Delegation | **Not supported.** It works on **Linux and WSL2 only**. |
| VS Code launcher (installed by `/esspi-ai-dev:setup`) | **Not supported** on native Windows. Use VS Code with Remote-WSL. |

**Windows developers: the best choice is WSL2.** Install Claude Code inside WSL and follow the Bash commands in WSL. More in the [platform table](../README.md#platform-support).

### Two credentials, two jobs

| | SSH key | API token |
| --- | --- | --- |
| Used for | `git fetch` and `git push` (your code) | Pull requests, CI status and one comment (everything ESSPI does through the Bitbucket API) |
| Used by | `git` | ESSPI's engine only |
| Where it lives | `~/.ssh/` and your SSH agent | `credentials.json`, a file **you** create (Step 9) |
| Steps | 2 to 7 | 8 to 11 |

- **A working SSH key does not mean the API is configured.** SSH cannot create pull requests or read CI.
- **An API token does not give Git access.** It cannot fetch or push.
- ESSPI needs **both**.
- **Never share private keys, passphrases or API tokens with an AI agent**, in a chat or in a command. ESSPI's guard refuses commands that try to read them, but the safe habit is to never paste them anywhere except the places named in this guide.

### What can I skip?

| If this already works | You can skip |
| --- | --- |
| `ssh -T git@ssh.bitbucket.org` says `authenticated via ssh key` | Steps 2 to 6 |
| `git ls-remote git@ssh.bitbucket.org:<workspace>/<repo>.git HEAD` prints a commit hash | Step 7 |
| You already have a locked-down `credentials.json` with an entry for your repository | Steps 8 to 11 |
| `claude plugin list` shows `esspi-ai-dev` | Step 12 |

Always do Step 1, Step 13 and Step 14. Installing the plugin from **GitHub** and developing on Bitbucket? You still need the API steps (8 to 11) for your Bitbucket project.

---

## Step 1. Check the required tools

Run in your normal terminal. **Linux / WSL (Bash)** and **Windows (PowerShell)**: the same commands.

```text
git --version
ssh -V
node --version
claude --version
```

Expected result: each command prints a version. You need **Git 2.38 or newer** and **Node.js 22.18 or newer**. You do **not** need the GitHub CLI (`gh`) for a Bitbucket project.

`ssh` missing on Windows: see [SSH-SETUP.md](SSH-SETUP.md#b1-check-openssh).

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

- Files that come in pairs (`work_key` and `work_key.pub`) are keys. Note the name of the one you want. This is your `<key-name>`.
- `ssh-add -l` printing a line with a fingerprint: that key is loaded in your SSH agent.
- `The agent has no identities.`: the agent runs, but no key is loaded (Step 5).
- `Could not open a connection to your authentication agent.`: no agent in this terminal (Step 5).
- No key files at all: go to Step 3.

Is the key already on Bitbucket? Print its fingerprint and compare it with your keys in Bitbucket (Personal Bitbucket settings, SSH keys):

```text
ssh-keygen -lf ~/.ssh/<key-name>.pub
```

On PowerShell use `ssh-keygen -lf "$env:USERPROFILE\.ssh\<key-name>.pub"`. If it is there as a **personal** key, skip Steps 3 and 4.

## Step 3. Generate an SSH key (only if you need one)

Skip this step if you already have a key you want to use. Use an existing key if it is yours, is modern (Ed25519, or RSA with 3072 bits or more) and has a passphrase.

**Linux / WSL (Bash)**

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/<key-name> -C "bitbucket-<your-machine>"
```

**Windows (PowerShell)**

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\<key-name>" -C "bitbucket-<your-machine>"
```

Replace `<key-name>` with a name you choose, for example `bitbucket_work`. The `-C` text is only a label.

When asked, **enter a passphrase**.

Expected result: two new files, `<key-name>` (private) and `<key-name>.pub` (public).

On Linux and WSL the private key must not be readable by others. If SSH later complains: `chmod 600 ~/.ssh/<key-name>`.

## Step 4. Add the public key to your Bitbucket account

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

Then in Bitbucket:

1. Click your profile picture, then **Personal Bitbucket settings**.
2. Open **SSH keys** (it can be listed under **Security**).
3. Click **Add key**, give it a label, paste the line, and save.

**Use a personal SSH key, not a repository "Access key".** A repository access key is read-only, so `git push` would fail.

## Step 5. Start the SSH agent and load your key

The agent holds your unlocked key. This matters for ESSPI: Claude Code cannot type your passphrase, and ESSPI runs `git fetch` about every 15 seconds. The key must be loaded **before** you start Claude Code.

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

**Use the exact filename of your key.** If your key is `~/.ssh/work_key`, run `ssh-add ~/.ssh/work_key`. To make SSH always use that key for Bitbucket, add this to `~/.ssh/config` (Windows: `$env:USERPROFILE\.ssh\config`):

```text
Host ssh.bitbucket.org bitbucket.org
  User git
  IdentityFile ~/.ssh/<key-name>
  IdentitiesOnly yes
  AddKeysToAgent yes
```

> **Each new Bash terminal needs its own agent.** Run the two lines of this step again in every new terminal, and start `claude` from that same terminal. More options: [SSH-SETUP.md](SSH-SETUP.md).

## Step 6. Test Bitbucket SSH authentication

**Linux / WSL (Bash)** and **Windows (PowerShell)**: the same command.

```text
ssh -T git@ssh.bitbucket.org
```

Use the host **`ssh.bitbucket.org`**. In ESSPI's live test the older `bitbucket.org` SSH host no longer accepted connections, and Atlassian's personal-key guide uses `ssh.bitbucket.org` too. The first time, SSH asks whether to trust the host key: check the fingerprint against [Atlassian's SSH key guide](https://support.atlassian.com/bitbucket-cloud/docs/set-up-personal-ssh-keys-on-linux/) before you type `yes`.

Expected result: a message saying you are authenticated, followed by a note that shell access is disabled. Atlassian documents it as:

```text
authenticated via ssh key.

You can use git to connect to Bitbucket. Shell access is disabled
```

If you see `Permission denied (publickey)`, see [Troubleshooting](#troubleshooting).

## Step 7. Verify access to your project repository

Go to your project folder and check the Git remote.

```text
git remote -v
```

Expected result: `origin` points to your Bitbucket repository in the SSH form `git@ssh.bitbucket.org:<workspace>/<repo>.git`.

If it shows an `https://` URL or the old `git@bitbucket.org:` form, change it yourself (ESSPI never edits your remotes):

```text
git remote set-url origin git@ssh.bitbucket.org:<workspace>/<repo>.git
git fetch origin
```

Then check read access without changing anything:

```text
git ls-remote git@ssh.bitbucket.org:<workspace>/<repo>.git HEAD
```

Expected result: one line with a commit hash and `HEAD`.

Optional write test (only in a throwaway repository, never on a protected branch): push a new scratch branch and delete it again with `git push origin <branch>` and `git push origin --delete <branch>`.

## Step 8. Create the Bitbucket API token

ESSPI uses the API token to read pull requests and CI status, to create **one** pull request after you approve it, and to post at most one comment. It never merges, declines, approves or deletes a pull request.

**Two different things have the word "token" in Bitbucket. Do not mix them up.**

| | Scoped API token (**recommended**) | Repository access token (real) |
| --- | --- | --- |
| Belongs to | **You** (your Atlassian account) | **One repository** (a bot-like token) |
| Created at | Atlassian account, Security, API tokens | Bitbucket, Repository settings, Access tokens |
| Works for | Every repository you can reach | That one repository |
| Plan | Works on the free plan | Depends on your plan; it did **not** appear on the maintainers' free test account |
| Documented way to use it | Your Atlassian **email** plus the token (Basic authentication) | Bearer token, no email |
| ESSPI entry type | `repository-access-token` (live-tested; no email). `user-api-token` (email form) is also supported but **not** live-tested | `repository-access-token` |
| Live-tested by the maintainers? | **Yes**, as a `repository-access-token` entry. The email form: no. | **No** |

This guide uses the **scoped API token** in a `repository-access-token` entry. A repository access token is covered in [BITBUCKET-ADVANCED.md](BITBUCKET-ADVANCED.md#token-types-the-full-story) if your plan offers it.

**Recommended: an API token with scopes.** It works on the free plan.

1. Open <https://id.atlassian.com/manage-profile/security/api-tokens> (Atlassian account, **Security**, **API tokens**).
2. Click **Create API token with scopes**.
3. Give it a name (for example `esspi-<your-machine>`) and an **expiry date**. Atlassian allows at most one year. A short expiry is safer.
4. Choose **Bitbucket** as the app.
5. Select exactly these three scopes and nothing else:
   - `read:repository:bitbucket`
   - `read:pullrequest:bitbucket`
   - `write:pullrequest:bitbucket`
6. Create the token and **copy it now**. Atlassian shows it only once.

Do not select admin, delete, webhook or pipeline-write scopes.

> **Good to know.**
>
> - The token acts as **you**, in every repository you can reach. Keep the scopes narrow and the expiry short. Revoke it from your Atlassian account when you no longer need it.
> - Write the token **only** into the file in Step 9. Never paste it into a chat, a command line or a repository file.
> - Scopes cannot be edited later. If you need different ones, create a new token.
> - **Verification status (honest summary).** What the maintainers live-tested (Beta.12, free plan) was a scoped API token with four scopes (the three above plus `write:repository:bitbucket`), entered in `credentials.json` as a `repository-access-token` entry (Bearer token, no email). That is the entry used in Step 9. **The three-scope minimum was never tested alone**: if a request is refused for a missing permission, create a **new** token that also has `write:repository:bitbucket`. Atlassian's documentation describes a different way to use the same token (your **Atlassian account email** plus the token, Basic authentication); ESSPI supports it as the `user-api-token` entry (see the end of Step 9), but the maintainers have **not** tested it live.

## Step 9. Create the ESSPI credentials.json file

ESSPI never creates, edits or prints this file. You create it yourself, **outside every repository**.

| Your system | File location |
| --- | --- |
| Linux / WSL | `~/.config/esspi-ai-dev/credentials.json` (`$XDG_CONFIG_HOME` is honoured if set) |
| Native Windows | `%APPDATA%\esspi-ai-dev\credentials.json` |

Create the folder and an empty file first, lock them down (Step 10 explains why), and **then** edit the file in a text editor. This way the token never appears in your command history.

**Linux / WSL (Bash)**

```bash
mkdir -p ~/.config/esspi-ai-dev
chmod 700 ~/.config/esspi-ai-dev
touch ~/.config/esspi-ai-dev/credentials.json
chmod 600 ~/.config/esspi-ai-dev/credentials.json
nano ~/.config/esspi-ai-dev/credentials.json        # or any editor you like
```

**Windows (PowerShell)**

```powershell
New-Item -ItemType Directory -Force "$env:APPDATA\esspi-ai-dev" | Out-Null
New-Item -ItemType File -Force "$env:APPDATA\esspi-ai-dev\credentials.json" | Out-Null
notepad "$env:APPDATA\esspi-ai-dev\credentials.json"
```

Paste this into the file and replace the placeholders:

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/<workspace>/<repo>": {
      "type": "repository-access-token",
      "token": "<paste the API token from Step 8>"
    }
  }
}
```

Rules:

- `"version": 1` is required.
- The key `bitbucket.org/<workspace>/<repo>` limits the entry to one repository. You can use `bitbucket.org/<workspace>` for a whole workspace or `bitbucket.org` for everything. The most specific key wins. To cover several projects, add more entries inside `"credentials"`.
- There is no `email` in this entry. The name `repository-access-token` only says that the token is sent as a Bearer token; it works with the scoped API token from Step 8.
- The token is one string with no spaces (8 to 4096 characters).
- Save the file. The JSON must be valid: quotes and commas matter.

### Alternative entry (only if the entry above is refused)

Use this **only** if ESSPI reports "Unauthorized" or HTTP 401 with the entry above, and you have checked your token, expiry and scopes. It is the form Atlassian documents for API tokens with scopes (your account email plus the token), but the maintainers have **not** live-tested it. Replace the entry in `credentials.json` with:

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/<workspace>/<repo>": {
      "type": "user-api-token",
      "email": "<your Atlassian account email>",
      "token": "<paste the SAME scoped API token from Step 8>"
    }
  }
}
```

Read this carefully:

- `email` is your **Atlassian account email**, not your Bitbucket username.
- It is the **same** scoped API token from Step 8; only the way ESSPI sends it changes.
- If both entry types fail, add `write:repository:bitbucket` on a **new** token as a last step (the live-tested token had it; the three-scope set was never tested alone).
- A **real** repository access token (created in a repository's settings) also uses this entry type, but ESSPI has not verified that it exists on your plan or which permissions it needs. See [BITBUCKET-ADVANCED.md](BITBUCKET-ADVANCED.md#token-types-the-full-story).

## Step 10. Secure the credential file

ESSPI checks this **every time** and refuses to use a file that other users can read.

**Linux / WSL (Bash)**

```bash
chmod 700 ~/.config/esspi-ai-dev
chmod 600 ~/.config/esspi-ai-dev/credentials.json
```

**Windows (PowerShell)**

```powershell
icacls "$env:APPDATA\esspi-ai-dev\credentials.json" /inheritance:r /grant:r "$($env:USERNAME):(R,W)"
```

Expected result on Linux and WSL: the folder is `drwx------` and the file is `-rw-------` in `ls -ld ~/.config/esspi-ai-dev` and `ls -l ~/.config/esspi-ai-dev/credentials.json`. On Windows, `icacls` prints `Successfully processed 1 files`.

## Step 11. Verify the ESSPI credentials

The full ESSPI check needs the plugin, which you install in Step 12. For now, check the two things you can check yourself. These commands never print the token.

**Linux / WSL (Bash)**

```bash
stat -c '%a %n' ~/.config/esspi-ai-dev ~/.config/esspi-ai-dev/credentials.json
node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log('valid JSON')" ~/.config/esspi-ai-dev/credentials.json
```

Expected result: `700` for the folder, `600` for the file, and `valid JSON`.

**Windows (PowerShell)**

```powershell
icacls "$env:APPDATA\esspi-ai-dev\credentials.json"
Get-Content "$env:APPDATA\esspi-ai-dev\credentials.json" -Raw | ConvertFrom-Json | Out-Null; "valid JSON"
```

Expected result: only your own account is listed by `icacls` (not `Everyone`, `Users` or `Authenticated Users`), and `valid JSON`.

**The full ESSPI check.** After Step 12, Step 13 runs `/esspi-ai-dev:setup`. Its read-only report includes the credential check and a pull-request read check. To see the credential check on its own, ask Claude Code to run `esspi credentials check` for you. Expected result:

```text
File permissions: OK
Matched: entry "bitbucket.org/<workspace>/<repo>"
```

The token itself is never shown. Note that ESSPI cannot prove **write** permission without writing. The first real test of write access is your first pull request, and that happens only after your PR Creation Approval.

## Step 12. Install ESSPI AI-Dev from a marketplace

Skip this step if `claude plugin list` already shows `esspi-ai-dev` at version `0.1.0-beta.17` or newer.

**Choose ONE marketplace source.** Both contain the same code and use the same marketplace name (`esspi-marketplace`), so only one can be configured at a time. Use the source your team tells you to use. If a source is private, you need your own Git access to it.

**Option A: from Bitbucket Cloud (SSH).** Uses the SSH key from Steps 2 to 6.

```text
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

The HTTPS address `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git` also exists. A private repository then needs a Git credential helper.

**Option B: from GitHub.** Needs GitHub access only if that repository is private to you.

```text
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list
```

Expected result of `claude plugin list`: an entry `esspi-ai-dev@esspi-marketplace` with `Version: 0.1.0-beta.17` and `Status: ✔ enabled`.

To switch sources later: `claude plugin marketplace remove esspi-marketplace`, then add the other one. Check the current source with `claude plugin marketplace list`.

## Step 13. Open Claude Code in your project and run setup

Start Claude Code **from the terminal where your SSH agent is loaded** (Step 5), in your project folder.

```text
cd <your-project-folder>
claude
```

Then, **inside Claude Code**, type:

```text
/esspi-ai-dev:setup
```

Expected result: a read-only report that names your host (**Bitbucket Cloud**), says the credential is OK, and shows that the repository and its pull requests are readable. It does not mention `gh`. The readiness state is `READY`, `READY with warnings` or `Awaiting Developer Approval (Setup Approval)`. A missing `bitbucket-pipelines.yml` is only a warning.

If a setup proposal is shown, approve exactly that proposal by typing its ID yourself:

```text
/esspi-ai-dev:setup approve <proposal-id>
```

ESSPI then opens **one setup pull request** on Bitbucket. Review it and merge it yourself. ESSPI never merges. After the merge, run `/esspi-ai-dev:setup` again until it reports `READY`.

**The ESSPI VS Code Launcher.** The setup report also has an **ESSPI Launcher** section. The launcher is the VS Code extension that opens the worker terminals of Automatic Ticket Delegation (Linux and WSL2). It is bundled in the plugin, so there is nothing to download. If it is missing or outdated, the section names the exact package (version and SHA-256 checksum) and the same `/esspi-ai-dev:setup approve <proposal-id>` line approves it together with the rest of setup. No pull request, branch or commit is involved for the launcher, and your VS Code settings are never changed. After it is installed, reload the VS Code window and open the project in it. Launcher 0.4.0 (Beta.17) also closes the worker terminals it opened once a ticket's pull request is merged and the ticket is complete; it closes nothing it cannot prove idle and its own, and the lead's and your own terminals stay open (`esspi.autoClose` switches it off). To skip the launcher, run `esspi setup-check --without-launcher` yourself; independent teams never need it. If installation fails or `code` is not found, see the [README](../README.md#vs-code-launcher) for the manual fallback. Automatic installation has not yet been validated in a real VS Code.

## Step 14. Confirm the project is ready, then start development

The project is **ready** when `/esspi-ai-dev:setup` says `READY`, or `READY with warnings` (a missing `bitbucket-pipelines.yml` is only a warning).

If it says anything else, it is not ready yet:

| Report says | What to do |
| --- | --- |
| `Awaiting Developer Approval (Setup Approval)` | Read the proposal, then type `/esspi-ai-dev:setup approve <proposal-id>` yourself. |
| `AWAITING PR MERGE` or `SETUP REQUIRED (in progress)` | Merge the setup pull request on Bitbucket, then run `/esspi-ai-dev:setup` again. |
| `BLOCKED` | Read the reason. It names what is missing, for example a credential (Steps 8 to 11) or SSH access (Steps 2 to 7). |

When the project is ready, start your first task inside Claude Code:

```text
/esspi-ai-dev:team 1 "Implement a search feature"
```

ESSPI writes a plan and waits for your approval. The full walk-through is in [the README](../README.md#option-a--independent-teams). For tickets with several workers (Linux and WSL2 only) see [the README](../README.md#option-b--automatic-ticket-delegation).

**A ticket on Bitbucket Cloud (Beta.17).** A ticket still produces one branch and one pull request, and you merge it yourself on Bitbucket Cloud. After you merge, ESSPI reads the pull request's state through the Bitbucket API with your configured credential (one batched request per cycle, within the hourly request budget); only a provider-confirmed merge completes the ticket. ESSPI then shows the final summary, shows READY FOR NEXT TASK in the lead's monitor, retires the finished ticket's monitor views and (with launcher 0.4.0) closes the worker terminals the launcher opened. Everything is the same on GitHub and Bitbucket: nothing is merged, deleted or force-pushed by ESSPI, and worktrees, branches and history are kept. If the merge is not detected yet, nothing is cleaned up. Run `esspi ticket cleanup T1` to see where it stands.

---

## Setup checklist

Tick every line. If one is not true, go back to the step in brackets.

- [ ] `git --version` shows 2.38 or newer, `node --version` shows 22.18 or newer, `claude --version` prints a version (Step 1)
- [ ] My SSH key pair exists, and the **public** key is a **personal** SSH key on my Bitbucket account (Steps 2 to 4)
- [ ] `ssh-add -l` lists my key **in the terminal where I will start Claude Code** (Step 5)
- [ ] `ssh -T git@ssh.bitbucket.org` says I am authenticated via ssh key (Step 6)
- [ ] `git remote -v` shows `git@ssh.bitbucket.org:<workspace>/<repo>.git` for `origin` (Step 7)
- [ ] `git ls-remote git@ssh.bitbucket.org:<workspace>/<repo>.git HEAD` prints a commit hash (Step 7)
- [ ] I created a scoped API token with the three scopes and an expiry date, and I did not paste it anywhere except `credentials.json` (Step 8)
- [ ] `credentials.json` is in the right place for my system (Linux or WSL: inside WSL), is valid JSON, and has an entry for my repository (Step 9)
- [ ] The folder is mode `700` and the file is mode `600` (Windows: only my account is listed by `icacls`) (Steps 10 and 11)
- [ ] `claude plugin list` shows `esspi-ai-dev@esspi-marketplace`, version `0.1.0-beta.17`, enabled (Step 12)
- [ ] I started `claude` from my project folder, in the terminal with the loaded key (Step 13)
- [ ] `/esspi-ai-dev:setup` shows that the credential is OK and that the repository and pull requests are readable (Step 13)
- [ ] `/esspi-ai-dev:setup` reports `READY` or `READY with warnings`, and any setup pull request is merged (Steps 13 and 14)

---

## Troubleshooting

| Problem | Likely cause | Solution |
| --- | --- | --- |
| `Permission denied (publickey)` | The public key is not a **personal** key on your Bitbucket account, is not loaded, or SSH offers another key | `ssh-add -l` must list the key. `ssh -vT git@ssh.bitbucket.org` shows which key is offered. Add it as a personal key (Step 4) and load it (Step 5). |
| `ssh -T git@bitbucket.org` fails | Wrong SSH host | Use `ssh.bitbucket.org` (Step 6). |
| `git push` fails but `git fetch` works | The key was added as a repository **Access key** (read-only) | Add it as a personal SSH key (Step 4). |
| `Could not open a connection to your authentication agent` | No agent in this terminal | `eval "$(ssh-agent -s)"` then `ssh-add ~/.ssh/<key-name>` |
| Works in your terminal, not inside Claude Code | Claude Code was started without your agent | Quit Claude Code. In the terminal where `ssh-add -l` lists your key, start `claude` again |
| ESSPI says there is no Bitbucket credential | The file is missing, in the wrong place, or has no entry for this repository | Check the path (Step 9) and the key `bitbucket.org/<workspace>/<repo>`. Remember Windows and WSL have separate home folders |
| ESSPI says it is `Refusing to use` the file | Others can read it | Step 10 |
| ESSPI says the credential file is not valid | JSON mistake, or `version` missing, or a wrong `type` | Compare with the example in Step 9. `type` must be `repository-access-token` (no `email`) or `user-api-token` (needs `email`) |
| Pull request status is `UNKNOWN`, or an "Unauthorized" / HTTP 401 message | Wrong or expired token, revoked token or missing scopes (or, with the email form, a wrong email) | Create a new token with the three scopes, and add `write:repository:bitbucket` if it is still refused. Check the entry has `"type": "repository-access-token"` and no `email`. As a last step try the [alternative entry in Step 9](#alternative-entry-only-if-the-entry-above-is-refused) |
| `claude plugin marketplace update` fails | Claude Code cannot reach your SSH key or agent | Run `ssh -T git@ssh.bitbucket.org` in the same terminal. Fix the agent. More in [BITBUCKET-ADVANCED.md](BITBUCKET-ADVANCED.md#marketplace-update-troubleshooting-the-esspi-marketplace-is-a-bitbucket-ssh-remote) |
| Windows key or file not found in WSL | Windows and WSL do not share anything | Repeat the steps inside WSL |

More: [SSH-SETUP.md](SSH-SETUP.md) (keys and agent), [README troubleshooting](../README.md#troubleshooting), and [BITBUCKET-ADVANCED.md](BITBUCKET-ADVANCED.md) (alternative tokens, remote selection, Pipelines, request budget, full verification history).
