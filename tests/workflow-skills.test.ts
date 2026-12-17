// The orchestrator skills are the workflow people actually run. Keep them consistent with the engine and with the four-stop contract.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PLUGIN } from "./helpers.ts";

const read = (...p: string[]): string => readFileSync(join(PLUGIN, ...p), "utf8");
const team = read("skills", "team", "SKILL.md");
const cli = read("engine", "cli.ts");

test("every `esspi <verb>` the skills and agents tell anyone to run exists in the CLI", () => {
  const texts = [team, read("skills", "coordinator", "SKILL.md"), read("skills", "setup", "SKILL.md"), read("skills", "ticket", "SKILL.md"), read("skills", "ticket-worker", "SKILL.md"), ...readdirSync(join(PLUGIN, "agents")).map((f) => read("agents", f))];
  const verbs = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/`esspi ((?:coordinator )?[a-z][a-z-]*)/g)) verbs.add(m[1]!.replace(/^coordinator /, ""));
  assert.ok(verbs.size > 10);
  for (const v of verbs) assert.match(cli, new RegExp(`case "${v}"|"${v}"`), `skills mention 'esspi ${v}' but the CLI has no such verb`);
});

test("the team workflow has exactly the agreed human decisions, and runs everything else by itself", () => {
  const flat = team.replace(/\s+/g, " ");
  for (const must of ["approve plan", "approve revisions", "approve pr", "manual merge", "preview start team<N> --auto", "feedback-route"]) assert.ok(flat.includes(must), `team skill should mention: ${must}`);
  assert.match(team, /Do not invent other stops/);
  assert.match(team, /never add a "preview\s+approval" or "QA approval"/);
  assert.doesNotMatch(team, /they can inspect the verified feature[^.]*type/i);                            // the developer is no longer asked to type a preview command
  assert.doesNotMatch(team, /`\/esspi-ai-dev:coordinator team<N> preview`/);
  // the feedback loop: three classes, stricter route when unsure, no splitting, a rejection without feedback is a question
  for (const re of [/\*\*minor\*\*/, /\*\*substantive\*\*/, /\*\*material\*\*/, /choose the stricter route/, /Never break a substantive change into several/, /`reject pr` with no feedback/, /fresh PR Creation Approval/]) assert.match(team, re);
  // each place the orchestrator must wait is explicit
  assert.ok((team.match(/\*\*STOP and wait\.\*\*|\*\*STOP\*\*|\*\*STOP\*\* for/g) ?? []).length >= 4);
});

test("the coordinator skill continues the workflow after a recorded decision and documents monitoring", () => {
  const c = read("skills", "coordinator", "SKILL.md");
  assert.match(c, /carry on with the workflow right after repeating the line/);
  assert.match(c, /monitor status/); assert.match(c, /--auto/);
});
