# ESSPI AI-Dev benchmark (Phase 7)

Purpose: measure ESSPI AI-Dev against Isaac's ai-dev **on identical project snapshots and tasks**, with real numbers only.
This folder is dev tooling; it is not part of the installed plugin.

**Status: the harness is built and tested with a simulated `claude` (no spend). It has NOT been run against real models, so there
are no benchmark results yet, and nothing in this repo claims any.** A real run needs a project, tasks and a spending decision.

## What is measured
| Metric | Source |
|---|---|
| Input / output / cache-read / cache-write tokens, per model (sub-agents and helper models included) | Claude Code's own `--output-format json` report (`modelUsage`) |
| Cost (USD) | Claude Code's own `total_cost_usd` (never estimated from a price table) |
| Wall time, API time, number of Claude calls and turns | same report + the harness clock |
| Agent calls by role, revision cycles, approvals, state timeline | ESSPI's own recorded state (`esspi metrics`); Isaac: n/a unless his status exposes it |
| Quality: verify command, per-task acceptance checks, regression vs the pristine snapshot, files/lines changed | **the harness runs these itself** on the produced code; an arm's claim of success is never trusted |
| Human interventions | count of scripted replies (approvals) and "continue" nudges |
| Preview resource use (RSS, CPU) | `bench/preview-resources.ts`, reported separately from model usage |

**Not measured (printed as n/a):** real approval wait and developer QA time (a scripted developer approves instantly), human code-review
quality, benefits of cross-terminal workflow. Do not read "elapsed" as what a person would experience.

## Fairness rules (enforced by the harness)
1. Every run starts from a fresh byte-identical copy of one prepared template of the same commit; the template's own `verify` result is the baseline for regressions.
2. Same model setting, same budget caps, same allowed-tools list, same permission mode for every arm (they are suite-level settings).
3. Same endpoint: *verified work ready for the developer's final approval, nothing pushed or merged*. ESSPI: `WAITING_PR_CREATION_APPROVAL`. Isaac: `land-pending`.
4. Arm-specific setup (ESSPI: Blueprint only; Isaac: his `/ai-dev:setup` files and build-plan items) is done once, outside the measured runs, and reported separately.
5. Parallel and single-team runs are reported in separate tables.
6. Runs that fail, stall or hit a budget cap are kept and listed, never dropped. A cost ratio is shown only when **both** arms reached the endpoint with real costs.
7. Fewer than 3 repeats prints an explicit warning; model output varies run to run.

## Safety
- `--dry-run` prints the plan and the **maximum possible spend** (task-runs × per-task cap) and touches nothing.
- Real runs refuse to start without `--yes-spend`. Per-call (`--max-budget-usd`) and per-task caps bound every run.
- The Isaac arm refuses to run without `--allow-unvalidated-arms` until a live pilot has validated its driver (`validatedAgainstLiveRun: true`); if its status text is not understood the driver stops, it never guesses.
- With `ESSPI_BENCH_CLAUDE_BIN` set (tests) every result is stamped `simulated` and the report starts with a banner saying not to quote it.

## Running it
```sh
cp bench/suite.example.json my-suite.json     # fill in project path, tasks, verify command, plugin dirs, caps
node bench/run.ts --suite my-suite.json --dry-run                              # plan + hard spend cap, no side effects
node bench/run.ts --suite my-suite.json --arms esspi --repeats 1 --yes-spend   # small paid pilot FIRST (one task, one arm)
node bench/run.ts --suite my-suite.json --arms esspi,isaac --repeats 3 --yes-spend --allow-unvalidated-arms
node bench/run.ts --suite my-suite.json --mode parallel --repeats 3 --yes-spend ...   # parallel group (all tasks together)
node bench/report-cli.ts bench/results/<run>/                                   # regenerate REPORT.md from saved results
node bench/preview-resources.ts team1 --seconds 30                              # separate: what a running preview costs the machine
```
Per-run JSON (every Claude call with its own tokens/cost) and `REPORT.md` are written under `bench/results/<timestamp>/`.

## Cost expectation (real data point)
A one-word prompt to `claude -p` in this environment cost about **$0.07** (≈40k tokens of fixed context). A gated multi-agent task will
cost far more, and every arm pays this fixed overhead per call. Run the one-task pilot first and read its real cost before scaling.

## Known limits of the driver (why a pilot comes first)
- Not yet exercised against a live model: whether a headless `claude -p` session can enter the worktree (`EnterWorktree`) and run sub-agents
  with the chosen allowed-tools list and permission mode. The driver keeps every call in the snapshot's main checkout and reads state from the engine, so it
  does not depend on re-rooting, but a pilot must confirm the agents get past permission prompts in headless mode.
- The Isaac probe matches stage names from his source in `ai-dev-orch status` text; the format is unverified.
- ESSPI's `ready for PR approval` endpoint requires the agent to reach verification and report; a model that stalls ends as `STALLED` (counted, listed).
