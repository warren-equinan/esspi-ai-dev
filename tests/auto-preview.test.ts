// Plan Approval also authorizes the planned preview: task-scoped, plan-bound, verified-only, localhost-only; every other privileged request stays typed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { portFree, probe, startAutoPreview, stopOwnedPreview } from "../plugins/esspi-ai-dev/engine/preview.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { BIN, commitIn, makeFixture, sh } from "./helpers.ts";

const STUB = `const http=require('http');const a=process.argv;const port=Number(a[a.indexOf('--port')+1]);const host=a[a.indexOf('--hostname')+1];
http.createServer((q,r)=>r.end('worktree '+require('path').basename(process.cwd()))).listen(port,host);`;
const PASS = { checks: [{ name: "acceptance criteria", required: true, status: "passed" as const, evidence: "ok" }], findings: [] };
const P = ((): number => { for (let i = 0; i < 200; i++) { const b = 20000 + Math.floor(Math.random() * 20000); if ([0, 1, 2, 3, 4, 5].every((k) => portFree(b + k))) return b; } throw new Error("no free port block"); })();
const live: Store[] = [];
const stopAll = () => { for (const s of live) for (const t of Object.values(s.read().tasks)) stopOwnedPreview(t); live.length = 0; };
afterEach(stopAll); after(stopAll);

function fixture(config: object = {}, pkg?: object) {
  const f = makeFixture();
  writeFileSync(join(f.work, "package.json"), JSON.stringify(pkg ?? { name: "site", scripts: { dev: "node server.js", test: "echo ok" }, dependencies: { next: "15.0.0" } }));
  writeFileSync(join(f.work, "server.js"), STUB);
  writeFileSync(join(f.work, ".gitignore"), "node_modules/\n.next/\n.env*\n");
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "next stub"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); live.push(store);
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ previewPortStart: P, ...config }));
  return { f, store };
}
/** A team whose plan was approved THROUGH THE HOOK (as when the developer types it), built and verified. */
function team(store: Store, n: string, title: string, o: { hook?: boolean; planFiles?: string[] } = {}): Task {
  const t = startTeam(store, { team: n, title });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it with tests first. Acceptance: renders.");
  planSubmit(store, n, join(t.runDir, "plan.md"), o.planFiles ?? [`${title}.tsx`]);
  if (o.hook === false) assert.ok(recordDecision(store, { team: n, type: "plan", decision: "approve" }).ok);
  else assert.match(handlePrompt({ prompt: `/esspi-ai-dev:coordinator team${n} approve plan`, cwd: t.worktree }).additionalContext ?? "", /RECORDED/);
  commitIn(t.worktree, `${title}.tsx`, "export default 1;\n");
  advance(store, n, "VERIFYING");
  assert.equal(verifyRecord(store, n, PASS).next, "PREPARING_FINAL_REPORT");
  mkdirSync(join(t.worktree, "node_modules"), { recursive: true });
  return store.task(t.id);
}
const cli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", env: { ...process.env } });

test("the plan the developer approves shows exactly what the preview would run, and that text is part of the plan hash", () => {
  const { store } = fixture();
  const t = startTeam(store, { team: "1", title: "Header" });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it with tests first. Acceptance: renders.");
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["Header.tsx"]);
  const plan = store.task(t.id).plan!;
  assert.equal(plan.preview?.command, "npm run dev -- --port <auto> --hostname 127.0.0.1");
  const text = readFileSync(plan.file, "utf8");
  assert.match(text, /authorized by approving this plan/); assert.match(text, /127\.0\.0\.1 only/); assert.match(text, /with YOUR user access/);
  assert.match(readFileSync(join(t.runDir, "plan.md"), "utf8"), /Local preview/);                       // the developer reads the same block in the run folder
  const h1 = plan.hash;
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "revise", feedback: "add edge cases" }).ok);   // the developer asks for a revised plan
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["Header.tsx"]);                                    // re-submitting does not stack blocks
  assert.equal(readFileSync(store.task(t.id).plan!.file, "utf8").match(/esspi:preview:begin/g)?.length, 1);
  assert.equal(store.task(t.id).plan!.hash, h1);                                                        // same text, same preview block: same hash
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "revise", feedback: "again" }).ok);
  writeFileSync(store.configFile, JSON.stringify({ previewPortStart: P, autoPreview: false }));          // only the preview block differs now
  planSubmit(store, "1", join(t.runDir, "plan.md"), ["Header.tsx"]);
  assert.notEqual(store.task(t.id).plan!.hash, h1);                                                     // so the preview block really is part of what is approved
});

test("approving the plan (typed, through the hook) authorizes the preview: verified code only, a real localhost URL, same port on refresh", () => {
  const { store } = fixture();
  const t = team(store, "1", "Header");
  const a = (store.read().authorizations ?? []).find((x) => x.taskId === t.id)!;
  assert.equal(a.action, "preview"); assert.equal(a.planHash, t.plan!.hash); assert.deepEqual(a.flags, ["install"]);
  const r = startAutoPreview(store, "1");                                                               // no typed preview request anywhere
  assert.equal(r.preview.state, "READY"); assert.equal(r.preview.mode, "verified"); assert.equal(r.preview.url, `http://127.0.0.1:${P}`);
  assert.equal(probe(P), 200);                                                                          // the URL really answers before it is presented
  assert.equal(startAutoPreview(store, "1").reused, true);                                              // idempotent
  // the code changes (a revision) and is verified again: the refresh keeps the team's port
  commitIn(t.worktree, "Header.tsx", "export default 2;\n");
  store.mutate((s) => { s.tasks[t.id]!.state = "VERIFYING"; });
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  const r2 = startAutoPreview(store, "1");
  assert.equal(r2.reused, false); assert.equal(r2.preview.port, P); assert.equal(probe(P), 200);
  assert.match(r2.messages.join(" "), /Replacing the stale/);
});

test("never on unverified code, never from an approval that was not typed, never beyond the plan", () => {
  const { store } = fixture();
  // no typed approval (recordDecision directly, as an agent or script might): no authorization exists
  const t0 = team(store, "1", "Header", { hook: false });
  assert.equal((store.read().authorizations ?? []).some((x) => x.taskId === t0.id), false);
  assert.throws(() => startAutoPreview(store, "1"), /not authorized.*without a preview|needs YOUR typed request|YOUR typed request/s);
  // a sub-agent's message creates nothing
  const t = startTeam(store, { team: "2", title: "Footer" });
  writeFileSync(join(t.runDir, "plan.md"), "# Plan\nBuild it with tests first. Acceptance: renders.");
  planSubmit(store, "2", join(t.runDir, "plan.md"), ["Footer.tsx"]);
  assert.equal(handlePrompt({ prompt: "/esspi-ai-dev:coordinator team2 approve plan", cwd: t.worktree, agent_id: "sub", agent_type: "x" }).additionalContext, undefined);
  assert.equal(store.task(t.id).state, "WAITING_PLAN_APPROVAL");
  // authorized but not yet verified
  handlePrompt({ prompt: "/esspi-ai-dev:coordinator team2 approve plan", cwd: t.worktree });
  assert.throws(() => startAutoPreview(store, "2"), /not passed verification|verified preview is not available/);
  // the plan changed after the authorization: a new plan hash needs a new approval
  const u = team(store, "3", "Nav");
  store.mutate((s) => { s.tasks[u.id]!.plan!.hash = "e".repeat(64); });
  assert.throws(() => startAutoPreview(store, "3"), /current plan version is not approved|not authorized/);
});

test("if the dev command or dependency files change outside what the plan showed, the preview is NOT started on the plan's authority", () => {
  const { store } = fixture();
  const t = team(store, "1", "Header");
  commitIn(t.worktree, "package.json", JSON.stringify({ name: "site", scripts: { dev: "node server.js", test: "echo ok" }, dependencies: { next: "15.0.0", "left-pad": "1.0.0" } }));
  store.mutate((s) => { s.tasks[t.id]!.state = "VERIFYING"; });
  assert.equal(verifyRecord(store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  assert.throws(() => startAutoPreview(store, "1"), /dependency files changed outside the approved plan: package\.json/);
  // when the plan LISTED package.json, the developer approved that change
  const { store: s2 } = fixture();
  const t2 = team(s2, "1", "Header", { planFiles: ["Header.tsx", "package.json"] });
  commitIn(t2.worktree, "package.json", JSON.stringify({ name: "site", scripts: { dev: "node server.js", test: "echo ok" }, dependencies: { next: "15.0.0", "left-pad": "1.0.0" } }));
  s2.mutate((s) => { s.tasks[t2.id]!.state = "VERIFYING"; });
  verifyRecord(s2, "1", PASS);
  assert.equal(startAutoPreview(s2, "1").preview.state, "READY");
});

test("a plan without a detectable dev command, or with autoPreview off, authorizes nothing; typed requests keep working", () => {
  const { store } = fixture({}, { name: "lib", scripts: { test: "echo ok" } });
  const t = team(store, "1", "Header");
  assert.equal(t.plan!.preview!.command, null);
  assert.match(readFileSync(t.plan!.file, "utf8"), /No automatic preview/);
  assert.throws(() => startAutoPreview(store, "1"), /not authorized/);
  const off = fixture({ autoPreview: false });
  const t2 = team(off.store, "1", "Header");
  assert.match(readFileSync(t2.plan!.file, "utf8"), /switched off/);
  assert.equal((off.store.read().authorizations ?? []).some((x) => x.taskId === t2.id), false);
  assert.throws(() => startAutoPreview(off.store, "1"), /switched off/);
});

test("the CLI: --auto starts exactly the planned preview and cannot be widened; --live and --install still need the developer to type them", () => {
  const { f, store } = fixture();
  const t = team(store, "1", "Header");
  const widened = cli(t.worktree, "preview", "start", "team1", "--auto", "--live");
  assert.notEqual(widened.status, 0); assert.match(widened.stderr, /cannot be combined with --live/);
  const shared = cli(t.worktree, "preview", "start", "team1", "--auto", "--allow-shared-services");
  assert.notEqual(shared.status, 0);
  const typedOnly = cli(t.worktree, "preview", "start", "team1", "--live");                             // no typed request for --live exists
  assert.notEqual(typedOnly.status, 0); assert.match(typedOnly.stderr, /YOUR explicit request|typed by you/);
  const ok = cli(t.worktree, "preview", "start", "team1", "--auto");
  assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, new RegExp(`http://127\\.0\\.0\\.1:${P}`));
  assert.equal(f.work.length > 0, true);
});

test("each team keeps its own preview and port; another team's preview is untouched by a refresh", () => {
  const { store } = fixture();
  const a = team(store, "1", "Header"); const b = team(store, "2", "Footer");
  const ra = startAutoPreview(store, "1"); const rb = startAutoPreview(store, "2");
  assert.notEqual(ra.preview.port, rb.preview.port);
  assert.equal(probe(ra.preview.port!), 200); assert.equal(probe(rb.preview.port!), 200);
  commitIn(a.worktree, "Header.tsx", "export default 9;\n");
  store.mutate((s) => { s.tasks[a.id]!.state = "VERIFYING"; });
  verifyRecord(store, "1", PASS);
  const ra2 = startAutoPreview(store, "1");
  assert.equal(ra2.preview.port, ra.preview.port);                                                       // team 1 keeps its port
  assert.equal(store.task(b.id).preview!.port, rb.preview.port); assert.equal(store.task(b.id).preview!.state, "READY");
  assert.equal(probe(rb.preview.port!), 200);
});
