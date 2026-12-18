// Beta.14 Phase 7: the shared scene for the end-to-end ticket tests. Real Git repositories (a bare "origin" and checkouts), the real engine functions and hook entry points, real state files, the
// Beta.13 fake hosting providers; the "model" is the test calling the same engine verbs the skills tell the agents to run. Nothing here starts Claude or a paid service, and nothing
// here proves that Blueprint's real /complete works (see `simulateComplete` in completion-world.ts: it only leaves behind what a correct /complete leaves).
// Not a test file.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { advance, openStore, publish, reportPrepare, setProviderOverride, verifyRecord } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { handlePrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import { issueSpec, reportLaunch, ticketSessionStart } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { activateTicket, handoffChild, integrateChild, syncChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { forgetSecrets } from "../plugins/esspi-ai-dev/engine/util.ts";
import { finish, PASS, plan, specFile, specText, withStub, worldOf, type H, type T } from "./completion-world.ts";
import { commitIn, fakeProvider, hostedAs, makeFixture, sh } from "./helpers.ts";
import { proposal, sessionIn, ticket } from "./ticket-helpers.ts";
import { setPlatformOverride } from "../plugins/esspi-ai-dev/engine/platform.ts";

/** Three workers with a dependency graph: api and data are independent; ui needs both. Integration order api, data, ui. */
export const THREE = {
  v: 1, ticketId: "ABC-123", criteria: ["C1", "C2", "C3"], contracts: ["src/shared/types.ts"],
  children: [
    { key: "api", title: "API endpoint", ownership: ["src/api/**"], readOnly: ["src/shared/**"], dependsOn: [], criteria: ["C1"] },
    { key: "data", title: "Data layer", ownership: ["src/data/**"], readOnly: ["src/shared/**"], dependsOn: [], criteria: ["C2"] },
    { key: "ui", title: "UI form", ownership: ["src/ui/**", "tests/ui/**"], dependsOn: ["api", "data"], criteria: ["C3"] },
  ],
  integrationOrder: ["api", "data", "ui"],
  rationale: "Three workers: the API and the data layer are independent areas with disjoint files that run in parallel; the UI depends on both, so it starts after them.",
};
export const TWO = proposal();
export const FILES: Record<string, Record<string, string>> = {
  api: { "src/api/handler.ts": "export const validate = (x: string) => x.length > 0;\n" },
  data: { "src/data/store.ts": "export const save = (x: string) => x;\n" },
  ui: { "src/ui/form.ts": "export const form = () => 'form';\n", "tests/ui/form.test.ts": "// ui test\n" },
};

export interface Opts { proposal?: unknown; dependsOn?: string[]; independent?: string[]; text?: string }
/** A ticket on a hosted fixture: independent teams planned (not approved), the ticket started, the parent's Blueprint specification committed in the lead's worktree. */
export function scene(kind: "github" | "bitbucket" = "github", o: Opts = {}, world?: H) {
  const h = world ?? worldOf(kind);
  const ind = (o.independent ?? []).map((title, i) => plan(h, String(i + 1), title));
  const w = ticket({ world: h, proposal: o.proposal, dependsOn: o.dependsOn, text: o.text });
  const lead = (): Task => h.store.read().tasks[w.lead.id]!;
  const L = lead(); const spec = specText(L.title, L.feature!.id ?? null, L.branch);
  mkdirSync(dirname(specFile(L.worktree)), { recursive: true }); writeFileSync(specFile(L.worktree), spec);
  sh(L.worktree, "add", "-A"); sh(L.worktree, "commit", "-q", "-m", "spec");
  const x: T = { t: lead(), spec, title: L.title, team: "T1" };
  return { ...w, h, ind, lead, spec, x, prov: h.prov, kind };
}
export type Scene = ReturnType<typeof scene>;

/** The developer types the approval; the real UserPromptSubmit entry point records it (the only code that can). */
export function typed(sc: { f: { work: string } }, team: string, what: string): string {
  const out = handlePrompt({ prompt: `/esspi-ai-dev:coordinator ${team} ${what}`, cwd: sc.f.work }).additionalContext ?? ""; return out;
}
export function humanApprove(sc: { f: { work: string } }, team: string, type: "plan" | "pr"): void { assert.match(typed(sc, team, `approve ${type}`), /RECORDED/, `approve ${type} for ${team}`); }

/** A `claude` that only prints its help (the engine's offline probe), so a launch spec carries the messaging policy. */
export function fakeClaude(root: string): string {
  const d = join(root, "bin"); mkdirSync(d, { recursive: true }); const p = join(d, "claude");
  writeFileSync(p, "#!/bin/sh\necho \"  --session-id <uuid>   Use a specific session ID\"\necho \"  --settings <file-or-json>   Load additional settings\"\nexit 0\n"); chmodSync(p, 0o755); return p;
}

/** Plan submitted (spec + split), approved by a typed approval, workers created. Returns the lead's task. */
export function startWork(sc: Scene, o: { proposal?: unknown } = {}): Task {
  sc.submit(o.proposal); humanApprove(sc, "T1", "plan"); activateTicket(sc.store, "T1"); return sc.lead();
}
/** Every worker that has a pending launch request gets its session: the launcher asks for the spec, reports, and the session's own SessionStart delivers the brief. */
export function startSessions(sc: Scene): Record<string, string> {
  const claude = fakeClaude(sc.f.root); const briefs: Record<string, string> = {};
  const launches = sc.store.read().launches ?? {};
  for (const c of sc.kids()) {
    const cur = launches[c.id]?.current; if (!cur || cur.status !== "requested") continue;
    const spec = issueSpec(sc.store, cur.requestId, { claudePath: claude }); reportLaunch(sc.store, cur.requestId, "ok");
    setPlatformOverride(sessionIn(c.worktree));                                      // the real session runs in the worker's own worktree (Phase 9: only that session confirms its launch)
    briefs[c.ticket!.key!] = ticketSessionStart(sc.store, c.worktree, { session_id: spec.sessionId, transcript_path: join(sc.f.root, `${c.id}.jsonl`) });
  }
  setPlatformOverride(sessionIn(sc.f.work));
  return briefs;
}
/** A worker's development and verification, then the engine's hand-off. */
export function develop(sc: Scene, key: string, files: Record<string, string> = FILES[key]!): void { sc.work(key, files); }
/** Integrate every worker in the plan's order: a worker cut before another was integrated syncs, is verified again and handed off again, exactly as the skill says. */
export function integrateAll(sc: Scene, order: string[], files: Record<string, Record<string, string>> = FILES): void {
  for (const key of order) {
    let c = sc.child(key);
    if (c.state === "DEVELOPING") { sc.work(key, files[key]!); c = sc.child(key); }
    try { integrateChild(sc.store, "T1", c.team); }
    catch (e) { if ((e as { code?: string }).code !== "NEEDS_SYNC") throw e; syncChild(sc.store, c.team); sc.verified(c.team); handoffChild(sc.store, c.team); integrateChild(sc.store, "T1", c.team); }
  }
}
/** The lead verifies the whole, prepares the report, the developer approves the PR. */
export function toPrApproval(sc: Scene): { hash: string } {
  advance(sc.store, "T1", "VERIFYING"); assert.equal(verifyRecord(sc.store, "T1", PASS).next, "PREPARING_FINAL_REPORT");
  const t = sc.lead(); writeFileSync(join(t.runDir, "body.md"), "Adds the checkout form: an API, a data layer and a UI.\n");
  const r = reportPrepare(sc.store, "T1", { title: "Add the checkout form", bodyFile: join(t.runDir, "body.md") });
  humanApprove(sc, "T1", "pr"); assert.equal(sc.lead().state, "COMPLETING"); return r;
}
/** Blueprint's /complete, simulated through ESSPI's own steps (begin, precheck, the work commit, record): exactly once. */
export function completeOnce(sc: Scene): string { sc.x = { ...sc.x, t: sc.lead() }; return finish(sc.h, sc.x); }
export { commitIn, publish };

// ---- Bitbucket Cloud through the REAL provider code against the fake Bitbucket API (tests/fake-bitbucket.mjs) ---------------------------------------------------
const TOKEN = "TESTTOKEN12345678";
export interface BitbucketHttp { h: H; log: () => Promise<Array<{ method: string; path: string; body?: any }>>; state: (b: unknown) => Promise<unknown>; rule: (r: unknown) => Promise<unknown>; stop: () => void }
export async function bitbucketHttp(): Promise<BitbucketHttp> {
  const child: ChildProcess = spawn(process.execPath, [join(import.meta.dirname, "fake-bitbucket.mjs"), TOKEN], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise<number>((res, rej) => { child.stdout!.once("data", (d) => { const m = /PORT (\d+)/.exec(String(d)); m ? res(Number(m[1])) : rej(new Error("no port")); }); });
  const base = `http://127.0.0.1:${port}`;
  const ctl = async (p: string, body?: unknown) => (await fetch(`${base}/__ctl/${p}`, { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) })).json();
  const dir = mkdtempSync(join(tmpdir(), "esspi-cred-")); chmodSync(dir, 0o700); const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 1, credentials: { "bitbucket.org/acme/site": { type: "repository-access-token", token: TOKEN, apiBase: `${base}/2.0` } } }), { mode: 0o600 }); chmodSync(file, 0o600);
  process.env.ESSPI_CREDENTIALS_FILE = file; forgetSecrets();
  const f = makeFixture(); hostedAs(f, "git@bitbucket.org:acme/site.git"); const store = openStore(f.work); setProviderOverride(null);
  store.mutate((s) => { Object.assign(s.repo ??= { remote: "origin", targetRef: "origin/main" } as never, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "site" }); });
  const h = withStub({ f, store, prov: fakeProvider() });
  return { h, log: () => ctl("log") as never, state: (b) => ctl("state", b), rule: (r) => ctl("rule", r), stop: () => { child.kill(); } };
}
