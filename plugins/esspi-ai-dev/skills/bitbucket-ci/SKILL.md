---
name: bitbucket-ci
description: ESSPI's Bitbucket counterpart of AI Blueprint's /ci. Used only by the Setup Agent, from the setup brief, inside the setup worktree: defines ONE Verify command and proposes bitbucket-pipelines.yml when it is missing. Not a command to type; run /esspi-ai-dev:setup instead.
disable-model-invocation: true
---

# bitbucket-ci: set up one Verify command and Bitbucket Pipelines checks

This is the Bitbucket counterpart of AI Blueprint's `/ci` (which only produces GitHub Actions). It follows the same principles: inspect first, one Verify recipe shared by local work and CI, reuse what exists, never invent checks, never touch remote settings.

**Where it may run.** Only when the Setup Agent reads this file because the setup brief says so, inside the setup worktree named in the brief. If you were started any other way (a developer typed this name, a team session, the main checkout), stop and say: "Run /esspi-ai-dev:setup; it proposes the change and waits for your approval first." Change nothing.

**Where it stands in setup.** The developer already approved the setup scope (the proposal id) that lists this step, and ESSPI publishes the result as the ONE setup pull request that a human merges. This skill therefore only prepares files in the worktree. It never commits, pushes, opens a pull request, enables anything in Bitbucket or runs a pipeline. There is no second approval and no separate workflow.

## Step 1: inspect without changing anything
Read enough to learn the real project; assume nothing from this document's examples.
- `AGENTS.md` (Commands, any documented `Verify:` line), `CLAUDE.md`, README, `blueprint/` project context and coding standards.
- Manifests and task runners: `package.json`, `Makefile`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `pom.xml`, `build.gradle*`, `*.csproj`, `composer.json`, `Gemfile`, `mix.exs`, and so on.
- Lockfiles and what they imply (package manager, and which install command is lockfile-safe).
- Existing typecheck, test, lint and build commands, test configuration and real test files.
- Runtime version files (`.nvmrc`, `.node-version`, `.python-version`, `.tool-versions`, `go.mod`, `rust-toolchain.toml`, `engines`, `volta`) and Dockerfiles or devcontainers that name an image.
- `bitbucket-pipelines.yml` if present, any other CI configuration (`.github/workflows`, `.gitlab-ci.yml`, `Jenkinsfile`, `azure-pipelines.yml`, ...) and the default branch (`git symbolic-ref refs/remotes/<remote>/HEAD`, else the branch the brief names).
Do not run installs or edit files during inspection.

## Step 2: define ONE Verify command (reuse before creating)
- If `AGENTS.md` already has a `Verify:` line, keep it exactly as it is and use it. Never replace or weaken it.
- Otherwise build one command only from checks that already exist, in this order: typecheck, lint (only if the project already runs it), tests (only with a configured runner and real tests), build. Omit what is missing. Do not install a runner, invent a test suite or add a placeholder.
- JavaScript or TypeScript: add or reuse a package script named `verify` and call it with the detected package manager. Other stacks: the project's own task runner (`make verify`, `./gradlew check`, `cargo test && cargo build --locked`, `pytest`, `dotnet test`, ...) or the smallest clear combined command. Document the exact invocation as `Verify:` in the Commands section of `AGENTS.md`, adding to the file, never rewriting it.
- If no meaningful check exists, stop, explain what is missing and use the brief's exception route (`esspi setup-exception "<reason>"`). Never create a pipeline that always passes.

## Step 3: reuse or propose the pipeline
**An existing `bitbucket-pipelines.yml` is the developer's file. Do not modify, reformat, reorder or delete it.** Read it, explain in your report what it runs, and say whether it already runs the Verify command or an equivalent. If you think it should change, put the exact proposed diff in your report as a suggestion for a human to apply later; do not apply it.

Only when the file does not exist, create `bitbucket-pipelines.yml` at the repository root containing only what the detected project needs:
- `image:` a Docker image that matches the project's detected runtime and version (from the version files above, never a guess and never `latest`). If the runtime or version cannot be determined, ask the developer once, or leave the image out of the file and report the pipeline as NOT prepared.
- Triggers: pull requests (`pull-requests: '**'`) and pushes to the detected default branch. If the default branch cannot be identified, ask before writing the branch trigger.
- One step named `Verify` whose `script` is: the lockfile-safe dependency install for the detected package manager (omit it when the stack needs none), then the exact `Verify:` command from `AGENTS.md`.
- A `caches:` entry only for the detected package manager's standard cache, and a modest `max-time` (for example 10 to 15 minutes).
- Nothing else. In particular **never**: `size: 2x` or larger, `services:` (including `docker`), `deployment:`, `trigger: manual` deploy steps, scheduled or custom pipelines, self-hosted `runs-on`, pipes that publish or deploy, matrices, coverage, browser tests or security scans (the developer may add those later). Never put a secret, token, password, key or credential in the file; if the project's checks need one, say so in your report and name a repository variable the developer can create themselves.
Do not create `.github/workflows` or any other CI file for a Bitbucket repository.

## Step 4: prove it locally, and be honest about what that proves
Run the exact `Verify:` command locally in the setup worktree. If it fails, report the failing part and stop; do not weaken the command or describe CI as ready. Validate the YAML you wrote parses (for example with a one-line parser the project already has available); do not install anything to do so.
A passing local run proves the recipe against this worktree, not a clean checkout and not Bitbucket's runner. Until Pipelines has actually run on Bitbucket and reported a result, describe CI as **prepared, not verified**. If you could not check something (the YAML, the image, the version, whether Pipelines is enabled), say **unknown**, never "should work".

## Step 5: report
Finish with a short report: existing CI found and whether it was left untouched; the exact `Verify:` command; checks included and omitted (and why); files created or changed; the local Verify result; and these reminders for the developer, verbatim in substance:
- Bitbucket Pipelines must be **enabled by a person** in Repository settings > Pipelines > Settings. ESSPI does not and cannot enable it, and nothing in this setup changes any repository setting.
- Pipelines uses build minutes that depend on the workspace plan; ESSPI chose no paid options.
- Requiring a successful build before merge is a separate branch-restriction choice in Bitbucket, made by a human after the first green run.
- ESSPI shows CI as **unknown** until a pipeline status exists for the pull request's commit.

## Rules
- Reuse before creating; preserve every existing file and pipeline.
- Never invent checks, tests or a passing placeholder.
- Never expose, request or write credentials, tokens, emails or secrets; never read the ESSPI credential file.
- Never commit, push, merge, open a pull request, enable Pipelines or change repository settings, variables or branch restrictions.
- Never modify AI Blueprint's own skills or files other than the project files named above.
- Keep one exact Verify command, shared by local work and CI.
