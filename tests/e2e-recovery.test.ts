// Beta.14 Phase 7, scenario E: failure and recovery inside the complete collaborative lifecycle. Every interruption here happens at a real point of a real ticket (real Git, real state, real
// engine functions and hooks); the only simulated parts are the model, the hosting provider (fake GitHub / fake Bitbucket API) and Blueprint's /complete (see completion-world.ts).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { beginCompletion, completeFail, completePrecheck, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { revokeDelegation, verifyDelegation } from "../plugins/esspi-ai-dev/engine/delegate.ts";
import { hookContext } from "../plugins/esspi-ai-dev/engine/hookmail.ts";
import { confirmSession, issueSpec, refreshLiveness, reportLaunch, requestLaunch, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { armWaiter, confirmWake, deliverVia, INFLIGHT_SECONDS, sendMail, unreadCount, waitStep } from "../plugins/esspi-ai-dev/engine/mailbox.ts";
import { setPlatformOverride, type SessionProbe } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { activateTicket, handoffChild, integrateChild, syncChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { code, commitsNamed, fetchOrigin, otherDev, PLAN, renew, stageComplete } from "./completion-world.ts";
import { bitbucketHttp, completeOnce, fakeClaude, FILES, humanApprove, integrateAll, publish, scene, startSessions, startWork, toPrApproval, TWO } from "./e2e-world.ts";
import { advanceOrigin, commitIn, sh } from "./helpers.ts";
import { setConfig, sec } from "./mail-helpers.ts";
import { git, refused, reset, sessionIn } from "./ticket-helpers.ts";

const heads = (f: { work: string }): string[] => sh(f.work, "ls-remote", "--heads", "origin").split("\n").filter(Boolean).map((l) => l.split("\t")[1]!.replace("refs/heads/", ""));
const proc = (pid: number, cwd: string, argv: string[]): SessionProbe => ({ pid, cwd, startTime: String(pid), cmd: argv.slice(0, 3), argv });
const stoppers: Array<() => void> = [];
after(() => { for (const s of stoppers.splice(0)) s(); });

// ------------------------------------------------------------------------------------------------------------------ E1. a worker's session dies; resume; duplicate launches
test("E1. a worker's session is interrupted: its commits survive, a duplicate launch is refused while any session of it runs or the table is unreadable, and it resumes the SAME conversation", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store, f } = sc; startWork(sc); startSessions(sc);
    const api = (): ReturnType<typeof sc.child> => sc.child("api"); const cur = () => store.read().launches![api().id]!.current; const sid = cur().sessionId;
    const tp = join(f.root, "api-conversation.jsonl"); writeFileSync(tp, "{}\n"); assert.equal(confirmSession(store, api().id, sid, tp), true);
    commitIn(api().worktree, "src/api/handler.ts", "export const half = 1;\n");                                              // work in progress, committed
    // the session dies (the terminal closed): nothing runs, a conversation exists -> recoverable, and it is NOT resumed by itself
    const plat = sessionIn(f.work); setPlatformOverride(plat); refreshLiveness(store, sc.lead().id, plat); assert.equal(cur().liveness?.class, "recoverable");
    assert.equal(cur().status, "confirmed", "nothing relaunched it by itself");
    // a session of this worker still runs (by id, anywhere): refused; so is a session in its worktree; an unreadable table is never taken for "dead"
    setPlatformOverride(sessionIn(f.work, [proc(4001, "/somewhere/else", ["claude", "--resume", sid])])); refused(() => requestLaunch(store, api().id), "DUPLICATE_SESSION");
    setPlatformOverride(sessionIn(f.work, [proc(4002, join(api().worktree, "src"), ["claude"])])); refused(() => requestLaunch(store, api().id), "DUPLICATE_SESSION");
    setPlatformOverride({ ...sessionIn(f.work), listSessions: () => ({ ok: false, why: "the process table cannot be read" }) }); refused(() => requestLaunch(store, api().id), "LIVENESS_UNKNOWN");
    setPlatformOverride(sessionIn(f.work)); const r = requestLaunch(store, api().id); assert.equal(r.mode, "resume"); assert.equal(cur().sessionId, sid, "the same conversation"); assert.equal(cur().generation, 2);
    // a second request while this one is pending is the same request, not a second session
    assert.equal(requestLaunch(store, api().id).reused, true); const claude = fakeClaude(f.root); const spec = issueSpec(store, cur().requestId, { claudePath: claude });
    assert.deepEqual(spec.shellArgs.slice(0, 2), ["--resume", sid]); refused(() => requestLaunch(store, api().id), "LAUNCH_PENDING"); reportLaunch(store, spec.requestId, "ok");
    setPlatformOverride(sessionIn(api().worktree));                                                                                     // the resumed session runs in the worker's own worktree
    const brief = ticketSessionStart(store, api().worktree, { session_id: sid, transcript_path: tp }); assert.match(brief, /src\/api\/\*\*/, "the resumed session is briefed again from the engine");
    assert.equal(cur().status, "confirmed"); assert.equal(readFileSync(join(api().worktree, "src/api/handler.ts"), "utf8"), "export const half = 1;\n", "the worker's commit is exactly where it was");
    assert.equal(api().state, "DEVELOPING"); assert.equal(store.read().launches![api().id]!.previous.length, 1);
    // and the ticket carries on to its one PR
    integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc); publish(store, "T1"); assert.equal(sc.prov.created.length, 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E2. plan change, stale and revoked authority
test("E2. a changed parent plan, a revoked delegation and stale authority: nothing is integrated on old authority, only a person's NEW approval restores it, the ticket still ends in ONE PR", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store } = sc; startWork(sc); startSessions(sc); const api = () => sc.child("api"), ui = () => sc.child("ui");
    sc.work("api", FILES.api!); const oldIds = store.read().delegations!.map((d) => d.id); assert.equal(api().state, "DONE_CHILD");
    sc.submit(undefined, "v2");                                                                                       // the lead changes the plan text: the earlier approval no longer matches
    assert.equal(store.read().delegations!.filter((d) => d.status === "active").length, 0); assert.equal(api().state, "PAUSED"); assert.equal(ui().state, "PAUSED");
    assert.equal(verifyDelegation(store, store.read(), api().id).ok, false, "the old authority is not valid");
    refused(() => integrateChild(store, "T1", api().team), "WRONG_STATE"); refused(() => activateTicket(store, "T1"), "NOT_APPROVED");
    humanApprove(sc, "T1", "plan"); activateTicket(store, "T1");                                                       // the SAME split, approved again by the person
    assert.equal(api().state, "DONE_CHILD"); assert.equal(ui().state, "DEVELOPING");
    const fresh = store.read().delegations!.filter((d) => d.status === "active"); assert.equal(fresh.length, 2); assert.ok(fresh.every((d) => !oldIds.includes(d.id)), "new records; the old ones are not revived");
    // the developer revokes one worker: it stops, and the SAME approval does not bring it back
    assert.equal(revokeDelegation(store, ui().id, "the developer stopped this worker"), true); assert.equal(ui().state, "PAUSED");
    refused(() => activateTicket(store, "T1"), "DELEGATION_REFUSED", /revoked/); refused(() => handoffChild(store, ui().team), "WRONG_STATE");
    sc.submit(undefined, "v3"); humanApprove(sc, "T1", "plan"); activateTicket(store, "T1"); assert.equal(ui().state, "DEVELOPING");
    assert.equal(store.read().approvals.filter((a) => a.type === "plan" && a.decision === "approve").length, 3, "three plan approvals, each typed by the person; no engine-made approval exists");
    assert.ok(store.read().approvals.every((a) => !/^engine:/.test(a.approver)));
    integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc); publish(store, "T1");
    assert.equal(sc.prov.created.length, 1); assert.equal(commitsNamed(sc.lead().worktree, /^feat: /), 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E3. a worker's work is judged from Git and recorded evidence
test("E3. scope violation, missing, failing and stale verification, a moved worker branch, a moved ticket branch and a sync conflict: each is refused with nothing changed, each is recoverable", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store } = sc; startWork(sc); startSessions(sc); const api = () => sc.child("api"), ui = () => sc.child("ui"); const lead = sc.lead;
    // scope violation: a file that belongs to the other worker
    commitIn(api().worktree, "src/api/handler.ts", FILES.api!["src/api/handler.ts"]!); commitIn(api().worktree, "src/ui/steal.ts", "export const stolen = 1;\n"); advance(store, api().team, "VERIFYING"); sc.verified(api().team);
    refused(() => handoffChild(store, api().team), "OUT_OF_SCOPE", /src\/ui\/steal\.ts/); assert.equal(api().state, "VERIFYING"); assert.equal(api().ticket!.verifiedHead, undefined);
    git(api().worktree, "reset", "--hard", "-q", "HEAD~1");
    // verification evidence is for exactly this code: the old record does not cover the new head
    refused(() => handoffChild(store, api().team), "STALE_VERIFICATION", /Verify it again/);
    // a FAILING required check is not evidence
    verifyRecord(store, api().team, { checks: [{ name: "unit tests", required: true, status: "failed", evidence: "2 failed" }], findings: [] });
    assert.notEqual(api().state, "DONE_CHILD"); assert.throws(() => handoffChild(store, api().team), (e: { code?: string }) => ["WRONG_STATE", "NOT_VERIFIED"].includes(e.code ?? ""));
    // a worker that was never verified at all
    commitIn(ui().worktree, "src/ui/form.ts", FILES.ui!["src/ui/form.ts"]!); advance(store, ui().team, "VERIFYING"); refused(() => handoffChild(store, ui().team), "NOT_VERIFIED", /verify-record/);
    // the good path for api; then the worker moves its branch AFTER hand-off
    assert.equal(api().state, "REVISING", "a failed required check sends the worker back to repair"); advance(store, api().team, "VERIFYING"); sc.verified(api().team); handoffChild(store, api().team);
    commitIn(api().worktree, "src/api/extra.ts", "export const x = 1;\n"); refused(() => integrateChild(store, "T1", api().team), "MOVED", /verified and handed off again/);
    git(api().worktree, "reset", "--hard", "-q", "HEAD~1");
    // the lead commits its own unrelated file: the ticket branch moved, the worker must bring itself up to date first, and the ticket branch is untouched by the refusal
    commitIn(lead().worktree, "docs/lead-note.md", "the lead's note\n"); const head = git(lead().worktree, "rev-parse", "HEAD");
    refused(() => integrateChild(store, "T1", api().team), "NEEDS_SYNC"); assert.equal(git(lead().worktree, "rev-parse", "HEAD"), head);
    // a sync CONFLICT (the worker also wrote that note): the merge is aborted, nothing half-merged is left, and the worker is told which file
    commitIn(api().worktree, "docs/lead-note.md", "the worker's different note\n");
    refused(() => syncChild(store, api().team), "SYNC_CONFLICT", /docs\/lead-note\.md/); assert.equal(sh(api().worktree, "status", "--porcelain").trim(), "", "no merge in progress, no conflict markers left");
    git(api().worktree, "reset", "--hard", "-q", "HEAD~1");
    syncChild(store, api().team); sc.verified(api().team); handoffChild(store, api().team); integrateChild(store, "T1", api().team); assert.equal(api().state, "INTEGRATED");
    // ui syncs the same way and the ticket completes
    sc.verified(ui().team); handoffChild(store, ui().team); refused(() => integrateChild(store, "T1", ui().team), "NEEDS_SYNC");                  // the ticket branch moved under it: it follows, is verified again, is handed off again
    syncChild(store, ui().team); sc.verified(ui().team); handoffChild(store, ui().team); integrateChild(store, "T1", ui().team); assert.equal(ui().state, "INTEGRATED");
    toPrApproval(sc); completeOnce(sc); publish(store, "T1"); assert.equal(sc.prov.created.length, 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E4. the coordinator dies in the middle of integration
test("E4. the coordinator dies between the merge and its record: running integrate again finishes it, nothing is merged twice, the parent edit lock does not mistake it for the lead's edit", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store } = sc; startWork(sc); startSessions(sc); const lead = sc.lead;
    sc.work("api", FILES.api!); const head = git(sc.child("api").worktree, "rev-parse", "HEAD");
    git(lead().worktree, "merge", "--ff-only", "-q", head);                                                                // the merge happened; the process died before it wrote the state
    assert.equal(sc.child("api").state, "DONE_CHILD"); const r = integrateChild(store, "T1", sc.child("api").team); assert.equal(r.already, true); assert.equal(sc.child("api").state, "INTEGRATED");
    assert.equal(git(lead().worktree, "rev-list", "--count", `${sc.child("api").ticket!.forkSha}..HEAD`), "1", "the worker's one commit, once");
    assert.equal(lead().ticket!.integrations!.length, 1);
    integrateAll(sc, ["ui"], { ui: FILES.ui! }); assert.equal(lead().ticket!.integrations!.length, 2); toPrApproval(sc); completeOnce(sc); publish(store, "T1"); assert.equal(sc.prov.created.length, 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E5. the mailbox is interrupted, wake-ups run out
test("E5. mail interrupted mid-hand-over and wake-ups used up: nothing is lost or shown twice as read, the ticket is never blocked by mail, and mail changes no state that matters", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store } = sc; startWork(sc); startSessions(sc); setConfig(store, { mailbox: { maxWakesPerSession: 1, wakeIntervalSeconds: 30 } });
    const api = () => sc.child("api"), ui = () => sc.child("ui"); const to = `team${ui().team}`; const msg = (id: string) => store.read().mailbox!.messages.find((m) => m.id === id)!;
    const before = JSON.stringify({ a: store.read().approvals, d: store.read().delegations, t: Object.values(store.read().tasks).map((t) => [t.id, t.state]) });
    const m1 = sendMail(store, api().worktree, { to, kind: "contract", body: "The endpoint returns {ok:boolean}." }).id;
    assert.throws(() => deliverVia(store, ui().id, "prompt", () => { throw new Error("the pipe was closed"); }), /pipe was closed/);
    assert.equal(msg(m1).status, "queued", "nothing was recorded as shown"); assert.equal(unreadCount(store.read(), ui().id), 1);
    store.mutate((s) => { const f = s.mailbox!.inflight?.[ui().id]; if (f) f.at = new Date(Date.now() - sec(INFLIGHT_SECONDS + 5)).toISOString(); });
    assert.match(hookContext("UserPromptSubmit", { cwd: ui().worktree })!, new RegExp(m1), "the next interaction shows it");
    // wake-ups: one is allowed; the second actionable message waits, the budget runs out once, the lead is told once, and the message is still delivered at the next interaction
    const T0 = Date.now(); const tok = armWaiter(store, ui().id, "sess", sec(36000)); const m2 = sendMail(store, api().worktree, { to, kind: "blocker", body: "first blocker" }).id;
    const s1 = waitStep(store, ui().id, tok, T0 + sec(100)); assert.equal(s1.kind, "deliver"); confirmWake(store, ui().id, (s1 as { token: string }).token);
    const m3 = sendMail(store, api().worktree, { to, kind: "blocker", body: "second blocker" }).id;
    assert.equal(waitStep(store, ui().id, tok, T0 + sec(300)).kind, "stop"); assert.equal(store.read().mailbox!.messages.filter((m) => m.kind === "escalation-notice").length, 1);
    assert.equal(msg(m3).status, "queued"); assert.match(hookContext("PreToolUse", { cwd: ui().worktree })!, new RegExp(m3)); void m2;
    // mail never blocks work, and it never touched an approval, a delegation or a state
    assert.equal(JSON.stringify({ a: store.read().approvals, d: store.read().delegations, t: Object.values(store.read().tasks).map((t) => [t.id, t.state]) }), before, "approvals, delegations and task states are exactly what they were");
    integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc); publish(store, "T1"); assert.equal(sc.prov.created.length, 1);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E6. /complete fails, is retried, is interrupted; nothing is done twice
test("E6. Blueprint's /complete (simulated) fails and is retried by the developer, is interrupted after its commit, and ends with ONE commit, ONE archive, ONE checked item and ONE PR", () => {
  try {
    const sc = scene("github", { proposal: TWO }); const { store, h } = sc; startWork(sc); startSessions(sc); integrateAll(sc, ["api", "ui"]); toPrApproval(sc); const lead = sc.lead;
    const b = beginCompletion(store, "T1"); assert.equal(b.run, true);
    assert.match(completeFail(store, "T1", b.token, "P1 finding F-02 is open in blueprint/context/findings.md", false), /PR creation is blocked[\s\S]*F-02/);
    assert.equal(lead().state, "COMPLETING"); refused(() => publish(store, "T1"), "NOT_APPROVED"); assert.equal(heads(sc.f).filter((x) => x !== "main").length, 0, "nothing was pushed");
    refused(() => beginCompletion(store, "T1"), "COMPLETION_FAILED", /--retry/);                                          // never automatic
    const again = beginCompletion(store, "T1", { retry: true }); assert.equal(again.run, true); assert.equal(lead().completion!.attempts, 2);
    const x = { ...sc.x, t: lead() }; stageComplete(h, x); assert.equal(completePrecheck(store, "T1", again.token).ok, true);
    sh(lead().worktree, "commit", "-q", "-m", `feat: ${x.title}`);                                                      // the commit exists; the process dies before ESSPI records it
    assert.equal(lead().state, "COMPLETING"); assert.equal(commitsNamed(lead().worktree, /^feat: /), 1);
    assert.ok(recordCompletion(store, "T1", again.token).next, "the lease is still ours: the interrupted completion is recorded, not redone");
    assert.equal(commitsNamed(lead().worktree, /^feat: /), 1); refused(() => beginCompletion(store, "T1"), "WRONG_STATE");
    publish(store, "T1"); assert.equal(sc.prov.created.length, 1);
    const t = lead(); assert.equal(sh(t.worktree, "ls-files", "blueprint/history/features").split("\n").filter((l) => l.includes(t.slug)).length, 1, "one archive");
    assert.equal(sh(t.worktree, "show", `HEAD:${PLAN}`).split("\n").filter((l) => new RegExp(`\\[x\\] ${t.feature!.id}\\. \\*\\*`).test(l)).length, 1, "one checked item");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E7. the host times out and the PR answer is lost
const lookup = (sc: ReturnType<typeof scene>): void => { sc.prov.findPrByBranch = (_r, branch) => { const i = sc.prov.created.findIndex((c) => c.head === branch); return { ok: true, detail: "ok", data: i < 0 ? null : ({ number: 7 + i, url: `https://example.test/pull/${7 + i}`, state: "OPEN", ci: "PENDING" } as never) }; }; };
test("E7. fake provider: the host created the PR but the answer was lost, then the process died: publishing again ADOPTS the PR; never a second PR, never a second push, never a second completion", () => {
  for (const kind of ["github", "bitbucket"] as const) {
    try {
      const sc = scene(kind, { proposal: TWO }); const { store } = sc; startWork(sc); startSessions(sc); integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc); lookup(sc);
      const create = sc.prov.createPr; let first = true;
      sc.prov.createPr = (r, args) => { const res = create(r, args); if (first) { first = false; return { ok: false, kind: "network", detail: "PR creation failed: connection reset" } as never; } return res; };
      assert.equal(code(() => publish(store, "T1")), "PR_CREATE"); assert.equal(sc.prov.created.length, 1); assert.equal(sc.lead().state, "PUBLISHING");
      const r = publish(store, "T1"); assert.equal(r.created, false, `${kind}: adopted, not created`); assert.equal(sc.lead().state, "WAITING_CI"); assert.equal(sc.lead().pr!.number, 7);
      assert.equal(commitsNamed(sc.lead().worktree, /^feat: /), 1); assert.deepEqual(heads(sc.f).filter((x) => x !== "main"), [sc.lead().branch]); assert.equal(code(() => publish(store, "T1")), "NOT_APPROVED", "and a further call changes nothing");
    } finally { reset(); }
  }
});

test("E7b. Bitbucket Cloud, the REAL provider code and a fake API that processes the request and then loses the answer: the next publish finds the PR instead of making another", async () => {
  const bb = await bitbucketHttp(); stoppers.push(bb.stop);
  try {
    const sc = scene("bitbucket", { proposal: TWO }, bb.h); const { store } = sc; startWork(sc); startSessions(sc); integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc);
    await bb.rule({ match: "^POST .*/pullrequests$", afterHandle: true, status: 503, body: { type: "error", error: { message: "gateway timeout" } }, times: 1 });
    assert.equal(code(() => publish(store, "T1")), "PR_CREATE"); assert.equal(sc.lead().state, "PUBLISHING");
    const posts = async (): Promise<number> => (await bb.log()).filter((l) => l.method === "POST" && /\/pullrequests$/.test(l.path)).length; assert.equal(await posts(), 1, "the host did receive and create it");
    const r = publish(store, "T1"); assert.equal(r.created, false, "adopted"); assert.equal(await posts(), 1, "no second pull request was requested"); assert.equal(sc.lead().state, "WAITING_CI"); assert.equal(sc.lead().pr!.number, 100);
    assert.equal(commitsNamed(sc.lead().worktree, /^feat: /), 1); assert.deepEqual(heads(sc.f).filter((x) => x !== "main"), [sc.lead().branch]);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E8. the target branch moves
test("E8. the target moves: a bookkeeping-only change keeps the verification and only renews the approval; a substantive conflict invalidates the approval and runs nothing; no PR is made on stale evidence", () => {
  try {
    // (a) bookkeeping-only, after /complete: publish refuses the old approval, the ordinary renewal flow follows, /complete is NOT run again
    const a = scene("github", { proposal: TWO }); startWork(a); startSessions(a); integrateAll(a, ["api", "ui"]); toPrApproval(a); completeOnce(a);
    otherDev(a.f, (t) => `${t.trimEnd()}\n- [x] 9. **Someone else** - merged\n`, "bookkeeping on the target"); fetchOrigin(a.h);
    assert.equal(code(() => publish(a.store, "T1")), "STALE_APPROVAL"); assert.equal(a.prov.created.length, 0); assert.deepEqual(heads(a.f).filter((x) => x !== "main"), [], "nothing was pushed on a stale approval");
    assert.equal(a.lead().verification?.passed, true, "the verification was kept"); assert.equal(a.lead().completion!.state, "validated");
    renew(a.h, { ...a.x, t: a.lead() }); assert.equal(publish(a.store, "T1").created, true); assert.equal(a.prov.created.length, 1); assert.equal(commitsNamed(a.lead().worktree, /^feat: /), 1);
    // (b) a substantive conflict (the same file as a worker's): ESSPI does not settle it; the approval is invalidated and /complete is not run
    reset(); const b = scene("github", { proposal: TWO }); startWork(b); startSessions(b); integrateAll(b, ["api", "ui"]); toPrApproval(b);
    advanceOrigin(b.f, "src/api/handler.ts", "export const other = 2;\n", "another developer, same file"); fetchOrigin(b.h);
    assert.equal(code(() => beginCompletion(b.store, "T1")), "COMPLETION_CONFLICT"); const t = b.lead(); assert.equal(t.report, undefined); assert.equal(t.completion, undefined); assert.equal(t.sync.state, "CONFLICT");
    assert.equal(b.prov.created.length, 0); assert.equal(commitsNamed(t.worktree, /^feat: /), 0);
    // (c) the monitor's own look: a target that moved is noticed on the lead and the workers are judged against the ticket branch, not the target
    reset(); const c = scene("github", { proposal: TWO }); startWork(c); startSessions(c); advanceOrigin(c.f, "README.md", "moved\n", "target moved"); tick(c.store, { force: true });
    assert.equal(c.lead().sync.state, "STALE"); for (const k of ["api", "ui"]) assert.equal(c.child(k).sync.state, "UP_TO_DATE", `${k} is judged against the ticket branch`); assert.equal(syncTask(c.store, "T1").result, "DEFERRED", "the lead syncs at the safe checkpoint, not under working workers");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ E9. no force push, anywhere
test("E9. ESSPI never forces a push: no engine source builds a force option, the one publishing push is a plain fast-forward of the task's own branch, and the origin only ever has the parent branch", () => {
  const dir = join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", "engine"); let pushes = 0;
  for (const file of readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (/\["push"/.test(line)) { pushes++; assert.doesNotMatch(line.replace(/\/\/.*$/, ""), /--force|-f\b|\+refs|\+\$\{|--mirror|--delete/, `${file}: ${line.trim().slice(0, 140)}`); }
    }
  }
  assert.ok(pushes >= 1, "the check really looked at the push calls");
  const sc = scene("github", { proposal: TWO }); try { startWork(sc); startSessions(sc); integrateAll(sc, ["api", "ui"]); toPrApproval(sc); completeOnce(sc); publish(sc.store, "T1"); assert.deepEqual(heads(sc.f).filter((x) => x !== "main"), [sc.lead().branch]); assert.equal(sh(sc.f.work, "rev-parse", "origin/main"), sh(sc.f.work, "rev-parse", "main")); } finally { reset(); }
});
