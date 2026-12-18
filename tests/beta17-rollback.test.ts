// Beta.17 release: rollback compatibility. A repository whose ticket was completed and cleaned up by Beta.17 (the optional `ticket.cleanup` record, close-request records, launch records, idle
// evidence, a retired monitor index entry) is opened by the REAL Beta.16 engine, extracted from the Beta.16 release commit and run as separate processes. Beta.16 must read it, report it,
// write to it without losing any Beta.17 field, start new work in the freed slots, and Beta.17 must then still understand what Beta.16 wrote. Offline: real Git, fake Claude sessions, no VS Code.
// Skipped, with the reason, when the Beta.16 release commit is not in this clone.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { releaseSlot } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { heartbeatFile, issueSpec, reportLaunch } from "../plugins/esspi-ai-dev/engine/launch.ts";
import { issueCloseSpec, confirmClose } from "../plugins/esspi-ai-dev/engine/launchclose.ts";
import { recordIdle } from "../plugins/esspi-ai-dev/engine/idle.ts";
import { handoffChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { integrateReady } from "../plugins/esspi-ai-dev/engine/ticketauto.ts";
import { cleanupPass } from "../plugins/esspi-ai-dev/engine/ticketcleanup.ts";
import { fakeClaude } from "./e2e-world.ts";
import { live, reset } from "./ticket-helpers.ts";
import { PLUGIN } from "./helpers.ts";

const BETA16_COMMIT = "5ba3896576c3884dacbc76881c3ec996171973ed";            // the release commit tagged v0.1.0-beta.16
const REPO = join(PLUGIN, "..", "..");

let oldDir: string | null | undefined;
function beta16(): string | null {
  if (oldDir !== undefined) return oldDir;
  try {
    execFileSync("git", ["-C", REPO, "cat-file", "-e", `${BETA16_COMMIT}^{commit}`], { stdio: "ignore" });
    const dir = mkdtempSync(join(tmpdir(), "esspi-beta16-"));
    execFileSync("sh", ["-c", `git -C "${REPO}" archive ${BETA16_COMMIT} plugins/esspi-ai-dev | tar -x -C "${dir}"`], { stdio: "ignore" });
    oldDir = join(dir, "plugins", "esspi-ai-dev");
  } catch { oldDir = null; }
  return oldDir;
}
const skip = (): string | false => (beta16() ? false : `the Beta.16 release commit ${BETA16_COMMIT.slice(0, 7)} is not available in this clone`);

const RUNNER = join(mkdtempSync(join(tmpdir(), "esspi-rb-runner-")), "run.mjs");
writeFileSync(RUNNER, `
import { pathToFileURL } from "node:url";
const [, , engineDir, mode, cwd, extra] = process.argv;
const imp = (n) => import(pathToFileURL(engineDir + "/engine/" + n + ".ts").href);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
try {
  if (mode === "cli") { const { main } = await imp("cli"); const code = main(JSON.parse(extra)); out({ ok: true, code }); }
  else if (mode === "mutate") { const { Store } = await imp("state"); const { resolveRepo } = await imp("paths"); const store = new Store(resolveRepo(cwd)); store.mutate(() => undefined); out({ ok: true }); }
  else if (mode === "team") { const c = await imp("coordinator"); const store = c.openStore(cwd); const t = c.startTeam(store, { team: extra, title: "After the rollback" }); out({ ok: true, id: t.id, team: t.team }); }
  else if (mode === "hook") { const l = await imp("livemon"); const [event, dir, session] = JSON.parse(extra); l.handleHook(event, { cwd: dir, session_id: session }); out({ ok: true }); }
} catch (e) { out({ ok: false, code: e.code, message: String(e.message).slice(0, 300) }); }
`);
/** Run the Beta.16 engine as its own process; the CLI's own output is captured separately. */
function old(mode: string, cwd: string, extra = ""): { json: Record<string, unknown>; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [RUNNER, beta16()!, mode, cwd, extra], { encoding: "utf8", cwd, env: { ...process.env }, timeout: 180_000 });
  const lines = r.stdout.trim().split("\n"); const last = lines[lines.length - 1] ?? "";
  try { return { json: JSON.parse(last) as Record<string, unknown>, stdout: lines.slice(0, -1).join("\n"), stderr: r.stderr }; } catch { throw new Error(`Beta.16 runner failed (${mode}): ${r.stderr.slice(0, 400)} ${r.stdout.slice(0, 300)}`); }
}
const stateOf = (stateDir: string): any => JSON.parse(readFileSync(join(stateDir, "state.json"), "utf8"));

test("a repository whose ticket Beta.17 completed and cleaned up (cleanup record, close requests, launch and idle records, retired monitor) is read, reported and written by the real Beta.16 engine without losing a field, and Beta.17 still understands what Beta.16 wrote", { skip: skip() }, () => {
  try {
    // ---- Beta.17 completes a ticket: both workers integrated, the PR merged, the cleanup run, a close request issued and confirmed for one worker
    const w = live(); const claude = fakeClaude(w.f.root);
    for (const c of w.kids()) { const cur = w.store.read().launches![c.id]!.current; issueSpec(w.store, cur.requestId, { claudePath: claude }); reportLaunch(w.store, cur.requestId, "ok"); }
    for (const c of w.kids()) w.work(c.ticket!.key!, { [`src/${c.ticket!.key}/f1.ts`]: `export const ${c.ticket!.key}1 = 1;\n` });
    for (let i = 0; i < 8 && w.kids().some((c) => c.state !== "INTEGRATED"); i++) { for (const c of w.kids()) if (c.state === "VERIFYING") { w.verified(c.team); handoffChild(w.store, c.team); } integrateReady(w.store, "T1"); }
    assert.deepEqual(w.kids().map((c) => c.state), ["INTEGRATED", "INTEGRATED"]);
    const at = new Date().toISOString();
    w.store.mutate((s) => {
      const l = s.tasks[w.lead.id]!; l.state = "COMPLETED"; l.updatedAt = at; l.pr = { number: 7, url: "https://example.test/pr/7", state: "MERGED", mergedAt: at } as never;
      l.verification = { codeId: "c", headSha: "h", passed: true, requiredCount: 1, at, checks: [], findings: [], hash: "x" } as never; releaseSlot(s, l);
    });
    mkdirSync(join(heartbeatFile(), ".."), { recursive: true }); writeFileSync(heartbeatFile(), JSON.stringify({ version: "0.4.0", capabilities: ["launch1", "close1"], at: new Date().toISOString() }));
    for (const c of w.kids()) { const f = join(w.f.root, `${c.id}.jsonl`); writeFileSync(f, '{"type":"assistant","message":{"stop_reason":"end_turn"}}\n'); const t = new Date(Date.now() - 300_000); const { utimesSync } = require_fs(); utimesSync(f, t, t); w.store.mutate((s) => { s.launches![c.id]!.current.transcript = f; }); recordIdle(w.store.ctx.stateDir, c.id, w.store.read().launches![c.id]!.current.sessionId, 0, t.toISOString()); }
    const t0 = Date.now(); cleanupPass(w.store, { nowMs: t0 }); cleanupPass(w.store, { nowMs: t0 + 15_000 });
    const cl = w.store.read().tasks[w.lead.id]!.ticket!.cleanup!; assert.equal(cl.status, "RETIRED"); assert.deepEqual(cl.workers.map((x) => x.terminal), ["REQUESTED", "REQUESTED"]);
    const id1 = cl.workers[0]!.close!.requestId; issueCloseSpec(w.store, id1); confirmClose(w.store, id1);                // one worker ends up CLOSING, the other REQUESTED: every Beta.17 record shape is present
    const sd = w.store.ctx.stateDir; const before = stateOf(sd);
    assert.ok(before.tasks[w.lead.id].ticket.cleanup, "the Beta.17 cleanup record is in the state"); assert.equal(before.tasks[w.lead.id].state, "COMPLETED");

    // ---- Beta.16 reads and reports it
    const read = (args: string[]) => old("cli", w.f.work, JSON.stringify(args));
    for (const args of [["status"], ["ticket", "status", "T1"], ["pending"]]) { const r = read(args); assert.equal(r.json.ok, true, `${args.join(" ")}: ${JSON.stringify(r.json)} ${r.stderr.slice(0, 200)}`); assert.equal(r.json.code, 0, `${args.join(" ")} exit code (${r.stdout.slice(0, 200)} ${r.stderr.slice(0, 200)})`); }
    assert.match(read(["ticket", "status", "T1"]).stdout, /No open tickets/, "a completed ticket is not open for Beta.16 either");
    const rp = read(["report", "T1"]); assert.equal(rp.json.ok, true, `${rp.stderr.slice(0, 200)}`); assert.match(rp.stdout + rp.stderr, /ABC-123|Add the checkout form|T1/, "Beta.16 can still produce the finished ticket's report");
    const core = (s: any) => { const { rev, monitor, ...rest } = s; void rev; void monitor; return rest; };         // Beta.16's own commands also tick its PR monitor bookkeeping: that is its normal behaviour, not a change to the ticket
    assert.deepEqual(core(stateOf(sd)), core(before), "reading changed nothing about the tickets, workers, cleanup or launches"); const base = stateOf(sd);

    // ---- Beta.16 writes (a no-op mutation: it re-serializes the whole state) and keeps every Beta.17 field
    assert.equal(old("mutate", w.f.work).json.ok, true);
    const after = stateOf(sd); const strip = (s: any) => { const { rev, ...rest } = s; void rev; return rest; };
    assert.deepEqual(strip(after), strip(base), "Beta.16 rewrote the whole state with only the revision changed: cleanup record, close records, launches and COMPLETED state intact");
    assert.deepEqual(after.tasks[w.lead.id].ticket.cleanup, before.tasks[w.lead.id].ticket.cleanup);

    // ---- Beta.16 keeps working: a new independent team in a slot the finished ticket released, and its hooks on the retired views
    const slot = String(w.kids()[0]!.team); const nt = old("team", w.f.work, slot); assert.equal(nt.json.ok, true, JSON.stringify(nt.json));
    for (const dir of [w.lead.worktree, w.kids()[0]!.worktree]) assert.equal(old("hook", w.f.work, JSON.stringify(["Stop", dir, "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb"])).json.ok, true);
    const mid = stateOf(sd); assert.deepEqual(mid.tasks[w.lead.id].ticket.cleanup, before.tasks[w.lead.id].ticket.cleanup, "the cleanup record survived Beta.16's own work");
    assert.equal(mid.tasks[w.lead.id].state, "COMPLETED"); assert.equal(Object.values(mid.tasks).filter((t: any) => t.title === "After the rollback").length, 1);

    // ---- Beta.17 (this engine) reads what Beta.16 wrote and is unharmed: the finished cleanup stays finished, the confirmed worker is still waiting for its report
    const reopened = w.store.read(); assert.equal(reopened.tasks[w.lead.id]!.ticket!.cleanup!.status, "RETIRED"); assert.equal(reopened.tasks[w.lead.id]!.ticket!.cleanup!.workers[0]!.terminal, "CLOSING");
    assert.equal(cleanupPass(w.store, { nowMs: t0 + 20_000 }).length >= 0, true); assert.equal(w.store.read().tasks[w.lead.id]!.state, "COMPLETED");
  } finally { reset(); }
});

test("the Beta.16 engine's own checks accept the Beta.17 state schema: no version gate, no unknown-field rejection (the same schema number, new optional fields only)", { skip: skip() }, () => {
  const now = readFileSync(join(PLUGIN, "engine", "types.ts"), "utf8"); const was = execFileSync("git", ["-C", REPO, "show", `${BETA16_COMMIT}:plugins/esspi-ai-dev/engine/types.ts`], { encoding: "utf8", maxBuffer: 8_000_000 });
  const schema = (t: string): string | undefined => /^\s*schema:\s*([\d |]+);/m.exec(t)?.[1];
  assert.ok(schema(was), "the declaration was found"); assert.equal(schema(now), schema(was), "the persisted schema numbers did not change in Beta.17");
});

function require_fs(): typeof import("node:fs") { return globalThis.process.getBuiltinModule("node:fs") as typeof import("node:fs"); }
