// Beta.9: deterministic reconciliation of addition-only conflicts in blueprint/build-plan.md (engine/planmerge.ts), shared by `esspi sync`, the monitor's automatic sync and
// COMPLETING's precomplete step. Safe cases keep BOTH entries (ascending IDs, nothing renumbered, byte for byte); everything else goes to the existing conflict flow untouched.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { beginCompletion, completePrecheck, recordCompletion } from "../plugins/esspi-ai-dev/engine/completion.ts";
import { advance, conflictPropose, openStore, planSubmit, publish, reportPrepare, setProviderOverride, startTeam, syncTask, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import { applyMerge, planMerge, reconcileBlocks, reconcileTexts } from "../plugins/esspi-ai-dev/engine/planmerge.ts";
import { commitIn, fakeProvider, hostedAs, makeFixture, sh, type Fixture } from "./helpers.ts";

const PLAN = "blueprint/build-plan.md";
const BASE = "# Build Plan\n\n- [ ] 1. **Header** - h\n- [ ] 2. **Footer** - f\n- [x] 4. **Done** - d\n";
const rec = (ours: string, theirs: string, base = BASE) => reconcileTexts(base, ours, theirs, join(mkdtempSync(join(tmpdir(), "pm-")), "w"));
const okText = (r: ReturnType<typeof rec>): string => { assert.ok(r.ok, r.ok ? "" : r.why); return (r as { text: string }).text; };
const why = (r: ReturnType<typeof rec>): string => { assert.equal(r.ok, false, "must NOT be settled automatically"); return (r as { why: string }).why; };

// ---- the pure rules --------------------------------------------------------------------------------------------------------------------------------------

test("both sides append a different, valid entry at the same spot: both are kept, ascending by ID, whichever side has the lower ID; every line stays exactly as written", () => {
  const a = "- [ ] 5. **Dark mode** - ours\n", b = "- [x] 6. **Wishlist** - theirs\n";
  assert.equal(okText(rec(BASE + a, BASE + b)), BASE + a + b);
  assert.equal(okText(rec(BASE + b, BASE + a)), BASE + a + b, "ordered by ID, not by which side it came from");
  const r = rec(BASE + b, BASE + a); assert.ok(r.ok && r.kept.join() === '#5 "Dark mode" (the target),#6 "Wishlist" (this branch)');
  // formatting, bullet style, checkbox state and descriptions are preserved as authored
  const x = "* [ ] 5. **Dark mode** — with *emphasis*, a `code` bit and  two  spaces\n", y = "- [X] 7. **Wishlist (v2)**\n";
  assert.equal(okText(rec(BASE + x, BASE + y)), BASE + x + y);
  // three at once in a row (a third team already merged two entries)
  assert.equal(okText(rec(BASE + "- [ ] 7. **C** - c\n", BASE + "- [x] 5. **A** - a\n- [x] 6. **B** - b\n")), `${BASE}- [x] 5. **A** - a\n- [x] 6. **B** - b\n- [ ] 7. **C** - c\n`);
});

test("everything else is Git's own merge: a toggled checkbox, edits elsewhere, headings and CRLF line endings survive; only the conflict block is settled", () => {
  const theirs = BASE.replace("- [ ] 2. **Footer**", "- [x] 2. **Footer**") + "- [x] 6. **Wishlist** - w\n";
  assert.equal(okText(rec(BASE + "- [ ] 5. **Dark mode** - d\n", theirs)), BASE.replace("- [ ] 2. **Footer**", "- [x] 2. **Footer**") + "- [ ] 5. **Dark mode** - d\n- [x] 6. **Wishlist** - w\n");
  const crlf = BASE.replace(/\n/g, "\r\n");
  const t = okText(rec(crlf + "- [ ] 5. **A** - a\r\n", crlf + "- [ ] 6. **B** - b\r\n", crlf));
  assert.equal(t, crlf + "- [ ] 5. **A** - a\r\n- [ ] 6. **B** - b\r\n", "CRLF preserved; no mixed line endings");
  // entries in the middle of a plan with sub-items and notes after it
  const mid = "# Plan\n\n- [ ] 1. **A** - a\n  - [ ] 1.1. **Sub** - s\n\nNotes below.\n";
  assert.equal(okText(rec(mid.replace("\nNotes", "- [ ] 2. **X** - x\n\nNotes"), mid.replace("\nNotes", "- [ ] 3. **Y** - y\n\nNotes"), mid)), mid.replace("\nNotes", "- [ ] 2. **X** - x\n- [ ] 3. **Y** - y\n\nNotes"));
});

test("anything that is not a plain addition of unique entries is NOT settled: duplicate ID, duplicate title, prose or headings, edits, deletions, marker-like text", () => {
  const A = (id: number, t: string, c = " ") => `- [${c}] ${id}. **${t}** - x\n`;
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE + A(5, "Wishlist"))), /feature ID 5 would appear twice/);
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE + A(6, "Dark mode"))), /"Dark mode" would appear twice/);
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE + A(5, "Dark mode", "x"))), /would appear twice/, "the same feature completed elsewhere is a reconcile, not an automatic merge");
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE + "\n## Phase 2\n" + A(6, "Wishlist"))), /not a build-plan item/);
  assert.match(why(rec(BASE + A(5, "Dark mode") + "  continuation text\n", BASE + A(6, "Wishlist"))), /not a build-plan item/);
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE + "some prose\n")), /not a build-plan item/);
  assert.match(why(rec(BASE.replace("- [ ] 2. **Footer** - f", "- [x] 2. **Footer** - f"), BASE.replace("- [ ] 2. **Footer** - f", "- [ ] 2. **Footer** - EDITED"))), /modified or removed/, "both sides edit the same existing entry");
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE.replace("- [x] 4. **Done** - d\n", ""))), /modified or removed|deleted/, "another developer's deletion is never overwritten");
  assert.match(why(rec(BASE + "<<<<<<< x\n", BASE + A(6, "Wishlist"))), /conflict-marker/);
  assert.match(why(rec(BASE + A(5, "Dark mode"), BASE + A(5, "Dark mode"))), /no conflict/, "identical additions never conflict in Git, so there is nothing for ESSPI to settle");
  assert.equal(reconcileBlocks("no markers at all\n").ok, false); assert.equal(reconcileBlocks("<<<<<<< ours\nx\n").ok, false, "an unterminated block");
});

// ---- Git level: plan, apply, and what happens when anything is off -------------------------------------------------------------------------------------------

interface W { f: Fixture; wt: string; root: string; branchHead: () => string; plan: () => ReturnType<typeof planMerge> }
function otherDevEdit(f: Fixture, edits: Record<string, (t: string) => string>, msg = "other developer's merged PR"): string {
  const other = mkdtempSync(join(f.root, "laptop-"));
  sh(f.root, "clone", "-q", f.origin, other);
  for (const [file, edit] of Object.entries(edits)) writeFileSync(join(other, file), edit(existsSync(join(other, file)) ? readFileSync(join(other, file), "utf8") : ""));
  sh(other, "add", "-A"); sh(other, "commit", "-q", "-m", msg); sh(other, "push", "-q", "origin", "main"); sh(f.work, "fetch", "-q", "origin");
  return sh(other, "rev-parse", "HEAD");
}
const append = (line: string) => (t: string) => `${t.trimEnd()}\n${line}\n`;
function scenario(ours: string, theirs: Record<string, (t: string) => string>, mine: Record<string, string> = {}): W {
  const f = makeFixture(); const store = openStore(f.work); setProviderOverride(fakeProvider());
  const t = startTeam(store, { team: "1", title: "Header", feature: "1" });
  commitIn(t.worktree, PLAN, append(ours)(readFileSync(join(t.worktree, PLAN), "utf8")), "our registration");
  for (const [file, text] of Object.entries(mine)) commitIn(t.worktree, file, text, `ours: ${file}`);
  otherDevEdit(f, theirs);
  const root = store.ctx.repoRoot;
  return { f, wt: t.worktree, root, branchHead: () => sh(t.worktree, "rev-parse", "HEAD"), plan: () => planMerge(root, sh(root, "rev-parse", "origin/main"), sh(t.worktree, "rev-parse", "HEAD")) };
}
const tmpLeftovers = (w: W) => readdirSync(sh(w.wt, "rev-parse", "--absolute-git-dir")).concat(readdirSync(sh(w.root, "rev-parse", "--absolute-git-dir"))).filter((n) => n.startsWith("esspi-planmerge"));

test("a reconciled merge is a normal two-parent merge commit: both entries, the target's other files, no half-done merge, nothing left behind", () => {
  const w = scenario("- [ ] 5. **Dark mode** - ours", { [PLAN]: append("- [x] 6. **Wishlist** - theirs"), "other.txt": () => "from the target\n" });
  const before = w.branchHead(); const plan = w.plan();
  assert.equal(plan.status, "reconciled"); if (plan.status !== "reconciled") return;
  assert.deepEqual(plan.kept, ['#5 "Dark mode" (this branch)', '#6 "Wishlist" (the target)']);
  const r = applyMerge(w.root, w.wt, plan, "origin/main"); assert.ok(r.ok);
  assert.equal(sh(w.wt, "rev-list", "--parents", "-1", "HEAD"), `${w.branchHead()} ${before} ${plan.targetSha}`, "parents: the branch head, then the target");
  assert.equal(sh(w.wt, "rev-parse", "HEAD^{tree}"), plan.tree);
  assert.equal(sh(w.wt, "status", "--porcelain"), ""); assert.equal(existsSync(join(sh(w.wt, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD")), false);
  const text = readFileSync(join(w.wt, PLAN), "utf8");
  assert.equal(text, "# Build Plan\n\n- [ ] 1. **Header** - site header\n- [ ] 2. **Footer** - site footer\n- [ ] 3. **Hero banner** - hero\n- [x] 4. **Done thing** - already shipped\n- [ ] 5. **Dark mode** - ours\n- [x] 6. **Wishlist** - theirs\n");
  assert.match(text, /^- \[x\] 4\. \*\*Done thing\*\* - already shipped$/m, "existing entries keep their text and checkbox"); assert.equal(readFileSync(join(w.wt, "other.txt"), "utf8"), "from the target\n");
  assert.deepEqual(tmpLeftovers(w), [], "no scratch files in the git directory");
});

test("another conflicted file: the WHOLE sync goes through the existing conflict flow, nothing is applied", () => {
  const w = scenario("- [ ] 5. **Dark mode** - ours", { [PLAN]: append("- [x] 6. **Wishlist** - theirs"), "app.txt": () => "line1\nTHEIRS\nline3\n" }, { "app.txt": "line1\nMINE\nline3\n" });
  const plan = w.plan(); assert.equal(plan.status, "conflict"); if (plan.status !== "conflict") return;
  assert.deepEqual([...plan.files].sort(), ["app.txt", PLAN]);
  assert.equal(applyMerge(w.root, w.wt, plan, "origin/main").ok, false);
  assert.equal(sh(w.wt, "status", "--porcelain"), ""); assert.deepEqual(tmpLeftovers(w), []);
});

test("applying re-checks the branch head, the target, the worktree and any merge in progress; every refusal leaves branch, index and files exactly as they were", () => {
  const mk = () => { const w = scenario("- [ ] 5. **Dark mode** - ours", { [PLAN]: append("- [x] 6. **Wishlist** - theirs") }); const plan = w.plan(); assert.equal(plan.status, "reconciled"); return { w, plan }; };
  const untouched = (w: W, head: string) => { assert.equal(w.branchHead(), head); assert.equal(sh(w.wt, "diff", "--cached", "--name-only"), ""); assert.deepEqual(tmpLeftovers(w), []); assert.doesNotMatch(readFileSync(join(w.wt, PLAN), "utf8"), /Wishlist/); };
  { // the branch moved (an agent committed) between planning and applying
    const { w, plan } = mk(); commitIn(w.wt, "components/X.tsx", "x\n"); const head = w.branchHead();
    const r = applyMerge(w.root, w.wt, plan, "origin/main"); assert.equal(r.ok, false); assert.match((r as { reason: string }).reason, /branch moved/); untouched(w, head);
  }
  { // the target moved (another PR merged) between planning and applying: the plan is stale, never applied
    const { w, plan } = mk(); otherDevEdit(w.f, { "later.txt": () => "later\n" }); const head = w.branchHead();
    const r = applyMerge(w.root, w.wt, plan, "origin/main"); assert.equal(r.ok, false); assert.match((r as { reason: string }).reason, /origin\/main moved/); untouched(w, head);
  }
  { // uncommitted work in the worktree is never merged over
    const { w, plan } = mk(); writeFileSync(join(w.wt, "notes.txt"), "mine\n"); const head = w.branchHead();
    const r = applyMerge(w.root, w.wt, plan, "origin/main"); assert.equal(r.ok, false); assert.match((r as { reason: string }).reason, /uncommitted/); untouched(w, head);
    assert.equal(readFileSync(join(w.wt, "notes.txt"), "utf8"), "mine\n");
  }
  { // a merge already in progress
    const { w, plan } = mk(); writeFileSync(join(sh(w.wt, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"), `${w.branchHead()}\n`); const head = w.branchHead();
    const r = applyMerge(w.root, w.wt, plan, "origin/main"); assert.equal(r.ok, false); assert.match((r as { reason: string }).reason, /merge is already in progress/); assert.equal(w.branchHead(), head);
  }
});

test("identical additions never conflict in Git (a plain clean merge, one entry); a duplicate ID at the same spot is a real conflict, reported with the reason", () => {
  const same = scenario("- [ ] 5. **Dark mode** - same", { [PLAN]: append("- [ ] 5. **Dark mode** - same") });
  const p = same.plan(); assert.equal(p.status, "clean"); if (p.status === "clean") assert.equal(applyMerge(same.root, same.wt, p, "origin/main").ok, true);
  assert.equal(readFileSync(join(same.wt, PLAN), "utf8").split("\n").filter((l) => /Dark mode/.test(l)).length, 1);
  const dup = scenario("- [ ] 5. **Dark mode** - ours", { [PLAN]: append("- [ ] 5. **Wishlist** - theirs") });
  const d = dup.plan(); assert.equal(d.status, "conflict"); if (d.status === "conflict") { assert.deepEqual(d.files, [PLAN]); assert.match(d.why ?? "", /feature ID 5 would appear twice/); }
});

// ---- the three callers: esspi sync, the monitor, and COMPLETING -------------------------------------------------------------------------------------------------

const PASS = { checks: [{ name: "unit tests", required: true, status: "passed" as const, evidence: "12 passed" }], findings: [] };
const spec = (title: string, id: number, branch: string) => `# Feature: ${title}\n\n**From build-plan:** feature ${id}\n**Build attempt:** 1\n**Status:** not started\n**Branch:** \`${branch}\`\n\n## Goal\n\nAdd the ${title}.\n\n## In scope\n\n- The ${title}.\n\n## Out of scope\n\n- Everything else.\n\n## Build steps\n\n- [ ] **Step 1** - build it. *Done when:* it renders.\n\n## Files / areas\n\n- components/${title.replace(/\W+/g, "")}.tsx\n\n## Testing\n\n- unit test.\n\n## Notes for the AI\n\n(none)\n`;
function newFeature(title: string, f?: Fixture, team = "1") {
  const fx = f ?? makeFixture(); const store = openStore(fx.work); setProviderOverride(fakeProvider());
  hostedAs(fx, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  const t0 = startTeam(store, { team, title });
  mkdirSync2(join(t0.worktree, "blueprint", "context")); writeFileSync(join(t0.worktree, "blueprint", "context", "current-feature.md"), spec(title, t0.feature!.id!, t0.branch));
  sh(t0.worktree, "add", "-A"); sh(t0.worktree, "commit", "-q", "-m", "spec");
  writeFileSync(join(t0.runDir, "plan.md"), `# Plan\nBuild the ${title} test-first. Acceptance: it renders.`);
  planSubmit(store, team, join(t0.runDir, "plan.md"), [`components/${title.replace(/\W+/g, "")}.tsx`]);
  assert.ok(recordDecision(store, { team, type: "plan", decision: "approve" }).ok);
  return { f: fx, store, t: store.task(t0.id), team, title };
}
const mkdirSync2 = (d: string) => mkdirSync(d, { recursive: true });
const planText = (wt: string) => sh(wt, "show", `HEAD:${PLAN}`);
function replan(h: ReturnType<typeof newFeature>, text = "# Plan v2\nBuild it again test-first. Acceptance: it renders and is remembered."): void {
  h.store.mutate((s) => { s.tasks[h.t.id]!.state = "PLANNING"; });                            // a revision sends the task back to planning; plan v2 then waits for approval at a safe checkpoint
  writeFileSync(join(h.t.runDir, "plan.md"), text); planSubmit(h.store, h.team, join(h.t.runDir, "plan.md"), [`components/${h.title.replace(/\W+/g, "")}.tsx`]);
}
const ids = (wt: string) => [...planText(wt).matchAll(/^- \[.\] (\d+)\./gm)].map((m) => Number(m[1]));

test("esspi sync: a team at the PR approval step is reconciled (both entries, ascending), the approval is invalidated, the verification of the same code is KEPT (only Blueprint bookkeeping changed), the report says what happened", () => {
  const h = newFeature("Dark mode");
  commitIn(h.t.worktree, "components/Darkmode.tsx", "export const D = 1;\n"); advance(h.store, "1", "VERIFYING"); assert.equal(verifyRecord(h.store, "1", PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(h.t.runDir, "body.md"), "Adds dark mode.\n"); reportPrepare(h.store, "1", { title: "Add dark mode", bodyFile: join(h.t.runDir, "body.md") });
  assert.equal(h.store.task(h.t.id).state, "WAITING_PR_CREATION_APPROVAL");
  otherDevEdit(h.f, { [PLAN]: append("- [x] 6. **Wishlist** - merged by another developer") });
  const r = syncTask(h.store, "1");
  assert.equal(r.result, "SYNCED"); assert.match(r.detail, /reconciled \(addition-only\): kept #5 "Dark mode" \(this branch\), #6 "Wishlist" \(the target\); no ID was changed[\s\S]*approval was invalidated/);
  const t = h.store.task(h.t.id);
  // Beta.13 (verification reuse): the merge changed only blueprint/build-plan.md, a closed bookkeeping file, so the code identity is unchanged and the passed verification stays; the approval never does
  assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.report, undefined); assert.ok(t.verification?.passed, "the verification of this exact code is kept"); assert.match(t.sync.note ?? "", /reconciled/);
  assert.deepEqual(ids(t.worktree), [1, 2, 3, 4, 5, 6]); assert.equal(t.reconciliations!.length, 1); assert.equal(t.reconciliations![0]!.via, "sync");
  assert.equal(t.registration!.mode, "new", "the approved registration is untouched"); assert.match(planText(t.worktree), /^- \[ \] 5\. \*\*Dark mode\*\* - Add the Dark mode\.$/m);
  assert.ok(deriveStages(t, [], {}, new Date().toISOString()).length > 0, "the live monitor still derives its stages");
  reportPrepare(h.store, "1", { title: "Add dark mode", bodyFile: join(t.runDir, "body.md") });                      // no new verification round: straight to the new report
  assert.match(readFileSync(h.store.task(h.t.id).report!.file, "utf8"), /Build plan: while synchronizing with origin\/main, ESSPI settled an addition-only conflict[\s\S]*#6 "Wishlist"[\s\S]*No ID was renumbered/);
});

test("esspi sync: a duplicate ID at the same spot, or any other conflicted file, is a CONFLICT for the existing flow: nothing merged, nothing renumbered, the proposal path works", () => {
  const h = newFeature("Dark mode"); replan(h); const head = sh(h.t.worktree, "rev-parse", "HEAD");
  otherDevEdit(h.f, { [PLAN]: append("- [ ] 5. **Wishlist** - another developer took ID 5 first") });
  const r = syncTask(h.store, "1");
  assert.equal(r.result, "CONFLICT"); assert.match(r.detail, new RegExp(`${PLAN.replace(/[./]/g, "\\$&")}[\\s\\S]*feature ID 5 would appear twice`));
  const t = h.store.task(h.t.id); assert.equal(t.sync.state, "CONFLICT"); assert.deepEqual(t.sync.conflictFiles, [PLAN]); assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head); assert.equal(sh(t.worktree, "status", "--porcelain"), "");
  assert.match(planText(t.worktree), /^- \[ \] 5\. \*\*Dark mode\*\*/m); assert.doesNotMatch(planText(t.worktree), /Wishlist/);
  writeFileSync(join(t.runDir, "conflict.md"), "Renumber ours to 6 after a fresh plan approval."); assert.ok(conflictPropose(h.store, "1", join(t.runDir, "conflict.md")).hash);
});

test("the monitor's automatic sync uses the same implementation: a team waiting for plan approval is reconciled by itself; a real conflict is only reported", () => {
  const h = newFeature("Dark mode");                                           // approved and registered (ours is committed)
  replan(h);
  tick(h.store, { force: true });
  otherDevEdit(h.f, { [PLAN]: append("- [x] 6. **Wishlist** - merged elsewhere") });
  const rep = tick(h.store, { force: true });
  assert.ok(rep.changes.some((c) => /synchronized automatically with origin\/main[\s\S]*reconciled/.test(c)), `changes: ${rep.changes.join(" | ")}`);
  assert.deepEqual(ids(h.t.worktree), [1, 2, 3, 4, 5, 6]); assert.notEqual(h.store.task(h.t.id).sync.state, "CONFLICT");
  // a duplicate ID is reported, never merged
  const g = newFeature("Search"); replan(g);
  tick(g.store, { force: true }); otherDevEdit(g.f, { [PLAN]: append("- [ ] 5. **Wishlist** - same ID") });
  const out = tick(g.store, { force: true }).changes.join(" | ");
  assert.match(out, /CONFLICT with origin\/main/); assert.equal(g.store.task(g.t.id).sync.state, "CONFLICT"); assert.doesNotMatch(planText(g.t.worktree), /Wishlist/);
});

function toApproval(h: { store: ReturnType<typeof openStore>; t: { id: string; title: string }; team: string; title: string }, extra?: () => void): void {
  const t = h.store.task(h.t.id); extra?.();
  commitIn(t.worktree, `components/${h.title.replace(/\W+/g, "")}.tsx`, "export const C = 1;\n");
  advance(h.store, h.team, "VERIFYING"); assert.equal(verifyRecord(h.store, h.team, PASS).next, "PREPARING_FINAL_REPORT");
  writeFileSync(join(t.runDir, "body.md"), `Adds ${h.title}.\n`); reportPrepare(h.store, h.team, { title: `Add ${h.title}`, bodyFile: join(t.runDir, "body.md") });
  assert.equal(recordDecision(h.store, { team: h.team, type: "pr", decision: "approve" }).task!.state, "COMPLETING");
}

test("COMPLETING (precomplete): three teams register in a row, the last one reconciles with both merged entries (5, 6, 7), completes, and every earlier gate still applies", () => {
  const a = newFeature("Dark mode"); const f = a.f;
  const b = newFeature("Wishlist", f, "2"), c = newFeature("Gallery", f, "3");
  assert.deepEqual([a.t.feature!.id, b.t.feature!.id, c.t.feature!.id], [5, 6, 7]);
  toApproval(c);
  otherDevEdit(f, { [PLAN]: append("- [x] 5. **Dark mode** - merged") }); otherDevEdit(f, { [PLAN]: append("- [x] 6. **Wishlist** - merged") });
  assert.throws(() => beginCompletion(c.store, "3"), (e: Error & { code?: string }) => e.code === "STALE_APPROVAL" && /reconciled blueprint\/build-plan\.md \(addition-only\): kept #5 "Dark mode" \(the target\), #6 "Wishlist" \(the target\), #7 "Gallery" \(this branch\)/.test(e.message));
  const t = c.store.task(c.t.id); assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.ok(t.verification?.passed, "bookkeeping-only: the verification of the same code is kept"); assert.deepEqual(ids(t.worktree), [1, 2, 3, 4, 5, 6, 7]); assert.equal(t.completion, undefined);
  assert.match(planText(t.worktree), /^- \[ \] 7\. \*\*Gallery\*\* - Add the Gallery\.$/m, "our approved entry is unchanged");
  // the normal path again; Blueprint's /complete only checks entry 7 off
  reportPrepare(c.store, "3", { title: "Add Gallery", bodyFile: join(t.runDir, "body.md") });
  assert.equal(recordDecision(c.store, { team: "3", type: "pr", decision: "approve" }).task!.state, "COMPLETING");
  const begin = beginCompletion(c.store, "3"); assert.equal(begin.run, true);
  const wt = t.worktree; const headNow = sh(wt, "rev-parse", "HEAD");
  const archive = join(wt, "blueprint", "history", "features"); mkdirSync2(archive);
  const sp = spec("Gallery", 7, t.branch); const sha = (x: string) => createHash("sha256").update(x).digest("hex");
  writeFileSync(join(archive, "07-gallery.md"), `${sp}\n\n<!-- blueprint:completion ${JSON.stringify({ schemaVersion: 2, specBytes: Buffer.byteLength(sp), specSha256: sha(sp), branch: `refs/heads/${t.branch}`, head: headNow, baseRef: "refs/heads/main", baseCommit: headNow, sourceTree: "c".repeat(40), landing: "pull-request", absentOptional: [] })} -->\n\n## Findings\n\nnone\n`);
  writeFileSync(join(wt, PLAN), readFileSync(join(wt, PLAN), "utf8").replace("- [ ] 7. **Gallery**", "- [x] 7. **Gallery**"));
  writeFileSync(join(wt, "blueprint", "context", "current-feature.md"), "# Current Feature\n\n> **Generated file.** Holds the one feature or fix being built in this checkout.\n\n_Nothing in progress. Run `/feature` or `/fix` to start._\n");
  sh(wt, "add", "-A"); assert.equal(completePrecheck(c.store, "3", begin.token).ok, true); sh(wt, "commit", "-q", "-m", "feat: gallery");
  assert.equal(recordCompletion(c.store, "3", begin.token).next, "PUBLISHING"); assert.equal(publish(c.store, "3").created, true);
  assert.equal(c.store.task(a.t.id).state, "DEVELOPING", "the other local teams are untouched");
});

test("COMPLETING (precomplete): another conflicted file sends the WHOLE synchronization to the conflict flow; a duplicate ID at the same spot does too; nothing is merged either way", () => {
  const a = newFeature("Dark mode");
  toApproval(a, () => commitIn(a.t.worktree, "app.txt", "line1\nMINE\nline3\n", "ours: app"));
  otherDevEdit(a.f, { [PLAN]: append("- [x] 6. **Wishlist** - merged"), "app.txt": () => "line1\nTHEIRS\nline3\n" });
  const head = sh(a.t.worktree, "rev-parse", "HEAD");
  assert.throws(() => beginCompletion(a.store, "1"), (e: Error & { code?: string }) => e.code === "COMPLETION_CONFLICT" && /conflicts in (app\.txt, blueprint\/build-plan\.md|blueprint\/build-plan\.md, app\.txt)/.test(e.message));
  let t = a.store.task(a.t.id); assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head); assert.equal(t.sync.state, "CONFLICT"); assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.reconciliations, undefined);
  const b = newFeature("Search"); toApproval(b);
  otherDevEdit(b.f, { [PLAN]: append("- [ ] 5. **Wishlist** - another developer took 5") });
  const head2 = sh(b.t.worktree, "rev-parse", "HEAD");
  assert.throws(() => beginCompletion(b.store, "1"), (e: Error & { code?: string }) => e.code === "COMPLETION_CONFLICT" && /feature ID 5 would appear twice/.test(e.message));
  t = b.store.task(b.t.id); assert.equal(sh(t.worktree, "rev-parse", "HEAD"), head2); assert.equal(t.sync.state, "CONFLICT"); assert.deepEqual(t.sync.conflictFiles, [PLAN]); assert.equal(sh(t.worktree, "status", "--porcelain"), "");
  assert.doesNotMatch(planText(t.worktree), /Wishlist/);
});
