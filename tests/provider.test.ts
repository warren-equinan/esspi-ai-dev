import assert from "node:assert/strict";
import { chmodSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { github, parseRemote, providerIdFor } from "../plugins/esspi-ai-dev/engine/provider.ts";
import { redact } from "../plugins/esspi-ai-dev/engine/util.ts";
import { remotes } from "../plugins/esspi-ai-dev/engine/git.ts";
import { discover } from "../plugins/esspi-ai-dev/scripts/setup-project.ts";
import { openStore } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { makeFixture, sh } from "./helpers.ts";

function ghShim(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ghshim-"));
  const f = join(dir, "gh"); writeFileSync(f, `#!/bin/sh\n${script}\n`); chmodSync(f, 0o755);
  process.env.ESSPI_GH_BIN = f; return f;
}
// Fake tokens are assembled at runtime so that no token-shaped string exists in any committed file (secret scanners / push protection would flag it).
const FAKE_PAT = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz", "0123456789"].join("");
const FAKE_OAUTH = ["gho", "_", "abcdefghijklmnopqrstuvwxyz", "0123456789"].join("");
const REF = { host: "github.com", owner: "acme", repo: "site" };

test("remote parsing: https, ssh, ssh://, enterprise host, embedded credentials are discarded", () => {
  assert.deepEqual(parseRemote("https://github.com/acme/site.git"), REF);
  assert.deepEqual(parseRemote("git@github.com:acme/site.git"), REF);
  assert.deepEqual(parseRemote("ssh://git@github.com/acme/site"), REF);
  assert.deepEqual(parseRemote(`https://${FAKE_PAT}@github.com/acme/site.git`), REF);
  assert.equal(parseRemote("https://ghe.corp.example.com/acme/site.git")?.host, "ghe.corp.example.com");
  assert.equal(parseRemote("/local/path/repo.git"), null);
  assert.equal(providerIdFor("github.com"), "github");
  assert.equal(providerIdFor("ghe.corp.example.com"), "unknown");
  assert.equal(providerIdFor("ghe.corp.example.com", ["ghe.corp.example.com"]), "github");
  assert.equal(providerIdFor("bitbucket.org"), "bitbucket-cloud");
  assert.equal(providerIdFor("git.corp.example.com"), "unknown");                         // a host that merely looks like another is never guessed
});

test("credentials never survive redaction (URLs, tokens, auth headers) and `git remote -v` output is redacted", () => {
  const dirty = `fatal: https://user:s3cret@github.com/a/b ${FAKE_OAUTH} Authorization: Bearer abc.def`;
  const clean = redact(dirty);
  assert.doesNotMatch(clean, new RegExp(`s3cret|${FAKE_OAUTH}|abc\\.def`));
  const f = makeFixture();
  sh(f.work, "remote", "set-url", "origin", "https://me:hunter2@github.com/acme/site.git");
  assert.doesNotMatch(JSON.stringify(remotes(f.work)), /hunter2/);
});

test("gh adapter: auth status (never prints tokens), repo validation, PR normalisation incl. squash merge and CI roll-up", () => {
  ghShim(`case "$*" in
  "--version") echo "gh version 2.45.0";;
  "auth status --hostname github.com") echo "github.com"; echo "  ✓ Logged in to github.com account dev-user (keyring)"; echo "  - Token: ${FAKE_OAUTH}";;
  "auth status --hostname other.example") echo "not logged in" >&2; exit 1;;
  repo\\ view*) echo '{"nameWithOwner":"acme/site","defaultBranchRef":{"name":"main"},"viewerPermission":"WRITE"}';;
  pr\\ view\\ 1*) echo '{"number":1,"url":"https://github.com/acme/site/pull/1","state":"MERGED","mergedAt":"2026-12-01T00:00:00Z","mergeCommit":{"oid":"abc123"},"baseRefName":"main","headRefOid":"def","mergeable":"UNKNOWN","reviewDecision":"APPROVED","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]}';;
  pr\\ view\\ 2*) echo '{"number":2,"state":"OPEN","mergedAt":null,"statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE"},{"status":"IN_PROGRESS"}]}';;
  pr\\ view\\ 3*) echo '{"number":3,"state":"OPEN","statusCheckRollup":[{"status":"IN_PROGRESS"}]}';;
  pr\\ view\\ 4*) echo '{"number":4,"state":"OPEN","statusCheckRollup":[]}';;
  pr\\ view\\ 5*) echo "HTTP 502" >&2; exit 1;;
  pr\\ create*) echo "https://github.com/acme/site/pull/42";;
  *) echo "unexpected: $*" >&2; exit 9;;
esac`);
  assert.equal(github.tooling().ok, true);
  const a = github.authStatus("github.com");
  assert.ok(a.ok); assert.equal(a.data?.account, "dev-user"); assert.doesNotMatch(a.detail, /gho_/);
  const bad = github.authStatus("other.example");
  assert.equal(bad.ok, false); assert.match(bad.detail, /gh auth login --hostname other\.example --web/);   // human-run login instructions
  assert.equal(github.validateRepo(REF).data?.viewerPermission, "WRITE");
  const merged = github.getPr(REF, 1).data!;
  assert.equal(merged.state, "MERGED"); assert.equal(merged.mergeCommit, "abc123"); assert.equal(merged.ci, "PASSING");
  assert.equal(github.getPr(REF, 2).data!.ci, "FAILING");
  assert.equal(github.getPr(REF, 3).data!.ci, "PENDING");
  assert.equal(github.getPr(REF, 4).data!.ci, "UNKNOWN");                                                // no checks reported is NOT passing
  const err = github.getPr(REF, 5);
  assert.equal(err.ok, false); assert.match(err.detail, /unknown/i);                                       // API error -> unknown, not clean
  assert.deepEqual(github.createPr(REF, { head: "h", base: "main", title: "t", body: "b" }).data, { number: 42, url: "https://github.com/acme/site/pull/42" });
});

test("gh missing: reported with an install proposal, nothing is installed", () => {
  process.env.ESSPI_GH_BIN = "/nonexistent/gh";
  const t = github.tooling();
  assert.equal(t.ok, false); assert.match(t.detail, /install/i);
  delete process.env.ESSPI_GH_BIN;
});

test("setup discovery is read-only and idempotent: reports missing Blueprint/CI/tests/remote host honestly, writes nothing", () => {
  const f = makeFixture();
  rmSync(join(f.work, "blueprint"), { recursive: true, force: true });          // a project with no AI Blueprint at all (the fixture's default baseline has one)
  const store = openStore(f.work);
  const before = sh(f.work, "status", "--porcelain");
  const a = discover(store.ctx, { network: false, blueprintCli: false });
  const b = discover(store.ctx, { network: false, blueprintCli: false });
  assert.deepEqual(a, b);
  assert.equal(a.blueprint.state, "missing");
  assert.ok(a.needsApproval.some((x) => /Blueprint/.test(x)));
  assert.ok(a.notes.some((x) => /No CI workflow/.test(x)), "a missing CI workflow is a warning, never an approval or a blocker");
  assert.ok(!a.needsApproval.some((x) => /CI/.test(x)));
  assert.equal(a.project.hasTests, true);
  assert.equal(a.remote.provider, "unknown");
  assert.equal(sh(f.work, "status", "--porcelain"), before);
});
