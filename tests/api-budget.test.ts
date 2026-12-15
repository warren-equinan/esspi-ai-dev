// Beta.12: the provider request budget keeps a reserve for what a person asked for (approved publishing, PR comments, manual checks); a 429 is honoured by every caller; a retry after any
// failed request can never create a second pull request or post a second comment. Offline, against the fake Bitbucket API (tests/fake-bitbucket.mjs).
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { bitbucketCloud } from "../plugins/esspi-ai-dev/engine/bitbucket.ts";
import { advance, hostingOf, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { clearRateLimit, limitedFor, noteRateLimit, paceFor, paceLine, recordRequest, reserveOf, usedLastHour } from "../plugins/esspi-ai-dev/engine/ratebudget.ts";
import { forgetSecrets } from "../plugins/esspi-ai-dev/engine/util.ts";
import { commitIn, makeFixture, sh } from "./helpers.ts";

const TOKEN = "TESTTOKEN12345678";
const REF = { host: "bitbucket.org", owner: "acme", repo: "site" };
const here = import.meta.dirname;
const children: ChildProcess[] = [];
after(() => { for (const c of children) c.kill(); });

async function boot() {
  const child = spawn(process.execPath, [join(here, "fake-bitbucket.mjs"), TOKEN], { stdio: ["ignore", "pipe", "inherit"] }); children.push(child);
  const port = await new Promise<number>((res, rej) => { child.stdout!.once("data", (d) => { const m = /PORT (\d+)/.exec(String(d)); m ? res(Number(m[1])) : rej(new Error("no port")); }); });
  const base = `http://127.0.0.1:${port}`;
  const ctl = async (p: string, body?: unknown) => (await fetch(`${base}/__ctl/${p}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) })).json();
  const fake = { base, state: (b: unknown) => ctl("state", b), rule: (r: unknown) => ctl("rule", r), reset: () => ctl("reset", {}), log: () => ctl("log") as Promise<Array<{ method: string; path: string; query: string; body?: any }>> };
  const dir = mkdtempSync(join(tmpdir(), "esspi-cred-")); chmodSync(dir, 0o700);
  const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 1, credentials: { "bitbucket.org/acme/site": { type: "repository-access-token", token: TOKEN, apiBase: `${base}/2.0` } } }), { mode: 0o600 }); chmodSync(file, 0o600);
  process.env.ESSPI_CREDENTIALS_FILE = file; forgetSecrets();
  const f = makeFixture(); const store = openStore(f.work);
  setProviderOverride(null);
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  store.mutate((s) => { Object.assign(s.repo!, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "site" }); s.tasks[t.id]!.hosting = hostingOf(s.repo!); });
  const key = bitbucketCloud.budgetKey!(REF)!;
  return { fake, f, store, t, key };
}
const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
function approved(store: ReturnType<typeof openStore>, t: { runDir: string; worktree: string; team: string }) {
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, t.team, join(t.runDir, "plan.md"), ["header.tsx"]);
  assert.ok(recordDecision(store, { team: t.team, type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "header.tsx", "export const Header = 1;\n");
  advance(store, t.team, "VERIFYING"); verifyRecord(store, t.team, PASS);
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  const r = reportPrepare(store, t.team, { title: "Add header", bodyFile: join(t.runDir, "body.md") });
  assert.ok(recordDecision(store, { team: t.team, type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) }).ok);
}
const writes = async (fake: Awaited<ReturnType<typeof boot>>["fake"]) => (await fake.log()).filter((l) => l.method === "POST");
/** Pull requests that REALLY exist on the fake (a rejected create request is in the log but is not one). */
const existing = async (fake: Awaited<ReturnType<typeof boot>>["fake"]) => ((await (await fetch(`${(fake as unknown as { base: string }).base}/__ctl/model`)).json()) as { prs: unknown[] }).prs.length;
const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}`);

test("the reserve: scheduled reads are paced against the budget minus a reserve for people-initiated requests; the default 800 keeps 50", () => {
  assert.equal(reserveOf(800), 50); assert.equal(reserveOf(100), 10); assert.equal(reserveOf(10), 1); assert.equal(reserveOf(1), 1);
  const base = 15_000;
  assert.equal(paceFor(599, 800, base).state, "normal"); assert.equal(paceFor(599, 800, base).intervalMs, base, "the 15 s interval is untouched below 80% of the scheduled share");
  const s = paceFor(675, 800, base); assert.equal(s.state, "stretched"); assert.ok(s.intervalMs > base && s.intervalMs < base * 10);
  assert.equal(paceFor(750, 800, base).state, "paused", "scheduled reads stop with 50 requests still unused");
  assert.equal(paceFor(750, 800, base).reserve, 50);
  assert.match(paceLine(paceFor(750, 800, base), "Bitbucket"), /the 50 kept back still cover publishing, comments and a manual refresh/);
  assert.match(paceLine(paceFor(675, 800, base), "Bitbucket"), /50 are kept back for publishing, comments and manual checks/);
  for (const b of [2, 3, 10, 50, 800, 5000]) { const p = paceFor(0, b, base); assert.ok(p.reserve >= 1 && p.reserve < b, `budget ${b} keeps a sane reserve`); }
});

test("a provider-requested pause is per credential, never longer than an hour, and ends by itself or when the provider answers again", () => {
  const key = `bitbucket:test-${Math.random()}`; const now = Date.now();
  assert.equal(limitedFor(key, now), 0);
  assert.equal(noteRateLimit(key, 120, now), 120); assert.equal(limitedFor(key, now + 1000), 119); assert.equal(limitedFor(key, now + 121_000), 0);
  noteRateLimit(key, undefined, now); assert.equal(limitedFor(key, now), 120, "a shorter later answer never shortens the pause");
  const k2 = `bitbucket:test-${Math.random()}`;
  assert.equal(noteRateLimit(k2, undefined, now), 60, "no Retry-After: a conservative minute"); assert.equal(noteRateLimit(k2, 99999, now), 3600, "never more than an hour");
  clearRateLimit(k2); assert.equal(limitedFor(k2), 0);
});

test("at the scheduled limit the monitor stops reading, yet approved publishing and a manual check still go out from the reserve", async () => {
  const { fake, store, t, key } = await boot();
  approved(store, t);
  recordRequest(key, 750);                                                          // the scheduled share of the default 800 budget is used up
  assert.equal(usedLastHour(key), 750);
  const out = publish(store, "1");
  assert.equal(out.created, true, "publishing is never paced");
  assert.equal((await writes(fake)).length, 1);
  const before = (await fake.log()).length;
  tick(store, { force: true, scheduled: true });
  assert.equal((await fake.log()).length, before, "a scheduled cycle sends nothing while paused");
  assert.equal(store.read().monitor.pace?.state, "paused"); assert.equal(store.read().monitor.pace?.reserve, 50);
  tick(store, { force: true });
  assert.ok((await fake.log()).length > before, "a manual check still reads");
});

test("HTTP 429 during publish, at each step: nothing is created, the approval and the pushed branch survive, no request is sent until Retry-After is over, and the retry makes exactly ONE pull request", async () => {
  for (const step of [/^GET \/2\.0\/repositories\/acme\/site$/, /^GET \/2\.0\/repositories\/acme\/site\/pullrequests\?q=/, /^POST \/2\.0\/repositories\/acme\/site\/pullrequests$/]) {
    const { fake, f, store, t, key } = await boot();
    approved(store, t);
    await fake.rule({ match: step.source, status: 429, headers: { "retry-after": "120" }, times: 1 });
    throwsCode(() => publish(store, "1"), "RATE_LIMITED", /Wait about 120s.*sends no request/s);
    assert.equal(store.task(t.id).state, "PUBLISHING", "approved and retryable");
    assert.equal(await existing(fake), 0, "no pull request was created");
    const sent = (await fake.log()).length;
    throwsCode(() => publish(store, "1"), "RATE_LIMITED");                         // an eager retry
    assert.equal((await fake.log()).length, sent, "while the provider's Retry-After runs, no request is sent at all");
    assert.ok(limitedFor(key) > 100);
    clearRateLimit(key);                                                           // Retry-After has passed
    const out = publish(store, "1");
    assert.equal(out.created, true); assert.equal(await existing(fake), 1, `exactly one pull request after the retry (step ${step.source})`);
    assert.match(sh(f.work, "ls-remote", "--heads", "origin", t.branch), new RegExp(t.branch), "the branch was pushed once, never forced");
    assert.equal(store.task(t.id).state, "WAITING_CI");
  }
});

test("a lost or failed answer to the pull request creation cannot cause a second pull request: publish says it MAY exist, and the retry adopts it", async () => {
  const { fake, store, t } = await boot();
  approved(store, t);
  await fake.rule({ match: "^POST .*/pullrequests$", afterHandle: true, status: 503, body: { type: "error", error: { message: "gateway timeout" } }, times: 1 });
  throwsCode(() => publish(store, "1"), "PR_CREATE", /MAY exist.*do not create it by hand.*never creates a second/s);
  assert.equal(store.task(t.id).state, "PUBLISHING");
  assert.equal(await existing(fake), 1, "the pull request really was created");
  const out = publish(store, "1");
  assert.equal(out.created, false, "adopted, not created"); assert.equal(out.pr.number, 100);
  assert.equal((await writes(fake)).length, 1, "still ONE create request in total"); assert.equal(await existing(fake), 1);
  assert.equal(store.task(t.id).pr?.number, 100); assert.equal(store.task(t.id).state, "WAITING_CI");
});

test("a pull request comment is posted once however often it is retried, including after a 429 on the post", async () => {
  const { fake, key } = await boot();
  await fake.state({ prs: [{ id: 7, title: "x", state: "OPEN", branch: "feature/x", head: "abcdef123456" }] });
  await fake.rule({ match: "^POST .*/pullrequests/7/comments$", status: 429, headers: { "retry-after": "30" }, times: 1 });
  const first = bitbucketCloud.commentPr!(REF, 7, "Conflict resolved.", "<!-- esspi:k1 -->");
  assert.equal(first.ok, false); assert.equal(first.kind, "rate-limit");
  assert.equal((await fake.log()).filter((l) => l.method === "POST").length, 1);
  const sent = (await fake.log()).length;
  const during = bitbucketCloud.commentPr!(REF, 7, "Conflict resolved.", "<!-- esspi:k1 -->");
  assert.equal(during.ok, false); assert.equal(during.kind, "rate-limit"); assert.equal((await fake.log()).length, sent, "nothing is sent while Retry-After runs");
  clearRateLimit(key);
  assert.deepEqual(bitbucketCloud.commentPr!(REF, 7, "Conflict resolved.", "<!-- esspi:k1 -->").data, { posted: true });
  assert.deepEqual(bitbucketCloud.commentPr!(REF, 7, "Conflict resolved.", "<!-- esspi:k1 -->").data, { posted: false }, "the marker is found: not posted again");
  assert.equal((await fake.log()).filter((l) => l.method === "POST" && /comments/.test(l.path)).length, 2, "one rejected attempt and one posted comment, nothing more");
});

test("during a rate limit: scheduled checks send nothing; a check the developer asked for makes ONE attempt and reports honestly (never clean, never a loop); approved publishing waits; the 15 s schedules are unchanged", async () => {
  const { fake, store, t, key } = await boot();
  approved(store, t); publish(store, "1");
  await fake.rule({ match: "^GET /2\\.0/repositories/acme/site/pullrequests", status: 429, headers: { "retry-after": "90" }, times: 2 });
  tick(store, { force: true });                                                     // the manual check meets the 429
  const reads = async () => (await fake.log()).filter((l) => l.method === "GET" && /pullrequests/.test(l.path)).length;
  const afterFirst = await reads();
  assert.equal(store.read().monitor.api?.kind, "rate-limit"); assert.ok(limitedFor(key) > 60);
  assert.notEqual(store.task(t.id).pr?.ci, "PASSING", "unavailable is never reported as passing");
  assert.equal(store.task(t.id).state, "WAITING_CI");
  tick(store, { force: true, scheduled: true });
  assert.equal(await reads(), afterFirst, "a scheduled cycle sends nothing while Retry-After runs");
  tick(store, { force: true });
  assert.equal(await reads(), afterFirst + 1, "the developer's own check makes exactly one attempt, not a loop");
  assert.ok(limitedFor(key) > 60, "its 429 only extends the pause");
  const cfg = store.config(); assert.equal(cfg.pollIntervalSeconds, 15); assert.equal(cfg.prPollSeconds, 15);
  assert.equal(await existing(fake), 1, "and through all of it there is still one pull request");
});
