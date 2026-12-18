# Publishing checklist

The company distribution repository is **Bitbucket Cloud**: `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev`
(SSH: `git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git`). On 15 December 2026 the full history (23 commits) and all 10 tags
(`v0.1.0-beta.1`-`3`, `v0.1.0-beta.6`-`12`) were copied there from `https://github.com/warren-equinan/esspi-ai-dev` without changes; the Beta.12
release commit is `9c970bddc924b3909f39452bf3967fc03252f9d6` on both. The GitHub repository stays as an identical backup copy.

## Target repositories
- **Bitbucket (distribution, used by developers):** `eye-clinic-practice-env/esspi-ai-dev`.
- **GitHub (backup copy):** `warren-equinan/esspi-ai-dev`. The maintainer's working clone keeps `origin` with push URL `x`, so nothing can push to it by accident.
- **Releasing:** each release is the same commit and tag pushed by the maintainer, by hand, to both remotes (fast-forward only, never force, never commit
  directly on Bitbucket). The agent guards deny `git push` by design.
- The repository name appears in the install commands, the `plugin.json` homepage/repository fields (still the GitHub URL; change them with the next version)
  and the README, so moving again is a small, reviewable change.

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
1. The Bitbucket repository `eye-clinic-practice-env/esspi-ai-dev` exists (created by you; ESSPI never creates repositories). Its visibility is set in Bitbucket
   Repository settings; make it private when the rollout needs it, and re-check that an anonymous `git ls-remote` over HTTPS then fails.
2. Release by hand, from a clean clone: review `git status` (the `.gitignore` already excludes secrets, local state, worktrees and benchmark output; `npm run validate`
   checks that), then push the same commit and tag to **both** remotes. No force pushes, no `--mirror`; example for Bitbucket:
   `git push bitbucket main && git push bitbucket 'refs/tags/*:refs/tags/*'`. Compare `git ls-remote origin` with `git ls-remote bitbucket` afterwards.
3. Each developer, once: the install commands in "Distribution on Bitbucket" below. They use the developer's own Git credentials (an SSH key registered
   in Bitbucket Personal settings, or a credential helper). Update manually with the two update commands.
4. Per repo (optional, so teammates get it automatically): commit the `extraKnownMarketplaces` + `enabledPlugins` snippet to `.claude/settings.json`, using the
   Bitbucket source. For a company-wide rollout, the same keys can go in managed settings (admin console). Neither form has been tested for this source.
5. Rollback: `claude plugin disable`/`uninstall`, or pin a previous version by publishing a patch; state in `~/.esspi-ai-dev/` is separate from the plugin and survives upgrades.

## Distribution on Bitbucket (live since 15 December 2026)
The plugin's hosting is independent of which Git provider your projects use. Developers, once (SSH is the recommended form):
```sh
claude plugin marketplace add git@ssh.bitbucket.org:eye-clinic-practice-env/esspi-ai-dev.git
claude plugin install esspi-ai-dev@esspi-marketplace
```
To fetch a new version:
```sh
claude plugin marketplace update esspi-marketplace
claude plugin update esspi-ai-dev@esspi-marketplace
```
The HTTPS form `https://bitbucket.org/eye-clinic-practice-env/esspi-ai-dev.git` works too (a private repository then needs a credential helper). Someone who installed from
GitHub first runs `claude plugin marketplace remove esspi-marketplace`, because both sources use the same marketplace name.

Verified: SSH install (by the maintainer); HTTPS install, marketplace update and plugin update in an isolated `CLAUDE_CONFIG_DIR`; 492 tests and `npm run validate` on a clean Bitbucket clone;
refs identical to GitHub. Not confirmed: Claude Code's **background auto-update** for a private Bitbucket marketplace (use the two update commands), and a real upgrade to a newer version
(the first will be after Beta.12). The `plugin.json` `homepage`/`repository` fields still name GitHub; change them with the next version bump, because users only receive manifest changes when the version changes.

## Not yet verified live (needs the paid pilot; do not claim these work)
- `EnterWorktree` from inside the `team` skill, and headless permission behavior for sub-agents. (Verified live on Claude Code 2.1.335 already: plugin load, `esspi` on PATH, guard denial of `git push`, preview survival, metrics session linking with real token totals, marketplace install/update/uninstall.)
- The approvals hook inside an interactive terminal (unit-tested and smoke-tested headlessly only).
- Terminal-closure survival of previews on WSL; Windows-native.
- A real Next.js project preview (tested with a stub dev server).
- The Isaac benchmark arm's status probe.

## Security review items before wider rollout
- Hooks are guardrails, not a boundary: confirm GitHub branch protection, required reviews/CI and least-privilege tokens on target repos.
- Decide your permission policy for sessions (`esspi permissions` prints recommended deny rules). ESSPI manages no OS sandbox; Claude Code's own sandbox is a separate choice (see [SECURITY-MODEL.md](SECURITY-MODEL.md)).

## Release 0.1.0-beta.14 (developer preview)
- **Version** `0.1.0-beta.14` in `package.json`, `package-lock.json` and `plugins/esspi-ai-dev/.claude-plugin/plugin.json` (checked by `tests/release.test.ts`); CHANGELOG entry and README header name it. `plugin.json` `homepage`/`repository` still name the GitHub copy (a test pins that form).
- **Verified before release:** `npm run check:types`, `npm run validate` (strict validation of the marketplace, plugin, skills and agents plus portability), the 892-test offline regression (88 files, concurrency 1), and the targeted tests after the final changes (reported in the release notes). **No live validation**: it was intentionally deferred to manual developer testing (`docs/BETA14-MANUAL-TESTING.md`).
- **VS Code extension:** `esspi-launcher-0.2.0.vsix` is built with `node extensions/esspi-launcher/scripts/build-vsix.mjs` (no dependencies; reproducible), committed under `extensions/esspi-launcher/release/` with `SHA256SUMS`, and attached to the GitHub release. It is **not** published to the VS Code Marketplace.
- **Distribution:** the same commit and the annotated tag `v0.1.0-beta.14` are pushed, fast-forward only and never forced, to GitHub and Bitbucket. Bitbucket is the configured marketplace source of the maintainers; pushing to GitHub does not update it. Verify both with `git ls-remote` (same commit, same tag) and with `claude plugin marketplace update esspi-marketplace` followed by `claude plugin list`.
- Rollback: tag `v0.1.0-beta.13`.

## Release 0.1.0-beta.15 (developer preview, beta pre-release)
- **Version** `0.1.0-beta.15` in `package.json`, `package-lock.json` and `plugins/esspi-ai-dev/.claude-plugin/plugin.json` (checked by `tests/release.test.ts`), plus the plugin's internal `PLUGIN_VERSION` stamp for delegations; CHANGELOG entry and README header name it. The launcher extension stays `0.3.0` (its own version).
- **Verified before release:** `npm run check:types`, strict validation of the marketplace, plugin, skills and agents, the 877-test offline regression (86 files, concurrency 1), the release and portability tests, the launcher bundle check and checksum, and the documentation link and command checks. **No live validation**: real native message delivery, the automatic launcher installation in a real VS Code and a live ticket run are pending manual testing (`docs/BETA15-MANUAL-TESTING.md`). Say so in the release notes.
- **Launcher bundle.** The launcher package is shipped inside the plugin (`plugins/esspi-ai-dev/launcher/`: `esspi-launcher-<version>.vsix` and `manifest.json` with its SHA-256 and size). After a launcher change run `node extensions/esspi-launcher/scripts/bundle-launcher.mjs`: it builds the reproducible package into a scratch folder, writes it and `manifest.json` into the plugin folder and removes older bundled packages. `bundle-launcher.mjs --check` rebuilds and compares. The copy in `extensions/esspi-launcher/release/` and its `SHA256SUMS` (the manual fallback and the release asset) are kept in step by hand and checked by the test suite. Setup re-verifies the bundled checksum before installing.
- **Cleanup at release:** `git rm plugins/esspi-ai-dev/hooks/ticket-mail.mjs plugins/esspi-ai-dev/hooks/ticket-wake.mjs` (the two inert, unregistered mailbox hook stubs). The tests accept either state.
- **Distribution:** one commit and the annotated tag `v0.1.0-beta.15`, pushed fast-forward only and never forced, to GitHub and Bitbucket; mark the GitHub release as a **pre-release** and attach `extensions/esspi-launcher/release/esspi-launcher-0.3.0.vsix` and `SHA256SUMS`. Bitbucket is the configured marketplace source of the maintainers; pushing to GitHub does not update it. Verify both with `git ls-remote` (same commit, same tag) and `claude plugin marketplace update esspi-marketplace` followed by `claude plugin list`.
- Rollback: tag `v0.1.0-beta.14` (not possible for a repository whose ticket data is already schema 3; see [MIGRATION-BETA15.md](MIGRATION-BETA15.md)).

## Release 0.1.0-beta.16 (developer preview, beta pre-release)
- **Version** `0.1.0-beta.16` in `package.json`, `package-lock.json` and `plugins/esspi-ai-dev/.claude-plugin/plugin.json` (checked by `tests/release.test.ts`), plus the plugin's internal `PLUGIN_VERSION` stamp; CHANGELOG entry, README header and the setup guides name it. The launcher extension stays `0.3.0` and its bundled package is unchanged.
- **Verified before release:** `npm run check:types`, strict validation of the marketplace, plugin, skills and agents, the full offline regression (concurrency 1), and the launcher bundle check and checksum. **No live validation**: the manual checklist is in `docs/BETA16-NOTES.md` ("Manual validation"). Say so in the release notes.
- **Distribution:** one commit and the annotated tag `v0.1.0-beta.16`, pushed fast-forward only and never forced, to GitHub and Bitbucket; mark the GitHub release as a **pre-release**. Verify both with `git ls-remote` and `claude plugin marketplace update esspi-marketplace` followed by `claude plugin list`.
- Rollback: tag `v0.1.0-beta.15`. No state migration is involved (the new `claims` list in the repository state is optional and ignored by Beta.15).

## Release 0.1.0-beta.17 (developer preview, beta pre-release)
- **Version** `0.1.0-beta.17` in `package.json`, `package-lock.json` and `plugins/esspi-ai-dev/.claude-plugin/plugin.json` (checked by `tests/release.test.ts`), plus the plugin's internal `PLUGIN_VERSION` stamp for delegations; CHANGELOG entry, README header and the setup guides name it.
- **Launcher 0.4.0** (the extension has its own version): `plugins/esspi-ai-dev/launcher/esspi-launcher-0.4.0.vsix` plus `manifest.json` (SHA-256 and size), and `extensions/esspi-launcher/release/esspi-launcher-0.4.0.vsix` with `SHA256SUMS`. After any change to the extension sources run `node extensions/esspi-launcher/scripts/bundle-launcher.mjs` (rebuilds the reproducible package and replaces the bundled one) and copy the package to `release/` with `sha256sum`; `bundle-launcher.mjs --check` and the tests fail if they differ. `release/` and the plugin bundle each carry one package; the previous one (0.3.0) is in the `v0.1.0-beta.16` tag. Nothing here installs the extension.
- **Verified before release:** `npm run check:types`, `npm run validate`, the 994-test offline regression at concurrency 1, the release, portability and launcher tests after the version change, the launcher bundle check and checksum, and a targeted rollback compatibility test against the real Beta.16 engine (`tests/beta17-rollback.test.ts`). **No live validation**: the manual checklist is [BETA17-MANUAL-TESTING.md](BETA17-MANUAL-TESTING.md).
- **Distribution:** one commit and the annotated tag `v0.1.0-beta.17`, pushed fast-forward only and never forced, to GitHub and Bitbucket; mark the GitHub release as a **pre-release** and attach `extensions/esspi-launcher/release/esspi-launcher-0.4.0.vsix` and `SHA256SUMS`. Bitbucket is the configured marketplace source of the maintainers; pushing to GitHub does not update it.
- Rollback: tag `v0.1.0-beta.16` (never moved). A Beta.17 repository state is readable and writable by Beta.16: the optional ticket cleanup record, close-request records and extra launch fields are preserved untouched (see the rollback test). Beta.16 does not close terminals or retire monitors itself; a ticket completed under Beta.17 simply stays as it was left.
