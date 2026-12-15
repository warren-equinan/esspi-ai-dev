// Found in the live Bitbucket test: a stale CI result shown as if current, and GitHub command names on a Bitbucket repository's request counter.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { prCell, prReportLine } from "../plugins/esspi-ai-dev/engine/display.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";

const withPr = (pr: Partial<NonNullable<Task["pr"]>> | undefined) => ({ pr: pr as Task["pr"] });

test("a CI result next to a PR that could not be read is labelled 'last known' and can never be mistaken for the current state", () => {
  assert.equal(prCell(withPr({ number: 5, state: "OPEN", ci: "PASSING" })), "#5 OPEN ci:PASSING");
  assert.equal(prCell(withPr({ number: 5, state: "UNKNOWN", ci: "PASSING" })), "#5 UNKNOWN (last known ci:PASSING)");        // the live case: the credential was missing
  assert.equal(prCell(withPr({ number: 5, state: "OPEN", ci: "FAILING", lastError: "Bitbucket is not answering" })), "#5 OPEN (last known ci:FAILING)");   // an error on a PR whose state is still the old one
  assert.equal(prCell(withPr({ number: 5, state: "UNKNOWN" })), "#5 UNKNOWN");                                              // nothing was ever known: nothing is claimed
  assert.equal(prCell(withPr({ number: 5, state: "MERGED", ci: "PASSING" })), "#5 MERGED ci:PASSING");
  assert.equal(prCell(withPr(undefined)), "-");
  assert.equal(prCell(withPr({ state: "OPEN", ci: "PASSING" })), "-", "no PR number: no PR");
  assert.doesNotMatch(prCell(withPr({ number: 1, state: "UNKNOWN", ci: "PASSING" })), /(?<!last known )ci:PASSING/, "'ci:PASSING' appears only inside the 'last known' label");
});

test("the report line applies the same rule to the CI result and the review decision", () => {
  assert.equal(prReportLine(withPr({ url: "https://h/p/5", state: "OPEN", ci: "PASSING", reviewDecision: "APPROVED" })), "  PR: https://h/p/5 (OPEN, ci PASSING, review APPROVED)");
  assert.equal(prReportLine(withPr({ url: "https://h/p/5", state: "UNKNOWN", ci: "PASSING", reviewDecision: "APPROVED" })), "  PR: https://h/p/5 (UNKNOWN, ci PASSING last known, review APPROVED last known)");
  assert.equal(prReportLine(withPr({ url: "https://h/p/5", state: "OPEN" })), "  PR: https://h/p/5 (OPEN, ci ?, review none)");
  assert.equal(prReportLine(withPr(undefined)), "  PR: none");
});

test("what the monitor and status print names no GitHub command: Bitbucket operations are not labelled as 'gh pr view'", () => {
  const engine = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "engine");
  for (const f of ["cli.ts", "monitor.ts", "watcher.ts", "notify.ts", "livemon.ts", "display.ts"]) {
    assert.doesNotMatch(readFileSync(join(engine, f), "utf8"), /gh pr view/, `${f} must describe provider PR reads neutrally`);
  }
  assert.match(readFileSync(join(engine, "cli.ts"), "utf8"), /provider PR reads \$\{c\.prView\}/, "the request counter says 'provider PR reads'");
});

test("`esspi status` and `esspi report` really use the 'last known' rule (nobody prints the CI result by hand any more)", () => {
  const cli = readFileSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "engine", "cli.ts"), "utf8");
  assert.match(cli, /prCell\(t\)/); assert.match(cli, /prReportLine\(t\)/);
  assert.doesNotMatch(cli, /ci:\$\{t\.pr\.ci\}/, "the status row must not print the stored CI result directly");
  assert.doesNotMatch(cli, /ci \$\{t\.pr\.ci \?\? "\?"\}/, "the report must not print the stored CI result directly");
});
