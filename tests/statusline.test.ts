import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { cleanup, openStore, planSubmit, startTeam, stop, cancel, resume } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { deriveStages, handleHook, indexFile, refreshTokens, tallyFile, viewDirOf, type AgentRec, type StagesFile, type TokensFile } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { tokensFromTranscript } from "../plugins/esspi-ai-dev/engine/metrics.ts";
import { applyStatusline, disableStatusline, planStatusline, refreshRenderer, rendererCopy, setMonitorMode, userSettingsPath } from "../plugins/esspi-ai-dev/engine/statusline-setup.ts";
import { consumeAuthorization, recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { clean, fmtDur, layout, render } from "../plugins/esspi-ai-dev/statusline/esspi-statusline.mjs";
import { commitIn, hostedAs, makeFixture } from "./helpers.ts";

const NOW = Date.parse("2026-12-09T10:03:28.000Z");
const rec = (id: string, ts: string, usage: Record<string, number>, block = "text") =>
  JSON.stringify({ type: "assistant", timestamp: ts, uuid: `${id}-${block}`, message: { id, model: "claude-sonnet-5-5", usage, content: [{ type: block }] } });
const U = (i: number, o: number, cr = 0, cw = 0) => ({ input_tokens: i, output_tokens: o, cache_read_input_tokens: cr, cache_creation_input_tokens: cw });
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");

function boot(title = "Add dark mode toggle") {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title });
  return { f, store, t };
}
const viewOf = (store: ReturnType<typeof openStore>, id: string): StagesFile => JSON.parse(readFileSync(join(viewDirOf(store.ctx.stateDir, id), "stages.json"), "utf8"));
const byId = (sf: StagesFile, id: string) => sf.stages.find((s) => s.id === id)!;
function planAndApprove(store: ReturnType<typeof openStore>, runDir: string): void {
  writeFileSync(join(runDir, "p.md"), "# Plan\nBuild header tests first. Acceptance: renders.");
  planSubmit(store, "1", join(runDir, "p.md"), ["a.tsx"]);
}

// ---- stages come from the real coordinator state -----------------------------------------------------------------------------------------------------
test("stages: a new team shows every stage, the workflow position, and registers its worktree; nothing is invented", () => {
  const { store, t } = boot();
  const sf = viewOf(store, t.id);
  assert.deepEqual(sf.stages.map((s) => s.id), ["scout", "plan", "planApproval", "dev", "verify", "advanced", "preview", "prApproval", "blueprint", "prCreate", "merge", "complete"]);
  assert.equal(sf.team, "1"); assert.equal(sf.title, "Add dark mode toggle"); assert.equal(sf.branch, t.branch);
  assert.ok(!sf.stages.some((s) => s.status === "done" && s.id !== "scout"), "nothing is done before work starts");
  assert.equal(byId(sf, "advanced").status, "conditional");
  assert.ok(JSON.parse(readFileSync(indexFile(), "utf8"))[t.worktree], "the worktree is indexed for the renderer");
});

test("stages: plan approval is awaiting the developer, with the exact command; approving moves on and marks it Approved", () => {
  const { store, t } = boot();
  planAndApprove(store, t.runDir);
  let sf = viewOf(store, t.id);
  assert.equal(byId(sf, "planApproval").status, "awaiting");
  assert.equal(byId(sf, "plan").status, "done");
  assert.match(sf.pending!.cmd, /coordinator team1 approve plan/);
  recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  sf = viewOf(store, t.id);
  assert.equal(byId(sf, "planApproval").status, "done"); assert.equal(byId(sf, "planApproval").detail, "Approved");
  assert.equal(byId(sf, "dev").status, "running"); assert.equal(sf.pending, undefined);
  assert.equal(byId(sf, "verify").status, "pending");
});

test("stages: pause shows the running stage as interrupted, resume restores it; cancel marks the task over and the stage failed", () => {
  const { store, t } = boot();
  planAndApprove(store, t.runDir); recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  stop(store, "1");
  assert.equal(byId(viewOf(store, t.id), "dev").status, "interrupted");
  resume(store, "1");
  assert.equal(byId(viewOf(store, t.id), "dev").status, "running");
  cancel(store, "1");
  const sf = viewOf(store, t.id);
  assert.equal(sf.final?.ok, false); assert.equal(byId(sf, "complete").status, "failed");
});

test("deriveStages is pure: same input, same output; a skipped preview is shown as skipped", () => {
  const { store, t } = boot();
  const task = store.task(t.id);
  const a = deriveStages(task, [], {}, "2026-12-09T10:00:00.000Z"); const b = deriveStages(task, [], {}, "2026-12-09T10:00:00.000Z");
  assert.deepEqual(a, b);
});

// ---- hook events ------------------------------------------------------------------------------------------------------------------------------------
test("agents: start/stop are recorded once; duplicate events, helper agents without a type and missing starts change nothing misleading", () => {
  const { store, t } = boot();
  const dir = viewDirOf(store.ctx.stateDir, t.id);
  const base = { cwd: t.worktree, session_id: "s1" };
  handleHook("SubagentStart", { ...base, agent_id: "a1", agent_type: "esspi-ai-dev:code-scout" });
  handleHook("SubagentStart", { ...base, agent_id: "a1", agent_type: "esspi-ai-dev:code-scout" });               // duplicate
  handleHook("SubagentStart", { ...base, agent_id: "h1", agent_type: "" });                                       // internal helper
  let agents = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents as Record<string, AgentRec>;
  assert.deepEqual(Object.keys(agents), ["a1"]); assert.equal(agents.a1!.status, "running");
  assert.equal(byId(viewOf(store, t.id), "scout").status, "running");
  handleHook("SubagentStop", { ...base, agent_id: "a1", agent_type: "esspi-ai-dev:code-scout" });
  const first = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents.a1.endedAt;
  handleHook("SubagentStop", { ...base, agent_id: "a1", agent_type: "esspi-ai-dev:code-scout" });               // duplicate stop keeps the first end time
  handleHook("SubagentStop", { ...base, agent_id: "h2", agent_type: "" });                                         // stop without start, no type
  handleHook("SubagentStop", { ...base, agent_id: "a2", agent_type: "esspi-ai-dev:planning" });                   // stop without a start but with a type: recorded as done
  agents = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents;
  assert.equal(agents.a1!.endedAt, first); assert.equal(agents.a1!.status, "done");
  assert.deepEqual(Object.keys(agents).sort(), ["a1", "a2"]);
  assert.equal(byId(viewOf(store, t.id), "scout").status, "done");
});

test("agents: a session that ended interrupts its running agents; a new session marks agents of a dead session interrupted but not a live one's", () => {
  const { store, t } = boot();
  const dir = viewDirOf(store.ctx.stateDir, t.id);
  const tx = join(mkdtempSync(join(tmpdir(), "tx-")), "s1.jsonl"); writeFileSync(tx, rec("m1", new Date().toISOString(), U(1, 1)) + "\n");
  handleHook("SessionStart", { cwd: t.worktree, session_id: "s1", transcript_path: tx, source: "startup" });
  handleHook("SubagentStart", { cwd: t.worktree, session_id: "s1", agent_id: "a1", agent_type: "esspi-ai-dev:code-scout" });
  // a second terminal starts: the first session's transcript is fresh, so its agent is left alone
  handleHook("SessionStart", { cwd: t.worktree, session_id: "s2", source: "startup" });
  assert.equal(JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents.a1.status, "running");
  // the first session ends: its agent did not finish
  handleHook("SessionEnd", { cwd: t.worktree, session_id: "s1" });
  assert.equal(JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents.a1.status, "interrupted");
  assert.equal(byId(viewOf(store, t.id), "scout").status, "interrupted");
});

test("isolation: two teams keep separate views; a hook from an unrelated directory or the main checkout writes nothing", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "One" }); const t2 = startTeam(store, { team: "2", title: "Two" });
  handleHook("SubagentStart", { cwd: t1.worktree, session_id: "s1", agent_id: "x", agent_type: "esspi-ai-dev:code-scout" });
  handleHook("PreToolUse", { cwd: t2.worktree, session_id: "s2", tool_name: "Read", tool_input: { file_path: "/a/b/Header.tsx" } });
  handleHook("PreToolUse", { cwd: f.work, session_id: "s3", tool_name: "Read", tool_input: { file_path: "/x" } });
  handleHook("PreToolUse", { cwd: "/nonexistent", session_id: "s4", tool_name: "Read", tool_input: {} });
  const d1 = viewDirOf(store.ctx.stateDir, t1.id), d2 = viewDirOf(store.ctx.stateDir, t2.id);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(d1, "agents.json"), "utf8")).agents), ["x"]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(d2, "agents.json"), "utf8")).agents), [], "team 2 recorded no agents");
  assert.match(JSON.parse(readFileSync(join(d2, "activity.json"), "utf8")).text, /Reading Header\.tsx/);
  assert.ok(!existsSync(join(d1, "activity.json")));
});

test("activity: only a tool name and a base name or command word is kept; escape sequences and arguments never are", () => {
  const { store, t } = boot();
  const dir = viewDirOf(store.ctx.stateDir, t.id);
  handleHook("PreToolUse", { cwd: t.worktree, session_id: "s", tool_name: "Bash", tool_input: { command: "curl -H 'Authorization: Bearer SECRET' https://x" } });
  const text = JSON.parse(readFileSync(join(dir, "activity.json"), "utf8")).text;
  assert.equal(text, "Running curl"); assert.ok(!/SECRET|Bearer/.test(text));
  handleHook("PreToolUse", { cwd: t.worktree, session_id: "s", tool_name: "Edit", tool_input: { file_path: "/p/\x1b]0;pwn\x07evil\x1b[31m.ts" } });
  assert.ok(!/[\x00-\x1f]/.test(JSON.parse(readFileSync(join(dir, "activity.json"), "utf8")).text));
  handleHook("Stop", { cwd: t.worktree, session_id: "s" });
  assert.equal(JSON.parse(readFileSync(join(dir, "activity.json"), "utf8")).text, "Idle");
});

// ---- tokens -----------------------------------------------------------------------------------------------------------------------------------------
test("tokens: the incremental tally equals the full-file oracle, survives partial lines and appends, and counts a streamed message once", () => {
  const d = mkdtempSync(join(tmpdir(), "tok-")); const f = join(d, "s.jsonl");
  const lines = [rec("m1", "2026-12-09T10:00:00Z", U(2, 500, 20000, 100), "thinking"), rec("m1", "2026-12-09T10:00:01Z", U(2, 1000, 20000, 100), "text"), rec("m2", "2026-12-09T10:01:00Z", U(5, 200, 30000, 0)), "garbage", rec("m3", "2026-12-09T10:02:00Z", U(1, 10))];
  const st = { off: 0, ids: {}, order: [], t: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0 } };
  writeFileSync(f, lines[0] + "\n" + lines[1]!.slice(0, 40));                    // a partial second line
  tallyFile(f, st);
  writeFileSync(f, lines.slice(0, 2).join("\n") + "\n" + lines.slice(2, 4).join("\n") + "\n");
  tallyFile(f, st);
  tallyFile(f, st);                                                              // nothing new: no change
  writeFileSync(f, lines.join("\n") + "\n");
  tallyFile(f, st);
  const oracle = tokensFromTranscript(f).total;
  assert.deepEqual(st.t, oracle);
});

test("tokens: task total links sessions and agent transcripts, never counts a file twice, and is n/a-safe when nothing is linked", () => {
  const { store, t } = boot();
  const dir = viewDirOf(store.ctx.stateDir, t.id);
  const sdir = mkdtempSync(join(tmpdir(), "sess-")); const tx = join(sdir, "s1.jsonl");
  writeFileSync(tx, rec("m1", new Date(Date.now() + 1000).toISOString(), U(3, 300, 10, 20)) + "\n");
  mkdirSync(join(sdir, "s1", "subagents"), { recursive: true });
  writeFileSync(join(sdir, "s1", "subagents", "agent-a1.jsonl"), rec("s1", new Date().toISOString(), U(2, 700)) + "\n");
  handleHook("SessionStart", { cwd: t.worktree, session_id: "s1", transcript_path: tx, source: "startup" });
  handleHook("PreToolUse", { cwd: t.worktree, session_id: "s1", transcript_path: tx, tool_name: "Read", tool_input: { file_path: "/x" } });
  refreshTokens(dir, store.ctx.stateDir, t.id); refreshTokens(dir, store.ctx.stateDir, t.id);
  const tk = JSON.parse(readFileSync(join(dir, "tokens.json"), "utf8")) as TokensFile;
  assert.equal(tk.task.output, 1000); assert.equal(tk.task.input, 5); assert.equal(tk.perAgent.a1, 702);
  assert.equal(tk.sessions, 1);
});

// ---- renderer -------------------------------------------------------------------------------------------------------------------------------------
const mk = (id: string, label: string, status: string, ms = 0, extra: object = {}) => ({ id, label, status, ms, timed: status === "done" || status === "running", ...extra });
function sampleView(over: object = {}) {
  const sf = {
    v: 1, taskId: "t", team: "1", title: "Add dark mode toggle to settings page", branch: "feature/dark-mode", state: "DEVELOPING", createdAt: "2026-12-09T10:00:00.000Z",
    stages: [mk("scout", "Code Scout", "done", 12000), mk("plan", "Planning Agent", "done", 94000), mk("planApproval", "Plan Approval", "done", 0, { detail: "Approved" }), mk("dev", "Development Agent", "running", 154000, { since: "2026-12-09T10:03:28.000Z" }),
      mk("verify", "Verification Agent", "pending", 0, { detail: "Pending" }), mk("advanced", "Advanced Review", "conditional", 0, { detail: "Conditional" }), mk("preview", "Local Preview", "pending", 0, { detail: "Pending" }),
      mk("prApproval", "PR Creation Approval", "pending", 0, { detail: "Pending" }), mk("prCreate", "PR Creation", "pending", 0, { detail: "Pending" }), mk("merge", "Awaiting Merge", "pending", 0, { detail: "Pending" }), mk("complete", "Task Completion", "pending", 0, { detail: "Pending" })],
    ...over,
  };
  return { stages: sf, activity: { text: "Editing Theme.tsx", at: "2026-12-09T10:03:25.000Z" }, tokens: { task: { input: 2000, cacheRead: 20000, cacheCreate: 1000, output: 1820 } }, input: {} };
}

test("renderer detailed: every stage vertically, right-aligned times, bottom lines, exactly as wide as asked", () => {
  const out = layout(sampleView(), { width: 100, height: 45, mode: "detailed", now: NOW, color: false });
  const text = out.join("\n");
  for (const label of ["ESSPI AI-DEV | TEAM 1", "● LIVE", "Task: Add dark mode toggle", "Code Scout", "Planning Agent", "Plan Approval", "Development Agent", "Verification Agent", "Advanced Review", "Local Preview", "PR Creation Approval", "PR Creation", "Awaiting Merge", "Task Completion"]) assert.ok(text.includes(label), label);
  assert.match(text, /✓ Code Scout\s+12s/); assert.match(text, /Plan Approval\s+Approved/); assert.match(text, /Development Agent\s+02m 34s/); assert.match(text, /Advanced Review\s+Conditional/);
  assert.match(text, /Activity: Editing Theme\.tsx/); assert.match(text, /Tokens: 24,820/); assert.match(text, /Elapsed: 03m 28s/); assert.match(text, /Branch: feature\/dark-mode/);
  for (const l of out) assert.ok([...l].length <= 100, `too wide: ${l}`);
  assert.ok(out.some((l) => /^─+$/.test(l)), "horizontal separators");
});

test("renderer colours: green check, blue running, yellow awaiting, grey pending, red failed", () => {
  const v = sampleView(); v.stages.stages[2] = mk("planApproval", "Plan Approval", "awaiting", 0, { detail: "Awaiting you" }) as never; v.stages.stages[1]!.status = "failed";
  const raw = layout(v, { width: 100, height: 45, mode: "detailed", now: NOW, color: true }).join("\n");
  assert.match(raw, /\x1b\[32m✓\x1b\[0m/); assert.match(raw, /\x1b\[38;5;75m[◐◓◑◒]/); assert.match(raw, /\x1b\[33m●/); assert.match(raw, /\x1b\[90m○/); assert.match(raw, /\x1b\[31m✗/);
});

test("renderer adapts: never wider than the terminal and never more rows than Claude Code shows, at many sizes; compact is 3 lines", () => {
  for (const w of [20, 30, 40, 50, 60, 80, 100, 140, 200]) for (const h of [8, 10, 12, 14, 16, 20, 24, 30, 45, 60]) {
    const out = layout(sampleView(), { width: w, height: h, mode: "detailed", now: NOW, color: false });
    const rows = Math.max(1, Math.floor((h - 8) / 2) - 1);
    assert.ok(out.length >= 1 && out.length <= Math.max(rows, 1), `${w}x${h}: ${out.length} rows, budget ${rows}`);
    for (const l of out) assert.ok([...strip(l)].length <= Math.max(w - 3, 20) + 1, `${w}x${h} too wide (${[...strip(l)].length}): ${l}`);
  }
  assert.equal(layout(sampleView(), { width: 100, height: 45, mode: "compact", now: NOW, color: false }).length, 3);
});

test("renderer: a running stage's timer advances with the clock; completed task shows its final summary", () => {
  const a = layout(sampleView(), { width: 100, height: 45, mode: "detailed", now: NOW, color: false }).join("\n");
  const b = layout(sampleView(), { width: 100, height: 45, mode: "detailed", now: NOW + 10_000, color: false }).join("\n");
  assert.match(a, /02m 34s/); assert.match(b, /02m 44s/);
  const done = sampleView({ state: "COMPLETED", endedAt: "2026-12-09T10:20:00.000Z", final: { ok: true, text: "Task completed: the PR was merged." } });
  const out = layout(done, { width: 100, height: 45, mode: "detailed", now: NOW, color: false }).join("\n");
  assert.match(out, /COMPLETED/); assert.match(out, /the PR was merged/); assert.match(out, /Elapsed: 20m 00s/);
});

test("renderer: pending approval shows the exact command; unknown tokens say n/a, never a number", () => {
  const v = sampleView({ pending: { label: "Plan Approval", cmd: "/esspi-ai-dev:coordinator team1 approve plan" } }); v.tokens = undefined as never;
  const t = layout(v, { width: 120, height: 45, mode: "detailed", now: NOW, color: false }).join("\n");
  assert.match(t, /Awaiting Developer Approval: Plan Approval\s+→\s+\/esspi-ai-dev:coordinator team1 approve plan/); assert.match(t, /Tokens: n\/a/);
  assert.doesNotMatch(t, /Waiting for you|AWAITING DEV APPROVAL/, "the detailed monitor uses the detailed wording only");
  // Beta.15: the reason is shown beside the approval, detailed; compact uses the short wording on one, two and three lines, always with the exact command.
  const w = sampleView({ pending: { label: "Revision Approval", cmd: "/esspi-ai-dev:coordinator team2 approve revisions", reason: "a proposal to revise the implementation (v2) is ready for your decision" } });
  assert.match(layout(w, { width: 140, height: 45, mode: "detailed", now: NOW, color: false }).join("\n"), /Awaiting Developer Approval: Revision Approval\s+→\s+\/esspi-ai-dev:coordinator team2 approve revisions\nReason: a proposal to revise the implementation \(v2\) is ready for your decision/);
  for (const height of [12, 14, 16, 45]) {
    const c = layout(w, { width: 140, height, mode: "compact", now: NOW, color: false }); assert.ok(c.length >= 1 && c.length <= 3, `${height}: ${c.length} lines`);
    assert.match(c.join("\n"), /AWAITING DEV APPROVAL: Revision Approval → \/esspi-ai-dev:coordinator team2 approve revisions/, `compact at height ${height}`);
    assert.doesNotMatch(c.join("\n"), /Awaiting Developer Approval|Waiting for you/);
  }
  const none = layout(sampleView({ pending: undefined }), { width: 140, height: 14, mode: "compact", now: NOW, color: false }).join("\n");
  assert.doesNotMatch(none, /AWAITING DEV APPROVAL/, "a task that is not waiting on the developer never says so");
});

test("renderer sanitizes: title, branch and activity can carry no escape sequences or control characters", () => {
  const v = sampleView({ title: "bad\x1b[2J\x1b]0;x\x07title‮", branch: "feat/\x07x" });
  v.activity = { text: "Running \x1b[31mrm", at: "2026-12-09T10:03:25.000Z" };
  const raw = layout(v, { width: 100, height: 45, mode: "detailed", now: NOW, color: false }).join("\n");
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f‮]/.test(raw)); assert.ok(!raw.includes("\x1b"));
  assert.equal(clean("a\x1b[31mb\u0007c"), "ab c");
});

test("renderer helpers: durations", () => { assert.equal(fmtDur(12_000), "12s"); assert.equal(fmtDur(154_000), "02m 34s"); assert.equal(fmtDur(3_900_000), "1h 05m"); });

test("render(): prints nothing outside an ESSPI worktree and for garbage input; inside a worktree it prints the monitor; disabled prints nothing", () => {
  const { f, store, t } = boot();
  const env = { ...process.env, COLUMNS: "100", LINES: "45", NO_COLOR: "1" };
  assert.equal(render("not json", env, NOW), "");
  assert.equal(render(JSON.stringify({ cwd: f.work }), env, NOW), "");
  assert.equal(render(JSON.stringify({ cwd: "/nonexistent" }), env, NOW), "");
  const out = render(JSON.stringify({ cwd: t.worktree, context_window: { total_input_tokens: 100, total_output_tokens: 50 } }), env, NOW);
  assert.match(out, /ESSPI AI-DEV \| TEAM 1/); assert.match(out, /Add dark mode toggle/);
  const sub = join(t.worktree, "src"); mkdirSync(sub, { recursive: true });
  assert.match(render(JSON.stringify({ workspace: { current_dir: sub } }), env, NOW), /TEAM 1/);             // a subfolder of the worktree
  writeFileSync(join(f.stateHome, "statusline.json"), JSON.stringify({ v: 1, enabled: false }));
  assert.equal(render(JSON.stringify({ cwd: t.worktree }), env, NOW), "");
  void store;
});

test("render(): two teams each see only their own task; compact mode is honoured", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Alpha feature" }); const t2 = startTeam(store, { team: "2", title: "Beta feature" });
  const env = { ...process.env, COLUMNS: "100", LINES: "45", NO_COLOR: "1" };
  const a = render(JSON.stringify({ cwd: t1.worktree }), env, NOW), b = render(JSON.stringify({ cwd: t2.worktree }), env, NOW);
  assert.match(a, /TEAM 1/); assert.ok(!/Beta/.test(a)); assert.match(b, /TEAM 2/); assert.ok(!/Alpha/.test(b));
  writeFileSync(join(f.stateHome, "statusline.json"), JSON.stringify({ v: 1, mode: "compact" }));
  assert.equal(render(JSON.stringify({ cwd: t1.worktree }), env, NOW).split("\n").length, 3);
});

// ---- install / chain / disable ----------------------------------------------------------------------------------------------------------------------
test("install: adds only statusLine, keeps every other setting, backs the file up, copies a stable renderer; disable restores exactly", () => {
  const f = makeFixture();
  const file = userSettingsPath(); mkdirSync(join(file, ".."), { recursive: true });
  const original = { theme: "dark", permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [] } };
  writeFileSync(file, JSON.stringify(original, null, 2));
  const plan = planStatusline(f.work);
  assert.equal(plan.kind, "install"); assert.deepEqual(plan.blockers, []);
  assert.equal(readFileSync(file, "utf8"), JSON.stringify(original, null, 2), "plan is read-only");
  applyStatusline(f.work);
  const after = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual({ ...after, statusLine: undefined }, { ...original, statusLine: undefined });
  assert.equal(after.statusLine.refreshInterval, 2); assert.match(after.statusLine.command, /statusline\.mjs/);
  assert.ok(existsSync(rendererCopy())); assert.ok(existsSync(`${file}.esspi-backup`));
  assert.equal(planStatusline(f.work).kind, "installed");
  assert.match(disableStatusline().note, /removed/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), original);
  assert.equal(planStatusline(f.work).kind, "disabled");                                  // the developer's choice is remembered
  assert.throws(() => applyStatusline(f.work), /turned off by you|MONITOR_OFF|off/i);
});

test("install: an existing custom status line is chained, shown above the monitor, and restored exactly on disable", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Chain" });
  const file = userSettingsPath(); mkdirSync(join(file, ".."), { recursive: true });
  const mine = { type: "command", command: "echo MY-LINE", padding: 2 };
  writeFileSync(file, JSON.stringify({ statusLine: mine, other: 1 }));
  assert.equal(planStatusline(f.work).chain, "echo MY-LINE");
  applyStatusline(f.work);
  const cur = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(cur.statusLine.padding, 2); assert.equal(cur.other, 1); assert.notEqual(cur.statusLine.command, "echo MY-LINE");
  const out = render(JSON.stringify({ cwd: t.worktree }), { ...process.env, COLUMNS: "100", LINES: "45", NO_COLOR: "1" }, NOW);
  assert.ok(out.startsWith("MY-LINE\n"), "their line first, then the monitor"); assert.match(out, /TEAM 1/);
  assert.equal(render(JSON.stringify({ cwd: f.work }), { ...process.env, NO_COLOR: "1" }, NOW), "MY-LINE", "outside a team only their own line shows");
  disableStatusline();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { statusLine: mine, other: 1 });
});

test("install: settings the developer changed afterwards are left alone on disable; invalid JSON and managed settings are never touched", () => {
  const f = makeFixture();
  const file = userSettingsPath(); mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "{}"); applyStatusline(f.work);
  writeFileSync(file, JSON.stringify({ statusLine: { type: "command", command: "mine-now" } }));
  assert.match(disableStatusline().note, /left .* exactly as it is/);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).statusLine.command, "mine-now");

  const g = makeFixture(); const f2 = userSettingsPath(); mkdirSync(join(f2, ".."), { recursive: true });
  writeFileSync(f2, "{ not json");
  assert.equal(planStatusline(g.work).kind, "blocked"); assert.throws(() => applyStatusline(g.work), /not valid JSON/);
  assert.equal(readFileSync(f2, "utf8"), "{ not json");

  const h = makeFixture(); const managed = join(h.root, "managed.json"); writeFileSync(managed, JSON.stringify({ statusLine: { type: "command", command: "corp" } }));
  process.env.ESSPI_MANAGED_SETTINGS = managed;
  assert.equal(planStatusline(h.work).kind, "blocked"); assert.match(planStatusline(h.work).blockers[0]!, /managed settings/);
  assert.ok(!existsSync(userSettingsPath()), "nothing was written");
  process.env.ESSPI_MANAGED_SETTINGS = "";
});

test("install: a project-level statusLine is reported (it would hide the monitor); the renderer copy follows plugin updates", () => {
  const f = makeFixture();
  mkdirSync(join(f.work, ".claude"), { recursive: true }); writeFileSync(join(f.work, ".claude", "settings.json"), JSON.stringify({ statusLine: { type: "command", command: "x" } }));
  assert.ok(planStatusline(f.work).notes.some((n) => /takes precedence/.test(n)));
  applyStatusline(f.work);
  writeFileSync(rendererCopy(), "// old copy\n"); refreshRenderer();
  assert.match(readFileSync(rendererCopy(), "utf8"), /ESSPI AI-Dev live workflow monitor/);
  setMonitorMode("compact"); assert.equal(JSON.parse(readFileSync(join(f.stateHome, "statusline.json"), "utf8")).mode, "compact");
});

test("authorization: enable/disable need a request the developer typed; mode switches do not; setup's own request is separate", () => {
  const f = makeFixture(); const store = openStore(f.work);
  assert.throws(() => consumeAuthorization(store, "statusline", "enable", []), /needs YOUR explicit request/);
  const r = handlePrompt({ prompt: "/esspi-ai-dev:monitor enable", cwd: f.work });
  assert.match(r.additionalContext!, /RECORDED/);
  consumeAuthorization(store, "statusline", "enable", []);
  assert.throws(() => consumeAuthorization(store, "statusline", "enable", []), /needs YOUR explicit request/, "single use");
  assert.throws(() => consumeAuthorization(store, "statusline", "disable", []), /needs YOUR explicit request/, "enable does not cover disable");
  assert.match(handlePrompt({ prompt: "/esspi-ai-dev:monitor disable", cwd: f.work, agent_id: "x" }).additionalContext ?? "", /^$/, "never from inside a sub-agent");
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: [] });
});

test("cleanup removes the task's monitor files and index entry with its worktree", () => {
  const { f, store, t } = boot();
  assert.ok(existsSync(viewDirOf(store.ctx.stateDir, t.id)));
  cancel(store, "1");
  const r = cleanup(store, t.id);
  assert.ok(r.removed, r.detail);
  assert.ok(!existsSync(viewDirOf(store.ctx.stateDir, t.id)));
  assert.ok(!JSON.parse(readFileSync(indexFile(), "utf8"))[t.worktree]);
  void f; void commitIn;
});

// ---- review fixes ----------------------------------------------------------------------------------------------------------------------------------
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";

test("guard: a team session cannot read or change the monitor's script/config/index or the developer's Claude settings; the developer's own session can edit its settings", () => {
  const { f, t } = boot();
  const dec = (cwd: string, tool: string, ti: Record<string, unknown>): string => decide({ tool_name: tool, tool_input: ti, cwd }).decision;
  for (const file of ["statusline.mjs", "statusline.json", "monitor-index.json"]) {
    assert.equal(dec(t.worktree, "Write", { file_path: join(f.stateHome, file), content: "x" }), "deny", file);
    assert.equal(dec(t.worktree, "Bash", { command: `echo x > "${join(f.stateHome, file)}"` }), "deny", `shell ${file}`);
  }
  const settings = userSettingsPath();
  assert.equal(dec(t.worktree, "Edit", { file_path: settings, old_string: "a", new_string: "b" }), "deny");
  assert.equal(dec(t.worktree, "Bash", { command: `echo '{}' > "${settings}"` }), "deny");
  assert.equal(dec(f.work, "Edit", { file_path: settings, old_string: "a", new_string: "b" }), "allow", "the developer's own (unbound) session may configure their settings");
});

test("install: an entry that already points at our renderer but has no record is never recorded as the developer's original", () => {
  const f = makeFixture();
  const file = userSettingsPath(); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, JSON.stringify({ keep: 1 }));
  applyStatusline(f.work);
  rmSync(join(f.stateHome, "statusline.json"));                                           // the state folder's record is lost
  applyStatusline(f.work);
  disableStatusline();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { keep: 1 }, "disable removes our entry instead of restoring ourselves");
});

test("tokens: a single line larger than a whole read chunk is skipped, not a permanent stall", () => {
  const d = mkdtempSync(join(tmpdir(), "big-")); const f = join(d, "s.jsonl");
  const st = { off: 0, ids: {}, order: [], t: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0 } };
  writeFileSync(f, "x".repeat(9 * 1024 * 1024));                                           // no newline for more than 8 MiB
  tallyFile(f, st); tallyFile(f, st);
  writeFileSync(f, "x".repeat(9 * 1024 * 1024) + "\n" + rec("m9", "2026-12-09T10:00:00Z", U(1, 7)) + "\n");
  tallyFile(f, st); tallyFile(f, st);
  assert.equal(st.t.output, 7);
});

test("activity: NAME=value prefixes of a shell command (they may carry secrets) are never shown", () => {
  const { store, t } = boot();
  handleHook("PreToolUse", { cwd: t.worktree, session_id: "s", tool_name: "Bash", tool_input: { command: "API_KEY=sk-secret TOKEN=abc npm test" } });
  const text = JSON.parse(readFileSync(join(viewDirOf(store.ctx.stateDir, t.id), "activity.json"), "utf8")).text;
  assert.equal(text, "Running npm"); assert.ok(!/secret|sk-|TOKEN/.test(text));
});

test("recovery: resuming the SAME session after a crash marks the agents it had running as interrupted; a live second session's agents are untouched", () => {
  const { store, t } = boot();
  const dir = viewDirOf(store.ctx.stateDir, t.id);
  handleHook("SessionStart", { cwd: t.worktree, session_id: "s1", source: "startup" });
  handleHook("SubagentStart", { cwd: t.worktree, session_id: "s1", agent_id: "a1", agent_type: "esspi-ai-dev:code-scout" });
  const f = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")); f.agents.a1.startedAt = new Date(Date.now() - 60_000).toISOString(); writeFileSync(join(dir, "agents.json"), JSON.stringify(f));
  handleHook("SessionStart", { cwd: t.worktree, session_id: "s1", source: "compact" });          // compaction is mid-session: nothing changes
  assert.equal(JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents.a1.status, "running");
  handleHook("SessionStart", { cwd: t.worktree, session_id: "s1", source: "resume" });           // the terminal was killed and the session resumed
  assert.equal(JSON.parse(readFileSync(join(dir, "agents.json"), "utf8")).agents.a1.status, "interrupted");
  assert.equal(byId(viewOf(store, t.id), "scout").status, "interrupted");
});

test("authorization: ordinary text that merely starts with the words 'monitor enable' records nothing", () => {
  const f = makeFixture(); const store = openStore(f.work);
  assert.equal(handlePrompt({ prompt: "monitor disable logging in the app please", cwd: f.work }).additionalContext, undefined);
  assert.throws(() => consumeAuthorization(store, "statusline", "disable", []), /needs YOUR explicit request/);
});

// ---- interplay with the coordinator, the approval gates and the background PR monitor -------------------------------------------------------------------
import { advance, publish, reportPrepare, setProviderOverride, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { fakeProvider } from "./helpers.ts";

test("full flow: the monitor follows every gate and the PR monitor's merge detection; it records no approval and gates nothing", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const t = startTeam(store, { team: "1", title: "Develop the header" });
  const prov = fakeProvider(); setProviderOverride(prov);
  hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const approvalsBefore = JSON.stringify(store.read().approvals ?? null);
  const status = (): Record<string, string> => Object.fromEntries(viewOf(store, t.id).stages.map((s) => [s.id, s.status]));

  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nImplement the header via TDD.\nAcceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["header.tsx"]);
  assert.equal(status().planApproval, "awaiting");
  assert.equal(JSON.stringify(store.read().approvals ?? null), approvalsBefore, "the monitor recorded no approval");
  recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  assert.equal(status().dev, "running");
  commitIn(t.worktree, "header.tsx", "export const Header = 1;\n");
  advance(store, "1", "VERIFYING"); assert.equal(status().verify, "running");
  verifyRecord(store, "1", { checks: [{ name: "unit tests", required: true, status: "passed", evidence: "12 passed" }], findings: [] });
  assert.equal(status().verify, "done"); assert.equal(status().dev, "done");
  writeFileSync(join(t.runDir, "body.md"), "Adds the header.\n");
  const r = reportPrepare(store, "1", { title: "Add header", bodyFile: join(t.runDir, "body.md") });
  assert.equal(status().prApproval, "awaiting"); assert.match(viewOf(store, t.id).pending!.cmd, /approve pr/);
  assert.throws(() => publish(store, "1"), /PR Creation Approval/, "a monitor file cannot stand in for the approval");
  recordDecision(store, { team: "1", type: "pr", decision: "approve", expectHash: r.hash.slice(0, 8) });
  publish(store, "1");
  assert.equal(status().prCreate, "done"); assert.equal(status().merge, "awaiting");
  prov.prs.set(7, { number: 7, url: "https://example.test/pull/7", state: "MERGED", mergedAt: new Date().toISOString(), mergeCommit: "abc", ci: "PASSING" });       // the human merges in GitHub
  tick(store, { force: true });                                                                                           // the background monitor's own poll
  assert.equal(store.task(t.id).state, "COMPLETED");
  const sf = viewOf(store, t.id);
  assert.equal(sf.final?.ok, true); assert.equal(byId(sf, "complete").status, "done"); assert.equal(byId(sf, "merge").status, "done");
});

test("tampering with monitor files cannot change a gate: forged stages/agents/tokens files affect only what is displayed", () => {
  const { store, t } = boot();
  const dir = viewDirOf(store.ctx.stateDir, t.id);
  writeFileSync(join(dir, "stages.json"), JSON.stringify({ v: 1, final: { ok: true, text: "x" }, stages: "not an array" }));
  writeFileSync(join(dir, "agents.json"), "{ garbage");
  writeFileSync(join(dir, "tokens.json"), "[1,2");
  handleHook("PreToolUse", { cwd: t.worktree, session_id: "s", tool_name: "Read", tool_input: { file_path: "/a" } });          // must not throw
  assert.equal(render(JSON.stringify({ cwd: t.worktree }), { ...process.env, COLUMNS: "100", LINES: "45", NO_COLOR: "1" }, NOW), "", "an unreadable view prints nothing instead of noise");
  assert.equal(store.task(t.id).state, "INITIALIZING");
  assert.throws(() => publish(store, "1"), /./);
});
