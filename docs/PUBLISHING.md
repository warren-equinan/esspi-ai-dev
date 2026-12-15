# Publishing checklist (NOT executed; waits for your explicit approval)

Nothing has been published, pushed or installed into your real Claude Code config. This is the plan for when you decide to publish to your
company's private GitHub marketplace.

## Target repository
`https://github.com/warren-equinan/esspi-ai-dev` (named by you). **Nothing has been created, pushed or contacted.** Note: you earlier described a
*company-owned* private marketplace; this URL is under a personal account name. Confirm which owner is intended before the first push, because the
repository name appears in the install commands, the `plugin.json` homepage/repository fields and the README snippets (a one-line change if it moves).

## Preconditions (all must be true before you are asked to approve)
- [ ] Every phase you care about is implemented and `npm test` passes, and `npm run validate` passes (strict manifest/skill/agent validation + portability, packaging and hygiene checks).
- [ ] A **paid pilot** has confirmed the parts that need a live model (see "Not yet verified live" below).
- [ ] You have reviewed `docs/ARCHITECTURE.md` limits and accept them.
- [x] Version is `0.1.0-beta.10` in `plugins/esspi-ai-dev/.claude-plugin/plugin.json` (users only get updates when the version changes); `CHANGELOG.md` written. The `v0.1.0-beta.1` to `v0.1.0-beta.3` tags are kept as history; tag `v0.1.0-beta.5` only after you approve the release.
- [ ] Blockers in `docs/RELEASE-READINESS.md` resolved or accepted by you.

## Local development and testing (what you can do now, touching nothing real)
```sh
npm test                                              # 235 tests, no network, no model calls
claude --plugin-dir plugins/esspi-ai-dev              # try the plugin in one session without installing
# Try the real marketplace install flow in a THROWAWAY config directory (your ~/.claude is not touched):
export CLAUDE_CONFIG_DIR=$(mktemp -d)
claude plugin marketplace add "$PWD" && claude plugin install esspi-ai-dev@esspi-marketplace && claude plugin details esspi-ai-dev@esspi-marketplace
```
Verified on this machine: that flow adds the marketplace, installs, enables, and the installed copy runs on its own (the plugin folder is self-contained).

## Publishing steps (each needs your approval when we get there)
1. Create a **private** repository in the company GitHub organization (you choose owner/name). ESSPI will not create it.
2. `git init`, review `git status` (the `.gitignore` already excludes secrets, local state, worktrees and benchmark output; `npm run validate` checks that), commit, add the remote, push. (Not done: this folder is not a git repo yet.)
3. Each developer, once: `claude plugin marketplace add <org>/<repo>` then `claude plugin install esspi-ai-dev@esspi-marketplace`. Private repos use the developer's own
   GitHub credentials (`gh auth login` or a git credential helper); Claude Code's background auto-update needs a token in the environment
   (`GITHUB_TOKEN`/`GH_TOKEN`) for private marketplaces; otherwise update manually with `claude plugin update`.
4. Per repo (optional, so teammates get it automatically): commit the `extraKnownMarketplaces` + `enabledPlugins` snippet from README.md to `.claude/settings.json`.
   For a company-wide rollout, the same keys can go in managed settings (admin console).
5. Rollback: `claude plugin disable`/`uninstall`, or pin a previous version by publishing a patch; state in `~/.esspi-ai-dev/` is separate from the plugin and survives upgrades.

## Hosting the plugin on Bitbucket instead (after Beta.12 is validated; nothing here has been done)
The plugin's hosting is independent of which Git provider your projects use. To publish the marketplace repository to a private Bitbucket Cloud repository you create yourself:
```sh
claude plugin marketplace add https://bitbucket.org/<workspace>/esspi-ai-dev.git     # each developer, once (uses their own Git credentials)
claude plugin install esspi-ai-dev@esspi-marketplace
claude plugin marketplace update esspi-marketplace                                     # fetch the new version
claude plugin update esspi-ai-dev@esspi-marketplace
```
The GitHub commands above remain valid for the GitHub-hosted marketplace. Whether Claude Code's **background auto-update** works for a private Bitbucket marketplace is **unconfirmed**; use the two update commands until it is verified. The repository URL appears in the install commands, `plugin.json` (homepage/repository) and the README snippets, so moving is a small, reviewable change. Migrating the ESSPI repository itself needs your explicit approval and is not part of Beta.12.

## Not yet verified live (needs the paid pilot; do not claim these work)
- `EnterWorktree` from inside the `team` skill, and headless permission behavior for sub-agents. (Verified live on Claude Code 2.1.335 already: plugin load, `esspi` on PATH, guard denial of `git push`, preview survival, metrics session linking with real token totals, marketplace install/update/uninstall.)
- The approvals hook inside an interactive terminal (unit-tested and smoke-tested headlessly only).
- Terminal-closure survival of previews on WSL; Windows-native.
- A real Next.js project preview (tested with a stub dev server).
- The Isaac benchmark arm's status probe.

## Security review items before wider rollout
- Hooks are guardrails, not a boundary: confirm GitHub branch protection, required reviews/CI and least-privilege tokens on target repos.
- Decide your permission policy for sessions (`esspi permissions` prints recommended deny rules). ESSPI manages no OS sandbox; Claude Code's own sandbox is a separate choice (see README, "Isolation and security").
