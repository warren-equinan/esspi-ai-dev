// Beta.12: Bitbucket Cloud against a FAKE Bitbucket API running in its own process (tests/fake-bitbucket.mjs). Nothing here touches the real Bitbucket or any external repository.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { bitbucketCloud, ciOf, normalizeBitbucketPr, reviewDecisionOf } from "../plugins/esspi-ai-dev/engine/bitbucket.ts";
import { whyNotAllowed } from "../plugins/esspi-ai-dev/engine/httpallow.ts";
import { httpRequest, httpStats } from "../plugins/esspi-ai-dev/engine/httpsync.ts";
import { openStore, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { intervals, tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { clearRateLimit, paceFor, recordRequest, usedLastHour } from "../plugins/esspi-ai-dev/engine/ratebudget.ts";
import type { RepoRef } from "../plugins/esspi-ai-dev/engine/provider.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { forgetSecrets } from "../plugins/esspi-ai-dev/engine/util.ts";
import { makeFixture } from "./helpers.ts";

const TOKEN = "TESTTOKEN12345678";
const REF: RepoRef = { host: "bitbucket.org", owner: "acme", repo: "site" };
const here = import.meta.dirname;
const children: ChildProcess[] = [];
after(() => { for (const c of children) c.kill(); });

interface Fake { port: number; base: string; ctl: (path: string, body?: unknown) => Promise<unknown>; log: () => Promise<Array<{ method: string; path: string; query: string; auth: string; body?: unknown }>>; reset: () => Promise<void>; state: (b: unknown) => Promise<void>; rule: (b: unknown) => Promise<void> }
async function startFake(): Promise<Fake> {
  const child = spawn(process.execPath, [join(here, "fake-bitbucket.mjs"), TOKEN], { stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const port = await new Promise<number>((resolve, reject) => { child.stdout!.once("data", (d) => { const m = /PORT (\d+)/.exec(String(d)); m ? resolve(Number(m[1])) : reject(new Error("fake did not start")); }); child.once("error", reject); });
  const base = `http://127.0.0.1:${port}`;
  const ctl = async (path: string, body?: unknown) => (await fetch(`${base}/__ctl/${path}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) })).json();
  return { port, base, ctl, log: () => ctl("log") as never, reset: async () => { await ctl("reset", {}); }, state: async (b) => { await ctl("state", b); }, rule: async (b) => { await ctl("rule", b); } };
}

/** A private credential file (0600 in a 0700 folder) naming the fake as the API base, selected through ESSPI_CREDENTIALS_FILE. */
function useCredential(fake: Fake, entries?: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "esspi-cred-")); chmodSync(dir, 0o700);
  const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 1, credentials: entries ?? { "bitbucket.org/acme/site": { type: "repository-access-token", token: TOKEN, apiBase: `${fake.base}/2.0` } } }), { mode: 0o600 });
  chmodSync(file, 0o600);
  process.env.ESSPI_CREDENTIALS_FILE = file;
  forgetSecrets();
  const k = bitbucketCloud.budgetKey?.(REF); if (k) clearRateLimit(k);                 // tests share one account identity: a 429 pause from an earlier test must not leak into the next
  return file;
}
const pr = (id: number, branch: string, extra: Record<string, unknown> = {}) => ({ id, title: `PR ${id}`, state: "OPEN", branch, head: `${String(id).padStart(2, "0")}abcdef123456`, ...extra });

test("the provider talks to Bitbucket with the saved credential: auth, repo check, PR create, lookup in every state, no duplicate", async () => {
  const fake = await startFake(); useCredential(fake);
  const a = bitbucketCloud.authStatus("bitbucket.org", REF);
  assert.equal(a.ok, true, a.detail);
  assert.ok(!a.detail.includes(TOKEN), "the token is never in a message");
  const v = bitbucketCloud.validateRepo(REF);
  assert.equal(v.ok, true, v.detail);
  assert.equal(v.data?.defaultBranch, "main");
  const made = bitbucketCloud.createPr(REF, { head: "feature/x", base: "main", title: "Add x", body: "body" });
  assert.equal(made.ok, true, made.detail);
  assert.equal(made.data?.number, 100); assert.match(made.data!.url, /^https:\/\/bitbucket\.org\/acme\/site\/pull-requests\/100$/);
  const found = bitbucketCloud.findPrByBranch(REF, "feature/x");
  assert.equal(found.data?.number, 100, "the existing PR is found by its source branch, so ESSPI never creates a second one");
  assert.equal(found.data?.state, "OPEN");
  assert.equal(bitbucketCloud.findPrByBranch(REF, "feature/none").data, null);
  const log = await fake.log();
  assert.ok(log.every((l) => l.auth === "ok"), "every request carried the credential");
  assert.equal(log.filter((l) => l.method === "POST").length, 1, "exactly one write: the PR creation");
  assert.deepEqual((log.find((l) => l.method === "POST")!.body as { destination: unknown }).destination, { branch: { name: "main" } });
  // lookups see merged / declined / superseded PRs too (a branch whose PR was merged is not "no PR")
  await fake.state({ prs: [pr(1, "feature/m", { state: "MERGED", closed_on: "2026-03-01T10:00:00Z", merge_commit: "c0ffee1234567" }), pr(2, "feature/d", { state: "DECLINED" }), pr(3, "feature/s", { state: "SUPERSEDED" })] });
  const m = bitbucketCloud.findPrByBranch(REF, "feature/m").data!; assert.equal(m.state, "MERGED"); assert.equal(m.mergedAt, "2026-03-01T10:00:00Z"); assert.equal(m.mergeCommit, "c0ffee1234567");
  assert.equal(bitbucketCloud.getPr(REF, 2).data?.state, "CLOSED"); assert.equal(bitbucketCloud.getPr(REF, 3).data?.state, "CLOSED");
});

test("normalisation never invents good news: unknown states, missing merge time, CI without statuses and review without participants", () => {
  assert.equal(normalizeBitbucketPr({ id: 1, state: "MERGED" }).state, "UNKNOWN", "MERGED without any time is not trusted");
  assert.equal(normalizeBitbucketPr({ id: 1, state: "WEIRD" }).state, "UNKNOWN");
  assert.equal(normalizeBitbucketPr({ id: 1, state: "OPEN" }).mergeable, "UNKNOWN");
  assert.equal("reviewDecision" in normalizeBitbucketPr({ id: 1, state: "OPEN" }), false, "no participants returned: the review is unknown, not 'none'");
  assert.equal(ciOf([]), "UNKNOWN");
  assert.equal(ciOf([{ key: "a", state: "SUCCESSFUL" }]), "PASSING");
  assert.equal(ciOf([{ key: "a", state: "SUCCESSFUL" }, { key: "b", state: "INPROGRESS" }]), "PENDING");
  assert.equal(ciOf([{ key: "a", state: "SUCCESSFUL" }, { key: "b", state: "STOPPED" }]), "FAILING");
  assert.equal(ciOf([{ key: "a", state: "FAILED", updated_on: "2026-01-01T00:00:00Z" }, { key: "a", state: "SUCCESSFUL", updated_on: "2026-01-02T00:00:00Z" }]), "PASSING", "the latest status per key wins (a re-run)");
  assert.equal(ciOf([{ key: "a", state: "SOMETHING_NEW" }]), "PENDING", "an unrecognised state is never 'passing'");
  assert.equal(reviewDecisionOf([{ role: "REVIEWER", approved: true }, { role: "REVIEWER", approved: false }]), null);
  assert.equal(reviewDecisionOf([{ role: "REVIEWER", approved: true }]), "APPROVED");
  assert.equal(reviewDecisionOf([{ role: "REVIEWER", approved: true }, { role: "REVIEWER", state: "changes_requested" }]), "CHANGES_REQUESTED");
});

test("CI is read from the commit statuses of the PR head (a short hash works), and a comment is posted once", async () => {
  const fake = await startFake(); useCredential(fake);
  await fake.state({ prs: [pr(5, "feature/c")], statuses: { "05abcdef123456": [{ key: "pipeline", state: "FAILED" }] } });
  assert.equal(bitbucketCloud.getCi!(REF, 5, "05abcdef1234").data?.ci, "FAILING");
  assert.equal(bitbucketCloud.getCi!(REF, 5, "ffffff1").data?.ci, "UNKNOWN", "no status for that commit: unknown");
  const first = bitbucketCloud.commentPr!(REF, 5, "Conflicts resolved", "<!-- esspi:c1 -->");
  const second = bitbucketCloud.commentPr!(REF, 5, "Conflicts resolved", "<!-- esspi:c1 -->");
  assert.equal(first.data?.posted, true); assert.equal(second.data?.posted, false, "the marker is found: not posted twice");
  assert.equal((await fake.log()).filter((l) => l.method === "POST").length, 1);
});

test("failures are classified for the monitor and never leak the token: 401, 403, 404, 429 with Retry-After, 5xx, a dead server", async () => {
  const fake = await startFake(); useCredential(fake);
  for (const [status, kind] of [[401, "auth"], [403, "auth"], [404, "error"], [429, "rate-limit"], [500, "network"], [503, "network"]] as const) {
    await fake.reset(); clearRateLimit(bitbucketCloud.budgetKey!(REF)!);                 // each case is a fresh moment: an earlier 429's pause has ended
    await fake.rule({ match: "GET /2.0/repositories/acme/site/pullrequests/9$", status, headers: status === 429 ? { "retry-after": "120" } : {}, body: { type: "error", error: { message: `oops ${TOKEN}` } } });
    const r = bitbucketCloud.getPr(REF, 9);
    assert.equal(r.ok, false); assert.equal(r.kind, kind, `HTTP ${status}`);
    if (status === 429) assert.equal(r.retryAfterSeconds, 120);
    assert.ok(!r.detail.includes(TOKEN), "a token echoed back by a server is redacted from the message");
  }
  useCredential({ ...fake, base: "http://127.0.0.1:1" });                         // nothing listens there
  const dead = bitbucketCloud.getPr(REF, 9);
  assert.equal(dead.ok, false); assert.equal(dead.kind, "network");
});

test("a wrong or missing credential is reported with how to fix it, never silently ignored", async () => {
  const fake = await startFake();
  const file = useCredential(fake, { "bitbucket.org/acme/site": { type: "repository-access-token", token: "WRONGTOKEN12345", apiBase: `${fake.base}/2.0` } });
  const r = bitbucketCloud.authStatus("bitbucket.org", REF);
  assert.equal(r.ok, false); assert.match(r.detail, /401|rejected/);
  assert.ok(!r.detail.includes("WRONGTOKEN12345"));
  writeFileSync(file, JSON.stringify({ version: 1, credentials: {} }));
  const none = bitbucketCloud.authStatus("bitbucket.org", REF);
  assert.equal(none.ok, false); assert.match(none.detail, /credentials\.json/); assert.match(none.detail, /Pull requests: Read \+ Write/);
});

test("merge, decline, approve, edit and delete can never be sent: the allow-list refuses them before any request exists", async () => {
  const fake = await startFake(); useCredential(fake);
  const allow = { origin: fake.base, basePath: "/2.0", workspace: "acme", repo: "site" };
  const repo = `${fake.base}/2.0/repositories/acme/site`;
  const refused: Array<[string, string]> = [
    ["POST", `${repo}/pullrequests/7/merge`], ["POST", `${repo}/pullrequests/7/decline`], ["POST", `${repo}/pullrequests/7/approve`], ["DELETE", `${repo}/pullrequests/7/approve`],
    ["PUT", `${repo}/pullrequests/7`], ["PATCH", `${repo}/pullrequests/7`], ["DELETE", `${repo}/pullrequests/7`], ["POST", `${repo}/pullrequests/7`], ["PUT", `${repo}/pullrequests`],
    ["POST", `${repo}/pullrequests/7/request-changes`], ["DELETE", `${repo}/refs/branches/main`], ["POST", `${repo}/refs/branches`], ["PUT", `${repo}/branch-restrictions/1`],
    ["POST", `${repo}/hooks`], ["GET", `${repo}/src/main/secrets.txt`], ["GET", `${repo}/pullrequests/7/diff`], ["DELETE", `${repo}`], ["POST", `${repo}/commit/abcdef1/statuses/build`],
    ["GET", `${fake.base}/2.0/repositories/acme/other/pullrequests`], ["GET", `${fake.base}/2.0/repositories/other/site`], ["GET", `${fake.base}/2.0/user`], ["GET", `${fake.base}/2.0/workspaces/acme/projects`],
    ["GET", `${repo}/pullrequests/%2e%2e/7`], ["GET", `${repo}/../site2/pullrequests`], ["GET", `http://evil.example/2.0/repositories/acme/site/pullrequests`], ["GET", `${repo}/pullrequests#x`],
    ["GET", `http://user:pw@127.0.0.1:${fake.port}/2.0/repositories/acme/site`],
  ];
  const before = { ...httpStats };
  for (const [m, u] of refused) {
    assert.notEqual(whyNotAllowed(m, u, allow), null, `${m} ${u} must be refused`);
    const r = httpRequest({ method: m, url: u, authorization: `Bearer ${TOKEN}`, allow });
    assert.equal(r.ok, false); if (!r.ok) assert.equal(r.kind, "blocked");
  }
  assert.equal(httpStats.attempted, before.attempted, "no request was even attempted");
  assert.equal(httpStats.blocked - before.blocked, refused.length);
  assert.deepEqual(await fake.log(), [], "and the server saw nothing");
  for (const [m, u] of [["GET", repo], ["GET", `${repo}/pullrequests?state=OPEN`], ["POST", `${repo}/pullrequests`], ["GET", `${repo}/pullrequests/7`], ["GET", `${repo}/pullrequests/7/comments`], ["POST", `${repo}/pullrequests/7/comments`], ["GET", `${repo}/commit/abc1234/statuses`], ["GET", `${repo}/pullrequests/7/statuses`]] as const) assert.equal(whyNotAllowed(m, u, allow), null, `${m} ${u}`);
});

test("the provider interface has no merge/decline/approve operation at all", () => {
  const names = Object.keys(bitbucketCloud);
  assert.deepEqual(names.filter((n) => /merge|decline|approve|delete|close|force|push/i.test(n)), []);
});

test("a redirect is never followed, so the credential cannot be sent to another place", async () => {
  const fake = await startFake(); useCredential(fake);
  const other = await startFake();
  await fake.rule({ match: "GET /2.0/repositories/acme/site/pullrequests/9$", status: 302, location: `${other.base}/steal` });
  const r = bitbucketCloud.getPr(REF, 9);
  assert.equal(r.ok, false); assert.match(r.detail, /redirect/i);
  assert.deepEqual(await other.log(), [], "the other host never received a request");
  assert.equal((await fake.log()).length, 1, "and the original host was asked once");
});

test("a pagination link that points anywhere else is refused, and the credential goes nowhere", async () => {
  const fake = await startFake(); useCredential(fake);
  const other = await startFake();
  await fake.state({ maxPage: 10, prs: Array.from({ length: 30 }, (_, i) => pr(i + 1, `b${i}`)) });
  await fake.rule({ match: "GET /2.0/repositories/acme/site/pullrequests", nextHost: other.base, times: 5 });
  const r = bitbucketCloud.getPrs!(REF, [1, 2, 25]);
  assert.equal(r.ok, false); assert.match(r.detail, /outside the approved/);
  assert.deepEqual(await other.log(), []);
  // a link to another path of the SAME host (an unapproved operation) is refused too
  await fake.reset();
  await fake.rule({ match: "GET /2.0/repositories/acme/site/pullrequests", body: { values: [], next: `${fake.base}/2.0/repositories/acme/site/pullrequests/1/merge` }, times: 1 });
  assert.equal(bitbucketCloud.getPrs!(REF, [1]).ok, false);
  assert.equal((await fake.log()).filter((l) => /merge/.test(l.path)).length, 0);
});

test("batch reads page through the open PRs (every page is a counted request) and return only the PRs asked for", async () => {
  const fake = await startFake(); useCredential(fake);
  await fake.state({ maxPage: 10, prs: Array.from({ length: 25 }, (_, i) => pr(i + 1, `b${i}`)) });
  const before = usedLastHour("bitbucket:" + "x");                                  // unrelated key: proves keys are separate
  const r = bitbucketCloud.getPrs!(REF, [3, 24]);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.data!.prs).map(Number).sort((a, b) => a - b), [3, 24]);
  const log = await fake.log();
  assert.ok(log.length >= 2, "more than one page was needed");
  const key = bitbucketCloud.budgetKey!(REF)!;
  assert.equal(usedLastHour(key) >= log.length, true, "every page was counted in the shared budget");
  void before;
});

test("the request budget is shared by repositories, counts failures and writes, and shapes the pace", async () => {
  const fake = await startFake();
  useCredential(fake, { "bitbucket.org": { type: "repository-access-token", token: TOKEN, apiBase: `${fake.base}/2.0` } });
  const key = bitbucketCloud.budgetKey!(REF)!;
  assert.equal(bitbucketCloud.budgetKey!({ host: "bitbucket.org", owner: "acme", repo: "other" }), key, "two repositories with one credential draw on one budget");
  const start = usedLastHour(key);
  await fake.state({ prs: [pr(1, "a")] });
  bitbucketCloud.getPr(REF, 1);                                                      // success
  bitbucketCloud.getPr(REF, 99);                                                     // 404 still costs a request
  bitbucketCloud.createPr(REF, { head: "z", base: "main", title: "t", body: "b" });  // a write
  assert.equal(usedLastHour(key) - start, 3);
  assert.equal((await fake.log()).length, 3, "the budget and the server agree");
  // the pace function: normal below 80%, smoothly stretched, paused at the budget
  assert.equal(paceFor(100, 800, 15_000).state, "normal"); assert.equal(paceFor(100, 800, 15_000).intervalMs, 15_000);
  const s = paceFor(720, 800, 15_000); assert.equal(s.state, "stretched"); assert.ok(s.intervalMs >= 15_000);
  const s2 = paceFor(790, 800, 15_000); assert.ok(s2.intervalMs > s.intervalMs && s2.intervalMs <= 150_000);
  assert.equal(paceFor(800, 800, 15_000).state, "paused"); assert.equal(paceFor(5000, 800, 15_000).state, "paused");
  recordRequest(key, 0);
});

// ---- the monitor, end to end through the real Bitbucket provider ---------------------------------------------------------------------------------------------
async function boot(teams: string[], config?: object) {
  const fake = await startFake(); useCredential(fake);
  const f = makeFixture();
  const store = openStore(f.work);
  if (config) { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(config)); }
  const tasks = teams.map((n) => startTeam(store, { team: n, title: `Task ${n}` })) as Task[];
  setProviderOverride(null);
  store.mutate((s) => { Object.assign(s.repo!, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "site" }); });
  return { fake, f, store, tasks };
}
const track = (h: Awaited<ReturnType<typeof boot>>, t: Task, n: number) => h.store.mutate((s) => { s.tasks[t.id]!.pr = { number: n, url: `https://bitbucket.org/acme/site/pull-requests/${n}`, state: "OPEN" }; s.tasks[t.id]!.state = "WAITING_CI"; });
const age = (h: Awaited<ReturnType<typeof boot>>, t: Task, prMs: number, ciMs = prMs) => h.store.mutate((s) => { const p = s.tasks[t.id]!.pr!; p.lastCheckedAt = new Date(Date.now() - prMs).toISOString(); p.ciCheckedAt = new Date(Date.now() - ciMs).toISOString(); });
const scheduled = { force: true, scheduled: true } as const;
const apiCalls = async (h: Awaited<ReturnType<typeof boot>>) => (await h.fake.log()).filter((l) => /\/2\.0\//.test(l.path));

test("monitor: three PRs cost ONE batch read plus a CI read each on the first cycle; nothing more until they are due; git keeps its own 15 s schedule", async () => {
  const h = await boot(["1", "2", "3"]);
  await h.fake.state({ prs: [pr(11, "a"), pr(12, "b"), pr(13, "c")], statuses: { "11abcdef123456": [{ key: "p", state: "INPROGRESS" }], "12abcdef123456": [{ key: "p", state: "SUCCESSFUL" }], "13abcdef123456": [{ key: "p", state: "FAILED" }] } });
  h.tasks.forEach((t, i) => track(h, t, 11 + i));
  assert.deepEqual(intervals(h.store.config()), { fetchMs: 15_000, prMs: 15_000, ciMs: 60_000 });
  tick(h.store, scheduled);
  const first = await apiCalls(h);
  assert.equal(first.filter((l) => l.path.endsWith("/pullrequests")).length, 1, "ONE list request for the three PRs");
  assert.equal(first.filter((l) => /statuses/.test(l.path)).length, 3, "one CI read each");
  assert.deepEqual(h.tasks.map((t) => h.store.task(t.id).pr?.ci), ["PENDING", "PASSING", "FAILING"]);
  const c = h.store.read().monitor.calls!; assert.equal(c.batchRead, 1); assert.equal(c.ciRead, 3);
  await h.fake.reset();
  tick(h.store, scheduled);                                                          // a moment later: the git fetch ran, no provider request was due
  assert.deepEqual(await apiCalls(h), [], "read a moment ago: nothing requested");
  assert.ok(h.store.read().monitor.calls!.fetch >= 2, "git fetch is independent of the provider schedule");
});

test("monitor: a settled PR is not re-read for CI every 15 s, but a re-run on the SAME commit is noticed at the settled interval; a pending CI is read every cycle", async () => {
  const h = await boot(["1"]);
  const t = h.tasks[0]!; track(h, t, 21);
  await h.fake.state({ prs: [pr(21, "a")], statuses: { "21abcdef123456": [{ key: "p", state: "SUCCESSFUL", updated_on: "2026-01-01T00:00:00Z" }] } });
  tick(h.store, scheduled);
  assert.equal(h.store.task(t.id).pr?.ci, "PASSING");
  await h.fake.reset();
  age(h, t, 20_000, 20_000);                                                         // PR due again, CI read only 20 s ago and it is settled
  tick(h.store, scheduled);
  let log = await apiCalls(h);
  assert.equal(log.filter((l) => /statuses/.test(l.path)).length, 0, "settled and recent: the CI read is skipped");
  assert.equal(log.filter((l) => /pullrequests\/21$|pullrequests\?/.test(l.path + l.query)).length >= 1, true, "the PR itself is read on schedule");
  // the pipeline is re-run on the same commit: a new status for the same key, same head SHA
  await h.fake.state({ statuses: { "21abcdef123456": [{ key: "p", state: "SUCCESSFUL", updated_on: "2026-01-01T00:00:00Z" }, { key: "p", state: "INPROGRESS", updated_on: "2026-01-02T00:00:00Z" }] } });
  await h.fake.reset();
  age(h, t, 20_000, 70_000);                                                         // the settled CI interval (60 s) has elapsed
  tick(h.store, scheduled);
  assert.equal(h.store.task(t.id).pr?.ci, "PENDING", "the re-run on an unchanged commit was noticed");
  assert.equal(h.store.task(t.id).pr?.headSha?.startsWith("21abcdef"), true);
  await h.fake.reset();
  age(h, t, 20_000, 20_000);                                                         // while PENDING it is read every cycle
  tick(h.store, scheduled);
  log = await apiCalls(h);
  assert.equal(log.filter((l) => /statuses/.test(l.path)).length, 1);
});

test("monitor: a rate limit backs the provider off (Retry-After honoured) while git monitoring continues; recovery is announced once", async () => {
  const h = await boot(["1"]);
  const t = h.tasks[0]!; track(h, t, 31);
  await h.fake.state({ prs: [pr(31, "a")], statuses: { "31abcdef123456": [{ key: "p", state: "SUCCESSFUL" }] } });
  await h.fake.rule({ match: "GET /2.0/repositories/acme/site/pullrequests/31$", status: 429, headers: { "retry-after": "600" }, times: 1 });
  tick(h.store, scheduled);
  const api = h.store.read().monitor.api!;
  assert.equal(api.kind, "rate-limit"); assert.equal(api.failures, 1);
  assert.ok(Date.parse(api.nextAfter) - Date.now() >= 590_000, "Retry-After is honoured");
  assert.notEqual(h.store.task(t.id).pr?.ci, "PASSING", "a failed read is never reported as clean");
  await h.fake.reset();
  tick(h.store, scheduled);
  assert.deepEqual(await apiCalls(h), [], "backing off: no request");
  assert.ok(h.store.read().monitor.calls!.fetch >= 2, "git fetch continues");
  tick(h.store, { force: true });                                                    // a check the developer asked for is never withheld
  assert.ok((await apiCalls(h)).length > 0);
  assert.equal(h.store.read().monitor.api, undefined, "recovered");
  assert.equal((h.store.read().notifications ?? []).filter((n) => /Bitbucket PR monitoring recovered/.test(n.text)).length, 1);
});

test("monitor: near the hourly budget the PR schedule stretches visibly; at the budget scheduled reads pause; git fetch and a manual check are unaffected", async () => {
  const h = await boot(["1"], { rateBudgetPerHour: 100 });
  const t = h.tasks[0]!; track(h, t, 41);
  await h.fake.state({ prs: [pr(41, "a")], statuses: { "41abcdef123456": [{ key: "p", state: "SUCCESSFUL" }] } });
  const key = bitbucketCloud.budgetKey!(REF)!;
  recordRequest(key, 81 - usedLastHour(key));                                         // 90% of the scheduled share (100 minus the 10 kept in reserve = 90)
  age(h, t, 20_000, 20_000);
  tick(h.store, scheduled);
  const pace = h.store.read().monitor.pace!;
  assert.equal(pace.state, "stretched"); assert.ok(pace.intervalSeconds > 15, `interval ${pace.intervalSeconds}s`); assert.equal(pace.baseSeconds, 15);
  assert.equal((await apiCalls(h)).length, 0, "20 s old but the stretched interval is longer: not read");
  assert.ok((h.store.read().notifications ?? []).some((n) => /pace|budget|slow/i.test(n.text)), "the change is announced");
  recordRequest(key, 100);                                                           // over the budget
  const fetchesBefore = h.store.read().monitor.calls!.fetch;
  h.store.mutate((s) => { s.monitor.nextTickAfter = undefined; });
  tick(h.store, scheduled);
  assert.equal(h.store.read().monitor.pace!.state, "paused");
  assert.equal((await apiCalls(h)).length, 0, "paused: no scheduled provider request");
  assert.ok(h.store.read().monitor.calls!.fetch > fetchesBefore, "git fetch still runs");
  tick(h.store, { force: true });
  assert.ok((await apiCalls(h)).length > 0, "a manual refresh still reads");
});
