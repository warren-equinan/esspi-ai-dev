import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withLock, LockBusyError } from "../plugins/esspi-ai-dev/engine/fsx.ts";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { resolveRepo } from "../plugins/esspi-ai-dev/engine/paths.ts";
import { BIN, makeFixture, sh } from "./helpers.ts";

function esspi(cwd: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res) => {
    const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env } });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => res({ code, out, err }));
  });
}

test("simultaneous start of the SAME team from 6 terminals: exactly one wins, no duplicate worktrees", async () => {
  const f = makeFixture();
  const env = { ESSPI_STATE_HOME: f.stateHome };
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map((i) => esspi(f.work, ["start", "1", `Develop the header ${i}`], env)));
  const winners = results.filter((r) => r.code === 0);
  const busy = results.filter((r) => r.code !== 0 && /busy/i.test(r.err));
  assert.equal(winners.length, 1, JSON.stringify(results.map((r) => r.err)));
  assert.equal(busy.length, 5);
  const store = openStore(f.work);
  const s = store.read();
  assert.equal(Object.keys(s.tasks).length, 1);
  assert.equal(sh(f.work, "worktree", "list").split("\n").length, 2); // main + exactly one worktree
});

test("Team 1 and Team 2 started at the same moment from two terminals both succeed with distinct tasks/branches/worktrees", async () => {
  const f = makeFixture();
  const env = { ESSPI_STATE_HOME: f.stateHome };
  const [a, b] = await Promise.all([esspi(f.work, ["start", "1", "Develop the header"], env), esspi(f.work, ["start", "2", "Develop the footer"], env)]);
  assert.equal(a.code, 0, a.err); assert.equal(b.code, 0, b.err);
  const s = openStore(f.work).read();
  const [t1, t2] = [Object.values(s.tasks).find((t) => t.team === "1")!, Object.values(s.tasks).find((t) => t.team === "2")!];
  assert.notEqual(t1.id, t2.id); assert.notEqual(t1.branch, t2.branch); assert.notEqual(t1.worktree, t2.worktree);
  assert.equal(t1.branch, "feature/develop-the-header"); // Blueprint's own naming: configured prefix + kebab-case feature title
});

test("state root is identical from the main checkout and from a linked worktree", () => {
  const f = makeFixture();
  const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Header" });
  assert.equal(resolveRepo(t.worktree).stateDir, resolveRepo(f.work).stateDir);
  assert.equal(resolveRepo(t.worktree).repoRoot, resolveRepo(f.work).repoRoot);
});

test("a busy team is never silently replaced; a new task id is minted after cancel and team id can be reused", () => {
  const f = makeFixture();
  const store = openStore(f.work);
  const a = startTeam(store, { team: "1", title: "Header" });
  assert.throws(() => startTeam(store, { team: "1", title: "Other" }), /busy/);
  // cancel through the coordinator
  return import("../plugins/esspi-ai-dev/engine/coordinator.ts").then(({ cancel }) => {
    const r = cancel(store, "1");
    assert.ok(existsSync(a.worktree), "worktree preserved on cancel");
    const b = startTeam(store, { team: "1", title: "Header again" });
    assert.notEqual(a.id, b.id);
    assert.notEqual(a.worktree, b.worktree);
    assert.equal(r.task.state, "CANCELLED");
  });
});

test("worktrees and run folders stay out of git status (local exclude, tracked files untouched)", () => {
  const f = makeFixture();
  startTeam(openStore(f.work), { team: "1", title: "Header" });
  assert.equal(sh(f.work, "status", "--porcelain"), "");
});

test("stale lock (expired lease + dead owner) is recovered; a live fresh lock times out", () => {
  const f = makeFixture();
  const lock = join(f.stateHome, "x.lock");
  mkdirSync(f.stateHome, { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), token: "dead", acquiredAt: 1, leaseUntil: 2 }));
  assert.equal(withLock(lock, () => "ok", { timeoutMs: 1000 }), "ok");
  assert.throws(() => withLock(lock, () => withLock(lock, () => 1, { timeoutMs: 100 })), LockBusyError);
});

test("corrupt state fails closed", () => {
  const f = makeFixture();
  const store = openStore(f.work);
  startTeam(store, { team: "1", title: "Header" });
  writeFileSync(store.stateFile, "{ not json");
  assert.throws(() => store.read(), /unreadable|Failing closed/);
  assert.throws(() => startTeam(store, { team: "2", title: "Footer" }), /unreadable|Failing closed/);
});
