// Beta.16: the launcher installs even when VS Code's window connection is gone (WSL removed /run/user/<id> while the VS Code server kept running). Offline: fake runners, fake VS Code
// server folders, real sockets in a temporary folder. Nothing here can reach a real VS Code (the real runner is never used, and tests/helpers.ts empties ESSPI_LAUNCHER_CODE).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  approvalIdFor as approvalId, assessLauncher, formatLauncher, installApproved, installLauncher, ipcStatus, LAUNCHER_ID, launcherApplyText, readBundle, serverCliFor,
  type CodeCli, type RunResult, type Runner,
} from "../plugins/esspi-ai-dev/engine/launchersetup.ts";
import { makeFixture, PLUGIN } from "./helpers.ts";

const COMMIT = "b0a88f1ae0e77a6c2f8c67a67ff4f514ab307a97";
const STALE_SOCKET = "/run/user/1000/vscode-ipc-bf4e0170-54e2-46d8-b0ad-1ef5485b2cfd.sock";
const ENOENT = `Unable to connect to VS Code server: Error in request.\nError: connect ENOENT ${STALE_SOCKET}\n    at PipeConnectWrap.afterConnect`;

const bundle = (() => { const b = readBundle(PLUGIN); assert.ok(b.ok, "the plugin carries its launcher package"); return b.ok ? b.bundle : (null as never); })();

/** A fake ~/.vscode-server with one build: the remote command, the server's own command, and the product.json that names the build. */
function vscodeHome(commit = COMMIT, o: { productCommit?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "esspi-b16-home-")); const root = join(home, ".vscode-server", "bin", commit);
  mkdirSync(join(root, "bin", "remote-cli"), { recursive: true });
  const remote = join(root, "bin", "remote-cli", "code"), server = join(root, "bin", "code-server");
  for (const p of [remote, server]) { writeFileSync(p, "#!/bin/sh\nexit 1\n"); chmodSync(p, 0o755); }
  writeFileSync(join(root, "product.json"), JSON.stringify({ commit: o.productCommit ?? commit }));
  return { home, root, remote, server, code: { path: remote, kind: "remote-shim" } as CodeCli };
}

/** A fake VS Code: the remote command fails like the real one without its socket; the server's command works. Records every command it was given. */
function fakeVsCode(v: ReturnType<typeof vscodeHome>, o: { remoteWorks?: boolean; installed?: string | null; failInstalls?: number; staleAfterInstall?: boolean } = {}) {
  const calls: Array<{ cmd: string; args: string[]; drop?: string[] }> = []; const st = { installed: o.installed ?? null as string | null, failInstalls: o.failInstalls ?? 0 };
  const ok = (stdout = ""): RunResult => ({ status: 0, stdout, stderr: "" });
  const run: Runner = (cmd, args, _t, drop) => {
    calls.push({ cmd, args, drop });
    if (cmd === v.remote && !o.remoteWorks) return { status: 1, stdout: "", stderr: ENOENT };
    if (args[0] === "--list-extensions") return ok(st.installed ? `${LAUNCHER_ID}@${st.installed}\n` : "other.ext@1.0.0\n");
    if (args[0] === "--install-extension") {
      if (st.failInstalls > 0) { st.failInstalls--; return { status: 1, stdout: "", stderr: "Failed Installing Extensions: simulated" }; }
      st.installed = o.staleAfterInstall ? "0.2.0" : bundle.version; return ok("Extension was successfully installed.");
    }
    return { status: 2, stdout: "", stderr: "unexpected command" };
  };
  return { run, calls, st };
}
const heartbeat = (repo: string, over: Record<string, unknown> = {}): string => JSON.stringify({ version: bundle.version, at: new Date().toISOString(), workspaces: [repo], ...over });
const base = (v: ReturnType<typeof vscodeHome>, repo: string, extra: Record<string, unknown> = {}) => ({ bundle: { ok: true as const, bundle }, declined: false, platform: "wsl2" as const, code: v.code, home: v.home, heartbeat: heartbeat(repo, { at: "2000-01-01T00:00:00Z" }), ...extra });

// ------------------------------------------------------------------------------------------------------------------ the window connection is judged before it is used
test("the connection check names each failure: not set, folder gone, file gone, not a socket, a stale socket nobody listens on; and a live one is fine", async () => {
  const dir = mkdtempSync(join(tmpdir(), "esspi-b16-ipc-"));
  assert.equal(ipcStatus({ env: {} }).state, "unset");
  const gone = ipcStatus({ env: { VSCODE_IPC_HOOK_CLI: join(dir, "no-such-folder", "vscode-ipc-a.sock") }, probe: false });
  assert.equal(gone.state, "dir-missing"); assert.match(gone.why, /no longer exists[\s\S]*systemd[\s\S]*login session/);
  assert.equal(ipcStatus({ env: { VSCODE_IPC_HOOK_CLI: join(dir, "vscode-ipc-b.sock") }, probe: false }).state, "missing");
  writeFileSync(join(dir, "plain.sock"), "x"); assert.equal(ipcStatus({ env: { VSCODE_IPC_HOOK_CLI: join(dir, "plain.sock") } }).state, "not-socket");
  // a socket file left behind by a process that is gone: it exists, nothing answers
  const stale = join(dir, "stale.sock");
  spawnSync(process.execPath, ["-e", "require('net').createServer().listen(process.argv[1],()=>process.exit(0))", stale], { timeout: 10_000 });
  const st = ipcStatus({ env: { VSCODE_IPC_HOOK_CLI: stale } }); assert.equal(st.state, "refused", st.why); assert.match(st.why, /nothing is listening/);
  // a live one
  const live = join(dir, "live.sock");
  const child = spawn(process.execPath, ["-e", "require('net').createServer(()=>{}).listen(process.argv[1],()=>console.log('ready'))", live], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((res, rej) => { child.stdout!.once("data", () => res()); child.once("error", rej); setTimeout(() => rej(new Error("no socket")), 10_000); });
    assert.equal(ipcStatus({ env: { VSCODE_IPC_HOOK_CLI: live } }).state, "ok");
  } finally { child.kill(); }
});

// ------------------------------------------------------------------------------------------------------------------ the fallback
test("a missing connection falls back to the matching server's own command: the broken command is not even tried, the install is verified, VS Code is not touched otherwise", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v);
  const a = assessLauncher(f.work, { ...base(v, f.work), run: vs.run, ipc: { state: "dir-missing", path: STALE_SOCKET, why: "VS Code's connection file is gone because its folder /run/user/1000 no longer exists" } });
  assert.equal(a.action, "install"); assert.equal(a.via, "server-cli"); assert.equal(a.code?.kind, "server-cli"); assert.equal(a.code?.path, v.server); assert.equal(a.connection, "ok");
  assert.ok(vs.calls.every((c) => c.cmd === v.server), "the remote command, whose connection is known to be gone, was never run");
  assert.ok(vs.calls.every((c) => c.drop?.includes("VSCODE_IPC_HOOK_CLI")), "the server's command runs without the window's connection variable");
  assert.match(formatLauncher(a, "abcd1234").join("\n"), /Awaiting Developer Approval[\s\S]*Server's own command, used because this terminal's window connection is not usable|VS Code Server's own command, used because/);
  const done = installApproved(f.work, "11112222", "ignored", { ...base(v, f.work), run: vs.run, ipc: { state: "missing", path: STALE_SOCKET, why: "gone" } });
  assert.equal(done.outcome.attempted, false, "an approval id that names another package installs nothing");
  const out = installLauncher(a, { run: vs.run });
  assert.equal(out.ok, true); assert.equal(out.installed, bundle.version); assert.equal(out.reloadNeeded, true);
  assert.match(out.text, /INSTALLED but not yet ACTIVATED[\s\S]*Reload Window[\s\S]*server's own command|VS Code Server's own command/);
  const argv = vs.calls.map((c) => c.args.join(" "));
  assert.ok(argv.includes(`--install-extension ${bundle.path}`), "the bundled file, and nothing else, is installed"); assert.ok(argv.every((x) => !/--force|--profile|--extensions-dir|--user-data-dir/.test(x)), "no --force: an equal or newer version is never replaced");
});

test("the remote command that fails like the real one (ENOENT on the socket) is answered by the server's command, and a working connection is used as before", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v);
  const a = assessLauncher(f.work, { ...base(v, f.work), run: vs.run });                           // no ipc given and a caller-supplied runner: the command itself reports the failure
  assert.equal(a.via, "server-cli"); assert.equal(vs.calls[0]!.cmd, v.remote, "tried first"); assert.equal(vs.calls[1]!.cmd, v.server, "then the server's own command");
  const ok = fakeVsCode(v, { remoteWorks: true }); const b = assessLauncher(f.work, { ...base(v, f.work), run: ok.run });
  assert.equal(b.via, "cli"); assert.equal(b.code?.path, v.remote); assert.ok(ok.calls.every((c) => c.cmd === v.remote), "nothing but the working command was used");
});

test("the server's command is trusted only when it belongs to the same VS Code build, inside this account's ~/.vscode-server; Windows-side and unrelated commands never qualify", () => {
  const v = vscodeHome();
  const good = serverCliFor(v.code, { home: v.home }); assert.ok(good.ok); if (good.ok) { assert.equal(good.cli.path, v.server); assert.equal(good.commit, COMMIT); }
  const mismatch = vscodeHome(COMMIT, { productCommit: "0".repeat(40) }); const m = serverCliFor(mismatch.code, { home: mismatch.home }); assert.ok(!m.ok); assert.match(m.ok ? "" : m.why, /commit and folder name disagree/);
  const elsewhere = vscodeHome(); const other = mkdtempSync(join(tmpdir(), "esspi-b16-other-")); const e = serverCliFor(elsewhere.code, { home: other }); assert.ok(!e.ok);
  const win = serverCliFor({ path: "/mnt/c/Users/x/AppData/Local/Programs/Microsoft VS Code/bin/code", kind: "windows-host" }, { home: v.home }); assert.ok(!win.ok);
  const plain = serverCliFor({ path: "/usr/bin/code", kind: "local" }, { home: v.home }); assert.ok(!plain.ok);
  const noServer = vscodeHome(); writeFileSync(noServer.server, "x"); chmodSync(noServer.server, 0o644); assert.ok(!serverCliFor(noServer.code, { home: noServer.home }).ok, "a command that is not executable is not used");
});

test("when neither command works, setup says exactly why and gives a manual route that does not need the broken connection; nothing is changed", () => {
  const f = makeFixture(); const v = vscodeHome();
  const dead: Runner = () => ({ status: 1, stdout: "", stderr: ENOENT });
  const a = assessLauncher(f.work, { ...base(v, f.work), run: dead, ipc: { state: "dir-missing", path: STALE_SOCKET, why: "VS Code's connection file is gone because its folder /run/user/1000 no longer exists" } });
  assert.equal(a.action, "manual"); assert.equal(a.connection, "unavailable"); assert.match(a.reason, /could not be reached[\s\S]*\/run\/user\/1000[\s\S]*server's own command also failed|server's own command/);
  const text = formatLauncher(a, "abcd1234").join("\n");
  assert.match(text, /MANUAL LAUNCHING/); assert.match(text, /Install from VSIX/); assert.ok(text.includes(`${v.server} --install-extension ${bundle.path}`), "the server's own command, spelled out");
  assert.match(text, /your choice; ESSPI never does this for you[\s\S]*enable-linger/); assert.match(text, /esspi ticket launch T<n> --manual/);
  assert.equal(installLauncher(a).attempted, false, "a manual assessment installs nothing");
});

// ------------------------------------------------------------------------------------------------------------------ safeguards stay
test("checksum, version, no downgrade and the after-install check all still hold on the fallback path", () => {
  const f = makeFixture(); const v = vscodeHome(); const ipc = { state: "missing" as const, path: STALE_SOCKET, why: "gone" };
  // a newer launcher is never replaced
  const newer = fakeVsCode(v, { installed: "9.9.9" }); const k = assessLauncher(f.work, { ...base(v, f.work), run: newer.run, ipc });
  assert.equal(k.action, "keep-newer"); assert.equal(installLauncher(k, { run: newer.run }).attempted, false); assert.ok(!newer.calls.some((c) => c.args[0] === "--install-extension"));
  // an older one is updated, an equal one is left alone
  const old = fakeVsCode(v, { installed: "0.2.0" }); assert.equal(assessLauncher(f.work, { ...base(v, f.work), run: old.run, ipc }).action, "update");
  const same = fakeVsCode(v, { installed: bundle.version }); assert.equal(assessLauncher(f.work, { ...base(v, f.work), run: same.run, ipc }).action, "none");
  // VS Code says "installed" but lists another version: not called installed
  const liar = fakeVsCode(v, { staleAfterInstall: true }); const a = assessLauncher(f.work, { ...base(v, f.work), run: liar.run, ipc });
  const r = installLauncher(a, { run: liar.run }); assert.equal(r.ok, false); assert.match(r.text, /lists 0\.2\.0, not/);
  // a package whose bytes changed since it was proposed is not installed
  const fake = fakeVsCode(v); const b = assessLauncher(f.work, { ...base(v, f.work), run: fake.run, ipc });
  const tampered = mkdtempSync(join(tmpdir(), "esspi-b16-plugin-")); mkdirSync(join(tampered, "launcher"));
  copyFileSync(join(PLUGIN, "launcher", "manifest.json"), join(tampered, "launcher", "manifest.json")); const bytes = readFileSync(bundle.path); bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff; writeFileSync(join(tampered, "launcher", bundle.file), bytes);
  const bad = readBundle(tampered); assert.equal(bad.ok, false); assert.match(bad.ok ? "" : bad.why, /does not match its checksum/);
  const refused = installLauncher(b, { run: fake.run, bundle: bad }); assert.equal(refused.ok, false); assert.ok(!fake.calls.some((c) => c.args[0] === "--install-extension"), "nothing was installed from a package that fails its checksum");
});

test("installation, activation and readiness are three different facts", () => {
  const f = makeFixture(); const v = vscodeHome(); const ipc = { state: "missing" as const, path: STALE_SOCKET, why: "gone" };
  const inst = fakeVsCode(v, { installed: bundle.version });
  const notActive = assessLauncher(f.work, { ...base(v, f.work), run: inst.run, ipc }); const t1 = formatLauncher(notActive, "x").join("\n");
  assert.match(t1, /INSTALLED, NOT ACTIVATED/); assert.match(t1, /Installed: yes[\s\S]*Activated: no[\s\S]*Ready to open worker terminals: no/);
  const ready = assessLauncher(f.work, { ...base(v, f.work, { heartbeat: heartbeat(f.work) }), run: inst.run, ipc }); const t2 = formatLauncher(ready, "x").join("\n");
  assert.match(t2, /: READY/); assert.match(t2, /Installed: yes[\s\S]*Activated: yes[\s\S]*Ready to open worker terminals: yes/);
  const otherWindow = assessLauncher(f.work, { ...base(v, f.work, { heartbeat: heartbeat("/somewhere/else") }), run: inst.run, ipc }); assert.match(formatLauncher(otherWindow, "x").join("\n"), /Activated: no \(running for another workspace\)/);
});

// ------------------------------------------------------------------------------------------------------------------ retry, rerun, limits
test("a failed installation leaves nothing behind and setup is not blocked: it says how to retry, the retry succeeds, and each run re-checks VS Code", () => {
  const f = makeFixture(); const v = vscodeHome(); const ipc = { state: "dir-missing" as const, path: STALE_SOCKET, why: "gone" };
  const vs = fakeVsCode(v, { failInstalls: 1 }); const opts = { ...base(v, f.work), run: vs.run, ipc };
  const plan = assessLauncher(f.work, opts); assert.equal(plan.action, "install");
  const first = installApproved(f.work, "55556666", "x", opts);                                  // (an id that is not the bundle's: nothing is attempted)
  assert.equal(first.outcome.attempted, false);
  // the approved install: build the id the way setup does
  const id = approvalId("55556666", { bundle: { ok: true, bundle }, declined: false });
  const failed = installApproved(f.work, "55556666", id, opts);
  assert.equal(failed.outcome.attempted, true); assert.equal(failed.outcome.ok, false); assert.equal(vs.st.installed, null, "nothing was left installed");
  assert.match(failed.text, /NOT installed: VS Code refused[\s\S]*To try again, type \/esspi-ai-dev:setup approve /); assert.ok(failed.text.includes(id), "the retry names the exact package");
  assert.match(failed.text, /esspi ticket launch T<n> --manual/, "manual launching keeps working");
  // the same command again: re-assessed from scratch, installs
  const again = assessLauncher(f.work, opts); assert.equal(again.action, "install", "nothing about the failure was remembered");
  const ok = installApproved(f.work, "55556666", id, opts); assert.equal(ok.outcome.ok, true); assert.equal(vs.st.installed, bundle.version);
  // and once it is there, a rerun of setup sees it as installed (not as something to approve again)
  assert.equal(assessLauncher(f.work, opts).action, "none");
  assert.equal(launcherApplyText(f.work, assessLauncher(f.work, opts), { id, repoId: "55556666" }, [`hash:${id}`], opts), "", "nothing left to say or do");
});

test("every setup run re-checks: a connection that came back is used directly, one that broke again falls back, and no earlier answer is remembered", () => {
  const f = makeFixture(); const v = vscodeHome();
  const broken = fakeVsCode(v); const a1 = assessLauncher(f.work, { ...base(v, f.work), run: broken.run, ipc: { state: "missing", path: STALE_SOCKET, why: "gone" } }); assert.equal(a1.via, "server-cli");
  const healed = fakeVsCode(v, { remoteWorks: true }); const a2 = assessLauncher(f.work, { ...base(v, f.work), run: healed.run, ipc: { state: "ok", path: "/run/user/1000/x.sock", why: "ok" } }); assert.equal(a2.via, "cli"); assert.ok(healed.calls.every((c) => c.cmd === v.remote));
  const again = fakeVsCode(v); const a3 = assessLauncher(f.work, { ...base(v, f.work), run: again.run, ipc: { state: "refused", path: STALE_SOCKET, why: "stale" } }); assert.equal(a3.via, "server-cli");
});

test("ESSPI only ever runs VS Code's own commands: no systemd, linger, WSL, process-stopping or administrator command, whatever fails", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v, { failInstalls: 1 }); const ipc = { state: "dir-missing" as const, path: STALE_SOCKET, why: "gone" };
  const opts = { ...base(v, f.work), run: vs.run, ipc }; const id = approvalId("55556666", { bundle: { ok: true, bundle }, declined: false });
  installApproved(f.work, "55556666", id, opts); installApproved(f.work, "55556666", id, opts);
  const allowed = new Set([v.remote, v.server]); const verbs = new Set(["--list-extensions", "--show-versions", "--install-extension", bundle.path]);
  for (const c of vs.calls) { assert.ok(allowed.has(c.cmd), `only VS Code's own commands: ${c.cmd}`); for (const a of c.args) assert.ok(verbs.has(a), `only list and install arguments: ${a}`); }
  const src = readFileSync(join(PLUGIN, "engine", "launchersetup.ts"), "utf8");
  assert.doesNotMatch(src.replace(/\/\/.*$/gm, "").replace(/`[^`]*(?:systemd|linger|wsl --shutdown)[^`]*`/g, "").replace(/"[^"\n]*(?:systemd|linger|wsl --shutdown|enable-linger)[^"\n]*"/g, ""), /spawnSync\([^)]*(loginctl|systemctl|wsl\.exe|sudo|kill)/, "no process is started for systemd, linger, WSL, sudo or kill");
});

test("with the launcher unavailable nothing else breaks: setup-check still answers, independent teams keep working, manual launching is offered", () => {
  const f = makeFixture(); const v = vscodeHome(); const dead: Runner = () => ({ status: 1, stdout: "", stderr: ENOENT });
  const a = assessLauncher(f.work, { ...base(v, f.work), code: null, run: dead });
  assert.equal(a.action, "manual"); assert.match(formatLauncher(a, "x").join("\n"), /code\) was not found|esspi ticket launch T<n> --manual/);
});

// ------------------------------------------------------------------------------------------------------------------ the right build and the right extensions folder
/** A fake /proc: one folder per process with its command line (NUL separated) and, optionally, its environment. */
function fakeProc(procs: Array<{ argv: string[]; env?: string[] }>): string {
  const root = mkdtempSync(join(tmpdir(), "esspi-b16-proc-"));
  procs.forEach((p, i) => { const d = join(root, String(4000 + i)); mkdirSync(d); writeFileSync(join(d, "cmdline"), p.argv.join("\0") + "\0"); writeFileSync(join(d, "environ"), (p.env ?? []).join("\0") + "\0"); });
  return root;
}
/** A second VS Code Server build in the same fake home. */
function addBuild(v: ReturnType<typeof vscodeHome>, commit: string, o: { productCommit?: string } = {}) {
  const root = join(v.home, ".vscode-server", "bin", commit); mkdirSync(join(root, "bin", "remote-cli"), { recursive: true });
  const remote = join(root, "bin", "remote-cli", "code"), server = join(root, "bin", "code-server");
  for (const p of [remote, server]) { writeFileSync(p, "#!/bin/sh\nexit 1\n"); chmodSync(p, 0o755); }
  writeFileSync(join(root, "product.json"), JSON.stringify({ commit: o.productCommit ?? commit }));
  return { root, remote, server };
}
const OTHER = "a".repeat(40), THIRD = "c".repeat(40);
const serverProcs = (v: ReturnType<typeof vscodeHome>, commit: string, extra: string[] = []) => [
  { argv: [`${v.home}/.vscode-server/bin/${commit}/node`, `${v.home}/.vscode-server/bin/${commit}/out/server-main.js`, "--start-server", ...extra] },
  { argv: [`${v.home}/.vscode-server/bin/${commit}/node`, `${v.home}/.vscode-server/bin/${commit}/out/bootstrap-fork`, "--type=extensionHost"] },
  { argv: ["/bin/bash", "--init-file", `${v.home}/.vscode-server/bin/${commit}/out/vs/workbench/contrib/terminal/common/scripts/shellIntegration-bash.sh`] },
];
const noConn = { state: "dir-missing" as const, path: STALE_SOCKET, why: "VS Code's connection file is gone because its folder /run/user/1000 no longer exists" };

test("the fallback is used only for the build that is RUNNING: its server and extension host are in the process list, and the assessment says so", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v); const procRoot = fakeProc(serverProcs(v, COMMIT));
  const a = assessLauncher(f.work, { ...base(v, f.work), run: vs.run, ipc: noConn, procRoot });
  assert.equal(a.action, "install"); assert.equal(a.via, "server-cli"); assert.deepEqual([a.build?.commit, a.build?.running, a.build?.extHost], [COMMIT, true, true]); assert.match(a.build?.note ?? "", /is the running one/);
  const text = formatLauncher(a, "deadbeef").join("\n"); assert.match(text, /VS Code Server build: b0a88f1a, running now, extension host running/);
  const out = installLauncher(a, { run: vs.run, bundle: { ok: true, bundle } }); assert.ok(out.ok, out.text); assert.match(out.text, /INSTALLED but not yet ACTIVATED[\s\S]*running one[\s\S]*heartbeat after the reload/);
});

test("a shell or editor that only MENTIONS a build's folder is not a running server; a stale build left on disk is not the one used", () => {
  const f = makeFixture(); const v = vscodeHome(); const old = addBuild(v, OTHER); const vs = fakeVsCode(v);
  // the newest remote command on disk is the OLD build's (touch it newer); only COMMIT runs
  const t = new Date(Date.now() + 60_000); utimesSync(old.remote, t, t);
  const procRoot = fakeProc([...serverProcs(v, COMMIT), { argv: ["/bin/bash", "-c", `ls ${v.home}/.vscode-server/bin/${OTHER}/`] }]);
  const a = assessLauncher(f.work, { bundle: { ok: true, bundle }, declined: false, platform: "wsl2", home: v.home, heartbeat: heartbeat(f.work, { at: "2000-01-01T00:00:00Z" }), code: { path: old.remote, kind: "remote-shim" }, run: vs.run, ipc: noConn, procRoot });
  assert.equal(a.action, "install"); assert.equal(a.code?.path, v.server, "the running build's command, not the newer file on disk"); assert.match(a.build?.note ?? "", /b0a88f1a is the running one[\s\S]*different build and was not used/);
  assert.ok(!vs.calls.some((c) => c.cmd === old.server || c.cmd === old.remote), "the old build's commands were never run");
});

test("several builds running, or one whose command cannot be proven to belong to it: nothing is installed automatically; the manual steps and the reason are shown", () => {
  const f = makeFixture(); const v = vscodeHome(); addBuild(v, OTHER); const vs = fakeVsCode(v);
  const two = fakeProc([...serverProcs(v, COMMIT), ...serverProcs(v, OTHER)]);
  const a = assessLauncher(f.work, { ...base(v, f.work), run: vs.run, ipc: noConn, procRoot: two });
  assert.equal(a.action, "manual"); assert.match(a.reason, /2 VS Code Server builds are running[\s\S]*cannot tell which one/); assert.ok(a.manual.some((m) => /Install from VSIX/.test(m)));
  assert.ok(!vs.calls.some((c) => c.args[0] === "--install-extension"));
  // ... unless this very terminal says which build it belongs to (its PATH and VSCODE_* variables name its build's folder)
  const mine = (commit: string) => ({ PATH: `${v.home}/.vscode-server/bin/${commit}/bin/remote-cli:/usr/bin`, VSCODE_GIT_ASKPASS_MAIN: `${v.home}/.vscode-server/bin/${commit}/extensions/git/dist/askpass-main.js` });
  const vs2 = fakeVsCode(v); const ok = assessLauncher(f.work, { ...base(v, f.work), run: vs2.run, ipc: noConn, procRoot: two, env: mine(OTHER) });
  assert.equal(ok.action, "install"); assert.equal(ok.build?.commit, OTHER); assert.match(ok.build?.note ?? "", /this terminal belongs to \(several builds are running\)|the one this terminal belongs to/); assert.ok(ok.code?.path.includes(OTHER));
  const stale = assessLauncher(f.work, { ...base(v, f.work), run: fakeVsCode(v).run, ipc: noConn, procRoot: two, env: mine(THIRD) }); assert.equal(stale.action, "manual");     // an env that names a build nobody runs names none
  const gone = assessLauncher(f.work, { ...base(v, f.work), run: fakeVsCode(v).run, ipc: noConn, procRoot: fakeProc(serverProcs(v, COMMIT)), env: mine(OTHER) }); assert.equal(gone.action, "manual"); assert.match(gone.reason, /belongs to VS Code Server build aaaaaaaa, which is not running/);
  // the one running build is not the one the remote command names, and its own command does not identify it (product.json disagrees)
  const g = makeFixture(); const w = vscodeHome(); addBuild(w, THIRD, { productCommit: OTHER }); const ws = fakeVsCode(w);
  const b = assessLauncher(g.work, { ...base(w, g.work), run: ws.run, ipc: noConn, procRoot: fakeProc(serverProcs(w, THIRD)) });
  assert.equal(b.action, "manual"); assert.match(b.reason, /has no usable command of its own[\s\S]*does not identify one VS Code build/); assert.equal(ws.calls.length, 0);
});

test("no VS Code window is running: the install is allowed for the next start, and says so", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v);
  const a = assessLauncher(f.work, { ...base(v, f.work), run: vs.run, ipc: noConn, procRoot: fakeProc([]) });
  assert.equal(a.action, "install"); assert.equal(a.build?.running, false); assert.match(a.build?.note ?? "", /no VS Code window is running its server[\s\S]*takes effect when VS Code starts/);
});

test("a server started with its own extensions folder: the same folder is given to the list, the install and the check afterwards; two different folders fail closed", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v); const dir = join(v.home, "custom-ext");
  const a = assessLauncher(f.work, { ...base(v, f.work), run: vs.run, ipc: noConn, procRoot: fakeProc(serverProcs(v, COMMIT, ["--extensions-dir", dir])) });
  assert.equal(a.action, "install"); assert.equal(a.build?.extensionsDir, dir);
  const out = installLauncher(a, { run: vs.run, bundle: { ok: true, bundle } }); assert.ok(out.ok, out.text);
  for (const c of vs.calls.filter((x) => x.cmd === v.server)) { const i = c.args.indexOf("--extensions-dir"); assert.ok(i >= 0 && c.args[i + 1] === dir, `${c.args.join(" ")} must carry the running build's extensions folder`); }
  // --server-data-dir=<d> means <d>/extensions; the agent folder variable too
  const sd = fakeProc(serverProcs(v, COMMIT, [`--server-data-dir=${v.home}/agent`])); const b = assessLauncher(f.work, { ...base(v, f.work), run: fakeVsCode(v).run, ipc: noConn, procRoot: sd }); assert.equal(b.build?.extensionsDir, join(v.home, "agent", "extensions"));
  const env = fakeProc([{ argv: [`${v.home}/.vscode-server/bin/${COMMIT}/node`, "server-main.js"], env: [`VSCODE_AGENT_FOLDER=${v.home}/agentdir`] }]); assert.equal(assessLauncher(f.work, { ...base(v, f.work), run: fakeVsCode(v).run, ipc: noConn, procRoot: env }).build?.extensionsDir, join(v.home, "agentdir", "extensions"));
  const mixed = fakeProc([{ argv: [`${v.home}/.vscode-server/bin/${COMMIT}/node`, "a.js", "--extensions-dir", `${v.home}/x`] }, { argv: [`${v.home}/.vscode-server/bin/${COMMIT}/node`, "b.js", "--extensions-dir", `${v.home}/y`] }]);
  const m = assessLauncher(f.work, { ...base(v, f.work), run: fakeVsCode(v).run, ipc: noConn, procRoot: mixed }); assert.equal(m.action, "manual"); assert.match(m.reason, /more than one extensions folder/);
  // the default folder needs no flag
  const d = fakeVsCode(v); assessLauncher(f.work, { ...base(v, f.work), run: d.run, ipc: noConn, procRoot: fakeProc(serverProcs(v, COMMIT)) }); assert.ok(d.calls.every((c) => !c.args.includes("--extensions-dir")));
});

test("installation, activation and readiness stay three separate answers, also on the server-command path; a failed install is retryable and never blocks setup", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v, { failInstalls: 1 }); const procRoot = fakeProc(serverProcs(v, COMMIT)); const o = { ...base(v, f.work), run: vs.run, ipc: noConn, procRoot };
  const id = approvalId("repo-scope", { bundle: { ok: true, bundle }, declined: false });
  const first = installApproved(f.work, "repo-scope", id, o); assert.equal(first.outcome.ok, false); assert.match(first.text, /NOT installed[\s\S]*To try again, type \/esspi-ai-dev:setup approve/);
  const second = installApproved(f.work, "repo-scope", id, o); assert.equal(second.outcome.ok, true, second.text);
  const after = assessLauncher(f.work, { ...o, run: vs.run }); assert.equal(after.action, "none"); const words = formatLauncher(after, id).join("\n");
  assert.match(words, /Installed: yes \(.+\); Activated: no \(not activated\); Ready to open worker terminals: no/); assert.match(words, /INSTALLED, NOT ACTIVATED/);
  const live = assessLauncher(f.work, { ...o, run: vs.run, heartbeat: heartbeat(f.work) }); assert.match(formatLauncher(live, id).join("\n"), /Installed: yes[\s\S]*Activated: yes; Ready to open worker terminals: yes/);
});

test("a remote command from outside this account's VS Code Server folder is never swapped for a running build: the fallback is refused with the reason", () => {
  const f = makeFixture(); const v = vscodeHome(); const vs = fakeVsCode(v);
  const a = assessLauncher(f.work, { ...base(v, f.work), code: { path: "/home/dev/.vscode-server/bin/abc123/bin/remote-cli/code", kind: "remote-shim" }, run: vs.run, ipc: noConn, procRoot: fakeProc(serverProcs(v, COMMIT)) });
  assert.equal(a.action, "manual"); assert.match(a.reason, /server's own command could not be used either/); assert.ok(!vs.calls.some((c) => c.args[0] === "--install-extension"));
});
