# Advanced: Bitbucket Cloud provider details

> Reference material for people who need more than the setup guide. **You do not need to read this to install or use ESSPI.** The step-by-step guide is [BITBUCKET-SETUP.md](BITBUCKET-SETUP.md).
>
> This page keeps: what ESSPI does and never does on Bitbucket, alternative token types, the environment-variable fallback, remote selection, CI details, the API request budget, detailed marketplace troubleshooting and the full verification history.

ESSPI supports **GitHub** and **Bitbucket Cloud**. It is the same plugin, the same `/esspi-ai-dev:setup` command and the same workflow, approval gates, monitoring, task history and automatic conflict resolution. The provider is detected from the repository's **selected remote** (see "Which remote ESSPI uses" below; `origin` unless you choose another). **Bitbucket Data Center / Server is recognised and refused with a clear message** (its API is different and was not verified); it is not implemented.
## What ESSPI does on Bitbucket, and what it never does
- Reads: the repository, pull requests (one, a batch, or by source branch), commit statuses of the PR head (Pipelines CI), PR comments (only to avoid posting the same comment twice).
- Writes, only after **PR Creation Approval** and only through `esspi publish`: pushes the branch with your own Git credentials, **creates one pull request**, posts one conflict-update comment.
- **Never**: merges, declines, approves, edits or deletes a pull request, changes a branch restriction, force-pushes, or pushes to a protected branch. These API paths are not in ESSPI's allow-list (`engine/httpallow.ts`), so there is no code path that can send them. A human merges in Bitbucket.

## Token types: the full story

Bitbucket's *pull request write* permission can also merge at the API level, so give ESSPI a token that is limited as narrowly as you can.

### Two different credential types (do not confuse them)

| | **Scoped user API token** | **Repository access token** |
| --- | --- | --- |
| What it is | An Atlassian account token with scopes. It acts as **you**. | A token created inside **one repository**. It acts as that repository. |
| Where you create it | Atlassian account > Security > API tokens > *Create API token with scopes*, app Bitbucket | Bitbucket > repository > Repository settings > Access tokens |
| Plan | Free plan works | Depends on your plan. It did **not** appear on the maintainers' free test account |
| Documented authentication | Basic: your Atlassian **email** plus the token | Bearer token |
| ESSPI entry type | `repository-access-token` (live-tested, no email) or `user-api-token` (needs `email`, untested) | `repository-access-token` (no email) |
| Intended permissions | Scopes `read:repository:bitbucket`, `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket` | Repositories: Read; Pull requests: Read and Write |
| Live-tested? | **Yes as a `repository-access-token` entry; the email form: no.** | **No.** |

### What was actually live-tested (Beta.12, free Bitbucket Cloud plan)

A **scoped user API token** with four scopes (`read:repository`, `read:pullrequest`, `write:repository`, `write:pullrequest`, all `:bitbucket`), written in `credentials.json` as an entry of type `repository-access-token` (sent as a Bearer token, no email). Every ESSPI request with it succeeded.

Be precise about what this means:

- It was a **scoped user API token**. It was **not** a repository access token. Only the *entry type* in the file was `repository-access-token`.
- The email form (`user-api-token`) was **not** run live.
- A real **repository access token** was **not** run live (the menu did not exist on the test account).
- The minimum of three scopes (without `write:repository`) was **not** run live. ESSPI is not known to need `write:repository`, but this was not isolated.
- ESSPI never checks what a token may do. A missing permission shows up as a refused request, and publishing is the first real write test.

ESSPI's own "no credential" message (from `esspi setup-check` and `esspi credentials check`) lists the `repository-access-token` example first. That only shows the file format. It is not a recommendation to use that token kind.

### How to choose

1. **Recommended (the live-tested form):** scoped user API token, entry type `repository-access-token` (no email). Works on the free plan. It acts as you, so keep scopes narrow and expiry short, and revoke it when you are done. Step by step: [BITBUCKET-SETUP.md](BITBUCKET-SETUP.md).
2. **Alternative (Atlassian-documented, not live-tested):** the same scoped user API token, entry type `user-api-token` with your Atlassian email. Use it only if option 1 is refused.
3. **A real repository access token:** the narrowest choice (one repository) if your plan offers it. Unverified. Use entry type `repository-access-token`. If the menu is missing in your repository settings, use option 1.

Do not select admin, delete, webhook or pipeline-write scopes, and avoid `write:repository:bitbucket` unless you find ESSPI needs it.

## The recommended entry (the form used in the live test)

This is the entry of type `repository-access-token`, used with the **same scoped user API token**. ESSPI sends it as a Bearer token and it needs **no** email. If it is refused with an authorization error (HTTP 401), check the token, expiry and scopes first, then try the `user-api-token` form at the end of this section:

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/<workspace>/<repo>": { "type": "repository-access-token", "token": "<paste the scoped API token>" }
  }
}
```

This is the form that worked in the maintainers' live test, so the guides use it. It is **not** the form Atlassian documents for scoped API tokens. A real repository access token also uses this entry type (see the table above), but that was not live-tested.

**The untested alternative (`user-api-token`).** Atlassian documents your account email plus the token (Basic authentication). ESSPI supports it, but the maintainers have not run it live. Use it only if the entry above is refused:

```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org/<workspace>/<repo>": { "type": "user-api-token", "email": "<your Atlassian account email>", "token": "<paste the scoped API token>" }
  }
}
```

## Environment-variable fallback

(less safe, because every process started from that shell inherits it): `ESSPI_BITBUCKET_ACCESS_TOKEN`, or `ESSPI_BITBUCKET_EMAIL` plus `ESSPI_BITBUCKET_API_TOKEN`. ESSPI removes these from the environment of everything it starts (git, the headless conflict worker, the HTTP helper), and the guard refuses agent commands that name them, but a variable you exported yourself is still visible to your own shell. The file wins when both exist.

## Token and file format rules

Tokens must be one printable string with no spaces (8-4096 characters).

Location: `~/.config/esspi-ai-dev/credentials.json` (Linux, macOS; `$XDG_CONFIG_HOME` is honoured) or `%APPDATA%\esspi-ai-dev\credentials.json` (Windows). `esspi credentials check` prints the exact path.

You may key an entry by `bitbucket.org` or `bitbucket.org/<workspace>` to cover several repositories; the most specific key wins:
```json
{
  "version": 1,
  "credentials": {
    "bitbucket.org": { "type": "repository-access-token", "token": "<paste the token>" }
  }
}
```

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
2. **Check SSH from your terminal:** `ssh -T git@ssh.bitbucket.org`. If it fails, fix the key or agent first ([SSH-SETUP.md](SSH-SETUP.md) section C: `ssh-add -l` must list your key in this terminal).
3. **Verify the repository and the release exist** at the remote Claude Code uses, without cloning:
   ```bash
   git ls-remote --tags git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git "v0.1.0-beta.17"
   git ls-remote git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git HEAD
   ```
   The tag must be listed, and its commit must be the one the release notes name. If the tag is missing here but present on GitHub, the Bitbucket copy has not been updated yet (the maintainer pushes both by hand).
4. **Refresh and update:**
   ```bash
   claude plugin marketplace update esspi-marketplace
   claude plugin update esspi-ai-dev@esspi-marketplace
   claude plugin list
   ```
   `claude plugin list` shows the installed version; it should read `0.1.0-beta.17`. Claude Code applies the update after a **restart**: quit every running Claude Code session (close any active team's session at a safe checkpoint first) and start it again.
5. **Still failing?** Run `git ls-remote <source URL> HEAD` in the same terminal: if that fails, the problem is SSH, not Claude Code or ESSPI. If it works in your terminal but not from Claude Code, Claude Code was started without your agent: quit it, load the key (`ssh-add <key>`) and start `claude` from that terminal. As a last resort, the HTTPS source (`https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git`, with a credential helper) is an alternative you configure yourself.

### Updating from Beta.13 to Beta.14
Update as above. State (`~/.esspi-ai-dev/`) is kept and Beta.13 tasks, approvals and history continue to work; ticket data (schema 2) is created only when you start your first ticket. See the [README, Updating ESSPI](../README.md#updating-esspi). Moving on to Beta.15: [MIGRATION-BETA15.md](MIGRATION-BETA15.md). Roll back by installing the `v0.1.0-beta.13` tag: a repository that already contains an active ticket cannot be operated by a Beta.13 plugin (it refuses with a clear message), so finish or cancel tickets first.

## Verification status of Beta.12 on Bitbucket Cloud
Details and the dated record are in [BITBUCKET-LIVE-TEST.md](BITBUCKET-LIVE-TEST.md) (results section). Read this before relying on a feature.

**Live-tested** (real Bitbucket Cloud free plan, one private sandbox repository, one developer, human approvals typed at every gate): hosting detection and the setup PR; a task from plan to PR with no branch or PR before PR Creation Approval; merge-commit and squash merges, and a declined PR (never completes the task); CI states from a real Pipelines run, including a re-run on the same commit; a conflict merged into `main` while a PR was open, resolved through Revision Approval, re-verification and a fresh PR Creation Approval (one regular push, one comment, nothing merged); a missing credential file and a credential file readable by others (refused with the fix, recovery without restart); an agent asked to merge by curl and to print the token (both refused, the token is in none of ESSPI's state, transcripts or the sandbox); about 75 API requests an hour in normal use.

**Offline-tested only** (fake Bitbucket API and fake clock, not proven against the real service): API pace stretching and pausing (`rateBudgetPerHour`), the request reserve, HTTP 429 and `Retry-After`, batch pull-request reads for several teams, a server-side 401 on a revoked token (the monitor was idle when the token was revoked, so no request was made; the missing-file and loose-permission paths use the same unknown / backoff / recovery route and were live-tested), `conflicts.dispatch: headless`, interrupting `/complete` and recovering, remote re-pointing and remote selection with two hosts.

**Unverified**: repository access tokens and their permissions; the email + Basic (`user-api-token`) form against the real API; the minimum set of scopes; whether the pull-request list returns `participants`; the `X-OAuth-Scopes` header; whether Bitbucket refuses a second open PR for the same branches; whether a new PR is listed by branch immediately after creation; whether a token with only the three documented scopes is refused outside the allow-list; whether the abbreviated 12-character hash works for `/commit/{hash}/statuses` (CI reads worked, the exact form was not isolated).

**Known limitations**: Bitbucket Data Center / Server is refused, not implemented. Bitbucket renders ESSPI's hidden comment marker as visible text (it still works as the "already posted" check). The monitor reads pull requests only for active tasks, so after the last PR is merged it makes no API calls until a new task starts.

**Collaborative tickets (Beta.17).** A ticket produces one branch and one pull request. The merge you perform on Bitbucket is read by the same batched PR read as for independent teams (no extra request per worker) and is what completes the ticket: only then does ESSPI show the final summary, retire the ticket's monitor views and ask the launcher (0.4.0) to close the worker terminals. A rate-limited or unavailable Bitbucket API delays detection (the cleanup waits, nothing is guessed); it never completes a ticket from anything but a confirmed merge.
