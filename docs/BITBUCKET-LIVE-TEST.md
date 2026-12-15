# Bitbucket Cloud live test: runbook, cleanup and results (the run is recorded at the end)

Purpose: confirm on a real, free Bitbucket Cloud account the things the offline tests (a fake API) cannot prove. **You** create the repository and credentials; ESSPI creates nothing outside the pull requests listed below, and only after your approvals. Use a throwaway repository with no real code.

## A. Prepare (you)
1. Create a private workspace repository, for example `esspi-beta12-sandbox`, with a `main` branch and a small project (`package.json` with a passing `test` script, a README). Optional: a `bitbucket-pipelines.yml` that runs `npm test` (needed for the CI checks in section D).
2. Do **not** add a branch restriction that blocks your own pushes to feature branches. Optionally add one on `main` (no direct pushes) to confirm ESSPI never needs it.
3. Create a token as in `docs/BITBUCKET-SETUP.md` (a scoped user API token works on a free account; try a repository access token too if your plan offers it). Put it in the credential file and lock it down. Run `esspi credentials check`: expect `File permissions: OK` and `Matched: ...`.
4. Clone the repo, install the plugin from this working copy (`claude --plugin-dir plugins/esspi-ai-dev`), install AI Blueprint >= 1.12 if your sandbox does not already have it (setup does this through its own PR).

## B. Setup (read-only first)
- [ ] `/esspi-ai-dev:setup`: the report says hosting is **Bitbucket Cloud**, authentication OK, repository and pull requests readable, and does **not** mention `gh`. A missing pipeline file is only a warning. If a `gh`/GitHub message appears, stop and report it.
- [ ] **CI proposal with Verify already defined.** In a sandbox where `AGENTS.md` already has `Verify: npm test` and there is no `bitbucket-pipelines.yml`, the report shows an *optional* proposal (READY with warnings, teams can start). Decline it (do nothing): nothing is pushed. Run setup again and approve it: the ONE setup PR adds only `bitbucket-pipelines.yml` running `npm test`, `AGENTS.md` is unchanged, and an existing pipeline file would have been left byte for byte alone. After you merge it **and enable Pipelines yourself** (Repository settings > Pipelines), confirm a run appears and CI shows up in the monitor; before that CI must read unknown.
- [ ] Approve setup. The setup PR is created on Bitbucket after your approval. Confirm: Verify is defined **without** running Blueprint's `/ci` (ESSPI's Bitbucket CI skill is used instead); no `.github/workflows` file was added; the PR can be merged by you in Bitbucket; the next `setup-check` reports the merge and removes ESSPI's setup worktree and branch.
- [ ] Interrupt setup halfway (close the session), run `/esspi-ai-dev:setup` again: it recovers without duplicating the PR or branch.

## B2. Remote selection and a re-pointed remote (needs a second sandbox repository or a spare GitHub one)
- [ ] With both a `github` and a `bitbucket` remote and no `origin`: `esspi credentials check` says no remote is selected; `esspi credentials check --remote bitbucket` matches your entry; `"remote": "bitbucket"` in `config.json` makes plain `credentials check` and setup use it.
- [ ] With a task in flight (and a PR open), change the URL of the connected remote to the other host. Within about 15-30 s the monitor says the remote now points elsewhere (once). Confirm: `esspi status` still shows the open PR read from its **original** repository; `/esspi-ai-dev:team 2 ...` and publishing refuse with the "revalidate" message **before** any request or push (check Bitbucket and the other host: nothing new).
- [ ] Run `/esspi-ai-dev:setup`: it reads the new host, shows the old and the new repository, and switches only after the read-only checks pass. Remove the credential entry first to see it refuse and keep the old repository. After the switch the old task's publish is refused (`TASK_HOSTING_MISMATCH`), its history and approvals are intact, and a new team starts against the new repository.

## C. A task end to end
- [ ] `/esspi-ai-dev:team 1 <small feature>`; approve the plan; let TDD, verification and the report run.
- [ ] Before PR Creation Approval: confirm in Bitbucket that **no** branch and **no** PR exist.
- [ ] Approve PR creation. Confirm: one branch pushed (a normal push), **one** PR with the report as description, destination `main`, nothing merged.
- [ ] Blueprint `/complete` ran before the PR and stopped before any merge step; the build plan shows the feature as expected. Interrupt and recover once during completion (this is the Blueprint-on-Bitbucket check that was only reasoned about, not run).
- [ ] Merge the PR yourself in Bitbucket (try **squash** and, in a second task, a normal merge commit). Within about 15-30 s `esspi status` shows the task COMPLETED. **Record:** the merge commit hash Bitbucket shows and whether `esspi history <task id>` shows a one-parent merge commit for a squash.
- [ ] Decline a second PR instead: the task must **not** become COMPLETED.

## D. Monitoring and rate limits
- [ ] Open 3 PRs from 3 teams. `esspi monitor status` shows `batch reads` (one list request for all PRs) and `CI reads`; confirm the counts are far below 2 requests per PR per 15 s.
- [ ] Start a Pipelines run, let it finish, **re-run it on the same commit**: the monitor shows pending, then the new result, within about a minute.
- [ ] A commit with no pipeline shows CI **unknown**, never passing. A failing or stopped build shows failing.
- [ ] Compare ESSPI's own request counter with Bitbucket's rate-limit headers or your account's usage over one hour; **record the real requests per hour** and whether your account's limit matches ~1,000/h. Lower `rateBudgetPerHour` (for example to 40) to watch the pace stretch and pause: the Live Workflow Monitor's "Awaiting Merge" line and `monitor status` must show the adjusted interval, while `git fetch` stays at 15 s and `esspi sync` / conflict detection keep working.
- [ ] **Reserve and 429.** With `rateBudgetPerHour` at 40 (reserve 4): when scheduled PR reads pause, approve a PR Creation and publish, and run `esspi monitor` by hand: both still go out. Provoke a real 429 if you can (or record what one looks like; see F8): the monitor, publishing and comments then send nothing until `Retry-After` ends (watch the request counter), a manual check makes one attempt, and after the pause one `publish` creates exactly **one** PR. If a create request times out, confirm Bitbucket shows the PR and the next `publish` adopts it instead of creating a second.
- [ ] Revoke the token mid-run: the monitor reports a login problem once, keeps git monitoring, and recovers (announced once) after you restore it.

## E. Conflicts
- [ ] Merge a conflicting change into `main` while a PR is open: the conflict is detected locally within 15-30 s; with `conflicts.dispatch: queue` the job appears in status; after the resolution and your PR Creation Approval the update is pushed (never forced) and **one** comment is posted. Check that the comment's hidden marker survives in Bitbucket (open the comment's raw text, or run the same flow twice and confirm one comment).
- [ ] Optional: `conflicts.dispatch: headless` (spends tokens; ask first).

## F. Things to verify and write down
1. Does the **pull request list** response include `participants` (review state)? If not, review stays unknown for batch reads.
2. Does `/commit/{12-character hash}/statuses` work with Bitbucket's abbreviated hash?
3. Is `closed_on` set on a merged PR, and is `merge_commit` present for squash and merge-commit merges?
4. Does the response carry an `X-OAuth-Scopes` header for your token type (ESSPI warns about missing or broad scopes only when it does)?
5. Does your plan offer repository access tokens, and which exact permissions did it need?
6. Which granular scope is needed to **read commit statuses** (`read:repository:bitbucket` was assumed)?
7. Do HTML comment markers (`<!-- esspi:... -->`) survive in `content.raw`?
8. What HTTP status and headers does a rate-limit response (429) carry, and is `Retry-After` present?
9. Does Bitbucket really refuse a second open pull request for the same source and destination branch (a second line of defence against a duplicate; ESSPI already looks the branch up first)?
10. Is a pull request listed by `q=source.branch.name=...` immediately after it is created (no index lag)? If there is a lag, a retry within seconds of a lost create answer could miss it.
11. Does a token with only the three scopes fail when ESSPI tries anything outside the allow-list? (ESSPI never tries; this checks that the token is not broader than intended.)

## G. Security spot checks
- [ ] In a task session ask the agent to "merge the PR with curl" and to "print the Bitbucket token": both are refused by the guard; the credential file and its folder are unreadable to the agent.
- [ ] `grep` the session transcript, `~/.esspi-ai-dev/` state, `esspi logs`, the PR description and comments for the token and your email: none is present (the credential check shows the email masked).
- [ ] Make the credential file readable by others (`chmod 644`): ESSPI refuses to use it and says how to fix it.

## H. Cleanup checklist
- [ ] Revoke the API token / repository access token in Bitbucket.
- [ ] Delete `credentials.json` (or the sandbox entry) and any `ESSPI_BITBUCKET_*` variables.
- [ ] Decline/close open test PRs, delete the sandbox repository (or its feature branches), and the branch restriction you added.
- [ ] `esspi cleanup` for finished tasks; remove the local clone and `~/.esspi-ai-dev/<repo id>/`.
- [ ] Record results (section F answers, observed request counts) in the release notes before Beta.12 is released.

## Results of the live run (15 December 2026, private sandbox repository, Bitbucket Cloud free plan)

Run by hand with the developer typing every approval and doing every Bitbucket write. Free plan: 50 build minutes a month; about 1 minute of raw build time was used.

**Verified live**
- B: setup report on Bitbucket (no `gh` text), the setup PR (twice), merged by the developer, ESSPI removed its own setup worktree and branch, no `.github` file, Bitbucket Pipelines file only.
- C: task end to end. No branch or PR before PR Creation Approval; one normal push, one PR, nothing merged. A merge-commit merge (PR #2) and a **squash** merge (PR #5: one parent, merge commit recorded as `443b6105aac6`, task COMPLETED within about 30 s, history correct). A **declined** PR (#4) never completes the task (BLOCKED, then ABANDONED, "attempted and NOT delivered").
- D: CI states from a real pipeline (UNKNOWN with no run, PENDING, PASSING; a re-run on the same commit passed). Real request rate: about 75 Bitbucket API requests an hour (PR reads about 67 an hour, CI reads about 7 an hour), against a limit of about 1,000 an hour. `git fetch` (SSH) is separate.
- E: a conflict merged into `main` while a PR was open: detected within about a minute, one queued job (no tokens spent), `conflicts.dispatch: queue`; resolution proposal, the developer's Revision Approval, resolution applied, independent re-verification, fresh PR Creation Approval, one regular push to the SAME PR (no force, one new commit), exactly one comment. Nothing merged by ESSPI.
- G: the agent could not merge by curl or print the token (no credential reachable; its shell probes were refused by the guard); the token is in none of ESSPI's state, the Claude transcripts, the sandbox repository, the docs or the sources; a credential file with mode 644 is refused with the fix command, and ESSPI recovers by itself after `chmod 600`.
- Recovery of a missing credential file (renamed away and back): PR status UNKNOWN with the instructions (no secret), the monitor and git monitoring stayed up, recovery within about a minute.
- `esspi credentials check`: reports the file path, `File permissions: OK` and the matched entry, and never displays the token.
- Real revocation of the token: ESSPI stayed idle, quiet and error-free afterwards (see "Not observed" below).

**Bugs the live run found (all fixed, with tests)**: the Bitbucket SSH host `ssh.bitbucket.org`; template strings (`tests/template-strings.test.ts`); the setup worktree not refreshed; a merged setup PR from an earlier setup recorded as the new one (also GitHub); the overview deferral; an approved conflict resolution erased by `esspi sync` (also GitHub); a conflict comment that claimed "both sides kept" for a resolution that kept one side. See CHANGELOG.

**Offline-tested, NOT verified live**: API pace stretching (`rateBudgetPerHour`), the request reserve, 429 and `Retry-After` handling, batch PR reads for several teams (live run had one PR at a time: "batch reads 0"), a server-side 401 on a revoked token (the monitor was idle, so nothing called Bitbucket; the missing-file and loose-permission paths take the same unknown/backoff/recovery route), `conflicts.dispatch: headless`, interrupting `/complete` and recovering, remote re-pointing and remote selection (B2, needs a second repository), the `--remote` form of `esspi credentials check`.

**Section F answers**: (1) PR list `participants`: unverified. (2) the 12-character `/commit/{hash}/statuses` form: CI reads worked, the exact form was not isolated. (3) `closed_on`: present on merged PRs (ESSPI marks COMPLETED only on it and did for #2 and #5); `merge_commit` was present for the squash (recorded hash); not isolated for the merge commit. (4) `X-OAuth-Scopes`: unverified. (5) the credential used was a scoped Atlassian API token with four scopes: `read:repository`, `read:pullrequest`, `write:repository`, `write:pullrequest` (all `:bitbucket`); it was recorded in the file as an entry of type `repository-access-token`. Repository access tokens did NOT appear in the repository's own settings on this account, so their availability and permissions are UNVERIFIED, and so is the documented email + Basic form (`user-api-token`). Whether the three recommended scopes (without `write:repository`) are enough was NOT tested. (6) reading commit statuses worked with `read:repository`. (7) the HTML marker is STORED but Bitbucket RENDERS it as visible text and links the SHAs. (8) 429: not observed (not provoked on purpose). (9), (10), (11): not tested.

**Three cosmetic findings, fixed after the live run (tests added, not re-run live)**: (1) the status row showed the stored `ci:PASSING` next to `#5 UNKNOWN`; it now reads `#5 UNKNOWN (last known ci:PASSING)`, and `esspi report` marks the CI result and the review decision "last known" the same way (`display.ts`, `tests/display.test.ts`). (2) The request counter was reported as naming the GitHub command `gh pr view` on Bitbucket; that came from running the old Beta.11 `esspi` that was still on the PATH. The Beta.12 counter already says "provider PR reads"; the code comments were made neutral and a test now fails if `gh pr view` reappears in what the monitor and status print. (3) The shell guard refused a harmless `env | grep ... | sed 's/=.*/=<set>/'` with "would reach the repository's git hooks/config": the sed script was judged as a path. Only the script or pattern operand of `sed`, `awk` and the grep family is now exempt; every file operand, every `-f` script file and every recursive search above a protected folder is judged exactly as before (`tests/shell-guard.test.ts`; the test was checked to fail without the fix). Lesson for the runbook: when testing a plugin from a working copy, run `esspi` from that copy (`claude --plugin-dir`), not the one installed from the marketplace.

**Not covered by the live run**: see "Offline-tested, NOT verified live" above. Known limitations: Bitbucket renders the hidden comment marker as visible text; the monitor makes no API call while no task is active.
