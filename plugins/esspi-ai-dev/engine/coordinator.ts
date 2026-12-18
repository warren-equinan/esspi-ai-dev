// The Main Coordinator: deterministic operations on teams and tasks. No model calls anywhere in here.
import { LIMITS, validateProposal } from "./delegation.ts";
import { capacityOf } from "./ticketcapacity.ts";
import { delegationBlock, stripDelegationBlock, verifyDelegation } from "./delegate.ts";
import { ticketCeiling } from "./ticketconfig.ts";
import { isChild, isParent, refuseChild } from "./role.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { genuineDecision, isApproved, releaseSlot } from "./approval.ts";
import { budgetLeft, evaluateCycle, isRoutineFailure } from "./minor.ts";
import { ensureDir, atomicWrite, tryLock } from "./fsx.ts";
import {
  changedFiles, codeIdentity, createWorktree, diffStat, excludeLocally, fetchRemote, forbiddenCommitted, git, gitOk, hasConflictMarkers,
  headSha, isAncestor, isClean, prHash, remotes, revParse, treeDiff, uncoveredFiles,
} from "./git.ts";
import { resolveRepo, realish, isInside } from "./paths.ts";
import { isDevTeamKey, isLeadId } from "./identity.ts";
import { nounFor, providerFor, type Provider, type RepoRef } from "./provider.ts";
import { blockedMessage, describeIdentity, detectHosting, driftMessage, hostingMatches, identityOfMeta, noteDrift, sameIdentity, selectedRemote } from "./hosting.ts";
import { Store } from "./state.ts";
import { teamKey, type Check, type Finding, type RepoMeta, type RevisionEntry, type State, type Task, type TaskState } from "./types.ts";
import { EsspiError, newId, now, redact, sha256, shortHash, slugify } from "./util.ts";
import { canTransition, isTerminal, markState, transition, WRITE_STATES } from "./workflow.ts";
import { DEPS_BEGIN, DEPS_END, depsBlock, planDeps } from "./deps.ts";
import { planPreview, PREVIEW_BEGIN, PREVIEW_END, previewBlock, previewGate, stopOwnedPreview } from "./preview.ts";
import { alignLocalDefault, assertBaselineReady, assertFeatureFree, checkBaseline, filesAtRef, planFeature, specBranch } from "./blueprint.ts";
import { applyMerge, planMerge } from "./planmerge.ts";
import { assertRegistrationFreeOnTarget, nextFreeId, planAtRef, planInWorktree, proposeRegistration, registrationBlock, stripRegistrationBlock } from "./registration.ts";
import { archiveRunDir, checkpointRunDir, prepareRunDir } from "./rundir.ts";
import { needWorktree } from "./recover.ts";
import { contractDiff, namesPrototypes, parseContract, readActiveSpec, specKind, specStatus, DEFAULT_PROGRESS_SECTIONS } from "./spec.ts";
import { completionStatus, type CompletionStatus } from "./completion.ts";
import { safeReconcile } from "./workspace.ts";
import { removeView } from "./livemon.ts";
import { writeOutcome } from "./outcome.ts";
import { writeHistoryContext } from "./history.ts";
import { jiraKeys, okJira } from "./historytext.ts";
import { classifyConflict } from "./conflictcheck.ts";
import { collectTicketReport, ticketSectionLines } from "./ticketreport.ts";
import { CONFLICT_CLASS_TEXT, conflictClass, ensureJob, markResolvedByApproval, postPendingComments, supersedeJob } from "./conflictjob.ts";
import { jobKey } from "./conflictlease.ts";

// ---- provider injection (tests use a fake; production uses the registry) -------------------------------
let providerOverride: Provider | null = null;
export const setProviderOverride = (p: Provider | null): void => { providerOverride = p; };
export function providerOf(meta: RepoMeta | null): Provider | null {
  if (providerOverride) return providerOverride;
  return meta ? providerFor(meta.provider) : null;
}
/** Which provider and repository a task was started against (recorded on the task so history stays correct if the repository's host is ever reconfigured). No credential, ever. */
/** The adapter for a provider id (a task may belong to a different host than the connected repository). The test override applies to every id. */
export const providerById = (id: string): Provider | null => (providerOverride ?? providerFor(id));
export const hostingOf = (m: RepoMeta): NonNullable<Task["hosting"]> => ({ provider: m.provider, ...(m.host ? { host: m.host } : {}), ...(m.owner && m.repo ? { repo: `${m.owner}/${m.repo}` } : {}) });
export const repoRef = (m: RepoMeta): RepoRef | null => (m.host && m.owner && m.repo ? { host: m.host, owner: m.owner, repo: m.repo } : null);

export function openStore(cwd: string): Store {
  return new Store(resolveRepo(cwd));
}

const SHARED_FILE_HINTS = ["package.json", "lock", "tsconfig", "globals.css", "global.css", "next.config", "tailwind.config", "blueprint/build-plan.md", "blueprint/project-plan.md", "types/", "api/"];

// ---- repository connection (read-only detection; saves non-secret metadata only) ------------------------
export function connectRepo(store: Store, opts: { remote?: string; target?: string; revalidate?: boolean } = {}): RepoMeta {
  const existing = store.read().repo;
  if (existing && !opts.remote && !opts.target && !(opts.revalidate && existing.drift)) {
    noteDrift(store);                                                  // the remote may have been re-pointed since: recorded, never acted on
    return store.read().repo!;
  }
  const rs = remotes(store.ctx.repoRoot);
  if (rs.length === 0) throw new EsspiError("NO_REMOTE", "This repository has no remote. Ask your developer to approve connecting a remote; ESSPI will not create or change one.");
  let remote = opts.remote ?? (existing ? existing.remote : undefined);
  if (!remote) remote = selectedRemote(store) ?? undefined;                  // --remote, the connected remote, config `remote`, origin, the only remote
  if (!remote) throw new EsspiError("AMBIGUOUS_REMOTE", `Several remotes found (${rs.map((r) => r.name).join(", ")}). Re-run with --remote <name>, or set "remote" in your ESSPI config.json (esspi paths shows where).`);
  if (!rs.some((r) => r.name === remote)) throw new EsspiError("NO_REMOTE", `Remote '${remote}' is not configured.`);
  const hosting = detectHosting(store, remote);                       // explicit provider settings win; an unrecognised host is "unknown", never guessed
  const ref = hosting.ref;

  let target = opts.target;
  if (!target && existing && existing.remote === remote && !existing.drift) target = existing.targetRef;
  if (!target) {
    const sym = git(store.ctx.repoRoot, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
    if (sym.code === 0 && sym.out.trim()) target = sym.out.trim();
    else target = ["main", "master"].map((b) => `${remote}/${b}`).find((r) => revParse(store.ctx.repoRoot, r));
  }
  if (!target || !revParse(store.ctx.repoRoot, target)) {
    throw new EsspiError("AMBIGUOUS_TARGET", `Cannot determine the target branch for remote '${remote}'. Re-run with --target <remote>/<branch>.`);
  }
  const meta: RepoMeta = {
    provider: hosting.id,
    remote, host: ref?.host, owner: ref?.owner, repo: ref?.repo, targetRef: target,
  };
  // A different host or repository than the one this project was connected to is a CHANGE of identity, not a refresh: it must be readable with the new credentials first, and every
  // task keeps pointing at the repository it was created for (tasks from before Beta.12 get that recorded now, from the identity being left).
  if (existing && !sameIdentity(identityOfMeta(existing), identityOfMeta(meta))) {
    const p = providerOf(meta); const r = repoRef(meta);
    if (!p || !r) throw new EsspiError("HOSTING_UNSUPPORTED", `${blockedMessage(store, meta) ?? "That host is not supported."} The repository stays connected to ${describeIdentity(identityOfMeta(existing))}; nothing was changed.`);
    const auth = p.authStatus(r.host, r); if (!auth.ok) throw new EsspiError("HOSTING_UNVERIFIED", `Cannot revalidate ${describeIdentity(identityOfMeta(meta))}: ${auth.detail} The repository stays connected to ${describeIdentity(identityOfMeta(existing))}; nothing was changed.`);
    const v = p.validateRepo(r); if (!v.ok) throw new EsspiError("HOSTING_UNVERIFIED", `Cannot revalidate ${describeIdentity(identityOfMeta(meta))}: ${v.detail} The repository stays connected to ${describeIdentity(identityOfMeta(existing))}; nothing was changed.`);
    store.mutate((s) => {
      const was = hostingOf(existing);
      if (was.repo) for (const t of Object.values(s.tasks)) if (!t.hosting) t.hosting = { ...was };      // an unrecognised host had no repository to tie a task to
      s.repo = meta;
    });
    store.event("repo-hosting-changed", { from: describeIdentity(identityOfMeta(existing)), to: describeIdentity(identityOfMeta(meta)), remote });
    return meta;
  }
  store.mutate((s) => { s.repo = meta; });
  store.event("repo-connected", { provider: meta.provider, host: meta.host, repo: meta.owner && `${meta.owner}/${meta.repo}`, target, detected: hosting.detection.how });
  return meta;
}

/** Remote work for a task is allowed only against the repository the task was created for, and only while the remote has not been re-pointed without revalidation. */
export function assertRemoteWorkAllowed(store: Store, meta: RepoMeta, task?: Task): void {
  const d = driftMessage(meta);
  if (d) throw new EsspiError("HOSTING_CHANGED", d);
  if (task && !hostingMatches(task.hosting, meta.provider, repoRef(meta))) throw new EsspiError("TASK_HOSTING_MISMATCH", `Team ${task.team}'s task was created for ${describeIdentity({ provider: task.hosting!.provider, host: task.hosting!.host, owner: task.hosting!.repo?.split("/")[0], repo: task.hosting!.repo?.split("/")[1] })}, but this project is now connected to ${describeIdentity(identityOfMeta(meta))}. ESSPI never redirects a task to another repository: nothing was pushed and no pull request was created. Cancel the task (its branch and work are kept) and start it again, or finish it before moving the repository.`);
}

// ---- team start ---------------------------------------------------------------------------------------
/** Resolve `--after` tokens (team numbers or task ids) to the tasks they refer to. */
function resolveDependencies(s: State, team: string, tokens: string[]): Task[] {
  const out: Task[] = [];
  for (const raw of tokens) {
    const tok = raw.trim();
    if (!tok) continue;
    let dep: Task | undefined;
    if (isLeadId(teamKey(tok))) throw new EsspiError("NO_DEPENDENCY", `Cannot wait for '${tok}': a ticket lead is not a development team. Wait for a numbered team or a task id.`);
    if (/^T-/.test(tok)) dep = s.tasks[tok];
    else {
      const slot = s.teams[teamKey(tok)];
      dep = (slot?.activeTaskId ? s.tasks[slot.activeTaskId] : undefined) ?? (slot?.lastTaskId ? s.tasks[slot.lastTaskId] : undefined);
    }
    if (!dep) throw new EsspiError("NO_DEPENDENCY", `Cannot wait for '${tok}': no such team or task.`);
    if (dep.team === team) throw new EsspiError("SELF_DEPENDENCY", "A team cannot wait for itself.");
    if (dep.state === "CANCELLED") throw new EsspiError("DEPENDENCY_CANCELLED", `${dep.id} (team ${dep.team}) was cancelled, so waiting for it would never end.`);
    if (!out.some((x) => x.id === dep!.id)) out.push(dep);
  }
  return out;
}

export type StartArgs = { team: string; title: string; remote?: string; target?: string; after?: string[]; feature?: string; jira?: string[] };
export function startTeam(store: Store, args: StartArgs): Task { return startTeamInternal(store, args, null); }
/** The ticket lead's own task: the same start as a team (it owns the ticket's ONE Blueprint feature), under a lead identity `T<n>` that startTeam never accepts. Only ticket.ts calls this. */
export function startLeadTask(store: Store, args: StartArgs, ticket: NonNullable<Task["ticket"]>): Task { return startTeamInternal(store, args, ticket); }

function startTeamInternal(store: Store, args: StartArgs, lead: NonNullable<Task["ticket"]> | null): Task {
  const team = teamKey(args.team);
  const badKey = (args.jira ?? []).find((k) => !okJira(k));
  if (badKey) throw new EsspiError("BAD_TICKET", `'${badKey}' is not a Jira key such as ABC-123.`);
  const jira = [...new Set([...(args.jira ?? []), ...jiraKeys(args.title)])].slice(0, 5);
  if (lead) { if (!isLeadId(team) || (args.after ?? []).length) throw new EsspiError("BAD_TEAM", `A ticket lead is named T<number> and never waits for another team (got '${team}').`); }
  else if (isLeadId(team)) throw new EsspiError("BAD_TEAM", `${team} is a ticket-lead identity. A development team must be a number, for example 1 or team1; a ticket lead is created only by the ticket command, never as a team slot.`);
  if (!lead && !isDevTeamKey(team)) throw new EsspiError("BAD_TEAM", "Team must be a number, for example 1 or team1.");
  if (!args.title.trim()) throw new EsspiError("BAD_TITLE", "A task title is required.");
  const meta = connectRepo(store, { remote: args.remote, target: args.target });
  { const d = driftMessage(meta); if (d) throw new EsspiError("HOSTING_CHANGED", `${d} A new team is not started until then, so it is never created for the wrong repository.`); }
  const waitingFor = resolveDependencies(store.read(), team, args.after ?? []).filter((d) => d.state !== "COMPLETED");
  // A queued team creates nothing on disk now; its baseline is verified when it activates. Everything else must start from a baseline that has the required Blueprint policy,
  // verified against the freshly fetched remote (a failed fetch is "cannot verify", never "assume fine").
  let fetched: { ok: boolean; err: string } = { ok: true, err: "" };
  if (!waitingFor.length) {
    assertBaselineReady(store, `start team ${team}`);
    const al = alignLocalDefault(store, meta);
    if (!al.ok) throw new EsspiError("DEFAULT_BRANCH_NOT_ALIGNED", al.detail);
  } else fetched = fetchRemote(store.ctx.repoRoot, meta.remote);
  // One Blueprint work item per team, reserved atomically below with the claim of the team slot. The branch name is the one Blueprint's /feature will plan.
  const reservation = planFeature(filesAtRef(store.ctx.repoRoot, meta.targetRef), args.feature, args.title);
  excludeLocally(store.ctx.repoRoot, [".claude/worktrees/", ".claude/esspi-runs/", ".esspi/"]);

  const created = store.mutate((s): Task => {
    s.teams[team] ??= { id: team, activeTaskId: null };
    const slot = s.teams[team]!;
    if (slot.activeTaskId) {
      const t = s.tasks[slot.activeTaskId];
      throw new EsspiError("TEAM_BUSY", `Team ${team} is busy with ${slot.activeTaskId} "${t?.title ?? ""}" (${t?.state ?? "?"}). It will not be replaced. Use another team number, or stop/cancel it first.`);
    }
    let id = newId("T");
    while (s.tasks[id]) id = newId("T");
    const slug = slugify(args.title);
    // A feature the build plan does not have yet gets its ID reserved HERE, under the state lock, above every ID on the target and every ID another active team holds,
    // so two teams can never register the same number. (Another developer's laptop is checked later, against Git: at plan-submit, plan approval and COMPLETING.)
    if (!reservation.planned && reservation.id === undefined) {
      reservation.id = nextFreeId([filesAtRef(store.ctx.repoRoot, meta.targetRef).buildPlan], Object.values(s.tasks).filter((x) => !isTerminal(x.state)).map((x) => x.feature?.id));
    }
    assertFeatureFree(s.tasks, reservation);
    const branch = reservation.branch;
    const worktree = join(store.ctx.worktreesDir, `${lead ? "ticket" : "team"}${team}-${id.slice(-8)}`);
    const runDir = join(worktree, ".esspi", "run");
    if (waitingFor.length) {
      // Queued: claim the team slot but create nothing on disk; the worktree is made when every dependency is merged.
      const q: Task = {
        id, team, title: args.title.trim(), slug, state: "QUEUED", history: [{ state: "QUEUED", at: now() }], dependsOn: waitingFor.map((d) => d.id), branch, worktree: realish(worktree), runDir: realish(runDir),
        remote: meta.remote, hosting: hostingOf(meta), targetRef: meta.targetRef, baseSha: "", createdAt: now(), updatedAt: now(), retries: 0, feature: reservation, ...(jira.length ? { jira } : {}),
        sync: { state: "UNKNOWN", note: `queued behind ${waitingFor.map((d) => `team ${d.team}`).join(", ")}` },
      };
      s.tasks[id] = q;
      slot.activeTaskId = id;
      store.event("team-queued", { task: id, team, waitingFor: q.dependsOn });
      return q;
    }
    const baseSha = revParse(store.ctx.repoRoot, meta.targetRef);
    if (!baseSha) throw new EsspiError("NO_TARGET", `Target ref ${meta.targetRef} does not resolve.`);
    ensureDir(store.ctx.worktreesDir);
    createWorktree(store.ctx.repoRoot, worktree, branch, meta.targetRef);
    prepareRunDir(runDir);
    const t: Task = {
      id, team, title: args.title.trim(), slug, state: "INITIALIZING", history: [{ state: "INITIALIZING", at: now() }], branch, worktree: realish(worktree), runDir: realish(runDir),
      remote: meta.remote, hosting: hostingOf(meta), targetRef: meta.targetRef, baseSha, createdAt: now(), updatedAt: now(), retries: 0, feature: reservation, ...(jira.length ? { jira } : {}), ...(lead ? { ticket: lead } : {}),
      sync: { state: fetched.ok ? "UP_TO_DATE" : "UNKNOWN", targetSha: baseSha, headSha: baseSha, checkedAt: now(), note: fetched.ok ? undefined : `fetch failed: ${fetched.err}` },
    };
    s.tasks[id] = t;
    slot.activeTaskId = id;
    store.event("team-start", { task: id, team, branch, worktree: t.worktree });
    return t;
  });
  safeReconcile(store); // editor view only; a workspace problem never blocks the team
  return created.state === "QUEUED" ? created : attachHistory(store, created);
}

/**
 * Related earlier work for the agents (Beta.10): written to <runDir>/history-context.md and recorded on the task. Deterministic, read-only on Git, no extra network (the start
 * just fetched), and best effort: it never throws and never delays or blocks the task.
 */
function attachHistory(store: Store, task: Task): Task {
  const info = writeHistoryContext(store, task);
  try { store.mutate((s) => { const t = s.tasks[task.id]; if (t) t.historyContext = info; }); } catch { /* the context file is already written; the record is informational */ }
  return { ...task, historyContext: info };
}

export interface ActivationResult { team: string; result: "ACTIVATED" | "WAITING" | "BLOCKED" | "ERROR"; detail: string }

/**
 * Start queued tasks whose dependencies are all COMPLETED (merge confirmed by the provider). The worktree is created from the
 * freshly fetched target, so it already contains the dependency's merged work. A cancelled dependency blocks (never silently
 * unblocks) the waiting task.
 */
export function activateQueued(store: Store): ActivationResult[] {
  const s0 = store.read();
  const queued = Object.values(s0.tasks).filter((t) => t.state === "QUEUED");
  if (!queued.length || !s0.repo || s0.repo.drift) return [];                 // a re-pointed remote pauses activation until the developer revalidates (see hosting.ts)
  const out: ActivationResult[] = [];
  const ready: Task[] = [];
  const blocked: Array<{ t: Task; why: string }> = [];
  for (const t of queued) {
    const deps = (t.dependsOn ?? []).map((id) => s0.tasks[id]).filter((d): d is Task => Boolean(d));
    const gone = deps.find((d) => d.state === "CANCELLED");
    if (gone) blocked.push({ t, why: `waiting for team ${gone.team}, but ${gone.id} was cancelled` });
    else if (deps.every((d) => d.state === "COMPLETED")) ready.push(t);
    else out.push({ team: t.team, result: "WAITING", detail: `waiting for ${deps.filter((d) => d.state !== "COMPLETED").map((d) => `team ${d.team} (${d.state})`).join(", ")}` });
  }
  // A queued team gets its worktree only from a baseline that is verified (freshly fetched, so it contains the merged dependency) to carry the required Blueprint policy.
  let held: string | null = null;
  if (ready.length) {
    const base = checkBaseline(store, { fetch: true });
    if (!base.ok) held = `the required AI Blueprint policy is not verified on ${base.ref}: ${base.problems.join("; ")}`;
    else { const al = alignLocalDefault(store, s0.repo); if (!al.ok) held = al.detail; }
  }
  store.mutate((s) => {
    for (const { t, why } of blocked) {
      const x = s.tasks[t.id]!;
      markState(x, "BLOCKED"); x.resumeTo = "QUEUED"; x.blockedReason = why;
      out.push({ team: x.team, result: "BLOCKED", detail: why });
      store.event("queued-blocked", { task: x.id, why });
    }
    for (const t of ready) {
      const x = s.tasks[t.id]!;
      if (held) { out.push({ team: x.team, result: "WAITING", detail: `ready to start but held: ${held}` }); continue; }
      try {
        const baseSha = revParse(store.ctx.repoRoot, x.targetRef);
        if (!baseSha) throw new EsspiError("NO_TARGET", `Target ref ${x.targetRef} does not resolve.`);
        ensureDir(store.ctx.worktreesDir);
        createWorktree(store.ctx.repoRoot, x.worktree, x.branch, x.targetRef);
        prepareRunDir(x.runDir);
        x.baseSha = baseSha;
        x.sync = { state: "UP_TO_DATE", targetSha: baseSha, headSha: baseSha, checkedAt: now() };
        transition(s, x, "INITIALIZING", { store });
        store.event("team-activated", { task: x.id, team: x.team, worktree: x.worktree });
        out.push({ team: x.team, result: "ACTIVATED", detail: `worktree ready at ${x.worktree}` });
      } catch (e) {
        out.push({ team: x.team, result: "ERROR", detail: (e as Error).message });
      }
    }
  });
  if (out.some((o) => o.result === "ACTIVATED")) safeReconcile(store);
  for (const o of out) if (o.result === "ACTIVATED") { const t = Object.values(store.read().tasks).find((x) => x.team === o.team && x.state === "INITIALIZING"); if (t) attachHistory(store, t); }
  return out;
}

// ---- helpers ------------------------------------------------------------------------------------------
function lookup(store: Store, s: State, teamArg: string): Task {
  return store.activeTask(s, teamKey(teamArg));
}

function mustBeIn(task: Task, states: TaskState[], what: string): void {
  if (!states.includes(task.state)) throw new EsspiError("WRONG_STATE", `${what} is not allowed while the task is ${task.state} (needs: ${states.join(" or ")}).`);
}

/** Read a file an agent named on the command line, confined to that team's run folder and worktree (`esspi` runs with the developer's full access, so the agent must not be able to read anything else through it). */
export function readTaskFile(store: Store, teamArg: string, file: string): string {
  return readSubmitted(lookup(store, store.read(), teamArg), file);
}

function readSubmitted(task: Task, file: string): string {
  const real = realish(file);
  if (!isInside(real, task.runDir) && !isInside(real, task.worktree)) {
    throw new EsspiError("OUT_OF_SCOPE", `File ${file} is outside this task's run folder and worktree.`);
  }
  if (!existsSync(real) || !statSync(real).isFile()) throw new EsspiError("NO_FILE", `File not found: ${file}`);
  if (statSync(real).size > 1_000_000) throw new EsspiError("TOO_BIG", "Submitted file is over 1 MB.");
  return readFileSync(real, "utf8");
}

function archive(store: Store, task: Task, name: string, content: string): string {
  const dir = join(store.ctx.stateDir, "tasks", task.id);
  ensureDir(dir);
  const file = join(dir, name);
  atomicWrite(file, content);
  return file;
}

/** A ticket plan with no split must say, in its own text, why one worker is enough (Beta.17): "Single worker: <reason>". The orchestrator weighs parallel work first; this keeps that decision visible to the person approving. */
export const SINGLE_WORKER_LINE = /^[ \t]*(?:[-*][ \t]+)?\**Single worker\**:\**[ \t]*\S[^\n]{14,}$/im;

function ticketSplitBlock(store: Store, s: State, task: Task, files: string[], submitted: string): string {
  const file = join(task.runDir, "delegation.json");
  if (!existsSync(file)) {
    // No split: an ordinary plan, and nothing can be delegated from it. The reason a split was not chosen is part of what the person approves.
    if (!SINGLE_WORKER_LINE.test(submitted)) throw new EsspiError("SINGLE_WORKER_UNEXPLAINED", `The plan was NOT submitted: this ticket plan names no split (no delegation.json), so it must say why ONE worker is enough. Add a line "Single worker: <the reason, for example 'one cohesive change in src/billing; the areas are not independent'>" to the plan. Parallel workers are the default when independent areas exist: run 'esspi ticket capacity ${task.team}' and consider whether the work divides.`);
    return "";
  }
  let raw: unknown; try { raw = JSON.parse(readFileSync(file, "utf8")); } catch (e) { throw new EsspiError("BAD_PROPOSAL", `${file} is not valid JSON, so the plan was NOT submitted: ${(e as Error).message}`); }
  const ceiling = ticketCeiling(store.config().ticket, task);
  const v = validateProposal(raw, { maxTeams: ceiling, planFiles: files });
  if (!v.ok) throw new EsspiError("DELEGATION_INVALID", `delegation.json is not valid, so the plan was NOT submitted:\n- ${v.errors.join("\n- ")}`);
  if (v.proposal.ticketId !== task.ticket!.ticketId) throw new EsspiError("DELEGATION_INVALID", `delegation.json is for ticket ${v.proposal.ticketId}, but this lead's ticket is ${task.ticket!.ticketId}. The plan was NOT submitted.`);
  if ((v.proposal.rationale ?? "").trim().length < LIMITS.rationaleMin) throw new EsspiError("RATIONALE_MISSING", `The plan was NOT submitted: delegation.json needs a "rationale" (at least ${LIMITS.rationaleMin} characters) saying why ${v.proposal.children.length} workers: the independent areas, their dependencies and file ownership, and why not fewer or more. The person approves that reasoning together with the split.`);
  // Slots are checked BEFORE the person is asked to approve, so they never approve a split that cannot start. The check is repeated, atomically, at activation: slots can still be taken in between, in which case the approved split waits and is never altered.
  if (!(task.ticket!.children ?? []).length) {
    const cap = capacityOf(s, store.config(), task); const room = Math.min(cap.freeCount, cap.headroom ?? Infinity);
    if (v.proposal.children.length > room) throw new EsspiError("NO_FREE_SLOTS", `The plan was NOT submitted: it names ${v.proposal.children.length} workers, and only ${room} numbered team slot${room === 1 ? " is" : "s are"} free now${cap.limitedBy === "maxActiveTeams" ? " under the repository ceiling" : ""} (independent teams and other tickets keep theirs). Revise delegation.json to at most ${room} worker${room === 1 ? "" : "s"} (one worker is no split: say "Single worker: <reason>" in the plan instead), or free slots first. See: esspi ticket capacity ${task.team}`);
  }
  return delegationBlock(v.proposal, v.hash, ceiling);
}

// ---- planning gate ------------------------------------------------------------------------------------
export function planSubmit(store: Store, teamArg: string, file: string, files: string[] = [], opts: { noPreview?: string; depsScripts?: string } = {}): { version: number; hash: string; warnings: string[] } {
  // Best effort, outside the state lock: the registration is proposed against the freshest target (a feature another developer registered on another machine included).
  const repo0 = store.read().repo;
  if (repo0) fetchRemote(store.ctx.repoRoot, repo0.remote);
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    refuseChild(task, "Submitting a plan (a worker's plan is the ticket's approved delegation)");
    mustBeIn(task, ["INITIALIZING", "ANALYZING", "PLANNING", "DEVELOPING", "REVISING"], "Submitting a plan");
    needWorktree(task);
    const submitted = readSubmitted(task, file);
    if (submitted.trim().length < 20) throw new EsspiError("EMPTY_PLAN", "The plan is empty or too short.");
    // ESSPI itself describes the preview the plan would authorize (the planning agent does not), and it becomes part of the text the developer approves.
    const preview = planPreview(store, task, opts.noPreview?.trim() || undefined);
    // Blueprint records the branch it planned in the spec; it must be the branch this worktree is on, or /feature and /complete would disagree with ESSPI about it.
    const planned = specBranch(task.worktree);
    if (planned && planned !== task.branch) throw new EsspiError("BRANCH_MISMATCH", `Blueprint's spec plans branch "${planned}" but this team's reserved branch is "${task.branch}". Re-run /feature with the exact reserved feature title "${task.feature?.title ?? task.title}" so Blueprint derives the same branch. Nothing was submitted.`);
    // The build-plan registration is computed by the engine from the spec, the reservation and the build plans on the target and in the worktree; it is shown in the plan
    // (and so is part of its hash), and a plan whose spec disagrees with it is refused before anything is submitted.
    const spec0 = readActiveSpec(task.worktree);
    const proposed = proposeRegistration(task, spec0, {
      targetText: planAtRef(store.ctx.repoRoot, task.targetRef), wcText: planInWorktree(task.worktree),
      others: Object.values(s.tasks).filter((o) => o.id !== task.id && !isTerminal(o.state)),
    });
    if (proposed.problems.length) throw new EsspiError("REGISTRATION_INVALID", `The build-plan registration for "${task.feature?.title ?? task.title}" is not valid, so the plan was NOT submitted: ${proposed.problems.join("; ")}.`);
    // Dependencies (Beta.13): ESSPI describes what an install would be (or that it installs nothing); a project with no manifest and no other stack gets no block, so such plans are unchanged.
    const deps = planDeps(task, opts.depsScripts);
    // A ticket lead's plan also carries the split it proposes, written by the engine from delegation.json (so the person approves exactly that file's content).
    const split = isParent(task) ? ticketSplitBlock(store, s, task, files, submitted) : "";
    const stripped = stripRegistrationBlock(stripDelegationBlock(submitted).replace(new RegExp(`${PREVIEW_BEGIN}[\\s\\S]*?${PREVIEW_END}\\s*`, "g"), "").replace(new RegExp(`${DEPS_BEGIN}[\\s\\S]*?${DEPS_END}\\s*`, "g"), "").trimEnd());
    const text = `${stripped}\n\n${registrationBlock(proposed.reg, task.targetRef)}\n\n${previewBlock(preview, store.config().autoPreview, store.config().previewRetries)}\n${deps ? `\n${depsBlock(deps)}\n` : ""}${split ? `\n${split}\n` : ""}`;
    if (isInside(realish(file), task.runDir)) atomicWrite(realish(file), text);                 // the developer reads this file: show the block there too
    const version = (task.plan?.version ?? 0) + 1;
    // The approval covers the plan AND Blueprint's feature specification: change either and the hash changes, so the old approval no longer matches.
    const spec = readActiveSpec(task.worktree);
    const contract = spec === null ? undefined : parseContract(spec, progressSections(store));
    const hash = sha256(text + "\n#files:" + files.join(",") + "\n#spec-contract:" + (contract?.hash ?? "none"));
    const archived = archive(store, task, `plan.v${version}.md`, text);
    if (spec !== null) { archive(store, task, `spec.v${version}.md`, spec); archive(store, task, `spec-contract.v${version}.json`, JSON.stringify(contract!.sections, null, 1)); }
    task.registration = { ...proposed.reg, planVersion: version };                              // a new plan version is a new proposal: it is ensured again at its approval
    if (task.feature && proposed.reg.id !== undefined && task.feature.id !== proposed.reg.id) task.feature = { ...task.feature, id: proposed.reg.id };   // still unapproved, so this is not a renumbering of an approved feature
    task.plan = { version, hash, file: archived, submittedAt: now(), files, specHash: spec === null ? undefined : sha256(spec), specContract: contract && { hash: contract.hash, names: contract.names, unclassified: contract.unclassified }, preview, deps: deps ?? undefined };
    task.minor = undefined; task.feedback = undefined; task.autoRevision = undefined; task.clarification = undefined;   // a new plan version starts a new baseline
    if (contract?.unclassified.length) store.event("spec-unclassified-sections", { task: task.id, sections: contract.unclassified });
    // A new plan version always needs a fresh decision; earlier approvals no longer match the hash.
    if (task.state === "INITIALIZING") transition(s, task, "PLANNING", { store });
    if (task.state === "ANALYZING") transition(s, task, "PLANNING", { store });
    if (task.state === "DEVELOPING" || task.state === "REVISING" || task.state === "PROPOSING_REVISIONS") task.verification = undefined;
    transition(s, task, "WAITING_PLAN_APPROVAL", { store });

    const warnings: string[] = [];
    for (const other of Object.values(s.tasks)) {
      if (other.id === task.id || isTerminal(other.state) || !other.plan) continue;
      const overlap = files.filter((f) => other.plan!.files.includes(f));
      if (overlap.length) warnings.push(`Team ${other.team} also plans to change: ${overlap.join(", ")}. Coordinate or queue one of them.`);
    }
    const shared = files.filter((f) => SHARED_FILE_HINTS.some((h) => f.includes(h)));
    if (shared.length) warnings.push(`Shared/high-conflict files in this plan: ${shared.join(", ")}.`);
    checkpointRunDir(store, task);                                                              // safe checkpoint: a human decision is about to be requested
    store.event("plan-submitted", { task: task.id, version, hash: shortHash(hash), warnings });
    return { version, hash, warnings };
  });
}

// ---- spec contract enforcement -------------------------------------------------------------------------
export const progressSections = (store: Store): string[] => [...DEFAULT_PROGRESS_SECTIONS, ...store.config().specProgressSections.map((x) => x.toLowerCase())];
const POST_APPROVAL: TaskState[] = ["DEVELOPING", "VERIFYING", "ADVANCED_REVIEW", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING", "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "PUBLISHING", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];

export function approvedSections(store: Store, task: Task): Record<string, string[]> | undefined {
  if (!task.plan) return undefined;
  const f = join(store.ctx.stateDir, "tasks", task.id, `spec-contract.v${task.plan.version}.json`);
  try { return JSON.parse(readFileSync(f, "utf8")) as Record<string, string[]>; } catch { return undefined; }
}

export function specCheck(store: Store, task: Task): ReturnType<typeof specStatus> {
  return specStatus(task.worktree, task.targetRef, task.plan?.specContract, approvedSections(store, task), progressSections(store));
}

/**
 * Enforce the approved spec contract. Progress edits pass silently. A changed contract sends the task back to PLANNING with the exact difference
 * attached: implementation edits are blocked again, verification and the report are discarded, and the old approval no longer matches.
 */
export function enforceSpecContract(store: Store, teamArg: string, where: string): void {
  const t0 = lookup(store, store.read(), teamArg);
  if (!POST_APPROVAL.includes(t0.state) || isChild(t0)) return;                      // a worker has no spec of its own: the ticket's spec belongs to the lead, and a worker cannot change it (scope check, guard)
  const st = specCheck(store, t0);
  if (st.kind !== "drift") return;
  store.mutate((s) => {
    const t = s.tasks[t0.id]!;
    if (!POST_APPROVAL.includes(t.state)) return;
    t.planFeedback = `Fresh Plan Approval needed: ${st.why}.\nChange to the approved contract:\n${st.diff}\n${st.hint ? `${st.hint}\n` : ""}Re-submit the plan (esspi plan-submit) so the developer can approve the new scope.\nIf the spec was NOT meant to change (for example Blueprint's /complete archived it), run: esspi spec-recover team${t.team}. It resumes this task only when the spec, or its archive, matches the approved contract exactly.`;
    t.specDrift = { from: t.state, at: now(), where, via: st.via, why: st.why };
    t.verification = undefined; t.report = undefined;
    transition(s, t, "PLANNING", { store, reason: "spec-drift" });
    store.event("spec-drift", { task: t.id, where, via: st.via });
  });
  throw new EsspiError("SPEC_DRIFT", `The Blueprint feature spec's approved contract changed (${st.why}). The task was returned to planning: a fresh Plan Approval is required before more work.\n${st.diff}${st.hint ? `\n${st.hint}` : ""}`);
}

// ---- spec-recover: resume a task the spec check returned to planning when the spec still matches ------------
const VERIFY_PATH: TaskState[] = ["VERIFYING", "ADVANCED_REVIEW", "PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "PUBLISHING"];
const SAME_STATE: TaskState[] = ["DEVELOPING", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "REVISING", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"];

/** The state the spec check interrupted: recorded since Beta.4's fix; for a task stuck by an earlier build, the state in front of its last PLANNING entry. */
function interruptedState(task: Task): TaskState | null {
  if (task.specDrift) return task.specDrift.from;
  if (!task.planFeedback?.startsWith("Fresh Plan Approval needed:")) return null;
  const h = task.history ?? [];
  for (let i = h.length - 1; i > 0; i--) if (h[i]!.state === "PLANNING") return h[i - 1]!.state;
  return null;
}

/** The task's own latest PASSED verification, if (and only if) its archived record is intact and it is for exactly the code in the worktree now (uncommitted changes included). */
function restorableVerification(store: Store, task: Task): { entry: NonNullable<Task["verification"]>; n: number } | null {
  const last = task.verificationLog?.[task.verificationLog.length - 1];
  if (!last || !last.passed) return null;
  let rec: { at: string; codeId: string; passed: boolean; checks: Check[]; findings: Finding[] };
  try { rec = JSON.parse(readFileSync(join(store.ctx.stateDir, "tasks", task.id, `verification.${last.n}.json`), "utf8")); } catch { return null; }
  if (!rec || !Array.isArray(rec.checks) || !Array.isArray(rec.findings) || rec.codeId !== last.codeId || rec.passed !== true) return null;
  if (sha256(JSON.stringify([rec.codeId, rec.checks, rec.findings])) !== last.hash) return null;            // the archived record is exactly what verify-record signed off
  const required = rec.checks.filter((c) => c.required);
  if (!required.every((c) => c.status === "passed") || rec.findings.some((f) => ["P0", "P1", "P2"].includes(f.severity))) return null;
  if (codeIdentity(task.worktree) !== rec.codeId) return null;                                               // any code change, committed or not, means "verify again"
  return { entry: { codeId: rec.codeId, headSha: headSha(task.worktree), passed: true, requiredCount: required.length, at: rec.at, checks: rec.checks, findings: rec.findings, hash: last.hash }, n: last.n };
}

/**
 * The ONLY paths whose arrival (from the target branch, or from ESSPI's own reconciliation) is Blueprint's completion bookkeeping and cannot change what was verified. This is a closed
 * list, not "everything under blueprint/": requirements, development standards, Blueprint's configuration (which holds the Verify command and the landing mode), the skills and every
 * other context file are NOT here, so a change to any of them means verification must be recorded again.
 */
export const BOOKKEEPING_ONLY: readonly RegExp[] = [
  /^blueprint\/build-plan\.md$/,                                              // another feature was registered or checked off (addition-only changes are also reconciled by planmerge)
  /^blueprint\/history\/(features|fixes|rollbacks)\/[^/]+\.md$/,              // another feature's completion archive
  /^blueprint\/context\/project-overview\.md$/,                               // the generated overview that /complete refreshes
];

export type VerificationReuse = { ok: true; entry: NonNullable<Task["verification"]>; n: number; files: string[] } | { ok: false; why: string };

/**
 * May the task's passed verification stay valid across a change of its branch head (a synchronization with the target, or the engine's own merge before /complete)? Only when ALL hold:
 *   * the task's latest passed verification record is intact (its archived record matches the hash verify-record signed) and has no open P0-P2 finding;
 *   * the code identity is exactly the verified one (implementation, dependencies, runtime and tool configuration, the verification commands in the repository, everything outside blueprint/ and .esspi/);
 *   * every file that changed between the two heads is on the closed bookkeeping list above.
 * It decides nothing about approvals: the caller still invalidates the report and the PR Creation Approval, because the target (and so what the developer approved) changed.
 */
export function reusableVerification(store: Store, task: Task, beforeHead: string, afterHead: string = headSha(task.worktree)): VerificationReuse {
  const kept = restorableVerification(store, task);
  if (!kept) return { ok: false, why: "there is no intact passed verification for exactly this code" };
  const d = git(task.worktree, ["diff", "--name-only", "--no-renames", beforeHead, afterHead]);
  if (d.code !== 0) return { ok: false, why: "the change between the two heads could not be listed" };
  const files = d.out.split("\n").map((f) => f.trim()).filter(Boolean);
  const other = files.filter((f) => !BOOKKEEPING_ONLY.some((r) => r.test(f)));
  if (other.length) return { ok: false, why: `${other.length} changed file(s) are not recognized bookkeeping (${other.slice(0, 3).join(", ")}${other.length > 3 ? ", ..." : ""})` };
  return { ok: true, entry: { ...kept.entry, headSha: afterHead }, n: kept.n, files };
}

export interface SpecRecoverResult { team: string; action: "recovered" | "not-needed" | "refused"; from: TaskState; to: TaskState; detail: string; restoredVerification: boolean; via?: string }

/**
 * Resume a task that the spec-contract check returned to PLANNING when the spec has since been shown to match the APPROVED contract (typically Blueprint's /complete archived
 * it). It changes nothing the developer decides: it never records an approval, never moves a task to PUBLISHING, and re-checks every gate on the way back in. A spec that really
 * changed, a plan approval that is no longer valid, or an unknown interruption is refused with the reason.
 */
export function specRecover(store: Store, teamArg: string): SpecRecoverResult {
  const t0 = lookup(store, store.read(), teamArg);
  const refuse = (detail: string): SpecRecoverResult => ({ team: t0.team, action: "refused", from: t0.state, to: t0.state, detail, restoredVerification: false });
  if (POST_APPROVAL.includes(t0.state)) return { team: t0.team, action: "not-needed", from: t0.state, to: t0.state, detail: `Team ${t0.team} is ${t0.state}; the spec check has not returned it to planning.`, restoredVerification: false };
  if (t0.state !== "PLANNING") return refuse(`Team ${t0.team} is ${t0.state}. spec-recover only resumes a task that the spec check returned to PLANNING.`);
  const back = interruptedState(t0);
  if (!back) return refuse("This task is in PLANNING for another reason (a plan revision, a material change or a new task), not because of the spec check. Nothing was changed.");
  if (!POST_APPROVAL.includes(back)) return refuse(`It cannot be established which state the spec check interrupted (${back}). Nothing was changed.`);
  if (!t0.plan) return refuse("The task has no plan.");
  if (!existsSync(t0.worktree)) return refuse(`The worktree is missing (${t0.worktree}). Use 'esspi recover team${t0.team}' first.`);
  const st = specCheck(store, t0);
  if (st.kind === "not-protected") return refuse("No spec contract was approved with this plan, so there is nothing to validate against.");
  if (st.kind === "drift") return refuse(`The spec still does not match the approved contract (${st.why}). A requirements change needs a fresh Plan Approval: re-submit the plan.\n${st.diff}${st.hint ? `\n${st.hint}` : ""}`);
  const restored = VERIFY_PATH.includes(back) ? restorableVerification(store, t0) : null;
  const to: TaskState = SAME_STATE.includes(back) ? back : restored ? "PREPARING_FINAL_REPORT" : "VERIFYING";
  return store.mutate((s): SpecRecoverResult => {
    const t = s.tasks[t0.id]!;
    if (t.state !== "PLANNING" || t.plan?.hash !== t0.plan!.hash) throw new EsspiError("RACE", "The task changed while it was being recovered; run spec-recover again.");
    if (!isApproved(s, t, "plan", t.plan!.hash, store)) throw new EsspiError("GATE_PLAN", "The approval of this exact plan version is no longer valid. A fresh Plan Approval is required; nothing was changed.");
    transition(s, t, to, { store, reason: "spec-recover" });             // DEVELOPING, REVISING etc. re-check plan / revision approval or the authorization inside
    if (restored) t.verification = restored.entry;
    t.planFeedback = undefined; t.specDrift = undefined;
    store.event("spec-recovered", { task: t.id, from: back, to, via: st.via, archive: st.via === "archive" ? st.archive : undefined, restoredVerification: restored?.n ?? null });
    const how = st.via === "archive" ? `validated against the archived spec ${st.archive}` : "validated against the active spec";
    return { team: t.team, action: "recovered", from: "PLANNING", to, restoredVerification: !!restored, via: st.via,
      detail: `Resumed ${t.id} at ${to} (it was interrupted at ${back}); the spec ${how}, matching the approved contract exactly. ${restored ? `Verification #${restored.n} was restored (same code, intact record).` : back === "VERIFYING" || VERIFY_PATH.includes(back) ? "Verification must be recorded again (the earlier record cannot be reused for this code)." : "No approval was recorded or changed."}` };
  });
}

// ---- generic forward moves the orchestrator may make --------------------------------------------------
export function advance(store: Store, teamArg: string, to: TaskState): Task {
  const allowed: TaskState[] = ["ANALYZING", "PLANNING", "VERIFYING", "ADVANCED_REVIEW", "WAITING_CI"];
  if (!allowed.includes(to)) throw new EsspiError("NOT_ALLOWED", `'advance' cannot move a task to ${to}. Gated moves happen through plan-submit, verify-record, revisions-submit, report-prepare, publish and the human approval commands.`);
  if (to === "VERIFYING" || to === "ADVANCED_REVIEW") needWorktree(lookup(store, store.read(), teamArg));
  if (to === "VERIFYING") enforceSpecContract(store, teamArg, "advance");
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    const from = task.state;
    // `esspi sync`, `sync-complete`, a finished conflict job and the precomplete step already leave the task in VERIFYING. Asking for VERIFYING again is not a transition (and
    // VERIFYING -> VERIFYING stays illegal in the table): it changes nothing, keeps the existing evidence, and says so. Every other repeat remains an error.
    if (to === "VERIFYING" && from === "VERIFYING") {
      store.event("advance-noop", { task: task.id, state: from });
      return task;
    }
    if (to === "VERIFYING" && from === "REVISING") {
      const ar = task.autoRevision;
      // A cycle opened WITHOUT Revision Approval is measured here, by the engine. If it went beyond what a minor change may be, it is not accepted:
      // the developer's approval is needed for exactly the code that is now in the worktree.
      let measured: { files: string[]; lines: number } = { files: [], lines: 0 };
      if (ar) {
        const v = evaluateCycle(store, task);
        if (!v.ok) {
          throw new EsspiError("MINOR_LIMIT", `This change cannot go ahead without Revision Approval: ${v.reasons.join("; ")}. ` +
            `Either bring it back within a minor change (undo the excess), or run 'esspi feedback-route team${task.team} substantive' (the exact code now in the worktree goes to the developer as a revision proposal) or '... material' (it changes the requirements).`);
        }
        measured = { files: v.files, lines: v.lines };
      } else {
        try { const d = treeDiff(task.worktree, task.revisions?.codeId ?? "HEAD", codeIdentity(task.worktree)); measured = d; } catch { /* history is best effort */ }
      }
      const source: RevisionEntry["source"] = ar ? ar.kind : task.revisions?.kind === "conflict" ? "conflict" : "revisions";
      const cls: RevisionEntry["class"] = ar ? (ar.kind === "feedback" ? "minor" : "routine") : source === "conflict" ? "conflict" : "substantive";
      (task.revisionLog ??= []).push({ n: task.revisionLog.length + 1, at: now(), source, class: cls, feedback: ar?.kind === "feedback" ? task.feedback?.text : task.revisionFeedback, baseCodeId: ar?.baseCodeId ?? task.revisions?.codeId ?? "", codeId: codeIdentity(task.worktree), files: measured.files, lines: measured.lines });
      if (ar?.kind === "feedback") {
        const m = task.minor ?? { baselineCodeId: ar.baseCodeId, files: [], spentLines: 0 };
        task.minor = { baselineCodeId: m.baselineCodeId, files: [...new Set([...m.files, ...measured.files])], spentLines: m.spentLines + measured.lines };
      } else if (!ar) task.minor = undefined;                       // a human-approved revision starts a new baseline
      task.autoRevision = undefined;
      if (ar?.kind !== "feedback") {                                // autonomous repair is bounded; developer-requested cycles are not
        task.retries += 1;
        if (task.retries > store.config().maxRepairAttempts) {
          transition(s, task, "FAILED", { store });
          writeOutcome(store.ctx.stateDir, task);
          task.blockedReason = `retry limit (${store.config().maxRepairAttempts}) reached; report and stop`;
          store.event("retries-exhausted", { task: task.id });
          return task;
        }
      }
    }
    transition(s, task, to, { store });
    store.event("advance", { task: task.id, from, to });
    return task;
  });
}

// ---- verification (recorded evidence; engine decides pass/fail, not the caller) -------------------------
export interface VerifyInput { checks: Check[]; findings?: Finding[] }

export function verifyRecord(store: Store, teamArg: string, input: VerifyInput): { passed: boolean; next: TaskState; substantive: number; routine?: boolean } {
  enforceSpecContract(store, teamArg, "verify-record");
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    mustBeIn(task, ["VERIFYING", "ADVANCED_REVIEW"], "Recording verification");
    needWorktree(task);
    if (!Array.isArray(input.checks)) throw new EsspiError("BAD_INPUT", "checks must be an array.");
    const codeId = codeIdentity(task.worktree);
    const required = input.checks.filter((c) => c.required);
    const passed = required.every((c) => c.status === "passed");
    const findings = input.findings ?? [];
    const substantive = findings.filter((f) => ["P0", "P1", "P2"].includes(f.severity)).length;
    const hash = sha256(JSON.stringify([codeId, input.checks, findings]));
    task.verification = { codeId, headSha: headSha(task.worktree), passed, requiredCount: required.length, at: now(), checks: input.checks, findings, hash };
    const log = (task.verificationLog ??= []);
    const n = log.length + 1;
    const file = archive(store, task, `verification.${n}.json`, JSON.stringify({ at: task.verification.at, codeId, passed, checks: input.checks, findings }, null, 1));
    log.push({ n, at: task.verification.at, codeId, passed, requiredCount: required.length, findings: findings.length, hash, file });
    // A failed LINT / FORMAT / TYPE / UNIT-TEST check on the task's own files, with nothing substantive found, is repaired automatically (bounded, and only
    // within what a minor change may touch). Anything else, or an exhausted repair budget, goes to the developer as a revision proposal.
    const failed = required.filter((c) => c.status !== "passed");
    const routine = task.state === "VERIFYING" && !passed && substantive === 0 && failed.length > 0 && failed.every(isRoutineFailure) && task.retries < store.config().maxRepairAttempts;
    const next: TaskState = routine ? "REVISING" : !passed || substantive > 0 ? "PROPOSING_REVISIONS" : "PREPARING_FINAL_REPORT";
    if (routine) task.autoRevision = { kind: "routine", baseCodeId: codeId, at: now() };
    // A passed worker verification does not lead to a report or a pull request (only the lead has them): it stays VERIFYING with the evidence recorded, and the worker's
    // own `esspi ticket handoff` (scope-checked, committed, clean) is what moves it to DONE_CHILD.
    if (isChild(task) && next === "PREPARING_FINAL_REPORT") { store.event("verification", { task: task.id, passed, substantive, requiredChecks: required.length, next: "VERIFYING", worker: true }); return { passed, next: "VERIFYING" as TaskState, substantive, routine }; }
    transition(s, task, next, { store });
    store.event("verification", { task: task.id, passed, substantive, requiredChecks: required.length, next, routine });
    return { passed, next, substantive, routine };
  });
}

// ---- developer feedback on a verified report -------------------------------------------------------------
/**
 * Route the developer's typed change request (`revise pr "..."`, recorded and signed by the approvals hook). The orchestrator classifies it; the ENGINE decides
 * what that classification is allowed to do:
 *   minor        opens a REVISING cycle with no Revision Approval, but only from that signed record, only for the exact report it was typed on, only while the
 *                cumulative minor budget lasts, and with every change measured again when the cycle ends (see minor.ts)
 *   substantive  the strict path: a revision proposal and the developer's Revision Approval (also how an over-limit minor cycle is escalated, in place)
 *   material     the requirements or acceptance criteria change: back to planning and a fresh Plan Approval
 */
export function feedbackRoute(store: Store, teamArg: string, cls: "minor" | "substantive" | "material"): { state: TaskState; detail: string } {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    needWorktree(task);
    const escalating = task.state === "REVISING" && !!task.autoRevision;
    if (!escalating) mustBeIn(task, ["PROPOSING_REVISIONS"], "Routing change requests");
    const fb = task.feedback;
    const open = fb && !fb.routed ? fb : undefined;
    if (cls === "minor") {
      if (escalating) throw new EsspiError("BAD_ROUTE", "A cycle is already open; finish it or escalate it (substantive or material).");
      if (!open) throw new EsspiError("NO_FEEDBACK", "There is no unrouted change request typed by the developer, so there is nothing a minor change can be authorized by. Use 'substantive' (Revision Approval) instead.");
      const rec = genuineDecision(store, s, task.id, open.approvalId);
      if (!rec || rec.type !== "pr" || rec.decision === "approve") throw new EsspiError("NO_FEEDBACK", "The developer's change request could not be verified. A minor change needs the developer's own signed request.");
      if (!task.report || task.report.hash !== open.reportHash) throw new EsspiError("STALE_FEEDBACK", "The request was typed on a report that is no longer current. Ask the developer again.");
      const used = budgetLeft(store, task);
      if (used) throw new EsspiError("MINOR_BUDGET", `${used}. Further changes go through Revision Approval: use 'substantive'.`);
      task.autoRevision = { kind: "feedback", baseCodeId: codeIdentity(task.worktree), at: now(), approvalId: open.approvalId };
      open.routed = "minor"; task.retries = 0; task.feedbackCycles = (task.feedbackCycles ?? 0) + 1;
      task.report = undefined;                                              // the old report/PR approval can no longer match the code that is about to change
      transition(s, task, "REVISING", { store });
      store.event("feedback-routed", { task: task.id, class: "minor", cycle: task.feedbackCycles });
      return { state: task.state, detail: `Minor change authorized by the developer's request (cycle ${task.feedbackCycles}). Apply ONLY what they asked, inside the approved plan's files; then commit locally, 'esspi advance team${task.team} VERIFYING' and verify independently.` };
    }
    if (cls === "substantive") {
      if (open) { open.routed = "substantive"; task.retries = 0; task.feedbackCycles = (task.feedbackCycles ?? 0) + 1; }
      if (escalating) { task.autoRevision = undefined; transition(s, task, "PROPOSING_REVISIONS", { store }); }
      store.event("feedback-routed", { task: task.id, class: "substantive" });
      return { state: task.state, detail: "Write ONE consolidated revision proposal (what changes, files, impact, test plan; for work already in the worktree describe exactly that) and run 'esspi revisions-submit'. The developer's Revision Approval is required before any further change." };
    }
    if (open) { open.routed = "material"; task.feedbackCycles = (task.feedbackCycles ?? 0) + 1; }
    task.planFeedback = `The requested change affects the approved requirements or acceptance criteria: ${open?.text ?? task.revisionFeedback ?? "(see the developer's feedback)"}\nRevise the plan and Blueprint spec, then run esspi plan-submit for a fresh Plan Approval.`;
    task.autoRevision = undefined; task.report = undefined; task.verification = undefined; task.retries = 0;
    transition(s, task, "PLANNING", { store });
    store.event("feedback-routed", { task: task.id, class: "material" });
    return { state: task.state, detail: "Back to planning: the Planning Agent revises the plan and spec, then 'esspi plan-submit' asks for a fresh Plan Approval. Nothing else changes until the developer approves it." };
  });
}

// ---- revision proposal gate ---------------------------------------------------------------------------
export function revisionsSubmit(store: Store, teamArg: string, file: string): { version: number; hash: string } {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    mustBeIn(task, ["PROPOSING_REVISIONS"], "Submitting a revision proposal");
    needWorktree(task);
    const text = readSubmitted(task, file);
    const codeId = codeIdentity(task.worktree);
    const version = (task.revisions?.version ?? 0) + 1;
    const hash = sha256(text + "\n#code:" + codeId);
    task.revisions = { version, hash, file: archive(store, task, `revisions.v${version}.md`, text), codeId, submittedAt: now() };
    transition(s, task, "WAITING_REVISION_APPROVAL", { store });
    checkpointRunDir(store, task);
    store.event("revisions-submitted", { task: task.id, version, hash: shortHash(hash) });
    return { version, hash };
  });
}

// ---- final report and PR creation approval request ------------------------------------------------------
/** What the developer's PR Creation Approval will do, stated plainly in the report: Blueprint's /complete (when it is still to run) AND the push + PR. */
function approvalPlan(store: Store, task: Task, targetSha: string): string[] {
  const cs: CompletionStatus = completionStatus(store, task);
  const out: string[] = [];
  if (task.reconciliations?.length) out.push(`- Build plan: while synchronizing with ${task.targetRef}, ESSPI settled an addition-only conflict in blueprint/build-plan.md by keeping BOTH sides' new entries (${task.reconciliations.flatMap((r) => r.kept).join("; ")}). No ID was renumbered and no entry was changed or removed; the branch was verified again after it.`);
  if (cs.kind === "not-applicable") out.push(`- Blueprint's /complete will NOT run: ${cs.why}.`);
  else if (cs.kind === "valid") {
    const since = task.completion?.finalHead ? git(task.worktree, ["rev-list", "--count", `${task.completion.finalHead}..HEAD`]).out.trim() : "?";
    out.push(`- Blueprint's /complete was already done for this task (${cs.archive}) and is NOT run again. ${since === "0" || since === "?" ? "" : `The branch has ${since} commit(s) since it; the approved spec contract still matches the archive.`}`.trim());
  } else if (cs.kind === "invalid") out.push(`- Blueprint's /complete is BLOCKED and cannot be run by this approval: ${cs.reasons.join("; ")}. Do not approve until this is resolved.`);
  else {
    const spec = readActiveSpec(task.worktree); const kind = specKind(spec);
    const title = task.feature?.title ?? task.title;
    out.push(`- Runs Blueprint's /complete on exactly the code above: its final gates (the Verify command and any configured check, audit or independent review), archives the approved spec under blueprint/history/${kind === "fix" ? "fixes" : "features"}/, ${kind === "fix" ? "(a fix has no build-plan item)" : `checks off the build-plan item "${title}"`}, resets the active spec, and makes ONE work commit (\`${kind === "fix" ? "fix" : "feat"}: ${title}\`).`);
    out.push("- This approval IS Blueprint's commit approval: you will not be asked that question again. If /complete refuses (an open P0/P1 finding, a failed Verify, a required review), nothing is pushed and you are told exactly why.");
    if (namesPrototypes(approvedSections(store, task))) out.push("- The approved spec names the prototypes folder, so /complete may delete it (only deletions under prototypes/ are accepted).");
    out.push("- ESSPI then validates the result itself: one new commit on this head, containing only Blueprint's bookkeeping. Any other change invalidates this approval and asks you again.");
  }
  out.push(`- Then pushes ${task.branch} and opens a PR into ${task.targetRef} (${shortHash(targetSha)}). This is NOT a merge: you merge the PR yourself in ${nounFor(store.read().repo?.provider)}.`);
  return out;
}

export function reportPrepare(store: Store, teamArg: string, args: { title: string; bodyFile: string }): { hash: string; reportFile: string } {
  enforceSpecContract(store, teamArg, "report-prepare");
  const early = store.read();
  const t0 = lookup(store, early, teamArg);
  refuseChild(t0, "Preparing a final report and pull request");
  const meta = early.repo;
  if (!meta) throw new EsspiError("NO_REPO", "Repository is not connected; run setup.");
  fetchRemote(store.ctx.repoRoot, meta.remote); // network outside the state lock

  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    if (task.id !== t0.id) throw new EsspiError("RACE", "Team changed task while preparing the report.");
    mustBeIn(task, ["PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL"], "Preparing the final report");
    needWorktree(task);
    if (!task.verification?.passed) throw new EsspiError("NOT_VERIFIED", "Required verification has not passed for this task.");
    if (!isClean(task.worktree)) throw new EsspiError("DIRTY", "The worktree has uncommitted changes. Commit your progress locally (plain checkpoint commits, as Blueprint's /implement allows) so the exact code version can be reviewed and approved. Do NOT run Blueprint's /complete: it runs only after the developer's PR Creation Approval.");
    const noPreview = previewGate(store, task);
    if (noPreview) throw new EsspiError("PREVIEW_REQUIRED", `PR readiness is blocked: ${noPreview}`);
    const codeId = codeIdentity(task.worktree);
    if (codeId !== task.verification.codeId) throw new EsspiError("STALE_VERIFICATION", "The code changed after verification. Re-run verification.");
    const targetSha = revParse(store.ctx.repoRoot, task.targetRef);
    const head = headSha(task.worktree);
    if (!targetSha) throw new EsspiError("NO_TARGET", `Target ${task.targetRef} does not resolve.`);
    if (!isAncestor(task.worktree, targetSha, head)) {
      throw new EsspiError("NEEDS_SYNC", `The branch does not contain the latest ${task.targetRef} (${shortHash(targetSha)}). Run 'esspi sync team${task.team}' first, then re-verify.`);
    }
    assertRegistrationFreeOnTarget(store, task, "Refusing to prepare the report");
  const forbidden = forbiddenCommitted(task.worktree, task.targetRef);
    if (forbidden.length) throw new EsspiError("RUNTIME_FILES_COMMITTED", `The branch contains ESSPI runtime files that must never be published: ${forbidden.slice(0, 5).join(", ")}${forbidden.length > 5 ? ", ..." : ""}. Remove them from the commit (git rm --cached <file>) and commit again.`);
    const uncovered = uncoveredFiles(task.worktree, task.targetRef);
    const body = readSubmitted(task, args.bodyFile);
    const hash = prHash({ codeId, headSha: head, targetSha, targetRef: task.targetRef, branch: task.branch, title: args.title, body, remoteId: `${meta.host}/${meta.owner}/${meta.repo}`, planHash: task.plan?.hash });
    if (!task.minor) task.minor = { baselineCodeId: codeId, files: [], spentLines: 0 };   // the code the developer is now shown is the baseline minor changes are measured from
    task.clarification = undefined;
    const history = (task.revisionLog ?? []).map((r) => `- #${r.n} ${r.class} (${r.source}) ${r.files.length} file(s), ${r.lines} line(s)${r.feedback ? `: ${r.feedback.split("\n")[0]!.slice(0, 160)}` : ""}`);
    const approvalLines = approvalPlan(store, task, targetSha);
    const lines = [
      `# Final report: ${task.title}`, "", `Task ${task.id} (team ${task.team})`, `Branch: ${task.branch} -> ${task.targetRef} (${shortHash(targetSha)})`,
      `Code version: ${shortHash(codeId)}  Commit: ${shortHash(head)}  Approval version: ${shortHash(hash)}`, "",
      "## PR title", args.title, "", "## PR description", body, "", "## What your approval does", ...approvalLines, "", "## Changed files", ...changedFiles(task.worktree, task.targetRef).map((f) => `- ${f}`), "",
      "## Diff summary", diffStat(task.worktree, task.targetRef) || "(none)", "",
      "## Files NOT covered by verification", ...(uncovered.length ? ["These changed files are excluded from the verified code identity (Blueprint's own bookkeeping, such as spec progress). The published commit contains them; review them yourself:", ...uncovered.map((f) => `- ${f}`)] : ["- none: every changed file is covered by the verified code identity"]), "",
      "## Verification evidence", ...task.verification.checks.map((c) => `- [${c.status}] ${c.required ? "(required) " : ""}${c.name}${c.evidence ? ` — ${c.evidence}` : ""}`),
      task.verification.requiredCount === 0 ? "NOTE: no required checks were recorded for this task." : "",
      "", "## Open findings", ...(task.verification.findings.length ? task.verification.findings.map((f) => `- ${f.severity} ${f.title}${f.files?.length ? ` (${f.files.slice(0, 5).join(", ")})` : ""}${f.detail ? ` — ${f.detail.replace(/\s+/g, " ").slice(0, 400)}` : ""}`) : ["- none"]),
      "", "## Revision history", ...(history.length ? history : ["- none"]),
      "", `Autonomous repair cycles used: ${task.retries}. Developer feedback cycles: ${task.feedbackCycles ?? 0}. Verifications recorded: ${task.verificationLog?.length ?? 1}.`,
      ...(isParent(task) ? ["", "## Collaborative ticket", ...ticketSectionLines(collectTicketReport(store, task))] : []),     // one lifecycle, one PR: the workers' facts, from the engine and Git, are part of what the developer approves
    ];
    const reportFile = archive(store, task, `report.${shortHash(hash)}.md`, lines.join("\n"));
    task.report = { uncovered, file: reportFile, title: args.title, bodyFile: archive(store, task, `pr-body.${shortHash(hash)}.md`, body), codeId, headSha: head, targetSha, targetRef: task.targetRef, hash, preparedAt: now() };
    if (task.state === "PREPARING_FINAL_REPORT") transition(s, task, "WAITING_PR_CREATION_APPROVAL", { store });
    checkpointRunDir(store, task);
    store.event("report-prepared", { task: task.id, hash: shortHash(hash), head: shortHash(head) });
    return { hash, reportFile };
  });
}

// ---- the publishing gate: the only code path that pushes or opens a PR -------------------------------------
export interface PublishResult { pr: { number: number; url: string }; created: boolean; note?: string }

export function publish(store: Store, teamArg: string): PublishResult {
  const id = lookup(store, store.read(), teamArg).id;
  // One publish at a time per task: a second process (a retry after an interruption, a second session) finds the lock held and stops instead of pushing or commenting twice.
  const r = tryLock(store.lockPath(`publish-${id}`), () => publishInner(store, teamArg), { leaseMs: 120_000 });
  if (!r) throw new EsspiError("PUBLISH_BUSY", "Another process is publishing this task right now. Nothing was pushed twice; check 'esspi status' in a moment.");
  return r;
}

function publishInner(store: Store, teamArg: string): PublishResult {
  const s0 = store.read();
  const t0 = lookup(store, s0, teamArg);
  refuseChild(t0, "Creating a pull request");
  const meta = s0.repo;
  const provider = providerOf(meta);
  if (!meta || !provider) throw new EsspiError("NO_PROVIDER", blockedMessage(store, meta) ?? "Remote publishing is blocked for this repository's host. Local work is unaffected.");
  const ref = repoRef(meta);
  if (!ref) throw new EsspiError("NO_REMOTE_REF", "The remote is not a recognised hosted repository URL; cannot publish.");
  if (t0.state !== "PUBLISHING") throw new EsspiError("NOT_APPROVED", `Publishing needs PR Creation Approval first (task is ${t0.state}).`);
  const task = t0;
  needWorktree(task);
  assertRemoteWorkAllowed(store, meta, task);                       // the remote was not re-pointed behind our back, and this task belongs to this repository
  enforceSpecContract(store, teamArg, "publish");
  // Fail closed if the hosting service cannot be verified right now.
  const auth = provider.authStatus(ref.host, ref);
  if (!auth.ok) throw hostingFailure("AUTH", auth, nounFor(meta.provider), "Nothing was pushed and nothing was created; your approval is still valid.");
  const fetched = fetchRemote(store.ctx.repoRoot, meta.remote);
  if (!fetched.ok) throw new EsspiError("OFFLINE", `Cannot verify the latest ${task.targetRef} (${fetched.err}). Publishing is blocked until it can be verified.`);
  assertBaselineReady(store, `publish team ${task.team}`);        // remote publishing needs the verified Blueprint pull-request policy on the baseline (offline = cannot verify)

  const invalidate = (why: string): never => {
    store.mutate((s) => {
      const t = s.tasks[task.id]!;
      t.report = undefined;
      transition(s, t, "PREPARING_FINAL_REPORT", { store });
      store.event("approval-invalidated", { task: t.id, why });
    });
    throw new EsspiError("STALE_APPROVAL", `The approved version is no longer current (${why}). Approval was invalidated; prepare a new report and ask again.`);
  };

  const report = task.report;
  if (!report) return invalidate("no report");
  if (!isClean(task.worktree)) return invalidate("worktree has uncommitted changes");
  // Blueprint's /complete must be done and validated before anything leaves this machine. A task started under the older order has no completion record: its Git evidence decides.
  const cs = completionStatus(store, task);
  if (cs.kind === "none" || cs.kind === "partial") throw new EsspiError("NOT_COMPLETED", `Blueprint's /complete has not finished for this task (${cs.kind === "partial" ? cs.why : "the approved spec is still active"}). Nothing was pushed.`);
  if (cs.kind === "invalid") throw new EsspiError("NOT_COMPLETED", `Blueprint's completion is not consistent with the approved implementation: ${cs.reasons.join("; ")}. Nothing was pushed.`);
  const rec = task.completion;
  if (rec && rec.state !== "validated") throw new EsspiError("NOT_COMPLETED", "Blueprint's /complete has not been validated ('esspi complete-record'). Nothing was pushed.");
  // The approval binds the version the developer REVIEWED (report.headSha / report.codeId). The only difference allowed is exactly the validated completion commit.
  const fresh = rec?.state === "validated" && rec.reportHash === report.hash;
  const codeId = codeIdentity(task.worktree);
  const head = headSha(task.worktree);
  const targetSha = revParse(store.ctx.repoRoot, task.targetRef) ?? "";
  if (codeId !== (fresh ? rec!.finalCodeId : report.codeId)) return invalidate("code changed");
  if (head !== (fresh ? rec!.finalHead : report.headSha)) return invalidate("plan, metadata or head changed");
  const body = readFileSync(report.bodyFile, "utf8");
  const nowHash = prHash({ codeId: report.codeId, headSha: report.headSha, targetSha, targetRef: task.targetRef, branch: task.branch, title: report.title, body, remoteId: `${meta.host}/${meta.owner}/${meta.repo}`, planHash: task.plan?.hash });
  if (nowHash !== report.hash) return invalidate(targetSha !== report.targetSha ? `${task.targetRef} moved` : "plan, metadata or head changed");
  if (!isApproved(store.read(), task, "pr", report.hash, store)) throw new EsspiError("NOT_APPROVED", "No valid PR Creation Approval for this exact version.");

  // Last look at the freshly fetched target: a feature ID or title that another developer (any machine) registered or completed since must never be published as a duplicate.
  assertRegistrationFreeOnTarget(store, task, "Refusing to publish");
  const forbidden = forbiddenCommitted(task.worktree, task.targetRef);
  if (forbidden.length) throw new EsspiError("RUNTIME_FILES_COMMITTED", `Refusing to publish: the branch contains ESSPI runtime files (${forbidden.slice(0, 3).join(", ")}). Nothing was pushed.`);
  const bare = task.branch;
  if (store.config().protectedBranches.includes(bare) || `${meta.remote}/${bare}` === task.targetRef) {
    throw new EsspiError("PROTECTED", `Refusing to push to protected/target branch ${bare}.`);
  }
  // The remote branch was fetched a moment ago. If somebody else pushed to it, that is not ours to overwrite or to guess about; if it already IS this head, there is nothing to push.
  const remoteTip = revParse(store.ctx.repoRoot, `${meta.remote}/${bare}`);
  if (remoteTip && remoteTip !== head && !isAncestor(task.worktree, remoteTip, head)) {
    throw new EsspiError("REMOTE_DIVERGED", `${meta.remote}/${bare} (${shortHash(remoteTip)}) holds commits that this branch (${shortHash(head)}) does not contain: someone else pushed to it. Nothing was pushed and nothing was forced. Look at those commits first (git log ${head.slice(0, 8)}..${remoteTip.slice(0, 8)}); ESSPI will not overwrite them.`);
  }
  if (remoteTip !== head) {
    // One more short look immediately before the irreversible step (the earlier checks ran a few network calls ago). It narrows the window; it cannot close it: nothing makes
    // "check the target, push, open the PR" atomic on a hosting service, which is why the same question is asked again after the PR exists (see below).
    const before = targetLook(store, meta.remote, task.targetRef, report.targetSha);
    if (before.err) throw new EsspiError("OFFLINE", `Cannot re-verify ${task.targetRef} immediately before the push (${before.err}). Nothing was pushed; your approval is still valid. Run publish again.`);
    if (before.moved) { store.event("publish-target-moved", { task: task.id, stage: "before-push", approved: shortHash(report.targetSha), now: shortHash(before.sha) }); return invalidate(`${task.targetRef} moved just before the push; nothing was pushed`); }
    const push = git(task.worktree, ["push", "--set-upstream", meta.remote, `${bare}:${bare}`], 120_000); // never --force; the host refuses a non-fast-forward, so a concurrent push to this branch cannot be overwritten
    if (push.code !== 0) throw new EsspiError("PUSH_FAILED", `Push failed (nothing was force-pushed): ${redact(push.err.trim())}. Fix the cause and run publish again.`);
  } else store.event("publish-push-skipped", { task: task.id, head: shortHash(head) });                 // the exact commit is already on the remote branch

  let pr = task.pr?.number ? { number: task.pr.number, url: task.pr.url ?? "" } : null;
  let created = false;
  if (!pr) {
    const existing = provider.findPrByBranch(ref, bare); // never create a duplicate PR
    if (existing.ok && existing.data) pr = { number: existing.data.number!, url: existing.data.url! };
    else if (!existing.ok) throw hostingFailure("PR_LOOKUP", existing, nounFor(meta.provider), `The branch is pushed and no pull request was created; your approval is still valid. Run publish again once ${nounFor(meta.provider)} answers: it looks for an existing pull request first, so it can never create a second one.`);
  }
  if (!pr) {
    // The branch is already on the remote. If the target moved since the approval, the version the developer approved is no longer what a PR would show: stop before creating it. The pushed
    // branch is harmless (a fast-forward of the same work; a later publish after the sync pushes on top of it) and no pull request exists to be duplicated.
    const beforePr = targetLook(store, meta.remote, task.targetRef, report.targetSha);
    if (beforePr.err) throw new EsspiError("OFFLINE", `The branch is pushed, but ${task.targetRef} could not be re-verified before the pull request (${beforePr.err}). No pull request was created; your approval is still valid. Run publish again: it finds the pushed branch and continues.`);
    if (beforePr.moved) { store.event("publish-target-moved", { task: task.id, stage: "before-pr", approved: shortHash(report.targetSha), now: shortHash(beforePr.sha) }); return invalidate(`${task.targetRef} moved after the push and before the pull request; the branch is pushed, no pull request was created`); }
    const c = provider.createPr(ref, { head: bare, base: task.targetRef.slice(meta.remote.length + 1), title: report.title, body });
    // A failure that says nothing about whether the request arrived (timeout, connection lost, server error) may still have created the pull request. Publishing again is the safe answer:
    // it finds that pull request by its branch before creating anything. A 429 or an auth refusal means it was NOT created.
    if (!c.ok || !c.data) throw hostingFailure("PR_CREATE", c, nounFor(meta.provider), c.kind === "network" || c.kind === undefined
      ? `The branch is pushed. ${nounFor(meta.provider)} did not confirm the pull request, so it MAY exist: check ${nounFor(meta.provider)} for one from ${bare}, and do not create it by hand. Run publish again: it looks the pull request up by its branch first, so it adopts one that exists and never creates a second.`
      : "The branch is pushed and no pull request was created; your approval is still valid. Run publish again.");
    pr = c.data;
    created = true;
  }
  store.mutate((s) => {
    const t = s.tasks[task.id]!;
    t.pr = { ...(t.pr ?? {}), number: pr!.number, url: pr!.url, state: "OPEN", headSha: head, lastCheckedAt: now() };
    if (t.conflictJob?.state === "resolved" && t.conflictJob.newHead && isAncestor(t.worktree, t.conflictJob.newHead, head)) { t.conflictJob.state = "published"; t.conflictJob.published = { at: now(), head }; t.conflictJob.updatedAt = now(); }
    transition(s, t, "PR_CREATED", { store });
    transition(s, t, "WAITING_CI", { store });
    store.event("published", { task: t.id, pr: pr!.number, created });
  });
  // What no check can prevent: the target moving after the last look and while the pull request was being created. It is looked for here, once the PR exists, and recorded so the developer
  // and the monitor handle it through the normal sync flow. The PR stays valid and merging stays a human decision.
  let note: string | undefined;
  try {
    const after = targetLook(store, meta.remote, task.targetRef, report.targetSha);
    if (!after.err && after.moved) {
      note = `${task.targetRef} moved (${shortHash(report.targetSha)} -> ${shortHash(after.sha)}) while the pull request was being published. The pull request exists and nothing was merged; the branch needs a sync at its next safe checkpoint ('esspi sync team${task.team}'), which keeps or invalidates approvals by the usual rules.`;
      store.mutate((s) => {
        const t = s.tasks[task.id]!;
        if (t.sync.targetSha !== after.sha) t.sync = { ...t.sync, state: "STALE", targetSha: after.sha, checkedAt: now(), note: `${task.targetRef} moved while the pull request was being published; sync needed at next safe checkpoint` };
        store.event("publish-target-moved", { task: t.id, stage: "after-pr", approved: shortHash(report.targetSha), now: shortHash(after.sha) });
      });
    }
  } catch { /* informational: the monitor notices a moved target on its own */ }
  try { postPendingComments(store, provider, ref); } catch { /* the comment is a courtesy; the publish already succeeded */ }
  return { pr: pr!, created, note };
}

/** One fetch and one comparison with the target tip the developer approved. `err` set = the target could not be verified (the caller decides; before an irreversible step that is a stop). */
function targetLook(store: Store, remote: string, targetRef: string, approved: string): { sha: string; moved: boolean; err?: string } {
  const f = fetchRemote(store.ctx.repoRoot, remote);
  if (!f.ok) return { sha: "", moved: false, err: f.err };
  const sha = revParse(store.ctx.repoRoot, targetRef) ?? "";
  return { sha, moved: sha !== approved };
}

/** A hosting-service failure as an error the developer can act on: a rate limit says how long to wait (and that nothing was lost); everything else keeps its own code. Never carries a credential. */
function hostingFailure(code: string, r: { detail: string; kind?: string; retryAfterSeconds?: number }, noun: string, tail: string): EsspiError {
  if (r.kind === "rate-limit") {
    const w = r.retryAfterSeconds ? ` Wait about ${r.retryAfterSeconds}s; ESSPI sends no request to ${noun} before then.` : "";
    return new EsspiError("RATE_LIMITED", `${noun} is rate limiting this account (${r.detail.replace(/\.\s*$/, "")}).${w} ${tail}`);
  }
  return new EsspiError(code, `${r.detail.replace(/\.\s*$/, "")}. ${tail}`);
}

// ---- stop / resume / cancel ---------------------------------------------------------------------------
export function stop(store: Store, teamArg: string): Task {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    if (task.state === "PAUSED") return task;
    if (task.completion?.lease) task.completion.lease = undefined;                              // a paused team gives up its completion lease; the next session takes it through complete-begin
    transition(s, task, "PAUSED", { store });
    checkpointRunDir(store, task);                                                              // safe checkpoint
    const here = existsSync(task.worktree);
    store.event("stop", { task: task.id, resumeTo: task.resumeTo, worktreeMissing: !here, clean: here ? isClean(task.worktree) : null, head: here ? shortHash(headSha(task.worktree)) : null });
    return task;
  });
}

export function resume(store: Store, teamArg: string): Task {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    if (task.state !== "PAUSED" && task.state !== "BLOCKED") throw new EsspiError("NOT_PAUSED", `Task is ${task.state}; only PAUSED or BLOCKED tasks can be resumed.`);
    needWorktree(task);
    if (task.ticket?.role === "child") {                                                                 // a ticket worker is un-paused by the engine's own rules, not by a command it can type for itself
      const v = verifyDelegation(store, s, task.id);
      if (!v.ok) throw new EsspiError("DELEGATION_INVALID", `Team ${task.team} has no valid delegation (${v.reason}), so it is not resumed. The ticket lead re-issues authority (esspi ticket activate) or the plan is re-approved.`);
    }
    const to = task.resumeTo ?? "PLANNING";
    if (task.preview?.stoppedBy) task.preview = { ...task.preview, stoppedBy: undefined };   // resuming the team lifts "I stopped the preview myself"
    transition(s, task, to, { store }); // approval gates are re-checked here
    store.event("resume", { task: task.id, to });
    return task;
  });
}

export function cancel(store: Store, teamArg: string): { task: Task; dirty: boolean } {
  const out = store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    transition(s, task, "CANCELLED", { store });
    stopOwnedPreview(task); // stop only the server we started; the worktree and branch are kept
    releaseSlot(s, task);
    checkpointRunDir(store, task);
    const dirty = existsSync(task.worktree) && !isClean(task.worktree);
    store.event("cancel", { task: task.id, dirtyWorktreePreserved: dirty });
    return { task, dirty };
  });
  // Cancelling a ticket lead ends the whole ticket: its delegations ended with the write above, and every worker still running is cancelled too (work and branches are kept).
  if (isParent(out.task)) for (const id of out.task.ticket!.children ?? []) {
    const c = store.read().tasks[id];
    if (c && !isTerminal(c.state)) { try { cancel(store, c.team); } catch (e) { store.event("cancel-child-failed", { task: id, error: (e as Error).message.slice(0, 200) }); } }
  }
  safeReconcile(store);
  return out;
}

// ---- views ---------------------------------------------------------------------------------------------
export function describePending(task: Task): { what: string; how: string[] } | null {
  const t = `team${task.team}`;
  const host = nounFor(task.hosting?.provider);
  const h = (x?: string): string => (x ? shortHash(x) : "?");
  if (task.state === "PLANNING" && task.planFeedback?.startsWith("Fresh Plan Approval needed:")) return { what: `The spec check returned this task to planning (${task.specDrift?.why ?? "the Blueprint spec no longer matched the approved contract"}). If the spec was not meant to change (for example Blueprint's /complete archived it), it can resume without a new Plan Approval`, how: [`esspi spec-recover ${t}`, `esspi spec-check ${t}`] };
  if (task.state === "WAITING_PLAN_APPROVAL") return { what: `Plan v${task.plan?.version} (${h(task.plan?.hash)}) awaits your decision`, how: [`/esspi-ai-dev:coordinator ${t} approve plan`, `/esspi-ai-dev:coordinator ${t} revise plan "<feedback>"`, `/esspi-ai-dev:coordinator ${t} reject plan`] };
  if (task.state === "WAITING_REVISION_APPROVAL") return { what: `${task.revisions?.kind === "conflict" ? "Conflict resolution" : "Revision"} proposal v${task.revisions?.version} (${h(task.revisions?.hash)}) awaits your decision`, how: [`/esspi-ai-dev:coordinator ${t} approve revisions`, `/esspi-ai-dev:coordinator ${t} revise revisions "<feedback>"`, `/esspi-ai-dev:coordinator ${t} reject revisions`] };
  if (task.state === "WAITING_PR_CREATION_APPROVAL" && task.clarification) return { what: `${task.clarification.reason} Nothing was pushed. Tell me what to change, or approve, or cancel the task`, how: [`/esspi-ai-dev:coordinator ${t} revise pr "<what to change>"`, `/esspi-ai-dev:coordinator ${t} approve pr`, `/esspi-ai-dev:coordinator ${t} cancel`] };
  if (task.state === "WAITING_PR_CREATION_APPROVAL") return { what: `PR Creation Approval for version ${h(task.report?.hash)} (${task.plan?.specContract && task.completion?.state !== "validated" ? "runs Blueprint's /complete, then " : ""}push + open PR; NOT merge)${task.report?.uncovered?.length ? `; ${task.report.uncovered.length} changed file(s) are NOT covered by verification: see the report` : ""}`, how: [`/esspi-ai-dev:coordinator ${t} approve pr`, `/esspi-ai-dev:coordinator ${t} revise pr "<feedback>"`, `/esspi-ai-dev:coordinator ${t} reject pr`] };
  if (task.sync.state === "WAITING_CONFLICT_APPROVAL") return { what: `Conflict resolution proposal (${h(task.conflict?.hash)}) awaits your decision`, how: [`/esspi-ai-dev:coordinator ${t} approve conflicts`, `/esspi-ai-dev:coordinator ${t} revise conflicts "<feedback>"`, `/esspi-ai-dev:coordinator ${t} reject conflicts`] };
  if (task.state === "WAITING_HUMAN_MERGE") return { what: `PR ${task.pr?.url ?? ""} is ready for a human to merge in ${host} (ESSPI never merges)`, how: [] };
  return null;
}

/** Machine-readable form of what is waiting for a human decision (used by the benchmark harness and tooling). */
export function pendingKind(task: Task): { type: "plan" | "revisions" | "pr" | "conflicts"; hash?: string } | null {
  if (task.state === "WAITING_PLAN_APPROVAL") return { type: "plan", hash: task.plan?.hash };
  if (task.state === "WAITING_REVISION_APPROVAL") return { type: "revisions", hash: task.revisions?.hash };
  if (task.state === "WAITING_PR_CREATION_APPROVAL") return { type: "pr", hash: task.report?.hash };
  if (task.sync.state === "WAITING_CONFLICT_APPROVAL") return { type: "conflicts", hash: task.conflict?.hash };
  return null;
}

export function logsFor(store: Store, taskId: string, limit = 50): string[] {
  if (!existsSync(store.eventsFile)) return [];
  return readFileSync(store.eventsFile, "utf8").split("\n").filter((l) => l.includes(`"${taskId}"`)).slice(-limit);
}

export const writableNow = (t: Task): boolean => WRITE_STATES.includes(t.state) || t.sync.state === "SYNCING";

// ---- synchronization -----------------------------------------------------------------------------------
const BUSY_STATES: TaskState[] = ["DEVELOPING", "REVISING", "VERIFYING", "ADVANCED_REVIEW", "COMPLETING", "PUBLISHING"];

export interface SyncOutcome { team: string; result: "UP_TO_DATE" | "SYNCED" | "CONFLICT" | "DEFERRED" | "UNKNOWN" | "BLOCKED"; detail: string }

/**
 * Put SYNCING back when a sync check had overwritten it, but ONLY from the developer's own signed Revision Approval: the task is REVISING on a conflict proposal, the latest
 * `revisions` decision is a genuine approve bound to that very proposal's hash, and the target is still the one the proposal was written against. Anything else changes nothing.
 */
function restoreApprovedResolution(store: Store, taskId: string, remote: string): boolean {
  const t0 = store.read().tasks[taskId];
  if (!t0 || t0.state !== "REVISING" || t0.revisions?.kind !== "conflict" || t0.sync.state === "SYNCING") return false;
  fetchRemote(store.ctx.repoRoot, remote);                                                             // best effort: the target is compared as it is NOW (a failed fetch leaves the last known one)
  return store.mutate((s) => {
    const t = s.tasks[taskId];
    const r = t?.revisions;
    if (!t || t.state !== "REVISING" || r?.kind !== "conflict" || !t.conflict || r.hash !== t.conflict.hash) return false;
    if (!isApproved(s, t, "revisions", r.hash, store)) return false;
    const target = revParse(store.ctx.repoRoot, t.targetRef);
    if (!target || target !== t.conflict.targetSha) return false;
    t.sync = { ...t.sync, state: "SYNCING", targetSha: target, headSha: t.conflict.headSha, checkedAt: now(), conflictFiles: t.conflict.files, note: "approved conflict resolution restored from the signed approval (a sync check had overwritten it)" };
    store.event("sync-approval-restored", { task: t.id, hash: shortHash(r.hash) });
    return true;
  });
}

/** Safe local synchronization of one task: merge target into the feature branch at a safe checkpoint. */
export function syncTask(store: Store, teamArg: string): SyncOutcome {
  const s0 = store.read();
  const task = lookup(store, s0, teamArg);
  refuseChild(task, "Syncing with the target branch (a worker is brought up to date with the ticket branch by 'esspi ticket sync-child')");
  const meta = s0.repo;
  if (!meta) throw new EsspiError("NO_REPO", "Repository is not connected.");
  const team = task.team;
  needWorktree(task);
  // An APPROVED conflict resolution is under way (the developer's Revision Approval set SYNCING): a sync check must not touch it. Before this guard, `esspi sync` on the REVISING
  // task overwrote SYNCING with QUEUED (or UP_TO_DATE once the merge was committed), so the Development Agent's merge was refused and `sync-complete` found nothing in progress.
  if (task.sync.state === "SYNCING" || restoreApprovedResolution(store, task.id, meta.remote)) {
    return { team, result: "DEFERRED", detail: "An approved conflict resolution is in progress. Apply it in the task worktree (merge the target, resolve exactly the approved proposal, commit), then run 'esspi sync-complete team" + team + "'. This check did not touch the worktree." };
  }
  const fetched = fetchRemote(store.ctx.repoRoot, meta.remote);
  const mark = (state: Task["sync"]["state"], note?: string, extra: Partial<Task["sync"]> = {}): void => {
    store.mutate((s) => { const t = s.tasks[task.id]!; t.sync = { ...t.sync, state, note, checkedAt: now(), ...extra }; });
  };
  if (!fetched.ok) { mark("UNKNOWN", `fetch failed: ${fetched.err}`); return { team, result: "UNKNOWN", detail: `Cannot fetch ${meta.remote}: ${fetched.err}. Treated as unknown, not clean.` }; }

  const targetSha = revParse(store.ctx.repoRoot, task.targetRef);
  if (!targetSha) { mark("UNKNOWN", "target does not resolve"); return { team, result: "UNKNOWN", detail: `${task.targetRef} does not resolve.` }; }
  const head = headSha(task.worktree);
  if (isAncestor(task.worktree, targetSha, head)) { mark("UP_TO_DATE", undefined, { targetSha, headSha: head }); return { team, result: "UP_TO_DATE", detail: "Branch already contains the latest target." }; }

  // Safe checkpoint: no agent is actively editing/verifying, and the worktree is clean.
  if (BUSY_STATES.includes(task.state)) { mark("QUEUED", `waiting for a safe checkpoint (task is ${task.state})`, { targetSha }); return { team, result: "DEFERRED", detail: `Task is ${task.state}; sync is queued for the next safe checkpoint.` }; }
  if (!isClean(task.worktree)) { mark("BLOCKED", "uncommitted changes in worktree", { targetSha }); return { team, result: "BLOCKED", detail: "Worktree has uncommitted changes. Commit or checkpoint them, then sync again. Nothing was discarded." }; }

  // One implementation for every synchronization (this, the monitor's automatic sync and COMPLETING's precomplete): a clean Git merge, or a merge in which ESSPI itself settled an
  // addition-only build-plan conflict, or a conflict that goes through the existing conflict flow.
  const plan = planMerge(store.ctx.repoRoot, targetSha, head);
  if (plan.status === "unknown") { mark("UNKNOWN", plan.reason, { targetSha }); return { team, result: "UNKNOWN", detail: `Merge simulation unavailable: ${plan.reason}.` }; }
  if (plan.status === "conflict") {
    mark("CONFLICT", `${plan.files.length} conflicted file(s)${plan.why ? ` (${plan.why})` : ""}`, { targetSha, headSha: head, conflictFiles: plan.files });
    const cls = classifyConflict(store, task, plan.files, head, targetSha);
    store.mutate((s) => { const t = s.tasks[task.id]!; ensureJob(t, { targetSha, headSha: head, status: "conflict", files: plan.files, why: plan.why, at: now(), kind: cls.kind, reasons: cls.reasons }, store.config().conflicts.autoMinor); });   // the same ONE job the monitor created, or it is created now
    store.event("sync-conflict", { task: task.id, files: plan.files, why: plan.why });
    const jobNow = store.task(task.id).conflictJob;
    return { team, result: "CONFLICT", detail: `Conflicts in: ${plan.files.join(", ")}${plan.why && plan.files.length === 1 ? ` (${plan.why})` : ""}. This conflict is ${jobNow ? CONFLICT_CLASS_TEXT[conflictClass(jobNow)] : "unclassified: it is treated as needing your decision"}. Propose a resolution with 'conflict-propose'; no files were changed.` };
  }

  const m = applyMerge(store.ctx.repoRoot, task.worktree, plan, task.targetRef);
  if (!m.ok) { mark("UNKNOWN", m.reason, { targetSha }); return { team, result: "UNKNOWN", detail: `Merge did not complete: ${m.reason}. Nothing was changed.` }; }
  const newHead = m.newHead;
  const reconciledNote = plan.status === "reconciled" ? `blueprint/build-plan.md reconciled (addition-only): kept ${plan.kept.join(", ")}` : "";
  let kept = { ok: false, why: "" } as VerificationReuse;                                  // assigned inside the state callback below (a plain annotation would be narrowed to "not reusable")
  store.mutate((s) => {
    const t = s.tasks[task.id]!;
    const touched = changedFiles(t.worktree, `${head}`);
    const planHit = (t.plan?.files ?? []).filter((f) => touched.includes(f));
    const postReport = ["PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "PUBLISHING"].includes(t.state);
    // A verification survives ONLY when what arrived from the target is recognized bookkeeping (see reusableVerification); the report and the approval never do.
    kept = postReport && t.verification ? reusableVerification(store, t, head, newHead) : { ok: false, why: "" };
    if (plan.status === "reconciled") (t.reconciliations ??= []).push({ at: now(), via: "sync", kept: plan.kept, head: newHead, target: targetSha });
    t.report = undefined; // any change to head/target invalidates publishing approval
    if (kept.ok) {
      t.sync = { state: "UP_TO_DATE", targetSha, headSha: newHead, checkedAt: now(), note: `synced cleanly; the verification was kept (only Blueprint bookkeeping changed: ${kept.files.slice(0, 3).join(", ")}${kept.files.length > 3 ? ", ..." : ""}); a new report and PR Creation Approval are required${reconciledNote ? `; ${reconciledNote}` : ""}` };
      t.verification = kept.entry;
      if (t.state !== "PREPARING_FINAL_REPORT") transition(s, t, "PREPARING_FINAL_REPORT", { store });
      store.event("verification-kept", { task: t.id, via: "sync", files: kept.files, n: kept.n });
    } else {
      t.sync = { state: "VERIFYING", targetSha, headSha: newHead, checkedAt: now(), note: `synced cleanly; re-verification required${reconciledNote ? `; ${reconciledNote}` : ""}` };
      if (t.verification) t.verification = undefined;
      if (postReport) transition(s, t, "VERIFYING", { store });
      else if (planHit.length && (t.state === "WAITING_PLAN_APPROVAL")) { transition(s, t, "PLANNING", { store }); t.planFeedback = `Target changed files in your plan (${planHit.join(", ")}); replan.`; }
    }
    store.event("sync-merged", { task: t.id, newHead: shortHash(newHead), target: shortHash(targetSha), reconciled: plan.status === "reconciled" ? plan.kept : undefined });
  });
  const base = `Merged ${task.targetRef} (${shortHash(targetSha)}) into ${task.branch}.${reconciledNote ? ` ${reconciledNote}; no ID was changed.` : ""}`;
  return { team, result: "SYNCED", detail: kept.ok
    ? `${base} Only Blueprint bookkeeping changed (${kept.files.join(", ")}), so the independent verification of this exact code was KEPT. Publishing approval was invalidated: prepare a new report (esspi report-prepare) and the developer's PR Creation Approval is needed again.`
    : `${base} Re-verification is required and publishing approval was invalidated.` };
}

export function conflictPropose(store: Store, teamArg: string, file: string): { hash: string } {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    needWorktree(task);
    if (task.sync.state !== "CONFLICT") throw new EsspiError("NO_CONFLICT", `No open conflict for team ${task.team} (sync: ${task.sync.state}).`);
    const text = readSubmitted(task, file);
    const targetSha = task.sync.targetSha ?? "";
    const head = task.sync.headSha ?? headSha(task.worktree);
    const hash = sha256(text + `\n#target:${targetSha}\n#head:${head}`);
    const version = (task.conflict?.version ?? 0) + 1;
    task.conflict = { version, hash, file: archive(store, task, `conflict.v${version}.md`, text), targetSha, headSha: head, files: task.sync.conflictFiles ?? [], submittedAt: now() };
    task.sync.state = "WAITING_CONFLICT_APPROVAL";
    // A conflict resolution is decided as a REVISION proposal (no separate approval type). Where the task state cannot take a proposal (no code yet),
    // the older sync-only decision remains as a fallback.
    if (task.state !== "PROPOSING_REVISIONS" && canTransition(task.state, "PROPOSING_REVISIONS")) transition(s, task, "PROPOSING_REVISIONS", { store });
    if (task.state === "PROPOSING_REVISIONS") {
      task.revisions = { version: (task.revisions?.version ?? 0) + 1, hash, file: task.conflict.file, codeId: codeIdentity(task.worktree), submittedAt: now(), kind: "conflict" };
      transition(s, task, "WAITING_REVISION_APPROVAL", { store });
    }
    const job = task.conflictJob;
    if (job && job.key === jobKey(task.id, head, targetSha) && !["resolved", "published", "superseded"].includes(job.state)) { job.state = "proposed"; job.lease = undefined; job.updatedAt = now(); }   // the decision is the developer's now; nobody works on it meanwhile
    store.event("conflict-proposed", { task: task.id, hash: shortHash(hash), viaRevisions: task.state === "WAITING_REVISION_APPROVAL" });
    return { hash };
  });
}

/** After an approved resolution was applied by the Development Agent: verify it and require re-verification. */
export function syncComplete(store: Store, teamArg: string): SyncOutcome {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    needWorktree(task);
    if (task.sync.state !== "SYNCING") throw new EsspiError("NOT_SYNCING", "No approved conflict resolution is in progress.");
    const target = revParse(store.ctx.repoRoot, task.targetRef);
    if (!target || target !== task.conflict?.targetSha) {
      task.sync = { ...task.sync, state: "STALE", note: "target moved during resolution; approval no longer applies" };
      task.conflict = undefined;
      supersedeJob(task, "the target moved after the resolution was approved");
      return { team: task.team, result: "BLOCKED" as const, detail: "The target branch moved after the resolution was approved. Sync again and get a fresh proposal approved." };
    }
    const head = headSha(task.worktree);
    if (!isClean(task.worktree)) throw new EsspiError("DIRTY", "Commit the resolution first.");
    if (!isAncestor(task.worktree, target, head)) throw new EsspiError("NOT_MERGED", `The branch does not yet contain ${task.targetRef}; finish the merge.`);
    if (hasConflictMarkers(task.worktree)) throw new EsspiError("MARKERS", "Conflict markers are still present in the code.");
    task.sync = { state: "VERIFYING", targetSha: target, headSha: head, checkedAt: now(), note: "resolution applied; re-verification required" };
    markResolvedByApproval(task, head);
    task.report = undefined;
    task.verification = undefined;
    if (task.state === "REVISING" && task.revisions?.kind === "conflict") {
      (task.revisionLog ??= []).push({ n: task.revisionLog.length + 1, at: now(), source: "conflict", class: "conflict", baseCodeId: task.revisions.codeId, codeId: codeIdentity(task.worktree), files: task.conflict?.files ?? [], lines: 0 });
      transition(s, task, "VERIFYING", { store }); store.event("sync-resolved", { task: task.id, head: shortHash(head) }); return { team: task.team, result: "SYNCED" as const, detail: "Resolution applied. Independent re-verification is now required." }; }
    const post: TaskState[] = ["PREPARING_FINAL_REPORT", "WAITING_PR_CREATION_APPROVAL", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "PUBLISHING"];
    if (post.includes(task.state)) transition(s, task, "VERIFYING", { store });
    else if ((task.state === "PAUSED" || task.state === "BLOCKED") && task.resumeTo && post.includes(task.resumeTo)) task.resumeTo = "VERIFYING";
    store.event("sync-resolved", { task: task.id, head: shortHash(head) });
    return { team: task.team, result: "SYNCED" as const, detail: "Resolution verified structurally. Independent re-verification is now required." };
  });
}

/** Send CI failures or PR review feedback back into the approved revision loop. Never pushes anything. */
export function requestChanges(store: Store, teamArg: string, reason: string): Task {
  return store.mutate((s) => {
    const task = lookup(store, s, teamArg);
    if (!reason.trim()) throw new EsspiError("NO_REASON", "Say what needs to change (CI failure, review comment).");
    mustBeIn(task, ["WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE"], "Requesting changes on a published PR");
    task.revisionFeedback = reason;
    task.report = undefined; // the published version is no longer the candidate
    transition(s, task, "PROPOSING_REVISIONS", { store });
    store.event("request-changes", { task: task.id, reason });
    return task;
  });
}

/** Safe cleanup after merge/cancel: removes the worktree only if it is clean (never forces). Branches are kept. */
export function cleanup(store: Store, taskId: string): { removed: boolean; detail: string } {
  const s = store.read();
  const task = s.tasks[taskId] ?? Object.values(s.tasks).filter((t) => `team${t.team}` === taskId || t.team === teamKey(taskId)).pop();
  if (!task) throw new EsspiError("NO_TASK", `Unknown task ${taskId}.`);
  if (!isTerminal(task.state)) throw new EsspiError("NOT_FINISHED", `Task is ${task.state}; only COMPLETED or CANCELLED tasks can be cleaned up.`);
  if (!existsSync(task.worktree)) return { removed: false, detail: "Worktree is already gone." };
  if (!isClean(task.worktree)) return { removed: false, detail: `Worktree has uncommitted changes; kept untouched at ${task.worktree}. Nothing was discarded.` };
  writeOutcome(store.ctx.stateDir, task);                                             // agents / tokens / final facts first: removing the worktree removes the monitor view
  let archived: ReturnType<typeof archiveRunDir> = null;
  try { archived = archiveRunDir(store, task); } catch { /* best effort */ }          // preserve runtime files BEFORE the worktree goes away
  store.mutate((st) => { const t = st.tasks[task.id]; if (t) stopOwnedPreview(t); }); // owned server first, then the worktree
  const r = git(store.ctx.repoRoot, ["worktree", "remove", task.worktree]); // no --force
  if (r.code !== 0) return { removed: false, detail: `Could not remove the worktree safely: ${r.err.trim()}` };
  store.event("cleanup", { task: task.id });
  removeView(store.ctx.stateDir, task);                                              // the live monitor's files for this task go with its worktree
  safeReconcile(store);
  return { removed: true, detail: `Removed worktree ${task.worktree}. Branch ${task.branch} and any remote branch were left alone.${archived ? ` Run files (${archived.files}) were first saved to ${archived.dest}.` : ""}` };
}

export function pathsOf(task: Task): { worktree: string; branch: string; runDir: string } {
  return { worktree: task.worktree, branch: task.branch, runDir: task.runDir };
}

export { basename, gitOk };

export { archiveRunDir, prepareRunDir };
