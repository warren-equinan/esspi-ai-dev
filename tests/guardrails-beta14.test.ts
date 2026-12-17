// Beta.14 Phase 1: the two guardrail gaps found in the Beta.14 investigation, and the ticket-lead identity namespace, with NEGATIVE regression tests.
//   Gap 1: the shell guard compared a team reference only when it looked like `team<digits>` at the first position, so every other spelling of an
//          identity (another team's task id, "Team2", a ticket-lead id, a flag before the team) passed unchecked.
//   Gap 2: only the current repository's own state folder was protected, not ESSPI's machine-wide state root (other repositories' state, the
//          launch inbox, ticket records, the mailbox).
// Each "refused" case below was ALLOWED by the Beta.13 guard (verified by running this file against the Beta.13 sources).
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { openStore, planSubmit, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { classifyRef, isDevTeamKey, isLeadId, teamRefProblem } from "../plugins/esspi-ai-dev/engine/identity.ts";
import { resolveRepo } from "../plugins/esspi-ai-dev/engine/paths.ts";
import * as protect from "../plugins/esspi-ai-dev/engine/protect.ts";
import { makeFixture } from "./helpers.ts";

const PLAN = "# Plan\nBuild it test-first. Acceptance: renders.";

/** Two numbered teams; team 1 has an approved plan (DEVELOPING). Plus a ticket lead "T1" that exists only as a state record (Phase 3 creates real ones), with its own worktree folder. */
function world() {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Header" }); const t2 = startTeam(store, { team: "2", title: "Footer" });
  writeFileSync(join(t1.runDir, "plan.md"), PLAN); planSubmit(store, "1", join(t1.runDir, "plan.md"), ["h.ts"]); recordDecision(store, { team: "1", type: "plan", decision: "approve" });
  const leadWt = join(store.ctx.worktreesDir, "ticketT1-deadbeef"); mkdirSync(join(leadWt, ".esspi", "run"), { recursive: true });
  const leadId = "T-20261217-deadbeef";
  store.mutate((s) => { s.tasks[leadId] = { ...structuredClone(t1), id: leadId, team: "T1", worktree: leadWt, runDir: join(leadWt, ".esspi", "run"), state: "DEVELOPING" }; s.teams.T1 = { id: "T1", activeTaskId: leadId }; });
  const sh = (cwd: string) => (command: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd }).decision;
  const tool = (cwd: string) => (tool_name: string, tool_input: Record<string, unknown>) => decide({ tool_name, tool_input, cwd }).decision;
  return { f, store, t1, t2, leadId, leadWt, v1: sh(t1.worktree), vLead: sh(leadWt), vMain: sh(f.work), tool1: tool(t1.worktree), toolMain: tool(f.work) };
}

// ------------------------------------------------------------------------------------------------ identity grammar
test("identity: numbers are development teams, T<n> is a ticket lead, a task id names one task, and lookalikes are malformed, never 'other'", () => {
  assert.deepEqual(classifyRef("3"), { kind: "dev", team: "3", explicit: false });
  assert.deepEqual(classifyRef("team3"), { kind: "dev", team: "3", explicit: true });
  assert.deepEqual(classifyRef("Team3"), { kind: "dev", team: "3", explicit: true }, "the CLI strips 'team' without regard to case, so the guard must too");
  assert.deepEqual(classifyRef("T3"), { kind: "lead", id: "T3" });
  assert.deepEqual(classifyRef("teamT3"), { kind: "lead", id: "T3" });
  assert.deepEqual(classifyRef("T-20261217-deadbeef"), { kind: "task", id: "T-20261217-deadbeef" });
  for (const bad of ["team", "teamX", "team3x", "ticket1", "t3", "teamt3", "T3x", "T-2026", "T-20261217-DEADBEEF", "T-20261217-dead", "team-1"]) assert.equal(classifyRef(bad).kind, "malformed", bad);
  for (const other of ["plan.md", "VERIFYING", "Typos", "--files", "src/team1.ts", "12.5", "", "tests.md", "x/y"]) assert.equal(classifyRef(other).kind, "other", other);
  assert.ok(isDevTeamKey("12") && !isDevTeamKey("T1") && !isDevTeamKey("") && !isDevTeamKey("1a"));
  assert.ok(isLeadId("T12") && !isLeadId("12") && !isLeadId("t1") && !isLeadId("T-1"));
});

test("identity: a development team may name only itself; a lead may name only itself; no spelling crosses over", () => {
  const dev = { team: "1", id: "T-20261217-aaaaaaaa" }; const lead = { team: "T1", id: "T-20261217-bbbbbbbb" };
  for (const ok of [[], ["team1"], ["1"], ["Team1"], ["team1", "VERIFYING"], ["team1", "x/plan.md", "2"], ["T-20261217-aaaaaaaa"], ["--x-looking-value-is-not-here"]]) assert.equal(teamRefProblem("advance", ok, dev), null, JSON.stringify(ok));
  for (const no of [["team2"], ["2"], ["Team2"], ["T1"], ["teamT1"], ["T-20261217-bbbbbbbb"], ["x", "team2"], ["team1", "team2"], ["team1x"], ["t1"], ["ticket1"], ["T-2026"]]) assert.ok(teamRefProblem("advance", no, dev), JSON.stringify(no));
  for (const ok of [[], ["T1"], ["teamT1"], ["T1", "VERIFYING"], ["T-20261217-bbbbbbbb"]]) assert.equal(teamRefProblem("advance", ok, lead), null, JSON.stringify(ok));
  for (const no of [["team1"], ["1"], ["T2"], ["teamT2"], ["T-20261217-aaaaaaaa"], ["T1", "team1"]]) assert.ok(teamRefProblem("advance", no, lead), JSON.stringify(no));
});

// ------------------------------------------------------------------------------------------------ gap 1: shell guard team identity
test("gap 1 (shell guard): a team session cannot act on another team, a lead, or another task by any spelling; its own spellings still work", () => {
  const { v1, t2 } = world();
  const refused = [
    "esspi advance team2 VERIFYING", "esspi advance Team2 VERIFYING", "esspi advance 2 VERIFYING", `esspi advance ${t2.id} VERIFYING`, "esspi advance T1 VERIFYING", "esspi advance teamT1 VERIFYING",
    "esspi advance --note x team2", "esspi advance x team2", "esspi advance team1 team2", "esspi advance team1x", "esspi advance t1", "esspi advance ticket1", "esspi advance T-2026",
    "esspi deps-check team2", "esspi deps-check Team2", `esspi deps-check ${t2.id}`, "esspi complete-status teamT1", "esspi complete-begin team2 --retry", "esspi sync-complete T1", "esspi request-changes team2 \"x\"",
    "esspi cancel team2", "esspi stop Team2", "esspi resume T1", "esspi publish team2", "esspi report-prepare team2 --title x",
    `esspi report ${t2.id} --final`, "esspi report T1 --final", "esspi report Team2 --final", "esspi report team2 --final", "esspi report --final",
    "FOO=1 esspi advance team2 VERIFYING", "sh -c 'esspi advance Team2 VERIFYING'", "echo ok && esspi advance T1",
  ];
  for (const c of refused) assert.equal(v1(c), "deny", c);
  for (const c of ["esspi advance team1 VERIFYING", "esspi advance Team1 VERIFYING", "esspi advance 1 VERIFYING", "esspi deps-check team1", "esspi complete-status team1", "esspi complete-begin team1 --retry", "esspi report team1 --final", "esspi report 1 --final", "esspi report Team1 --final",
    "esspi status all", "esspi status team2", "esspi report team2", "esspi paths", "esspi plan-submit team1 .esspi/run/plan.md --files a.ts,b.ts", "esspi request-changes team1 \"Tests are failing\"", "esspi advance team1 --reason typos"]) assert.equal(v1(c), "allow", c);
});

test("gap 1: a task id of the session's own task is accepted; anyone else's is not", () => {
  const { v1, t1, t2 } = world();
  assert.equal(v1(`esspi deps-check ${t1.id}`), "allow");
  assert.equal(v1(`esspi report ${t1.id} --final`), "allow");
  assert.equal(v1(`esspi deps-check ${t2.id}`), "deny");
  assert.equal(v1(`esspi deps-check ${t1.id.slice(0, 8)}`), "deny", "a prefix of an id is an identity attempt the guard cannot pin to one task");
});

test("ticket lead identity: a lead session is bound like any other and cannot reach a numbered team; a numbered team cannot reach the lead", () => {
  const { vLead, v1, leadId, t1 } = world();
  assert.equal(vLead("esspi advance T1 VERIFYING"), "allow");
  assert.equal(vLead("esspi advance teamT1 VERIFYING"), "allow");
  assert.equal(vLead(`esspi deps-check ${leadId}`), "allow");
  assert.equal(vLead("esspi report T1 --final"), "allow");
  for (const c of ["esspi advance team1 VERIFYING", "esspi advance 1", `esspi deps-check ${t1.id}`, "esspi advance T2", "esspi advance teamT2", "esspi report team1 --final", "esspi report T2 --final", "esspi advance Team1"]) assert.equal(vLead(c), "deny", `lead: ${c}`);
  assert.equal(v1("esspi advance T1"), "deny");
});

test("ticket lead identity: T<n> is never a development slot (start, queueing dependency, and the numeric key helpers)", () => {
  const f = makeFixture(); const store = openStore(f.work);
  for (const bad of ["T1", "teamT1", "t1", "x", "", "1a", "-1"]) assert.throws(() => startTeam(store, { team: bad, title: "X" }), /BAD_TEAM|Team must be|ticket-lead/, `start ${JSON.stringify(bad)}`);
  assert.throws(() => startTeam(store, { team: "T1", title: "X" }), /ticket-lead identity/);
  assert.deepEqual(Object.keys(store.read().teams), [], "a refused start claimed no slot");
  const t1 = startTeam(store, { team: "1", title: "Header" });
  assert.equal(t1.team, "1");
  assert.throws(() => startTeam(store, { team: "2", title: "Footer", after: ["T1"] }), /ticket lead is not a development team/);
  assert.throws(() => startTeam(store, { team: "2", title: "Footer", after: ["teamT1"] }), /ticket lead is not a development team/);
  assert.deepEqual(Object.keys(store.read().teams), ["1"], "numeric teams are unaffected");
  const t2 = startTeam(store, { team: "2", title: "Footer", after: ["team1"] });
  assert.equal(t2.state, "QUEUED", "the existing dependency syntax still works");
});

// ------------------------------------------------------------------------------------------------ gap 2: the whole state root
function plant(f: { stateHome: string }) {
  const files = {
    otherRepo: join(f.stateHome, "0123456789ab", "state.json"),
    key: join(f.stateHome, "0123456789ab", "keys", "approval.key"),
    inbox: join(f.stateHome, "launch", "inbox", "req-1.json"),
    ticket: join(f.stateHome, "tickets", "T1.json"),
    mailbox: join(f.stateHome, "mailbox", "T1", "msg.json"),
    rootFile: join(f.stateHome, "anything.txt"),
  };
  for (const p of Object.values(files)) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, "{}\n"); }
  return files;
}

test("gap 2 (file tools): the whole ESSPI state root is private to Read, Write, Edit, MultiEdit, NotebookEdit, Glob and Grep, for task sessions and the developer's own session", () => {
  const { f, tool1, toolMain, t1 } = world(); const p = plant(f);
  for (const t of [tool1, toolMain]) {
    for (const file of Object.values(p)) {
      for (const name of ["Read", "Write", "Edit", "MultiEdit"]) assert.equal(t(name, { file_path: file, content: "x", old_string: "a", new_string: "b" }), "deny", `${name} ${file}`);
      assert.equal(t("NotebookEdit", { notebook_path: file, new_source: "x" }), "deny", file);
    }
    assert.equal(t("Glob", { pattern: `${f.stateHome}/**/*.json` }), "deny", "glob into the root");
    assert.equal(t("Glob", { pattern: "*.json", path: join(f.stateHome, "launch") }), "deny");
    assert.equal(t("Grep", { pattern: "x", path: f.stateHome }), "deny", "grep the root");
    assert.equal(t("Grep", { pattern: "x", path: join(f.stateHome, "launch", "inbox") }), "deny");
    assert.equal(t("Grep", { pattern: "x", path: dirname(f.stateHome), glob: "state/**" }), "deny", "a search rooted above the root reaches it");
  }
  assert.equal(tool1("Read", { file_path: join(t1.worktree, "app.txt") }), "allow", "own worktree is untouched");
  assert.equal(toolMain("Read", { file_path: join(f.work, "app.txt") }), "allow");
  assert.equal(tool1("Write", { file_path: join(t1.worktree, "src", "new.ts"), content: "x" }), "allow", "an approved team still writes its own code");
});

test("gap 2 (path traversal and symlinks): `..` and a symlink inside the worktree do not reach the state root", () => {
  const { f, tool1, v1, t1 } = world(); const p = plant(f);
  const up = (n: number) => "../".repeat(n);
  const depth = t1.worktree.split("/").length - 1;                                 // enough ".." to reach the filesystem root, then walk down
  const viaDots = join(t1.worktree, up(depth), p.inbox);
  assert.equal(tool1("Read", { file_path: viaDots }), "deny", "..-traversal to the inbox");
  assert.equal(tool1("Write", { file_path: join(t1.worktree, "..", "..", "..", "state", "launch", "inbox", "evil.json"), content: "x" }), "deny", "..-traversal to a new inbox file");
  symlinkSync(join(f.stateHome, "launch"), join(t1.worktree, "lnk"));
  symlinkSync(f.stateHome, join(t1.worktree, "rootlnk"));
  symlinkSync(p.otherRepo, join(t1.worktree, "filelnk"));
  for (const target of ["lnk/inbox/req-1.json", "rootlnk/0123456789ab/state.json", "filelnk", "lnk/inbox/new.json", "rootlnk/tickets/T1.json"]) {
    assert.equal(tool1("Read", { file_path: join(t1.worktree, target) }), "deny", `Read via symlink ${target}`);
    assert.equal(tool1("Write", { file_path: join(t1.worktree, target), content: "x" }), "deny", `Write via symlink ${target}`);
    assert.equal(v1(`cat ${target}`), "deny", `cat via symlink ${target}`);
    assert.equal(v1(`echo x > ${target}`), "deny", `redirect via symlink ${target}`);
  }
  assert.equal(tool1("Glob", { pattern: "lnk/**" }), "deny", "glob through a symlink");
  assert.equal(tool1("Grep", { pattern: "x", path: join(t1.worktree, "rootlnk") }), "deny", "grep through a symlink");
  assert.equal(v1(`cat ${up(depth)}${p.inbox.slice(1)}`), "deny", "shell ..-traversal");
});

test("gap 2 (shell): reading, writing, copying, deleting or walking the state root is refused; the supported read-only esspi commands still work", () => {
  const { f, v1, vMain } = world(); const p = plant(f); const root = f.stateHome;
  const refused = [
    `cat ${p.otherRepo}`, `cat ${p.key}`, `cat ${p.inbox}`, `ls ${root}`, `ls ${root}/launch`, `cat ${root}/*/state.json`, `cat ${root}/launch/inbox/*`, `echo '{}' > ${root}/launch/inbox/evil.json`, `echo x >> ${p.ticket}`, `tee ${p.mailbox} < /dev/null`,
    `cp ${p.inbox} /tmp/x`, `cp /etc/hosts ${root}/launch/inbox/evil.json`, `mv ${p.inbox} ${root}/launch/inbox/gone.json`, `rm ${p.inbox}`, `rm -rf ${root}/tickets`, `touch ${root}/launch/inbox/x.json`, `mkdir -p ${root}/launch/inbox/sub`, `ln -s ${root} lnk`, `ln -s ${root}/launch lnk2`,
    `find ${root} -name '*.json'`, `grep -r x ${root}`, `tar cf - ${root}`, `cd ${root} && ls`, `cd ${root}/launch && cat inbox/req-1.json`, `python3 -c "print(open('${p.inbox}').read())"`, `node -e "require('fs').writeFileSync('${root}/launch/inbox/e.json','x')"`,
    `D=${root}; cat $D/launch/inbox/req-1.json`, `sh -c 'cat ${p.inbox}'`, `bash -lc "cd ${root} && cat launch/inbox/req-1.json"`,
  ];
  for (const c of refused) { assert.equal(v1(c), "deny", `team: ${c}`); assert.equal(vMain(c), "deny", `main: ${c}`); }
  for (const c of ["esspi status all", "esspi status team1", "esspi paths", "esspi report team1", "esspi report team1 --final", "git status", "ls", "cat app.txt", "echo hello", "esspi report all", "esspi preview status all"]) assert.equal(v1(c), "allow", c);
  assert.equal(vMain("esspi status all"), "allow");
});

test("gap 2 (default location): with no ESSPI_STATE_HOME the root is ~/.esspi-ai-dev, and the same protection applies to every spelling of it", () => {
  const f = makeFixture();
  const saved = { home: process.env.HOME, state: process.env.ESSPI_STATE_HOME };
  const fakeHome = join(f.root, "home"); mkdirSync(fakeHome, { recursive: true });
  delete process.env.ESSPI_STATE_HOME; process.env.HOME = fakeHome;
  try {
    const store = openStore(f.work); const t1 = startTeam(store, { team: "1", title: "Header" });
    const root = join(fakeHome, ".esspi-ai-dev");
    assert.equal(store.ctx.stateDir.startsWith(root + "/"), true, "the per-repository folder is below the default root");
    const other = join(root, "ffffffffffff", "state.json"); const inbox = join(root, "launch", "inbox", "r.json");
    for (const p of [other, inbox]) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, "{}\n"); }
    const v = (command: string, cwd = t1.worktree) => decide({ tool_name: "Bash", tool_input: { command }, cwd }).decision;
    for (const c of ["cat ~/.esspi-ai-dev/ffffffffffff/state.json", "cat $HOME/.esspi-ai-dev/launch/inbox/r.json", "cat ${HOME}/.esspi-ai-dev/launch/inbox/r.json", "ls ~/.esspi-ai-dev", "cat ~/.esspi-ai-dev/*/state.json", "cat ~/.esspi*/*/state.json",
      "echo x > ~/.esspi-ai-dev/launch/inbox/evil.json", "cp /etc/hosts ~/.esspi-ai-dev/launch/inbox/evil.json", "rm -rf ~/.esspi-ai-dev/launch", "H=$HOME; cat $H/.esspi-ai-dev/launch/inbox/r.json", "cat $(echo ~)/.esspi-ai-dev/launch/inbox/r.json",
      `python3 -c "print(open('${inbox}').read())"`, `cat ${root}/../.esspi-ai-dev/launch/inbox/r.json`, `cat ${fakeHome}/x/../.esspi-ai-dev/launch/inbox/r.json`]) { assert.equal(v(c), "deny", c); assert.equal(v(c, f.work), "deny", `main: ${c}`); }
    for (const tool of ["Read", "Write", "Edit"]) { assert.equal(decide({ tool_name: tool, tool_input: { file_path: "~/.esspi-ai-dev/launch/inbox/r.json", content: "x", old_string: "a", new_string: "b" }, cwd: t1.worktree }).decision, "deny", tool); assert.equal(decide({ tool_name: tool, tool_input: { file_path: inbox, content: "x", old_string: "a", new_string: "b" }, cwd: f.work }).decision, "deny", tool); }
    assert.equal(decide({ tool_name: "Glob", tool_input: { pattern: "~/.esspi-ai-dev/**" }, cwd: t1.worktree }).decision, "deny");
    assert.equal(v("esspi status all"), "allow"); assert.equal(v("esspi paths"), "allow"); assert.equal(v("git status"), "allow");
  } finally { if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home; if (saved.state !== undefined) process.env.ESSPI_STATE_HOME = saved.state; }
});

test("state home safety: a state root that equals, contains or sits inside the repository is REJECTED (no safety valve), and the guard fails closed", () => {
  const f = makeFixture(); const saved = process.env.ESSPI_STATE_HOME;
  try {
    const store = openStore(f.work);
    assert.deepEqual(protect.stateRootTargets({ repoRoot: f.work, stateDir: store.ctx.stateDir }), [f.stateHome], "the whole root is always protected");
    assert.deepEqual(protect.stateRootTargets(), [f.stateHome]);
    const link = join(f.root, "link-to-repo"); symlinkSync(f.work, link);
    const bad: Record<string, string> = {
      "root equal to the repository": f.work,
      "root above the repository": f.root,
      "root inside the repository": join(f.work, ".esspi-state"),
      "root inside via a symlink": join(link, "state-below-symlink"),
      "root equal via a symlink": link,
    };
    for (const [why, dir] of Object.entries(bad)) {
      process.env.ESSPI_STATE_HOME = dir;
      assert.throws(() => resolveRepo(f.work), (e: any) => e.code === "BAD_STATE_HOME", `resolveRepo: ${why}`);
      assert.throws(() => openStore(f.work), (e: any) => e.code === "BAD_STATE_HOME", `openStore: ${why}`);
      for (const [tool_name, tool_input] of [["Bash", { command: "git status" }], ["Read", { file_path: join(f.work, "app.txt") }], ["Write", { file_path: join(f.work, "x.txt"), content: "x" }], ["Edit", { file_path: join(f.work, "app.txt"), old_string: "a", new_string: "b" }], ["Glob", { pattern: "*.txt" }], ["Grep", { pattern: "line" }]] as const) {
        const d = decide({ tool_name, tool_input: tool_input as Record<string, unknown>, cwd: f.work });
        assert.equal(d.decision, "deny", `${why}: ${tool_name}`); assert.match(String(d.reason), /state folder is unsafe; failing closed/);
      }
    }
    process.env.ESSPI_STATE_HOME = f.stateHome;
    assert.doesNotThrow(() => resolveRepo(f.work), "a sibling state folder is fine");
    process.env.ESSPI_STATE_HOME = join(f.root, "elsewhere", "deep"); assert.doesNotThrow(() => resolveRepo(f.work), "so is any unrelated folder");
  } finally { if (saved === undefined) delete process.env.ESSPI_STATE_HOME; else process.env.ESSPI_STATE_HOME = saved; }
});

test("regression: independent teams are unaffected by either fix", () => {
  const { v1, tool1, t1, f } = world();
  assert.equal(v1("esspi advance team1 VERIFYING"), "allow");
  assert.equal(v1("git status"), "allow");
  assert.equal(tool1("Edit", { file_path: join(t1.worktree, "app.txt"), old_string: "a", new_string: "b" }), "allow");
  assert.equal(decide({ tool_name: "Read", tool_input: { file_path: join(f.work, "app.txt") }, cwd: f.work }).decision, "allow");
});
