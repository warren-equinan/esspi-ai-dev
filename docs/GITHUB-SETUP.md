# Using ESSPI AI-Dev with GitHub

ESSPI supports **GitHub** and **Bitbucket Cloud** with the same plugin, the same `/esspi-ai-dev:setup` command and the same approval gates. The provider is detected from the repository's selected Git remote. This guide is for a repository (the project you develop) hosted on GitHub. For Bitbucket see [`BITBUCKET-SETUP.md`](BITBUCKET-SETUP.md); for the SSH details both guides share see [`SSH-SETUP.md`](SSH-SETUP.md).

**Run every command in this guide yourself, in your own terminal** (Linux and WSL use Bash; native Windows uses PowerShell and is not a validated platform for ESSPI, see the README's platform table). ESSPI's AI sessions never run `gh auth login`, never ask for a password, token or code, and never change your Git remotes.

## 0. Two separate kinds of authentication

| | **Git over SSH (or HTTPS)** | **GitHub CLI / API (`gh`)** |
|---|---|---|
| Used for | `git clone`, `fetch`, `pull`, `push` | Reading pull requests and CI status, creating **one** pull request after PR Creation Approval, posting one comment, reading repository permissions |
| Who uses it | `git`, which you configure | ESSPI's engine, through the `gh` command |
| Set up with | an SSH key on your GitHub account ([`SSH-SETUP.md`](SSH-SETUP.md)) or an HTTPS credential helper | `gh auth login` |
| Check with | `ssh -T git@github.com`, `git ls-remote` | `gh auth status` |

**A working SSH key does not mean `gh` is logged in, and the other way round.** ESSPI needs both: Git to fetch and push, `gh` for everything the API does. Both identify *you*; what you may do in a repository is decided by your repository and organization permissions, not by the key or the login.

## 1. Fresh setup (Linux and WSL)

1. **Git access over SSH.** Follow [`SSH-SETUP.md`](SSH-SETUP.md) section A to reuse or create a key, load it into an agent and copy the **public** key, then add it on GitHub: *Settings, SSH and GPG keys, New SSH key* (paste the single `.pub` line, give it a title such as the machine name). Never paste a private key anywhere.
2. **Test SSH.**
   ```bash
   ssh -T git@github.com
   ```
   Success looks like `Hi <your-username>! You've successfully authenticated, but GitHub does not provide shell access.` (the command then exits with status 1, which is normal). The first time, SSH asks you to confirm GitHub's host key; compare the fingerprint it shows with the ones GitHub publishes in its documentation before typing `yes`.
3. **Install the GitHub CLI** if `gh --version` fails: see <https://cli.github.com> (it lists the package for your system). ESSPI only needs the `gh` command on your `PATH`.
4. **Log in with `gh`:**
   ```bash
   gh auth login --hostname github.com --web
   gh auth status --hostname github.com
   ```
   `gh auth login` asks how you authenticate; the browser (`--web`) flow is what ESSPI's own messages suggest. `gh auth status` must report that you are logged in; it exits with a non-zero status when you are not. For a token-based login (`--with-token`) GitHub's manual states the minimum scopes are `repo`, `read:org` and `gist`. ESSPI itself only runs the `gh` commands listed in section 4, so a token or login that can do those on your repository is enough. Use a token with the narrowest scope your organization allows and never paste it into a chat or a repository file.
5. **Set the Git remote** of the project to the SSH URL (your own terminal; ESSPI never edits remotes):
   ```bash
   git remote -v
   git remote set-url origin git@github.com:<owner>/<repo>.git
   git fetch origin
   ```
6. **Check repository access:**
   ```bash
   git ls-remote git@github.com:<owner>/<repo>.git HEAD
   gh repo view <owner>/<repo> --json nameWithOwner,viewerPermission
   ```
   `viewerPermission` shows your level (for example `WRITE`). It is metadata only and does not prove every write is allowed (branch protection, rulesets and required reviews still apply).
7. **Start Claude Code from this same terminal** (so it inherits your SSH agent) and run `/esspi-ai-dev:setup`. Setup reports the detected host, the `gh` login, the repository and the pull-request read check, read-only, before it proposes anything.

**Existing credentials.** If `ssh -T git@github.com` and `gh auth status` already succeed, you are done with steps 1 to 4: do not create new keys or log in again. If only one of the two works, fix that one.

**Native Windows (PowerShell).** ESSPI is not validated on native Windows; if you prepare Git access there anyway, use [`SSH-SETUP.md`](SSH-SETUP.md) section B for the key and agent, `ssh -T git@github.com` to test, and `winget`/the installer from <https://cli.github.com> for `gh`, then `gh auth login --hostname github.com --web` and `gh auth status --hostname github.com` (the same commands work in PowerShell). Windows SSH keys and Windows `gh` logins are **not** shared with WSL: repeat the setup inside WSL if you run Claude Code there.

**macOS.** The Linux commands apply (`pbcopy < ~/.ssh/<key-name>.pub` copies the public key; install `gh` from the same page). macOS is not a validated ESSPI platform.

## 2. What ESSPI needs on GitHub, and what it never does

- **Reads** (through `gh`): your login (`gh auth status --hostname <host>`), the repository and your permission (`gh repo view --json nameWithOwner,defaultBranchRef,viewerPermission`), pull requests and their status checks (`gh pr view`, `gh pr list --head <branch>`), PR comments (only to avoid posting the same comment twice).
- **Writes**, only after **PR Creation Approval** and only through `esspi publish`: pushes the task branch with **your own Git credentials**, runs `gh pr create` **once** for it, and may post **one** conflict-update comment (`gh pr comment`).
- **Never:** merges, closes, edits, reviews or marks a pull request ready; force-pushes; pushes to a protected branch; deletes repositories or runs releases and workflows. ESSPI's agent shell guard also refuses these `gh` and `git` commands for agent sessions. **A human merges on GitHub.**
- Collaborative ticket mode (Beta.14) changes none of this: the ticket produces **one** branch and **one** pull request for the whole ticket; workers' branches are never published.

## 3. CI status, branch protection and organizations

- **CI** shown by ESSPI is what GitHub reports as the PR's status checks (for example GitHub Actions). A repository without any check shows CI as unknown, never as passing. ESSPI does not add or change workflows beyond the optional CI proposal in the setup PR you approve.
- **Protected branches and required reviews** are enforced by GitHub when a human merges; ESSPI does not evaluate them and does not bypass them. Branch names in ESSPI's `protectedBranches` setting (default `main`, `master`, `develop`, `release`) are never pushed to by ESSPI.
- **Organization SSO (SAML) or IP allow lists.** If the repository belongs to an organization that enforces SAML single sign-on, an SSH key or a token must be **authorized for that organization** (GitHub: *Settings, SSH and GPG keys*, then *Configure SSO* next to the key; for `gh`, log in again and follow the SSO prompt). A key that is not authorized produces `Permission denied` or `Repository not found` for that organization only. Ask your organization owner if you cannot authorize it.
- **Fork or personal repositories.** ESSPI reads the repository selected by the remote you chose; with several remotes (for example `origin` and `upstream`) set `"remote": "<name>"` in ESSPI's `config.json` or pass `--remote <name>` to `esspi credentials check` / `setup-check`.

## 4. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Permission denied (publickey).` on `git fetch` or `ssh -T` | Key not on your GitHub account, not loaded, or the wrong key offered. [`SSH-SETUP.md`](SSH-SETUP.md) section C (`ssh -vT git@github.com` shows the key offered) |
| `ssh -T` works, `gh auth status` fails | You are logged in with SSH only. `gh auth login --hostname github.com --web` |
| `gh auth status` works, `git push`/`fetch` fails | The `gh` login is not an SSH key. Add an SSH key, or switch the remote to HTTPS and run `gh auth setup-git` so Git uses the `gh` login for HTTPS |
| `Repository not found` / `Could not resolve to a Repository` | Wrong `<owner>/<repo>`, no access, or SSO not authorized for the organization (section 3) |
| ESSPI says `Not authenticated to <host>` | Run `gh auth login --hostname <host> --web` yourself, then re-run `/esspi-ai-dev:setup` |
| Works in your terminal, not inside Claude Code | Claude Code was started without your SSH agent: quit, and start it from the terminal where `ssh-add -l` lists your key |
| `GitHub CLI (gh) not found` | Install `gh` (section 1 step 3) and make sure it is on the `PATH` of the terminal that starts Claude Code |
| PR creation fails after PR Creation Approval | Nothing is lost: the approval and the pushed branch remain. Fix the cause the message names (permission, protected branch rules) and run publish again; ESSPI looks the PR up by branch before creating one, so a retry never makes a second PR |
| The `gh` host is an enterprise server | List its host name in ESSPI's `config.json` as `"githubHosts": ["<host>"]` (the GitHub Enterprise setting ESSPI still honours) and log in with `gh auth login --hostname <host>`. This was not verified live in Beta.14 |

## 5. Installing and updating ESSPI itself

The plugin's own distribution is separate from your project's provider. The company distribution repository is Bitbucket Cloud (see [`BITBUCKET-SETUP.md`](BITBUCKET-SETUP.md), "Installing and updating the plugin"); `https://github.com/warren-equinan/esspi-ai-dev` holds an identical copy of the code, tags and releases. To use the GitHub copy as your marketplace:

```bash
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
```
Both sources use the marketplace name `esspi-marketplace`, so only **one** of them can be configured at a time: if you already added the Bitbucket one, run `claude plugin marketplace remove esspi-marketplace` first (ESSPI never changes your marketplace source for you). **Pushing a release to GitHub does not update a marketplace configured to use Bitbucket, and the other way round**: `claude plugin marketplace update esspi-marketplace` refreshes from whichever source you configured. Check the configured source with:
```bash
claude plugin marketplace list
```
For a private GitHub repository Claude Code uses your own Git credentials (an SSH key in your agent, or a credential helper for HTTPS). Update with the two commands in the README ("Updating"), then restart Claude Code and check `claude plugin list`. The GitHub release page also carries the VS Code companion extension (`.vsix`) and its SHA-256 checksum.
