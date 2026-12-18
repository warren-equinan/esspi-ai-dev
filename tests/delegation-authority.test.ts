// Beta.14 Phase 2: engine-issued delegation authority. Positive path, then the negatives that matter:
// forged, cross-ticket, wrong identity, stale plan, scope expansion, revoked, delegation trying to be a human approval, and independent teams left alone.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { genuineDecision, isApproved, recordDecision, sign, signText, verifyText } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { upgradeForTickets, type SessionLister } from "../plugins/esspi-ai-dev/engine/compat.ts";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { hashOf, validateProposal } from "../plugins/esspi-ai-dev/engine/delegation.ts";
import { DELEGATION_GRANTS, HUMAN_ONLY, claimChildSlot, delegationSigOk, isDelegated, issueDelegations, owns, pickChildSlots, proposalLine, readOnlyPath, reconcileDelegations, revokeDelegation, revokeTicket, scopeHashOf, signDelegation, verifyDelegation } from "../plugins/esspi-ai-dev/engine/delegate.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import type { Approval, ApprovalType, Delegation } from "../plugins/esspi-ai-dev/engine/types.ts";
import { makeFixture } from "./helpers.ts";

const NO_SESSIONS: SessionLister = () => ({ ok: true, procs: [] });
const SHA = "a".repeat(64), FORK = "1".repeat(40), TICKET = "ABC-123", PARENT = "T-20261217-aaaaaaaa", PLAN_FILES = ["src/**", "docs/**", "tests/**"];
const proposal = (): any => ({
  v: 1, ticketId: TICKET, criteria: ["C1", "C2", "C3"], contracts: ["src/shared/types.ts"],
  children: [
    { key: "api", title: "API endpoint", ownership: ["src/api/**"], readOnly: ["src/shared/**"], dependsOn: [], criteria: ["C1", "C2"] },
    { key: "ui", title: "UI form", ownership: ["src/ui/**", "tests/ui/**"], dependsOn: ["api"], criteria: ["C3"] },
  ],
  integrationOrder: ["api", "ui"],
  rationale: "Two workers: the API and the UI own disjoint files; the UI waits for the API, so only the first wave runs alone.",
});
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const refused = (fn: () => unknown, re: RegExp, code?: string): void => assert.throws(fn, (e: any) => (code ? e.code === code : true) && re.test(String(e.message)), `expected a refusal matching ${re}`);

/** Team 1 is an INDEPENDENT team. Teams 2 and 3 become ticket children. T1 is the ticket lead. The state is already schema 3. */
function scene(opts: { schema2?: boolean } = {}) {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Independent" }); const c2 = startTeam(store, { team: "2", title: "Api" }); const c3 = startTeam(store, { team: "3", title: "Ui" });
  if (opts.schema2 !== false) upgradeForTickets(store, { lister: NO_SESSIONS });
  const leadWt = join(store.ctx.worktreesDir, "ticketT1-aaaaaaaa"); mkdirSync(join(leadWt, ".esspi", "run"), { recursive: true });
  store.mutate((s) => {
    s.tasks[PARENT] = { ...structuredClone(t1), id: PARENT, team: "T1", worktree: leadWt, runDir: join(leadWt, ".esspi", "run"), state: "DEVELOPING", plan: undefined, ticket: { role: "parent", ticketId: TICKET, ticketSha256: SHA, children: [] } };
    s.teams.T1 = { id: "T1", activeTaskId: PARENT };
    s.tasks[c2.id]!.ticket = { role: "child", ticketId: TICKET, parent: PARENT, key: "api" };
    s.tasks[c3.id]!.ticket = { role: "child", ticketId: TICKET, parent: PARENT, key: "ui" };
  });
  const hash = (p: unknown = proposal()): string => hashOf(p);                                          // what the plan text names (the engine re-validates the proposal itself when it issues)
  /** The ticket lead submits a plan whose text names the split. Returns the plan hash. (Mirrors what plan-submit does: text + files + spec contract.) */
  const submitPlan = (p: unknown = proposal(), note = "v1", files = PLAN_FILES): string => {
    const text = `# Ticket plan (${note})\nSplit the ticket across two workers.\n\n${proposalLine(hash(p))}\n`;
    const out = store.mutate((s) => { const par = s.tasks[PARENT]!; const file = join(par.runDir, `plan.${note}.md`); writeFileSync(file, text); const h = sha256(text + "\n#files:" + files.join(",") + "\n#spec-contract:none"); par.plan = { version: (par.plan?.version ?? 0) + 1, hash: h, file, submittedAt: new Date().toISOString(), files }; return h; });
    return out;
  };
  /** What the UserPromptSubmit hook does when the person types "approve": a signed approval record bound to the plan hash. */
  const approve = (approver = "developer", decision: Approval["decision"] = "approve", type: ApprovalType = "plan"): Approval => store.mutate((s) => {
    const par = s.tasks[PARENT]!; const rec = { id: `A-${s.approvals.length + 1}`, taskId: PARENT, team: "T1", type, decision, hash: par.plan!.hash, approver, at: new Date().toISOString() };
    const a: Approval = { ...rec, sig: sign(store, rec) }; s.approvals.push(a); return a;
  });
  const specs = () => { const s = store.read(); return [{ key: "api", t: s.tasks[c2.id]! }, { key: "ui", t: s.tasks[c3.id]! }].map(({ key, t }) => ({ key, childTaskId: t.id, childTeam: t.team, worktree: t.worktree, branch: t.branch, forkSha: FORK })); };
  const issue = (p: unknown = proposal(), children = specs()): Delegation[] => issueDelegations(store, { parentTaskId: PARENT, proposal: p, ticketSha256: SHA, children, pluginVersion: "0.1.0-beta.14" });
  const ready = (): Delegation[] => { submitPlan(); approve(); return issue(); };
  const edit = (fn: (s: ReturnType<typeof store.read>) => void): void => { store.mutate((s) => { fn(s); }); };
  /** Write the state file directly, bypassing Store.mutate: simulates tampering or an engine bug that the write-time reconcile would otherwise end first. */
  const raw = (fn: (s: ReturnType<typeof store.read>) => void): void => { const s = JSON.parse(readFileSync(store.stateFile, "utf8")); fn(s); writeFileSync(store.stateFile, JSON.stringify(s, null, 2) + "\n"); };
  const verify = (id: string) => verifyDelegation(store, store.read(), id);
  return { f, store, t1, c2, c3, submitPlan, approve, issue, ready, specs, edit, raw, verify, hash };
}

// ------------------------------------------------------------------------------------------------------------------ the positive path
test("issue: a person's approval of the ticket plan, naming this exact split, yields one signed, scoped delegation per child", () => {
  const w = scene(); w.submitPlan(); w.approve();
  const before = w.store.read().approvals.length;
  const ds = w.issue();
  assert.equal(ds.length, 2); assert.deepEqual(ds.map((d) => d.childKey).sort(), ["api", "ui"]);
  const api = ds.find((d) => d.childKey === "api")!;
  assert.equal(api.approver, "engine:ticket-plan"); assert.equal(api.status, "active"); assert.equal(api.childTaskId, w.c2.id); assert.equal(api.childTeam, "2"); assert.equal(api.parentTaskId, PARENT); assert.equal(api.ticketId, TICKET);
  assert.deepEqual(api.ownership, ["src/api/**"]); assert.deepEqual(api.readOnly, ["src/shared/**", "src/shared/types.ts"], "the parent's contract files are read-only for every worker"); assert.deepEqual(api.dependsOn, []);
  assert.equal(api.scopeHash, scopeHashOf(api.ownership, api.readOnly, api.dependsOn)); assert.equal(api.forkSha, FORK);
  const s = w.store.read();
  assert.equal(api.parentPlanHash, s.tasks[PARENT]!.plan!.hash); assert.equal(api.parentApprovalId, s.approvals[s.approvals.length - 1]!.id);
  assert.equal(s.approvals.length, before, "issuing a delegation records NO approval of any kind");
  assert.deepEqual(s.tasks[PARENT]!.ticket!.children, [w.c2.id, w.c3.id]);
  for (const d of ds) { assert.equal(delegationSigOk(w.store, d), true); const v = w.verify(d.childTaskId); assert.equal(v.ok, true, JSON.stringify(v)); assert.equal(isDelegated(w.store, s, d.childTaskId), true); }
  assert.equal(owns(api, "src/api/handlers/a.ts"), true); assert.equal(owns(api, "src/ui/a.ts"), false); assert.equal(owns(api, "src/shared/types.ts"), false);
  assert.equal(readOnlyPath(api, "src/shared/types.ts"), true); assert.equal(readOnlyPath(api, "src/api/a.ts"), false);
});

test("issue is idempotent for the same plan and split, and refuses a different split while delegations are active", () => {
  const w = scene(); const first = w.ready();
  assert.deepEqual(w.issue().map((d) => d.id), first.map((d) => d.id), "same plan + same split: the existing records, not new ones");
  assert.equal(w.store.read().delegations!.length, 2);
  const p = proposal(); p.children[0].ownership = ["src/api/**", "src/extra/**"];
  w.submitPlan(p, "v2");                                                                 // the lead resubmits a DIFFERENT split: the write itself ends the old authority
  const old = w.store.read().delegations!; assert.ok(old.every((d) => d.status === "superseded"), "the plan write superseded the old records, so no stale authority can stand beside a new split");
  assert.ok(old.every((d) => /plan|changed|replaced/i.test(d.endedReason ?? "")), "and says why");
  assert.ok(["api", "ui"].every((k) => w.store.read().delegations!.filter((d) => d.childKey === k).length === 1));
  w.approve();
  const fresh = w.issue(p); assert.equal(fresh.length, 2); assert.ok(fresh.every((d) => d.status === "active"));
  assert.equal(w.store.read().delegations!.filter((d) => d.status === "active").length, 2, "exactly one live record per child");
});

// ------------------------------------------------------------------------------------------------------------------ nothing is issued without a person, on schema 1, or with an invalid split
test("no delegation without the collaborative state: schema 1 is refused, and issuing never migrates by itself", () => {
  const w = scene({ schema2: false }); w.submitPlan(); w.approve();
  refused(() => w.issue(), /collaborative ticket state/, "SCHEMA_NOT_ACTIVE");
  assert.equal(w.store.read().schema, 1, "still schema 1: activation is a separate, checked step"); assert.equal(w.store.read().delegations, undefined);
});

test("no delegation without a genuine human approval of the CURRENT plan", () => {
  const w = scene(); w.submitPlan();
  refused(() => w.issue(), /has not approved/, "DELEGATION_REFUSED");                                  // no approval at all
  w.approve("developer", "revise"); refused(() => w.issue(), /has not approved/);                      // a revise is not an approval
  w.approve("developer", "reject"); refused(() => w.issue(), /has not approved/);
  w.approve(); assert.equal(w.issue().length, 2);
  const x = scene(); x.submitPlan(); x.approve(); x.submitPlan(proposal(), "v2");                      // approved v1, then the plan was replaced
  refused(() => x.issue(), /changed after it was approved/);
  const y = scene(); y.submitPlan(); y.approve();                                                      // a forged approval: right shape, wrong signature
  y.edit((s) => { s.approvals[s.approvals.length - 1]!.sig = "0".repeat(64); }); refused(() => y.issue(), /signature check/, "DELEGATION_REFUSED");
  const z = scene(); z.submitPlan(); z.approve();                                                      // a tampered approval: signature was valid for another decision
  z.edit((s) => { s.approvals[s.approvals.length - 1]!.approver = "someone-else"; }); refused(() => z.issue(), /signature check/);
});

test("an approval that names an engine identity is never a person's approval", () => {
  const w = scene(); w.submitPlan(); const a = w.approve("engine:ticket-plan");                        // even correctly signed with the real key
  assert.equal(genuineDecision(w.store, w.store.read(), PARENT, a.id), undefined);
  refused(() => w.issue(), /not made by a person/, "DELEGATION_REFUSED");
  const res = recordDecision(w.store, { team: "T1", type: "plan", decision: "approve", approver: "engine:ticket-plan" });
  assert.equal(res.ok, false); assert.match(res.message, /'engine:' identities cannot approve/);
});

test("the plan the person approved must NAME this split: missing line, different split, edited plan file", () => {
  const w = scene();
  const p = proposal(); w.submitPlan(p); w.approve();
  const widened = proposal(); widened.children[0].ownership = ["src/api/**", "src/ui/secret/**"]; widened.children[1].ownership = ["tests/ui/**"];
  refused(() => w.issue(widened), /does not name this split/, "DELEGATION_REFUSED");                    // a split the person never saw
  const lineless = scene(); lineless.edit((s) => { const par = s.tasks[PARENT]!; const text = "# plan with no split line\nBuild it.\n"; const file = join(par.runDir, "p.md"); writeFileSync(file, text); par.plan = { version: 1, hash: sha256(text + "\n#files:" + PLAN_FILES.join(",") + "\n#spec-contract:none"), file, submittedAt: "x", files: PLAN_FILES }; });
  lineless.approve(); refused(() => lineless.issue(), /does not name this split/);
  const edited = scene(); edited.submitPlan(); edited.approve();
  edited.edit((s) => { writeFileSync(s.tasks[PARENT]!.plan!.file, `# edited after approval\n${proposalLine(edited.hash())}\nplus an unapproved sentence\n`); });
  refused(() => edited.issue(), /cannot be read back unchanged/);
  const gone = scene(); gone.submitPlan(); gone.approve(); gone.edit((s) => { s.tasks[PARENT]!.plan!.file = join(gone.f.root, "missing.md"); }); refused(() => gone.issue(), /cannot be read back unchanged/);
});

test("an invalid proposal is refused with every problem listed, and nothing is written", () => {
  const w = scene(); const p = proposal(); p.children[1].ownership = ["src/api/**"]; p.children[0].criteria = ["C9"];
  w.submitPlan(p as unknown); w.approve();
  assert.throws(() => w.issue(p), (e: any) => e.code === "DELEGATION_INVALID" && /two children may not own the same path/.test(e.message) && /unknown criterion 'C9'/.test(e.message));
  assert.equal(w.store.read().delegations, undefined);
});

test("worker scope cannot be expanded beyond the approved plan's files, even by a proposal the person approved", () => {
  const w = scene(); const p = proposal(); p.children[0].ownership = ["scripts/deploy/**"];
  const files = ["src/**", "tests/**"];                                                                // the approved plan does not cover scripts/
  w.submitPlan(proposal(), "v1", files); w.approve();
  assert.throws(() => w.issue(p), (e: any) => e.code === "DELEGATION_INVALID" && /outside the files of the approved plan/.test(e.message));
});

// ------------------------------------------------------------------------------------------------------------------ identity binding
test("children must be genuine ticket children of THIS parent, in their own slot: an independent team's task can never be delegated to", () => {
  const w = scene(); w.submitPlan(); w.approve();
  const bad = (mut: (c: ReturnType<typeof w.specs>) => void, re: RegExp, code = "DELEGATION_REFUSED"): void => { const c = w.specs(); mut(c); refused(() => w.issue(proposal(), c), re, code); };
  bad((c) => { c[0]!.childTaskId = w.t1.id; c[0]!.childTeam = "1"; c[0]!.worktree = w.t1.worktree; c[0]!.branch = w.t1.branch; }, /not child 'api' of this ticket \(an independent team's task can never be delegated to\)/);
  bad((c) => { c[0]!.childTeam = "9"; }, /does not match its task's team/);
  bad((c) => { c[0]!.childTeam = "T1"; }, /not a development team slot/);
  bad((c) => { c[0]!.childTeam = "team2"; }, /not a development team slot/);
  bad((c) => { c[0]!.worktree = "/tmp/elsewhere"; }, /does not match its task's team, worktree and branch/);
  bad((c) => { c[0]!.branch = "feature/other"; }, /does not match its task's team, worktree and branch/);
  bad((c) => { c[0]!.childTaskId = "T-20261217-00000000"; }, /does not exist/);
  bad((c) => { c[1]!.childTaskId = c[0]!.childTaskId; c[1]!.childTeam = c[0]!.childTeam; }, /two children share a team or a task/);
  bad((c) => { c[0]!.forkSha = "xyz"; }, /no valid fork commit/);
  bad((c) => { c.pop(); }, /one to one/);
  bad((c) => { c[0]!.key = "nope"; }, /not a child of the proposal/);
  w.edit((s) => { s.teams["2"]!.activeTaskId = null; }); refused(() => w.issue(), /not held by child 'api'/);                               // slot not held
  w.edit((s) => { s.teams["2"]!.activeTaskId = w.c2.id; });
  w.edit((s) => { s.tasks[w.c2.id]!.ticket!.key = "ui"; }); refused(() => w.issue(), /not child 'api'/);                                     // the child record names another key
  w.edit((s) => { s.tasks[w.c2.id]!.ticket!.key = "api"; s.tasks[w.c2.id]!.state = "CANCELLED"; }); refused(() => w.issue(), /CANCELLED/);
  w.edit((s) => { s.tasks[w.c2.id]!.state = "DEVELOPING"; });
  assert.equal(w.issue().length, 2, "after the bad inputs are put right the same state is accepted: nothing was left half done");
});

test("cross-ticket: a child of another ticket, or a parent of another ticket, is never accepted", () => {
  const a = scene(); a.submitPlan(); a.approve();
  a.edit((s) => { s.tasks[a.c3.id]!.ticket!.ticketId = "XYZ-9"; }); refused(() => a.issue(), /not child 'ui'/);
  const b = scene(); b.submitPlan(); b.approve(); b.edit((s) => { s.tasks[b.c3.id]!.ticket!.parent = "T-20261217-bbbbbbbb"; }); refused(() => b.issue(), /not child 'ui'/);
  const c = scene(); const ds = c.ready();                                                              // issued, THEN the ticket identity of a child or the parent changes
  c.edit((s) => { s.tasks[c.c3.id]!.ticket!.ticketId = "XYZ-9"; });
  const v = c.verify(c.c3.id); assert.equal(v.ok, false); assert.equal((v as any).code, "WRONG_CHILD");
  c.edit((s) => { s.tasks[c.c3.id]!.ticket!.ticketId = TICKET; s.tasks[PARENT]!.ticket!.ticketId = "XYZ-9"; });
  assert.equal(c.verify(c.c2.id).ok, false); assert.equal((c.verify(c.c2.id) as any).code, "CROSS_TICKET");
  c.edit((s) => { s.tasks[PARENT]!.ticket!.ticketId = TICKET; }); assert.equal(c.verify(c.c2.id).ok, true, "and back: the binding is re-derived, not remembered");
  assert.equal(ds.length, 2);
  const d = scene(); d.submitPlan(); d.approve();                                                       // the proposal names a different ticket than the plan's
  const p = proposal(); p.ticketId = "OTHER-1"; refused(() => d.issue(p), /proposal is for ticket OTHER-1/);
  const e = scene(); e.submitPlan(); e.approve(); e.edit((s) => { s.tasks[PARENT]!.ticket!.ticketSha256 = "b".repeat(64); }); refused(() => e.issue(), /ticket file changed/);
});

test("wrong parent or child identity on an engine-signed record is still caught (defence in depth against an engine bug)", () => {
  const w = scene(); const [api] = w.ready().filter((d) => d.childKey === "api");
  const resign = (mut: (d: Delegation) => void): void => w.raw((s) => { const d = s.delegations!.find((x) => x.id === api!.id)!; mut(d); const { sig: _s, ...rest } = d; d.sig = signDelegation(w.store, rest); });
  const code = (): string => (w.verify(w.c2.id) as any).code ?? "ok";
  assert.equal(code(), "ok");
  resign((d) => { d.childTeam = "3"; }); assert.equal(code(), "WRONG_CHILD");
  resign((d) => { d.childTeam = "2"; d.childKey = "ui"; }); assert.equal(code(), "WRONG_CHILD");
  resign((d) => { d.childKey = "api"; d.childTaskId = w.c3.id; }); assert.equal(w.verify(w.c2.id).ok, false, "re-pointing a delegation at the other child leaves the first with none"); assert.equal(code(), "NO_DELEGATION");
  assert.equal((w.verify(w.c3.id) as any).code, "AMBIGUOUS", "and the second would have two: refused");
  resign((d) => { d.childTaskId = w.c2.id; d.parentTaskId = "T-20261217-cccccccc"; }); assert.equal(code(), "WRONG_CHILD", "the child's own record names a different parent");
  w.raw((s) => { s.tasks[w.c2.id]!.ticket!.parent = "T-20261217-cccccccc"; }); assert.equal(code(), "NO_PARENT", "and with the child record agreeing, the parent still has to exist"); w.raw((s) => { s.tasks[w.c2.id]!.ticket!.parent = PARENT; });
  resign((d) => { d.parentTaskId = PARENT; d.worktree = "/elsewhere"; }); assert.equal(code(), "WRONG_CHILD");
  resign((d) => { d.worktree = w.c2.worktree; d.branch = "main"; }); assert.equal(code(), "WRONG_CHILD");
  resign((d) => { d.branch = w.c2.branch; d.childTeam = "T1"; }); assert.equal(code(), "WRONG_CHILD", "a ticket lead id is never a child team");
  resign((d) => { d.childTeam = "2"; d.approver = "developer" as never; }); assert.equal(code(), "FORGED", "only the engine identity is accepted");
  resign((d) => { d.approver = "engine:ticket-plan"; (d as any).v = 2; }); assert.equal(code(), "FORGED");
  resign((d) => { (d as any).v = 1; }); assert.equal(code(), "ok");
  w.raw((s) => { s.teams["2"]!.activeTaskId = null; }); assert.equal(code(), "SLOT_MISMATCH");
});

// ------------------------------------------------------------------------------------------------------------------ forged records
test("forged delegations: edited, copied, unsigned, invented, resurrected - all refused", () => {
  const w = scene(); const [api, ui] = w.ready().sort((a, b) => a.childKey.localeCompare(b.childKey)) as [Delegation, Delegation];
  const code = (id: string): string => (w.verify(id) as any).code ?? "ok";
  const patch = (fn: (d: Delegation) => void): void => w.raw((s) => { fn(s.delegations!.find((x) => x.id === api.id)!); });
  patch((d) => { d.ownership.push("src/ui/**"); });                              assert.equal(code(w.c2.id), "FORGED", "widened ownership, old signature");
  patch((d) => { d.ownership = ["src/api/**"]; d.readOnly = []; });              assert.equal(code(w.c2.id), "FORGED", "dropped read-only paths");
  patch((d) => { d.readOnly = api.readOnly; d.sig = ui.sig; });                  assert.equal(code(w.c2.id), "FORGED", "another delegation's signature");
  patch((d) => { d.sig = ""; });                                                 assert.equal(code(w.c2.id), "FORGED", "no signature");
  patch((d) => { (d as any).sig = undefined; });                                 assert.equal(code(w.c2.id), "FORGED");
  patch((d) => { d.sig = "zz"; });                                               assert.equal(code(w.c2.id), "FORGED", "not hex");
  patch((d) => { d.sig = api.sig; d.parentPlanHash = "f".repeat(64); });         assert.equal(code(w.c2.id), "FORGED", "re-targeted at a different plan");
  patch((d) => { d.parentPlanHash = api.parentPlanHash; d.forkSha = "2".repeat(40); }); assert.equal(code(w.c2.id), "FORGED", "moved fork point");
  patch((d) => { d.forkSha = api.forkSha; }); assert.equal(code(w.c2.id), "ok", "put right again, it verifies: the record is what the engine signed");
  // a record invented from nothing, signed with a different key (another repository's)
  const other = scene(); const d2 = other.ready()[0]!;
  w.raw((s) => { s.delegations = s.delegations!.filter((x) => x.id !== api.id); s.delegations.push({ ...d2, childTaskId: w.c2.id, childTeam: "2" }); });
  assert.equal(code(w.c2.id), "FORGED", "a delegation signed by another repository's key");
  w.raw((s) => { s.delegations = [{ ...api, id: "D-handmade", sig: "a".repeat(64) } as Delegation]; }); assert.equal(code(w.c2.id), "FORGED", "a hand-written record");
  w.raw((s) => { s.delegations = [api, ui]; });
  // resurrect an ended delegation by editing its status
  revokeDelegation(w.store, w.c2.id, "test"); assert.equal(code(w.c2.id), "ENDED");
  patch((d) => { d.status = "active"; delete d.endedAt; delete d.endedReason; }); assert.equal(code(w.c2.id), "FORGED", "an ended record cannot be re-activated by editing it");
  w.raw((s) => { s.delegations = [api, ui]; });                                                    // restoring the ORIGINAL signed active record is a rollback of state.json, which the state guard prevents (see doc); the plan binding still applies:
  assert.equal(code(w.c2.id), "ok");
  w.raw((s) => { s.tasks[PARENT]!.plan!.hash = "e".repeat(64); }); assert.equal(code(w.c2.id), "STALE_PLAN");
});

// ------------------------------------------------------------------------------------------------------------------ stale plans
test("stale parent plan: a resubmitted, rejected or replaced plan ends every delegation that came from the old one", () => {
  const w = scene(); const ds = w.ready(); assert.equal(w.verify(w.c2.id).ok, true);
  w.submitPlan(proposal(), "v2");                                                                         // the lead resubmitted: the write itself ends v1's authority
  const v = w.verify(w.c2.id); assert.equal(v.ok, false); assert.equal((v as any).code, "ENDED");
  assert.equal(w.verify(w.c3.id).ok, false);
  const after = w.store.read().delegations!; assert.deepEqual(after.map((d) => d.id).sort(), ds.map((d) => d.id).sort());
  assert.ok(after.every((d) => d.status === "superseded" && d.endedReason && d.endedAt)); assert.ok(after.every((d) => delegationSigOk(w.store, d)), "ending a record re-signs it");
  for (const id of [w.c2.id, w.c3.id]) { const t = w.store.read().tasks[id]!; assert.equal(t.state, "PAUSED", "a worker whose authority ended is paused, not left running"); assert.ok(t.blockedReason, "with a reason"); }
  assert.deepEqual(reconcileDelegations(w.store), { superseded: [], revoked: [] }, "the write already did it");
  w.approve();                                                                                            // approving v2 does NOT bring the old records back
  assert.equal(w.verify(w.c2.id).ok, false); assert.equal((w.verify(w.c2.id) as any).code, "ENDED");
  const again = w.issue(); assert.equal(again.length, 2, "a fresh, explicit issue for the approved v2 is what grants authority");
  assert.ok(again.every((d) => d.parentPlanHash === w.store.read().tasks[PARENT]!.plan!.hash)); assert.equal(w.verify(w.c2.id).ok, true);
  assert.deepEqual(reconcileDelegations(w.store), { superseded: [], revoked: [] }, "reconcile touches nothing that still stands");
});

test("a later 'revise' or 'reject' of the ticket plan withdraws authority without a new plan hash", () => {
  const w = scene(); w.ready();
  w.approve("developer", "revise"); assert.equal((w.verify(w.c2.id) as any).code, "ENDED");
  assert.equal(w.store.read().delegations!.filter((d) => d.status === "superseded").length, 2); assert.equal(w.store.read().tasks[w.c2.id]!.state, "PAUSED");
  const x = scene(); x.ready(); x.approve("developer", "reject"); assert.equal(x.verify(x.c3.id).ok, false); assert.equal(x.store.read().delegations!.filter((d) => d.status !== "active").length, 2);
});

test("a parent or child that ends takes its delegations with it", () => {
  const w = scene(); w.ready();
  w.edit((s) => { s.tasks[w.c2.id]!.state = "CANCELLED"; }); assert.equal((w.verify(w.c2.id) as any).code, "ENDED"); assert.equal(w.verify(w.c3.id).ok, true, "the other child is unaffected");
  assert.equal(w.store.read().delegations!.filter((d) => d.status === "revoked").length, 1); assert.equal(w.store.read().tasks[w.c2.id]!.state, "CANCELLED", "a child that ended on its own is not 'paused'");
  w.edit((s) => { s.tasks[PARENT]!.state = "CANCELLED"; }); assert.equal((w.verify(w.c3.id) as any).code, "ENDED");
  assert.ok(w.store.read().delegations!.every((d) => d.status !== "active")); assert.equal(reconcileDelegations(w.store).revoked.length, 0);
  // Same facts reached WITHOUT going through the write path (hand-edited or corrupted state): verify still refuses on its own, and reconcile ends them.
  const x = scene(); x.ready(); x.raw((s) => { delete s.tasks[PARENT]; }); assert.equal((x.verify(x.c2.id) as any).code, "NO_PARENT"); assert.equal(reconcileDelegations(x.store).revoked.length, 2);
  const z = scene(); z.ready(); z.raw((s) => { s.tasks[z.c2.id]!.state = "CANCELLED"; }); assert.equal((z.verify(z.c2.id) as any).code, "CHILD_ENDED");
  const q = scene(); q.ready(); q.raw((s) => { s.tasks[PARENT]!.state = "CANCELLED"; }); assert.equal((q.verify(q.c3.id) as any).code, "PARENT_ENDED");
  const y = scene(); y.ready(); y.raw((s) => { s.delegations![0]!.sig = "0".repeat(64); }); assert.equal(reconcileDelegations(y.store).revoked.length, 1, "a record that fails its signature is ended, not trusted");
});

// ------------------------------------------------------------------------------------------------------------------ revocation
test("revocation: one child, or the whole ticket; revoked authority stays revoked", () => {
  const w = scene(); w.ready();
  assert.equal(revokeDelegation(w.store, w.c2.id, "worker stopped by the person"), true); assert.equal(revokeDelegation(w.store, w.c2.id, "again"), false, "already ended");
  assert.equal((w.verify(w.c2.id) as any).code, "ENDED"); assert.match((w.verify(w.c2.id) as any).reason, /worker stopped by the person/); assert.equal(w.verify(w.c3.id).ok, true);
  const d = w.store.read().delegations!.find((x) => x.childTaskId === w.c2.id)!; assert.equal(d.status, "revoked"); assert.equal(d.endedReason, "worker stopped by the person"); assert.equal(delegationSigOk(w.store, d), true);
  assert.equal(revokeTicket(w.store, PARENT, "ticket abandoned"), 1); assert.equal(w.verify(w.c3.id).ok, false);
  assert.equal(revokeTicket(w.store, PARENT, "again"), 0);
  refused(() => w.issue(), /were revoked\. The person must approve the plan again/, "DELEGATION_REFUSED");   // asking the engine again does not undo a revocation
  w.approve(); assert.equal(w.issue().length, 2, "only a NEW approval by the person brings authority back"); assert.equal(w.verify(w.c2.id).ok, true);
});

// ------------------------------------------------------------------------------------------------------------------ delegation is not a human approval
test("a delegation never satisfies a human approval gate, in any form", () => {
  const w = scene(); const ds = w.ready(); const child = w.store.read().tasks[w.c2.id]!; const d = ds.find((x) => x.childKey === "api")!;
  assert.equal(w.verify(child.id).ok, true, "the child IS delegated");
  const s = () => w.store.read();
  for (const type of HUMAN_ONLY) for (const hash of [child.plan?.hash ?? "", d.parentPlanHash, d.proposalHash, d.scopeHash, d.id, "x"]) assert.equal(isApproved(s(), child, type, hash, w.store), false, `delegated child: ${type} is not approved`);
  assert.equal(s().approvals.filter((a) => a.taskId === child.id).length, 0, "the child has no approval records");
  assert.deepEqual(HUMAN_ONLY.filter((t) => (DELEGATION_GRANTS as readonly string[]).includes(t)), [], "no human decision is among what a delegation grants");
  // injecting a delegation signature into an approval record
  for (const approver of ["engine:ticket-plan", "developer"]) {
    w.edit((x) => { x.approvals.push({ id: "A-inj", taskId: child.id, team: "2", type: "plan", decision: "approve", hash: "h", approver, at: "t", sig: d.sig }); });
    assert.equal(isApproved(s(), child, "plan", "h", w.store), false, `delegation signature in an approval (${approver})`); assert.equal(genuineDecision(w.store, s(), child.id, "A-inj"), undefined);
    w.edit((x) => { x.approvals = x.approvals.filter((a) => a.id !== "A-inj"); });
  }
  // an engine-identity approval, correctly signed, still is not one
  w.edit((x) => { const rec = { id: "A-eng", taskId: child.id, team: "2", type: "plan" as const, decision: "approve" as const, hash: "h", approver: "engine:ticket-plan", at: "t" }; x.approvals.push({ ...rec, sig: sign(w.store, rec) }); });
  assert.equal(isApproved(s(), child, "plan", "h", w.store), false); assert.equal(genuineDecision(w.store, s(), child.id, "A-eng"), undefined);
  // domain separation: the two kinds of signature cannot stand in for each other
  const payload = JSON.stringify(["A-x", child.id, "2", "plan", "approve", "h", "", "engine:ticket-plan", "t"]);
  assert.equal(verifyText(w.store, payload, d.sig), false); assert.notEqual(signText(w.store, payload), d.sig);
  const { sig: _x, ...rest } = d; assert.equal(verifyText(w.store, JSON.stringify(rest), d.sig), false, "the delegation signature needs its own domain prefix");
  // and the child still cannot act before its OWN human plan approval: a delegated child is held by the same gates as an independent team
  const dec = decide({ tool_name: "Write", tool_input: { file_path: join(child.worktree, "src", "api", "a.ts"), content: "x" }, cwd: child.worktree });
  assert.equal(dec.decision, "deny", "no code before the child's own approved plan, delegation or not");
  const rec = recordDecision(w.store, { team: "2", type: "plan", decision: "approve" });
  assert.equal(rec.ok, false, "a plan decision on the child is refused while it is not waiting for one (delegation does not change its state)"); assert.match(rec.message, /not waiting for a plan decision/);
  assert.equal(s().tasks[child.id]!.state, child.state);
});

// ------------------------------------------------------------------------------------------------------------------ independent teams
test("independent teams: never given a delegation, never displaced, never counted as a ticket child", () => {
  const w = scene(); w.ready(); const t1 = w.t1; const s = w.store.read();
  assert.equal((w.verify(t1.id) as any).code, "NO_DELEGATION"); assert.equal(isDelegated(w.store, s, t1.id), false);
  // slots
  assert.deepEqual(pickChildSlots(s, 2), ["4", "5"], "1, 2 and 3 hold work: the next free slots are taken, in order");
  assert.equal(pickChildSlots(s, 0), null); assert.equal(pickChildSlots(s, -1), null); assert.equal(pickChildSlots(s, 1.5), null);
  assert.equal(pickChildSlots(s, 2, 4), null, "a repository-wide ceiling of 4 leaves room for one more, not two"); assert.deepEqual(pickChildSlots(s, 1, 4), ["4"]);
  w.edit((x) => { x.teams["4"] = { id: "4", activeTaskId: "T-20261217-ghost000" }; });                      // a slot that names a task nobody can find is occupied, not free
  assert.deepEqual(pickChildSlots(w.store.read(), 1), ["5"]);
  refused(() => w.edit((x) => { claimChildSlot(x, "1", "T-x"); }), /in use/, "SLOT_OCCUPIED");
  refused(() => w.edit((x) => { claimChildSlot(x, "4", "T-x"); }), /in use/, "SLOT_OCCUPIED");
  refused(() => w.edit((x) => { claimChildSlot(x, "T1", "T-x"); }), /not a development team slot/, "BAD_TEAM");
  refused(() => w.edit((x) => { claimChildSlot(x, "team5", "T-x"); }), /not a development team slot/, "BAD_TEAM");
  w.edit((x) => { claimChildSlot(x, "5", "T-20261217-child555"); }); assert.equal(w.store.read().teams["5"]!.activeTaskId, "T-20261217-child555");
  assert.equal(w.store.read().teams["1"]!.activeTaskId, t1.id, "team 1 still holds its own task");
  // a slot whose task finished is free again (as for any team)
  w.edit((x) => { x.tasks[w.c3.id]!.state = "COMPLETED"; x.teams["3"]!.activeTaskId = null; }); assert.deepEqual(pickChildSlots(w.store.read(), 1), ["3"]);
  // a task that still holds the team number blocks it even when the slot record was cleared
  w.edit((x) => { x.tasks[w.c3.id]!.state = "DEVELOPING"; }); assert.deepEqual(pickChildSlots(w.store.read(), 1), ["6"]);
});

test("an independent team keeps working normally while delegations exist, and when they end", () => {
  const w = scene(); w.ready();
  const own = (cmd: string) => decide({ tool_name: "Bash", tool_input: { command: cmd }, cwd: w.t1.worktree }).decision;
  assert.equal(own("git status"), "allow"); assert.equal(own("esspi advance team1 VERIFYING"), "allow"); assert.equal(own("esspi report team2 --final"), "deny", "another team's report is still refused");
  assert.equal(decide({ tool_name: "Write", tool_input: { file_path: join(w.t1.worktree, "x.txt"), content: "x" }, cwd: w.t1.worktree }).decision, "deny", "no code before approval, as always");
  const before = JSON.stringify(w.store.read().tasks[w.t1.id]);
  revokeTicket(w.store, PARENT, "cleanup"); reconcileDelegations(w.store);
  assert.equal(JSON.stringify(w.store.read().tasks[w.t1.id]), before, "ending a ticket's delegations never touches an independent team's task");
  assert.equal(w.store.read().teams["1"]!.activeTaskId, w.t1.id);
});
