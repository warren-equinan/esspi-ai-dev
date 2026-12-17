# Using ESSPI AI-Dev with Bitbucket Cloud (supported since Beta.12; current in Beta.14)

Companion guides: [`GITHUB-SETUP.md`](GITHUB-SETUP.md) (GitHub) and [`SSH-SETUP.md`](SSH-SETUP.md) (SSH keys and the agent, Linux, WSL, macOS and Windows). Run every command yourself, in your own terminal; ESSPI's AI sessions never handle your keys or tokens.

ESSPI supports **GitHub** and **Bitbucket Cloud**. It is the same plugin, the same `/esspi-ai-dev:setup` command and the same workflow, approval gates, monitoring, task history and automatic conflict resolution. The provider is detected from the repository's **selected remote** (see "Which remote ESSPI uses" below; `origin` unless you choose another). **Bitbucket Data Center / Server is recognised and refused with a clear message** (its API is different and was not verified); it is not implemented.

## What ESSPI does on Bitbucket, and what it never does
- Reads: the repository, pull requests (one, a batch, or by source branch), commit statuses of the PR head (Pipelines CI), PR comments (only to avoid posting the same comment twice).
- Writes, only after **PR Creation Approval** and only through `esspi publish`: pushes the branch with your own Git credentials, **creates one pull request**, posts one conflict-update comment.
- **Never**: merges, declines, approves, edits or deletes a pull request, changes a branch restriction, force-pushes, or pushes to a protected branch. These API paths are not in ESSPI's allow-list (`engine/httpallow.ts`), so there is no code path that can send them. A human merges in Bitbucket.

## Two different credentials
| Purpose | Used by | Where it lives |
|---|---|---|
| **Git** (fetch / push) | `git` | Your own SSH key or Git credential helper. ESSPI never reads or stores it. |
| **Bitbucket REST API** (PRs, CI status) | ESSPI's engine only | `credentials.json`, a file **you** create (below) |

The two are independent: SSH is only for `git fetch` and `git push`; every pull request, CI status and comment goes through the API token.

**Git over SSH, notes from the live test**
- Bitbucket Cloud's SSH host is `ssh.bitbucket.org` (the older `bitbucket.org` SSH host no longer accepts connections). Use `git@ssh.bitbucket.org:<workspace>/<repo>.git`; ESSPI treats it as `bitbucket.org`.
- A repository **Access key** is read-only. To push, add the key as a **personal SSH key** (Personal settings, SSH keys) or use HTTPS with a credential helper. Remove a key you created only for testing, and only if no other repository uses it.
- ESSPI fetches every 15 seconds, so a passphrase-protected key needs a running `ssh-agent` in the terminal you start Claude Code from (`eval "$(ssh-agent -s)"; ssh-add <key>`). The agent is not inherited by other terminals.

## 0. Fresh Git (SSH) setup for Bitbucket Cloud

Run these in **your own terminal** (Linux and WSL: Bash; native Windows: PowerShell, which ESSPI does not validate as a platform). The shared SSH details (keys, agent, several keys, troubleshooting, Windows) are in [`SSH-SETUP.md`](SSH-SETUP.md); this section is the Bitbucket-specific path.

1. **Reuse or create a key** ([`SSH-SETUP.md`](SSH-SETUP.md) A1 and A2). Your key belongs to your Bitbucket **account**; which repositories you can reach is decided by your workspace and repository permissions.
2. **Load it into an agent** and start Claude Code from that same terminal (A3).
3. **Add the public key to your account**: Bitbucket, *Personal settings*, *SSH keys*, *Add key*; paste the single `.pub` line (copy it as in A4). Use a **personal** SSH key, not a repository *Access key*: an access key is read-only, so pushes would fail. Never share the private key.
4. **Test:**
   ```bash
   ssh -T git@ssh.bitbucket.org
   ```
   Atlassian's documentation says the answer looks like `authenticated via ssh key. You can use git to connect to Bitbucket. Shell access is disabled`. Atlassian's current instructions and this project's live test both use the host **`ssh.bitbucket.org`**, with the remote form `git@ssh.bitbucket.org:<workspace>/<repo>.git`. ESSPI also recognises the older `git@bitbucket.org:...` form and treats both as `bitbucket.org`. To see which key is offered: `ssh -vT git@ssh.bitbucket.org`.
5. **Check repository access** and point the remote at SSH (ESSPI never edits remotes; you do):
   ```bash
   git ls-remote git@ssh.bitbucket.org:<workspace>/<repo>.git HEAD
   git remote -v
   git remote set-url origin git@ssh.bitbucket.org:<workspace>/<repo>.git
   git fetch origin
   ```
6. **Clone with SSH** (a new copy): `git clone git@ssh.bitbucket.org:<workspace>/<repo>.git`.
7. **Pin the key to Bitbucket** when you have several keys (`~/.ssh/config`, [`SSH-SETUP.md`](SSH-SETUP.md) A5):
   ```text
   Host ssh.bitbucket.org bitbucket.org
     User git
     IdentityFile ~/.ssh/<key-name>
     IdentitiesOnly yes
     AddKeysToAgent yes
   ```
8. **Safe write test** (only in a throwaway or test repository): push a new scratch branch and delete it again. Never test on a protected branch.

**Existing credentials.** If `ssh -T git@ssh.bitbucket.org` already authenticates and `git ls-remote` lists the repository, SSH is done; do not create another key.

**SSH and the API token are separate.** An SSH key lets `git` fetch and push; it does **not** authenticate ESSPI's pull-request, CI-status and comment requests. Those use the Bitbucket API token of the next section. An API token does not give Git access either. ESSPI needs both.

## 1. Create a token (least privilege)
Bitbucket's *pull request write* permission can also merge at the API level, so give ESSPI a token that is limited to **one repository** wherever you can.

**What was actually tested (live, Beta.12 candidate, free Bitbucket Cloud plan):** a **scoped Atlassian API token** (Atlassian account > Security > API tokens > *Create API token with scopes*, app Bitbucket) with FOUR scopes, `read:repository:bitbucket`, `read:pullrequest:bitbucket`, `write:repository:bitbucket` and `write:pullrequest:bitbucket`. It was recorded in `credentials.json` as an entry of type `repository-access-token`, and every ESSPI request with it succeeded. That means:
- **Not verified:** that repository access tokens exist on your plan (they did not appear in the repository's settings on the test account), that their permissions are the ones named in option A, that the documented email + Basic form (`user-api-token`) works live, and that the three scopes in option B are **enough** (the tested token also had `write:repository`; ESSPI does not need it, but the smaller set was not run).
- ESSPI never checks what a token may do; a missing permission shows up as a refused request, and publishing is the first real write test.

**Option A: repository access token** (limited to one repository, so it is the narrowest choice if your plan offers it; *unverified, see above*). Bitbucket > repository > Repository settings > Access tokens > Create. Intended permissions: **Repositories: Read**, **Pull requests: Read** and **Write**. Nothing else. Whether your plan offers repository access tokens is not something ESSPI can check; if the menu is missing, use option B.

**Option B: scoped user API token** (works on a free Bitbucket Cloud account; the kind the live test used). Atlassian account > Security > API tokens > *Create API token with scopes*, app **Bitbucket**, scopes: `read:repository:bitbucket`, `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket` (the intended minimum; the live test ran with `write:repository:bitbucket` as well). The documented form for this token is type `user-api-token` with your **Atlassian account email** (Basic authentication); ESSPI does this for you. The token acts as you, with access to every repository you can reach, so keep the scopes as narrow as you can. Give it a short expiry and revoke it from your Atlassian account page when you are done, and leave your other tokens alone.

Do not select admin, delete, webhook or pipeline-write scopes, and avoid `write:repository:bitbucket` unless you find ESSPI needs it (the live test did not isolate that).

## 2. Create the credential file yourself
ESSPI never creates, edits or prints credentials, and refuses a file other users can read.

Location: `~/.config/esspi-ai-dev/credentials.json` (Linux, macOS; `$XDG_CONFIG_HOME` is honoured) or `%APPDATA%\esspi-ai-dev\credentials.json` (Windows). `esspi credentials check` prints the exact path.

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/<workspace>/<repo>": { "type": "repository-access-token", "token": "<paste the token>" }
  }
}
```
or, for a user API token (you may key it by `bitbucket.org` or `bitbucket.org/<workspace>` to cover several repositories; the most specific key wins):
```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org": { "type": "user-api-token", "email": "<your Atlassian account email>", "token": "<paste the token>" }
  }
}
```
Tokens must be one printable string with no spaces (8-4096 characters).

**Lock it down** (ESSPI checks this every time and refuses to use an unsafe file):
- Linux / macOS / WSL: `mkdir -p ~/.config/esspi-ai-dev && chmod 700 ~/.config/esspi-ai-dev && chmod 600 ~/.config/esspi-ai-dev/credentials.json`
- Windows (PowerShell): `icacls "$env:APPDATA\esspi-ai-dev\credentials.json" /inheritance:r /grant:r "$($env:USERNAME):(R,W)"`

Do not paste a token into the chat, a command line, a repository file or an environment variable you export in a shared shell.

**Environment fallback** (less safe, because every process started from that shell inherits it): `ESSPI_BITBUCKET_ACCESS_TOKEN`, or `ESSPI_BITBUCKET_EMAIL` plus `ESSPI_BITBUCKET_API_TOKEN`. ESSPI removes these from the environment of everything it starts (git, the headless conflict worker, the HTTP helper), and the guard refuses agent commands that name them, but a variable you exported yourself is still visible to your own shell. The file wins when both exist.

## 3. Check it, then run setup
```
esspi credentials check          # read-only: path, permissions, which entry matches this repository; never prints a token
/esspi-ai-dev:setup              # read-only discovery first; shows hosting, credential, repository and pull-request read checks
```
Write permission cannot be proven without writing, so the **first publish** is the real test; it only happens after your PR Creation Approval.

## Which remote ESSPI uses
- ESSPI uses ONE remote for everything: setup, `esspi credentials check`, monitoring, sync and publishing. Order: `--remote <name>` (on `credentials check` and `setup-check`), the remote the repository is already connected with, `config.json` `"remote": "<name>"`, `origin`, then the only remote there is. If there are several remotes and none of those applies, ESSPI says so and does not guess.
- GitHub and Bitbucket remotes can coexist (for example `origin` on GitHub and `bitbucket` on Bitbucket). Pick one with `"remote": "bitbucket"` in `config.json`, or with `--remote bitbucket` for a one-off check.
- **If the remote is re-pointed** (for example you move this repository from GitHub to Bitbucket and change the URL of `origin`), ESSPI notices within one monitor cycle and **changes nothing by itself**: no push, no pull request, no new team and no new setup until you revalidate. Pull requests that already exist keep being read from the repository they belong to, and tasks keep the repository they were created for (their approvals, history and state are untouched). Revalidate with `/esspi-ai-dev:setup` (`setup-check --apply`): it checks the new host read-only (supported provider, credential, repository and pull-request read access) and only then switches. If a check fails, ESSPI stays connected to the old repository and says why.
- After a switch, a task of the **old** repository is never published to the new one (`TASK_HOSTING_MISMATCH`): finish it before moving, or cancel it (its branch and work are kept) and start it again. The PR Creation Approval covers the repository, so it never carries over.

## Setup on a Bitbucket repository
- AI Blueprint's `/ci` generates **GitHub Actions only**, so for Bitbucket ESSPI uses its own **Bitbucket CI skill** (the counterpart of `/ci`, read by the Setup Agent from the setup brief). It reuses the Verify command the project already has, or defines one.
- **CI is proposed whenever it is missing, even when a Verify command already exists** (`scope.verify: "pipelines"`): the proposal is a `bitbucket-pipelines.yml` that runs that same Verify command, inside the ONE setup pull request, after your typed approval. It is optional: if you decline or ignore it, the project is still READY (with a warning), teams can start, and the proposal is simply offered again next time. The same rule applies to GitHub (Blueprint's `/ci` adds a workflow).
- An existing `bitbucket-pipelines.yml` is **never** modified, reformatted or deleted; the engine refuses a setup that touches it. A proposed pipeline must use a pinned image and no paid, deploying, manual, scheduled or self-hosted options and no secrets, or setup refuses it. A CI-only setup also refuses to change the Verify line in `AGENTS.md`.
- ESSPI never enables Pipelines, changes repository settings or variables, or requires a green build before merge; those are your choices in Bitbucket. CI shows as **unknown** until a pipeline actually reports. ESSPI never adds `.github/workflows` to a Bitbucket repository.

## CI and review status in the monitor
CI comes from the commit statuses of the PR head: no status is shown as **unknown** (never as passing), a failed or stopped build is failing, in-progress is pending, and all successful is passing. A re-run on the same commit is noticed within `ciRefreshSeconds` (default 60). ESSPI does not evaluate Bitbucket's branch restrictions or required approvals; Bitbucket enforces them when a human merges. Mergeability is not polled; ESSPI's local conflict simulation covers it.

## Request budget (Bitbucket rate limits)
Bitbucket Cloud limits the authenticated user, roughly 1,000 API requests per rolling hour for repository endpoints. The default `rateBudgetPerHour` is **800** (headroom for other tools using the same account). The budget counts every request: pages, retries, CI reads, comments and PR creation, and is **shared by every ESSPI repository on this machine that uses the same credential**. `git fetch` (15 s) and local conflict detection are never slowed. The PR schedule stays 15 s until about 80% of the budget is used, then stretches gradually (up to 10x) and **pauses** at the budget; `esspi monitor status` and the Live Workflow Monitor's "Awaiting Merge" line show the adjusted interval. One batch read serves all PRs due in a cycle, and CI is read only when it can have changed.

**Reserve for you.** Scheduled PR reads are paced against the budget minus a reserve (10%, at least 1 and at most 50; **50 of the default 800**). The percentages above are of that scheduled share, so scheduled reads pause with the reserve still unspent. Approved publishing (push, pull request, comments) and a manual `esspi monitor` / `pr-status` check are never paced and draw on the reserve. The reserve is shown next to the adjusted interval.

**HTTP 429.** ESSPI remembers a 429 per credential and honours `Retry-After` (60 s when none is given, never more than an hour): the monitor, publishing and comments send **no request** until it ends, so nothing makes the penalty longer. A check you ask for yourself makes one attempt and reports what Bitbucket says (never "clean"); a new 429 only extends the pause. If it happens during publishing, nothing is lost: the approval and the pushed branch stay, the message says how long to wait, and publishing again continues.

**No duplicates on retry.** Publishing looks the pull request up by its branch before it creates one, so a retry after any failure adopts an existing pull request. If the answer to the create request is lost (timeout, 5xx), ESSPI says the pull request MAY exist; do not create it by hand, just publish again. A comment carries a hidden marker and is posted once however often it is retried.

Settings (developer-only `config.json`, `esspi paths` shows where): `rateBudgetPerHour`, `prPollSeconds`, `ciRefreshSeconds`, `pollIntervalSeconds`; `provider` / `providerHosts` to name a company host explicitly, for example `{"providerHosts": {"git.corp.example.com": "bitbucket-cloud"}}` (ESSPI never guesses a host that merely looks like Bitbucket).

## Installing and updating the plugin from a Bitbucket marketplace
The plugin's hosting is independent of the Git provider your projects use. ESSPI AI-Dev itself is distributed from Bitbucket Cloud (`eye-clinic-practice-env/esspi-ai-dev`, copied from GitHub on 15 December 2026 with all commits and tags unchanged; Beta.12 is `9c970bd`). Install, once per developer (SSH, with your own key registered in Bitbucket Personal settings):
```
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
```
Update whenever a new version is published:
```
claude plugin marketplace update esspi-marketplace
claude plugin update esspi-ai-dev@esspi-marketplace
```
The HTTPS form `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git` also works; a private repository then needs a credential helper. A developer who installed from GitHub first runs `claude plugin marketplace remove esspi-marketplace`, because both sources share the marketplace name. Claude Code uses your own Git credentials for a private marketplace. Whether its background auto-update works for a private Bitbucket marketplace is **not confirmed**, so update manually with the two commands above until verified.

**Verified:** SSH install (by the maintainer); HTTPS install, marketplace update and plugin update in an isolated Claude configuration; the full test suite and strict validation on a clean Bitbucket clone. **Not yet observed by this project:** an end-to-end upgrade across several versions over Bitbucket from a different developer's machine.

### Marketplace update troubleshooting (the ESSPI marketplace is a Bitbucket SSH remote)
Symptom: `claude plugin marketplace update esspi-marketplace` fails ("could not read from remote repository", "Permission denied (publickey)", or it appears to do nothing) although the release exists. The cause is almost always that Claude Code's `git` process cannot reach your SSH key or agent. Work through these in **your own terminal**, from the terminal you start Claude Code in:

1. **Identify the configured source** (nothing is changed by this):
   ```bash
   claude plugin marketplace list
   ```
   The entry `esspi-marketplace` shows its source, for example `Git (git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git)`. A marketplace added from GitHub shows `GitHub (warren-equinan/esspi-ai-dev)`. **Pushing a release to GitHub does not update a marketplace that is configured to use Bitbucket (and the reverse).** ESSPI never changes your marketplace source silently; to switch, you run `claude plugin marketplace remove esspi-marketplace` and add the other source yourself (both use the same name).
2. **Check SSH from your terminal:** `ssh -T git@ssh.bitbucket.org`. If it fails, fix the key or agent first ([`SSH-SETUP.md`](SSH-SETUP.md) section C: `ssh-add -l` must list your key in this terminal).
3. **Verify the repository and the release exist** at the remote Claude Code uses, without cloning:
   ```bash
   git ls-remote --tags git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git "v0.1.0-beta.14"
   git ls-remote git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git HEAD
   ```
   The tag must be listed, and its commit must be the one the release notes name. If the tag is missing here but present on GitHub, the Bitbucket copy has not been updated yet (the maintainer pushes both by hand).
4. **Refresh and update:**
   ```bash
   claude plugin marketplace update esspi-marketplace
   claude plugin update esspi-ai-dev@esspi-marketplace
   claude plugin list
   ```
   `claude plugin list` shows the installed version; it should read `0.1.0-beta.14`. Claude Code applies the update after a **restart**: quit every running Claude Code session (close any active team's session at a safe checkpoint first) and start it again.
5. **Still failing?** Run `git ls-remote <source URL> HEAD` in the same terminal: if that fails, the problem is SSH, not Claude Code or ESSPI. If it works in your terminal but not from Claude Code, Claude Code was started without your agent: quit it, load the key (`ssh-add <key>`) and start `claude` from that terminal. As a last resort, the HTTPS source (`https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git`, with a credential helper) is an alternative you configure yourself.

### Updating from Beta.13 to Beta.14
Update as above. State (`~/.esspi-ai-dev/`) is kept and Beta.13 tasks, approvals and history continue to work; ticket data (schema 2) is created only when you start your first ticket. See the README, "Updating from Beta.13". Roll back by installing the `v0.1.0-beta.13` tag: a repository that already contains an active ticket cannot be operated by a Beta.13 plugin (it refuses with a clear message), so finish or cancel tickets first.

## Verification status of Beta.12 on Bitbucket Cloud
Details and the dated record are in `docs/BITBUCKET-LIVE-TEST.md` (results section). Read this before relying on a feature.

**Live-tested** (real Bitbucket Cloud free plan, one private sandbox repository, one developer, human approvals typed at every gate): hosting detection and the setup PR; a task from plan to PR with no branch or PR before PR Creation Approval; merge-commit and squash merges, and a declined PR (never completes the task); CI states from a real Pipelines run, including a re-run on the same commit; a conflict merged into `main` while a PR was open, resolved through Revision Approval, re-verification and a fresh PR Creation Approval (one regular push, one comment, nothing merged); a missing credential file and a credential file readable by others (refused with the fix, recovery without restart); an agent asked to merge by curl and to print the token (both refused, the token is in none of ESSPI's state, transcripts or the sandbox); about 75 API requests an hour in normal use.

**Offline-tested only** (fake Bitbucket API and fake clock, not proven against the real service): API pace stretching and pausing (`rateBudgetPerHour`), the request reserve, HTTP 429 and `Retry-After`, batch pull-request reads for several teams, a server-side 401 on a revoked token (the monitor was idle when the token was revoked, so no request was made; the missing-file and loose-permission paths use the same unknown / backoff / recovery route and were live-tested), `conflicts.dispatch: headless`, interrupting `/complete` and recovering, remote re-pointing and remote selection with two hosts.

**Unverified**: repository access tokens and their permissions; the email + Basic (`user-api-token`) form against the real API; the minimum set of scopes; whether the pull-request list returns `participants`; the `X-OAuth-Scopes` header; whether Bitbucket refuses a second open PR for the same branches; whether a new PR is listed by branch immediately after creation; whether a token with only the three documented scopes is refused outside the allow-list; whether the abbreviated 12-character hash works for `/commit/{hash}/statuses` (CI reads worked, the exact form was not isolated).

**Known limitations**: Bitbucket Data Center / Server is refused, not implemented. Bitbucket renders ESSPI's hidden comment marker as visible text (it still works as the "already posted" check). The monitor reads pull requests only for active tasks, so after the last PR is merged it makes no API calls until a new task starts.
