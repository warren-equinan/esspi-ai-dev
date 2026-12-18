// Beta.17 Phase 2: the orchestrator's written instructions are parallel-first and adaptive. (The behaviour itself is enforced by the engine and tested in beta17-delegation.test.ts;
// these only keep the instructions and the engine telling the same story.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (...p: string[]): string => readFileSync(join(import.meta.dirname, "..", "plugins", "esspi-ai-dev", ...p), "utf8");

test("the ticket skill is parallel-first and adaptive: capacity first, a ceiling not a target, guidance by size, reasoning in the plan; the old single-worker default is gone", () => {
  const skill = read("skills", "ticket", "SKILL.md");
  assert.doesNotMatch(skill, /Default to ONE worker/); assert.doesNotMatch(skill, /When unsure, do not split/); assert.doesNotMatch(skill, /prefer fewer/i);
  for (const re of [/esspi ticket capacity T<n>/, /Weigh parallel work FIRST/, /prefer \*\*two or more workers\*\*/, /simple ticket is one worker .*moderate one 2-3.*complex one 4-6/s, /maximum, never a target/, /never chooses worker counts or teams/, /`rationale` field/, /Single worker: <why one worker is enough>/, /NO_FREE_SLOTS/, /new Plan Approval/]) assert.match(skill, re);
});

test("the lead and worker instructions describe automatic integration and synchronization, the fallback, and what the lead still decides", () => {
  const lead = read("skills", "ticket", "SKILL.md"), worker = read("skills", "ticket-worker", "SKILL.md");
  for (const re of [/\*\*Integration is automatic\*\* \(`ticket\.autoIntegrate`, on by default\)/, /You do not run an integration command per worker/, /never resolves a conflict, never touches a worker that is still working/, /automatic integration is waiting \(CODE\)/, /With `ticket\.autoIntegrate: false` you integrate each handed-off worker yourself/]) assert.match(lead, re);
  for (const re of [/integrated \.\.\. automatically/, /the ticket branch moved \.\.\. verify again and hand off again/, /automatic integration is waiting \.\.\. \(CODE\)/, /ESSPI never merges into your worktree/]) assert.match(worker, re);
  assert.doesNotMatch(lead, /13\. \*\*Integrate\*\* each handed-off worker in the plan's integration order, once its dependencies/);
});

test("the planning agent is told to write the rationale and per-worker responsibilities, and the single-worker line when nothing divides", () => {
  const agent = read("agents", "planning.md");
  assert.match(agent, /"rationale"/); assert.match(agent, /ceiling, never a target/); assert.match(agent, /Single worker:/); assert.match(agent, /`summary` \(its responsibility\)/);
});
