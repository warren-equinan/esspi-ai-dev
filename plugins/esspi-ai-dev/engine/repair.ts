// Controlled repair of a FAILED, NEVER-PUBLISHED Blueprint completion (Beta.13).
//
// The situation: Blueprint's /complete made its work commit, `complete-record` (or the precheck of an older run) found it unacceptable (for example a note written inside the spec's Build
// steps), and the commit was never pushed. Blueprint never edits its own archive afterwards and ESSPI never forges or edits one either, so the way out is to take the commit back and let
// Blueprint's own /complete run again from a clean start. That is what `esspi complete-repair` does, and ONLY that:
//   * it needs a request the DEVELOPER typed (authorize.ts, action "complete-repair", scope = the team); the read-only plan (`--plan`) needs nothing;
//   * it refuses anything it cannot prove: a commit that is not purely Blueprint bookkeeping, a dirty worktree, a live completion lease, a branch that exists on the remote, a pull request,
//     or a remote it cannot reach (an unknown publication status is never "unpublished");
//   * it keeps the evidence FIRST: a local ref refs/esspi/recovery/<task>/<n> at the rejected head plus the patch in the task's run folder;
//   * the only `git reset` in ESSPI lives here: a SOFT reset to the reviewed head, then the exact paths the rolled-back commit(s) changed are restored, nothing else is touched;
//   * it is resumable (the phase is recorded before every step) and bounded (two repairs per task);
//   * it works on ONE task's worktree and record. No repository-wide lock is taken, no other team's state, worktree or lease is read for a decision or changed.
// The approval survives only when everything it was given for is still true (reviewed head and code, verification, plan and spec, target tip after a fresh fetch, repository identity, the
// signed PR approval itself); otherwise it is invalidated and the normal report and approval loop starts again.
import { refuseChild } from "./role.ts";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isApproved } from "./approval.ts";
import { consumeAuthorization } from "./authorize.ts";
import { assertRemoteWorkAllowed, providerOf, repoRef } from "./coordinator.ts";
import { completionLeaseLive, completionStatus, deltaCheck, repairActive } from "./completion.ts";
import { tryLock } from "./fsx.ts";
import { codeIdentity, fetchRemote, git, headSha, isAncestor, isClean, revParse } from "./git.ts";
import { isInside } from "./paths.ts";
import { needWorktree } from "./recover.ts";
import type { Store } from "./state.ts";
import { teamKey, type RepairEntry, type Task } from "./types.ts";
import { EsspiError, now, redact, shortHash } from "./util.ts";
import { transition } from "./workflow.ts";

export const MAX_REPAIRS = 2;

export interface RepairResult { ok: boolean; mode: "plan" | "repaired" | "refused"; detail: string; problems: string[]; approvalKept?: boolean }

interface Facts { head: string; reviewedHead: string; commits: string[]; paths: Array<{ status: string; path: string }>; targetNow: string | null; reason: string }

const repairsOf = (t: Task): RepairEntry[] => [...(t.repairLog ?? []), ...(t.completion?.repairs ?? [])];
const active = (t: Task): RepairEntry | undefined => t.completion?.repairs?.find((e) => e.phase !== "done" && e.phase !== "aborted");
const listFiles = (xs: string[]): string => `${xs.slice(0, 5).join(", ")}${xs.length > 5 ? `, ... (${xs.length} in all)` : ""}`;

/**
 * Has anything in the rolled-back range ever left this machine, as far as can be told? Every answer that is not a clear "no" is a problem: a failed lookup, an unreachable host, a
 * remote branch of the same name, any remote branch that contains the first completion commit, a pull request recorded or found.
 */
function publicationProblems(store: Store, task: Task, firstCommit: string | undefined): string[] {
  const out: string[] = [];
  const s = store.read();
  const meta = s.repo;
  if (task.pr?.number) out.push(`a pull request is recorded for this task (#${task.pr.number}): the completion was published`);
  const provider = providerOf(meta); const ref = meta ? repoRef(meta) : null;
  if (!meta || !provider || !ref) { out.push("the hosting service cannot be identified, so whether this branch was published cannot be verified"); return out; }
  try { assertRemoteWorkAllowed(store, meta, task); } catch (e) { out.push(`repository identity is not confirmed: ${(e as Error).message.split("\n")[0]}`); return out; }
  const fetched = fetchRemote(store.ctx.repoRoot, meta.remote);                     // network, never inside the state lock
  if (!fetched.ok) { out.push(`the remote cannot be reached to confirm that nothing was published (${redact(fetched.err).slice(0, 120)}): an unknown publication status is never treated as unpublished`); return out; }
  const tip = revParse(store.ctx.repoRoot, `${meta.remote}/${task.branch}`);
  if (tip) out.push(`the branch ${task.branch} exists on the remote (${shortHash(tip)}): it may hold published work`);
  if (firstCommit) {
    const holders = git(task.worktree, ["branch", "-r", "--contains", firstCommit]).out.split("\n").map((l) => l.trim()).filter(Boolean);
    if (holders.length) out.push(`the completion commit is already contained in remote branch(es) ${listFiles(holders)}`);
  }
  const pr = provider.findPrByBranch(ref, task.branch);
  if (!pr.ok) out.push(`the pull-request lookup failed (${redact(pr.detail).slice(0, 120)}): publication status unknown`);
  else if (pr.data) out.push(`a pull request already exists for ${task.branch} (#${pr.data.number ?? "?"}, ${pr.data.state ?? "state unknown"})`);
  return out;
}

/** Everything that decides whether (and how) a repair may run. Read-only, apart from the fetch. */
function inspect(store: Store, task: Task): { problems: string[]; facts?: Facts } {
  const problems: string[] = [];
  const rec = task.completion!;
  const wt = task.worktree;
  if (rec.state === "validated") return { problems: ["the completion is already validated: there is nothing to repair; run 'esspi publish'"] };
  const reps = repairsOf(task).filter((e) => e.phase === "done").length;
  if (reps >= MAX_REPAIRS) problems.push(`this task was already repaired ${reps} times (the limit is ${MAX_REPAIRS}): the developer must decide (cancel the task, or fix the cause)`);
  if (completionLeaseLive(rec)) problems.push(`a completion session still holds a live lease (renewed ${rec.lease!.heartbeatAt}): two sessions never work in one worktree. Wait for it to expire (${rec.lease!.heartbeatAt} + 15 min) or have that session report with 'esspi complete-fail'`);
  const head = headSha(wt);
  if (head === rec.reviewedHead) return { problems: [...problems, "no completion commit exists: HEAD is still the reviewed head. If Blueprint's changes are staged, correct them and run 'esspi complete-precheck'; nothing needs rolling back"] };
  if (!isAncestor(wt, rec.reviewedHead, head)) return { problems: [...problems, "the branch's history no longer contains the reviewed head: this is not a completion commit on top of the reviewed work, so it is not a repair case"] };
  const commits = git(wt, ["rev-list", "--reverse", `${rec.reviewedHead}..${head}`]).out.split("\n").map((l) => l.trim()).filter(Boolean);
  const merges = git(wt, ["rev-list", "--merges", `${rec.reviewedHead}..${head}`]).out.trim();
  if (merges) problems.push("the commits after the reviewed head include a merge: a repair rolls back Blueprint's own work commit, never a synchronization");
  const paths = git(wt, ["diff", "--name-status", "--no-renames", rec.reviewedHead, head]).out.split("\n").filter(Boolean).map((l) => { const [status, ...p] = l.split("\t"); return { status: status!, path: p.join("\t") }; });
  const foreign = paths.filter((p) => !(p.path.startsWith("blueprint/") || (p.status === "D" && /^prototypes\//.test(p.path))));
  if (foreign.length) problems.push(`the commit(s) changed more than Blueprint's bookkeeping (${listFiles(foreign.map((p) => `${p.status} ${p.path}`))}): the reviewed implementation changed, so this is the revision loop ('esspi complete-fail team${task.team} --needs-changes'), not a repair`);
  const bad = paths.filter((p) => p.path.includes("..") || p.path.startsWith("/") || !isInside(join(wt, p.path), wt));
  if (bad.length) problems.push(`an unsafe path was found (${listFiles(bad.map((p) => p.path))})`);
  if (!isClean(wt)) problems.push(`the worktree has other staged, unstaged or untracked changes (${listFiles(git(wt, ["status", "--porcelain", "--untracked-files=normal"]).out.split("\n").map((l) => l.slice(3)).filter(Boolean))}): a repair never mixes with unrelated work. Commit or discard them yourself first`);
  // Is the completion actually wrong? A valid one is recorded, never rolled back.
  const d = deltaCheck(store, task, rec);
  const st = completionStatus(store, task);
  const wrong = [...d.shape, ...d.unexpected, ...(st.kind === "invalid" ? st.reasons : []), ...(st.kind === "none" ? ["the approved spec is still active (nothing was archived)"] : []), ...(st.kind === "partial" ? [st.why] : [])];
  if (!wrong.length && !rec.failure) problems.push("the completion in Git is valid: run 'esspi complete-record' instead of repairing it");
  problems.push(...publicationProblems(store, task, commits[0]));
  const reason = redact(rec.failure?.reason ?? wrong.join("; ")).slice(0, 600) || "invalid completion";
  return { problems, facts: { head, reviewedHead: rec.reviewedHead, commits, paths, targetNow: revParse(store.ctx.repoRoot, task.targetRef), reason } };
}

function planText(task: Task, f: Facts, problems: string[]): string {
  const rec = task.completion!;
  const lines = [`Completion repair plan for team ${task.team} (${task.id}); read-only, nothing was changed.`,
    `Failed completion: ${f.reason}`,
    `Would roll back ${f.commits.length} unpublished commit(s) (${shortHash(f.reviewedHead)}..${shortHash(f.head)}) to the reviewed head, restoring only: ${f.paths.map((p) => `${p.status} ${p.path}`).join(", ") || "(nothing)"}.`,
    `Evidence kept first: refs/esspi/recovery/${task.id}/${repairsOf(task).length + 1} (local ref at ${shortHash(f.head)}) and the patch in ${join(task.runDir, "recovery")}.`,
    f.targetNow && f.targetNow !== rec.targetSha ? `The target moved since the report (${shortHash(rec.targetSha)} -> ${shortHash(f.targetNow)}): the approval will NOT survive; after the rollback the normal sync, report and PR Creation Approval loop applies.` : "The approval is kept if everything it was given for is still true after the rollback (reviewed head and code, verification, plan, spec, target, repository, the signed approval).",
    "Afterwards: 'esspi complete-begin' and Blueprint's /complete run again from the start (it archives again by itself; ESSPI never edits Blueprint's archive).",
    `Repairs used: ${repairsOf(task).filter((e) => e.phase === "done").length} of ${MAX_REPAIRS}.`];
  if (problems.length) lines.push("", `NOT possible now (${problems.length}):`, ...problems.map((p) => `  - ${p}`));
  else lines.push("", `Possible now. To do it, the developer types: /esspi-ai-dev:coordinator team${task.team} repair completion   (then the orchestrator runs: esspi complete-repair team${task.team})`);
  return lines.join("\n");
}

const setPhase = (store: Store, id: string, n: number, phase: RepairEntry["phase"], extra: Partial<RepairEntry> = {}): void => {
  store.mutate((s) => {
    const e = s.tasks[id]?.completion?.repairs?.find((r) => r.n === n);
    if (!e) throw new EsspiError("REPAIR_LOST", "The repair marker disappeared; nothing more was changed.");
    Object.assign(e, extra, { phase, updatedAt: now() });
    store.event("completion-repair-phase", { task: id, n, phase });
  });
};

/** `--plan` is read-only. Otherwise the repair runs (or resumes) and the typed request is consumed once, when it starts. */
export function completeRepair(store: Store, teamArg: string, opts: { plan?: boolean; resume?: boolean } = {}): RepairResult {
  const t0 = store.activeTask(store.read(), teamKey(teamArg));
  refuseChild(t0, "A completion repair");
  if (t0.state !== "COMPLETING" || !t0.completion) throw new EsspiError("WRONG_STATE", `A completion repair applies only while Blueprint's /complete is running for the task (it is ${t0.state}).`);
  needWorktree(t0);
  const resuming = active(t0);
  if (opts.plan) {
    if (resuming) return { ok: true, mode: "plan", detail: `A repair is already in progress (${resuming.phase}); resume it with 'esspi complete-repair team${t0.team} --resume'.`, problems: [] };
    const i = inspect(store, t0);
    return { ok: i.problems.length === 0, mode: "plan", detail: i.facts ? planText(t0, i.facts, i.problems) : `Not possible now:\n${i.problems.map((p) => `  - ${p}`).join("\n")}`, problems: i.problems };
  }
  if (opts.resume && !resuming) throw new EsspiError("NO_REPAIR", "No completion repair is in progress for this task, so there is nothing to resume.");
  const run = tryLock(store.lockPath(`repair-${t0.id}`), () => execute(store, t0.id, Boolean(opts.resume)), { leaseMs: 300_000 });
  if (!run) throw new EsspiError("REPAIR_BUSY", "Another process is repairing this task's completion right now. Nothing was changed by this call.");
  return run;
}

function execute(store: Store, id: string, resume: boolean): RepairResult {
  let task = store.task(id);
  const root = store.ctx.repoRoot;
  let entry = active(task);
  if (!entry) {
    // Start: validate everything, then consume the developer's typed request, then (and only then) write.
    const i = inspect(store, task);
    if (i.problems.length || !i.facts) throw new EsspiError("REPAIR_REFUSED", `The completion repair is refused (nothing was changed):\n${i.problems.map((p) => `  - ${p}`).join("\n")}`);
    consumeAuthorization(store, "complete-repair", task.team, []);
    const f = i.facts; const n = repairsOf(task).length + 1;
    const patch = join(task.runDir, "recovery", String(n), "completion.patch");
    entry = { n, phase: "evidence", at: now(), updatedAt: now(), reviewedHead: f.reviewedHead, fromHead: f.head, evidenceRef: `refs/esspi/recovery/${task.id}/${n}`, patch, paths: f.paths, reason: f.reason, targetSha: f.targetNow ?? undefined };
    store.mutate((s) => {
      const t = s.tasks[id]!;
      if (t.state !== "COMPLETING" || !t.completion || t.completion.reportHash !== task.completion!.reportHash || headSha(t.worktree) !== f.head) throw new EsspiError("RACE", "The completion changed while the repair was being prepared; nothing was changed. Run 'esspi complete-repair --plan' again.");
      (t.completion.repairs ??= []).push(entry!);
      t.completion.lease = undefined;
      store.event("completion-repair-started", { task: id, n, from: shortHash(f.head), reviewedHead: shortHash(f.reviewedHead), paths: f.paths.length, reason: f.reason.slice(0, 200) });
    });
    task = store.task(id);
  } else if (!resume) {
    throw new EsspiError("REPAIR_IN_PROGRESS", `A repair is already in progress (${entry.phase}). Resume it with 'esspi complete-repair team${task.team} --resume'; nothing was changed by this call.`);
  }
  const wt = task.worktree;
  const e = entry;
  const fail = (phase: RepairEntry["phase"], why: string): never => { setPhase(store, id, e.n, phase, { note: why.slice(0, 300) }); throw new EsspiError("REPAIR_INCOMPLETE", `The completion repair stopped at '${phase}': ${why}\nNothing outside this task's own bookkeeping was touched. Fix the cause and run 'esspi complete-repair team${task.team} --resume'.`); };

  // 1. evidence (a local ref and the patch; a second run finds them and checks them instead of rewriting)
  if (e.phase === "evidence") {
    const have = revParse(root, e.evidenceRef);
    if (have && have !== e.fromHead) fail("evidence", `${e.evidenceRef} already points elsewhere (${shortHash(have)}); it is never overwritten`);
    if (!have) { const r = git(wt, ["update-ref", e.evidenceRef, e.fromHead]); if (r.code !== 0) fail("evidence", `cannot keep the evidence ref: ${redact(r.err.trim())}`); }
    try {
      mkdirSync(join(task.runDir, "recovery", String(e.n)), { recursive: true });
      const diff = git(wt, ["diff", "--binary", "--no-ext-diff", e.reviewedHead, e.fromHead], 120_000);
      if (diff.code !== 0) fail("evidence", `cannot archive the patch: ${redact(diff.err.trim())}`);
      writeFileSync(e.patch!, diff.out);
      writeFileSync(join(task.runDir, "recovery", String(e.n), "evidence.json"), JSON.stringify({ task: id, n: e.n, ref: e.evidenceRef, fromHead: e.fromHead, reviewedHead: e.reviewedHead, paths: e.paths, reason: e.reason, at: e.at }, null, 2));
    } catch (err) { if (err instanceof EsspiError) throw err; fail("evidence", `cannot write the evidence: ${(err as Error).message}`); }
    setPhase(store, id, e.n, "reset");
    e.phase = "reset";
  }
  // 2. soft reset to the reviewed head. Re-check first that the evidence exists and that nothing was published in the meantime.
  if (e.phase === "reset") {
    if (revParse(root, e.evidenceRef) !== e.fromHead) fail("reset", `the evidence ref ${e.evidenceRef} is missing; refusing to roll back without it`);
    const head = headSha(wt);
    if (head !== e.reviewedHead) {
      if (head !== e.fromHead) fail("reset", `HEAD (${shortHash(head)}) is neither the rejected completion (${shortHash(e.fromHead)}) nor the reviewed head (${shortHash(e.reviewedHead)}); something else moved the branch`);
      const pub = publicationProblems(store, store.task(id), git(wt, ["rev-list", "--reverse", `${e.reviewedHead}..${e.fromHead}`]).out.split("\n").filter(Boolean)[0]);
      if (pub.length) fail("reset", `publication can no longer be ruled out: ${pub.join("; ")}`);
      const r = git(wt, ["reset", "--soft", e.reviewedHead]);                        // the ONLY reset in ESSPI: soft, to the reviewed head, after the evidence is safe
      if (r.code !== 0) fail("reset", `git reset --soft failed: ${redact(r.err.trim())}`);
    }
    setPhase(store, id, e.n, "restore");
    e.phase = "restore";
  }
  // 3. restore exactly the paths the rolled-back commit(s) changed
  if (e.phase === "restore") {
    for (const p of e.paths) {
      const abs = join(wt, p.path);
      if (p.path.includes("..") || p.path.startsWith("/") || !isInside(abs, wt)) fail("restore", `unsafe path ${p.path}`);
      if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) fail("restore", `${p.path} is a symbolic link now; refusing to touch it`);
      if (p.status === "A") {
        const tracked = git(wt, ["ls-files", "--error-unmatch", "--", p.path]).code === 0;
        if (tracked) { const r = git(wt, ["rm", "-f", "-q", "--", p.path]); if (r.code !== 0) fail("restore", `cannot remove ${p.path}: ${redact(r.err.trim())}`); }
      } else {
        const r = git(wt, ["restore", `--source=${e.reviewedHead}`, "--staged", "--worktree", "--", p.path]);
        if (r.code !== 0) fail("restore", `cannot restore ${p.path}: ${redact(r.err.trim())}`);
      }
    }
    setPhase(store, id, e.n, "verify");
    e.phase = "verify";
  }
  // 4. prove the result, then decide what happens to the approval
  const left = git(wt, ["status", "--porcelain", "--untracked-files=normal"]).out.split("\n").map((l) => l.trim()).filter(Boolean);
  if (left.length) fail("verify", `the worktree is not clean after the rollback (${listFiles(left)}); unrelated files were left alone. Remove or commit them yourself`);
  const rec0 = store.task(id).completion!;
  if (headSha(wt) !== e.reviewedHead) fail("verify", "HEAD is not the reviewed head after the rollback");
  if (codeIdentity(wt) !== rec0.reviewedCodeId) fail("verify", "the code is not the reviewed code after the rollback");
  const st = completionStatus(store, store.task(id));
  if (st.kind !== "none") fail("verify", `Git does not show the approved spec as active again (${st.kind === "invalid" ? st.reasons.join("; ") : st.kind})`);
  let kept = false;
  store.mutate((s) => {
    const t = s.tasks[id]!; const rec = t.completion!;
    const ent = rec.repairs!.find((r) => r.n === e.n)!;
    const targetNow = revParse(root, t.targetRef);
    const hosting = (() => { try { return s.repo ? (assertRemoteWorkAllowed(store, s.repo, t), true) : false; } catch { return false; } })();
    kept = Boolean(t.report) && isApproved(s, t, "pr", t.report!.hash, store) && Boolean(t.plan) && isApproved(s, t, "plan", t.plan!.hash, store)
      && t.report!.headSha === rec.reviewedHead && t.report!.codeId === rec.reviewedCodeId && Boolean(t.verification?.passed) && t.verification!.codeId === rec.reviewedCodeId
      && targetNow === rec.targetSha && hosting;
    Object.assign(ent, { phase: "done" as const, doneAt: now(), updatedAt: now(), approvalKept: kept });
    store.event("completion-repaired", { task: id, n: e.n, approvalKept: kept, evidence: e.evidenceRef, restored: e.paths.length });
    if (kept) {
      rec.failure = undefined; rec.lease = undefined; rec.precheck = undefined; rec.attempts = Math.max(0, rec.attempts - 1);   // the failed run is not held against the re-run the developer asked for
      return;
    }
    // Something the approval stood on changed: it does not survive. The log of repairs does, so the limit keeps counting.
    t.repairLog = [...(t.repairLog ?? []), ...(rec.repairs ?? [])];
    t.report = undefined; t.completion = undefined;
    transition(s, t, "PREPARING_FINAL_REPORT", { store });
    store.event("approval-invalidated", { task: id, why: "completion repair: the reviewed version is no longer current", before: "completion" });
  });
  return kept
    ? { ok: true, mode: "repaired", approvalKept: true, problems: [], detail: `Repaired. The rejected completion (${shortHash(e.fromHead)}) was kept as ${e.evidenceRef} and in ${e.patch}; the branch is back at the reviewed head ${shortHash(e.reviewedHead)}, clean, with the approved spec active. The developer's approval is still valid. Run 'esspi complete-begin team${task.team}' and Blueprint's /complete again from the start; this time stage Blueprint's changes, run 'esspi complete-precheck', then make the one commit.` }
    : { ok: true, mode: "repaired", approvalKept: false, problems: [], detail: `Repaired locally (evidence: ${e.evidenceRef}), but the approval did NOT survive: something it was given for changed (the target, the verification, the plan or the repository). The task is PREPARING_FINAL_REPORT: run 'esspi sync team${task.team}' if the target moved, verify again if needed, prepare a new report and ask the developer again. Blueprint's /complete was NOT re-run.` };
}
