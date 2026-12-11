// Blueprint's /complete archives the approved spec and resets the active file. ESSPI must recognise that as the same, approved requirements in every stage of
// the commit dance, still reject any real change, and let a task the spec check wrongly sent back to planning resume without a new approval.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, describePending, openStore, planSubmit, reportPrepare, specCheck, specRecover, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { transition } from "../plugins/esspi-ai-dev/engine/workflow.ts";
import { archivedSpecs, isResetStub, splitArchive } from "../plugins/esspi-ai-dev/engine/spec.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { advanceOrigin, commitIn, makeFixture, sh } from "./helpers.ts";

const FEATURE = (name: string, last = "\n## Notes for the AI\n\n(none)\n") => `# Feature: ${name}

**From build-plan:** feature 1
**Build attempt:** 1
**Status:** not started
**Branch:** \`feature/x\`

## Goal

A responsive ${name.toLowerCase()} with navigation.

## In scope

- Responsive nav with 5 links.

## Out of scope

- Everything else.

## Build loop

Build one small step at a time.

## Build steps

- [ ] **Step 1 - Nav** - build the nav. *Done when:* nav renders 5 links.

## Files / areas

- components/${name}.tsx

## Data / contracts

- none yet

## Testing

- unit test for the nav links.
${last}`;
const SPEC = FEATURE("Header");
const STUB = "# Current Feature\n\n> **Generated file.** Holds the one feature or fix being built in this checkout.\n\n_Nothing in progress. Run `/feature` or `/fix` to start._\n";
const FIX = "# Fix: Typo in header\n\n**Type:** Fix\n**Status:** not started\n**Branch:** `feature/x`\n\n- **The problem** - the header says 'Hedaer'.\n- **The fix** - correct the spelling.\n- **Verify** - look at it.\n";
const PASS = { checks: [{ name: "unit", required: true, status: "passed" as const }], findings: [] };
const specFile = (wt: string) => join(wt, "blueprint", "context", "current-feature.md");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const throwsCode = (fn: () => unknown, code: string) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code, `expected ${code}`);

/** Blueprint 1.17's archive: the original spec bytes unchanged, two LF bytes, ONE annotation comment line, then its own sections. */
function archiveText(spec: string, over: Record<string, unknown> = {}, extra = ""): string {
  const note = { schemaVersion: 2, specBytes: Buffer.byteLength(spec), specSha256: sha(spec), branch: "refs/heads/feature/header", head: "a".repeat(40), baseRef: "refs/heads/main", baseCommit: "b".repeat(40), sourceTree: "c".repeat(40), landing: "pull-request", absentOptional: [], ...over };
  return `${spec}\n\n<!-- blueprint:completion ${JSON.stringify(note)} -->\n\n## Findings\n\nnone\n\n## Independent review\n\npassed\n\n## Try it now\n\nOpen the page.\n${extra}`;
}

interface Team { t: Task; spec: string }
function bootTeam(store: Store, team: string, title: string, spec: string): Team {
  const t = startTeam(store, { team, title });
  mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true });
  const text = spec.replaceAll("feature/x", t.branch).replace(/(\*\*From build-plan:\*\* feature )\d+/, `$1${t.feature!.id}`); writeFileSync(specFile(t.worktree), text);
  writeFileSync(join(t.runDir, "plan.md"), `# Plan\nBuild the ${title} test-first. Acceptance: nav renders 5 links.`);
  planSubmit(store, team, join(t.runDir, "plan.md"), [`components/${title}.tsx`]);
  recordDecision(store, { team, type: "plan", decision: "approve" });
  return { t, spec: text };
}
const boot = (spec = SPEC, title = "Header") => { const f = makeFixture(); const store = openStore(f.work); return { f, store, ...bootTeam(store, "1", title, spec) }; };

type Mode = "committed" | "staged" | "untracked" | "modified";
/** What /complete leaves behind at each point of its commit dance. */
function complete(wt: string, archive: string, mode: Mode, path = "blueprint/history/features/03-header.md"): void {
  mkdirSync(join(wt, "blueprint", "history", "features"), { recursive: true }); mkdirSync(join(wt, "blueprint", "history", "fixes"), { recursive: true });
  writeFileSync(join(wt, path), archive); writeFileSync(specFile(wt), STUB);
  if (mode === "committed" || mode === "modified") { sh(wt, "add", "-A"); sh(wt, "commit", "-q", "-m", "complete"); }
  if (mode === "staged") sh(wt, "add", "-A");
  if (mode === "modified") appendFileSync(join(wt, path), "\n## Notes\n\nlater edit\n");
}

test("the archive is found and validated in every stage of the commit dance: committed, staged, untracked and modified", () => {
  for (const mode of ["committed", "staged", "untracked", "modified"] as const) {
    const { store, t, spec } = boot();
    complete(t.worktree, archiveText(spec), mode);
    const st = specCheck(store, store.task(t.id));
    assert.deepEqual([st.kind, "via" in st ? st.via : ""], ["ok", "archive"], `${mode}: ${JSON.stringify(st)}`);
    assert.deepEqual(archivedSpecs(t.worktree, t.targetRef), ["blueprint/history/features/03-header.md"], mode);
  }
});

test("a spec with no trailing newline, or whose LAST section is a contract section, validates after /complete (the annotation is not scope)", () => {
  for (const spec of [SPEC.trimEnd(), FEATURE("Header", ""), FEATURE("Header", "").trimEnd(), SPEC.replace(/\n/g, "\r\n")]) {
    const { store, t, spec: text } = boot(spec);
    complete(t.worktree, archiveText(text), "committed");
    assert.equal(specCheck(store, store.task(t.id)).kind, "ok", JSON.stringify(spec.slice(-40)));
  }
});

test("a fix spec (no ## sections) archived under history/fixes validates; an archive of some other work does not", () => {
  const { store, t, spec } = boot(FIX, "Typo");
  complete(t.worktree, archiveText(spec), "staged", "blueprint/history/fixes/typo.md");
  assert.deepEqual(specCheck(store, store.task(t.id)), { kind: "ok", via: "archive", archive: "blueprint/history/fixes/typo.md" });
  const other = boot(FIX, "Typo");
  complete(other.t.worktree, archiveText(FIX.replace("Typo in header", "Something else")), "committed", "blueprint/history/fixes/other.md");
  assert.equal(specCheck(other.store, other.store.task(other.t.id)).kind, "drift");
});

test("an archive that was already on the target branch is some earlier work's history: it never counts as this task's evidence", () => {
  const f = makeFixture(); const store = openStore(f.work);
  advanceOrigin(f, "blueprint/history/features/03-header.md", archiveText(SPEC.replaceAll("feature/x", "feature/header-x")));
  sh(f.work, "fetch", "-q", "origin");
  const { t } = bootTeam(store, "1", "Header", SPEC);
  writeFileSync(specFile(t.worktree), STUB);                                                         // reset, but this branch archived nothing
  const st = specCheck(store, store.task(t.id));
  assert.equal(st.kind, "drift"); assert.equal((st as { via: string }).via, "missing");
});

// ---- strict annotation validation, independent of the contract comparison ----------------------------------------------------------------

test("splitArchive: only the text before the annotation is the spec; the recorded byte length and SHA-256 must match it", () => {
  const ok = splitArchive(archiveText(SPEC)); assert.ok(ok.ok); assert.equal(ok.spec, SPEC); assert.ok(ok.annotated);
  const legacy = splitArchive(SPEC + "\n## Completion\n\nArchived.\n"); assert.ok(legacy.ok); assert.equal(legacy.annotated, false);
  const unfielded = splitArchive(`${SPEC}\n\n<!-- blueprint:completion {"schemaVersion":1,"landing":"local-merge"} -->\n`); assert.ok(unfielded.ok, "an older annotation without the fields is judged by the contract alone");
  const bad = (text: string, re: RegExp) => { const r = splitArchive(text); assert.ok(!r.ok); assert.match((r as { why: string }).why, re); };
  bad(archiveText(SPEC.replace("5 links", "6 links"), { specSha256: sha(SPEC), specBytes: Buffer.byteLength(SPEC) - 0 }), /SHA-256|shorter/);   // spec bytes edited, annotation untouched
  bad(archiveText(SPEC, { specSha256: "0".repeat(64) }), /SHA-256/);
  bad(archiveText(SPEC, { specBytes: 10_000_000 }), /shorter/);
  bad(archiveText(SPEC, { specBytes: "many" }), /malformed/);
  bad(`${SPEC}\n\n<!-- blueprint:completion {not json} -->\n`, /not valid JSON/);
  bad(`${SPEC}\nsneaky extra scope\n\n<!-- blueprint:completion ${JSON.stringify({ specBytes: Buffer.byteLength(SPEC), specSha256: sha(SPEC) })} -->\n`, /unexpected text/);
});

test("strict: an archive edited after /complete is rejected even when its contract still matches; the contract is compared on its own as well", () => {
  const edited = boot();
  complete(edited.t.worktree, archiveText(edited.spec).replace("Build one small step at a time.", "Build one small step at a time, twice."), "committed");   // contract-neutral text, but the bytes no longer match the annotation
  const st = specCheck(edited.store, edited.store.task(edited.t.id));
  assert.equal(st.kind, "drift"); assert.match((st as { why: string }).why, /SHA-256/);
  // the annotation is consistent with a CHANGED spec (recomputed by whoever edited it): the contract comparison still refuses
  const forged = boot(); const widened = forged.spec.replace("- Everything else.", "- Everything else.\n- An admin panel.");
  complete(forged.t.worktree, archiveText(widened), "committed");
  const fs = specCheck(forged.store, forged.store.task(forged.t.id));
  assert.equal(fs.kind, "drift"); assert.match((fs as { diff: string }).diff, /admin panel/);
  // a consistent annotation on the RIGHT spec but an archive that lies about it elsewhere is still judged only on its spec bytes
  const honest = boot(); complete(honest.t.worktree, archiveText(honest.spec, { head: "f".repeat(40) }), "committed");
  assert.equal(specCheck(honest.store, honest.store.task(honest.t.id)).kind, "ok");
});

test("real changes stay drift: a rewritten active spec (even beside a matching archive), a missing archive, and a stub that is not Blueprint's reset", () => {
  const live = boot(); complete(live.t.worktree, archiveText(live.spec), "committed");
  writeFileSync(specFile(live.t.worktree), live.spec.replace("- Everything else.", "- Everything else.\n- Billing."));        // someone restores the spec and widens it, the old archive still matches
  const a = specCheck(live.store, live.store.task(live.t.id)); assert.equal(a.kind, "drift"); assert.equal((a as { via: string }).via, "active"); assert.match((a as { diff: string }).diff, /Billing/);
  const none = boot(); writeFileSync(specFile(none.t.worktree), STUB);
  const m = specCheck(none.store, none.store.task(none.t.id)); assert.equal(m.kind, "drift"); assert.equal((m as { via: string }).via, "missing"); assert.match((m as { why: string }).why, /no archived spec was found/);
  assert.ok(isResetStub(STUB) && isResetStub(null) && isResetStub("") && !isResetStub(SPEC) && !isResetStub(FIX));
  // the message names where it looked and does not pretend the feature header changed
  assert.doesNotMatch((m as { diff: string }).diff, /\(feature\)/);
  const bad = boot(); complete(bad.t.worktree, archiveText(bad.spec.replace("5 links", "9 links")), "committed");
  const b = specCheck(bad.store, bad.store.task(bad.t.id)); assert.equal(b.kind, "drift"); assert.equal((b as { via: string }).via, "archive"); assert.match((b as { diff: string }).diff, /9 links/);
});

test("PR preparation after /complete: the report is prepared from the archive, with no new Plan Approval and the PR approval still required", () => {
  const { store, t, spec } = boot();
  commitIn(t.worktree, "components/Header.tsx", "export const H = 1;\n");
  advance(store, "1", "VERIFYING"); verifyRecord(store, "1", PASS);
  complete(t.worktree, archiveText(spec), "committed");
  writeFileSync(join(t.runDir, "body.md"), "b");
  reportPrepare(store, "1", { title: "T", bodyFile: join(t.runDir, "body.md") });
  const after = store.task(t.id);
  assert.equal(after.state, "WAITING_PR_CREATION_APPROVAL"); assert.equal(after.specDrift, undefined);
  assert.equal(store.read().approvals.filter((a) => a.taskId === t.id && a.type === "pr").length, 0, "no PR approval exists until the developer gives one");
  assert.equal(store.read().approvals.filter((a) => a.taskId === t.id && a.type === "plan").length, 1, "still the single, original Plan Approval");
});

// ---- recovery --------------------------------------------------------------------------------------------------------------------------------

/** A verified task whose spec check then fired (a transient spec change), the way a team gets stuck in PLANNING. */
function stuck(over: { spec?: string; title?: string } = {}) {
  const h = boot(over.spec ?? SPEC, over.title ?? "Header");
  commitIn(h.t.worktree, `components/${over.title ?? "Header"}.tsx`, "export const H = 1;\n");
  advance(h.store, "1", "VERIFYING"); verifyRecord(h.store, "1", PASS);
  writeFileSync(specFile(h.t.worktree), h.spec.replace("- Everything else.", "- Everything else.\n- Billing."));
  writeFileSync(join(h.t.runDir, "body.md"), "b");
  throwsCode(() => reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") }), "SPEC_DRIFT");
  const task = h.store.task(h.t.id); assert.equal(task.state, "PLANNING"); assert.equal(task.specDrift?.from, "PREPARING_FINAL_REPORT"); assert.equal(task.verification, undefined);
  return h;
}

test("spec-recover: the spec matches again => the task resumes exactly where it stopped, the earlier verification is restored, no approval is created", () => {
  const h = stuck(); const approvalsBefore = h.store.read().approvals.length; const log = h.store.task(h.t.id).verificationLog!;
  assert.match(describePending(h.store.task(h.t.id))!.what, /spec check returned this task to planning/); assert.ok(describePending(h.store.task(h.t.id))!.how.some((x) => /spec-recover team1/.test(x)));
  const refused = specRecover(h.store, "1");                                                         // the spec is still widened
  assert.equal(refused.action, "refused"); assert.match(refused.detail, /Billing/); assert.equal(h.store.task(h.t.id).state, "PLANNING");
  writeFileSync(specFile(h.t.worktree), h.spec);                                                    // the spec is back to what was approved
  const r = specRecover(h.store, "1");
  assert.equal(r.action, "recovered"); assert.equal(r.to, "PREPARING_FINAL_REPORT"); assert.ok(r.restoredVerification);
  const t = h.store.task(h.t.id);
  assert.equal(t.state, "PREPARING_FINAL_REPORT"); assert.equal(t.verification!.hash, log[log.length - 1]!.hash); assert.equal(t.specDrift, undefined); assert.equal(t.planFeedback, undefined);
  assert.equal(h.store.read().approvals.length, approvalsBefore, "recovery recorded no approval of any kind");
  reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") });                // and the normal flow continues
  assert.equal(h.store.task(h.t.id).state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(specRecover(h.store, "1").action, "not-needed");
});

test("spec-recover after /complete: a task stuck on a reset spec resumes once the archive validates (staged, committed or untracked)", () => {
  for (const mode of ["staged", "untracked", "committed"] as const) {
    const h = stuck();
    complete(h.t.worktree, archiveText(h.spec), mode);                                               // what /complete leaves; the spec check had fired on the transient change before
    const r = specRecover(h.store, "1");
    assert.equal(r.action, "recovered", `${mode}: ${r.detail}`); assert.equal(r.via, "archive"); assert.match(r.detail, /archived spec blueprint\/history\/features\/03-header\.md/);
  }
});

test("spec-recover is only as permissive as the spec check: an archive of changed requirements, a missing archive or a revoked plan approval refuse and change nothing", () => {
  const widened = stuck(); complete(widened.t.worktree, archiveText(widened.spec.replace("- Everything else.", "- Everything else.\n- Billing.")), "committed");
  const w = specRecover(widened.store, "1"); assert.equal(w.action, "refused"); assert.match(w.detail, /Billing/); assert.equal(widened.store.task(widened.t.id).state, "PLANNING");
  const missing = stuck(); writeFileSync(specFile(missing.t.worktree), STUB);
  const m = specRecover(missing.store, "1"); assert.equal(m.action, "refused"); assert.match(m.detail, /no archived spec was found/); assert.equal(missing.store.task(missing.t.id).state, "PLANNING");
  const noApproval = stuck(); writeFileSync(specFile(noApproval.t.worktree), noApproval.spec);
  noApproval.store.mutate((s) => { s.approvals = s.approvals.filter((a) => a.type !== "plan"); });
  throwsCode(() => specRecover(noApproval.store, "1"), "GATE_PLAN"); assert.equal(noApproval.store.task(noApproval.t.id).state, "PLANNING");
  const tampered = stuck(); writeFileSync(specFile(tampered.t.worktree), tampered.spec);
  tampered.store.mutate((s) => { const a = s.approvals.find((x) => x.type === "plan")!; a.hash = "0".repeat(64); });         // a record whose hash or signature was altered never counts
  throwsCode(() => specRecover(tampered.store, "1"), "GATE_PLAN");
});

test("spec-recover resumes only a task the spec check interrupted; other PLANNING tasks, other states and unknown interruptions are left alone", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  advance(store, "1", "PLANNING");
  const other = specRecover(store, "1"); assert.equal(other.action, "refused"); assert.match(other.detail, /another reason/); assert.equal(store.task(t.id).state, "PLANNING");
  const dev = boot(); assert.equal(dev.store.task(dev.t.id).state, "DEVELOPING"); assert.equal(specRecover(dev.store, "1").action, "not-needed");
  const early = makeFixture(); const es = openStore(early.work); startTeam(es, { team: "1", title: "Header" });
  assert.equal(specRecover(es, "1").action, "refused");                                               // INITIALIZING: not a spec-check interruption
  // a legacy stuck task: no recorded interruption, only the old message and the state history
  const h = stuck(); writeFileSync(specFile(h.t.worktree), h.spec);
  h.store.mutate((s) => { s.tasks[h.t.id]!.specDrift = undefined; });
  const r = specRecover(h.store, "1"); assert.equal(r.action, "recovered"); assert.equal(r.to, "PREPARING_FINAL_REPORT"); assert.ok(r.restoredVerification);
  // a legacy task whose history is unusable is refused rather than guessed at
  const g = stuck(); writeFileSync(specFile(g.t.worktree), g.spec);
  g.store.mutate((s) => { const x = s.tasks[g.t.id]!; x.specDrift = undefined; x.history = [{ state: "PLANNING", at: x.updatedAt }]; });
  assert.equal(specRecover(g.store, "1").action, "refused");
});

test("verification is restored only for exactly the same code: committed, staged or untracked code changes, a tampered record or no record all require re-verification", () => {
  const same = stuck(); writeFileSync(specFile(same.t.worktree), same.spec);
  const cases: Array<[string, (h: ReturnType<typeof stuck>) => void]> = [
    ["a commit", (h) => commitIn(h.t.worktree, "components/Extra.tsx", "x\n")],
    ["an uncommitted edit", (h) => writeFileSync(join(h.t.worktree, "components", "Header.tsx"), "export const H = 2;\n")],
    ["an untracked file", (h) => writeFileSync(join(h.t.worktree, "new.txt"), "n\n")],
    ["a staged file", (h) => { writeFileSync(join(h.t.worktree, "staged.txt"), "s\n"); sh(h.t.worktree, "add", "staged.txt"); }],
    ["a tampered verification record", (h) => { const p = join(h.store.ctx.stateDir, "tasks", h.t.id, "verification.1.json"); writeFileSync(p, readFileSync(p, "utf8").replace('"passed"', '"skipped"')); }],
    ["no verification log", (h) => h.store.mutate((s) => { s.tasks[h.t.id]!.verificationLog = []; })],
  ];
  for (const [name, change] of cases) {
    const h = stuck(); writeFileSync(specFile(h.t.worktree), h.spec); change(h);
    const r = specRecover(h.store, "1");
    assert.equal(r.action, "recovered", name); assert.equal(r.to, "VERIFYING", name); assert.equal(r.restoredVerification, false, name);
    assert.equal(h.store.task(h.t.id).verification, undefined, name);
    throwsCode(() => reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") }), "WRONG_STATE");   // the report needs a fresh verification
  }
  assert.equal(specRecover(same.store, "1").restoredVerification, true);
});

test("recovery never reaches publication: it cannot move a task to PUBLISHING and PR creation approval is still needed afterwards", () => {
  const h = stuck(); writeFileSync(specFile(h.t.worktree), h.spec);
  specRecover(h.store, "1"); reportPrepare(h.store, "1", { title: "T", bodyFile: join(h.t.runDir, "body.md") });
  assert.equal(h.store.task(h.t.id).state, "WAITING_PR_CREATION_APPROVAL");
  assert.equal(h.store.read().approvals.filter((a) => a.type === "pr").length, 0);
  throwsCode(() => advance(h.store, "1", "PUBLISHING" as never), "NOT_ALLOWED");
});

test("parallel teams in separate worktrees recover independently: one team's stuck task, archive or recovery never touches another's", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const a = bootTeam(store, "1", "Header", SPEC); const b = bootTeam(store, "2", "Footer", FEATURE("Footer"));
  commitIn(a.t.worktree, "components/Header.tsx", "export const C = 1;\n"); commitIn(b.t.worktree, "components/Footer.tsx", "export const C = 1;\n");
  advance(store, "1", "VERIFYING"); verifyRecord(store, "1", PASS); advance(store, "2", "VERIFYING"); verifyRecord(store, "2", PASS);
  // team 1's spec is transiently widened and stuck; team 2 completes normally and archives (staged) - both in their own worktrees
  writeFileSync(specFile(a.t.worktree), a.spec.replace("- Everything else.", "- Everything else.\n- Billing."));
  writeFileSync(join(a.t.runDir, "body.md"), "b"); throwsCode(() => reportPrepare(store, "1", { title: "T", bodyFile: join(a.t.runDir, "body.md") }), "SPEC_DRIFT");
  complete(b.t.worktree, archiveText(b.spec), "staged", "blueprint/history/features/02-footer.md");
  assert.equal(specCheck(store, store.task(b.t.id)).kind, "ok"); assert.equal(store.task(b.t.id).state, "PREPARING_FINAL_REPORT");
  assert.equal(specRecover(store, "2").action, "not-needed", "team 2 was never stuck");
  assert.equal(specRecover(store, "1").action, "refused", "team 1 is still widened");
  assert.equal(store.task(b.t.id).state, "PREPARING_FINAL_REPORT");
  writeFileSync(specFile(a.t.worktree), a.spec);
  const r = specRecover(store, "1"); assert.equal(r.action, "recovered");
  assert.equal(store.task(a.t.id).state, "PREPARING_FINAL_REPORT"); assert.equal(store.task(b.t.id).state, "PREPARING_FINAL_REPORT");
  assert.deepEqual(archivedSpecs(a.t.worktree, a.t.targetRef), [], "team 1 sees no archive of team 2's");
  assert.deepEqual(archivedSpecs(b.t.worktree, b.t.targetRef), ["blueprint/history/features/02-footer.md"]);
});

test("the CLI: spec-recover prints the outcome, exits 3 when refused, and spec-check lists where it looked", () => {
  const h = stuck(); const bin = join(process.cwd(), "plugins", "esspi-ai-dev", "bin", "esspi");
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd: h.f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: h.f.stateHome, HOME: mkdtempSync(join(tmpdir(), "bare-home-")), ESSPI_NO_WATCHER: "1" } });
  const no = run("spec-recover", "team1"); assert.equal(no.status, 3); assert.match(no.stdout, /NOT RECOVERED[\s\S]*Billing/);
  const chk = run("spec-check", "team1"); assert.equal(chk.status, 3); assert.match(chk.stdout, /spec-recover team1/);
  writeFileSync(specFile(h.t.worktree), h.spec);
  const yes = run("spec-recover", "team1"); assert.equal(yes.status, 0, yes.stderr); assert.match(yes.stdout, /SPEC RECOVERED[\s\S]*PREPARING_FINAL_REPORT[\s\S]*restored/);
});

test("skill text: the orchestrator is told how to recover and that a requirements change still needs Plan Approval", () => {
  const skill = readFileSync(join(process.cwd(), "plugins", "esspi-ai-dev", "skills", "team", "SKILL.md"), "utf8");
  assert.match(skill, /esspi spec-recover team<N>/); assert.match(skill, /refuses when the requirements really changed/);
});


test("the recovery transition is narrow: never to PUBLISHING or COMPLETED, and a REVISING cycle resumes only with the very approval or authorization it had", () => {
  const h = stuck(); const wt = (to: Parameters<typeof transition>[2]) => h.store.mutate((s) => transition(s, s.tasks[h.t.id]!, to, { store: h.store, reason: "spec-recover" }));
  for (const to of ["PUBLISHING", "COMPLETED", "WAITING_PR_CREATION_APPROVAL"] as const) throwsCode(() => wt(to), "BAD_TRANSITION");
  throwsCode(() => wt("REVISING"), "GATE_REVISIONS");                                                 // no revision approval and no authorization: refused
  assert.equal(h.store.task(h.t.id).state, "PLANNING");
  h.store.mutate((s) => { s.tasks[h.t.id]!.autoRevision = { kind: "routine", baseCodeId: "x", at: new Date().toISOString() }; });
  wt("REVISING"); assert.equal(h.store.task(h.t.id).state, "REVISING");                                // the bounded routine repair that was open resumes as it was
});
