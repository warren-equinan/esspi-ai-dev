# SSH keys for GitHub and Bitbucket Cloud (shared reference)

> **Beginner? Start with your provider's guide instead:** [GITHUB-SETUP.md](GITHUB-SETUP.md) or [BITBUCKET-SETUP.md](BITBUCKET-SETUP.md). They contain every command you need, in order. Come back here for extra topics: using several keys, a key with a different filename, keeping the agent running, Windows and WSL differences, and troubleshooting.
>
> **Windows and WSL are separate.** A key created in Windows is not available in WSL, and the other way round. Do the setup in the environment where you run Claude Code.

This page is the shared SSH reference for [`GITHUB-SETUP.md`](GITHUB-SETUP.md) and [`BITBUCKET-SETUP.md`](BITBUCKET-SETUP.md). It covers keys, the SSH agent, several keys at once and troubleshooting, on Linux, WSL, macOS and native Windows (PowerShell). The provider guides add the provider-specific steps (where to paste the public key, the test command, the remote format).

**Where to run each command.** Every command here is run **by you, in your own terminal**. Never ask an AI session to generate, load, print, move or paste a private key, and never paste a private key (a file without `.pub`) into a chat, ticket, repository or message. ESSPI never reads your SSH keys; Git and SSH do. ESSPI's agent shell guard also refuses agent commands that name `~/.ssh`.

**What an SSH key is for.** An SSH key identifies *you* to the provider and only authorizes Git over SSH (`git clone`, `fetch`, `pull`, `push`, and Claude Code cloning a marketplace). The key belongs to your provider **account**; which repositories you may read or write is decided separately by your repository, organization or workspace permissions. A working key does **not** authenticate API calls (pull requests, CI status): those use `gh` for GitHub and an API token for Bitbucket (see the provider guides).

Official references: [OpenSSH manual pages](https://www.openssh.com/manual.html) · [GitHub: connecting with SSH](https://docs.github.com/en/authentication/connecting-to-github-with-ssh) · Atlassian: [Set up personal SSH keys on Linux](https://support.atlassian.com/bitbucket-cloud/docs/set-up-personal-ssh-keys-on-linux/) and [on Windows](https://support.atlassian.com/bitbucket-cloud/docs/set-up-personal-ssh-keys-on-windows/).

Placeholders used below: `<key-name>` is the file name you choose for the key (any name; it does not have to be `id_ed25519`), `<comment>` is a label such as `you@laptop-2026`.

---

## A. Linux, WSL and macOS (Bash or zsh)

### A1. See what you already have
```bash
ls -la ~/.ssh
ssh-add -l          # keys currently loaded in the agent
```
`ssh-add -l` says `The agent has no identities.` when the agent runs with no key, and `Could not open a connection to your authentication agent.` when no agent is running. A key pair is two files: the private key (`<key-name>`) and the public key (`<key-name>.pub`). **Reuse an existing key** when it is yours, is a modern type (Ed25519, or RSA of 3072 bits or more) and has a passphrase; just add its public key to the provider (it may already be there) and skip to A3. Create a new one when you have none, when it is old or has no passphrase, or when you want a separate key per provider or per employer.

### A2. Create a new Ed25519 key
```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -f ~/.ssh/<key-name> -C "<comment>"
```
Choose the file name with `-f` (a custom name keeps it separate from other keys). **Enter a passphrase when asked**: it protects the private key if the file is copied. Permissions should be `600` for the private key (`chmod 600 ~/.ssh/<key-name>`); `ssh` refuses a private key that others can read.

### A3. Start the agent and load the key
```bash
eval "$(ssh-agent -s)"          # starts an agent for THIS terminal (prints its pid)
ssh-add ~/.ssh/<key-name>       # asks for the passphrase once
ssh-add -l                      # the key must be listed
```
The agent is a per-terminal environment (`SSH_AUTH_SOCK`). **Start Claude Code from the terminal where you ran these commands**, or from another that inherited the same `SSH_AUTH_SOCK`. See section C for why this matters to ESSPI and Claude Code, and for ways to make the agent persistent.

### A4. Copy the public key (the `.pub` file only)
```bash
cat ~/.ssh/<key-name>.pub                        # select and copy the single line
clip.exe < ~/.ssh/<key-name>.pub                 # WSL: copies to the Windows clipboard
pbcopy < ~/.ssh/<key-name>.pub                   # macOS
xclip -selection clipboard < ~/.ssh/<key-name>.pub   # Linux with xclip installed
```
Paste it into the provider (GitHub: Settings, SSH and GPG keys; Bitbucket: Personal settings, SSH keys). Details in the provider guide.

### A5. Tell SSH which key a host uses (recommended with more than one key)
Create or edit `~/.ssh/config` (`chmod 600 ~/.ssh/config`):
```text
Host github.com
  User git
  IdentityFile ~/.ssh/<github-key-name>
  IdentitiesOnly yes
  AddKeysToAgent yes

Host ssh.bitbucket.org bitbucket.org
  User git
  IdentityFile ~/.ssh/<bitbucket-key-name>
  IdentitiesOnly yes
  AddKeysToAgent yes
```
`IdentitiesOnly yes` makes SSH offer only the named key instead of every key in the agent (several offered keys can exhaust the server's attempt limit). Matching the **real host names** means every Git remote URL stays in its normal form (`git@github.com:<owner>/<repo>.git`, `git@ssh.bitbucket.org:<workspace>/<repo>.git`), which is also what Claude Code uses when it clones a marketplace and what ESSPI's provider detection expects.

**Two accounts on the same provider** (for example a personal and a work GitHub account) need two keys and a host *alias*: `Host github-work`, `HostName github.com`, `IdentityFile ~/.ssh/<work-key>`, and a remote such as `git@github-work:<owner>/<repo>.git`. ESSPI recognises `github.com`, `bitbucket.org` and `ssh.bitbucket.org`; for an alias you must name the provider yourself with `providerHosts` in ESSPI's `config.json` (for example `{"providerHosts": {"github-work": "github"}}`). Alias use with `gh` and with ESSPI has **not been verified**; prefer one key per provider with the plain host names above where you can.

### A6. Test, and check repository access
See the provider guide for the exact test command (`ssh -T git@github.com`, `ssh -T git@ssh.bitbucket.org`). To see which key SSH really offers, add `-v` to the command (the output lists every identity tried; it never prints a private key). To check access to a **specific repository** without changing anything:
```bash
git ls-remote git@<host>:<owner-or-workspace>/<repo>.git HEAD
```
A line with a commit hash means fetch access works. Safe write test: create a throwaway branch in a **test or disposable** repository, push it, delete it (`git push origin <branch>`, `git push origin --delete <branch>`); never test pushes on a protected or production branch.

### A7. Use SSH for an existing clone
```bash
git remote -v
git remote set-url origin git@<host>:<owner-or-workspace>/<repo>.git
git fetch origin
```
For a new clone use `git clone git@<host>:<owner-or-workspace>/<repo>.git`. ESSPI never changes remotes silently; you do it, and ESSPI notices a changed remote and waits for you to revalidate with `/esspi-ai-dev:setup`.

---

## B. Native Windows (PowerShell)

Use PowerShell (not Git Bash) for these commands. **Windows keys are not available inside WSL and WSL keys are not available in Windows**; they are separate machines for SSH purposes. If you run Claude Code inside WSL, do section A inside WSL.

### B1. Check OpenSSH
```powershell
ssh -V
Get-Command ssh | Select-Object Source
where.exe ssh
```
If `ssh` is not found, install the Windows OpenSSH client (**administrator**, or Settings, Optional features, OpenSSH Client):
```powershell
Add-WindowsCapability -Online -Name OpenSSH.Client~~~~0.0.1.0
```

### B2. See existing keys
```powershell
Get-ChildItem "$env:USERPROFILE\.ssh"
ssh-add -l
```

### B3. Create a key
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\<key-name>" -C "<comment>"
```
Give it a passphrase when asked.

### B4. Start the Windows ssh-agent service and load the key
Setting the service to start and starting it needs an **administrator** PowerShell (this is a one-time step; policy may forbid it on managed machines, in which case ask your administrator):
```powershell
Get-Service ssh-agent
Get-Service -Name ssh-agent | Set-Service -StartupType Manual     # administrator
Start-Service ssh-agent                                           # administrator
```
Then in a normal (non-elevated) PowerShell:
```powershell
ssh-add "$env:USERPROFILE\.ssh\<key-name>"
ssh-add -l
```

### B5. Copy the public key
```powershell
Get-Content "$env:USERPROFILE\.ssh\<key-name>.pub" | Set-Clipboard
```

### B6. Which `ssh` does Git use?
Git for Windows ships its own `ssh.exe`, which does **not** talk to the Windows agent service unless told to. If `ssh -T` works in PowerShell but `git fetch` asks for a password or says permission denied, point Git at the Windows OpenSSH client:
```powershell
git config --global core.sshCommand "C:/Windows/System32/OpenSSH/ssh.exe"
```
(GitHub's documentation gives the same fix.) The config file for the Windows client is `$env:USERPROFILE\.ssh\config`, with the same `Host` blocks as in A5 (use Windows paths such as `C:/Users/<you>/.ssh/<key-name>` or `~/.ssh/<key-name>`).

### B7. Fix key-file permissions (permission denied, "UNPROTECTED PRIVATE KEY FILE")
```powershell
icacls "$env:USERPROFILE\.ssh\<key-name>" /inheritance:r
icacls "$env:USERPROFILE\.ssh\<key-name>" /grant:r "$($env:USERNAME):(R)"
```
Then test with the provider's command (provider guide).

---

## C. Troubleshooting (Linux and WSL, where Claude Code and ESSPI run)

**Why this matters for ESSPI.** ESSPI's monitor runs `git fetch` about every 15 seconds, and `claude plugin marketplace update` runs `git` too. Claude Code's tool sessions are **non-interactive**: they cannot type a passphrase or click a prompt. A key that is only unlocked by typing a passphrase must therefore be loaded into an agent in the terminal you start Claude Code from, **before** you start it. You resolve authentication in your own terminal; no AI session ever needs your private key.

| Symptom | Likely cause | What to do (in your own terminal) |
|---|---|---|
| `Permission denied (publickey).` | The provider does not know this key, the wrong key was offered, you have no access to the repository, or the key file is unreadable | `ssh -vT <test command>`: check "Offering public key: ..." names the key you added; confirm the **public** key is on your provider **account** (not only on a repository); `ls -l ~/.ssh/<key-name>` should be `-rw-------`; confirm you can open the repository in the provider's web UI |
| `ssh-add -l` says `The agent has no identities.` | Agent running, key not loaded | `ssh-add ~/.ssh/<key-name>` |
| `Could not open a connection to your authentication agent.` | No agent in this terminal (`echo $SSH_AUTH_SOCK` is empty) | `eval "$(ssh-agent -s)"`, then `ssh-add ~/.ssh/<key-name>` |
| Works in your terminal, fails inside Claude Code or after a VS Code restart | Claude Code was started from a terminal or VS Code window **without** `SSH_AUTH_SOCK` | Quit Claude Code; in the terminal where `ssh-add -l` lists the key, start `claude` again (for VS Code, start VS Code from that terminal with `code .`, or make the agent persistent, below) |
| Key has a passphrase and the command hangs or says `Permission denied` only in non-interactive runs | A non-interactive process cannot ask for the passphrase | Load the key with `ssh-add` first; never remove the passphrase just to make a tool work |
| `ssh_askpass: exec(/usr/lib/ssh/ssh-askpass): No such file or directory` or `Host key verification failed` prompts that cannot be answered | A graphical passphrase helper is expected and not installed, or a first connection needs an answer | Use `ssh-add` in the terminal instead of a GUI prompt; accept the host key once by running the provider's test command yourself and checking the fingerprint against the provider's published fingerprints |
| `Warning: Identity file ... not accessible` or the wrong key is used | A wrong `IdentityFile` path in `~/.ssh/config`, or several keys offered | Check the path; add `IdentitiesOnly yes` (A5) |
| Remote `fatal: repository ... not found` or `does not appear to be a repository` | Wrong remote URL, wrong workspace/owner name, or no permission (providers often say "not found" for a repository you may not see) | `git remote -v`; compare with the repository's "Clone" button; ask the owner for access |
| Windows key "does not work in WSL" | Windows and WSL do not share an agent, and files under `/mnt/c` are too open for `ssh` to accept | Create a **separate key inside WSL** (A2). Do not copy a private key between systems |
| `claude plugin marketplace update ...` fails with an authentication or "could not read from remote repository" error | Claude Code cannot reach your SSH agent or the key | Run `ssh -T <host test>` and `git ls-remote <marketplace remote> HEAD` yourself in the same terminal; fix the agent as above; then repeat the update (provider guide, "Marketplace update troubleshooting") |

**Making the agent persistent (optional; not verified with ESSPI).** The simplest reliable habit is to run `eval "$(ssh-agent -s)"; ssh-add ~/.ssh/<key-name>` in each terminal you start Claude Code from. `AddKeysToAgent yes` in `~/.ssh/config` (A5) loads a key into the running agent the first time you use it. Helpers such as `keychain` (Linux) or the macOS login keychain (`UseKeychain yes` with `AddKeysToAgent yes`) keep one agent for all terminals; follow their own documentation. Whatever you choose, check with `ssh-add -l` in the terminal you start `claude` from.

**Never** give an AI session the private key, a passphrase or an agent socket on purpose: ESSPI's design is that you authenticate and the tool only uses the result.

## D. Troubleshooting (native Windows, PowerShell)

| Symptom | What to do |
|---|---|
| `ssh` is not recognised | Install the OpenSSH client (B1, administrator) |
| `Permission denied (publickey)` | `ssh -vT <test command>` to see which key is offered; confirm the public key is on your provider account; fix permissions (B7); `ssh-add -l` must list the key |
| `ssh-add`: `Error connecting to agent: No such file or directory` | The agent service is not running: start it (B4, administrator) |
| `ssh-add` works but Git still fails | Git is using Git for Windows' own ssh; set `core.sshCommand` (B6) |
| `Bad permissions` / `UNPROTECTED PRIVATE KEY FILE` | B7 |
| The key is not available inside WSL | By design, see section C |
| Commands that need administrator rights | `Add-WindowsCapability`, `Set-Service` and `Start-Service` for ssh-agent. Everything else here runs as your normal user |
