// Beta.14 Phase 9: the zero-model smoke test of the ESSPI Launcher, and the activation heartbeat it relies on. No VS Code, no Claude session and no model: the outside world is injected.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { formatSmoke, runSmoke } from "../extensions/esspi-launcher/scripts/smoke.mjs";
import { plan } from "../extensions/esspi-launcher/scripts/build-vsix.mjs";
import { buildVsix } from "../extensions/esspi-launcher/scripts/build-vsix.mjs";
import { PLUGIN } from "./helpers.ts";

const ext = createRequire(import.meta.url)("../extensions/esspi-launcher/extension.js") as { writeHeartbeat: (fs: unknown, home: string, version: string, workspaces?: unknown[]) => boolean };
const m = plan();
const ID = `${m.publisher}.${m.name}`;
const fakeCode = (out: string, status = 0) => ({ run: (cmd: string, args: string[], opts?: Record<string, unknown>) => cmd === "fake-code" ? { status, stdout: out, stderr: "" } : (require_("node:child_process") as typeof import("node:child_process")).spawnSync(cmd, args, { encoding: "utf8", ...opts }) });
const require_ = createRequire(import.meta.url);
function world() {
  const root = mkdtempSync(join(tmpdir(), "esspi-smoke-test-")); const home = join(root, "home"); mkdirSync(home, { recursive: true, mode: 0o700 });
  const vsix = buildVsix({ out: join(root, "dist") }).path;
  return { root, home, vsix };
}
const status = (r: ReturnType<typeof runSmoke>, name: string): string => r.results.find((x) => x.name === name)!.status;

test("the activation heartbeat is written owner-only and atomically, and a failure to write it never throws", () => {
  const w = world(); const fs = require_("node:fs");
  assert.equal(ext.writeHeartbeat(fs, w.home, "9.9.9", [w.root, 42, "/second/folder"]), true);
  const hb = JSON.parse(readFileSync(join(w.home, "launcher-heartbeat.json"), "utf8")); assert.equal(hb.extension, ID); assert.equal(hb.version, "9.9.9"); assert.equal(hb.pid, process.pid);
  assert.deepEqual(hb.workspaces, [w.root, "/second/folder"], "0.3.0 reports the folders of its window (strings only), so setup can tell whether it is running for THIS repository");
  assert.equal(statSync(join(w.home, "launcher-heartbeat.json")).mode & 0o077, 0, "closed to other users");
  assert.equal(ext.writeHeartbeat(fs, join(w.home, "launcher-heartbeat.json", "nope"), "1"), false, "an unwritable folder is not an error");
  assert.match(readFileSync(join(process.cwd(), "extensions", "esspi-launcher", "extension.js"), "utf8"), /writeHeartbeat\(fs, home, version, workspaces\)[\s\S]*setInterval\(beat, 30_000\)/, "activate() beats at activation and on a timer");
});

test("smoke: everything in place passes; a stale package, an old version, a dead extension and a missing command are each reported for what they are", () => {
  const w = world(); const calls: string[] = [];
  const deps = { run: (cmd: string, args: string[], opts?: Record<string, unknown>) => { calls.push(cmd); return fakeCode(`some.other@1.0.0\n${ID}@${m.version}\n`).run(cmd, args, opts); } };
  const fs = require_("node:fs"); ext.writeHeartbeat(fs, w.home, m.version);
  const inst = join(w.root, "extensions", `${ID}-${m.version}`); mkdirSync(inst, { recursive: true }); writeFileSync(join(inst, "extension.js"), readFileSync(join(process.cwd(), "extensions", "esspi-launcher", "extension.js")));
  const ok = runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [join(w.root, "extensions")], esspi: join(PLUGIN, "bin", "esspi"), deps });
  for (const n of ["vsix", "installed", "installed-files", "activated", "engine"]) assert.equal(status(ok, n), "PASS", `${n}: ${ok.results.find((x) => x.name === n)!.detail}`);
  assert.equal(status(ok, "launcher.json"), "SKIP"); assert.equal(ok.ok, true);
  assert.ok(calls.every((c) => ["fake-code", "git", process.execPath].includes(c)), `only git, node and the extension host's command ran: ${calls.join(", ")}`);
  assert.ok(!calls.some((c) => /claude/i.test(c)), "no Claude session is started");
  assert.match(formatSmoke(ok), /no model calls/);

  writeFileSync(w.vsix, "not the build"); assert.equal(status(runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [], deps }), "vsix"), "FAIL");
  const old = runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [], deps: { run: (c: string, a: string[], o?: Record<string, unknown>) => fakeCode(`${ID}@0.0.1\n`).run(c, a, o) } }); assert.equal(status(old, "installed"), "FAIL");
  const none = runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [], deps: { run: (c: string, a: string[], o?: Record<string, unknown>) => fakeCode("some.other@1.0.0\n").run(c, a, o) } }); assert.equal(status(none, "installed"), "FAIL"); assert.match(none.results.find((x) => x.name === "installed")!.detail, /code --install-extension/);
  assert.equal(status(runSmoke({ vsix: w.vsix, home: w.home, code: "no-such-command-xyz", extensionsDirs: [], deps }), "installed"), "SKIP", "a missing `code` command is a skip, never a pass");
  const stale = runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [], maxAge: 120, deps: { ...deps, now: () => Date.now() + 10 * 60_000 } }); assert.equal(status(stale, "activated"), "FAIL");
  writeFileSync(join(w.home, "launcher-heartbeat.json"), JSON.stringify({ v: 1, extension: "evil.other", version: m.version, pid: 1, at: new Date().toISOString() })); assert.equal(status(runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [], deps }), "activated"), "FAIL");
  writeFileSync(join(inst, "extension.js"), "// changed\n"); assert.equal(status(runSmoke({ vsix: w.vsix, home: w.home, code: "fake-code", extensionsDirs: [join(w.root, "extensions")], deps }), "installed-files"), "FAIL");
});

test("smoke: the file the launcher trusts is judged (owner, capabilities); nothing is reported PASS that was not checked", () => {
  const w = world(); const f = join(w.home, "launcher.json");
  writeFileSync(f, JSON.stringify({ v: 1, protocol: 1, capabilities: ["launch1"], esspi: join(PLUGIN, "bin", "esspi") })); chmodSync(f, 0o600);
  const base = { vsix: w.vsix, home: w.home, code: "no-such-command-xyz", extensionsDirs: [] as string[], esspi: join(PLUGIN, "bin", "esspi") };
  assert.equal(status(runSmoke(base), "launcher.json"), "PASS");
  writeFileSync(f, JSON.stringify({ v: 1, protocol: 1, capabilities: ["lead-launch1"], esspi: join(PLUGIN, "bin", "esspi") })); assert.equal(status(runSmoke(base), "launcher.json"), "FAIL", "an engine that does not offer launch1 cannot drive this launcher");
  writeFileSync(f, JSON.stringify({ v: 1, protocol: 1, capabilities: ["launch1"], esspi: join(PLUGIN, "bin", "esspi") })); chmodSync(f, 0o666); assert.equal(status(runSmoke(base), "launcher.json"), "FAIL", "writable by others");
  assert.equal(status(runSmoke({ ...base, esspi: join(w.root, "missing") }), "engine"), "FAIL");
});
