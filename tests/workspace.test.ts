import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { cancel, cleanup, openStore, planSubmit, startTeam, stop } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { realish } from "../plugins/esspi-ai-dev/engine/paths.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import {
  disable, enable, labelFor, openText, pathFor, parseJsonc, reconcile, setHidden, statusText, syncText, workspaceFile,
} from "../plugins/esspi-ai-dev/engine/workspace.ts";
import { BIN, makeFixture, sh } from "./helpers.ts";

afterEach(() => { delete process.env.ESSPI_CODE_BIN; });

/** A fake `code` that only records how it was called. Real VS Code is never launched by tests. */
function fakeCode(): { log: string } {
  const dir = mkdtempSync(join(tmpdir(), "fakecode-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "code"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.99.0-fake"; exit 0; fi\necho "$@" >> "${log}"\n`);
  chmodSync(join(dir, "code"), 0o755);
  process.env.ESSPI_CODE_BIN = join(dir, "code");
  return { log };
}
const calls = (log: string): string => (existsSync(log) ? readFileSync(log, "utf8") : "");

function setup(enabled = true) {
  const f = makeFixture();
  const code = fakeCode();
  const store = openStore(f.work);
  if (enabled) enable(store);
  return { f, store, code };
}
const docOf = (store: Store) => JSON.parse(readFileSync(workspaceFile(store), "utf8")) as { folders: Array<{ name: string; path: string }>; settings: Record<string, unknown>; [k: string]: unknown };
const rootsOf = (store: Store) => docOf(store).folders.map((x) => realish(resolve(dirname(workspaceFile(store)), x.path)));

test("opt-in: nothing is generated while disabled; enabling creates the file OUTSIDE the repo and opens nothing", () => {
  const { f, store, code } = setup(false);
  startTeam(store, { team: "1", title: "Develop the header" });
  assert.ok(!existsSync(workspaceFile(store)));
  assert.match(syncText(store), /disabled \(opt-in\)/);
  assert.match(openText(store), /disabled/);
  const msg = enable(store);
  assert.match(msg, /ENABLED/); assert.ok(existsSync(workspaceFile(store)));
  assert.ok(!workspaceFile(store).startsWith(f.work));                                    // not in tracked source
  assert.equal(sh(f.work, "status", "--porcelain"), "");                                   // repo untouched
  assert.equal(calls(code.log), "");                                                       // no window opened
  assert.match(disable(store), /DISABLED/);
});

test("generated view: original checkout + each active worktree with readable labels; valid JSON; no secrets; idempotent", () => {
  const { store } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  const doc = docOf(store);
  assert.deepEqual(doc.folders.map((x) => x.name), ["work — Main", "Team 1 — Header", "Team 2 — Footer"]);
  assert.deepEqual(rootsOf(store), [realish(store.ctx.repoRoot), realish(t1.worktree), realish(t2.worktree)]);
  assert.deepEqual(doc.settings, {});
  const before = readFileSync(workspaceFile(store), "utf8");
  assert.equal(reconcile(store).changed, false);
  assert.equal(readFileSync(workspaceFile(store), "utf8"), before);
  assert.doesNotMatch(before, /token|secret|password/i);
  assert.equal(labelFor({ ...t1, title: "Build the hero banner" }), "Team 1 — Hero banner");
});

test("simultaneous creation from two terminals: one valid file, each root exactly once", async () => {
  const { f, store, code } = setup();
  const run = (args: string[]) => new Promise<number | null>((res) => { const p = spawn(process.execPath, [BIN, ...args], { cwd: f.work, env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } }); p.on("close", res); });
  const codes = await Promise.all([run(["start", "1", "Develop the header"]), run(["start", "2", "Develop the footer"]), run(["start", "3", "Develop the hero banner"])]);
  assert.deepEqual(codes, [0, 0, 0]);
  const roots = rootsOf(store);
  assert.equal(roots.length, 4); assert.equal(new Set(roots).size, 4);
  assert.deepEqual(docOf(store).folders.map((x) => x.name).sort(), ["Team 1 — Header", "Team 2 — Footer", "Team 3 — Hero banner", "work — Main"]);
  assert.equal(calls(code.log), "");
});

test("your own edits survive: unknown keys, settings, your own roots, your renames; manual edit detected and backed up", () => {
  const { store } = setup();
  startTeam(store, { team: "1", title: "Develop the header" });
  const notes = mkdtempSync(join(tmpdir(), "mynotes-"));
  const doc = docOf(store) as Record<string, unknown> & ReturnType<typeof docOf>;
  doc.settings = { "editor.fontSize": 18 };
  doc.extensions = { recommendations: ["esbenp.prettier-vscode"] };
  doc.folders[1]!.name = "My header work";                                               // user renamed a managed root
  doc.folders.push({ name: "My notes", path: notes });                                    // user-added root
  writeFileSync(workspaceFile(store), JSON.stringify(doc));
  startTeam(store, { team: "2", title: "Develop the footer" });
  const after = docOf(store);
  assert.deepEqual(after.settings, { "editor.fontSize": 18 });
  assert.deepEqual(after.extensions, { recommendations: ["esbenp.prettier-vscode"] });
  assert.ok(after.folders.some((x) => x.name === "My header work"));                      // rename kept
  assert.ok(after.folders.some((x) => x.name === "My notes" && x.path === notes));        // your root untouched
  assert.ok(after.folders.some((x) => x.name === "Team 2 — Footer"));
  assert.ok(existsSync(workspaceFile(store) + ".bak"));                                   // backup of the hand-edited version
  const msg = syncText(store);
  assert.match(msg, /already up to date/); assert.match(msg, /kept your own entries: My notes/);
});

test("duplicate roots are collapsed by canonical path (alias path, symlink alias, repeated entries)", () => {
  const { f, store } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const link = join(f.root, "alias"); symlinkSync(t1.worktree, link);
  const doc = docOf(store);
  doc.folders.push({ name: "dup via symlink", path: link }, { name: "dup via dots", path: join(t1.worktree, "..", "..", "worktrees", "..", "worktrees", t1.worktree.split("/").pop()!) }, { ...doc.folders[1]! });
  writeFileSync(workspaceFile(store), JSON.stringify(doc));
  reconcile(store);
  const roots = rootsOf(store);
  assert.equal(roots.filter((r) => r === realish(t1.worktree)).length, 1);
  assert.equal(new Set(roots).size, roots.length);
});

test("lifecycle: stopped/waiting teams stay visible; cancelled leaves the view only when clean; dirty worktrees are preserved; your files untouched", () => {
  const { store } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  writeFileSync(join(t1.runDir, "p.md"), "# Plan\nBuild the header, tests first. Acceptance: renders.");
  planSubmit(store, "1", join(t1.runDir, "p.md"), ["a.tsx"]);                              // waiting for approval
  stop(store, "2");                                                                      // paused
  reconcile(store);
  assert.equal(rootsOf(store).length, 3);                                                // both still shown
  writeFileSync(join(t2.worktree, "wip.txt"), "unsaved\n");
  cancel(store, "2");
  assert.equal(rootsOf(store).length, 3);                                                // cancelled but DIRTY: kept in view (work preserved)
  rmSync(join(t2.worktree, "wip.txt"));
  reconcile(store);
  assert.equal(rootsOf(store).length, 2);                                                // clean: leaves the view
  assert.ok(existsSync(t2.worktree));                                                    // ...but nothing was deleted
  cleanup(store, t2.id);
  assert.deepEqual(docOf(store).folders.map((x) => x.name), ["work — Main", "Team 1 — Header"]);
});

test("remove/add team: hides from the VIEW only (team, worktree, preview untouched), persists, restores; a reused team id with a new task shows again", () => {
  const { store } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  const stateBefore = readFileSync(store.stateFile, "utf8");
  assert.match(setHidden(store, "team2", true), /Nothing was stopped, deleted or discarded/);
  assert.equal(readFileSync(store.stateFile, "utf8"), stateBefore);                       // coordinator state untouched
  assert.ok(existsSync(t2.worktree)); assert.equal(store.task(t2.id).state, "INITIALIZING");
  reconcile(store);                                                                      // hidden persists across reconciles
  assert.deepEqual(docOf(store).folders.map((x) => x.name), ["work — Main", "Team 1 — Header"]);
  assert.match(statusText(store), /Hidden from the view \(still running\): team 2/);
  setHidden(store, "team2", false);
  assert.equal(docOf(store).folders.length, 3);
  setHidden(store, "2", true);
  cancel(store, "2"); cleanup(store, t2.id);
  const t2b = startTeam(store, { team: "2", title: "Develop the footer again" });         // same team id, new task + worktree
  assert.notEqual(t2b.worktree, t2.worktree);
  assert.ok(docOf(store).folders.some((x) => /Footer again/.test(x.name)));
  void t1;
});

test("bad paths: a deleted worktree and a symlink escape are dropped/rejected with a warning, never crash, never added", () => {
  const { f, store } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  rmSync(t1.worktree, { recursive: true, force: true });
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  rmSync(t2.worktree, { recursive: true, force: true }); symlinkSync(outside, t2.worktree);
  const r = reconcile(store);
  assert.equal(rootsOf(store).length, 1);                                                 // only the original checkout
  assert.ok(r.warnings.some((w) => /worktree missing/.test(w)));
  assert.ok(r.warnings.some((w) => /symlink escape/.test(w)));
  assert.ok(!rootsOf(store).includes(realish(outside)));
  void f;
});

test("a broken workspace file never blocks development; it is refused (not overwritten) until you fix it or --rebuild", () => {
  const { store } = setup();
  startTeam(store, { team: "1", title: "Develop the header" });
  writeFileSync(workspaceFile(store), "{ this is : not json");
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });                // must still succeed
  assert.equal(store.task(t2.id).state, "INITIALIZING");
  assert.equal(readFileSync(workspaceFile(store), "utf8"), "{ this is : not json");        // not clobbered
  assert.match(statusText(store), /File problem|Last error \(development was NOT blocked\)/);
  assert.throws(() => reconcile(store), /not valid JSON/);
  const out = syncText(store, true);
  assert.match(out, /updated/); assert.equal(docOf(store).folders.length, 3);
  assert.equal(readFileSync(workspaceFile(store) + ".bak", "utf8"), "{ this is : not json");
});

test("VS Code CLI: `open` uses a NEW window only on explicit request; sync/team start never call it; missing CLI gives manual steps", () => {
  const { store, code } = setup();
  startTeam(store, { team: "1", title: "Develop the header" }); syncText(store);
  assert.equal(calls(code.log), "");
  const msg = openText(store);
  assert.match(calls(code.log), /^--new-window .*esspi-ai-dev\.code-workspace/);
  assert.match(msg, /NEW window.*terminals were not touched/s);
  assert.match(statusText(store), /Last opened by ESSPI: 20/);
  startTeam(store, { team: "2", title: "Develop the footer" });
  assert.match(statusText(store), /Pending refresh: the file changed since you last opened it/);   // honest: we cannot refresh a running window
  process.env.ESSPI_CODE_BIN = "/nonexistent/code";
  const manual = openText(store);
  assert.match(manual, /not available here, so nothing was opened[\s\S]*Open Workspace from File/);
  assert.ok(existsSync(workspaceFile(store)));
});

test("view is not a boundary: workspace ops never change coordinator state, and the guard still blocks cross-team / original-checkout writes", () => {
  const { store, f } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  const t2 = startTeam(store, { team: "2", title: "Develop the footer" });
  for (const t of [t1, t2]) { writeFileSync(join(t.runDir, "p.md"), "# Plan\nBuild it, tests first. Acceptance: renders."); planSubmit(store, t.team, join(t.runDir, "p.md"), ["x.tsx"]); recordDecision(store, { team: t.team, type: "plan", decision: "approve" }); }
  const state = readFileSync(store.stateFile, "utf8");
  syncText(store); openText(store); setHidden(store, "1", true); setHidden(store, "1", false); statusText(store);
  assert.equal(readFileSync(store.stateFile, "utf8"), state);                             // zero coordinator state changes, zero approvals
  assert.deepEqual(rootsOf(store).includes(realish(t2.worktree)), true);                  // team 2 IS visible in the multi-root view...
  const w = (cwd: string, file: string) => decide({ tool_name: "Write", tool_input: { file_path: file }, cwd }).decision;
  assert.equal(w(t1.worktree, join(t2.worktree, "x.ts")), "deny");                         // ...yet team 1 still cannot edit it
  assert.equal(w(t1.worktree, join(f.work, "app.txt")), "deny");
  assert.equal(w(t1.worktree, join(t1.worktree, "x.ts")), "allow");
  assert.equal(decide({ tool_name: "Bash", tool_input: { command: "esspi workspace open" }, cwd: t1.worktree, agent_type: "esspi-ai-dev:development" }).decision, "deny");
});

test("view limit: extra teams beyond maxRoots are reported, not silently dropped", () => {
  const { store } = setup();
  writeFileSync(store.configFile, JSON.stringify({ workspaceManager: { enabled: true, maxRoots: 2 } }));
  for (const n of ["1", "2", "3"]) startTeam(store, { team: n, title: `Task ${n}` });
  assert.equal(rootsOf(store).length, 2);
  assert.match(statusText(store), /Not shown \(root limit\): team 2, team 3/);
});

test("restart/crash resilience: lost metadata adopts existing roots without duplicating; leftover temp files are harmless", () => {
  const { store } = setup();
  const t1 = startTeam(store, { team: "1", title: "Develop the header" });
  rmSync(join(dirname(workspaceFile(store)), "meta.json"));                                // crash lost the sidecar
  writeFileSync(workspaceFile(store) + ".999.deadbeef.tmp", "{ half-written");              // interrupted write leftover
  const r = reconcile(store);
  assert.equal(rootsOf(store).filter((x) => x === realish(t1.worktree)).length, 1);
  assert.equal(r.added.length, 0);
});

test("path rule + JSONC: relative when they share a deep ancestor, absolute otherwise; comments/trailing commas parse", () => {
  assert.equal(pathFor("/home/dev/.esspi-ai-dev/ab/workspace/x.code-workspace", "/home/dev/projects/site"), "../../../projects/site");
  assert.equal(pathFor("/home/dev/.esspi-ai-dev/ab/workspace/x.code-workspace", "/mnt/d/other/site"), "/mnt/d/other/site");
  const p = parseJsonc('{ // c\n "folders": [ {"path": "a",}, /* x */ ], "u": "http://not-a-comment" }');
  assert.equal(p.hadComments, true); assert.deepEqual((p.value as { folders: unknown[] }).folders, [{ path: "a" }]);
  assert.equal((p.value as { u: string }).u, "http://not-a-comment");
});
