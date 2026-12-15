// Beta.11, monitoring half: the two 15-second polling intervals, request de-duplication, GitHub failure classes and back-off, and "announce each event once".
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { openStore, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { intervals, tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { classifyGhFailure } from "../plugins/esspi-ai-dev/engine/provider.ts";
import { DEFAULT_CONFIG, type Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, fakeProvider, makeFixture } from "./helpers.ts";

function boot(teams = ["1"], config?: object) {
  const f = makeFixture();
  const store = openStore(f.work);
  if (config) { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(config)); }
  const tasks = teams.map((n) => startTeam(store, { team: n, title: `Task ${n}` }));
  const prov = fakeProvider(); setProviderOverride(prov);
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const calls = { n: 0, numbers: [] as number[] };
  const orig = prov.getPr;
  prov.getPr = (r, n) => { calls.n++; calls.numbers.push(n); return orig(r, n); };
  return { f, store, tasks: tasks as Task[], prov, calls };
}
const track = (h: ReturnType<typeof boot>, task: Task, number: number, state: Task["state"] = "WAITING_CI") =>
  h.store.mutate((s) => { s.tasks[task.id]!.pr = { number, url: "u", state: "OPEN" }; s.tasks[task.id]!.state = state; });
const ageLastCheck = (h: ReturnType<typeof boot>, task: Task, ms: number) =>
  h.store.mutate((s) => { s.tasks[task.id]!.pr!.lastCheckedAt = new Date(Date.now() - ms).toISOString(); });
const scheduled = { force: true, scheduled: true } as const;

test("both polling intervals default to 15 seconds, stay configurable, and never go below 5", () => {
  assert.equal(DEFAULT_CONFIG.pollIntervalSeconds, 15);
  assert.equal(DEFAULT_CONFIG.prPollSeconds, 15);
  const saved = process.env.ESSPI_WATCH_INTERVAL_MS; delete process.env.ESSPI_WATCH_INTERVAL_MS;
  try {
    const a = boot();
    assert.deepEqual(intervals(a.store.config()), { fetchMs: 15_000, prMs: 15_000, ciMs: 60_000 });
    const b = boot(["1"], { pollIntervalSeconds: 30, prPollSeconds: 20 });
    assert.deepEqual(intervals(b.store.config()), { fetchMs: 30_000, prMs: 20_000, ciMs: 60_000 });
    const c = boot(["1"], { pollIntervalSeconds: 1, prPollSeconds: 0 });
    assert.deepEqual(intervals(c.store.config()), { fetchMs: 5_000, prMs: 5_000, ciMs: 60_000 });
    assert.equal(process.env.ESSPI_WATCH_INTERVAL_MS, undefined);
  } finally { if (saved !== undefined) process.env.ESSPI_WATCH_INTERVAL_MS = saved; }
});

test("a PR is read once per cycle, reused when another process just read it, read on schedule, and read at once when the target moves", () => {
  const h = boot(["1", "2"]);
  const [t1, t2] = h.tasks as [Task, Task];
  track(h, t1, 7); track(h, t2, 7);                                                      // two teams, one PR number: ONE request
  tick(h.store, scheduled);
  assert.equal(h.calls.n, 1, "two teams that need the same PR share one request");
  tick(h.store, scheduled);
  assert.equal(h.calls.n, 1, "read a moment ago: reused, not requested again");
  ageLastCheck(h, t1, 5_000); ageLastCheck(h, t2, 5_000);
  tick(h.store, scheduled);
  assert.equal(h.calls.n, 1, "5 s old and nothing moved: not due yet (the schedule is 15 s)");
  advanceOrigin(h.f, "merged.txt", "another developer's merge\n");
  tick(h.store, scheduled);
  assert.equal(h.calls.n, 2, "the target moved: the PR is read at once, even though it is only 5 s old");
  ageLastCheck(h, t1, 20_000); ageLastCheck(h, t2, 20_000);
  tick(h.store, scheduled);
  assert.equal(h.calls.n, 3, "due on schedule");
  tick(h.store, { force: true });                                                        // a command the developer ran: always a fresh read
  tick(h.store, { force: true });
  assert.equal(h.calls.n, 5);
  const c = h.store.read().monitor.calls!;
  assert.equal(c.prView, 5); assert.ok(c.fetch >= 7); assert.ok(c.prReused >= 3); assert.ok(c.prNotDue >= 1);
});

test("a custom prPollSeconds is honoured by scheduled cycles", () => {
  const h = boot(["1"], { prPollSeconds: 60 });
  const t = h.tasks[0]!; track(h, t, 7);
  tick(h.store, scheduled); assert.equal(h.calls.n, 1);
  ageLastCheck(h, t, 30_000); tick(h.store, scheduled); assert.equal(h.calls.n, 1, "30 s old with a 60 s schedule");
  ageLastCheck(h, t, 61_000); tick(h.store, scheduled); assert.equal(h.calls.n, 2);
});

test("GitHub failure classes: a rate limit, the network, a login problem and anything else are told apart", () => {
  assert.equal(classifyGhFailure("API rate limit exceeded for user ID 1"), "rate-limit");
  assert.equal(classifyGhFailure("HTTP 429: too many requests"), "rate-limit");
  assert.equal(classifyGhFailure("You have exceeded a secondary rate limit"), "rate-limit");
  assert.equal(classifyGhFailure("error connecting to api.github.com: could not resolve host"), "network");
  assert.equal(classifyGhFailure("HTTP 502: Bad Gateway"), "network");
  assert.equal(classifyGhFailure("", true), "network");
  assert.equal(classifyGhFailure("HTTP 401: Bad credentials"), "auth");
  assert.equal(classifyGhFailure("Could not resolve to a PullRequest with the number of 99"), "error");
});

test("a GitHub rate limit backs the GitHub requests off exponentially while git monitoring continues; a manual check still tries; recovery is announced once", () => {
  const h = boot(["1"]);
  const t = h.tasks[0]!; track(h, t, 7);
  h.prov.getPr = (_r, n) => { h.calls.n++; h.calls.numbers.push(n); return { ok: false, kind: "rate-limit", detail: "PR status unknown: API rate limit exceeded" }; };
  tick(h.store, scheduled);
  const g1 = h.store.read().monitor.api!;
  assert.equal(g1.failures, 1); assert.equal(g1.kind, "rate-limit");
  assert.ok(Date.parse(g1.nextAfter) - Date.now() >= 60_000 * 2 - 2000, "a rate limit waits at least a minute (doubling)");
  assert.equal(h.store.task(t.id).pr?.state, "UNKNOWN", "unknown, never clean");
  assert.equal(h.calls.n, 1);
  advanceOrigin(h.f, "x.txt", "x\n");
  const r = tick(h.store, scheduled);
  assert.equal(h.calls.n, 1, "backing off: no GitHub request, even though the target moved");
  assert.ok(r.changes.some((c) => /moved to/.test(c)), "git monitoring is not stopped by GitHub trouble");
  h.store.mutate((s) => { s.monitor.api!.nextAfter = new Date(Date.now() - 1000).toISOString(); });
  tick(h.store, scheduled);
  assert.equal(h.calls.n, 2); assert.equal(h.store.read().monitor.api!.failures, 2, "the next failure doubles the wait");
  assert.ok(Date.parse(h.store.read().monitor.api!.nextAfter) - Date.now() > Date.parse(g1.nextAfter) - Date.now());
  tick(h.store, { force: true });
  assert.equal(h.calls.n, 3, "a check the developer asked for is never withheld by the back-off");
  assert.equal((h.store.read().notifications ?? []).filter((n) => /rate limiting/.test(n.text)).length, 1, "the problem is announced once, not at every failure");
  h.prov.getPr = (_r, n) => { h.calls.n++; return { ok: true, detail: "ok", data: { number: n, state: "OPEN", ci: "PENDING" } }; };
  h.store.mutate((s) => { s.monitor.api!.nextAfter = new Date(Date.now() - 1000).toISOString(); });
  tick(h.store, scheduled);
  assert.equal(h.store.read().monitor.api, undefined, "recovered");
  assert.equal((h.store.read().notifications ?? []).filter((n) => /recovered/.test(n.text)).length, 1);
  tick(h.store, scheduled); tick(h.store, scheduled);
  assert.equal((h.store.read().notifications ?? []).filter((n) => /recovered|rate limiting/.test(n.text)).length, 2, "nothing more is said");
});

test("a failed git fetch backs the whole cycle off from the configured interval", () => {
  const h = boot(["1"], { pollIntervalSeconds: 20 });
  h.store.mutate((s) => { s.repo!.remote = "nowhere"; });
  const r = tick(h.store, scheduled);
  assert.equal(r.offline, true);
  const wait = Date.parse(h.store.read().monitor.nextTickAfter!) - Date.now();
  assert.ok(wait > 35_000 && wait <= 41_000, `20 s * 2 = 40 s, got ${wait}`);
});

test("every merge is announced once per team: not at every cycle, not after a restart, and again only for a new event", () => {
  const h = boot(["1", "2"]);
  const count = (team: string, re: RegExp) => (h.store.read().notifications ?? []).filter((n) => n.team === team && re.test(n.text)).length;
  tick(h.store, scheduled);                                                              // first cycle records the target
  advanceOrigin(h.f, "feature.txt", "landed\n", "Add the footer (#41)");
  for (let i = 0; i < 4; i++) tick(h.store, scheduled);                                 // four more 15-second cycles
  assert.equal(count("1", /moved \(#41\): Add the footer/), 1);
  assert.equal(count("2", /moved \(#41\)/), 1);
  const reopened = openStore(h.f.work);                                                  // a restarted monitor / a recovered session: same state file, a new process
  tick(reopened, scheduled); tick(reopened, scheduled);
  assert.equal(count("1", /moved/), 1, "announced once across restarts");
  assert.ok((reopened.read().monitor.seen ?? []).some((k) => k.startsWith("moved:")), "the keys are kept in the state");
  advanceOrigin(h.f, "more.txt", "again\n", "Another merge (#42)");
  tick(h.store, scheduled);
  assert.equal(count("1", /moved/), 2, "a new merge is a new event");
  assert.match((h.store.read().notifications ?? []).filter((n) => n.team === "1").at(-1)!.text, /#42/);
});

test("two PRs that merge in the same cycle: each is read once, each team hears once, and nothing repeats afterwards", () => {
  const h = boot(["1", "2"]);
  const [t1, t2] = h.tasks as [Task, Task];
  track(h, t1, 7, "WAITING_HUMAN_MERGE"); track(h, t2, 8, "WAITING_HUMAN_MERGE");
  h.prov.prs.set(7, { number: 7, state: "MERGED", mergedAt: "2026-12-10T00:00:00Z", mergeCommit: "aaa" });
  h.prov.prs.set(8, { number: 8, state: "MERGED", mergedAt: "2026-12-10T00:00:01Z", mergeCommit: "bbb" });
  const r = tick(h.store, scheduled);
  assert.deepEqual([...h.calls.numbers].sort(), [7, 8]);
  assert.equal(r.changes.filter((c) => /MERGED/.test(c)).length, 2);
  assert.equal(h.store.task(t1.id).state, "COMPLETED"); assert.equal(h.store.task(t2.id).state, "COMPLETED");
  const before = h.calls.n;
  for (let i = 0; i < 3; i++) tick(h.store, scheduled);
  assert.equal(h.calls.n, before, "a completed task is not polled again");
  assert.equal((h.store.read().notifications ?? []).filter((n) => /MERGED/.test(n.text)).length, 2);
});

test("a PR's 'last read' time is the moment it was READ, so a slow cycle cannot make the next 15-second read look not due (found live: reads drifted to every 30 s)", () => {
  const saved = process.env.ESSPI_WATCH_INTERVAL_MS; delete process.env.ESSPI_WATCH_INTERVAL_MS;
  try {
    const h = boot(["1", "2", "3"]);
    h.tasks.forEach((t, i) => track(h, t, 7 + i));
    const orig = h.prov.getPr;
    h.prov.getPr = (r, n) => { const end = Date.now() + 250; while (Date.now() < end) { /* a slow gh call */ } return orig(r, n); };
    const before = Date.now();
    tick(h.store, scheduled);
    const stamps = h.tasks.map((t) => Date.parse(h.store.task(t.id).pr!.lastCheckedAt!));
    assert.ok(stamps[0]! >= before && stamps[1]! - stamps[0]! >= 200 && stamps[2]! - stamps[1]! >= 200, `each PR carries its own read time: ${stamps.map((x) => x - before).join(", ")}`);
    // Each read was 0.5 s ago on average: with a 15 s schedule and that much cycle time, ages of 14.3 s and 14.8 s are due again.
    h.tasks.forEach((t, i) => ageLastCheck(h, t, 14_300 + i * 250));
    h.calls.n = 0; tick(h.store, scheduled);
    assert.equal(h.calls.n, 3, "all three are read again");
  } finally { if (saved !== undefined) process.env.ESSPI_WATCH_INTERVAL_MS = saved; }
});

test("a network or login failure stops that cycle's remaining PR requests (they would all fail); a failure specific to one PR does not", () => {
  const h = boot(["1", "2", "3"]);
  h.tasks.forEach((t, i) => track(h, t, 7 + i));
  h.prov.getPr = (_r, n) => { h.calls.n++; h.calls.numbers.push(n); return { ok: false, detail: "PR status unknown: error connecting to api.github.com", kind: "network" }; };
  h.calls.n = 0; tick(h.store, scheduled);
  assert.equal(h.calls.n, 1, "one request, not three");
  const h2 = boot(["1", "2", "3"]);
  h2.tasks.forEach((t, i) => track(h2, t, 7 + i));
  h2.prov.getPr = (_r, n) => { h2.calls.n++; return { ok: false, detail: "no such pull request", kind: "error" }; };
  h2.calls.n = 0; tick(h2.store, scheduled);
  assert.equal(h2.calls.n, 3, "an error about one PR does not stop the others");
});
