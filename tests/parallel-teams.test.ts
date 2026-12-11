// Beta.2 regression: three teams work at the same time with NO sandbox anywhere (a bare HOME with no Claude Code settings, no bubblewrap or socat concept).
// Isolation here is Git worktrees plus ESSPI's best-effort guard; the test says so and claims nothing more.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, specCheck, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { BIN, commitIn, makeFixture, sh } from "./helpers.ts";

const spec = (name: string, n: number) => `# Feature: ${name}

**From build-plan:** feature ${n}
**Status:** not started

## Goal

Build the ${name}.

## In scope

- The ${name} component.

## Out of scope

- Everything that is not the ${name}.

## Build steps

- [ ] **Step 1 - ${name}** - build it. *Done when:* the ${name} renders.

## Files / areas

- components/${name}.tsx

## Testing

- unit test for the ${name}.

## Notes for the AI

(none)
`;
const PASS = { checks: [{ name: "unit", required: true, status: "passed" as const }], findings: [] };

function esspi(cwd: string, args: string[], env: Record<string, string>): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res) => {
    const p = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env } });
    let out = "", err = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => res({ code, out, err }));
  });
}

test("three teams start at once from three terminals and work independently: own branch, worktree, run folder, spec; one team's wait never stops the others", async () => {
  const f = makeFixture();
  const bareHome = mkdtempSync(join(tmpdir(), "bare-home-"));                                   // no ~/.claude, no sandbox settings: nothing of the kind exists
  const env = { ESSPI_STATE_HOME: f.stateHome, HOME: bareHome };
  const names = ["Header", "Footer", "Hero"];
  const runs = await Promise.all(names.map((n, i) => esspi(f.work, ["start", String(i + 1), `Develop the ${n.toLowerCase()}`], env)));
  runs.forEach((r, i) => assert.equal(r.code, 0, `team ${i + 1} must start with no sandbox: ${r.err}`));

  const store = openStore(f.work);
  const tasks = Object.values(store.read().tasks).sort((a, b) => Number(a.team) - Number(b.team));
  assert.deepEqual(tasks.map((t) => t.team), ["1", "2", "3"]);
  for (const key of ["id", "branch", "worktree", "runDir"] as const) assert.equal(new Set(tasks.map((t) => t[key])).size, 3, `${key} is unique per team`);
  assert.equal(new Set(tasks.map((t) => t.feature!.id)).size, 3, "three teams starting at once from three processes each reserved a DIFFERENT new build-plan ID (allocated under the state lock)");
  assert.deepEqual(tasks.map((t) => t.feature!.id).sort(), [5, 6, 7], "above every ID already in the plan (1-4), never reused");
  const mainBranch = sh(f.work, "rev-parse", "--abbrev-ref", "HEAD");
  for (const t of tasks) {
    assert.match(t.branch, /^feature\/[a-z0-9-]+$/);                       // Blueprint's own naming: prefix + kebab-case feature title (the team binding lives in ESSPI's state)
    assert.equal(sh(t.worktree, "rev-parse", "--abbrev-ref", "HEAD"), t.branch, "each worktree is checked out on its own branch");
    assert.equal(t.runDir, join(t.worktree, ".esspi", "run"), "the runtime folder lives inside the team's own worktree");
    assert.ok(existsSync(t.runDir));
    assert.equal(sh(t.worktree, "status", "--porcelain"), "", "runtime files never show up as changes");
  }
  assert.equal(sh(f.work, "rev-parse", "--abbrev-ref", "HEAD"), mainBranch, "the original checkout was never switched");

  // Each team has its OWN feature specification (Blueprint's current-feature.md in its own worktree) and its own plan.
  for (const [i, t] of tasks.entries()) {
    mkdirSync(join(t.worktree, "blueprint", "context"), { recursive: true });
    writeFileSync(join(t.worktree, "blueprint", "context", "current-feature.md"), spec(names[i]!, t.feature!.id!));
    writeFileSync(join(t.runDir, "plan.md"), `# Plan\nBuild the ${names[i]} test-first. Acceptance: it renders.`);
    planSubmit(store, t.team, join(t.runDir, "plan.md"), [`components/${names[i]}.tsx`]);
  }
  assert.ok(tasks.every((t) => store.task(t.id).state === "WAITING_PLAN_APPROVAL"));
  assert.deepEqual(tasks.map((t) => readFileSync(join(t.worktree, "blueprint", "context", "current-feature.md"), "utf8").match(/^# Feature: (.*)$/m)![1]), names);

  // Team 1 keeps WAITING for the developer. Teams 2 and 3 are approved and carry on; nothing about team 1 changes.
  recordDecision(store, { team: "2", type: "plan", decision: "approve" }); recordDecision(store, { team: "3", type: "plan", decision: "approve" });
  const t1Before = JSON.stringify(store.task(tasks[0]!.id));
  mkdirSync(join(tasks[1]!.worktree, "components"), { recursive: true }); commitIn(tasks[1]!.worktree, "components/Footer.tsx", "export default 2;\n"); advance(store, "2", "VERIFYING");
  assert.equal(verifyRecord(store, "2", PASS).next, "PREPARING_FINAL_REPORT", "team 2 verified while team 1 was still waiting");
  mkdirSync(join(tasks[2]!.worktree, "components"), { recursive: true }); commitIn(tasks[2]!.worktree, "components/Hero.tsx", "export default 3;\n");
  assert.equal(store.task(tasks[0]!.id).state, "WAITING_PLAN_APPROVAL");
  assert.equal(JSON.stringify(store.task(tasks[0]!.id)), t1Before, "team 1's record is untouched by the other teams' progress");
  assert.equal(store.task(tasks[2]!.id).state, "DEVELOPING");

  // Best-effort guard (not a filesystem boundary): direct tool use across worktrees, or in the original checkout, is refused; a team's own files are fine.
  const write = (cwd: string, file: string) => decide({ tool_name: "Write", tool_input: { file_path: file }, cwd }).decision;
  assert.equal(write(tasks[2]!.worktree, join(tasks[2]!.worktree, "components", "Hero.tsx")), "allow", "a team in development may write its own worktree");
  assert.equal(write(tasks[2]!.worktree, join(tasks[1]!.worktree, "components", "Footer.tsx")), "deny", "team 3 may not write team 2's worktree");
  assert.equal(write(tasks[2]!.worktree, join(f.work, "README.md")), "deny", "nor the original checkout");
  assert.equal(write(tasks[2]!.worktree, join(tasks[1]!.runDir, "plan.md")), "deny", "nor another team's run folder");
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: `echo x > ${join(tasks[1]!.worktree, "components", "Footer.tsx")}` }, cwd: tasks[2]!.worktree }).decision, "deny", "a plain shell redirect across worktrees is refused");

  // Specs are independent contracts: changing team 3's scope is drift for team 3 only.
  const t3spec = join(tasks[2]!.worktree, "blueprint", "context", "current-feature.md");
  writeFileSync(t3spec, readFileSync(t3spec, "utf8").replace("- The Hero component.", "- The Hero component.\n- A video background."));
  assert.equal(specCheck(store, store.task(tasks[2]!.id)).kind, "drift");
  assert.equal(specCheck(store, store.task(tasks[1]!.id)).kind, "ok");

  // Everything is consistent and healthy afterwards.
  const doctor = await esspi(f.work, ["doctor", "all"], env);
  assert.equal(doctor.code, 0); assert.equal((doctor.out.match(/healthy/g) ?? []).length, 3, doctor.out);
});
