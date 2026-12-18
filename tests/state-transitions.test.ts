// Beta.13, improvement 10: state transitions and setup-check messages.
//  - `advance VERIFYING` on a task that is already VERIFYING (sync / sync-complete / a conflict job leave it there) is an explicit no-op, not a BAD_TRANSITION.
//  - `setup-check` exits 0 for a waiting state (it is not an error and it is not READY); 2 only for real blockers; `--apply` exits 5 while setup is still waiting.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { advance, openStore, planSubmit, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { setupBlockers, setupReady, setupWaiting, type SetupPlan } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { BIN, commitIn, makeFixture } from "./helpers.ts";

function toVerifying() {
  const f = makeFixture();
  const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  const file = join(t.runDir, "plan.md"); writeFileSync(file, "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, "1", file, ["header.tsx"]);
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  commitIn(t.worktree, "header.tsx", "export const Header = 1;\n");
  return { f, store, t };
}

test("advance VERIFYING when the task is already VERIFYING changes nothing, keeps its evidence, and is recorded; the table itself still forbids VERIFYING -> VERIFYING", () => {
  const { store, t } = toVerifying();
  const first = advance(store, "1", "VERIFYING");
  assert.equal(first.state, "VERIFYING");
  store.mutate((s) => { s.tasks[t.id]!.verification = { checks: [{ name: "unit tests", required: true, status: "passed", evidence: "ok" }], findings: [], recordedAt: "2026-01-01T00:00:00.000Z" } as never; });
  const before = JSON.stringify(store.task(t.id));
  const again = advance(store, "1", "VERIFYING");
  assert.equal(again.state, "VERIFYING");
  assert.equal(JSON.stringify(store.task(t.id)), before, "no field of the task changed (verification evidence is kept)");
  assert.throws(() => transition(store.read(), store.task(t.id), "VERIFYING", { store }), (e: Error & { code?: string }) => e.code === "BAD_TRANSITION", "the transition table is unchanged");
});

test("other repeated or illegal advances stay errors", () => {
  const { store } = toVerifying();
  assert.throws(() => advance(store, "1", "PLANNING"), (e: Error & { code?: string }) => e.code === "BAD_TRANSITION" || e.code === "NOT_ALLOWED");
  assert.throws(() => advance(store, "1", "DEVELOPING" as never), (e: Error & { code?: string }) => e.code === "NOT_ALLOWED", "gated moves are still not available to 'advance'");
});

const plan = (state: SetupPlan["state"], extra: Partial<SetupPlan> = {}): SetupPlan => ({ state, requiredMissing: ["something"], built: { blockers: ["why"], id: "abcd1234" }, ...extra }) as unknown as SetupPlan;

test("setupBlockers: only 'blocked' is a blocker; waiting states are described by setupWaiting and are not READY", () => {
  assert.equal(setupBlockers(plan("blocked")).length, 1);
  for (const s of ["awaiting-approval", "awaiting-merge", "setup-required"] as const) {
    assert.deepEqual(setupBlockers(plan(s)), [], s);
    assert.equal(setupReady(plan(s)), false, s);
    assert.ok(setupWaiting(plan(s, { pr: { url: "https://example/pr/1" } } as never)), s);
  }
  for (const s of ["ready", "warning"] as const) { assert.equal(setupReady(plan(s)), true); assert.equal(setupWaiting(plan(s)), null); assert.deepEqual(setupBlockers(plan(s)), []); }
});

test("esspi setup-check: a project that is waiting for the developer's approval exits 0 (not 2) and says it is waiting, not ready; --json carries ready=false and a waiting message", () => {
  const f = makeFixture();
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, "setup-check", "--no-blueprint-cli", "--no-network", ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  const plain = run();
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /WAITING \(this is not an error\)/);
  assert.match(plain.stdout, /An exit code of 0 only means no problem was found/);
  const json = JSON.parse(run("--json").stdout);
  assert.equal(json.ready, false);
  assert.ok(json.waiting && /Awaiting Developer Approval/.test(json.waiting.message), JSON.stringify(json.waiting));
});

test("esspi setup-check --apply while setup is still waiting saves nothing and exits 5 ('not saved yet'), distinct from 2 (blockers)", () => {
  const f = makeFixture();
  const store = openStore(f.work);
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: [] });
  const r = spawnSync(process.execPath, [BIN, "setup-check", "--apply", "--no-blueprint-cli", "--no-network"], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /Not saving yet: .*Awaiting Developer Approval/);
  assert.match(r.stdout, /Exit code 5 means "not saved yet, still waiting"/);
  assert.doesNotMatch(r.stdout, /Saved non-secret repository metadata/);
});
