# Advanced: GitHub provider details

> Reference material for people who need more than the setup guide. **You do not need to read this to install or use ESSPI.** The step-by-step guide is [GITHUB-SETUP.md](GITHUB-SETUP.md).
>
> This page keeps: what ESSPI does and never does on GitHub, CI status, branch protection, organization SSO, extra troubleshooting and marketplace notes.

## What ESSPI needs on GitHub, and what it never does

- **Reads** (through `gh`): your login (`gh auth status --hostname <host>`), the repository and your permission (`gh repo view --json nameWithOwner,defaultBranchRef,viewerPermission`), pull requests and their status checks (`gh pr view`, `gh pr list --head <branch>`), PR comments (only to avoid posting the same comment twice).
- **Writes**, only after **PR Creation Approval** and only through `esspi publish`: pushes the task branch with **your own Git credentials**, runs `gh pr create` **once** for it, and may post **one** conflict-update comment (`gh pr comment`).
- **Never:** merges, closes, edits, reviews or marks a pull request ready; force-pushes; pushes to a protected branch; deletes repositories or runs releases and workflows. ESSPI's agent shell guard also refuses these `gh` and `git` commands for agent sessions. **A human merges on GitHub.**
- Collaborative ticket mode (Beta.14) changes none of this: the ticket produces **one** branch and **one** pull request for the whole ticket; workers' branches are never published. Since Beta.17 the merge you perform on GitHub (confirmed through `gh`) is also what starts the ticket's final summary, monitor retirement and worker-terminal closing; ESSPI never merges, deletes a branch or force-pushes for it.

## CI status, branch protection and organizations

- **CI** shown by ESSPI is what GitHub reports as the PR's status checks (for example GitHub Actions). A repository without any check shows CI as unknown, never as passing. ESSPI does not add or change workflows beyond the optional CI proposal in the setup PR you approve.
- **Protected branches and required reviews** are enforced by GitHub when a human merges; ESSPI does not evaluate them and does not bypass them. Branch names in ESSPI's `protectedBranches` setting (default `main`, `master`, `develop`, `release`) are never pushed to by ESSPI.
- **Organization SSO (SAML) or IP allow lists.** If the repository belongs to an organization that enforces SAML single sign-on, an SSH key or a token must be **authorized for that organization** (GitHub: *Settings, SSH and GPG keys*, then *Configure SSO* next to the key; for `gh`, log in again and follow the SSO prompt). A key that is not authorized produces `Permission denied` or `Repository not found` for that organization only. Ask your organization owner if you cannot authorize it.
- **Fork or personal repositories.** ESSPI reads the repository selected by the remote you chose; with several remotes (for example `origin` and `upstream`) set `"remote": "<name>"` in ESSPI's `config.json` or pass `--remote <name>` to `esspi credentials check` / `setup-check`.

## Extra troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Permission denied (publickey).` on `git fetch` or `ssh -T` | Key not on your GitHub account, not loaded, or the wrong key offered. [SSH-SETUP.md](SSH-SETUP.md) section C (`ssh -vT git@github.com` shows the key offered) |
| `ssh -T` works, `gh auth status` fails | You are logged in with SSH only. `gh auth login --hostname github.com --web` |
| `gh auth status` works, `git push`/`fetch` fails | The `gh` login is not an SSH key. Add an SSH key, or switch the remote to HTTPS and run `gh auth setup-git` so Git uses the `gh` login for HTTPS |
| `Repository not found` / `Could not resolve to a Repository` | Wrong `<owner>/<repo>`, no access, or SSO not authorized for the organization (see "CI status, branch protection and organizations" above) |
| ESSPI says `Not authenticated to <host>` | Run `gh auth login --hostname <host> --web` yourself, then re-run `/esspi-ai-dev:setup` |
| Works in your terminal, not inside Claude Code | Claude Code was started without your SSH agent: quit, and start it from the terminal where `ssh-add -l` lists your key |
| `GitHub CLI (gh) not found` | Install `gh` (GITHUB-SETUP.md, Step 1) and make sure it is on the `PATH` of the terminal that starts Claude Code |
| PR creation fails after PR Creation Approval | Nothing is lost: the approval and the pushed branch remain. Fix the cause the message names (permission, protected branch rules) and run publish again; ESSPI looks the PR up by branch before creating one, so a retry never makes a second PR |
| The `gh` host is an enterprise server | List its host name in ESSPI's `config.json` as `"githubHosts": ["<host>"]` (the GitHub Enterprise setting ESSPI still honours) and log in with `gh auth login --hostname <host>`. This was not verified live in Beta.14 |

## Installing and updating ESSPI itself (marketplace notes)

The plugin's own distribution is separate from your project's provider. The company distribution repository is Bitbucket Cloud (see [BITBUCKET-SETUP.md](BITBUCKET-SETUP.md), "Installing and updating the plugin"); `https://github.com/warren-equinan/esspi-ai-dev` holds an identical copy of the code, tags and releases. To use the GitHub copy as your marketplace:

```bash
claude plugin marketplace add warren-equinan/esspi-ai-dev
claude plugin install esspi-ai-dev@esspi-marketplace
```
Both sources use the marketplace name `esspi-marketplace`, so only **one** of them can be configured at a time: if you already added the Bitbucket one, run `claude plugin marketplace remove esspi-marketplace` first (ESSPI never changes your marketplace source for you). **Pushing a release to GitHub does not update a marketplace configured to use Bitbucket, and the other way round**: `claude plugin marketplace update esspi-marketplace` refreshes from whichever source you configured. Check the configured source with:
```bash
claude plugin marketplace list
```
For a private GitHub repository Claude Code uses your own Git credentials (an SSH key in your agent, or a credential helper for HTTPS). Update with the two commands in the [README, Updating ESSPI](../README.md#updating-esspi), then restart Claude Code and check `claude plugin list`. The VS Code launcher is installed by `/esspi-ai-dev:setup` from the copy bundled in the plugin; the `.vsix` and its SHA-256 checksum are also in `extensions/esspi-launcher/release/` of the plugin repository for the manual fallback.
