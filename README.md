# ESSPI marketplace: ESSPI AI-Dev `0.1.0-beta.1` (private Beta)

A Claude Code plugin marketplace with one plugin, **esspi-ai-dev**: parallel AI dev teams on
[AI Blueprint](https://ai-blueprint.dev), with approval gates enforced in code, isolated worktrees,
independent verification, PR monitoring and safe branch synchronization.

## Requirements
Claude Code 2.1.335 or newer, Node 22.18+ (runs the TypeScript directly: no build step, **no npm dependencies**), Git 2.38+, and the official GitHub `gh` CLI.
**GitHub is the only supported host for now**; other hosts are detected and remote publishing is blocked (local work still runs).
**For the Beta the OS sandbox is mandatory and fail-closed** (Linux or WSL2 with `bubblewrap` and `socat`): ESSPI refuses to start work until it is ready. See *Setup* below.

## Known limitations of this Beta (read first)
- **Actual GitHub PR publishing has not been tested** against a real repository. The `publish` path is tested only against a fake provider and a stub `gh`. Try it first on a throwaway private repo.
- **Authenticated Storyblok operations have not been tested.** The sandbox allow-list includes the Storyblok hosts, but no signed-in Storyblok call has been run under ESSPI.
- **Native Windows and macOS compatibility has not been validated.** Everything was verified on Ubuntu 24.04 under WSL2 (Claude Code 2.1.335, bubblewrap 0.9.0).
- **Excluded commands execute outside the sandbox.** The setup below excludes `esspi *` so ESSPI can reach its state and GitHub login. That is a deliberate hole; its review and the controls around it are in [docs/EXCLUDED-COMMANDS.md](docs/EXCLUDED-COMMANDS.md). A local `preview` you authorize also runs outside the sandbox.
- No real benchmark has been run, so there are no measured savings figures. The skill/agent behaviour under a live model is covered by [docs/PUBLISHING.md](docs/PUBLISHING.md)'s "not yet verified live" list.
- Hooks and the shell guard are guardrails, not a security boundary. GitHub branch protection, required reviews and a least-privilege token remain the real boundary for publishing.

The release-readiness findings and open blockers are in [docs/RELEASE-READINESS.md](docs/RELEASE-READINESS.md).

## Install

The marketplace is this repository (`warren-equinan/esspi-ai-dev`). Its `.claude-plugin/marketplace.json` points at `./plugins/esspi-ai-dev` by a
*relative* path, so the same files install identically from a local clone or from GitHub. The plugin folder is self-contained (everything it
needs at runtime is inside `plugins/esspi-ai-dev/`; nothing refers to a path on any particular machine).

### From the private GitHub repository (after it has been published)
First make sure your own GitHub login works for private repositories (`gh auth login`, an SSH key, or a git credential helper): Claude Code uses your git credentials to clone.
```sh
claude plugin marketplace add warren-equinan/esspi-ai-dev          # owner/repo; the owner is confirmed before publishing
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin list                                                 # esspi-ai-dev should show Version: 0.1.0-beta.1, enabled
```
The same two commands work inside Claude Code as `/plugin marketplace add ...` and `/plugin install ...`. A **private** repository uses your own Git
credentials (`gh auth login`, an SSH key, or a credential helper); background auto-update of a private marketplace additionally needs `GITHUB_TOKEN`
(or `GH_TOKEN`) in your environment, otherwise update manually (below).

### From a local clone (development, or before publishing; this is what was verified in a clean environment)
```sh
git clone <this repository> esspi-ai-dev && cd esspi-ai-dev
claude plugin marketplace add "$PWD"                  # a local path works exactly like the GitHub source
claude plugin install esspi-ai-dev@esspi-marketplace
# or, to try it for one session only, without installing anything:
claude --plugin-dir plugins/esspi-ai-dev
```

### Share it with a team (optional)
Commit this to a project's `.claude/settings.json` so teammates are prompted to install it:
```json
{
  "extraKnownMarketplaces": { "esspi-marketplace": { "source": { "source": "github", "repo": "warren-equinan/esspi-ai-dev" } } },
  "enabledPlugins": { "esspi-ai-dev@esspi-marketplace": true },
  "permissions": { "allow": ["Bash(esspi *)"] }
}
```
Then run `/esspi-ai-dev:setup` once in each project. (The `Bash(esspi *)` rule only avoids a prompt for the plugin's own deterministic command.)

## Setup (once per developer, then once per project)

**1. Install the sandbox tools (Ubuntu / Debian / WSL2).** ESSPI never installs anything itself; it prints what would happen:
```sh
esspi sandbox-check                  # read-only report: what is missing, simulated install, expected system changes
sudo apt-get install bubblewrap socat
```
**2. Put the sandbox policy in YOUR Claude Code settings.** ESSPI never edits your global settings. Print the proposed JSON, review it, and merge it into `~/.claude/settings.json` (or the project's `.claude/settings.json`):
```sh
esspi sandbox-check --settings       # prints the "sandbox": {...} block
esspi permissions                    # prints the recommended deny rules (credentials, ESSPI state, publishing commands)
```
The block turns the sandbox on with `failIfUnavailable: true` (Claude refuses to start rather than run unconfined) and `allowUnsandboxedCommands: false` (no retry outside the sandbox),
excludes only `esspi *`, hides credential folders and ESSPI's state from agents, and allows network only to `registry.npmjs.org` and the three Storyblok hosts, with `allowLocalBinding: true` for dev servers.
Also run npm with its cache in the writable temp folder: `export npm_config_cache="$TMPDIR/npm-cache"`.

**3. Set the project up.** In each project, inside Claude Code: `/esspi-ai-dev:setup`. It is read-only discovery first and applies only the changes you approve. Typing the command yourself is what authorizes ESSPI to save its repository metadata (valid for 60 minutes, one use).

**4. Confirm.** `esspi sandbox-check` should end with `RESULT: READY`. Until it does, `esspi start` refuses (that is the Beta's fail-closed default). To opt out for one project you must type the request yourself: `/esspi-ai-dev:coordinator sandbox optional`. Agents cannot do it.

## Optional hardening (Claude Code 2.1.314 or newer)
Claude Code has a setting, `permissions.blockWritesOutsideWorkingDirectories`, that makes the Write, Edit and NotebookEdit tools refuse any path outside the
session's working directories. ESSPI does not turn it on (it is your policy), but it is a useful second layer behind ESSPI's own guard hook. **Tested on 2.1.335:**

| What was tried | Result |
|---|---|
| Write outside the working directory, setting off | allowed |
| Write outside, setting on (even with an explicit allow rule for that path) | **blocked** |
| Write inside the working directory, setting on | allowed |
| Same write made by a sub-agent, setting on | **blocked** |
| `touch` outside the working directory through Bash, setting on | **allowed: the setting does not cover shell writes** (ESSPI's guard hook and, optionally, Claude Code's sandbox cover those) |
| Setting on, session inside a team worktree: write its own run folder (`<worktree>/.esspi/run`) | **allowed, no extra configuration** |
| Setting on, session inside a team worktree: write the original checkout (plugin off, so the setting alone) | blocked |

Each team's runtime folder lives **inside its own worktree** (`<worktree>/.esspi/run`), so it is already within the session's working directory and the
setting works with ESSPI as is: no `additionalDirectories` needed. Put the setting in your user settings (`~/.claude/settings.json`) or the project's
`.claude/settings.json`:
```json
{ "permissions": { "blockWritesOutsideWorkingDirectories": true } }
```
Shell commands remain covered by ESSPI's guard hook (best-effort), not by this setting; Claude Code's sandbox is the other optional layer for those.

## Safety and recovery commands
| Command | What it does |
|---|---|
| `esspi doctor [all\|teamN]` | Worktree health for every team (also shown by `status`). |
| `esspi recover teamN [--dry-run]` | Rebuild a worktree that was removed by hand: from its branch, restoring archived run files, never forcing or overwriting, listing what cannot be recovered; the team is left PAUSED. Run it from the main checkout. |
| `esspi spec-check teamN` | Compares Blueprint's spec with the contract you approved; progress edits are fine, scope/acceptance changes need a fresh Plan Approval (enforced automatically). |
| `esspi permissions` | Prints recommended Claude Code deny rules (credentials, ESSPI state, publishing commands) for you to place in your own settings; tested live. |
| `esspi sandbox-check [--settings]` | Read-only OS-sandbox readiness and the exact install text. The sandbox is **required by default** in the Beta; ESSPI refuses to start teams, publish or preview while it is not ready. Changing the policy (`/esspi-ai-dev:coordinator sandbox require\|optional`) needs a request typed by you. |

**Typed-request gate.** A few verbs run outside the sandbox or change its policy: `preview` start, `workspace open|enable|disable`, `sandbox require|optional`, `setup --apply`. ESSPI runs them only after
*you* type the request as the first line of a message (for example `/esspi-ai-dev:coordinator team1 preview --live`). The hook signs it; it is valid for 10 minutes (60 for setup), works **once**, and covers only the team and flags you typed.
An agent cannot create one, so it cannot widen its own freedom or approve its own publishing.

Findings, tests and honest limits: [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md); review of the sandbox exclusion: [docs/EXCLUDED-COMMANDS.md](docs/EXCLUDED-COMMANDS.md). OS sandbox results (what works with Next.js, worktrees, previews, npm; fail-closed behavior): [docs/SANDBOX-TEST.md](docs/SANDBOX-TEST.md).

## Update
For the private Beta, a new build only reaches you when `version` in `plugins/esspi-ai-dev/.claude-plugin/plugin.json` changes (see [CHANGELOG.md](CHANGELOG.md)).
```sh
claude plugin marketplace update esspi-marketplace     # refresh the catalog from its source
claude plugin update esspi-ai-dev@esspi-marketplace    # then restart Claude Code to apply
```
Updates only arrive when `version` in `plugins/esspi-ai-dev/.claude-plugin/plugin.json` is bumped. Your tasks, approvals and logs live outside the plugin
(`~/.esspi-ai-dev/`), so updating never touches them.

## Uninstall
```sh
claude plugin uninstall esspi-ai-dev@esspi-marketplace          # remove the plugin   (add --scope project|local if you installed it there)
claude plugin marketplace remove esspi-marketplace              # optional: also forget the marketplace
```
This leaves your work and ESSPI's records in place on purpose. To remove those too, follow Cleanup.

## Cleanup (only if you want ESSPI's local traces gone)
Do these *before* uninstalling, in each project where you used ESSPI. Nothing here touches your remote repositories or merged work.
1. **Finish or cancel active teams**: `/esspi-ai-dev:coordinator all status`, then `team<N> cancel` for unfinished ones (cancel keeps the worktree and branch; it never discards edits).
2. **Stop previews**: `/esspi-ai-dev:coordinator team<N> preview stop` (cancel/cleanup also stop the preview they own).
3. **Remove finished worktrees safely**: `esspi cleanup team<N>` removes a completed/cancelled task's worktree only if it has no uncommitted changes (never forced). Branches `feature/team<N>-...` are left for you to delete when you are sure: `git branch -d <branch>`.
4. **Hide the editor view** (if you enabled it): `/esspi-ai-dev:coordinator workspace disable`.
5. **See where everything lives**: `esspi paths` prints the state folder, worktrees folder and run folders for the current repository (read-only).
6. **Delete ESSPI's records** when you are certain: remove the state folder `esspi paths` printed (`~/.esspi-ai-dev/<id>/`: tasks, signed approvals, logs, preview logs, workspace file). Remove `.claude/worktrees/` and `.claude/esspi-runs/` from the project if empty, then `git worktree prune`.
   ESSPI also added two lines to the project's `.git/info/exclude` (local only; not tracked): you may delete them.

## Use

| Command | What it does |
|---|---|
| `/esspi-ai-dev:setup` | Read-only discovery, Blueprint/GitHub readiness, then only the changes you approve. Idempotent. |
| `/esspi-ai-dev:team 1 "Develop the header"` | Claims team 1, creates its branch + worktree, runs plan → approval → TDD → independent verification → PR approval. Add `--after team1` (via the orchestrator) to queue behind another team: no worktree is made until GitHub confirms that merge. |
| `/esspi-ai-dev:coordinator all status` | Status, `pending`, `logs`, `report`, `stop`, `resume`, `cancel`, `sync`, `conflicts`, `pr status`. |
| `/esspi-ai-dev:coordinator team1 preview` | Optional local QA: runs team 1's **verified** code on `127.0.0.1:<free port>` (Next.js, Vite) in its own worktree. Also `preview status`, `preview stop`. Not an approval, not a gate. |
| `/esspi-ai-dev:coordinator team1 approve plan` | Your decisions: `approve` / `revise "<feedback>"` / `reject` for `plan`, `revisions`, `pr`, `conflicts`. |
| `/esspi-ai-dev:coordinator workspace enable` | Optional (off by default): one VS Code multi-root workspace file showing the original checkout + every active team worktree, so you can read any team's code without switching branches. Then `workspace open` (new window, only when you ask), `status`, `sync`, `remove team2`, `add team2`. |
| `/esspi-ai-dev:coordinator team1 metrics` | Real measurements for a task: active vs approval/CI wait time, revision cycles, agent calls, de-duplicated token totals from the session transcripts. `n/a` where not measured; cost is never estimated. |
| `/esspi-ai-dev:review` | Read-only independent review. Fixes go through a team. |

`approve pr` authorizes **pushing the branch and opening a PR only**. A human merges in GitHub; ESSPI never merges.
Benchmark: the harness in [bench/](bench/README.md) is built and tested (simulated, no spend). **No real benchmark has been run yet, so there are no results.**

## Develop this repo
```sh
npm install            # dev tooling only (typescript, @types/node); the plugin itself has no dependencies
npm test               # 175 tests (none skipped or todo): real git repos, a local bare "origin", a fake provider, a stub gh; no network, no model calls
npm run validate       # strict manifest/skill/agent validation + portability and packaging checks (run before every release)
npm run check:types    # tsc --noEmit
```
Status: **release candidate `0.1.0-beta.1`, not published anywhere** (no remote repository has been created and nothing has been pushed). The release checklist is in
[docs/PUBLISHING.md](docs/PUBLISHING.md); the readiness report and blockers in [docs/RELEASE-READINESS.md](docs/RELEASE-READINESS.md); design and limits are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md) (open findings and proposals) and [docs/PHASE0.md](docs/PHASE0.md).
The benchmark harness in [bench/](bench/README.md) is dev tooling, not part of the installed plugin.
