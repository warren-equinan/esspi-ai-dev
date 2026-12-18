// The `esspi` command: thin dispatcher over the coordinator. Deterministic; no model calls.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { authorizeCli } from "./callerauth.ts";
import { dirname, join } from "node:path";
import { isInside, realish } from "./paths.ts";
import {
  providerOf, repoRef,
  activateQueued, advance, cancel, cleanup, specCheck, specRecover, conflictPropose, pendingKind, requestChanges, connectRepo, describePending, logsFor, openStore, planSubmit, publish, reportPrepare,
  feedbackRoute, readTaskFile, resume, revisionsSubmit, startTeam, stop, syncComplete, syncTask, verifyRecord,
} from "./coordinator.ts";
import { beginCompletion, completeFail, completePrecheck, completionStatusText, LEASE_MINUTES, recordCompletion } from "./completion.ts";
import { completeRepair } from "./repair.ts";
import { depsCheck, depsPrepare } from "./deps.ts";
import { activateTicket, handoffChild, integrateChild, integrateRelay, memberRelay, startTicket, syncChild, ticketCapacity, ticketStatusText } from "./ticket.ts";
import { capacityText } from "./ticketcapacity.ts";
import { cleanupPass, cleanupText } from "./ticketcleanup.ts";
import { confirmClose, issueCloseSpec, reportClose } from "./launchclose.ts";
import { autoAfterHandoff } from "./ticketauto.ts";
import { AWAITING_DETAILED, awaitingApproval } from "./awaiting.ts";
import { nativeReport, nativeText, recordAttestation, validateNote } from "./native.ts";
import { pluginRootOf } from "./capability.ts";
import { migrateBeta14Tickets } from "./compat.ts";
import { launchTicket, issueSpec, reportLaunch } from "./launch.ts";
import { ensureWatcher, monitorStatus, runWatcher, stopWatcher } from "./watcher.ts";
import { formatNotes, markDelivered, unseenFor } from "./notify.ts";
import { EsspiError, redact, shortHash } from "./util.ts";
import { tick } from "./monitor.ts";
import { disable as wsDisable, enable as wsEnable, openText, setHidden, statusText as wsStatus, syncText } from "./workspace.ts";
import { computeMetrics, formatMetrics } from "./metrics.ts";
import { computeTicketMetrics, formatTicketMetrics, ticketLeads } from "./ticketmetrics.ts";
import { ticketReportText } from "./ticketreport.ts";
import { consumeAuthorization, consumeAuthorizationPreferring } from "./authorize.ts";
import { assessLauncher, formatLauncher, launcherApplyText, setLauncherDeclined } from "./launchersetup.ts";
import { PERMISSIONS_NOTES, recommendedPermissions } from "./permissions.ts";
import { executableWarnings } from "./integrity.ts";
import { formatRecover, recoverTask, worktreeHealth } from "./recover.ts";
import { previewStatus, startAutoPreview, startPreview, stopPreview, tailLog } from "./preview.ts";
import { teamKey, TERMINAL_STATES, type Task, type TaskState } from "./types.ts";
import { discover, formatReport } from "../scripts/setup-project.ts";
import { checkBaseline } from "./blueprint.ts";
import { applyLanding, finishSetup, formatLanding, formatSetupPlan, planLanding, planSetup, prepareSetup, recordVerifyException, setupBlockers, setupReady, setupWaiting } from "./setup-landing.ts";
import { cleanupSetup } from "./setup-cleanup.ts";
import { detectConfigOf, detectHosting, blockedMessage, driftMessage, describeIdentity, identityOfMeta, selectedRemote } from "./hosting.ts";
import { nounFor } from "./provider.ts";
import { prCell, prReportLine } from "./display.ts";
import { credentialsPath, resolveCredential, assessFileSafety } from "./credentials.ts";
import { lstatSync } from "node:fs";
import { historyCommand, resolveTaskRef } from "./history.ts";
import { abortJob, beginJob, failJob, finishJob, jobLine, jobStatusText, postPendingComments } from "./conflictjob.ts";
import { dispatchHeadless, hookCanary, preflight, runJob } from "./conflictrun.ts";
import type { Store } from "./state.ts";
import { settlePending } from "./hooks.ts";                                                 // also registers the step that applies a proven developer message (claims.ts)
import { claimNotice, claimsReport, settleClaims } from "./claims.ts";
import { trustedTranscriptRoots } from "./provenance.ts";
import { messagingPossible } from "./native.ts";
import "./livemon.ts";                                                                // registers the projection that keeps the live monitor's stage file current after every state change
import { applyStatusline, disableStatusline, formatStatuslinePlan, planStatusline, setMonitorMode, setupStatusline, statuslineStatus } from "./statusline-setup.ts";


function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, v && !v.startsWith("--") ? 2 : 1);
  return v && !v.startsWith("--") ? v : "true";
}
/** A switch: removes ONLY the switch itself and never the word after it (the shell guard reads that word as a positional argument, and the two must agree on what the command is). */
const has = (args: string[], name: string): boolean => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };

function table(rows: string[][]): string {
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((c, i) => (c ?? "").padEnd(w[i]!)).join("  ").trimEnd()).join("\n");
}

function scopeTasks(store: Store, scope: string): Task[] {
  const s = store.read();
  const byId = resolveTaskRef(s, scope);                                           // a task id (or an unambiguous prefix) names that one task, finished or not
  if (byId) return [byId];
  const all = Object.values(s.tasks).filter((t) => !(TERMINAL_STATES as readonly string[]).includes(t.state) || scope === "history");
  if (scope === "all" || scope === "history") return all;
  const team = teamKey(scope);
  return all.filter((t) => t.team === team);
}

/** One task for `logs` and `report`: an id; `history` = the most recently updated task (it used to return the OLDEST); a team = its active task, else its latest one. */
function pickTask(store: Store, scope: string): Task | undefined {
  const s = store.read();
  const latest = (ts: Task[]): Task | undefined => [...ts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const byId = resolveTaskRef(s, scope); if (byId) return byId;
  if (scope === "history") return latest(Object.values(s.tasks));
  const open = scopeTasks(store, scope)[0]; if (open) return open;
  const team = teamKey(scope);
  if (/^\d+$/.test(team)) { const last = s.teams[team]?.lastTaskId ? s.tasks[s.teams[team]!.lastTaskId!] : undefined; return last ?? latest(Object.values(s.tasks).filter((t) => t.team === team)); }
  return scope === "all" ? latest(Object.values(s.tasks)) : undefined;
}

function previewCell(t: Task): string {
  const p = t.preview;
  if (!p || p.state === "NOT_STARTED") return "NOT_STARTED";
  return `${p.state}${p.state === "READY" && p.url ? ` ${p.url}${p.mode === "live" ? " (LIVE, unverified)" : ""}` : ""}`;
}

function statusText(store: Store, scope: string): string {
  const tasks = scopeTasks(store, scope);
  const s = store.read();
  if (!tasks.length) return `No active tasks for ${scope}. Start one with: /esspi-ai-dev:team <n> "<what to build>"`;
  const rows = [["TEAM", "TASK", "STATE", "SYNC", "PR", "PREVIEW", "TITLE"]];
  for (const t of tasks) {
    rows.push([`team${t.team}`, t.id, t.state, t.sync.state, prCell(t), previewCell(t), t.title]);
  }
  const out = [table(rows)];
  for (const t of tasks) {
    const p = describePending(t);
    const aw = awaitingApproval(t);                                               // Beta.15: one wording for every developer approval (awaiting.ts); only THIS team is affected
    if (aw) { const cn = claimNotice(s, t.id); out.push(`\nteam${t.team} ${AWAITING_DETAILED}: ${aw.label}${cn.verifying ? " (your message is being verified: run esspi settle)" : ""}. ${aw.reason}.\n  Type: ${aw.command}${cn.problem ? `\n  Your last message was NOT verified: ${cn.problem}. Type it again.` : ""}`); }
    else if (p) out.push(`\nteam${t.team} is waiting: ${p.what}`);
    if (t.state === "QUEUED") out.push(`\nteam${t.team} is queued: ${t.sync.note ?? "waiting for another team's merge"}`);
    if (t.blockedReason) out.push(`team${t.team} ${t.state}: ${t.blockedReason}`);
    if (t.pr?.lastError) out.push(`team${t.team} ${nounFor(s.repo?.provider)} status is UNKNOWN (${t.pr.lastError}); publishing is blocked until it can be verified.`);
    const jl = jobLine(t); if (jl && !["published", "superseded"].includes(t.conflictJob!.state)) out.push(`team${t.team} ${jl}`);
  }
  for (const t of tasks) if (t.state !== "QUEUED" && !existsSync(t.worktree)) out.push(`\nteam${t.team} WORKTREE MISSING (${t.worktree}). Committed work is safe on ${t.branch}. Run from the main checkout: esspi recover team${t.team} --dry-run`);
  out.push(`\n${monitorStatus(store).line} (last poll: ${s.monitor.lastTickAt ?? "never"})`);
  if (s.repo) {                                                                    // local refs only (no network): says whether new teams could start and where a pending setup PR stands
    const b = checkBaseline(store, { fetch: false });
    out.push(b.ok ? `Blueprint landing: READY on ${b.ref} (${b.sha.slice(0, 8)}, Blueprint ${b.version}, git.landing pull-request).`
      : `Blueprint landing: NOT READY on ${b.ref}: ${b.problems[0] ?? "unknown"}. New teams cannot start; run /esspi-ai-dev:setup.${s.setup?.pr ? ` Setup PR #${s.setup.pr.number}: ${s.setup.pr.url} (merge it in ${nounFor(s.repo?.provider)}, then fetch).` : ""}`);
  }
  const notes = unseenFor(s, "main");
  if (notes.length) { out.push(`\nSince you last looked:\n${formatNotes(notes)}`); store.mutate((st) => markDelivered(st, "main", notes.map((n) => n.id))); }
  return out.join("\n");
}

/**
 * `esspi report teamN --final`: the CURRENT final report of one team's task, read-only. It is the report the developer reviews before PR Creation Approval (evidence, findings with their
 * details, what the approval does), printed from the file the engine wrote, redacted. It never prints state files, never reads another team's report (the shell guard also refuses it for a
 * task-bound session), and says plainly when no current report exists instead of showing an older one.
 */
function finalReportText(store: Store, scope: string): string {
  if (!/^(team)?\d+$/i.test(scope) && !resolveTaskRef(store.read(), scope)) throw new EsspiError("BAD_ARGS", "Usage: esspi report team<N> --final   (one team's current final report; 'all' and 'history' are not accepted here)");
  const t = pickTask(store, scope);
  if (!t) return `No task found for ${scope}.`;
  const head = `Team ${t.team} (${t.id}) is ${t.state}.`;
  if (!t.report) return `${head} It has no CURRENT final report: none was prepared yet, or the approved version was invalidated (new code, a moved target, a revision). 'esspi report-prepare' creates one after verification passed.`;
  const dir = join(store.ctx.stateDir, "tasks", t.id);
  const file = realish(t.report.file);
  if (!isInside(file, realish(dir)) || !existsSync(file)) return `${head} Its final report file is missing or not where ESSPI wrote it; run 'esspi status team${t.team}' and prepare the report again.`;
  return [`${head} Final report, approval version ${shortHash(t.report.hash)} (prepared ${t.report.preparedAt}).`, "", redact(readFileSync(file, "utf8"))].join("\n");
}

function reportText(store: Store, scope: string): string {
  let tasks = scopeTasks(store, scope);
  if (!tasks.length) { const last = /^(team)?\d+$/i.test(scope) ? pickTask(store, scope) : undefined; if (last) tasks = [last]; }   // a team with no active task shows its latest one
  if (!tasks.length) return "No active task.";
  return tasks.map((t) => [
    `Task ${t.id} — team ${t.team}: ${t.title}`, `  state: ${t.state}  sync: ${t.sync.state}  retries: ${t.retries}`,
    `  branch: ${t.branch} -> ${t.targetRef}`, `  worktree: ${t.worktree}`,
    t.plan ? `  plan: v${t.plan.version} (${shortHash(t.plan.hash)})` : "  plan: none",
    t.verification ? `  verification: ${t.verification.passed ? "PASSED" : "NOT PASSED"} (${t.verification.requiredCount} required checks, ${t.verification.findings.length} findings) at code ${shortHash(t.verification.codeId)}` : "  verification: none",
    t.report ? `  report: ${t.report.file}` : "  report: none",
    prReportLine(t),
  ].join("\n")).join("\n\n");
}

/**
 * Fail closed when ESSPI's state looks MISSING while team worktrees exist (deleted or hidden state, for example by a restricted environment that shows an EMPTY folder).
 * Starting from an empty state could create duplicate teams or lose approvals.
 */
export function assertStatePresent(store: Store): void {
  if (process.env.ESSPI_ALLOW_EMPTY_STATE === "1" || existsSync(store.stateFile)) return;
  const names = existsSync(store.ctx.worktreesDir) ? readdirSync(store.ctx.worktreesDir).filter((n) => /^team\d+-/.test(n)) : [];
  if (!names.length) return;
  throw new EsspiError("STATE_MISSING", `ESSPI's state for this repository is missing or hidden, but team worktrees exist (${names.join(", ")}). Most likely the state folder was deleted or moved, or 'esspi' is running inside a restricted environment that hides it (for example, your own Claude Code sandbox: exclude 'esspi *' there) (${store.ctx.stateDir}). Refusing to continue: working from an empty state could create duplicate teams or lose approvals.`);
}

const STATE_FREE_VERBS = new Set(["help", "workflow-text", "setup-check", "setup-landing", "setup-prepare", "setup-finish", "setup-exception", "setup-cleanup", "statusline", "paths", "credentials", "permissions", "sandbox-check", "sandbox"]);   // the last two only print the "removed" message

export function main(argv: string[]): number {
  const args = [...argv];
  const verb = args.shift() ?? "help";
  const json = has(args, "--json");
  const print = (s: string): void => console.log(redact(s));
  try {
    // `coordinator <scope> <verb> ...` is the form used by the slash command; normalize it.
    if (verb === "coordinator") {
      const scope = args.shift() ?? "";
      const v = args.shift() ?? "status";
      if (scope === "workspace") return main(["workspace", v, ...args]);
      if (["approve", "revise", "reject"].includes(v)) {
        print("Approvals are recorded only from a message you type yourself (the approvals hook). Type it as your own message, for example:\n  /esspi-ai-dev:coordinator " + scope + " " + v + " plan");
        return 0;
      }
      if (v === "preview") { const sv = args[0] === "status" || args[0] === "stop" ? args.shift()! : "start"; return main(["preview", sv, scope, ...args]); }
      if (v === "pr") return main(["pr-status", scope, ...args.slice(args[0] === "status" ? 1 : 0)]);
      if (v === "conflicts" && scope !== "all") return main(["conflicts", scope, ...args]);
      return main([v, scope, ...args]);
    }
    if (verb === "help") {
      print("esspi: start <n> <title> [--feature <build-plan number|title>] [--jira KEY] [--after <team>] | history [terms] [--team N] [--ticket KEY] [--status S] [--local|--shared] [--limit N] | history <task id> | history context teamN [--files a,b] | paths | credentials check | metrics [teamN] | preview <start|status|stop> | workspace <...> | activate | status [all|teamN] | ticket <start|activate|handoff|integrate|sync-child|launch|resume|status|messaging|messaging-record [--note TEXT]|migrate-beta15> | workflow-text <team|ticket|ticket-worker> | pending | logs <teamN|task id> | report <teamN|task id> [--final] | stop|resume|cancel teamN | sync [all|teamN] | conflicts [all] | pr-status teamN | monitor [status|start|stop] | conflict-job [status|begin|finish|fail|abort|run|doctor|dispatch|comment] | settle | provenance-check | setup-check [--apply] [--without-launcher|--with-launcher] | setup-prepare | setup-finish | setup-cleanup | setup-landing [plan|apply]\nAgent-only: conflict-job begin|finish|fail, setup-exception <reason>, plan-submit, verify-record, revisions-submit, report-prepare, complete-begin, complete-precheck, complete-repair (--plan | --resume), deps-check, deps-prepare,complete-status, complete-record, complete-fail, advance,feedback-route, publish, conflict-propose, sync-complete");
      return 0;
    }
    const store = openStore(process.cwd());
    // Beta.16: a message the developer typed is proven when ESSPI next runs (claims.ts). Before ANY command acts, apply the messages whose proof has arrived, so the decision the developer
    // just typed is already in effect (and printed, on the error stream so a command's own output stays parseable). Waits a few seconds only when a message is waiting.
    if (verb !== "settle") for (const n of settlePending(store, { waitMs: 6000 })) console.error(redact(n));
    if (!STATE_FREE_VERBS.has(verb)) assertStatePresent(store);
    if (!STATE_FREE_VERBS.has(verb)) authorizeCli(store, verb, args);                  // the engine judges its own caller (Phase 9): the shell guard is the first line, never the only one
    const hostNoun = (): string => { try { return nounFor(store.read().repo?.provider); } catch { return "the Git host"; } };

    switch (verb) {
      case "setup-check": {
        const apply = has(args, "--apply");
        const noLauncher = has(args, "--without-launcher"), yesLauncher = has(args, "--with-launcher");
        if (noLauncher && yesLauncher) throw new EsspiError("BAD_ARGS", "esspi setup-check: use either --without-launcher or --with-launcher, not both");
        if (noLauncher || yesLauncher) { authorizeCli(store, "setup-launcher-choice", []); setLauncherDeclined(noLauncher); }                       // the developer's choice about the ESSPI Launcher, kept in ESSPI's own state (never a VS Code or Claude Code setting)
        let usedFlags: string[] = [];
        if (apply) {
          usedFlags = consumeAuthorizationPreferring(store, "setup-apply", "*", [], (f) => f.some((x) => x.startsWith("hash:")));     // ONE typed request; the one that names a proposal wins, so the launcher approval is not wasted on a plain one
          if (args.includes("--enable-workspace")) consumeAuthorization(store, "workspace", "enable", []);
        }
        const cleaned = cleanupSetup(store);                        // a merged setup PR is confirmed with the Git host, then ESSPI's own setup worktree/branch are removed
        const plan = planSetup(store);                              // read-only: fetches the remote, judges the COMMITTED target (never the working tree)
        const report = discover(store.ctx, { assessment: plan.built.a, detect: detectConfigOf(store), configFile: store.configFile, remote: selectedRemote(store, flag(args, "--remote")) ?? undefined });
        report.blockers.push(...setupBlockers(plan));
        const waiting = setupWaiting(plan);                         // a normal waiting state (approval, merge, work in progress) is reported as WAITING, never as a blocker
        const monitorPlan = planStatusline(store.ctx.repoRoot);                       // read-only: the live monitor's proposal (only the user-level statusLine entry)
        const launcher = assessLauncher(store.ctx.repoRoot);                          // read-only: what is bundled, what VS Code reports installed, whether the launcher is running here. Never throws, never installs.
        const launcherText = formatLauncher(launcher, plan.built.id, { repoNeedsApproval: plan.state === "awaiting-approval" || plan.optional.length > 0 }).join("\n");
        print(json ? JSON.stringify({ ...report, ready: setupReady(plan) && !report.blockers.length, waiting, setup: { state: plan.state, id: plan.built.id, items: plan.built.a?.items ?? [], scope: plan.built.scope, steps: plan.steps, blockers: plan.built.blockers }, cleanup: cleaned, monitor: monitorPlan, launcher: { action: launcher.action, reason: launcher.reason, bundled: launcher.bundle ? { version: launcher.bundle.version, sha256: launcher.bundle.sha256 } : null, installed: launcher.installed, host: launcher.code ? { path: launcher.code.path, kind: launcher.code.kind } : null, connection: launcher.connection, activation: launcher.activation, manual: launcher.manual } }, null, 2)
          : `${formatReport(report)}\n\n${cleaned.action === "cleaned" || cleaned.action === "kept" && cleaned.detail.includes("merged") ? `${cleaned.detail}\n\n` : ""}${formatSetupPlan(plan)}\n\n${launcherText}${waiting ? `\n\nWAITING (this is not an error): ${waiting.message}. An exit code of 0 only means no problem was found; readiness is the state line above.` : ""}\n\n${formatStatuslinePlan(monitorPlan)}`);
        if (apply) {
          const driftNote = driftMessage(store.read().repo);                                 // revalidating a moved remote is exactly what apply does, so that one note is not a reason to stop
          if (report.blockers.some((b) => b !== driftNote)) { print("\nNot saving: blockers must be resolved first."); return 2; }
          if (waiting) { print(`\nNot saving yet: ${waiting.message}. Nothing is wrong. Exit code 5 means "not saved yet, still waiting"; run this again once that is done.`); return 5; }
          const wantWs = has(args, "--enable-workspace");
          const before = store.read().repo;
          const meta = connectRepo(store, { remote: flag(args, "--remote"), target: flag(args, "--target"), revalidate: true });
          if (before && describeIdentity(identityOfMeta(before)) !== describeIdentity(identityOfMeta(meta))) print(`\nRevalidated and switched: ${describeIdentity(identityOfMeta(before))} -> ${describeIdentity(identityOfMeta(meta))}. Tasks and pull requests that already exist keep belonging to the repository they were created for; they are still read from there. New teams and publishing now use the new repository.`);
          if (wantWs) print(wsEnable(store));
          store.mutate((s) => { if (s.repo) s.repo.validatedAt = new Date().toISOString(); });
          print(`\nSaved non-secret repository metadata (${meta.provider}, target ${meta.targetRef}). No remote changes were made.`);
          try { print(`\n${setupStatusline(store.ctx.repoRoot)}`); } catch (e) { print(`\nLive workflow monitor not enabled: ${(e as Error).message}`); }    // covered by the same typed setup request; never blocks setup
          // The launcher: installed only when the request that was just used NAMED this exact package (its id carries the version and checksum). No pull request, no commit, nothing outside VS Code's own extension folder.
          const launcherNote = launcherApplyText(store.ctx.repoRoot, launcher, { id: plan.built.id, repoId: plan.built.repoId }, usedFlags);
          if (launcherNote) print(`\n${launcherNote}`);
        }
        return report.blockers.length ? 2 : 0;
      }
      case "setup-prepare": {
        const r = prepareSetup(store, "full");
        print(json ? JSON.stringify(r, null, 2) : [`Setup ${r.resumed ? "resumed" : "prepared"} in ${r.worktree} (branch ${r.branch}, from the committed target ${r.baseSha.slice(0, 8)}). Approved scope ${r.id}.`, ...(r.launcher ? ["", r.launcher] : []), "", r.done ? "No agent steps are needed: run  esspi setup-finish" : r.brief].join("\n"));
        return 0;
      }
      case "setup-finish": {
        const r = finishSetup(store);
        print(r.already ? `Setup PR #${r.pr.number} is already open: ${r.pr.url}. Merge it in ${hostNoun()}; ESSPI removes its setup worktree and branch after ${hostNoun()} confirms the merge.`
          : [`Setup branch ${r.branch} pushed${r.rebased ? " (rebased onto the moved target first)" : ""}. ${r.created ? "Opened" : "Found"} setup PR #${r.pr.number}: ${r.pr.url}`, `Changed: ${r.changed.join(", ")}`, ...(r.warnings.length ? ["Warnings (not blocking):", ...r.warnings.map((w) => `  - ${w}`)] : []),
            `This is NOT a merge and nothing was pushed to the target branch. Review it and squash-merge it in ${hostNoun()}; ESSPI then removes its setup worktree and branch once ${hostNoun()} confirms the merge into the target. Run /esspi-ai-dev:setup afterwards to confirm READY.`].join("\n"));
        return 0;
      }
      case "setup-exception": { print(recordVerifyException(store, args.join(" "))); return 0; }
      case "setup-cleanup": { const c = cleanupSetup(store); print(c.detail); return 0; }
      case "setup-landing": {
        const sub = args[0] ?? "plan";
        if (sub === "plan") { print(formatLanding(planLanding(store))); return 0; }
        if (sub !== "apply") throw new EsspiError("BAD_ARGS", "esspi setup-landing [plan|apply]");
        const r = applyLanding(store);
        print([`Setup branch ${r.branch} pushed. ${r.created ? "Opened" : "Found"} setup PR #${r.pr.number}: ${r.pr.url}`, `Changed: ${r.changed.join(", ")}${r.upgraded ? "  (AI Blueprint upgraded to the pinned version)" : ""}`,
          `This is NOT a merge and nothing was pushed to the target branch. Review it and squash-merge it in ${hostNoun()}; then run /esspi-ai-dev:setup again to confirm READY.`].join("\n")); return 0;
      }
      case "statusline": {
        const sub = args[0] ?? "status";
        if (sub === "status") { print(statuslineStatus(store.ctx.repoRoot)); return 0; }
        if (sub === "plan") { print(formatStatuslinePlan(planStatusline(store.ctx.repoRoot))); return 0; }
        if (sub === "compact" || sub === "detailed") { setMonitorMode(sub); print(`Live monitor mode: ${sub}. It takes effect at the next refresh (about 2 seconds).`); return 0; }
        if (sub === "enable") { consumeAuthorization(store, "statusline", "enable", []); const r = applyStatusline(store.ctx.repoRoot); print(`Live workflow monitor enabled${r.plan.chain ? " (your existing status line is kept above it)" : ""}. It appears under the prompt inside a team's worktree (restart or reload Claude Code sessions that are already open if it does not show). Turn off: /esspi-ai-dev:monitor disable`); return 0; }
        if (sub === "disable") { consumeAuthorization(store, "statusline", "disable", []); print(disableStatusline().note); return 0; }
        throw new EsspiError("BAD_ARGS", "esspi statusline [status|plan|enable|disable|compact|detailed]");
      }
      case "start": {
        const remote = flag(args, "--remote"); const target = flag(args, "--target"); const feature = flag(args, "--feature");
        const jira = (flag(args, "--jira") ?? "").split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
        const after = (flag(args, "--after") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const team = args.shift() ?? "";
        const t = startTeam(store, { team, title: args.join(" "), remote, target, after, feature, jira });
        ensureWatcher(store);                                                          // monitoring is automatic while a team is active
        if (t.state === "QUEUED") {
          print(json ? JSON.stringify(t, null, 2) : [`Team ${t.team} QUEUED task ${t.id}: ${t.title}`, `It waits for: ${(t.dependsOn ?? []).map((id) => { const d = store.read().tasks[id]; return d ? `team ${d.team} (${d.title})` : id; }).join(", ")}.`,
            `No worktree exists yet. When ${hostNoun()} confirms the merge, the next status/monitor poll creates the worktree from the updated target and starts this team. Nothing for you to do now; check with: /esspi-ai-dev:coordinator all status`].join("\n"));
          return 0;
        }
        print(json ? JSON.stringify(t, null, 2) : [
          `Team ${t.team} claimed task ${t.id}: ${t.title}`, `Branch:   ${t.branch}`, ...(t.feature?.id !== undefined ? [`Build-plan ID: ${t.feature.id}${t.feature.planned ? " (existing item)" : " (NEW feature: reserved for this team; the spec's \"From build-plan: feature\" line must use this ID)"}`] : []), `Worktree: ${t.worktree}`, `Target:   ${t.targetRef} (${shortHash(t.baseSha)})`, `Run dir:  ${t.runDir}`,
          t.sync.state === "UNKNOWN" ? `Warning: ${t.sync.note}` : "",
          ...(t.jira?.length ? [`Ticket:   ${t.jira.join(", ")}`] : []),
          t.historyContext ? (t.historyContext.ok ? `History:  ${t.historyContext.records ? `${t.historyContext.records} related earlier task(s) -> ${t.historyContext.file} (${t.historyContext.chars} characters, reference only)` : "no related earlier tasks found"}` : `History:  unavailable (${t.historyContext.note ?? "unknown"}); continuing without it`) : "",
          "", "Work ONLY inside the worktree. If this session is not already in it, run:", `  cd "${t.worktree}" && claude`,
          ((): string => { try { const k = planStatusline(store.ctx.repoRoot).kind; return k === "install" || k === "update" ? "Tip: the live workflow monitor (every stage, timers, activity, tokens) is not enabled. Type /esspi-ai-dev:monitor enable, or run /esspi-ai-dev:setup." : ""; } catch { return ""; } })(),
        ].filter(Boolean).join("\n"));
        return 0;
      }
      case "ticket": {
        // Collaborative tickets (Beta.14). A worker's "hand-off" below is an internal operation: it never runs Blueprint's /complete (only the ticket lead does, once).
        const sub = args.shift() ?? "status";
        if (sub === "start") {
          const remote = flag(args, "--remote"); const target = flag(args, "--target"); const id = flag(args, "--id"); const title = flag(args, "--title"); const mt = flag(args, "--max-teams");
          const r = startTicket(store, { file: args[0] ?? "", id, title, remote, target, ...(mt !== undefined ? { maxTeams: /^\d+$/.test(mt) ? Number(mt) : NaN } : {}) }); ensureWatcher(store);
          print(json ? JSON.stringify({ lead: r.lead.team, task: r.lead.id, ticket: r.ticketId, upgraded: r.upgraded }, null, 2) : [`Ticket ${r.ticketId}: lead ${r.lead.team} claimed task ${r.lead.id}`, `Branch:   ${r.lead.branch}`, `Worktree: ${r.lead.worktree}`, `Ticket text (copied, read-only reference): ${r.lead.ticket?.ticketFile}`, `Workers: at most ${Math.min(store.config().ticket.maxTeams, r.lead.ticket?.maxTeams ?? store.config().ticket.maxTeams)} (one worker is not a delegation: the lead does the work itself, as an ordinary team would)`, r.upgraded ? "Collaborative state (schema 3) was activated; your independent teams are unchanged. Beta.14 sessions can no longer open this repository's ticket data." : "", r.registered, "", "The lead analyses the ticket and writes a plan and delegation.json in its run folder. After YOU approve that plan: esspi ticket activate " + r.lead.team].filter(Boolean).join("\n"));
          return 0;
        }
        if (sub === "activate") { const r = activateTicket(store, args[0] ?? ""); ensureWatcher(store); print(json ? JSON.stringify(r, null, 2) : [`Ticket ${r.lead}: ${r.reissued ? "authority re-issued" : "workers created"} for split ${shortHash(r.proposalHash)}`, ...r.children.map((c) => `  [${c.key}] team ${c.team} ${c.state} — ${c.branch}`), ...r.launches.map((l) => `  team ${l.team}: ${l.skipped ? `NOT launched (${l.skipped})` : `launch requested (${l.requestId}); the ESSPI VS Code launcher opens the session. No launcher? esspi ticket launch ${r.lead} team${l.team} --manual`}`), "Workers coordinate with the lead through Claude Code's own messaging (SendMessage / ListAgents). ESSPI state, not a message, decides what is allowed."].join("\n")); return 0; }
        if (sub === "handoff") {
          const r = handoffChild(store, args[0] ?? "");
          // Beta.17: the engine integrates (and, when the ticket branch moved, synchronizes) by itself; the lead is not asked to run each integration. ticket.autoIntegrate: false keeps the manual flow.
          const auto = autoAfterHandoff(store, args[0] ?? "");
          print([`Team ${r.team} handed off ${r.commits} commit(s) (${r.changed.length} file(s)) at ${shortHash(r.head)}. Blueprint's /complete is NOT run by workers.`, ...(store.config().ticket.autoIntegrate ? [] : ["The ticket lead integrates it."]), ...auto].join("\n"));
          return 0;
        }
        if (sub === "integrate") { const r = integrateChild(store, args[0] ?? "", args[1] ?? ""); print(`Team ${r.team} integrated into the ticket branch (${shortHash(r.parentBefore)} -> ${shortHash(r.parentAfter)})${r.already ? " [already in Git; recorded]" : ""}.${r.started.length ? ` Started: ${r.started.length} waiting worker(s).` : ""}${r.waiting.length ? `\n${integrateRelay(store, args[0] ?? "", r.waiting)}` : ""}`); return 0; }
        if (sub === "sync-child") { const r = syncChild(store, args[0] ?? ""); print(r.merged ? `Team ${r.team} brought up to date with the ticket branch (${shortHash(r.head)}). Verify again before handing off.` : `Team ${r.team} already contains the ticket branch.`); return 0; }
        if (sub === "status") { print(ticketStatusText(store, args[0], { refresh: true, native: true })); return 0; }
        // Beta.17: how many workers a plan may name now. Read-only; reserves nothing. With T<n> it is that ticket's view.
        if (sub === "capacity") { const r = ticketCapacity(store, args.find((x) => !x.startsWith("--"))); print(json ? JSON.stringify(r, null, 2) : capacityText(r)); return 0; }
        // Beta.17: where a completed ticket's cleanup stands; with the gates met it runs the next due step (archive, summary window, retire this ticket's monitor views). Deterministic and idempotent.
        if (sub === "cleanup") { const lead = args.find((x) => !x.startsWith("--")); const r = cleanupPass(store, lead ? { lead } : {}); print(json ? JSON.stringify({ steps: r, text: cleanupText(store, lead) }, null, 2) : cleanupText(store, lead)); return 0; }
        // Native messaging as ESSPI can see it: detected from the version and the settings, never from a delivery. Read-only.
        if (sub === "messaging") { const r = nativeReport(store.ctx.repoRoot); print(json ? JSON.stringify(r, null, 2) : nativeText(r)); return 0; }
        // The developer's own note that a message was seen to arrive. A note, not proof; nothing in ESSPI reads it for a decision (the guard refuses this verb to Claude sessions).
        if (sub === "messaging-record") {
          const note = validateNote(flag(args, "--note")); const r = nativeReport(store.ctx.repoRoot);
          const a = recordAttestation({ claudeVersion: r.claudeVersion, platform: r.platform, note });
          print(`Recorded: you saw a message arrive between two sessions on ${a.at.slice(0, 10)} with Claude Code ${a.claudeVersion ?? "unknown"} (${a.platform}). This is your note, not a test result, and it grants nothing; it is shown as "recorded by the developer" and is marked "not re-verified" if Claude Code is updated.`);
          return 0;
        }
        // Beta.15: moves an unfinished Beta.14 ticket to schema 3. A developer's command (the guard refuses it to Claude sessions); every Beta.14 session must be closed first.
        if (sub === "migrate-beta15") {
          const r = migrateBeta14Tickets(store);
          print(json ? JSON.stringify(r, null, 2) : [
            r.moved ? "Ticket data moved to schema 3 (Beta.15). A byte-exact backup of the earlier state was kept." : "Ticket data is already schema 3; nothing to move.",
            r.restored.length ? `Workers that Beta.14 had paused only for its messaging policy are un-paused: ${r.restored.join(", ")}. Restart each with: esspi ticket resume T<n> team<N>` : "",
            r.legacyMessages ? `${r.legacyMessages} old Beta.14 mailbox message(s) are kept as history in the state file. They are not delivered and their text is not shown.` : "",
          ].filter(Boolean).join("\n"));
          return 0;
        }
        // Interactive sessions for the workers. `launch-spec` and `launch-report` are the fixed commands of the VS Code launcher (a program, not a Claude session).
        if (sub === "launch" || sub === "resume") {
          const manual = has(args, "--manual");
          const rest = args.filter((a) => !a.startsWith("--"));
          const r = launchTicket(store, rest[0] ?? "", rest[1], { manual, mode: sub === "resume" ? "resume" : undefined });
          print(json ? JSON.stringify(r, null, 2) : r.map((o) => `team ${o.team}: ${o.skipped ? `not launched (${o.skipped})` : o.command ? `run this in a terminal of your own:\n  ${o.command}` : `${o.reused ? "request already waiting" : "launch requested"} (${o.mode}, ${o.requestId}); the ESSPI VS Code launcher opens the terminal. Not installed? Use: esspi ticket launch ${rest[0] ?? "T<n>"} --manual`}`).join("\n") || "Nothing to launch: no worker is ready without a session.");
          return 0;
        }
        // Beta.17: the launcher's two fixed commands for closing a finished ticket's worker terminals (launchclose.ts). Run by the VS Code extension, never from a Claude session.
        if (sub === "close-spec") { const id = flag(args, "--request") ?? ""; print(JSON.stringify(issueCloseSpec(store, id))); return 0; }
        if (sub === "close-check") { const id = flag(args, "--request") ?? ""; print(JSON.stringify(confirmClose(store, id))); return 0; }      // Phase 6: the engine's last word, immediately before the launcher disposes a terminal
        if (sub === "close-report") { const id = flag(args, "--request") ?? ""; const res = flag(args, "--result") ?? ""; const why = flag(args, "--reason"); print(JSON.stringify(reportClose(store, id, res, why))); return 0; }
        if (sub === "launch-spec") { const id = flag(args, "--request") ?? ""; print(JSON.stringify(issueSpec(store, id))); return 0; }
        if (sub === "launch-report") { const id = flag(args, "--request") ?? ""; const res = flag(args, "--result") ?? ""; const why = flag(args, "--reason"); print(JSON.stringify(reportLaunch(store, id, res, why))); return 0; }
        throw new EsspiError("BAD_COMMAND", "esspi ticket start <ticket-file> [--id KEY] [--max-teams N] [--title T] [--target BRANCH] | activate T<n> | handoff team<n> | integrate T<n> team<n> | sync-child team<n> | migrate-beta15 | launch T<n> [team<n>] [--manual] | resume T<n> team<n> [--manual] | status [T<n>] | capacity [T<n>] | cleanup [T<n>] | messaging | messaging-record [--note TEXT]");
      }
      case "mail": {
        // Beta.14's ticket mailbox is gone. This stub only explains that; it reads and writes nothing.
        throw new EsspiError("MAILBOX_REMOVED", "The ESSPI mailbox was removed in Beta.15. Members of a ticket talk through Claude Code's own messaging: use ListAgents to find a session (your brief lists the exact names and working folders of this ticket's members) and SendMessage to write to it. A message is only a note: facts come from `esspi ticket status`; `esspi ticket messaging` shows what ESSPI can tell about native messaging here.");
      }
      case "workflow-text": {
        // Prints one of the plugin's own workflow skills (the text the skill system would load), so a skill can say "follow the team workflow from section N" without copying it.
        const name = args[0] ?? "";
        if (!["team", "ticket", "ticket-worker"].includes(name)) throw new EsspiError("BAD_ARGS", "esspi workflow-text <team|ticket|ticket-worker>");
        let text = ""; try { text = readFileSync(join(pluginRootOf(), "skills", name, "SKILL.md"), "utf8"); } catch { throw new EsspiError("NO_SKILL", `The ${name} workflow text is not available in this plugin install.`); }
        print(text.replace(/^---\n[\s\S]*?\n---\n/, "").trim()); return 0;
      }
      case "history": { print(historyCommand(store, args, json)); return 0; }
      case "activate": { tick(store, { force: true }); const r = activateQueued(store); print(r.map((a) => `team${a.team}: ${a.result} — ${a.detail}`).join("\n") || "No queued tasks."); return 0; }
      case "status": { if (!has(args, "--no-refresh")) tick(store); print(json ? JSON.stringify(scopeTasks(store, args[0] ?? "all"), null, 2) : statusText(store, args[0] ?? "all")); return 0; }
      case "metrics": {
        const scope = args[0] ?? "all";
        if (/^T\d+$/i.test(scope)) {                                                       // a ticket: wall-clock and cumulative figures of the lead and its workers (ticketmetrics.ts)
          const lead = ticketLeads(store.read()).filter((t) => t.team === scope.toUpperCase()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
          if (!lead) { print(`${scope} is not a ticket lead. A lead is named T<number>, for example T1.`); return 0; }
          const tm = computeTicketMetrics(store, lead); print(json ? JSON.stringify(tm, null, 2) : formatTicketMetrics(tm)); return 0;
        }
        const all = scope === "history" ? scopeTasks(store, "history") : Object.values(store.read().tasks).filter((t) => scope === "all" || t.team === teamKey(scope) || t.id === scope);
        const ms = all.map((t) => computeMetrics(store, t));
        const ticketsToo = !json && scope === "all" ? ticketLeads(store.read()).map((l) => formatTicketMetrics(computeTicketMetrics(store, l))) : [];     // independent-team output is unchanged; ticket roll-ups are added only when tickets exist
        print(json ? JSON.stringify(ms, null, 2) : [...ms.map(formatMetrics), ...ticketsToo].join("\n\n") || "No tasks.");
        return 0;
      }
      case "settle": {
        const r = settleClaims(store, { waitMs: 10_000 });
        print(r.notes.length ? r.notes.join("\n") : r.pending ? "Your message is still not in the session's transcript. Nothing was recorded; run `esspi settle` again in a moment, or type it again if this does not clear." : "No developer message is waiting to be verified.");
        return 0;
      }
      case "provenance-check": {
        const s = store.read();
        const roots = trustedTranscriptRoots();
        let refusals: string[] = []; try { refusals = readFileSync(store.eventsFile, "utf8").split("\n").filter((l) => l.includes('"prompt-refused"')).slice(-5); } catch { /* no log yet */ }
        print(["How ESSPI checks that you typed a decision (read-only):",
          `  Claude Code transcript folders ESSPI trusts: ${roots.length ? roots.join(", ") : "none found"}   (more: one absolute path per line in ${join(dirname(store.ctx.stateDir), "transcript-roots")})`,
          `  This Claude Code can deliver messages between sessions: ${messagingPossible() ? "yes, so only messages Claude Code marks as typed by a person are accepted" : "no"}`,
          "  Your message is noted when you send it and proven a moment later, when Claude Code has written it into the session transcript (esspi settle does this on demand).",
          "", "Recent messages submitted for verification:", ...claimsReport(s).map((l) => `  ${l}`),
          ...(refusals.length ? ["", "Recent refusals before a message could be noted:", ...refusals.map((l) => `  ${l.slice(0, 260)}`)] : [])].join("\n"));
        return 0;
      }
      case "pending": {
        const tasks = scopeTasks(store, args[0] ?? "all"); const lines: string[] = [];
        if (json) { print(JSON.stringify(tasks.map((t) => ({ team: t.team, taskId: t.id, state: t.state, pending: pendingKind(t), awaiting: awaitingApproval(t) })), null, 2)); return 0; }
        for (const t of tasks) {
          const p = describePending(t); const aw = awaitingApproval(t);
          const cn = aw ? claimNotice(store.read(), t.id) : { verifying: false };
          if (aw) lines.push(`team${t.team} (${t.id}): ${AWAITING_DETAILED}: ${aw.label}${cn.verifying ? " (your message is being verified: run esspi settle)" : ""}${cn.problem ? `\n  Your last message was NOT verified: ${cn.problem}. Type it again.` : ""}\n  Reason: ${aw.reason}${p ? `\n  ${p.what}` : ""}\n  Type one of:\n    ${[aw.command, ...aw.alternatives].join("\n    ")}`);
          else if (p) lines.push(`team${t.team} (${t.id}): ${p.what}${p.how.length ? "\n  " + p.how.join("\n  ") : ""}`);
        }
        print(lines.join("\n\n") || "Nothing is waiting for you."); return 0;
      }
      case "logs": {
        const n = Number(flag(args, "-n") ?? 50); const t = pickTask(store, args[0] ?? "all");
        print(t ? logsFor(store, t.id, n).join("\n") || "(no events)" : "No task."); return 0;
      }
      case "permissions": {
        const rec = recommendedPermissions(store.config().protectedPaths);
        print(json ? JSON.stringify(rec, null, 2) : [JSON.stringify(rec, null, 2), "", ...PERMISSIONS_NOTES.map((n) => `- ${n}`)].join("\n"));
        return 0;
      }
      case "sandbox-check": case "sandbox": {
        print(`'esspi ${verb}' no longer exists: ESSPI stopped managing an OS sandbox in 0.1.0-beta.2. Claude Code's own sandbox settings are yours and ESSPI never reads or changes them. See README, "Isolation and security".`);
        return 64;
      }
      case "doctor": {
        const tasks = scopeTasks(store, args[0] ?? "all");
        print(tasks.map((t) => { const h = worktreeHealth(store, t); return h.ok ? `team${t.team} (${t.id}): healthy` : `team${t.team} (${t.id}): PROBLEM\n${h.problems.map((p) => `  - ${p.code}: ${p.detail}`).join("\n")}\n  next: ${h.problems.some((p) => p.code === "WORKTREE_MISSING") ? `esspi recover team${t.team} --dry-run   (then without --dry-run; run it from the main checkout)` : "see above; ESSPI will not change anything that holds your work"}`; }).join("\n") || "No active tasks.");
        const warn = executableWarnings(store.ctx); if (warn.length) print(["", "Environment warnings (advisory; nothing was changed):", ...warn.map((w) => `  - ${w}`)].join("\n"));
        return 0;
      }
      case "recover": { const r = recoverTask(store, args.find((a) => !a.startsWith("--")) ?? "", { dryRun: args.includes("--dry-run") }); print(formatRecover(r)); return r.action === "refused" || r.action === "blocked" ? 4 : 0; }
      case "spec-check": {
        const t = store.activeTask(store.read(), teamKey(args[0] ?? ""));
        const st = specCheck(store, t);
        print(st.kind === "ok" ? `Spec contract OK (matches the approved contract${st.via === "archive" ? `; validated against the archived spec ${st.archive}` : ""}). The allowed progress edits are: step checkboxes, Status / Build attempt / Branch, and the Build loop and Notes for the AI sections.` : st.kind === "not-protected" ? `Spec not protected: ${st.why}.` : `SPEC CHANGED: ${st.why}.\n${st.diff}${st.hint ? `\n${st.hint}` : ""}${st.searched ? `\nArchive locations searched: ${st.searched.length ? st.searched.join(", ") : "(none found)"}` : ""}\nFresh Plan Approval is required; this is enforced automatically at verify-record, report-prepare and publish. If the spec was not meant to change (Blueprint's /complete archived it), see: esspi spec-recover team${t.team}`);
        return st.kind === "drift" ? 3 : 0;
      }
      case "spec-recover": {
        const r = specRecover(store, args[0] ?? "");
        print(r.action === "recovered" ? `SPEC RECOVERED: ${r.detail}` : r.action === "not-needed" ? r.detail : `NOT RECOVERED: ${r.detail}`);
        return r.action === "refused" ? 3 : 0;
      }
      case "credentials": {
        // Read-only, never prints a token: where the credential file is, whether it is safe, and which entry (if any) matches this repository.
        if ((args[0] ?? "check") !== "check") { print("credentials: check"); return 64; }
        const rname = selectedRemote(store, flag(args, "--remote"));
        if (!rname) { print("No remote is selected: several remotes exist (or the one you named does not). Pass --remote <name>, or set \"remote\" in your ESSPI config.json (esspi paths shows where)."); return 3; }
        const h = detectHosting(store, rname);
        if (h.id === "github") { print("This repository is hosted on GitHub; ESSPI uses the GitHub CLI's own login (gh auth status). No ESSPI credential file is involved."); return 0; }
        if (h.id !== "bitbucket-cloud" || !h.ref) { print(blockedMessage(store, { provider: h.id, host: h.ref?.host, owner: h.ref?.owner, repo: h.ref?.repo } as never) ?? "This repository's Git host is not recognised."); return 3; }
        const file = credentialsPath();
        const lines = [`Credential file: ${file}`];
        let present = true; try { lstatSync(file); } catch { present = false; }
        if (present) { const sf = assessFileSafety(file); lines.push(sf.ok ? "File permissions: OK (only your account can read it)." : `File permissions: UNSAFE - ${sf.problems.join("; ")}`); for (const w of sf.warnings) lines.push(`Warning: ${w}`); }
        else lines.push("File: not found.");
        const r = resolveCredential(h.ref.host, h.ref.owner, h.ref.repo);
        if (r.ok) { lines.push(`Matched: ${r.cred.source === "file" ? `entry "${r.cred.matchKey}"` : "environment variables"}, type ${r.cred.type}, ${r.cred.label}. The token is never displayed.`); for (const w of r.warnings) lines.push(`Warning: ${w}`); }
        else lines.push(r.detail);
        print(lines.join("\n"));
        return r.ok ? 0 : 3;
      }
      case "paths": {
        const c = store.ctx;
        print(["ESSPI locations for this repository (read-only; nothing is changed):", `  state (tasks, approvals, logs, previews, workspace file): ${c.stateDir}`, `  task worktrees:  ${c.worktreesDir}`, `  task run folders: ${c.runsDir}`, `  config override: ${store.configFile}`, `  state root for ALL repositories: ${dirname(c.stateDir)}`].join("\n"));
        return 0;
      }
      case "workspace": {
        const sv = args.shift() ?? "status";
        if (sv === "open" || sv === "enable" || sv === "disable") consumeAuthorization(store, "workspace", sv, []);
        if (sv === "status") print(wsStatus(store));
        else if (sv === "open") print(openText(store));
        else if (sv === "sync") print(syncText(store, has(args, "--rebuild")));
        else if (sv === "enable") print(wsEnable(store));
        else if (sv === "disable") print(wsDisable(store));
        else if (sv === "remove" || sv === "add") print(setHidden(store, args[0] ?? "", sv === "remove"));
        else { print("workspace: open | sync [--rebuild] | status | remove teamN | add teamN | enable | disable"); return 64; }
        return 0;
      }
      case "preview": {
        const sv = args.shift() ?? "status"; const scope = args.shift() ?? "all";
        if (sv === "status") {
          const rows = previewStatus(store, scope);
          print(rows.length ? rows.map((r) => [`team${r.team} (${r.taskId}, workflow ${r.workflowState}): preview ${r.preview.state}${r.preview.mode === "live" && r.preview.state === "READY" ? " [LIVE, NOT verified]" : ""}`, r.preview.url ? `  url: ${r.preview.url}` : "", r.preview.codeId ? `  code version: ${shortHash(r.preview.codeId)}` : "", r.preview.log ? `  log: ${r.preview.log}` : "", r.preview.note ? `  ${r.preview.note}` : "", ...(r.preview.warnings ?? []).map((w) => `  warning: ${w}`)].filter(Boolean).join("\n")).join("\n\n") : "No active teams.");
          return 0;
        }
        if (sv === "stop") { print(stopPreview(store, scope).detail); return 0; }
        if (sv === "logs") { const t = previewStatus(store, scope)[0]; print(t ? tailLog(t.preview.log, 40) : "No preview."); return 0; }
        const wantFlags = ["--live", "--install", "--allow-shared-services", "--port"].filter((f) => args.includes(f));
        const auto = has(args, "--auto");
        if (auto && wantFlags.length) throw new EsspiError("BAD_INPUT", `--auto starts exactly the preview the approved plan showed; it cannot be combined with ${wantFlags.join(", ")}. Type the request yourself for those.`);
        if (!auto) consumeAuthorization(store, "preview", teamKey(scope), wantFlags);
        const port = flag(args, "--port");
        const r = auto ? startAutoPreview(store, scope) : startPreview(store, scope, { live: has(args, "--live"), install: has(args, "--install"), allowSharedServices: has(args, "--allow-shared-services"), port: port ? Number(port) : undefined });
        print([...r.messages, r.reused ? "" : `Preview READY for team ${scope.replace(/^team/i, "")}: ${r.preview.url}`, r.reused ? `Preview: ${r.preview.url}` : "", `Showing: ${r.preview.mode === "live" ? "LIVE work in progress (UNVERIFIED, unstable)" : `verified code version ${shortHash(r.preview.codeId ?? "")}`} | command: ${r.preview.command} | log: ${r.preview.log}`, ...(r.preview.warnings ?? []).map((w) => `Warning: ${w}`), "A preview is for your own QA. It is not an approval and does not publish anything. Stop it with: /esspi-ai-dev:coordinator team" + scope.replace(/^team/i, "") + " preview stop"].filter(Boolean).join("\n"));
        return 0;
      }
      case "report": {
        if (/^T\d+$/i.test(args[0] ?? "") && !has(args, "--final")) { print(ticketReportText(store, args[0]!, { worker: flag(args, "--worker"), json })); return 0; }
        if (has(args, "--final")) { print(finalReportText(store, args[0] ?? "")); return 0; }
        print(reportText(store, args[0] ?? "all")); return 0;
      }
      case "stop": { const t = stop(store, args[0] ?? ""); print([`Team ${t.team} paused at a safe point. Progress and files are preserved. Resume with: /esspi-ai-dev:coordinator team${t.team} resume`, memberRelay(store, t.id, "paused")].filter(Boolean).join("\n")); return 0; }
      case "resume": { const t = resume(store, args[0] ?? ""); print([`Team ${t.team} resumed at ${t.state}.`, memberRelay(store, t.id, "resumed")].filter(Boolean).join("\n")); return 0; }
      case "cancel": { const r = cancel(store, args[0] ?? ""); print([`Team ${r.task.team} task cancelled; the team is free. Worktree and branch were kept${r.dirty ? " (it has uncommitted changes, preserved)" : ""}: ${r.task.worktree}`, memberRelay(store, r.task.id, "cancelled")].filter(Boolean).join("\n")); return 0; }
      case "advance": {
        const before = store.activeTask(store.read(), teamKey(args[0] ?? "")).state;
        const t = advance(store, args[0] ?? "", (args[1] ?? "") as TaskState);
        print(before === t.state && t.state === "VERIFYING" ? `Team ${t.team}: already VERIFYING; nothing changed (esspi sync, sync-complete and conflict-job finish put a task there by themselves). Go on with independent verification.` : `Team ${t.team}: ${t.state}`);
        return 0;
      }
      case "plan-submit": {
        const team = args.shift() ?? ""; const files = (flag(args, "--files") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const noPreview = flag(args, "--no-preview");
        const depsScripts = flag(args, "--deps-scripts");             // the plan says dependency install scripts are needed (shown to the developer, part of the plan hash)
        const r = planSubmit(store, team, args[0] ?? "", files, { noPreview, depsScripts });
        print(`Plan v${r.version} recorded (version ${shortHash(r.hash)}). Waiting for the developer's decision; do NOT edit code.\n${r.warnings.map((w) => "Warning: " + w).join("\n")}`); return 0;
      }
      case "verify-record": {
        let input: Parameters<typeof verifyRecord>[2];
        try { input = JSON.parse(readTaskFile(store, args[0] ?? "", args[1] ?? "")); } catch (e) { if (e instanceof EsspiError) throw e; throw new EsspiError("BAD_INPUT", "The verification file is not valid JSON."); }   // never echo file content in an error
        const r = verifyRecord(store, args[0] ?? "", input);
        print(`Verification ${r.passed ? "PASSED" : "NOT passed"}; ${r.substantive} substantive finding(s). Next: ${r.next}`); return 0;
      }
      case "revisions-submit": { const r = revisionsSubmit(store, args[0] ?? "", args[1] ?? ""); print(`Revision proposal v${r.version} (${shortHash(r.hash)}) recorded. Waiting for the developer's decision.`); return 0; }
      case "report-prepare": {
        const team = args.shift() ?? ""; const title = flag(args, "--title") ?? ""; const body = flag(args, "--body-file") ?? "";
        const r = reportPrepare(store, team, { title, bodyFile: body });
        print(`Final report ready (version ${shortHash(r.hash)}): ${r.reportFile}\nPresent it to the developer. Remote publishing needs PR Creation Approval.`); return 0;
      }
      case "complete-begin": {
        const token = flag(args, "--token"); const retry = has(args, "--retry");
        const r = beginCompletion(store, args[0] ?? "", { token, retry });
        print(json ? JSON.stringify(r, null, 2) : [r.token ? `Lease token: ${r.token}  (valid ${LEASE_MINUTES} minutes after the last renewal; pass it to every complete-* command)` : "", `Phase: ${r.phase}. ${r.run ? "RUN /complete now." : "Do NOT run /complete."}`, r.message].filter(Boolean).join("\n"));
        return 0;
      }
      case "complete-precheck": {
        const r = completePrecheck(store, args[0] ?? "", flag(args, "--token") ?? "");
        print(r.detail); return r.ok ? 0 : 3;
      }
      case "deps-check": { const r = depsCheck(store, args[0] ?? ""); print(r.detail); return r.ok ? 0 : 3; }
      case "deps-prepare": { const r = depsPrepare(store, args[0] ?? ""); print(r.detail); return r.ok ? 0 : 3; }
      case "complete-repair": {
        // The read-only plan needs nothing; the repair itself needs the request the DEVELOPER typed ('/esspi-ai-dev:coordinator team<N> repair completion'), consumed once by the engine.
        const r = completeRepair(store, args[0] ?? "", { plan: has(args, "--plan"), resume: has(args, "--resume") });
        print(r.detail); return r.ok ? 0 : 3;
      }
      case "complete-status": { print(completionStatusText(store, args[0] ?? "")); return 0; }
      case "complete-record": {
        const token = flag(args, "--token") ?? "";
        const r = recordCompletion(store, args[0] ?? "", token); print(r.detail); return 0;
      }
      case "complete-fail": {
        const token = flag(args, "--token") ?? ""; const reason = flag(args, "--reason") ?? ""; const needs = has(args, "--needs-changes");
        print(completeFail(store, args[0] ?? "", token, reason, needs)); return 0;
      }
      case "publish": { const r = publish(store, args[0] ?? ""); print(`${r.created ? "Created" : "Updated"} PR #${r.pr.number}: ${r.pr.url}\nThis is NOT a merge. CI and human review happen in ${hostNoun()}; a human merges.${r.note ? `\nNOTE: ${r.note}` : ""}`); return 0; }
      case "pr-status": { tick(store, { force: true }); print(reportText(store, args[0] ?? "all")); return 0; }
      case "feedback-route": {
        const cls = args[1] as "minor" | "substantive" | "material";
        if (!["minor", "substantive", "material"].includes(cls)) throw new EsspiError("BAD_INPUT", "Usage: esspi feedback-route team<N> minor|substantive|material");
        const r = feedbackRoute(store, args[0] ?? "", cls); print(`Team ${teamKey(args[0] ?? "")}: ${r.state}. ${r.detail}`); return 0;
      }
      case "monitor": {
        if (args[0] === "status") {
          const c = store.read().monitor.calls;
          print([monitorStatus(store).line, ...(c ? [`Requests since ${c.since}: git fetch ${c.fetch}, provider PR reads ${c.prView} (of which batch reads ${c.batchRead ?? 0}), CI reads ${c.ciRead ?? 0}; PR reads reused instead of requested again ${c.prReused}; scheduled PR checks that were not due ${c.prNotDue}.`] : [])].join("\n"));
          return 0;
        }
        if (args[0] === "start") { print(ensureWatcher(store).line); return 0; }
        if (args[0] === "stop") { print(stopWatcher(store)); return 0; }
        if (args.includes("--daemon")) return runWatcher(store);
        const r = tick(store, { force: has(args, "--force") }); print(r.ran ? `Poll done. ${r.changes.join("; ") || "No changes."}${r.offline ? " (offline: " + r.reason + ")" : ""}` : `Skipped: ${r.reason}`); return 0; }
      case "sync": {
        tick(store, { force: true });
        const scope = args[0] ?? "all"; const out = scopeTasks(store, scope).map((t) => { const r = syncTask(store, t.team); return `team${r.team}: ${r.result} — ${r.detail}`; });
        print(out.join("\n") || "No active tasks to sync."); return 0;
      }
      case "conflicts": {
        const tasks = scopeTasks(store, args[0] ?? "all").filter((t) => ["CONFLICT", "WAITING_CONFLICT_APPROVAL", "SYNCING"].includes(t.sync.state));
        print(tasks.map((t) => `team${t.team}: ${t.sync.state} — ${(t.sync.conflictFiles ?? t.conflict?.files ?? []).join(", ")}${describePending(t) ? "\n  " + describePending(t)!.how.join("\n  ") : ""}`).join("\n") || "No conflicts."); return 0;
      }
      case "conflict-job": {
        const sub = args.shift() ?? "status";
        const token = flag(args, "--token"); const reason = flag(args, "--reason");
        const team = args[0] ?? "all";
        if (sub === "status") { print(jobStatusText(store, team)); return 0; }
        if (sub === "doctor" && args.includes("--live")) {
          const tm = args.filter((a) => a !== "--live")[0];
          const t = store.activeTask(store.read(), tm ? teamKey(tm) : Object.values(store.read().tasks).find((x) => !(TERMINAL_STATES as readonly string[]).includes(x.state))?.team ?? "");
          const c = hookCanary(store, t);
          print(`${c.ok ? "ok" : "PROBLEM"}: ${c.note}${c.costUsd !== undefined ? ` (cost $${c.costUsd.toFixed(4)})` : ""}`); return c.ok ? 0 : 3;
        }
        if (sub === "doctor") { const p = preflight(true); print([`Headless conflict dispatch: ${store.config().conflicts.dispatch === "headless" ? "ON" : "off (queue mode)"}; minor conflicts without Revision Approval (autoMinor): ${store.config().conflicts.autoMinor ? "authorized" : "not authorized"}.`, ...p.info.map((x) => `  ok: ${x}`), ...p.problems.map((x) => `  PROBLEM: ${x}`), p.ok ? "A headless worker can run here." : "A headless worker cannot run until the problems above are fixed; conflicts stay queued for the session."].join("\n")); return p.ok ? 0 : 3; }
        if (sub === "run") { print(runJob(store, team)); return 0; }
        if (sub === "dispatch") { print(dispatchHeadless(store).join("\n") || "Nothing to dispatch (headless dispatch is off, or no team is ready)."); return 0; }
        if (sub === "comment") { const prov = providerOf(store.read().repo); print(prov ? postPendingComments(store, prov, repoRef(store.read().repo!)).join("\n") || "No conflict comment is pending." : "No provider."); return 0; }
        if (sub === "begin") {
          const r = beginJob(store, team, { mode: "interactive", token });
          print(`${r.phase.toUpperCase()}: ${r.message}${r.token ? `\nLease token: ${r.token} (renew by passing it again; it expires 15 minutes after the last use)` : ""}`);
          return r.phase === "resolve" || r.phase === "propose" ? 0 : 2;
        }
        if (sub === "finish") { const r = finishJob(store, team, token ?? ""); print(r.message); return r.ok ? 0 : 2; }
        if (sub === "fail") { print(failJob(store, team, token ?? null, reason ?? "reported by the session")); return 0; }
        if (sub === "abort") { print(abortJob(store, team)); return 0; }
        throw new EsspiError("BAD_ARGS", "esspi conflict-job [status|begin|finish --token T|fail --token T --reason R|abort|run|doctor|dispatch|comment] [teamN]");
      }
      case "request-changes": { const team = args.shift() ?? ""; const t = requestChanges(store, team, args.join(" ")); print(`Team ${t.team}: changes requested; a revision proposal is needed (state ${t.state}). The existing PR is unchanged until a fresh PR update approval.`); return 0; }
      case "cleanup": { const r = cleanup(store, args[0] ?? ""); print(r.detail); return 0; }
      case "conflict-propose": { const r = conflictPropose(store, args[0] ?? "", args[1] ?? ""); print(`Conflict proposal recorded (${shortHash(r.hash)}). Waiting for the developer's decision.`); return 0; }
      case "sync-complete": { const r = syncComplete(store, args[0] ?? ""); print(r.detail); return 0; }
      default:
        print(`Unknown command '${verb}'. Try: esspi help`); return 64;
    }
  } catch (e) {
    const err = e as EsspiError;
    console.error(redact(`esspi: ${err.message}`));
    return err instanceof EsspiError ? 1 : 70;
  }
}
