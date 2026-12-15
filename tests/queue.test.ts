import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { activateQueued, cancel, cleanup, openStore, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { startPreview } from "../plugins/esspi-ai-dev/engine/preview.ts";
import { computeMetrics } from "../plugins/esspi-ai-dev/engine/metrics.ts";
import { disable, enable, workspaceFile } from "../plugins/esspi-ai-dev/engine/workspace.ts";
import { BIN, advanceOrigin, fakeProvider, hostedAs, makeFixture, sh } from "./helpers.ts";

function boot() {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  return { f, store, t1, prov };
}
const mergeTeam1 = (store: ReturnType<typeof openStore>, prov: ReturnType<typeof fakeProvider>, id: string) => {
  store.mutate((s) => { s.tasks[id]!.pr = { number: 7, url: "u", state: "OPEN" }; s.tasks[id]!.state = "WAITING_HUMAN_MERGE"; });
  prov.prs.set(7, { number: 7, state: "MERGED", mergedAt: "2026-12-03T00:00:00Z", mergeCommit: "abc" });
};

test("--after queues: the team slot is claimed, but NO branch, worktree or run folder exists yet", () => {
  const { f, store, t1 } = boot();
  const q = startTeam(store, { team: "2", title: "Develop the footer", after: ["team1"] });
  assert.equal(q.state, "QUEUED"); assert.deepEqual(q.dependsOn, [t1.id]);
  assert.ok(!existsSync(q.worktree) && !existsSync(q.runDir));
  assert.equal(sh(f.work, "worktree", "list").split("\n").length, 2);                      // main + team 1 only
  assert.equal(sh(f.work, "branch", "--list", q.branch), "");
  assert.throws(() => startTeam(store, { team: "2", title: "Other" }), /busy/);            // slot is held: never silently replaced
  assert.throws(() => startPreview(store, "2"), /queued behind another team/);
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(q.worktree, "x.ts") }, cwd: f.work }).decision, "deny");
});

test("a queued team waits while its dependency is unfinished, and the view/workspace ignore it", () => {
  const { f, store } = boot();
  enable(store);
  startTeam(store, { team: "2", title: "Develop the footer", after: ["1"] });
  assert.deepEqual(activateQueued(store).map((a) => a.result), ["WAITING"]);
  assert.equal(store.read().tasks[Object.keys(store.read().tasks).find((k) => store.read().tasks[k]!.team === "2")!]!.state, "QUEUED");
  assert.deepEqual(JSON.parse(readFileSync(workspaceFile(store), "utf8")).folders.map((x: { name: string }) => x.name), ["work — Main", "Team 1 — Header"]);
  disable(store); void f;
});

test("when GitHub confirms the dependency's merge, the queued team starts from the UPDATED target (it contains the merged work)", () => {
  const { f, store, t1, prov } = boot();
  const q = startTeam(store, { team: "2", title: "Develop the footer", after: ["team1"] });
  advanceOrigin(f, "header-merged.txt", "team 1's merged work\n");                         // what the merge put on the target branch
  mergeTeam1(store, prov, t1.id);
  const r = tick(store, { force: true });
  assert.ok(r.changes.some((c) => /ACTIVATED/.test(c)), JSON.stringify(r.changes));
  const t2 = store.task(q.id);
  assert.equal(t2.state, "INITIALIZING");
  assert.ok(existsSync(join(t2.worktree, "header-merged.txt")), "worktree built on the updated target");
  assert.equal(t2.sync.state, "UP_TO_DATE"); assert.notEqual(t2.baseSha, "");
  assert.deepEqual(t2.history!.map((h) => h.state), ["QUEUED", "INITIALIZING"]);
  assert.equal(store.read().tasks[t1.id]!.state, "COMPLETED");
  assert.equal(activateQueued(store).length, 0);                                           // idempotent
  assert.ok(computeMetrics(store, t2).elapsedSeconds >= 0);
});

test("all dependencies must merge; a cancelled dependency BLOCKS the waiting team (never silently starts it)", () => {
  const { store, t1, prov } = boot();
  const t3 = startTeam(store, { team: "3", title: "Develop the hero" });
  const q = startTeam(store, { team: "2", title: "Develop the footer", after: ["1", "3"] });
  mergeTeam1(store, prov, t1.id);
  tick(store, { force: true });
  assert.equal(store.task(q.id).state, "QUEUED");                                          // team 3 is still unfinished
  assert.match(activateQueued(store)[0]!.detail, /team 3/);
  cancel(store, "3");
  const r = activateQueued(store);
  assert.equal(r[0]!.result, "BLOCKED"); assert.match(r[0]!.detail, /was cancelled/);
  assert.equal(store.task(q.id).state, "BLOCKED"); assert.equal(store.task(q.id).resumeTo, "QUEUED");
  assert.ok(!existsSync(store.task(q.id).worktree));
  void t3;
});

test("--after validation: unknown, self, cancelled dependencies are refused; a dependency that already merged just starts normally", () => {
  const { store, t1, prov } = boot();
  assert.throws(() => startTeam(store, { team: "2", title: "x", after: ["9"] }), /no such team/);
  assert.throws(() => startTeam(store, { team: "1", title: "x", after: ["1"] }), /busy|itself/);
  const t3 = startTeam(store, { team: "3", title: "Develop the hero" }); cancel(store, "3"); cleanup(store, t3.id);
  assert.throws(() => startTeam(store, { team: "2", title: "x", after: ["3"] }), /was cancelled/);
  mergeTeam1(store, prov, t1.id); tick(store, { force: true });
  const ok = startTeam(store, { team: "2", title: "Develop the footer", after: ["team1"] });
  assert.equal(ok.state, "INITIALIZING"); assert.ok(existsSync(ok.worktree));               // nothing to wait for
});

test("cancelling a queued team frees its slot cleanly (nothing on disk to clean)", () => {
  const { store } = boot();
  const q = startTeam(store, { team: "2", title: "Develop the footer", after: ["1"] });
  const r = cancel(store, "2");
  assert.equal(r.task.state, "CANCELLED"); assert.equal(r.dirty, false);
  assert.equal(store.read().teams["2"]!.activeTaskId, null);
  assert.match(cleanup(store, q.id).detail, /already gone/);
});

test("CLI: `esspi start N \"...\" --after M` explains the queue; `esspi activate` reports", () => {
  const { f } = boot();
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  const s = run("start", "2", "Develop the footer", "--after", "team1");
  assert.equal(s.status, 0, s.stderr); assert.match(s.stdout, /QUEUED[\s\S]*No worktree exists yet[\s\S]*Nothing for you to do now/);
  assert.match(run("status", "all", "--no-refresh").stdout, /QUEUED[\s\S]*team2 is queued/);
  assert.match(run("activate").stdout, /team2: WAITING/);
});
