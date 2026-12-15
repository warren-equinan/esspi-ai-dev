// Beta.12 parity: the same approval-gated workflow on Bitbucket Cloud (against the fake API in tests/fake-bitbucket.mjs): nothing is published without approval, ESSPI never merges, and
// a PR merged by a human is noticed. Also: setup does not try to create GitHub Actions for a Bitbucket repository.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, hostingOf, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { allowedFor, assessCommitted, hasCi, PIPELINES_PATH, type Committed } from "../plugins/esspi-ai-dev/engine/setup-plan.ts";
import { forgetSecrets } from "../plugins/esspi-ai-dev/engine/util.ts";
import { commitIn, makeFixture, sh } from "./helpers.ts";

const TOKEN = "TESTTOKEN12345678";
const here = import.meta.dirname;
const children: ChildProcess[] = [];
after(() => { for (const c of children) c.kill(); });

async function startFake() {
  const child = spawn(process.execPath, [join(here, "fake-bitbucket.mjs"), TOKEN], { stdio: ["ignore", "pipe", "inherit"] }); children.push(child);
  const port = await new Promise<number>((res, rej) => { child.stdout!.once("data", (d) => { const m = /PORT (\d+)/.exec(String(d)); m ? res(Number(m[1])) : rej(new Error("no port")); }); });
  const base = `http://127.0.0.1:${port}`;
  const ctl = async (p: string, body?: unknown) => (await fetch(`${base}/__ctl/${p}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) })).json();
  return { base, state: (b: unknown) => ctl("state", b), log: () => ctl("log") as Promise<Array<{ method: string; path: string; body?: any }>> };
}

async function boot() {
  const fake = await startFake();
  const dir = mkdtempSync(join(tmpdir(), "esspi-cred-")); chmodSync(dir, 0o700);
  const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 1, credentials: { "bitbucket.org/acme/site": { type: "repository-access-token", token: TOKEN, apiBase: `${fake.base}/2.0` } } }), { mode: 0o600 }); chmodSync(file, 0o600);
  process.env.ESSPI_CREDENTIALS_FILE = file; forgetSecrets();
  const f = makeFixture(); const store = openStore(f.work);
  setProviderOverride(null);
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  store.mutate((s) => { Object.assign(s.repo!, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "site" }); s.tasks[t.id]!.hosting = hostingOf(s.repo!); });   // the fixture's remote is a local path; this is what connecting a Bitbucket remote records
  return { fake, f, store, t, file };
}
const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
function toApproval(store: ReturnType<typeof openStore>, t: { runDir: string; worktree: string; team: string }) {
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, t.team, join(t.runDir, "plan.md"), ["header.tsx"]);
  assert.ok(recordDecision(store, { team: t.team, type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "header.tsx", "export const Header = 1;\n");
  advance(store, t.team, "VERIFYING");
  assert.equal(verifyRecord(store, t.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  return reportPrepare(store, t.team, { title: "Add header", bodyFile: join(t.runDir, "body.md") });
}

test("Bitbucket full path: nothing is sent without PR Creation Approval; with it the branch is pushed (never forced) and ONE pull request is created; ESSPI never merges", async () => {
  const { fake, f, store, t } = await boot();
  const r = toApproval(store, t);
  assert.throws(() => publish(store, "1"), /PR Creation Approval/);
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch), "", "no push without approval");
  assert.deepEqual(await fake.log(), [], "no Bitbucket request without approval");
  assert.ok(recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) }).ok);
  const out = publish(store, "1");
  assert.equal(out.created, true);
  assert.match(sh(f.work, "ls-remote", "--heads", "origin", t.branch), new RegExp(t.branch));
  const log = await fake.log();
  const writes = log.filter((l) => l.method !== "GET");
  assert.equal(writes.length, 1, "exactly one write to Bitbucket"); assert.equal(writes[0]!.method, "POST"); assert.match(writes[0]!.path, /\/pullrequests$/);
  assert.equal(writes[0]!.body.destination.branch.name, "main"); assert.equal(writes[0]!.body.source.branch.name, t.branch);
  assert.ok(!log.some((l) => /merge|decline|approve|request-changes/.test(l.path)), "no merge, decline or approve request exists");
  const done = store.task(t.id);
  assert.equal(done.state, "WAITING_CI"); assert.equal(done.pr?.number, 100);
  assert.deepEqual(done.hosting, { provider: "bitbucket-cloud", host: "bitbucket.org", repo: "acme/site" });
  assert.throws(() => advance(store, "1", "COMPLETED" as never), /cannot move/);
});

test("Bitbucket: when the branch already has a pull request, publish adopts it instead of creating a duplicate", async () => {
  const { fake, store, t } = await boot();
  const r = toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) });
  await fake.state({ prs: [{ id: 55, title: "Add header", state: "OPEN", branch: t.branch, head: "abcdef123456" }] });
  publish(store, "1");
  assert.equal(store.task(t.id).pr?.number, 55);
  assert.equal((await fake.log()).filter((l) => l.method === "POST").length, 0, "no second pull request");
});

test("Bitbucket: a pull request merged by a human is noticed and completes the task; a declined one does not", async () => {
  const { fake, store, t } = await boot();
  const r = toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) });
  publish(store, "1");
  const open = { id: 100, title: "Add header", state: "OPEN", branch: t.branch, head: sh(t.worktree, "rev-parse", "HEAD") };
  await fake.state({ prs: [open] });
  tick(store, { force: true });
  assert.equal(store.task(t.id).state, "WAITING_CI");
  await fake.state({ prs: [{ ...open, state: "DECLINED" }] });
  tick(store, { force: true });
  assert.notEqual(store.task(t.id).state, "COMPLETED", "declined is not merged");
  await fake.state({ prs: [{ ...open, state: "MERGED", closed_on: "2026-05-01T12:00:00Z", merge_commit: sh(t.worktree, "rev-parse", "HEAD") }] });
  tick(store, { force: true });
  assert.equal(store.task(t.id).state, "COMPLETED", "provider-confirmed merge completes the task");
  assert.ok(!(await fake.log()).some((l) => l.method !== "GET" && !/\/pullrequests$/.test(l.path)), "ESSPI only ever read, apart from creating the PR");
});

test("Bitbucket: without a usable credential nothing is pushed and the message says how to create one (and never asks for a secret in chat)", async () => {
  const { f, store, t, file } = await boot();
  const r = toApproval(store, t);
  recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) });
  writeFileSync(file, JSON.stringify({ version: 1, credentials: {} }));
  assert.throws(() => publish(store, "1"), /credentials\.json|credential/);
  assert.equal(sh(f.work, "ls-remote", "--heads", "origin", t.branch), "", "no push without a working credential");
  assert.equal(store.task(t.id).state, "PUBLISHING", "nothing lost; publish can be retried");
});

test("setup on a Bitbucket repository: Verify without /ci, no GitHub Actions allowed, an existing Pipelines file is reused, a missing one is only a warning", () => {
  assert.equal(hasCi([PIPELINES_PATH], "bitbucket-cloud"), true);
  assert.equal(hasCi([".github/workflows/ci.yml"], "bitbucket-cloud"), false, "GitHub Actions do not count on Bitbucket");
  assert.equal(hasCi([".github/workflows/ci.yml"], "github"), true);
  assert.ok(allowedFor("github").some((re) => re.test(".github/workflows/ci.yml")));
  assert.ok(!allowedFor("bitbucket-cloud").some((re) => re.test(".github/workflows/ci.yml")), "a Bitbucket setup may never add GitHub Actions");
  const mk = (paths: string[]): Committed => ({ ref: "x", paths: new Set(paths), read: (p) => (p === "package.json" ? '{"scripts":{"test":"echo ok"}}' : p === "AGENTS.md" ? "Verify: npm test\n" : null) });
  const none = assessCommitted(mk(["package.json", "AGENTS.md"]), "abc", "bitbucket-cloud");
  const item = none.items.find((i) => i.key === "ci")!;
  assert.match(item.label, /Bitbucket Pipelines/); assert.equal(item.level, "warning"); assert.match(JSON.stringify(item), /never adds GitHub Actions/);
  const have = assessCommitted(mk(["package.json", "AGENTS.md", PIPELINES_PATH]), "abc", "bitbucket-cloud");
  assert.match(JSON.stringify(have.items.find((i) => i.key === "ci")), /reused as it is/);
});
