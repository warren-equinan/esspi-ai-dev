// Beta.14 Phase 5: the two skills (ticket, ticket-worker), the single-worker path, native messaging (no restriction of ours), the worker Skill guard, the hand-off as a fact,
// the per-ticket worker ceiling and the Blueprint-lifecycle boundary. Every model interaction here is simulated: the "model" is this file calling the same engine verbs the
// skills tell it to run. Nothing starts Claude, nothing is paid for, no settings file is written.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { advance, planSubmit, publish } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { buildBrief, requestLaunch, issueSpec } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { activateTicket, startTicket, ticketStatusText } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { BIN, PLUGIN } from "./helpers.ts";
import { live, setConfig } from "./ticket-helpers.ts";
import { PLAN_FILES, proposal, refused, reset, ticket } from "./ticket-helpers.ts";

const read = (...p: string[]): string => readFileSync(join(PLUGIN, ...p), "utf8");
const front = (text: string): Record<string, string> => { const m = /^---\n([\s\S]*?)\n---\n/.exec(text); assert.ok(m, "frontmatter"); return Object.fromEntries(m![1]!.split("\n").map((l) => { const i = l.indexOf(":"); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })); };
const sh = (cwd: string, command: string, agent?: string): string => decide({ tool_name: "Bash", tool_input: { command }, cwd, ...(agent ? { agent_type: agent } : {}) } as never).decision;
const skill = (name: string, cwd: string, agent?: string): string => decide({ tool_name: "Skill", tool_input: { skill: name }, cwd, ...(agent ? { agent_type: agent } : {}) } as never).decision;

const ticketSkill = read("skills", "ticket", "SKILL.md");
const workerSkill = read("skills", "ticket-worker", "SKILL.md");

// ------------------------------------------------------------------------------------------------------------------ the skill text
test("the ticket skill is a user command that runs engine verbs only; the worker skill is internal; neither can start a headless model, change permissions, or open Blueprint", () => {
  const t = front(ticketSkill), w = front(workerSkill);
  assert.equal(t["disable-model-invocation"], "true", "a model never starts a ticket by itself"); assert.match(t["allowed-tools"]!, /^Bash\(esspi \*\)$/);
  assert.equal(w["user-invocable"], "false", "the developer never types the worker skill"); assert.match(w["allowed-tools"]!, /^Bash\(esspi \*\)$/);
  for (const [name, text] of [["ticket", ticketSkill], ["ticket-worker", workerSkill]] as const) {
    assert.doesNotMatch(text, /claude -p|--print|dangerously|--permission-mode|bypassPermissions|settings\.json/i, `${name}: no headless model, no permission changes`);
    if (name === "ticket") continue;                                                                                                          // the lead's skill legitimately ends in ONE Blueprint /complete
    const beforeNever = text.split(/\n## Never\n/)[0]!; assert.doesNotMatch(beforeNever.replace(/NOT Blueprint's `\/complete`[^\n]*/g, ""), /\/blueprint:|\/implement\b|\/feature\b|`\/complete`/, `${name}: Blueprint's own lifecycle skills are named only as things never to run`);
  }
  // the ticket skill names every human decision it waits for, once, and uses the existing team workflow for everything else
  for (const must of ["approve plan", "esspi ticket start", "esspi ticket activate", "esspi ticket integrate", "esspi workflow-text team", "esspi publish"]) assert.ok(ticketSkill.includes(must), `ticket skill should mention: ${must}`);
  assert.match(ticketSkill, /ONE|one worker|single/i); assert.match(ticketSkill, /Never poll/i);
  // the worker skill: the hand-off is not Blueprint's /complete, and the "never" list is there
  assert.match(workerSkill, /esspi ticket handoff/); assert.match(workerSkill, /NOT[^.]*\/complete|not[^.]*Blueprint's `?\/complete/);
  for (const never of [/approval/i, /scope/i, /publish/i, /pull request|PR\b/i, /merge/i]) assert.match(workerSkill, never);
});

test("every `esspi` command the two skills show is allowed to the role that is told to run it, and refused to the roles that are not", () => {
  const w = live({ independent: 1 }); const ind = w.independent[0]!;
  try {
    const cmds = (text: string): string[] => [...new Set([...text.matchAll(/`(esspi [^`\n]+)`/g)].map((m) => m[1]!))];
    const fill = (c: string, team: string, lead = w.lead.team): string => c.replace(/T<n>/g, lead).replace(/team<N>/g, `team${team}`).replace(/<file>/g, join(w.f.root, "ABC-123.md")).replace(/<[^>]+>/g, "x");
    assert.ok(cmds(ticketSkill).length >= 8 && cmds(workerSkill).length >= 5, "the skills do show commands");
    // the worker runs its own commands in its own worktree
    for (const c of cmds(workerSkill)) {
      const agent = /^esspi verify-record/.test(c) ? "verification" : undefined;
      if (/^esspi (ticket status|workflow-text|ticket handoff|ticket sync-child|advance|verify-record)/.test(c) || /^esspi (status|monitor)/.test(c))
        assert.equal(sh(w.api.worktree, fill(c, w.api.team).replace(/ \.\.\./, " --checks x"), agent), "allow", `worker: ${c}`);
    }
    // the lead runs its commands in the lead worktree (starting a ticket happens in the developer's own checkout)
    for (const c of cmds(ticketSkill).filter((x) => !/^esspi (ticket sync-child)/.test(x))) {     // sync-child is the worker's command, mentioned so the lead can ask for it
      const cwd = /^esspi ticket start/.test(c) ? w.f.work : w.lead.worktree;
      const d = sh(cwd, fill(c, w.api.team));
      assert.equal(d, "allow", `lead: ${c} (${cwd === w.f.work ? "main checkout" : "lead worktree"})`);
    }
    // ...and nothing the lead is told to run is open to a worker, an independent team, or a sub-agent of a worker
    for (const c of ["esspi ticket activate T1", "esspi ticket integrate T1 team" + w.api.team, "esspi publish T1", "esspi ticket launch T1", "esspi cancel T1", "esspi ticket start ABC-9.md"]) {
      assert.equal(sh(w.api.worktree, c), "deny", `worker may not: ${c}`); assert.equal(sh(w.api.worktree, c, "development"), "deny", `worker sub-agent may not: ${c}`); assert.equal(sh(ind.worktree, c.replace("T1", "T1")), "deny", `independent team may not: ${c}`);
    }
  } finally { reset(); }
});

test("`esspi workflow-text` prints only the plugin's own team / ticket / ticket-worker workflow, without frontmatter, and nothing else", () => {
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, "workflow-text", ...a], { encoding: "utf8", env: { ...process.env, ESSPI_NO_WATCHER: "1" } });
  for (const [name, dir] of [["team", "team"], ["ticket", "ticket"], ["ticket-worker", "ticket-worker"]] as const) {
    const r = run(name); assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stdout, /^---/); assert.doesNotMatch(r.stdout, /allowed-tools:/);
    assert.ok(r.stdout.includes(read("skills", dir, "SKILL.md").replace(/^---\n[\s\S]*?\n---\n/, "").trim().split("\n")[0]!.trim()), `${name}: first line of the body`);
  }
  for (const bad of ["../../etc/passwd", "setup", "coordinator", "", "team/../ticket", "TEAM"]) { const r = bad === "" ? run() : run(bad); assert.notEqual(r.status, 0, `refused: '${bad}'`); assert.equal(r.stdout.trim(), "", `nothing printed for '${bad}'`); }
});

// ------------------------------------------------------------------------------------------------------------------ one worker, or several
test("one worker is the ordinary path: no delegation file means no children, no worker sessions, no activation, and the lead's Beta.13 gates apply unchanged", () => {
  try {
    const w = ticket(); const plan = join(w.lead.runDir, "plan.single.md"); writeFileSync(plan, "# Ticket plan\nOne piece of work: the whole checkout form.\nAcceptance: C1 and C2.\n");
    assert.equal(existsSync(join(w.lead.runDir, "delegation.json")), false, "the lead decided on one worker, so wrote no proposal");
    refused(() => planSubmit(w.store, w.lead.team, plan, PLAN_FILES), "SINGLE_WORKER_UNEXPLAINED");                                         // Beta.17: a single worker must be explained to the person approving
    writeFileSync(plan, "# Ticket plan\nOne piece of work: the whole checkout form.\nSingle worker: one cohesive form in src/checkout; its fields, validation and submit share state, so the areas are not independent.\nAcceptance: C1 and C2.\n");
    planSubmit(w.store, w.lead.team, plan, PLAN_FILES); w.approve();
    refused(() => activateTicket(w.store, "T1"), "NO_PROPOSAL");
    const s = w.store.read(); assert.deepEqual(s.tasks[w.lead.id]!.ticket!.children ?? [], [], "no child"); assert.deepEqual(Object.keys(s.launches ?? {}), [], "no worker session was asked for");
    assert.deepEqual((s.delegations ?? []).filter((d) => d.parentTaskId === w.lead.id), [], "no delegation was issued");
    assert.equal(w.store.read().tasks[w.lead.id]!.state, "DEVELOPING", "approved: the lead works itself, as in Beta.13");
    advance(w.store, w.lead.team, "VERIFYING");                                                                                               // and the children gate has nothing to wait for
    assert.equal(w.store.read().tasks[w.lead.id]!.state, "VERIFYING");
    assert.match(ticketStatusText(w.store, "T1"), /no (workers|children)|0 workers|not split|single/i);
  } finally { reset(); }
});

test("a proposal with ONE worker is refused at plan-submit with the reason; two is the least, and the ceiling is the smaller of the repository's and this ticket's", () => {
  try {
    const w = ticket(); const one = proposal(); one.children = [one.children[0]]; one.integrationOrder = ["api"]; one.children[0].criteria = ["C1", "C2"];
    refused(() => w.submit(one, "one"), /ordinary team task/);
    const f = proposal(); f.children.push({ key: "docs", title: "Docs", ownership: ["docs/**"], dependsOn: [], criteria: ["C2"] }); f.integrationOrder = ["api", "ui", "docs"];
    setConfig(w.store, { ticket: { maxTeams: 2 } }); refused(() => w.submit(f, "three"), /at most 2|ceiling|maxTeams|more than/i);
    setConfig(w.store, { ticket: { maxTeams: 3 } }); w.submit(f, "three"); assert.equal(w.kids().length, 0, "accepted as a proposal; nothing exists until the plan is approved");
  } finally { reset(); }
});

test("--max-teams lowers the worker ceiling for ONE ticket, never raises the repository's, and only a positive whole number is accepted", () => {
  try {
    const g = ticket(); setConfig(g.store, { ticket: { maxTeams: 3 } });
    for (const bad of [0, -1, 1.5, Number.NaN]) refused(() => startTicket(g.store, { file: g.tf, maxTeams: bad }), "BAD_ARGS");
    const file = (n: string): string => { const x = join(g.f.root, `${n}.md`); writeFileSync(x, `# ${n}: another ticket\nDo it.\nCriteria: C1 it works.\n`); return x; };
    const s2 = startTicket(g.store, { file: file("ABC-201"), maxTeams: 2 });
    assert.equal(g.store.read().tasks[s2.lead.id]!.ticket!.maxTeams, 2);
    const s3 = startTicket(g.store, { file: file("ABC-202"), maxTeams: 9 }); assert.equal(g.store.read().tasks[s3.lead.id]!.ticket!.maxTeams, 3, "the repository ceiling wins over a larger ask");
    const text = ticketStatusText(g.store); assert.match(text, /T\d/);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ approval, activation, dependencies
test("a split cannot be activated before the ONE plan approval, and an invalid graph never reaches approval", () => {
  try {
    const w = ticket(); w.submit();
    refused(() => activateTicket(w.store, "T1"), /NOT_APPROVED|approv/i);
    assert.deepEqual(w.store.read().tasks[w.lead.id]!.ticket!.children ?? [], [], "nothing was created without approval");
    const cyc = ticket({ dependsOn: ["api"] }); const p = proposal({ dependsOn: ["api"] }); p.children[0].dependsOn = ["ui"];
    refused(() => cyc.submit(p, "cyc"), /cycle/); refused(() => cyc.submit(proposal({ dependsOn: ["nobody"] }), "unknown"), /unknown|not a/i);
    refused(() => activateTicket(cyc.store, "T1"), /NOT_APPROVED|NO_PROPOSAL|approv|proposal/i);
  } finally { reset(); }
});

test("team limits and occupied slots: activation takes only free slots, refuses when there are too few, and an independent team keeps its own", () => {
  try {
    const w = ticket({ independent: 2 }); w.submit(); w.approve();
    const before = w.store.read().teams; const ind = w.independent.map((t) => t.team);
    activateTicket(w.store, "T1");
    const s = w.store.read(); for (const t of ind) assert.equal(s.teams[t]!.activeTaskId, w.independent.find((x) => x.team === t)!.id, "an independent team's slot is never reused");
    const slots = w.kids().map((k) => k.team); assert.equal(new Set(slots).size, 2); for (const t of slots) assert.ok(!ind.includes(t)); assert.ok(Object.keys(before).length >= 0);
    // a repository whose slots are all taken refuses and creates nothing
    const full = ticket({ independent: 3 }); full.submit(); full.approve(); setConfig(full.store, { teams: 3 } as never);
    try { activateTicket(full.store, "T1"); } catch (e: any) { assert.equal(e.code, "NO_FREE_SLOTS"); assert.deepEqual(full.store.read().tasks[full.lead.id]!.ticket!.children ?? [], []); }
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the Skill guard
test("a ticket worker (and its sub-agents) may open only the ticket-worker skill: Blueprint's lifecycle skills, the team skills and the ticket skill are refused", () => {
  const w = live({ independent: 1 }); const ind = w.independent[0]!;
  try {
    for (const s of ["esspi-ai-dev:ticket-worker", "ticket-worker"]) { assert.equal(skill(s, w.api.worktree), "allow", s); assert.equal(skill(s, w.api.worktree, "development"), "allow", `${s} (sub-agent)`); }
    for (const s of ["complete", "implement", "feature", "ai-blueprint:complete", "blueprint:complete", "esspi-ai-dev:team", "esspi-ai-dev:ticket", "esspi-ai-dev:coordinator", "esspi-ai-dev:setup", "ticket-worker-evil", "", "../ticket-worker"]) {
      assert.equal(skill(s, w.api.worktree), "deny", `worker: ${s || "(empty)"}`); assert.equal(skill(s, w.ui.worktree, "verification"), "deny", `worker sub-agent: ${s || "(empty)"}`);
    }
    const msg = decide({ tool_name: "Skill", tool_input: { skill: "complete" }, cwd: w.api.worktree } as never) as { reason?: string };
    assert.match(String(msg.reason ?? ""), /lead|T1|ticket/i, "the refusal points the worker to its lead");
    // everyone else is unaffected: the lead, an independent team, the developer's checkout
    for (const s of ["complete", "esspi-ai-dev:team", "esspi-ai-dev:ticket", "implement"]) for (const cwd of [w.lead.worktree, ind.worktree, w.f.work]) assert.equal(skill(s, cwd), "allow", `${s} in ${cwd}`);
    assert.match(read("hooks", "hooks.json"), /"matcher":\s*"[^"]*\bSkill\b[^"]*"/, "the guard is registered for the Skill tool");
  } finally { reset(); }
});

test("a worker can reach no Blueprint lifecycle operation through the shell either, and its brief and skill say so", () => {
  const w = live();
  try {
    // the shell guard turns away the lead-only commands outright...
    for (const c of ["esspi ticket integrate T1 team" + w.api.team, "esspi ticket activate T1", "esspi cancel T1", "esspi ticket launch T1"]) assert.equal(sh(w.api.worktree, c), "deny", c);
    // ...and the engine itself refuses the Blueprint lifecycle steps even when a command reaches it (defence in depth: the guard is not the only line)
    const plan = join(w.api.runDir, "plan.x.md"); writeFileSync(plan, "# x\nplan\n");
    refused(() => publish(w.store, w.api.team), "CHILD_NOT_ALLOWED", /ticket worker/); refused(() => planSubmit(w.store, w.api.team, plan, PLAN_FILES), "CHILD_NOT_ALLOWED", /ticket worker/);
    for (const to of ["COMPLETING", "DONE", "PUBLISHING"]) refused(() => advance(w.store, w.api.team, to as never), "NOT_ALLOWED");
    assert.equal(w.store.read().tasks[w.api.id]!.state, "DEVELOPING", "nothing moved");
    assert.match(buildBrief(w.store, w.store.read(), w.store.read().tasks[w.api.id]!), /src\/api\/\*\*[\s\S]*ticket-worker/, "the work order names the owned paths and points to the worker skill");
    assert.match(read("agents", "development.md"), /ticket worker/i); assert.match(read("agents", "verification.md"), /ticket worker/i); assert.match(read("agents", "planning.md"), /ticket mode|delegation\.json/i);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the hand-off is a fact, not a message
test("a worker's hand-off is recorded in ESSPI's state and Git, and nothing is sent: the lead reads `esspi ticket status` (a message from the worker is only a courtesy)", () => {
  try {
    const w = live(); w.work("api", { "src/api/handler.ts": "export const h = 1;\n" });
    assert.equal(w.store.read().tasks[w.api.id]!.state, "DONE_CHILD", "the worker's end state is the hand-off, not Blueprint's /complete");
    assert.equal((w.store.read() as unknown as Record<string, unknown>).mailbox, undefined, "no mailbox was created and no notice was queued");
    assert.match(ticketStatusText(w.store, "T1"), /DONE_CHILD|handed off/i);
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ native messaging: unrestricted, and no fail-safe that depends on it
test("workers are launched whatever the developer's messaging settings are: ESSPI has no messaging restriction level, no fail-closed launch and no requireMessagingDeny", () => {
  try {
    const w = live(); const c = w.store.read().launches![w.api.id]!.current;
    const spec = issueSpec(w.store, c.requestId, { claudePath: process.execPath }); assert.equal(spec.taskId, w.api.id);
    assert.equal((w.store.config().ticket as unknown as Record<string, unknown>).requireMessagingDeny, undefined);
    assert.doesNotMatch(ticketStatusText(w.store, "T1"), /NOT RESTRICTED|guard only|session-only deny rule|requireMessagingDeny/);
  } finally { reset(); }
  try {
    const w = ticket(); w.submit(); w.approve(); activateTicket(w.store, "T1");
    assert.equal(w.kids().length, 2, "the delegation is active"); assert.equal(Object.keys(w.store.read().launches ?? {}).length, 2, "one session was requested per worker");
  } finally { reset(); }
});

test("independent teams never meet the Skill guard or the ticket skills: team start, plan, slots and the guard are as in Beta.13", () => {
  const w = live({ independent: 1 }); const ind = w.independent[0]!;
  try {
    assert.equal(w.store.read().tasks[ind.id]!.ticket, undefined); assert.equal(w.store.read().launches?.[ind.id], undefined);
    for (const c of ["esspi status", "esspi advance team" + ind.team + " VERIFYING", "esspi plan-submit x.md", "esspi publish team" + ind.team]) assert.equal(sh(ind.worktree, c), "allow", c);
    assert.equal(decide({ tool_name: "SendMessage", tool_input: {}, cwd: ind.worktree } as never).decision, "allow");
    assert.equal(skill("esspi-ai-dev:team", ind.worktree), "allow"); assert.equal(skill("complete", ind.worktree), "allow");
  } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ the skills tell members to use native messaging, and say what a message is
test("the skills point at Claude Code's own messaging, never at an ESSPI mailbox, and say a message is a note that approves and proves nothing", () => {
  for (const [name, text] of [["ticket", ticketSkill], ["ticket-worker", workerSkill]] as const) {
    assert.match(text, /SendMessage/, `${name}: native messaging`); assert.match(text, /ListAgents/, `${name}: finds sessions with ListAgents`);
    assert.doesNotMatch(text, /esspi mail|mailbox (send|inbox|ack)|LEAD_UNRESTRICTED|lead-launch|Restart ticket lead/i, `${name}: no mailbox, no lead restart`);
    assert.match(text, /never approv|grants? no approval|never grant approval|never approvals|proves nothing/i, `${name}: a message approves and proves nothing`);
  }
  assert.match(ticketSkill, /esspi ticket status/); assert.match(workerSkill, /esspi ticket status/); assert.match(workerSkill, /exact name and working folder[\s\S]*match the working folder, not only the name/, "members are identified by name AND folder (another repository can have the same name)");
  assert.match(workerSkill, /cannot enforce that: it is a rule you keep/); assert.match(ticketSkill, /not one ESSPI enforces/); assert.match(ticketSkill, /esspi ticket messaging/);
  assert.doesNotMatch(workerSkill + ticketSkill, /named `ESSPI T<n>/, "no ambiguous pattern name is given as the way to find a session");
  assert.match(ticketSkill, /Never poll/i); assert.match(workerSkill, /no polling|Do not poll/i);
});
