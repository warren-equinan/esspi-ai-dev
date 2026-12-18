// Shared scene for the Beta.14 ticket tests: a real repository, a ticket started from a file, a plan naming the split, and workers' commits on real Git.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { advance, openStore, planSubmit, startTeam, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { setPlatformOverride, type Platform } from "../plugins/esspi-ai-dev/engine/platform.ts";
import type { SessionProbe } from "../plugins/esspi-ai-dev/engine/compat.ts";
import { activateTicket, handoffChild, startTicket } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { commitIn, makeFixture, type Fixture } from "./helpers.ts";

export const git = (cwd: string, ...a: string[]): string => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).trim();
export const PLAN_FILES = ["src/**", "tests/**", "docs/**"];
export const proposal = (extra: Partial<{ dependsOn: string[] }> = {}): any => ({
  v: 1, ticketId: "ABC-123", criteria: ["C1", "C2"], contracts: ["src/shared/types.ts"],
  rationale: "Two workers: the API endpoint and the UI form are independent areas with disjoint files and one shared types contract, so they can be built in parallel.",
  children: [
    { key: "api", title: "API endpoint", ownership: ["src/api/**"], readOnly: ["src/shared/**"], dependsOn: [], criteria: ["C1"] },
    { key: "ui", title: "UI form", ownership: ["src/ui/**", "tests/ui/**"], dependsOn: extra.dependsOn ?? [], criteria: ["C2"] },
  ],
  integrationOrder: ["api", "ui"],
});
export const refused = (fn: () => unknown, code: string | RegExp, msg?: RegExp): void => assert.throws(fn, (e: any) => (typeof code === "string" ? e.code === code : code.test(String(e.message))) && (!msg || msg.test(String(e.message))), `expected ${code}`);

/** This test process pretends to be one Claude session inside the checkout, running the real engine (the identity check is against the real plugin files). */
export function sessionIn(cwd: string, others: SessionProbe[] = [], o: { argv?: string[] } = {}): Platform {
  const me: SessionProbe = { pid: 9001, cwd, startTime: "1", cmd: ["claude"], argv: o.argv ?? ["claude"] };
  return { id: "fake", supported: true, diagnostic: () => "", listSessions: () => ({ ok: true, procs: [me, ...others] }), owningSession: () => ({ ok: true, session: me }), isAlive: () => true };
}

/** A ticket from file to an approved plan naming the split. Returns everything a test needs. */
export function ticket(opts: { dependsOn?: string[]; independent?: number; /** A scene built elsewhere (a hosted fixture with a fake provider, for example). */ world?: { f: Fixture; store: Store }; /** Replaces the default two-worker proposal. */ proposal?: unknown; /** The ticket file's text. */ text?: string } = {}) {
  const f = opts.world?.f ?? makeFixture(); const store = opts.world?.store ?? openStore(f.work); setPlatformOverride(sessionIn(f.work));
  const independent = Array.from({ length: opts.independent ?? 0 }, (_, i) => startTeam(store, { team: String(i + 1), title: `Independent ${i + 1}` }));
  const tf = join(f.root, "ABC-123.md"); writeFileSync(tf, opts.text ?? "# Add the checkout form\nThe API validates it and the UI shows it.\nCriteria: C1 API rejects bad input. C2 UI shows the error.\n");
  const started = startTicket(store, { file: tf });
  const lead = started.lead;
  const writeProposal = (p: unknown = opts.proposal ?? proposal({ dependsOn: opts.dependsOn }), note = "v1"): string => {
    writeFileSync(join(lead.runDir, "delegation.json"), JSON.stringify(p, null, 2));
    const text = `# Ticket plan (${note})\nImplement the checkout form: an API endpoint and a UI form, in two workers.\nAcceptance: C1 and C2.\n`;     // no hash here: the engine writes the delegation block at plan-submit
    writeFileSync(join(lead.runDir, `plan.${note}.md`), text);
    return join(lead.runDir, `plan.${note}.md`);
  };
  const submit = (p?: unknown, note?: string): void => { planSubmit(store, lead.team, writeProposal(p, note), PLAN_FILES); };
  const approve = (): ReturnType<typeof recordDecision> => recordDecision(store, { team: lead.team, type: "plan", decision: "approve" });
  const kids = () => { const s = store.read(); return (s.tasks[lead.id]!.ticket!.children ?? []).map((id) => s.tasks[id]!); };
  const child = (key: string) => kids().find((c) => c.ticket!.key === key)!;
  const verified = (team: string): void => { verifyRecord(store, team, { checks: [{ name: "unit tests", required: true, status: "passed", evidence: "ok" }], findings: [] }); };
  /** What a worker's Development + Verification agents leave: committed files in its worktree, a passing verification, then the hand-off. */
  const work = (key: string, files: Record<string, string>, o: { handoff?: boolean } = {}) => {
    const c = child(key); for (const [p, text] of Object.entries(files)) commitIn(c.worktree, p, text);
    advance(store, c.team, "VERIFYING"); verified(c.team);
    return o.handoff === false ? null : handoffChild(store, c.team);
  };
  return { f, store, lead, started, independent, tf, submit, approve, kids, child, work, verified, writeProposal };
}
export const reset = (): void => setPlatformOverride(null);

/** A started ticket with its two workers activated (each has a worktree, a delegation and a pending launch request). */
export function live(opts: Parameters<typeof ticket>[0] = {}) {
  const w = ticket(opts); w.submit(); w.approve(); activateTicket(w.store, "T1");
  return { ...w, api: w.child("api"), ui: w.child("ui") };
}
/** Write the repository's config.json. */
export function setConfig(store: Store, cfg: Record<string, unknown>): void { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(cfg)); }
export const sec = (n: number): number => n * 1000;
