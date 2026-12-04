import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { archiveRunDir, cancel, cleanup, openStore, planSubmit, resume, startTeam, stop } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { codeIdentity, isClean } from "../plugins/esspi-ai-dev/engine/git.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { BIN, makeFixture, sh } from "./helpers.ts";

const write = (cwd: string, file: string, extra: Record<string, unknown> = {}) => decide({ tool_name: "Write", tool_input: { file_path: file }, cwd, ...extra }).decision;
const read = (cwd: string, tool: string, input: Record<string, unknown>) => decide({ tool_name: tool, tool_input: input, cwd }).decision;
const PLAN = "# Plan\nBuild it test-first. Acceptance: renders the component.";

function two() {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Develop the header" }); const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  return { f, store, t1, t2 };
}

test("location + Git: the run folder is <worktree>/.esspi/run, never dirties Git, is not part of the code identity, and stays ignored even without the local exclude", () => {
  const { f, store, t1 } = two();
  assert.equal(t1.runDir, join(t1.worktree, ".esspi", "run")); assert.ok(existsSync(t1.runDir));
  assert.equal(readFileSync(join(t1.worktree, ".esspi", ".gitignore"), "utf8"), "*\n");
  const before = codeIdentity(t1.worktree);
  writeFileSync(join(t1.runDir, "plan.md"), PLAN); mkdirSync(join(t1.runDir, "nested")); writeFileSync(join(t1.runDir, "nested", "scout-findings.md"), "notes");
  assert.equal(sh(t1.worktree, "status", "--porcelain"), ""); assert.ok(isClean(t1.worktree));
  assert.equal(sh(t1.worktree, "ls-files", "--others", "--exclude-standard"), "");
  assert.equal(codeIdentity(t1.worktree), before, "run files must not change the code identity");
  writeFileSync(join(t1.worktree, "real-source.ts"), "export const a = 1;\n");
  assert.notEqual(codeIdentity(t1.worktree), before, "real source changes must change it");
  rmSync(join(t1.worktree, "real-source.ts"));
  writeFileSync(join(f.work, ".git", "info", "exclude"), "");                                   // simulate the local exclude being lost
  assert.equal(sh(t1.worktree, "status", "--porcelain"), "", "the self-ignoring .esspi/.gitignore still keeps Git clean");
  assert.equal(sh(f.work, "status", "--porcelain").includes(".esspi"), false);
});

test("isolation (guard): a team uses ONLY its own run folder, in every workflow state; other teams' run folders are off limits for read AND write", () => {
  const { store, t1, t2 } = two();
  writeFileSync(join(t1.runDir, "plan.md"), PLAN); writeFileSync(join(t2.runDir, "plan.md"), PLAN + " (team 2)");
  for (const state of ["INITIALIZING", "WAITING_PLAN_APPROVAL", "DEVELOPING", "VERIFYING", "WAITING_PR_CREATION_APPROVAL"] as const) {
    store.mutate((s) => { s.tasks[t1.id]!.state = state; });
    assert.equal(write(t1.worktree, join(t1.runDir, "plan.md")), "allow", `own run folder writable in ${state}`);
  }
  assert.equal(write(t1.worktree, join(t2.runDir, "plan.md")), "deny");
  assert.equal(read(t1.worktree, "Read", { file_path: join(t2.runDir, "plan.md") }), "deny");
  assert.equal(read(t1.worktree, "Read", { file_path: join(t1.runDir, "plan.md") }), "allow");
  assert.equal(read(t1.worktree, "Grep", { path: t2.runDir, pattern: "x" }), "deny");
  assert.equal(read(t1.worktree, "Glob", { path: t2.runDir, pattern: "*" }), "deny");
  assert.equal(read(t1.worktree, "Glob", { path: t1.runDir, pattern: "*" }), "allow");
  assert.equal(read(t1.worktree, "Read", { file_path: join(t2.worktree, "app.txt") }), "allow", "ordinary source stays readable (editor view / review); only runtime files are private");
  assert.equal(write(t1.worktree, join(t1.worktree, ".esspi", ".gitignore")), "deny", "ESSPI's own marker is not for agents");
  assert.equal(write(store.ctx.repoRoot, join(t1.runDir, "plan.md")), "deny", "an unbound session may not write into a task's run folder");
  assert.equal(read(store.ctx.repoRoot, "Read", { file_path: join(t1.runDir, "plan.md") }), "allow", "...but may read it for diagnostics");
  assert.equal(write(t1.worktree, join(store.ctx.runsDir, "x.md")), "deny", "the shared legacy folder is not for task sessions");
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: `cat ${t2.runDir}/plan.md` }, cwd: t1.worktree }).decision, "deny", "shell mentions of another team's folder are blocked too");
});

test("read-only agents (verification, scout, advanced review) can write ONLY inside their own task's run folder; review mode keeps the shared folder", () => {
  const { store, t1, t2 } = two();
  for (const role of ["verification", "code-scout", "advanced-review"]) {
    const a = { agent_type: `esspi-ai-dev:${role}` };
    assert.equal(write(t1.worktree, join(t1.runDir, "out.json"), a), "allow", role);
    assert.equal(write(t1.worktree, join(t1.worktree, "src.ts"), a), "deny", role);
    assert.equal(write(t1.worktree, join(t2.runDir, "out.json"), a), "deny", role);
  }
  assert.equal(write(store.ctx.repoRoot, join(store.ctx.runsDir, "review-1", "findings.md"), { agent_type: "esspi-ai-dev:verification" }), "allow", "task-less /review writes to the shared folder");
  assert.equal(write(store.ctx.repoRoot, join(store.ctx.repoRoot, "app.txt"), { agent_type: "esspi-ai-dev:verification" }), "deny");
});

test("backward compatible: a task created before the move (run folder under .claude/esspi-runs) keeps working for its own session only", () => {
  const { store, t1, t2 } = two();
  const legacy = join(store.ctx.runsDir, t1.id); mkdirSync(legacy, { recursive: true });
  store.mutate((s) => { s.tasks[t1.id]!.runDir = legacy; });
  assert.equal(write(t1.worktree, join(legacy, "plan.md")), "allow");
  assert.equal(write(t2.worktree, join(legacy, "plan.md")), "deny");
});

test("central state stays central: no coordinator state in the worktree; one team cannot submit another team's runtime file; approvals still work", () => {
  const { f, store, t1, t2 } = two();
  writeFileSync(join(t1.runDir, "plan.md"), PLAN); writeFileSync(join(t2.runDir, "plan.md"), PLAN + " (team 2)");
  assert.throws(() => planSubmit(store, "1", join(t2.runDir, "plan.md")), /outside this task's run folder/);
  assert.throws(() => planSubmit(store, "1", join(f.work, "app.txt")), /outside this task's run folder/);
  planSubmit(store, "1", join(t1.runDir, "plan.md"), ["a.tsx"]);
  assert.ok(existsSync(store.stateFile) && store.stateFile.startsWith(store.ctx.stateDir));
  assert.deepEqual(readdirSync(join(t1.worktree, ".esspi")).sort(), [".gitignore", "run"]);        // nothing but the marker and run/
  assert.ok(!readdirSync(t1.runDir).some((n) => /state|approval|\.key|events/.test(n)));
  assert.ok(existsSync(join(store.ctx.stateDir, "tasks", t1.id, "plan.v1.md")), "approved plan text is archived centrally, not in the run folder");
  assert.ok(recordDecision(store, { team: "1", type: "plan", decision: "approve" }).ok);
  writeFileSync(join(t1.runDir, "plan.md"), "TAMPERED after approval");                           // editing the run-folder copy changes nothing
  assert.equal(store.task(t1.id).state, "DEVELOPING");
  assert.ok(readFileSync(store.task(t1.id).plan!.file, "utf8").startsWith(PLAN));              // the plan, then the preview block ESSPI appends
  // a symlink planted in the run folder cannot be used to smuggle in another team's file
  symlinkSync(join(t2.runDir, "plan.md"), join(t1.runDir, "link.md"));
  assert.throws(() => planSubmit(store, "1", join(t1.runDir, "link.md")), /outside this task's run folder/);
});

test("specification protection: the approval covers Blueprint's feature spec too; changing it invalidates the approval", () => {
  const { store, t1 } = two();
  mkdirSync(join(t1.worktree, "blueprint", "context"), { recursive: true });
  const spec = join(t1.worktree, "blueprint", "context", "current-feature.md");
  writeFileSync(spec, "# Feature: Header\n\n## In scope\n\n- Header renders.\n"); writeFileSync(join(t1.runDir, "plan.md"), PLAN);
  const a = planSubmit(store, "1", join(t1.runDir, "plan.md"), ["h.tsx"]);
  assert.ok(existsSync(join(store.ctx.stateDir, "tasks", t1.id, "spec.v1.md")));
  assert.ok(store.task(t1.id).plan!.specHash);
  recordDecision(store, { team: "1", type: "plan", decision: "revise", feedback: "tighten the spec" });
  const same = planSubmit(store, "1", join(t1.runDir, "plan.md"), ["h.tsx"]);
  assert.equal(same.hash, a.hash, "identical plan + spec content is the identical version (a version is defined by its content)");
  writeFileSync(spec, "# Feature: Header\n\n## In scope\n\n- Header renders.\n- Header has a skip link.\n");
  recordDecision(store, { team: "1", type: "plan", decision: "revise", feedback: "again" });
  const changed = planSubmit(store, "1", join(t1.runDir, "plan.md"), ["h.tsx"]);
  assert.notEqual(changed.hash, same.hash, "same plan text, different spec => different hash => needs a fresh approval");
});

test("recovery: run files are saved centrally BEFORE a worktree is removed (cleanup) and when a task is cancelled; symlinks are never followed", () => {
  const { store, t1 } = two();
  writeFileSync(join(t1.runDir, "plan.md"), PLAN); mkdirSync(join(t1.runDir, "scout")); writeFileSync(join(t1.runDir, "scout", "findings.md"), "reusable findings");
  symlinkSync("/etc/hostname", join(t1.runDir, "sneaky-link"));
  cancel(store, "1");
  const dest = join(store.ctx.stateDir, "tasks", t1.id, "run-archive");
  assert.equal(readFileSync(join(dest, "scout", "findings.md"), "utf8"), "reusable findings");
  assert.ok(!existsSync(join(dest, "sneaky-link")), "symlinks are skipped");
  assert.ok(existsSync(t1.worktree), "cancel keeps the worktree");
  writeFileSync(join(t1.runDir, "late.md"), "written after cancel");                              // still in an ignored folder: removal must succeed
  const r = cleanup(store, t1.id);
  assert.equal(r.removed, true, r.detail); assert.match(r.detail, /Run files \(\d+\) were first saved/);
  assert.ok(!existsSync(t1.worktree));
  assert.equal(readFileSync(join(dest, "late.md"), "utf8"), "written after cancel");                // refreshed copy taken just before removal
  assert.ok(readFileSync(join(dest, "plan.md"), "utf8").startsWith(PLAN));
  assert.equal(archiveRunDir(store, t1), null, "nothing left to archive once the folder is gone (and the old archive is not wiped)") ;
  assert.ok(existsSync(join(dest, "plan.md")));
});

test("session recovery: stop/resume and a fresh process keep the run files; the guard still recognises the task after 'restart'", () => {
  const { f, store, t1 } = two();
  writeFileSync(join(t1.runDir, "plan.md"), PLAN);
  stop(store, "1");
  const again = openStore(f.work);                                                                  // simulates a new terminal / restart
  resume(again, "1");
  assert.ok(readFileSync(join(t1.runDir, "plan.md"), "utf8").startsWith(PLAN));
  assert.equal(write(t1.worktree, join(t1.runDir, "more.md")), "allow");
  assert.equal(write(t1.worktree, join(t1.worktree, "x.ts")), "deny", "still no code edits before plan approval");
});

test("concurrency: four terminals start four teams at once; each gets its own folder inside its own worktree; plan submissions from all four never cross", async () => {
  const f = makeFixture(); const env = { ...process.env, ESSPI_STATE_HOME: f.stateHome };
  const run = (args: string[]) => new Promise<{ code: number | null; out: string }>((res) => { const p = spawn(process.execPath, [BIN, ...args], { cwd: f.work, env }); let out = ""; p.stdout.on("data", (d) => (out += d)); p.on("close", (code) => res({ code, out })); });
  const started = await Promise.all(["1", "2", "3", "4"].map((n) => run(["start", n, `Develop part ${n}`])));
  assert.deepEqual(started.map((s) => s.code), [0, 0, 0, 0]);
  const store = openStore(f.work); const tasks = Object.values(store.read().tasks);
  assert.equal(new Set(tasks.map((t) => t.runDir)).size, 4);
  for (const t of tasks) { assert.ok(t.runDir.startsWith(t.worktree + "/.esspi/run")); writeFileSync(join(t.runDir, "plan.md"), `${PLAN}\nunique for team ${t.team}`); }
  const submitted = await Promise.all(tasks.map((t) => run(["plan-submit", `team${t.team}`, join(t.runDir, "plan.md"), "--files", `f${t.team}.ts`])));
  assert.deepEqual(submitted.map((s) => s.code), [0, 0, 0, 0]);
  const after = Object.values(openStore(f.work).read().tasks);
  assert.ok(after.every((t) => t.state === "WAITING_PLAN_APPROVAL"));
  assert.equal(new Set(after.map((t) => t.plan!.hash)).size, 4, "each team's plan hash is its own");
  for (const t of after) assert.match(readFileSync(t.plan!.file, "utf8"), new RegExp(`unique for team ${t.team}`));
  assert.equal(sh(f.work, "status", "--porcelain"), "");
});
