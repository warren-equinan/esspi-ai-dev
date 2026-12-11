// Blueprint's /complete, run AFTER PR Creation Approval and BEFORE anything is pushed (Beta.8).
//
// Order: ... preview and report -> developer reviews (revisions happen here, with the spec still active) -> PR Creation Approval -> COMPLETING (this file) -> PUBLISHING.
//
// What the engine does, deterministically, and what it cannot do:
//   * The developer's PR Creation Approval creates the completion record atomically (so exactly one run exists per approval) and moves the task to COMPLETING.
//   * `complete-begin` hands out a LEASE (token + heartbeat). A second session, or a retry after an interruption, is refused while the lease is live, and when it is
//     taken over the phase is read from Git, so Blueprint's own recovery contract (completion-recovery.md) is followed instead of logging twice.
//   * `complete-record` is the only way out of COMPLETING toward a push. It reads Git itself: exactly one new work commit on top of the reviewed head, containing ONLY what
//     Blueprint's recovery contract names as completion bookkeeping, with the approved spec archived and the active spec reset. Anything else is a material change.
//   * Blueprint's own commit question (Step 2) is skill text. ESSPI cannot make the model skip it; what it CAN do is refuse to publish unless the resulting Git state is exactly what
//     a correct /complete leaves behind, and refuse every push/PR/merge before that.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isApproved } from "./approval.ts";
import { BUILD_PLAN_PATH, kebab, parseBuildPlan, judge, filesInDir } from "./blueprint.ts";
import { approvedSections, progressSections, specCheck } from "./coordinator.ts";
import { codeIdentity, fetchRemote, git, headSha, isAncestor, isClean, revParse } from "./git.ts";
import { applyMerge, planMerge } from "./planmerge.ts";
import { describeVerdict, planAtHead, recoveryProcedure, restoreRegistration, verdictFor, type PlanVerdict } from "./registration.ts";
import { needWorktree } from "./recover.ts";
import { archivedSpecs, isResetStub, namesPrototypes, parseAnnotation, parseContract, readActiveSpec, specKind, splitArchive, type CompletionAnnotation } from "./spec.ts";
import type { Store } from "./state.ts";
import { teamKey, type CompletionRecord, type Task } from "./types.ts";
import { EsspiError, newId, now, redact, sha256, shortHash } from "./util.ts";
import { transition } from "./workflow.ts";

/** How long a completion lease lives without a heartbeat. `complete-begin --token` renews it; a crashed or abandoned session loses it after this long. */
export const LEASE_MINUTES = 15;
/** After this many failed runs the task needs the developer (a retry is never automatic). */
export const MAX_ATTEMPTS = 3;
const ARCHIVE = /^blueprint\/history\/(features|fixes)\/[^/]+\.md$/;
const OVERVIEW = "blueprint/context/project-overview.md";
const CONTEXT_FILES = ["blueprint/context/current-feature.md", "blueprint/context/findings.md", "blueprint/context/review.md"];

const leaseLive = (r: CompletionRecord | undefined): boolean => Boolean(r?.lease && Date.parse(r.lease.heartbeatAt) + LEASE_MINUTES * 60_000 > Date.now());
const readSafe = (f: string): string | null => (existsSync(f) && !lstatSync(f).isSymbolicLink() ? readFileSync(f, "utf8") : null);
const showAt = (wt: string, ref: string, path: string): string | null => { const r = git(wt, ["show", `${ref}:${path}`]); return r.code === 0 ? r.out : null; };

// ---- what Git says about this task's completion --------------------------------------------------------------------------------------------------------

export type CompletionStatus =
  | { kind: "not-applicable"; why: string }                                              // no Blueprint spec was approved with the plan: there is nothing for /complete to archive
  | { kind: "none" }                                                                      // the approved spec is still the active spec: /complete has not run
  | { kind: "partial"; phase: "archiving" | "committed"; why: string }                   // /complete started (an archive exists) but is not finished
  | { kind: "valid"; archive: string; archiveSha256: string }                             // archived, committed, reset, checked off, clean: a finished completion
  | { kind: "invalid"; reasons: string[] };                                               // something contradicts it (the spec is real again, the archive is wrong, a gate evidence is open ...)

interface Archive { file: string; text: string; spec: string; annotation: CompletionAnnotation | null }

function findArchive(store: Store, task: Task): Archive | null {
  const approved = task.plan?.specContract;
  if (!approved) return null;
  for (const f of archivedSpecs(task.worktree, task.targetRef)) {
    const text = readSafe(join(task.worktree, f));
    if (text === null) continue;
    const split = splitArchive(text);
    if (!split.ok) continue;
    if (parseContract(split.spec, progressSections(store), approved.names).hash === approved.hash) return { file: f, text, spec: split.spec, annotation: parseAnnotation(text) };
  }
  return null;
}

/** Findings the archive step must have resolved: an open or fixed P0/P1 entry in the ledger, or a review that is still pending. (Blueprint's ledger lines look like `### F-03 [P0] open - Title`.) */
function gateEvidenceProblems(wt: string): string[] {
  const out: string[] = [];
  const ledger = readSafe(join(wt, "blueprint", "context", "findings.md")) ?? "";
  const open = ledger.split("\n").filter((l) => /^###\s+\S+\s+\[(P0|P1)\]\s+(open|fixed)\b/i.test(l));
  if (open.length) out.push(`the findings ledger still has an unresolved P0/P1 finding (${open[0]!.trim().slice(0, 80)}); Blueprint's /complete never lands with one`);
  const review = readSafe(join(wt, "blueprint", "context", "review.md")) ?? "";
  if (/^\*\*Status:\*\*\s*(pending|changes-requested)\b/im.test(review)) out.push("blueprint/context/review.md records an independent review that is pending or has requested changes");
  return out;
}

function planProblems(task: Task, kind: "feature" | "fix" | null, text: string | null): string[] {
  if (kind !== "feature" || !task.feature) return [];
  if (text === null) return [`${BUILD_PLAN_PATH} is missing`];
  const reg = task.registration && task.registration.mode !== "not-required" ? task.registration : undefined;
  const f = { id: reg?.id ?? task.feature.id, title: reg?.title ?? task.feature.title };
  const v = verdictFor(f, text);
  if (v.kind === "ok") return v.item.done ? [] : [`build-plan item ${v.item.id} ("${v.item.title}") is not checked off`];
  if (v.kind === "missing") return [recoveryProcedure(task, reg, `the build-plan item for "${f.title}" cannot be found in ${BUILD_PLAN_PATH}`)];
  return [`${describeVerdict(v, f, BUILD_PLAN_PATH)}; a duplicate or foreign entry is never accepted, and ESSPI does not renumber an approved feature`];
}

/** The engine's own reading of the task's completion, from Git and the files alone (never from what a session says it did). */
export function completionStatus(store: Store, task: Task): CompletionStatus {
  const approved = task.plan?.specContract;
  if (!approved) return { kind: "not-applicable", why: "no Blueprint spec was approved with this plan, so Blueprint's /complete has nothing to archive" };
  const wt = task.worktree;
  const arch = findArchive(store, task);
  const st = specCheck(store, task);
  if (!arch) {
    if (st.kind === "ok") return { kind: "none" };
    if (st.kind === "drift") return { kind: "invalid", reasons: [st.why] };
    return { kind: "not-applicable", why: st.why };
  }
  const live = readActiveSpec(wt);
  const inHead = git(wt, ["cat-file", "-e", `HEAD:${arch.file}`]).code === 0;
  if (!isResetStub(live)) {
    if (!inHead && st.kind === "ok" && st.via === "active") return { kind: "partial", phase: "archiving", why: `${arch.file} was written but the active spec has not been reset yet` };
    return { kind: "invalid", reasons: [`${arch.file} already archives this feature, but the active spec is a real work item again. Blueprint refuses to archive the same feature twice; this needs the developer (see 'Material changes after the archive' in the README)`] };
  }
  if (!inHead) return { kind: "partial", phase: "archiving", why: `${arch.file} is staged or modified but not committed` };
  if (!isClean(wt)) return { kind: "partial", phase: "committed", why: "the work commit exists but the worktree has uncommitted changes" };
  const reasons: string[] = [];
  const a = arch.annotation;
  if (!a) reasons.push(`${arch.file} has no Blueprint completion annotation (it was not produced by /complete)`);
  else {
    if (a.branch !== `refs/heads/${task.branch}`) reasons.push(`the archive was written for ${a.branch ?? "an unknown branch"}, not ${task.branch}`);
    if (a.schemaVersion !== undefined && a.schemaVersion >= 2 && a.landing !== "pull-request") reasons.push(`the archive records landing "${a.landing}", but Team Mode lands by pull request`);
    if (!a.head || !isAncestor(wt, a.head, "HEAD")) reasons.push("the archive's recorded head is not part of this branch's history");
  }
  reasons.push(...planProblems(task, specKind(arch.spec), readSafe(join(wt, BUILD_PLAN_PATH))), ...gateEvidenceProblems(wt));
  const landing = judge(filesInDir(wt)).landing;
  if (landing !== "pull-request") reasons.push(`blueprint/config.json has git.landing ${JSON.stringify(landing)}; Team Mode needs "pull-request"`);
  return reasons.length ? { kind: "invalid", reasons } : { kind: "valid", archive: arch.file, archiveSha256: sha256(arch.text) };
}

// ---- the approval creates the claim ---------------------------------------------------------------------------------------------------------------------

/**
 * Called inside the approvals hook's own state write when the developer approves a PR. Decides, from Git, whether Blueprint's /complete must still run, and creates the
 * completion record in the same atomic write, so two sessions can never both think it is theirs. Returns the state the task moves to.
 */
export function onPrApproved(store: Store, task: Task, approvalId: string): "COMPLETING" | "PUBLISHING" {
  const report = task.report!;
  const status = completionStatus(store, task);
  if (status.kind === "not-applicable") return "PUBLISHING";
  const base = { reportHash: report.hash, approvalId, reviewedHead: report.headSha, reviewedCodeId: report.codeId, targetSha: report.targetSha, claimedAt: now(), attempts: 0 };
  if (status.kind === "valid") {
    // A finished completion that is still consistent with the approved spec: never run it again (an earlier cycle, work re-reviewed after a change, or a task from the older order).
    const prior = task.completion;
    if (prior?.state === "validated") return "PUBLISHING";
    task.completion = { ...base, state: "validated", finalHead: headSha(task.worktree), finalCodeId: codeIdentity(task.worktree), archive: status.archive, archiveSha256: status.archiveSha256, validatedAt: now(), adopted: true };
    store.event("completion-adopted", { task: task.id, archive: status.archive });
    return "PUBLISHING";
  }
  const prior = task.completion;
  task.completion = { ...base, state: "claimed", attempts: prior?.attempts ?? 0,
    failure: status.kind === "invalid" ? { at: now(), kind: "error", reason: status.reasons.join("; ") } : undefined };
  store.event("completion-claimed", { task: task.id, status: status.kind, report: shortHash(report.hash) });
  return "COMPLETING";
}

// ---- precomplete: synchronize and validate the registration BEFORE /complete runs ----------------------------------------------------------------------------

type Pre =
  | { kind: "proceed" }
  | { kind: "synced"; why: string }                                                       // the branch changed (target merged and/or registration restored): verify again, ask again
  | { kind: "conflict"; files: string[]; why: string }                                     // goes to the existing conflict flow (conflict-propose + the developer's decision)
  | { kind: "blocked"; why: string; transient: boolean };                                  // cannot be resolved automatically

/**
 * Runs inside complete-begin, while this session holds the completion lease and the state lock, and ONLY while /complete has not started (status "none"): so there is no archive
 * or bookkeeping commit to duplicate. It (1) looks at the freshly fetched target, (2) when it moved, merges it at this safe checkpoint (clean worktree, conflict-free simulation)
 * using the same git primitives as `esspi sync`, (3) validates the approved build-plan registration on the result, and (4) restores a missing line in its own commit. Anything it
 * cannot do safely is reported, never forced; anything that changes the reviewed baseline invalidates the approval (the caller does that).
 */
function precomplete(store: Store, task: Task, rec: CompletionRecord): Pre {
  const wt = task.worktree, root = store.ctx.repoRoot;
  const reg = task.registration && task.registration.mode !== "not-required" ? task.registration : undefined;
  const f = reg ? { id: reg.id, title: reg.title } : undefined;
  const targetNow = revParse(root, task.targetRef);
  if (!targetNow) return { kind: "blocked", transient: true, why: `${task.targetRef} does not resolve` };
  const head = headSha(wt);
  const moved = targetNow !== rec.targetSha;
  const notes: string[] = [];
  const restore = (): Pre | null => {
    const r = restoreRegistration(wt, reg!);
    if (!r.restored) return { kind: "blocked", transient: false, why: `build-plan item ${reg!.id} "${reg!.title}" is missing and cannot be restored automatically (its approved line is unknown)` };
    notes.push(`restored the approved build-plan item ${reg!.id} "${reg!.title}" (its own commit, before /complete)`);
    return null;
  };

  if (moved && !isAncestor(wt, targetNow, head)) {
    // The same planner and applier as `esspi sync` and the monitor: a clean merge, an addition-only build-plan conflict settled by ESSPI, or a conflict for the conflict flow.
    const plan = planMerge(root, targetNow, head);
    if (plan.status === "unknown") return { kind: "blocked", transient: true, why: `the merge with ${task.targetRef} cannot be checked (${plan.reason})` };
    if (plan.status === "conflict") return { kind: "conflict", files: plan.files, why: `${task.targetRef} moved and merging it conflicts in ${plan.files.join(", ")}${plan.why ? ` (${plan.why})` : ""}` };
    let v: PlanVerdict | undefined;
    if (reg) {
      v = verdictFor(f!, plan.planText, { expectUnchecked: true });
      if (v.kind !== "ok" && v.kind !== "missing") return { kind: "conflict", files: [BUILD_PLAN_PATH], why: `after merging ${task.targetRef}: ${describeVerdict(v, f!, `the merged ${BUILD_PLAN_PATH}`)}` };
    }
    const m = applyMerge(root, wt, plan, task.targetRef);
    if (!m.ok) return { kind: "blocked", transient: true, why: `the merge with ${task.targetRef} did not complete (${m.reason}); nothing was changed` };
    notes.push(`merged ${task.targetRef} (${shortHash(targetNow)}) into ${task.branch}`);
    if (plan.status === "reconciled") {
      notes.push(`reconciled blueprint/build-plan.md (addition-only): kept ${plan.kept.join(", ")}; no ID was changed`);
      (task.reconciliations ??= []).push({ at: now(), via: "precomplete", kept: plan.kept, head: m.newHead, target: targetNow });
    }
    if (reg && v!.kind === "missing") { const b = restore(); if (b) return b; }
    return { kind: "synced", why: notes.join("; ") };
  }
  if (reg) {
    const v = verdictFor(f!, planAtHead(wt), { expectUnchecked: true });
    if (v.kind === "missing") { const b = restore(); if (b) return b; return { kind: "synced", why: notes.join("; ") }; }
    if (v.kind !== "ok") return { kind: "blocked", transient: false, why: `${describeVerdict(v, f!, "this branch")}. ESSPI never renumbers an approved feature, creates a duplicate entry or completes a feature someone else already completed; the developer decides (cancel the task, or revise the plan so the feature is registered afresh)` };
  }
  if (moved) return { kind: "synced", why: `${task.targetRef} moved after the report (the branch already contains it)` };
  return { kind: "proceed" };
}

// ---- complete-begin / complete-status -------------------------------------------------------------------------------------------------------------------

export interface BeginResult { token: string; run: boolean; phase: "not-started" | "archiving" | "committed" | "validated"; message: string }

function staleApproval(store: Store, taskId: string, why: string): never {
  store.mutate((s) => {
    const t = s.tasks[taskId]!;
    t.report = undefined;
    t.completion = undefined;
    transition(s, t, "PREPARING_FINAL_REPORT", { store });
    store.event("approval-invalidated", { task: t.id, why, before: "completion" });
  });
  throw new EsspiError("STALE_APPROVAL", `The approved version is no longer current (${why}). Blueprint's /complete was NOT run and nothing was pushed. Run 'esspi sync', verify again, prepare a new report and ask the developer again.`);
}

/**
 * Take (or renew) the right to run Blueprint's /complete for this task. Refused while another live lease exists, after an unreviewed failure, and after the approval stopped
 * matching. Everything it tells the orchestrator to do comes from Git, never from memory of an earlier session.
 */
export function beginCompletion(store: Store, teamArg: string, opts: { token?: string; retry?: boolean } = {}): BeginResult {
  const s0 = store.read();
  const t0 = store.activeTask(s0, teamKey(teamArg));
  if (t0.state !== "COMPLETING") throw new EsspiError("WRONG_STATE", `Blueprint's /complete is run only while the task is COMPLETING (it is ${t0.state}). ${t0.state === "PUBLISHING" ? "Completion is not needed or already validated: run 'esspi publish'." : t0.state === "WAITING_PR_CREATION_APPROVAL" ? "It starts when the developer approves the PR." : ""}`.trim());
  needWorktree(t0);
  const meta = s0.repo;
  if (meta) fetchRemote(store.ctx.repoRoot, meta.remote);                                   // network outside the state lock
  const o: { result?: BeginResult; stale?: string; failure?: EsspiError } = {};
  store.mutate((s) => {
    const task = s.tasks[t0.id]!;
    const rec = task.completion;
    if (!rec || !task.report || !isApproved(s, task, "pr", task.report.hash, store)) { o.failure = new EsspiError("NOT_APPROVED", "There is no valid PR Creation Approval (or completion record) for this exact version."); return; }
    if (rec.state === "validated") { o.result = { token: "", run: false, phase: "validated", message: "Blueprint's completion is already validated. Do NOT run /complete again; run 'esspi publish'." }; return; }
    if (rec.lease && leaseLive(rec) && rec.lease.token !== opts.token) {
      o.failure = new EsspiError("COMPLETION_IN_PROGRESS", `Blueprint's /complete is already running for this task in another session (lease taken ${rec.lease.at}, renewed ${rec.lease.heartbeatAt}; it expires ${LEASE_MINUTES} minutes after the last renewal). Do not start a second one. If that session is gone, wait for the lease to expire or ask the developer to stop and resume the team.`);
      return;
    }
    if (rec.failure && !opts.retry) { o.failure = new EsspiError("COMPLETION_FAILED", `Blueprint's /complete already failed for this task: ${rec.failure.reason}\nPR creation stays blocked. Report this to the developer. Only when the developer asks for another attempt, run 'esspi complete-begin team${task.team} --retry'.`); return; }
    if (rec.attempts >= MAX_ATTEMPTS && !(opts.token && rec.lease?.token === opts.token)) { o.failure = new EsspiError("COMPLETION_ATTEMPTS", `Blueprint's /complete was attempted ${rec.attempts} times. The developer must decide (cancel the task or fix the cause).`); return; }

    const status = completionStatus(store, task);
    const head = headSha(task.worktree);
    if (status.kind === "invalid") { rec.failure = { at: now(), kind: "error", reason: status.reasons.join("; ") }; rec.lease = undefined; o.failure = new EsspiError("COMPLETION_BLOCKED", `Blueprint's /complete cannot run or be accepted: ${status.reasons.join("; ")}.`); return; }
    if (status.kind === "none") {
      // Not started: the code must still be exactly what the developer reviewed. (The target moving is handled below by precomplete, which synchronizes instead of just refusing.)
      if (head !== rec.reviewedHead) { o.stale = `the branch moved after the report (${shortHash(rec.reviewedHead)} -> ${shortHash(head)})`; return; }
      if (!isClean(task.worktree)) { o.stale = "the worktree has uncommitted changes"; return; }
      if (codeIdentity(task.worktree) !== rec.reviewedCodeId) { o.stale = "the code changed after the report"; return; }
    }
    const fresh = !rec.lease || !leaseLive(rec) || rec.lease.token !== opts.token;
    const token = fresh ? newId("L") : rec.lease!.token;
    if (fresh) rec.lease = { token, at: now(), heartbeatAt: now() }; else rec.lease!.heartbeatAt = now();
    if (status.kind === "none") {
      // Under this lease and the state lock: look at the latest target, synchronize when needed, validate (and if safe restore) the approved build-plan registration.
      const pre = precomplete(store, task, rec);
      if (pre.kind !== "proceed") {
        rec.lease = undefined;                                                            // nothing was run: the lease and the attempt are not spent
        if (pre.kind === "blocked") {
          if (!pre.transient) rec.failure = { at: now(), kind: "error", reason: pre.why };
          o.failure = new EsspiError(pre.transient ? "COMPLETION_RETRY" : "COMPLETION_BLOCKED", `Before Blueprint's /complete: ${pre.why}. ${pre.transient ? "Nothing was changed or run; try 'esspi complete-begin' again." : `Blueprint's /complete was NOT run and PR creation is blocked. Report this to the developer exactly; recovery is the revision loop ('esspi complete-fail team${task.team} --reason "<this>" --needs-changes') or cancelling the task.`}`);
          return;
        }
        const newHead = headSha(task.worktree);
        const patch: Partial<Task["sync"]> = pre.kind === "conflict"
          ? { state: "CONFLICT", targetSha: revParse(store.ctx.repoRoot, task.targetRef) ?? undefined, headSha: head, note: pre.why, conflictFiles: pre.files }
          : { state: "VERIFYING", targetSha: revParse(store.ctx.repoRoot, task.targetRef) ?? undefined, headSha: newHead, note: `${pre.why}; re-verification required`, conflictFiles: undefined };
        task.report = undefined; task.completion = undefined;
        task.sync = { ...task.sync, ...patch, checkedAt: now() };
        if (pre.kind === "synced") task.verification = undefined;
        transition(s, task, pre.kind === "synced" ? "VERIFYING" : "PREPARING_FINAL_REPORT", { store });
        store.event("approval-invalidated", { task: task.id, why: `precomplete: ${pre.why.slice(0, 200)}`, before: "completion" });
        o.failure = pre.kind === "synced"
          ? new EsspiError("STALE_APPROVAL", `Before Blueprint's /complete, ESSPI checked the latest ${task.targetRef}: ${pre.why}. The branch changed, so the reviewed version and the PR Creation Approval no longer match. Blueprint's /complete was NOT run and nothing was pushed. The task is VERIFYING: verify independently again, prepare a new report and ask the developer again (PR Creation Approval).`)
          : new EsspiError("COMPLETION_CONFLICT", `Before Blueprint's /complete: ${pre.why}. Nothing was merged, Blueprint's /complete was NOT run and nothing was pushed; the approval was invalidated and the conflict goes through the existing conflict flow: write the proposed resolution (it may need a fresh plan approval, because ESSPI never renumbers an approved feature) and run 'esspi conflict-propose team${task.team} <file>'. The developer decides.`);
        return;
      }
    }
    if (fresh) rec.attempts += 1;
    rec.failure = opts.retry ? undefined : rec.failure;
    store.event("completion-lease", { task: task.id, phase: status.kind, attempt: rec.attempts, renewed: !fresh });
    if (status.kind === "valid") { o.result = { token, run: false, phase: "committed", message: `Blueprint's work commit is already in place (${status.archive}). Do NOT run /complete again. Validate it: esspi complete-record team${task.team} --token ${token}` }; return; }
    if (status.kind === "partial") { o.result = { token, run: true, phase: status.phase, message: `Blueprint's /complete was started earlier: ${status.why}. Run /complete: it detects the pending completion and follows its own recovery contract (reference/completion-recovery.md). Do not restart logging, create a second archive, update the build plan again or make another commit. Then: esspi complete-record team${task.team} --token ${token}` }; return; }
    o.result = { token, run: true, phase: "not-started", message: [
      `Run Blueprint's /complete now: read .claude/skills/complete/SKILL.md and follow it as if the developer had typed /complete. The developer's PR Creation Approval is the commit approval (report ${shortHash(rec.reportHash)}); do not ask the commit question again and do not ask for anything else.`,
      "Run its final gates (Verify, check, audit, review), archive the spec, check off the build-plan item and make the ONE work commit. STOP before Step 3 (landing): never push, run gh pr, or merge; ESSPI does that after validation.",
      `If /complete refuses (open P0/P1 finding, failed Verify, missing review): do not work around it. Run: esspi complete-fail team${task.team} --token ${token} --reason "<exact refusal>" [--needs-changes], and report it to the developer.`,
      `When it is done run: esspi complete-record team${task.team} --token ${token}`,
      `Keep this lease alive on a long run by repeating: esspi complete-begin team${task.team} --token ${token}`,
    ].join("\n") };
  });
  if (o.stale) staleApproval(store, t0.id, o.stale);
  if (o.failure) throw o.failure;
  return o.result!;
}

export function completionStatusText(store: Store, teamArg: string): string {
  const t = store.activeTask(store.read(), teamKey(teamArg));
  const rec = t.completion;
  const st = t.worktree && existsSync(t.worktree) ? completionStatus(store, t) : null;
  const lines = [`Team ${t.team} (${t.id}) is ${t.state}.`];
  if (!rec) lines.push(st ? `No completion record (started before Beta.8, or no spec was approved). Git evidence: ${st.kind}${st.kind === "invalid" ? ` — ${st.reasons.join("; ")}` : st.kind === "not-applicable" ? ` — ${st.why}` : ""}.` : "No completion record.");
  else {
    lines.push(`Completion: ${rec.state}${rec.adopted ? " (adopted from Git evidence)" : ""}; approval ${shortHash(rec.reportHash)}; reviewed head ${shortHash(rec.reviewedHead)}; attempts ${rec.attempts}.`);
    if (rec.lease) lines.push(`Lease: ${leaseLive(rec) ? "LIVE" : "expired"} (renewed ${rec.lease.heartbeatAt}).`);
    if (rec.failure) lines.push(`Failure (${rec.failure.kind}): ${rec.failure.reason}`);
    if (rec.finalHead) lines.push(`Validated: ${rec.archive} at ${shortHash(rec.finalHead)}.`);
    if (st) lines.push(`Git evidence: ${st.kind}${st.kind === "invalid" ? ` — ${st.reasons.join("; ")}` : st.kind === "partial" ? ` (${st.phase}) — ${st.why}` : ""}.`);
  }
  return lines.join("\n");
}

// ---- complete-record: the engine's own validation -------------------------------------------------------------------------------------------------------

interface Delta { shape: string[]; unexpected: string[]; material: boolean; archive?: string; spec?: string }

/** What changed between the reviewed head and now, judged against exactly what Blueprint's completion-recovery contract calls completion bookkeeping. */
function deltaCheck(store: Store, task: Task, rec: CompletionRecord): Delta {
  const wt = task.worktree;
  const d: Delta = { shape: [], unexpected: [], material: false };
  const head = headSha(wt);
  if (head === rec.reviewedHead) { d.shape.push("no work commit was made: HEAD is still the reviewed head (Blueprint's Step 2 did not run)"); return d; }
  if (!isAncestor(wt, rec.reviewedHead, head)) { d.shape.push("the branch's history no longer contains the reviewed head"); return d; }
  const revs = git(wt, ["rev-list", "--parents", `${rec.reviewedHead}..${head}`]).out.trim().split("\n").filter(Boolean);
  if (revs.length !== 1) d.shape.push(`expected exactly ONE work commit on top of the reviewed head, found ${revs.length} (a duplicate or extra commit breaks Blueprint's recovery contract)`);
  else if (revs[0]!.split(" ").length !== 2 || revs[0]!.split(" ")[1] !== rec.reviewedHead) d.shape.push("the work commit must have the reviewed head as its only parent");
  const approved = approvedSections(store, task);
  const protos = namesPrototypes(approved);
  const arch = findArchive(store, task);
  const rows = git(wt, ["diff", "--name-status", "--no-renames", rec.reviewedHead, head]).out.split("\n").filter(Boolean).map((l) => { const [status, ...p] = l.split("\t"); return { status: status!, path: p.join("\t") }; });
  const archives: string[] = [];
  for (const { status, path } of rows) {
    if (ARCHIVE.test(path) && status === "A") { archives.push(path); continue; }
    if (path === BUILD_PLAN_PATH && status === "M") {
      const probs = planDiffProblems(task, specKind(arch?.spec ?? null), showAt(wt, rec.reviewedHead, path), showAt(wt, head, path));
      if (probs.length) d.unexpected.push(...probs.map((p) => `${path}: ${p}`));
      continue;
    }
    if (path === OVERVIEW && status === "M") {
      const a = (showAt(wt, rec.reviewedHead, path) ?? "").split("\n"), b = (showAt(wt, head, path) ?? "").split("\n");
      if (a.length !== b.length || a.some((l, i) => l !== b[i] && !/blueprint:source-hash/.test(l + (b[i] ?? "")))) d.unexpected.push(`${path}: more than the source-hash value changed`);
      continue;
    }
    if (CONTEXT_FILES.includes(path) && status === "M") {
      if (path.endsWith("current-feature.md") && !isResetStub(showAt(wt, head, path))) d.unexpected.push(`${path}: the active spec was not reset to Blueprint's stub`);
      continue;
    }
    if (status === "D" && /^prototypes\//.test(path)) {
      if (protos) continue;
      d.unexpected.push(`${path}: deleted, but the approved spec does not name the prototypes folder`); d.material = true; continue;
    }
    d.unexpected.push(`${status} ${path}`);
    if (!path.startsWith("blueprint/")) d.material = true;
  }
  if (archives.length !== 1) d.shape.push(`expected exactly one new archive under blueprint/history/{features,fixes}/, found ${archives.length}`);
  else if (arch && archives[0] !== arch.file) d.shape.push(`the new archive ${archives[0]} is not the one that matches the approved spec (${arch.file})`);
  else d.archive = archives[0];
  if (d.unexpected.some((u) => !/^blueprint\//.test(u.replace(/^[A-Z]\s+/, "")))) d.material = true;
  return d;
}

/** The build plan may change only by checking off this task's own item (and its parent items, by number prefix); a fix changes nothing. */
function planDiffProblems(task: Task, kind: "feature" | "fix" | null, before: string | null, after: string | null): string[] {
  if (before === null || after === null) return ["the file is missing before or after"];
  const a = before.split("\n"), b = after.split("\n");
  if (a.length !== b.length) {
    const r = task.registration;
    const why = kind === "fix" ? "a fix is not a build-plan item"
      : r && r.mode !== "not-required" ? `this feature was registered as item ${r.id} at Plan Approval, so /complete should only have checked it off`
      : "this feature was never registered in the build plan before /complete (ESSPI registers the approved item at Plan Approval, so /complete only checks it off)";
    return [`lines were added or removed (only checking off an item is part of completion); ${why}`];
  }
  const CHECK = /^(\s*[-*]\s*)\[( |x|X)\](\s*)([\d.]+)?(.*)$/;
  const out: string[] = []; const toggled: string[] = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const x = CHECK.exec(a[i]!), y = CHECK.exec(b[i]!);
    if (!x || !y || x[1] !== y[1] || x[3] !== y[3] || x[4] !== y[4] || x[5] !== y[5] || x[2] !== " " || y[2] === " ") { out.push(`line ${i + 1} changed in a way other than checking off an item`); continue; }
    toggled.push(`${x[4] ?? ""}${x[5] ?? ""}`);
  }
  if (out.length) return out;
  if (kind === "fix") return toggled.length ? ["a fix is not a build-plan item, but items were checked off"] : [];
  const f = task.feature;
  const mine = (t: string): boolean => {
    const id = /^([\d.]+)/.exec(t.trim())?.[1]?.replace(/\.$/, "");
    if (f?.id !== undefined && id !== undefined) return id === String(f.id) || String(f.id).startsWith(`${id}.`);       // the item itself or a parent whose number is a prefix
    return f ? kebab(t.replace(/^[\d.\s]+/, "").replace(/\*\*/g, "")).startsWith(kebab(f.title)) : false;
  };
  const foreign = toggled.filter((t) => !mine(t));
  if (foreign.length) return [`checked off an item that is not this task's (${foreign[0]!.trim().slice(0, 60)})`];
  return [];
}

export interface RecordResult { next: "PUBLISHING" | "PREPARING_FINAL_REPORT"; detail: string }

function failRecord(store: Store, taskId: string, kind: "gate" | "error" | "shape" | "material", reason: string, opts: { revise?: boolean } = {}): void {
  store.mutate((s) => {
    const t = s.tasks[taskId]!;
    if (!t.completion) return;
    t.completion.failure = { at: now(), kind, reason }; t.completion.lease = undefined;
    if (opts.revise) {
      // Something that is not completion bookkeeping changed (or a gate needs code to change): the approval no longer matches what the developer reviewed.
      t.report = undefined; t.verification = opts.revise && kind === "material" ? undefined : t.verification;
      t.revisionFeedback = reason;
      transition(s, t, "PROPOSING_REVISIONS", { store });
      store.event("approval-invalidated", { task: t.id, why: `completion: ${kind}` });
    }
    store.event("completion-failed", { task: t.id, kind, reason: redact(reason).slice(0, 300) });
  });
}

/** The orchestrator reports that /complete itself refused (or an error stopped it). PR creation stays blocked; with `needsChanges` the approval is invalidated and the revision loop starts. */
export function completeFail(store: Store, teamArg: string, token: string, reason: string, needsChanges: boolean): string {
  const t = store.activeTask(store.read(), teamKey(teamArg));
  if (t.state !== "COMPLETING" || !t.completion) throw new EsspiError("WRONG_STATE", `Nothing is being completed (task is ${t.state}).`);
  if (!reason.trim()) throw new EsspiError("NO_REASON", "Say exactly what Blueprint's /complete refused or why it stopped.");
  // Reporting a failure only ever BLOCKS (or sends the task back to review), it can never advance anything: so once no live lease exists (the run failed validation, or its
  // session is gone) any session may report it. While a lease is live, only its holder may.
  const lease = t.completion.lease;
  if (leaseLive(t.completion) && lease!.token !== token) throw new EsspiError("LEASE_MISMATCH", "This session does not hold the completion lease; it may not report on this run.");
  if (!leaseLive(t.completion) && token && lease && lease.token !== token) throw new EsspiError("LEASE_MISMATCH", "That token is not this task's completion lease.");
  failRecord(store, t.id, "gate", reason.trim(), { revise: needsChanges });
  return needsChanges
    ? `Recorded. The approval was invalidated and the task is ${store.task(t.id).state}: the revision loop starts with this reason: ${reason.trim().slice(0, 120)}. Tell the developer exactly this. Nothing was pushed.`
    : `Recorded. PR creation is blocked. Tell the developer exactly this: ${reason.trim()}\nA new attempt happens only if the developer asks for it ('esspi complete-begin team${t.team} --retry').`;
}

/** Validate what /complete left behind. The only way from COMPLETING to PUBLISHING. */
export function recordCompletion(store: Store, teamArg: string, token: string): RecordResult {
  const s0 = store.read();
  const t0 = store.activeTask(s0, teamKey(teamArg));
  if (t0.state !== "COMPLETING" || !t0.completion) throw new EsspiError("WRONG_STATE", `Nothing is being completed (task is ${t0.state}).`);
  needWorktree(t0);
  const rec0 = t0.completion;
  if (rec0.state === "validated") return { next: "PUBLISHING", detail: "Already validated." };
  if (!rec0.lease || rec0.lease.token !== token) throw new EsspiError("LEASE_MISMATCH", "This session does not hold the completion lease (it expired, or another session took it). Run 'esspi complete-begin' first.");
  if (!t0.report || !isApproved(s0, t0, "pr", t0.report.hash, store)) throw new EsspiError("NOT_APPROVED", "There is no valid PR Creation Approval for this exact version.");
  const meta = s0.repo;
  if (meta) fetchRemote(store.ctx.repoRoot, meta.remote);

  const wt = t0.worktree;
  if (!isClean(wt)) { failRecord(store, t0.id, "shape", "the worktree has uncommitted changes (the work commit is incomplete)"); throw new EsspiError("COMPLETION_FAILED", "Blueprint's /complete left uncommitted changes. The work commit must be finished first (or /complete refused). PR creation is blocked; nothing was pushed."); }
  const status = completionStatus(store, t0);
  const delta = deltaCheck(store, t0, rec0);
  const problems: string[] = [...delta.shape];
  if (status.kind === "invalid") problems.push(...status.reasons);
  else if (status.kind === "partial") problems.push(status.why);
  else if (status.kind === "none" || status.kind === "not-applicable") problems.push("the approved spec has not been archived");
  const remote = meta ? revParse(wt, `refs/remotes/${meta.remote}/${t0.branch}`) : null;
  if (remote) problems.push(`the branch already exists on the remote (${shortHash(remote)}): Blueprint's own landing step must not run; ESSPI alone pushes`);
  if (delta.unexpected.length) problems.push(`changes that are not Blueprint's completion bookkeeping: ${delta.unexpected.slice(0, 8).join("; ")}`);
  if (problems.length) {
    const reason = problems.join("; ");
    if (delta.material) {
      failRecord(store, t0.id, "material", `Blueprint's /complete changed the reviewed implementation: ${reason}`, { revise: true });
      throw new EsspiError("COMPLETION_MATERIAL", `Blueprint's /complete changed more than its own bookkeeping, so the reviewed implementation is no longer what the developer approved: ${reason}.\nThe approval was invalidated and the task is back at the revision step. Nothing was pushed.`);
    }
    failRecord(store, t0.id, delta.shape.length ? "shape" : "gate", reason);
    throw new EsspiError("COMPLETION_FAILED", `Blueprint's completion is not acceptable: ${reason}.\nPR creation is blocked; nothing was pushed. Report this exactly to the developer.`);
  }

  const finalCode = codeIdentity(wt);
  const targetNow = revParse(store.ctx.repoRoot, t0.targetRef);
  let outcome: RecordResult = { next: "PUBLISHING", detail: "" };
  store.mutate((s) => {
    const t = s.tasks[t0.id]!; const rec = t.completion!;
    if (t.state !== "COMPLETING" || rec.lease?.token !== token) throw new EsspiError("RACE", "The completion changed while it was being validated; run complete-begin again.");
    const archive = status.kind === "valid" ? status : undefined;
    Object.assign(rec, { state: "validated" as const, finalHead: headSha(wt), finalCodeId: finalCode, archive: archive?.archive ?? delta.archive, archiveSha256: archive?.archiveSha256, validatedAt: now(), lease: undefined, failure: undefined });
    store.event("completion-validated", { task: t.id, head: shortHash(rec.finalHead!), archive: rec.archive });
    if (targetNow !== rec.targetSha) {
      // The completion is valid and stays valid (it is never re-run), but the target moved while it ran: the reviewed version is stale, so the approval is too.
      t.report = undefined;
      transition(s, t, "PREPARING_FINAL_REPORT", { store });
      store.event("approval-invalidated", { task: t.id, why: `${t.targetRef} moved during completion` });
      outcome = { next: "PREPARING_FINAL_REPORT", detail: `Blueprint's completion is valid, but ${t.targetRef} moved while it ran, so the approval no longer matches. Run 'esspi sync team${t.team}', verify again, prepare a new report and ask the developer again. Do NOT run /complete again.` };
      return;
    }
    transition(s, t, "PUBLISHING", { store });
    outcome = { next: "PUBLISHING", detail: `Blueprint's completion is valid (${rec.archive} at ${shortHash(rec.finalHead!)}). Run 'esspi publish team${t.team}'.` };
  });
  return outcome;
}

export const completionLeaseLive = leaseLive;
