// Beta.14 Phase 7, scenarios B and C and the provider paths: a single-worker ticket, a three-worker ticket with a dependency graph around occupied slots, a required local preview, the real
// Bitbucket provider code against the fake Bitbucket API, and a run of the real `esspi` command line. SIMULATED: models, hosts, Blueprint's /complete. Real: Git, state, hooks, guard, CLI.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { advance, planSubmit, reportPrepare, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { setPlatformOverride } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { startAutoPreview, stopOwnedPreview } from "../plugins/esspi-ai-dev/engine/preview.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { activateTicket, integrateChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { commitsNamed, esspiCliAs, mergeOnHost, PASS, specFile, worldOf } from "./completion-world.ts";
import { bitbucketHttp, completeOnce, FILES, humanApprove, integrateAll, publish, scene, startSessions, startWork, THREE, toPrApproval, TWO } from "./e2e-world.ts";
import { commitIn, sh } from "./helpers.ts";
import { refused, reset, sessionIn } from "./ticket-helpers.ts";

const heads = (f: { work: string }): string[] => sh(f.work, "ls-remote", "--heads", "origin").split("\n").filter(Boolean).map((l) => l.split("\t")[1]!.replace("refs/heads/", ""));
const children: ChildProcess[] = [];
const stoppers: Array<() => void> = [];
after(() => { for (const c of children) c.kill(); for (const s of stoppers.splice(0)) s(); });

// ------------------------------------------------------------------------------------------------------------------ B. single worker
test("B. a ticket that needs no split is an ordinary team's work: no delegation, no children, no launches, no messaging rule of ours, one lifecycle and one PR", () => {
  try {
    const sc = scene("github"); const { store, f } = sc; const lead = sc.lead;
    setPlatformOverride(sessionIn(f.work, [], { argv: ["claude"] }));                                          // the developer's own session, never restarted with any messaging option
    writeFileSync(join(lead().runDir, "plan.md"), "# Plan\nThe whole ticket is one slice: add the checkout form under src/checkout/. Acceptance: C1 and C2.\nSingle worker: one cohesive form under src/checkout whose fields, validation and submit share state, so the areas are not independent.\n");
    planSubmit(store, "T1", join(lead().runDir, "plan.md"), ["src/**", "tests/**"]);                          // no delegation.json: an ordinary Beta.13 plan
    assert.equal(lead().ticket!.proposalHash, undefined); humanApprove(sc, "T1", "plan"); assert.equal(lead().state, "DEVELOPING");
    refused(() => activateTicket(store, "T1"), "NO_PROPOSAL");
    assert.deepEqual(lead().ticket!.children ?? [], []); assert.equal((store.read().delegations ?? []).length, 0); assert.equal(store.read().launches, undefined, "no worker session was ever requested");
    for (const tool of ["SendMessage", "ListAgents"]) assert.equal(decide({ tool_name: tool, tool_input: {}, cwd: lead().worktree } as never).decision, "allow", `${tool}: nothing is restricted when there is nobody to message`);
    commitIn(lead().worktree, "src/checkout/form.ts", "export const form = 1;\n");                              // the lead develops, verifies, reports under the Beta.13 gates
    const rp = toPrApproval(sc); assert.ok(rp.hash);
    completeOnce(sc); const out = publish(store, "T1"); assert.equal(out.created, true); assert.equal(sc.prov.created.length, 1); assert.deepEqual(heads(f).filter((x) => x !== "main"), [lead().branch]);
    assert.match(readFileSync(lead().report!.file, "utf8"), /## Collaborative ticket[\s\S]*workers: 0/, "the report says there were no workers"); assert.equal(commitsNamed(lead().worktree, /^feat: /), 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ C. three workers, a dependency graph, occupied slots
test("C. three workers with dependencies around two occupied team slots: slots are allocated around them, the order is enforced, ONE specification, ONE final PR", () => {
  try {
    const sc = scene("github", { proposal: THREE, independent: ["Dark mode", "Wishlist"] }); const { store, f, h } = sc; const lead = sc.lead;
    startWork(sc); const ids = sc.kids().map((c) => `${c.ticket!.key}:${c.team}`);
    assert.deepEqual(ids, ["api:3", "data:4", "ui:5"], "teams 1 and 2 hold independent work and are never taken");
    assert.deepEqual(sc.ind.map((x) => h.store.read().teams[x.team]!.activeTaskId), sc.ind.map((x) => x.t.id), "the independent teams still own their slots");
    assert.deepEqual(sc.kids().map((c) => c.state), ["DEVELOPING", "DEVELOPING", "INITIALIZING"], "ui waits for api AND data");
    const briefs = startSessions(sc); assert.deepEqual(Object.keys(briefs).sort(), ["api", "data"], "no session is launched for a worker that waits");
    // out of order is refused; the order is api, data, ui
    sc.work("data", FILES.data!); refused(() => integrateChild(store, "T1", sc.child("data").team), "ORDER", /api/);
    sc.work("api", FILES.api!); integrateChild(store, "T1", sc.child("api").team);
    assert.equal(sc.child("ui").state, "INITIALIZING", "one of its two dependencies is not enough");
    refused(() => integrateChild(store, "T1", sc.child("data").team), "NEEDS_SYNC"); integrateAll(sc, ["data"]);
    assert.equal(sc.child("ui").state, "DEVELOPING", "started by the integration of the last dependency"); const ui = sc.child("ui");
    assert.ok(readFileSync(join(ui.worktree, "src/api/handler.ts"), "utf8") && readFileSync(join(ui.worktree, "src/data/store.ts"), "utf8"), "and it already sees both");
    assert.equal(sh(ui.worktree, "rev-parse", "HEAD"), sh(lead().worktree, "rev-parse", "HEAD"));
    const more = startSessions(sc); assert.deepEqual(Object.keys(more), ["ui"], "its launch was requested when it started, not before");
    integrateAll(sc, ["ui"]); assert.deepEqual(sc.kids().map((c) => c.state), ["INTEGRATED", "INTEGRATED", "INTEGRATED"]);
    assert.deepEqual(lead().ticket!.integrations!.map((i) => sc.kids().find((c) => c.id === i.child)!.ticket!.key), ["api", "data", "ui"], "integrated in the approved order");
    toPrApproval(sc); completeOnce(sc);
    assert.equal(commitsNamed(lead().worktree, /^feat: /), 1); assert.equal(readFileSync(specFile(lead().worktree), "utf8").includes("Nothing in progress"), true, "the one specification was reset by the one /complete");
    publish(store, "T1"); assert.equal(sc.prov.created.length, 1); assert.deepEqual(heads(f).filter((x) => x !== "main"), [lead().branch]);
    for (const x of sc.ind) assert.equal(h.store.read().tasks[x.t.id]!.state, "WAITING_PLAN_APPROVAL", "the independent teams were not disturbed");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the preview of the whole ticket
test("a REQUIRED local preview of the integrated ticket gates the report; the preview is of the verified parent code, and workers have none", () => {
  const STUB = "const http=require('http');const a=process.argv;const port=Number(a[a.indexOf('--port')+1]);const host=a[a.indexOf('--hostname')+1];\nhttp.createServer((q,r)=>r.end('ok')).listen(port,host);";
  try {
    const h = worldOf("github"); const f = h.f;
    writeFileSync(join(f.work, "package.json"), JSON.stringify({ name: "site", scripts: { dev: "node server.js", test: "echo ok" }, dependencies: { next: "15.0.0" } })); writeFileSync(join(f.work, "server.js"), STUB); writeFileSync(join(f.work, ".gitignore"), "node_modules/\n.next/\n.env*\n");
    sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "next stub"); sh(f.work, "push", "-q", "origin", "main");
    mkdirSync(h.store.ctx.stateDir, { recursive: true }); writeFileSync(h.store.configFile, JSON.stringify({ previewPortStart: 31000 + Math.floor(Math.random() * 2000) }));
    const sc = scene("github", { proposal: undefined }, h); startWork(sc); startSessions(sc); stoppers.push(() => { for (const t of Object.values(sc.store.read().tasks)) stopOwnedPreview(t); });
    for (const c of sc.kids()) assert.equal(c.plan, undefined, "a worker has no plan, hence no preview of its own");
    assert.equal(sc.lead().plan!.preview?.required, true, "the plan says up front that the preview is required");
    integrateAll(sc, ["api", "ui"]); advance(sc.store, "T1", "VERIFYING"); mkdirSync(join(sc.lead().worktree, "node_modules"), { recursive: true });
    assert.equal(verifyRecord(sc.store, "T1", PASS).next, "PREPARING_FINAL_REPORT"); const body = join(sc.lead().runDir, "body.md"); writeFileSync(body, "PR body\n");
    refused(() => reportPrepare(sc.store, "T1", { title: "Add the checkout form", bodyFile: body }), "PREVIEW_REQUIRED", /no preview has been started/);
    const r = startAutoPreview(sc.store, "T1"); assert.equal(r.preview.state, "READY"); assert.equal(sc.lead().preview?.state, "READY");
    assert.ok(reportPrepare(sc.store, "T1", { title: "Add the checkout form", bodyFile: body }).hash, "with a healthy preview of the verified code the report is prepared");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ Bitbucket Cloud: the real provider code against the fake API
test("Bitbucket Cloud (the REAL provider code, a fake API): one ticket, ONE write to Bitbucket (the pull request), the parent branch only, no merge request of any kind, the human merge recognised", async () => {
  const bb = await bitbucketHttp(); stoppers.push(bb.stop);
  try {
    const sc = scene("bitbucket", { proposal: TWO }, bb.h); const { store, f } = sc; const lead = sc.lead;
    startWork(sc); startSessions(sc); integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc);
    assert.deepEqual((await bb.log()).filter((l) => l.method !== "GET"), [], "nothing was sent to Bitbucket before the publish");
    const out = publish(store, "T1"); assert.equal(out.created, true); assert.equal(lead().pr!.number, 100); assert.deepEqual(lead().hosting, { provider: "bitbucket-cloud", host: "bitbucket.org", repo: "acme/site" });
    const log = await bb.log(); const writes = log.filter((l) => l.method !== "GET");
    assert.equal(writes.length, 1, "exactly one write to Bitbucket"); assert.match(writes[0]!.path, /\/pullrequests$/); assert.equal(writes[0]!.body.source.branch.name, lead().branch); assert.equal(writes[0]!.body.destination.branch.name, "main");
    assert.ok(!log.some((l) => /merge|decline|approve|request-changes/.test(l.path)), "no merge, decline or approve request exists");
    assert.deepEqual(heads(f).filter((x) => x !== "main"), [lead().branch], "the workers' branches stay local");
    const open = { id: 100, title: "Add the checkout form", state: "OPEN", branch: lead().branch, head: sh(lead().worktree, "rev-parse", "HEAD") };
    await bb.state({ prs: [open] }); tick(store, { force: true }); assert.equal(lead().state, "WAITING_CI");
    await bb.state({ prs: [{ ...open, state: "DECLINED" }] }); tick(store, { force: true }); assert.notEqual(lead().state, "COMPLETED", "declined is not merged");
    await bb.state({ prs: [{ ...open, state: "MERGED", closed_on: "2026-05-01T12:00:00Z", merge_commit: open.head }] }); tick(store, { force: true });
    assert.equal(lead().state, "COMPLETED"); assert.ok(!(await bb.log()).some((l) => l.method !== "GET" && !/\/pullrequests$/.test(l.path)), "ESSPI only ever read, apart from creating the PR");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the real command line
test("the real `esspi` command line, run as separate processes against the same state: status, the removed mailbox, hand-off, integrate, report and metrics for a ticket", async () => {
  try {
    const sc = scene("github", { proposal: TWO }); startWork(sc); startSessions(sc); const lead = sc.lead; const api = sc.child("api"), ui = sc.child("ui");
    const run = async (cwd: string, ...args: string[]): Promise<string> => { const r = await esspiCliAs(cwd, cwd, args); assert.equal(r.code, 0, `esspi ${args.join(" ")}: ${r.err}${r.out}`); return r.out; };
    mkdirSync(sc.store.ctx.stateDir, { recursive: true }); writeFileSync(sc.store.configFile, JSON.stringify({ ticket: { autoIntegrate: false } }));      // Beta.17 integrates by itself by default; this scenario is the manual flow, which stays available when it is switched off
    assert.match(await run(lead().worktree, "ticket", "status", "T1"), /Ticket ABC-123[\s\S]*api[\s\S]*ui/);
    const gone = await esspiCliAs(api.worktree, api.worktree, ["mail", "send", `team${ui.team}`, "--kind", "contract", "--body", "x"]);
    assert.notEqual(gone.code, 0, "there is no mailbox command any more"); assert.match(gone.err + gone.out, /mailbox was removed[\s\S]*SendMessage/);
    commitIn(api.worktree, "src/api/handler.ts", "export const a = 1;\n"); advance(sc.store, api.team, "VERIFYING"); sc.verified(api.team);
    assert.match(await run(api.worktree, "ticket", "handoff", `team${api.team}`), /DONE_CHILD|handed off|hand-off/i);
    assert.equal(sc.child("api").state, "DONE_CHILD", "the CLI process wrote the state this process reads");
    assert.match(await run(lead().worktree, "ticket", "integrate", "T1", `team${api.team}`), /integrat/i); assert.equal(sc.child("api").state, "INTEGRATED");
    assert.match(await run(lead().worktree, "report", "T1"), /# Ticket report: ABC-123[\s\S]*team \d+ \[api\][^\n]*INTEGRATED/);
    const json = JSON.parse(await run(lead().worktree, "report", "T1", "--json")); assert.equal(json.workers.find((w: { key: string }) => w.key === "api").integration !== null, true);
    assert.match(await run(lead().worktree, "metrics", "T1"), /WALL CLOCK[\s\S]*CUMULATIVE[\s\S]*tokens: n\/a/);
    assert.match(await run(f_root(sc), "ticket", "migrate-beta15"), /already schema 3/, "the developer's migration command is idempotent");
    for (const gone of ["lead-command", "lead-launch"]) assert.notEqual((await esspiCliAs(f_root(sc), f_root(sc), ["ticket", gone, "T1"])).code, 0, `${gone} no longer exists`);
  } finally { reset(); }
});
const f_root = (sc: { f: { work: string } }): string => sc.f.work;
void mergeOnHost;
