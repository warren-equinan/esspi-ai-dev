import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, pendingKind, planSubmit, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { computeMetrics, formatMetrics, recordHookActivity, tokensFromTranscript, transcriptFiles } from "../plugins/esspi-ai-dev/engine/metrics.ts";
import { commitIn, makeFixture } from "./helpers.ts";

/** Mirrors the REAL transcript shape: one API message is written as several records (one per content block) with the same id/usage. */
const rec = (id: string, ts: string, usage: Record<string, number>, block = "text", model = "claude-sonnet-5-5", type = "assistant") =>
  JSON.stringify({ type, timestamp: ts, uuid: `${id}-${block}`, message: { id, model, usage, content: [{ type: block }] } });
const U = (i: number, o: number, cr = 0, cw = 0) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });

function transcript(lines: string[]): string {
  const d = mkdtempSync(join(tmpdir(), "tx-")); const f = join(d, "sess-1.jsonl"); writeFileSync(f, lines.join("\n") + "\n"); return f;
}

test("tokens: records of the SAME message are counted once (naive summing over-counts ~3x on real transcripts)", () => {
  const f = transcript([
    rec("m1", "2026-12-03T10:00:00Z", U(2, 1000, 26000, 100), "thinking"), rec("m1", "2026-12-03T10:00:01Z", U(2, 1000, 26000, 100), "text"),
    rec("m1", "2026-12-03T10:00:02Z", U(2, 1000, 26000, 100), "tool_use"), rec("m1", "2026-12-03T10:00:03Z", U(2, 1000, 26000, 100), "tool_use"),
    rec("m2", "2026-12-03T10:01:00Z", U(5, 200, 30000, 0)),
    rec("h1", "2026-12-03T10:02:00Z", U(10, 50), "text", "claude-haiku-5-5"),
    JSON.stringify({ type: "user", message: { usage: U(999, 999) } }), "not json at all", JSON.stringify({ type: "assistant", message: { id: "x" } }),
  ]);
  const r = tokensFromTranscript(f);
  assert.deepEqual(r.total, { input: 17, output: 1250, cacheRead: 56000, cacheCreate: 100, messages: 3 });
  assert.deepEqual(Object.keys(r.byModel).sort(), ["claude-haiku-5-5", "claude-sonnet-5-5"]);
  assert.equal(r.byModel["claude-haiku-5-5"]!.output, 50);
});

test("tokens: a streamed message keeps its final (largest) usage; time range excludes work outside the task", () => {
  const f = transcript([rec("m1", "2026-12-03T10:00:00Z", U(1, 10)), rec("m1", "2026-12-03T10:00:01Z", U(1, 400)), rec("old", "2026-12-03T08:00:00Z", U(7, 7000)), rec("late", "2026-12-03T12:00:00Z", U(8, 8000))]);
  assert.equal(tokensFromTranscript(f, { from: "2026-12-03T09:00:00Z", to: "2026-12-03T11:00:00Z" }).total.output, 400);
  assert.equal(tokensFromTranscript(f).total.output, 400 + 7000 + 8000);
});

test("sub-agent transcripts beside the session are included; missing files give zeros, not errors", () => {
  const f = transcript([rec("m1", "2026-12-03T10:00:00Z", U(1, 100))]);
  const sub = join(f.replace(/\.jsonl$/, ""), "subagents"); mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "agent-abc.jsonl"), rec("s1", "2026-12-03T10:00:30Z", U(2, 300)) + "\n");
  assert.equal(transcriptFiles(f).length, 2);
  assert.equal(tokensFromTranscript("/nonexistent/x.jsonl").total.messages, 0);
});

function boot() {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  return { f, store, t };
}

test("timeline: every state the task entered is recorded, including approval-driven ones; real timings split active vs waiting", () => {
  const { store, t } = boot();
  writeFileSync(join(t.runDir, "p.md"), "# Plan\nBuild header tests first. Acceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "p.md"), ["a.tsx"]);
  recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  const states = store.task(t.id).history!.map((h) => h.state);
  assert.deepEqual(states, ["INITIALIZING", "PLANNING", "WAITING_PLAN_APPROVAL", "DEVELOPING"]);
  // Pin the timeline to known instants and check the arithmetic exactly.
  store.mutate((s) => {
    const x = s.tasks[t.id]!; x.createdAt = "2026-12-03T10:00:00.000Z";
    x.history = [["INITIALIZING", "10:00:00"], ["PLANNING", "10:01:00"], ["WAITING_PLAN_APPROVAL", "10:05:00"], ["DEVELOPING", "10:35:00"], ["REVISING", "10:50:00"], ["VERIFYING", "10:55:00"], ["WAITING_CI", "11:00:00"], ["COMPLETED", "11:30:00"]]
      .map(([state, at]) => ({ state: state as never, at: `2026-12-03T${at}.000Z` }));
    x.state = "COMPLETED"; x.updatedAt = "2026-12-03T11:30:00.000Z"; x.retries = 1;
  });
  const m = computeMetrics(store, store.task(t.id));
  assert.equal(m.elapsedSeconds, 90 * 60);
  assert.equal(m.approvalWaitSeconds, 30 * 60);
  assert.equal(m.externalWaitSeconds, 30 * 60);
  assert.equal(m.activeSeconds, 30 * 60);                       // 1+4 (init/plan) + 15 + 5 + 5 ... = 30 min of work
  assert.equal(m.activeSeconds + m.approvalWaitSeconds + m.externalWaitSeconds + m.stoppedSeconds, m.elapsedSeconds);
  assert.equal(m.revisionCycles, 1); assert.equal(m.approvals["plan:approve"], 1);
  assert.equal(m.costUsd, null); assert.equal(m.tokens, null);
  assert.match(formatMetrics(m), /cost: n\/a \(not estimated/);
  assert.ok(m.warnings.some((w) => /No Claude session was linked/.test(w)));        // says so instead of inventing tokens
});

test("rejection and cancellation also appear in the timeline", () => {
  const { store, t } = boot();
  writeFileSync(join(t.runDir, "p.md"), "# Plan\nBuild header tests first. Acceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "p.md"));
  recordDecision(store, { team: "1", type: "plan", decision: "reject" });
  assert.equal(store.task(t.id).history!.at(-1)!.state, "CANCELLED");
});

test("hooks link sessions + count agent calls by role (once per session; only inside a task worktree; never throws)", () => {
  const { store, t, f } = boot();
  const tx = transcript([rec("m1", new Date().toISOString(), U(3, 333, 10, 20))]);
  const base = { cwd: t.worktree, session_id: "sess-1", transcript_path: tx };
  recordHookActivity(base, "session"); recordHookActivity(base, "session");
  recordHookActivity({ ...base, tool_name: "Agent", tool_input: { subagent_type: "esspi-ai-dev:planning" } }, "agent-call");
  recordHookActivity({ ...base, tool_name: "Agent", tool_input: { subagent_type: "esspi-ai-dev:planning" } }, "agent-call");
  recordHookActivity({ ...base, tool_name: "Agent", tool_input: { subagent_type: "esspi-ai-dev:development" } }, "agent-call");
  recordHookActivity({ cwd: f.work, session_id: "other", transcript_path: tx }, "session");        // main checkout: not a task session
  recordHookActivity({ cwd: "/nonexistent", session_id: "z" }, "session"); recordHookActivity({}, "agent-call");
  const m = computeMetrics(store, store.task(t.id));
  assert.deepEqual(m.agentCalls, { planning: 2, development: 1 });
  assert.equal(m.tokens!.sessionsLinked, 1); assert.equal(m.tokens!.total.output, 333); assert.equal(m.tokens!.total.cacheRead, 10);
  assert.match(formatMetrics(m), /de-duplicated/);
});

test("pending is machine-readable for tooling", () => {
  const { store, t } = boot();
  assert.equal(pendingKind(store.task(t.id)), null);
  writeFileSync(join(t.runDir, "p.md"), "# Plan\nBuild header tests first. Acceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "p.md"));
  assert.equal(pendingKind(store.task(t.id))!.type, "plan");
  void advance; void verifyRecord; void commitIn;
});
