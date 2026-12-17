// Reports of a collaborative ticket (Beta.14, Phase 6): the existing reporting system extended, no separate report writer and no model.
//
//   esspi report T<n>                       the ticket-level report
//   esspi report T<n> --worker team<N>|key  one worker's report (stages, scope, verification, sessions, mail)
//   esspi report T<n> --json                the same facts, machine readable
// and the lead's FINAL report (`esspi report-prepare`, the document the developer approves) gains the compact "Collaborative ticket" section built here.
//
// Every fact comes from the engine's state or from Git, read now: heads and scope are re-checked against Git when the report is written, never copied from what a worker said.
// Text taken from messages, from the ticket or from findings is shown only as counts, titles the engine already holds, or redacted excerpts; the mail bodies are not reproduced.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isApproved } from "./approvalcore.ts";
import { validateProposal } from "./delegation.ts";
import { headSha, revParse } from "./git.ts";
import { messagingRestriction } from "./messaging.ts";
import { lockedAreas, parentLockViolations } from "./parentlock.ts";
import { computeTicketMetrics, ticketLeads } from "./ticketmetrics.ts";
import { ticketCeiling } from "./ticketconfig.ts";
import type { Store } from "./state.ts";
import type { Delegation, State, Task } from "./types.ts";
import { redact, shortHash } from "./util.ts";
import { checkWorkerScope } from "./workerscope.ts";

const dur = (s: number): string => (s >= 3600 ? `${(s / 3600).toFixed(1)}h` : s >= 60 ? `${(s / 60).toFixed(1)}m` : `${s.toFixed(0)}s`);
const ms = (iso: string): number => Date.parse(iso);

export interface ScopeFact { checked: boolean; ok?: boolean; violations: string[]; changedFiles?: number; commits?: number; how: string }
export interface WorkerFacts {
  key: string; team: string; taskId: string; title: string; state: string; branch: string; head?: string; authority: string;
  ownership: string[]; readOnly: string[]; dependsOn: string[]; dependencies: Array<{ key: string; state: string }>; criteria: string[];
  stages: Array<{ state: string; at: string; seconds: number }>;
  verification: { recorded: boolean; passed?: boolean; requiredChecks?: number; failedChecks?: number; findings?: number; verifiedHead?: string; checks: Array<{ name: string; status: string; required: boolean }> };
  handoff: { at?: string; head?: string; commits?: number; files?: number } | null;
  scope: ScopeFact;
  integration: { at: string; parentBefore: string; parentAfter: string } | null;
  sessions: Array<{ generation: number; mode: string; status: string; liveness?: string; note?: string }>;
  messaging: { level: string; at?: string } | null;
  mail: { sent: number; received: number; unread: number };
}
export interface TicketReport {
  asOf: string; ticketId: string; title: string; lead: { team: string; taskId: string; state: string; branch: string; target: string; head?: string };
  plan: { version?: number; hash?: string; approved: boolean; approvedAt?: string; proposalHash?: string; proposalMatches: boolean | null; integrationOrder: string[]; contracts: string[]; criteria: string[] };
  workers: WorkerFacts[];
  integrated: { verification: { recorded: boolean; passed?: boolean; requiredChecks?: number; findings?: number; stale?: boolean } ; lockViolations: string[]; lockedAreas: number; specDrift: string | null };
  approvals: Array<{ type: string; decision: string; at: string; current: boolean }>;
  communication: { repositoryLevel: string; requireMessagingDeny: boolean; lead: string; unrestrictedWorkers: string[] };
  completion: { blueprint: string; reportPrepared: boolean; prState: string; pr?: { number?: number; url?: string; state?: string; ci?: string } };
  warnings: string[];
}

function readProposal(store: Store, lead: Task, warnings: string[]): { order: string[]; contracts: string[]; criteria: string[]; byKey: Map<string, { title?: string; criteria?: string[] }>; matches: boolean | null } {
  const none = { order: [] as string[], contracts: [] as string[], criteria: [] as string[], byKey: new Map(), matches: null as boolean | null };
  const file = join(lead.runDir, "delegation.json"); if (!existsSync(file)) return none;
  try {
    const v = validateProposal(JSON.parse(readFileSync(file, "utf8")), { maxTeams: ticketCeiling(store.config().ticket, lead), planFiles: lead.plan?.files ?? [] });
    if (!v.ok) { warnings.push("delegation.json in the lead's run folder no longer validates; the approved split is shown from the engine's delegation records."); return { ...none, matches: false }; }
    const matches = v.hash === lead.ticket?.proposalHash;
    if (!matches) warnings.push("delegation.json differs from the split that was activated; the activated split (the engine's delegation records) is what applies.");
    return { order: v.proposal.integrationOrder, contracts: v.proposal.contracts ?? [], criteria: v.proposal.criteria ?? [], byKey: new Map(v.proposal.children.map((c) => [c.key, c])), matches };
  } catch { return none; }
}

function scopeOf(store: Store, w: Task, d: Delegation | undefined, parentHead: string | undefined): ScopeFact {
  if (!d) return { checked: false, violations: [], how: "no delegation record to check against" };
  try {
    const live = existsSync(w.worktree);
    const repo = live ? w.worktree : store.ctx.repoRoot; const head = live ? headSha(w.worktree) : revParse(store.ctx.repoRoot, `refs/heads/${w.branch}`);
    if (!head) return { checked: false, violations: [], how: "the worker's worktree and branch are gone, so its commits cannot be re-checked" };
    const r = checkWorkerScope({ repo, forkSha: d.forkSha, head, ...(parentHead ? { parentHead } : {}), ownership: d.ownership, readOnly: d.readOnly, worktree: live });
    return { checked: true, ok: r.ok, violations: r.violations.slice(0, 10), changedFiles: r.changed.length, commits: r.commits, how: live ? "re-checked now from Git (commits and uncommitted files)" : "re-checked now from Git (the branch; the worktree is gone)" };
  } catch (e) { return { checked: false, violations: [], how: `could not be re-checked (${String((e as Error).message).slice(0, 80)})` }; }
}

export function collectTicketReport(store: Store, lead: Task, nowIso = new Date().toISOString()): TicketReport {
  const s: State = store.read(); const warnings: string[] = []; const tk = lead.ticket!; const nowMs = ms(nowIso);
  const kids = (tk.children ?? []).map((id) => s.tasks[id]).filter((t): t is Task => !!t);
  const prop = readProposal(store, lead, warnings);
  const parentHead = existsSync(lead.worktree) ? headSha(lead.worktree) : undefined;
  const msgs = s.mailbox?.messages ?? []; const cfg = store.config(); const handoffs = handoffEvents(store);
  const workers: WorkerFacts[] = kids.map((k) => {
    const d = (s.delegations ?? []).filter((x) => x.childTaskId === k.id).pop(); const L = s.launches?.[k.id]; const h = k.history ?? [];
    const integ = (tk.integrations ?? []).find((i) => i.child === k.id);
    const ev = handoffs.filter((e) => e.task === k.id).pop();
    const unread = msgs.filter((m) => m.to.taskId === k.id && (m.status === "queued" || m.status === "delivered")).length;
    return {
      key: k.ticket?.key ?? "?", team: k.team, taskId: k.id, title: prop.byKey.get(k.ticket?.key ?? "")?.title ?? k.title, state: k.state, branch: k.branch, head: existsSync(k.worktree) ? headSha(k.worktree) : undefined, authority: d ? d.status : "none",
      ownership: d?.ownership ?? [], readOnly: d?.readOnly ?? [], dependsOn: d?.dependsOn ?? [], dependencies: (d?.dependsOn ?? []).map((key) => ({ key, state: kids.find((x) => x.ticket?.key === key)?.state ?? "unknown" })), criteria: prop.byKey.get(k.ticket?.key ?? "")?.criteria ?? [],
      stages: h.map((e, i) => ({ state: e.state, at: e.at, seconds: Math.max(0, ((i + 1 < h.length ? ms(h[i + 1]!.at) : (["INTEGRATED", "CANCELLED", "COMPLETED"].includes(k.state) ? ms(k.updatedAt) : nowMs)) - ms(e.at)) / 1000) })),
      verification: k.verification ? { recorded: true, passed: k.verification.passed, requiredChecks: k.verification.requiredCount, failedChecks: k.verification.checks.filter((c) => c.status === "failed").length, findings: k.verification.findings.length, verifiedHead: k.ticket?.verifiedHead, checks: k.verification.checks.map((c) => ({ name: c.name, status: c.status, required: c.required })) } : { recorded: false, checks: [] },
      handoff: ev ? { at: ev.at, head: ev.head, commits: ev.commits, files: ev.files } : (k.state === "DONE_CHILD" || k.state === "INTEGRATED" ? {} : null),
      scope: scopeOf(store, k, d, parentHead), integration: integ ? { at: integ.at, parentBefore: integ.parentBefore, parentAfter: integ.parentAfter } : null,
      sessions: L ? [L.current, ...L.previous].map((r) => ({ generation: r.generation, mode: r.mode, status: r.status, liveness: r.liveness?.class, note: r.liveness?.note })).sort((a, b) => a.generation - b.generation) : [],
      messaging: k.ticket?.messaging ? { level: k.ticket.messaging.level, at: k.ticket.messaging.at } : null,
      mail: { sent: msgs.filter((m) => m.from.taskId === k.id).length, received: msgs.filter((m) => m.to.taskId === k.id).length, unread },
    };
  });
  const planApproval = lead.plan ? s.approvals.filter((a) => a.taskId === lead.id && a.type === "plan" && a.decision === "approve" && a.hash === lead.plan!.hash).pop() : undefined;
  const lv = lead.verification;
  const ms2 = messagingRestriction(store.ctx.repoRoot);
  const areas = lockedAreas(s, lead);
  return {
    asOf: nowIso, ticketId: tk.ticketId, title: lead.title,
    lead: { team: lead.team, taskId: lead.id, state: lead.state, branch: lead.branch, target: lead.targetRef, head: parentHead },
    plan: { version: lead.plan?.version, hash: lead.plan?.hash, approved: !!lead.plan && isApproved(s, lead, "plan", lead.plan.hash, store), approvedAt: planApproval?.at, proposalHash: tk.proposalHash, proposalMatches: prop.matches, integrationOrder: prop.order, contracts: prop.contracts, criteria: prop.criteria },
    workers,
    integrated: { verification: lv ? { recorded: true, passed: lv.passed, requiredChecks: lv.requiredCount, findings: lv.findings.length, stale: !!parentHead && lv.headSha !== parentHead } : { recorded: false }, lockViolations: existsSync(lead.worktree) ? parentLockViolations(s, lead) : [], lockedAreas: areas.length, specDrift: lead.specDrift ? `${lead.specDrift.why} (at ${lead.specDrift.at})` : null },
    approvals: s.approvals.filter((a) => a.taskId === lead.id).map((a) => ({ type: a.type, decision: a.decision, at: a.at, current: (a.type === "plan" && a.hash === lead.plan?.hash) || (a.type === "pr" && a.hash === lead.report?.hash) })),
    communication: { repositoryLevel: ms2.level, requireMessagingDeny: cfg.ticket.requireMessagingDeny, lead: tk.messaging ? `${tk.messaging.level}${tk.messaging.level === "unverified" ? ` (${tk.messaging.why ?? ""})` : ""}` : "not checked", unrestrictedWorkers: workers.filter((w) => w.messaging?.level === "unverified").map((w) => `team ${w.team}`) },
    completion: { blueprint: lead.completion ? `${lead.completion.state}${lead.completion.failure ? `, last failure: ${lead.completion.failure.reason.slice(0, 100)}` : ""}` : lead.state === "COMPLETING" ? "running" : "not started", reportPrepared: !!lead.report, prState: lead.pr?.state ?? "none", ...(lead.pr ? { pr: { number: lead.pr.number, url: lead.pr.url, state: lead.pr.state, ci: lead.pr.ci } } : {}) },
    warnings,
  };
}

type HandoffRow = { kind: string; task?: string; at?: string; head?: string; commits?: number; files?: number };
function handoffEvents(store: Store): HandoffRow[] {
  try { return readFileSync(store.eventsFile, "utf8").split("\n").filter((l) => l.includes('"kind":"handoff"')).map((l) => { try { return JSON.parse(l) as HandoffRow; } catch { return null; } }).filter((x): x is HandoffRow => !!x); } catch { return []; }
}

function workerLines(w: WorkerFacts, detailed: boolean): string[] {
  const L = [`- team ${w.team} [${w.key}] ${w.title} — ${w.state} (authority: ${w.authority}), branch ${w.branch}${w.head ? ` @ ${shortHash(w.head)}` : ""}`];
  L.push(`    responsibility: owns ${w.ownership.join(", ") || "(nothing)"}; read-only ${w.readOnly.join(", ") || "(none)"}${w.criteria.length ? `; acceptance criteria ${w.criteria.join(", ")}` : ""}`);
  L.push(`    depends on: ${w.dependencies.length ? w.dependencies.map((d) => `${d.key} (${d.state})`).join(", ") : "nothing"}`);
  L.push(`    stages: ${w.stages.map((x) => `${x.state} ${dur(x.seconds)}`).join(" > ") || "none recorded"}`);
  L.push(`    verification: ${w.verification.recorded ? `${w.verification.passed ? "PASSED" : "NOT passed"} (${w.verification.requiredChecks} required check(s), ${w.verification.failedChecks} failed, ${w.verification.findings} finding(s))${w.verification.verifiedHead ? ` at ${shortHash(w.verification.verifiedHead)}` : ""}` : "none recorded"}`);
  L.push(`    scope check (${w.scope.how}): ${w.scope.checked ? `${w.scope.ok ? "within the delegated scope" : "VIOLATIONS"}, ${w.scope.commits} commit(s), ${w.scope.changedFiles} changed file(s)` : "not checked"}${w.scope.violations.length ? `\n${w.scope.violations.map((v) => `      - ${redact(v)}`).join("\n")}` : ""}`);
  L.push(`    hand-off: ${w.handoff ? (w.handoff.head ? `${w.handoff.commits} commit(s), ${w.handoff.files} file(s) at ${w.handoff.head}` : "recorded") : "not yet"}; integration: ${w.integration ? `into the ticket branch ${shortHash(w.integration.parentBefore)} -> ${shortHash(w.integration.parentAfter)} at ${w.integration.at}` : "not yet"}`);
  L.push(`    sessions: ${w.sessions.length ? w.sessions.map((x) => `#${x.generation} ${x.mode} ${x.status}${x.liveness ? ` (${x.liveness})` : ""}`).join("; ") : "none"}; native messaging: ${w.messaging ? w.messaging.level : "not seen"}; mail sent ${w.mail.sent}, received ${w.mail.received}, unread ${w.mail.unread}`);
  if (detailed) {
    for (const c of w.verification.checks) L.push(`      check [${c.status}]${c.required ? " (required)" : ""} ${c.name}`);
    L.push(`    path detail: ${w.sessions.filter((x) => x.note).map((x) => `#${x.generation}: ${redact(x.note ?? "")}`).join("; ") || "no session notes"}`);
  }
  return L;
}

/** The compact section the lead's FINAL report carries, and the body of the ticket-level report. */
export function ticketSectionLines(r: TicketReport): string[] {
  const done = r.workers.filter((w) => w.state === "INTEGRATED").length;
  const L = [
    `Ticket ${r.ticketId}: ${r.title}`, `Lead ${r.lead.team} (task ${r.lead.taskId}), ${r.lead.state}; ticket branch ${r.lead.branch} -> ${r.lead.target}${r.lead.head ? ` @ ${shortHash(r.lead.head)}` : ""}`, "",
    "### Approved plan and delegation",
    `- plan ${r.plan.version !== undefined ? `v${r.plan.version} (${shortHash(r.plan.hash ?? "")})` : "none"}: ${r.plan.approved ? `APPROVED${r.plan.approvedAt ? ` at ${r.plan.approvedAt}` : ""}` : "no current approval"}; split ${r.plan.proposalHash ? shortHash(r.plan.proposalHash) : "none (the lead works alone, as an ordinary team)"}${r.plan.proposalMatches === false ? " (delegation.json no longer matches)" : ""}`,
    `- workers: ${r.workers.length} (${done} integrated); integration order: ${r.plan.integrationOrder.join(" > ") || "n/a"}; contracts: ${r.plan.contracts.join(", ") || "none"}; ticket criteria: ${r.plan.criteria.join(", ") || "n/a"}`, "",
    "### Workers", ...(r.workers.length ? r.workers.flatMap((w) => workerLines(w, false)) : ["- none"]), "",
    "### Integrated verification and the lead's edit lock",
    `- integrated verification: ${r.integrated.verification.recorded ? `${r.integrated.verification.passed ? "PASSED" : "NOT passed"} (${r.integrated.verification.requiredChecks} required check(s), ${r.integrated.verification.findings} finding(s))${r.integrated.verification.stale ? "; the ticket branch has moved since: STALE" : ""}` : "none recorded yet (it follows the last integration)"}`,
    `- lead edit lock: ${r.integrated.lockedAreas} worker area(s) frozen now; violations found in Git: ${r.integrated.lockViolations.length ? r.integrated.lockViolations.map((v) => redact(v)).join(" | ") : "none"}; specification drift: ${r.integrated.specDrift ?? "none"}`, "",
    "### Communication",
    `- native messaging (SendMessage/ListAgents): repository level "${r.communication.repositoryLevel}"; lead session ${r.communication.lead}; workers not restricted: ${r.communication.unrestrictedWorkers.join(", ") || "none"}; ticket.requireMessagingDeny ${r.communication.requireMessagingDeny ? "ON" : "OFF (guard-only opt-out)"}`, "",
    "### Human approvals, Blueprint completion, pull request",
    `- approvals: ${r.approvals.map((a) => `${a.type} ${a.decision}${a.current ? " (current)" : ""} ${a.at}`).join("; ") || "none yet"}`,
    `- Blueprint /complete: ${r.completion.blueprint}; final report ${r.completion.reportPrepared ? "prepared" : "not prepared"}; pull request: ${r.completion.pr ? `${r.completion.pr.number !== undefined ? `#${r.completion.pr.number} ` : ""}${r.completion.pr.state ?? ""}${r.completion.pr.ci ? `, CI ${r.completion.pr.ci}` : ""}${r.completion.pr.url ? ` ${r.completion.pr.url}` : ""}` : "none yet"}`,
  ];
  for (const w of r.warnings) L.push(`- note: ${w}`);
  return L;
}

/** `esspi report T<n> [--worker team<N>|key] [--json]` */
export function ticketReportText(store: Store, scope: string, opts: { worker?: string; json?: boolean } = {}): string {
  const s = store.read(); const key = String(scope).replace(/^team/i, "").toUpperCase();
  const lead = ticketLeads(s).filter((t) => t.team === key).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!lead) return `${scope} is not a ticket lead. A lead is named T<number>, for example T1.`;
  const r = collectTicketReport(store, lead);
  if (opts.worker) {
    const w = r.workers.find((x) => x.key === opts.worker || x.team === String(opts.worker).replace(/^team/i, "") || x.taskId === opts.worker);
    if (!w) return `Ticket ${r.ticketId} has no worker '${opts.worker}'. Workers: ${r.workers.map((x) => `team${x.team} [${x.key}]`).join(", ") || "none"}.`;
    return opts.json ? JSON.stringify({ asOf: r.asOf, ticketId: r.ticketId, worker: w }, null, 2) : [`# Worker report: team ${w.team} [${w.key}] of ticket ${r.ticketId} (as of ${r.asOf}; facts from the engine and Git)`, "", ...workerLines(w, true)].join("\n");
  }
  if (opts.json) return JSON.stringify(r, null, 2);
  const m = computeTicketMetrics(store, lead, r.asOf);
  return [`# Ticket report: ${r.ticketId} (as of ${r.asOf}; facts from the engine's state and Git, nothing is taken from what a worker said)`, "", ...ticketSectionLines(r), "", `- timing: wall-clock ${dur(m.wallClock.totalSeconds)} (worker execution ${dur(m.wallClock.workerExecutionSeconds)} on the clock, ${dur(m.cumulative.workerExecutionSeconds)} cumulative); full figures: esspi metrics ${lead.team}`].join("\n");
}
