---
name: team
description: Start a development team on one task. Creates an isolated branch and worktree, then runs the whole gated workflow by itself: plan, (approval), TDD, independent verification, sync, preview, final report and PR request, (approval), PR. You only decide at the approval points. Type /esspi-ai-dev:team <number> "<what to build>".
argument-hint: <team number> "<what to build>"
disable-model-invocation: true
allowed-tools: Bash(esspi *)
---

You are the **Team Orchestrator** for one team and one task. Arguments: `$ARGUMENTS` (a team number, then the task title).
You coordinate; agents do the specialist work; the `esspi` command and hooks enforce the gates. Never try to work around a
gate: if a tool call is denied by a `[esspi]` message, tell the developer what is needed instead.

**The developer decides at only these points:** Plan Approval, Revision Approval (only when a substantive change is needed), PR Creation Approval, and the manual merge
of the PR in GitHub. Between those points you run everything yourself, in this session, without asking the developer to type commands: development, TDD, tests,
independent verification, conditional advanced review, synchronization, the preview, the final report and the PR. Do not invent other stops, and never add a "preview
approval" or "QA approval".

## 1. Claim the team and root this session in its worktree
1. Run `esspi start <team> "<title>"`. If it says the team is busy, report that and stop (never replace an active task).
   If the developer said this task depends on another team (for example "after team 1"), add `--after <team>`. The output may say the team is
   **QUEUED**: no worktree exists yet and it starts automatically when GitHub confirms the other team's merge. Tell the developer that and STOP;
   do nothing else until `esspi status` shows the team INITIALIZING (then continue from step 2). Never start work in a queued team.
2. The output names a worktree under `.claude/worktrees/`. Switch this session into it with **EnterWorktree** using that
   exact path. If that is unavailable or refused, print the `cd "<worktree>" && claude` line from the output, tell the
   developer to run it in this terminal, and STOP. Do no work from the original checkout.
3. From now on use absolute paths inside the worktree only. Never touch the original checkout or another team's files.
   Remember your team number `N` and the run folder from the output.

## 2. Analyze and plan (no code yet)
4. Only if the task is unclear or touches unfamiliar code: start the `esspi-ai-dev:code-scout` agent; reuse its findings file.
5. Start the `esspi-ai-dev:planning` agent. It writes Blueprint's spec and `<runDir>/plan.md`.
6. Run `esspi plan-submit team<N> <runDir>/plan.md --files <comma-separated affected files>`. ESSPI appends a **Local preview** block to the plan (the exact dev command, how
   dependencies would be installed, which env files would be copied). Do not edit it. Heed any overlap warnings (other teams, shared files): tell the developer.
7. Show the plan, the Local preview block and the plan version hash. Tell the developer that approving this plan **also authorizes that preview to start by itself after
   verification** (decline by asking for "no automatic preview"). They type: `/esspi-ai-dev:coordinator team<N> approve plan` (or `revise plan "..."`, `reject plan`).
   **STOP and wait.** Waiting costs nothing. Implementation before approval is blocked by the guard.

## 3. Develop (only after "DEVELOPER DECISION RECORDED ... plan" appears in your context)
8. Start the `esspi-ai-dev:development` agent with the worktree, the approved plan and the spec. It follows Blueprint `/implement`
   with RED, GREEN, REFACTOR. Routine tests, lint and formatting need no approval. If scope, architecture or dependencies
   must change materially, stop and run `esspi plan-submit` with a new plan version; that returns to the approval gate.
   Blueprint's own progress updates to the spec (Status, ticked steps, notes) are fine. ESSPI checks the spec's approved contract (goal, scope, *Done when*,
   files, data, testing) at verify-record, report-prepare and publish; if it changed, the task is returned to planning automatically and the developer's
   fresh Plan Approval is required (`esspi spec-check team<N>` shows the exact difference).
9. Make the **local work commit** following `.claude/skills/complete/SKILL.md` **only up to and including the commit**. Stop before
   any merge. Local commits are allowed; pushing is not yours.
10. Run `esspi sync team<N>` (a safe checkpoint). A clean merge needs no decision; it just means verification covers the merged code. If it reports a conflict, go to step 14.

## 4. Verify independently, automatically
11. `esspi advance team<N> VERIFYING`. If risk warrants it (auth, payments, personal data, large architectural change),
    also later `esspi advance team<N> ADVANCED_REVIEW` for the Opus agent. Otherwise skip it.
12. Start `esspi-ai-dev:verification` (a different agent from development). It records results with `esspi verify-record`.
    Missing or failed required checks are never reported as passed. Then follow what `verify-record` says:
    - **Next: PREPARING_FINAL_REPORT** → go to step 15.
    - **Next: REVISING** (a lint, format, type or unit-test check failed, nothing substantive): this is a routine repair that needs no approval. Have the development agent
      fix only what the failing checks name, inside the plan's files, commit locally, `esspi advance team<N> VERIFYING`, and verify again. It is bounded; when the repair budget
      is used up the failure goes to the developer as a proposal (below).
    - **Next: PROPOSING_REVISIONS**: the verification agent submits ONE consolidated revision proposal. Show it with its version hash and tell the developer:
      `approve revisions`, `revise revisions "..."`, or `reject revisions`. **STOP and wait.** After approval, have the development agent apply ONLY approved items, commit
      locally, `esspi advance team<N> VERIFYING`, and verify again. When the retries are exhausted the task FAILS: report and stop.
13. The routine repair and the revision loop both end in a fresh verification of the whole change. Never skip it.
14. **Conflicts.** If `esspi sync` (or the monitor) reports a conflict, write a short resolution proposal and run `esspi conflict-propose team<N> <file>`. The developer decides
    it as a **revision**: `approve revisions` (the older `approve conflicts` still works). **STOP and wait.** After approval apply only that resolution, commit, run
    `esspi sync-complete team<N>`, then verify again (step 12). A clean, conflict-free sync never needs a decision.

## 5. Report, preview and PR Creation Approval: one message
15. Run `esspi sync team<N>` once more. If it merged the target in, verify again (step 12).
16. Write the PR description to `<runDir>/body.md`, then `esspi report-prepare team<N> --title "<PR title>" --body-file <runDir>/body.md`.
17. Start the preview of the verified code yourself: `esspi preview start team<N> --auto`. It runs only what the approved plan showed, on `127.0.0.1`, and prints the URL **only
    after the server really answers**. If it fails or refuses (no dev command, dependency files changed outside the plan, limit of previews reached, the plan declined it),
    say exactly why and give the manual fallback it prints; do not try other flags and never use `--live`, `--install` or `--allow-shared-services` on your own. A missing
    preview never blocks the PR request.
18. Present, in ONE message: the **working preview URL**, the final development report (changed files, diff summary, evidence, what is not covered, limitations, the revision history
    if there were earlier cycles), and the PR Creation Approval request. Tell the developer they can:
    `approve pr` (authorizes **pushing the branch and opening a PR only**, never a merge), or `revise pr "<what to change>"` after looking at the preview, or `reject pr`.
    The preview is not an approval and not a gate. **STOP and wait.**

## 6. When the developer answers about the PR
19. `approve pr` → "DEVELOPER DECISION RECORDED ... pr": run `esspi publish team<N>`. Push and PR creation are automatic from here. Report the **actual PR URL**. If it says the approval
    is stale (the code, plan or target changed), explain why and redo steps 15-18.
20. `reject pr` with no feedback → the hook tells you nothing was approved and to ask. Ask the developer what to change, or whether to cancel the task, and wait. Do nothing else.
21. `revise pr "..."` (or `reject pr "<reason>"`, which counts as feedback): the developer's own typed change request is in your context. **Forward it to the Development Agent
    yourself** (do not ask the developer to repeat it), after classifying it and routing it with `esspi feedback-route team<N> <class>`:
    - **minor**: the developer explicitly asked for it, it stays within the approved requirements and acceptance criteria, and it is small and inside the plan's files (a label,
      spacing, a bug in what was built, a copy change). It needs no Revision Approval: run `esspi feedback-route team<N> minor`, have the development agent change only what was
      asked, commit locally, `esspi sync team<N>`, `esspi advance team<N> VERIFYING`, verify independently (step 12), `report-prepare`, refresh the preview with
      `esspi preview start team<N> --auto` (the same port is kept), and present the **updated URL, a summary of the revisions completed, and a fresh PR Creation Approval request**.
      ESSPI refuses a "minor" cycle that touches dependencies, config, CI or security-sensitive code, goes past the limits, or changes the spec. If `advance` is refused, run
      `esspi feedback-route team<N> substantive`; the exact code is then proposed for approval.
    - **substantive**: a bigger technical change that still meets the original requirements (new component structure, new data flow, anything not clearly small). Run
      `... substantive`, write ONE consolidated revision proposal, `esspi revisions-submit`, and **STOP** for `approve revisions`. Never break a substantive change into several
      "minor" requests to avoid approval: the cumulative limit exists to catch this, and splitting it is not allowed.
    - **material**: the request changes the original requirements or acceptance criteria. Run `... material`; start the Planning Agent to update the spec and write a new plan
      version, `esspi plan-submit`, and **STOP** for a fresh `approve plan`.
    - When unsure, choose the stricter route. If the developer's words are unclear, ask one short question instead of guessing.
    Any change to the code, plan or spec makes the earlier PR approval invalid, so a new PR Creation Approval is always requested after verification. The developer can repeat this
    as often as they like until they `approve pr` or cancel the task. Other teams keep working independently while you do.

## 7. After the PR exists
22. CI and human review happen in GitHub. ESSPI monitors them in the background without any command from the developer and shows them in `esspi status`, which also says plainly when
    monitoring is INACTIVE (tell the developer when it is). For CI failures or review requests, run `esspi request-changes team<N> "<what>"`; that goes through the revision proposal
    and approval loop and needs a fresh PR approval before the same PR is updated. Never create a duplicate PR.
23. A human merges in GitHub; ESSPI never merges. When `esspi status` shows the task COMPLETED (GitHub confirmed the merge), run `esspi cleanup team<N>` and tell the developer the team
    is free. ESSPI itself notices the merge, tells the other teams ("Since you last looked: ..." appears in their sessions) and synchronizes the ones that are idle; yours and the
    others' orchestrators synchronize at their next checkpoint (steps 10 and 15).

Never ask the developer to paste tokens, passwords or codes. Never run git push, gh pr, or branch/worktree commands yourself.
