// Beta.15 Phase 3: developer-approval security and status, the automatic launcher installation in setup, and the launcher extension 0.4.0 as the plugin ships it.
// Everything is offline and deterministic: `code` is a fake (a function, or a small shell script for the end-to-end checks), no VS Code is touched, no Claude Code is started, no model runs, and
// nothing is installed anywhere. What only a live run can show (a real `code --install-extension`, the window reload, a real message arriving) is listed in the Phase 3 report, not asserted here.
import { settleClaims } from "../plugins/esspi-ai-dev/engine/claims.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { awaitingApproval, AWAITING_COMPACT, AWAITING_DETAILED, awaitingLine } from "../plugins/esspi-ai-dev/engine/awaiting.ts";
import { consumeAuthorizationPreferring, recordAuthorization } from "../plugins/esspi-ai-dev/engine/authorize.ts";
import { advance, connectRepo, openStore, planSubmit, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { handlePrompt, handleVerifiedPrompt } from "../plugins/esspi-ai-dev/engine/hooks.ts";
import {
  HEARTBEAT_FRESH_MS, LAUNCHER_ID, activationOf, approvalIdFor, assessLauncher, findCodeCli, formatLauncher, installApproved, installLauncher, launcherApplyText, launcherBinding, launcherDeclined,
  parseExtensions, readBundle, setLauncherDeclined, type BundleResult, type Runner,
} from "../plugins/esspi-ai-dev/engine/launchersetup.ts";
import { deriveStages } from "../plugins/esspi-ai-dev/engine/livemon.ts";
import { messagingPossible } from "../plugins/esspi-ai-dev/engine/native.ts";
import { LEGACY_REFUSAL } from "../plugins/esspi-ai-dev/engine/provenance.ts";
import { prepareSetup, planSetup } from "../plugins/esspi-ai-dev/engine/setup-landing.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { BIN, PLUGIN, commitIn, fakeProvider, hostedAs, makeFixture, sh, type Fixture } from "./helpers.ts";
import { live, reset, sessionIn } from "./ticket-helpers.ts";

const ROOT = join(import.meta.dirname, "..");
const EXTDIR = join(ROOT, "extensions", "esspi-launcher");
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const saved = { code: process.env.ESSPI_LAUNCHER_CODE, path: process.env.PATH };
afterEach(() => { process.env.ESSPI_LAUNCHER_CODE = saved.code ?? ""; process.env.PATH = saved.path; delete process.env.FAKE_CODE_FAIL; delete process.env.FAKE_CODE_STATE; setProviderOverride(null); });

// ------------------------------------------------------------------------------------------------------------------ test doubles
const BUNDLED = (): BundleResult => readBundle();
const WSL = { platform: "wsl2" as const };
const CODE = { path: "/home/dev/.vscode-server/bin/abc123/bin/remote-cli/code", kind: "remote-shim" as const };
type Mode = "ok" | "list-fails" | "install-fails" | "install-lies" | "throws";
/** A `code` that keeps its installed version in memory and records every call. It installs what the file NAME says, like the real one reads the package's own version. */
function fakeCode(initial: string | null, mode: Mode = "ok") {
  const st = { installed: initial, calls: [] as string[][] };
  const run: Runner = (_cmd, args) => {
    st.calls.push(args);
    if (mode === "throws") throw new Error("spawn exploded");
    if (mode === "list-fails") return { status: 1, stdout: "", stderr: "Unable to connect to VS Code server: connect ENOENT /run/user/1000/vscode-ipc-0.sock" };
    if (args[0] === "--list-extensions") return { status: 0, stdout: ["ms-python.python@2024.1.0", st.installed ? `${LAUNCHER_ID}@${st.installed}` : "", "some.other@1.0.0"].filter(Boolean).join("\n") + "\n", stderr: "" };
    if (args[0] === "--install-extension") {
      if (mode === "install-fails") return { status: 1, stdout: "", stderr: "Extension 'esspi-launcher' is not valid.\nCannot read manifest" };
      if (mode !== "install-lies") st.installed = /esspi-launcher-(\d+\.\d+\.\d+)\.vsix$/.exec(args[1]!)![1]!;
      return { status: 0, stdout: "Extension was successfully installed.", stderr: "" };
    }
    return { status: 2, stdout: "", stderr: `unexpected: ${args.join(" ")}` };
  };
  return { st, run, installs: () => st.calls.filter((a) => a[0] === "--install-extension"), opts: (extra: Record<string, unknown> = {}) => ({ ...WSL, code: CODE, run, declined: false, bundle: BUNDLED(), heartbeat: "", ...extra }) };
}
const repoOf = (): string => makeFixture().work;

// ------------------------------------------------------------------------------------------------------------------ the bundled package
test("the plugin carries the 0.4.0 launcher: manifest, file, checksum, a fresh build and the release copy all agree; the plugin is at the release version", () => {
  const b = readBundle(); assert.ok(b.ok, b.ok ? "" : b.why); if (!b.ok) return;
  const pkg = JSON.parse(readFileSync(join(EXTDIR, "package.json"), "utf8")) as { name: string; publisher: string; version: string };
  assert.equal(b.bundle.id, `${pkg.publisher}.${pkg.name}`); assert.equal(b.bundle.id, LAUNCHER_ID); assert.equal(b.bundle.version, "0.4.0"); assert.equal(b.bundle.version, pkg.version);
  assert.equal(b.bundle.file, "esspi-launcher-0.4.0.vsix"); assert.ok(b.bundle.path.startsWith(join(PLUGIN, "launcher")), "inside the installed plugin: nothing to download or find");
  const bytes = readFileSync(b.bundle.path); assert.equal(sha(bytes), b.bundle.sha256); assert.equal(bytes.length, b.bundle.size);
  const rel = readFileSync(join(EXTDIR, "release", "esspi-launcher-0.4.0.vsix")); assert.ok(rel.equals(bytes), "the release copy is the bundled file");
  assert.equal(readFileSync(join(EXTDIR, "release", "SHA256SUMS"), "utf8").trim(), `${b.bundle.sha256}  esspi-launcher-0.4.0.vsix`);
  const check = spawnSync(process.execPath, [join(EXTDIR, "scripts", "bundle-launcher.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);                                                    // the bundled copy equals a fresh, reproducible build of the sources
  assert.equal((JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version, "0.1.0-beta.17", "the plugin is at the approved release version (launcher package 0.4.0)");
  assert.equal(launcherBinding(b.bundle), `${LAUNCHER_ID}@0.4.0#${b.bundle.sha256}`);
});

test("a bundle that does not match its manifest is never used: a changed byte, a wrong name, a wrong id, a missing file, a missing manifest, a link or an oversized file", () => {
  const mk = (): string => { const root = mkdtempSync(join(tmpdir(), "esspi-bundle-")); cpSync(join(PLUGIN, "launcher"), join(root, "launcher"), { recursive: true }); return root; };
  const manifest = (root: string): Record<string, unknown> => JSON.parse(readFileSync(join(root, "launcher", "manifest.json"), "utf8"));
  const setManifest = (root: string, m: Record<string, unknown>): void => writeFileSync(join(root, "launcher", "manifest.json"), JSON.stringify(m));
  const bad = (root: string, why: RegExp): void => { const r = readBundle(root); assert.equal(r.ok, false); assert.match(r.ok ? "" : r.why, why); rmSync(root, { recursive: true, force: true }); };
  assert.equal(readBundle(mk()).ok, true);
  let root = mk(); appendFileSync(join(root, "launcher", "esspi-launcher-0.4.0.vsix"), "x"); bad(root, /checksum/);
  root = mk(); const bytes = readFileSync(join(root, "launcher", "esspi-launcher-0.4.0.vsix")); bytes[100] = bytes[100]! ^ 0xff; writeFileSync(join(root, "launcher", "esspi-launcher-0.4.0.vsix"), bytes); bad(root, /checksum/);
  root = mk(); setManifest(root, { ...manifest(root), id: "evil.other" }); bad(root, /not the expected one/);
  root = mk(); setManifest(root, { ...manifest(root), file: "../../etc/passwd" }); bad(root, /unexpected file/);
  root = mk(); setManifest(root, { ...manifest(root), version: "latest" }); bad(root, /version/);
  root = mk(); setManifest(root, { ...manifest(root), sha256: "nothex" }); bad(root, /checksum/);
  root = mk(); rmSync(join(root, "launcher", "esspi-launcher-0.4.0.vsix")); bad(root, /missing/);
  root = mk(); rmSync(join(root, "launcher", "manifest.json")); bad(root, /no launcher package/);
  root = mk(); writeFileSync(join(root, "launcher", "manifest.json"), "{ not json"); bad(root, /no launcher package/);
  // an invalid bundle is "bundle-invalid": VS Code is not even asked, and nothing is installed
  const fc = fakeCode(null); root = mk(); appendFileSync(join(root, "launcher", "esspi-launcher-0.4.0.vsix"), "x");
  const a = assessLauncher(repoOf(), fc.opts({ bundle: readBundle(root) })); assert.equal(a.action, "bundle-invalid"); assert.equal(fc.st.calls.length, 0, "VS Code was not asked");
  const out = installLauncher(a, { run: fc.run }); assert.equal(out.attempted, false); assert.equal(fc.installs().length, 0);
  rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------------------------------ detection, versions, no downgrade
test("detection: not installed -> install; older -> update; same -> none; NEWER -> kept (never a downgrade); each decision asks VS Code only to LIST", () => {
  const r = repoOf();
  for (const [have, want] of [[null, "install"], ["0.2.0", "update"], ["0.1.9", "update"], ["0.3.0", "update"], ["0.4.0", "none"], ["0.4.1", "keep-newer"], ["1.0.0", "keep-newer"], ["0.10.0", "keep-newer"]] as Array<[string | null, string]>) {
    const fc = fakeCode(have); const a = assessLauncher(r, fc.opts());
    assert.equal(a.action, want, `installed ${have}`); assert.equal(a.installed, have); assert.equal(a.connection, "ok");
    assert.deepEqual(fc.st.calls, [["--list-extensions", "--show-versions"]], "assessment is read-only");
  }
  assert.deepEqual([...parseExtensions("Ms-Python.Python@1.0.0\nesspi-local.esspi-launcher@0.3.0\ngarbage line\n  \nbad@x.y\n")], [["ms-python.python", "1.0.0"], ["esspi-local.esspi-launcher", "0.3.0"]]);
});

test("install: exactly `code --install-extension <the bundled file>` (no --force, no other flag), verified by listing again; update works the same; a newer or equal version is not touched", () => {
  const r = repoOf(); const b = readBundle(); assert.ok(b.ok); if (!b.ok) return;
  let fc = fakeCode(null); let a = assessLauncher(r, fc.opts()); let out = installLauncher(a, { run: fc.run });
  assert.equal(out.ok, true); assert.equal(out.installed, "0.4.0"); assert.equal(out.reloadNeeded, true); assert.match(out.text, /INSTALLED but not yet ACTIVATED[\s\S]*Reload Window/);
  assert.deepEqual(fc.installs(), [["--install-extension", b.bundle.path]], "nothing but the install of the bundled file");
  assert.deepEqual(fc.st.calls.map((c) => c[0]), ["--list-extensions", "--install-extension", "--list-extensions"], "listed, installed, then verified");
  fc = fakeCode("0.2.0"); a = assessLauncher(r, fc.opts()); out = installLauncher(a, { run: fc.run }); assert.equal(a.action, "update"); assert.equal(out.ok, true); assert.equal(fc.st.installed, "0.4.0");
  for (const have of ["0.4.0", "0.5.0"]) { fc = fakeCode(have); a = assessLauncher(r, fc.opts()); out = installLauncher(a, { run: fc.run }); assert.equal(fc.installs().length, 0, `${have} is left alone`); assert.equal(fc.st.installed, have); assert.equal(out.attempted, false); assert.equal(out.ok, true); }
});

test("failures are reported, never thrown, and never block anything: VS Code unreachable, a refused install, an install that did not take, a runner that throws", () => {
  const r = repoOf();
  let fc = fakeCode(null, "list-fails"); let a = assessLauncher(r, fc.opts());
  assert.equal(a.action, "manual"); assert.equal(a.connection, "unavailable"); assert.match(a.reason, /did not answer[\s\S]*terminal inside the VS Code window/); assert.ok(a.manual.some((m) => /code --install-extension .*esspi-launcher-0\.4\.0\.vsix/.test(m)), "the manual command is given");
  assert.ok(a.manual.some((m) => /esspi ticket launch T<n> --manual/.test(m)), "and manual launching remains");
  assert.equal(fc.installs().length, 0); assert.equal(installLauncher(a, { run: fc.run }).attempted, false);
  fc = fakeCode(null, "install-fails"); a = assessLauncher(r, fc.opts()); let out = installLauncher(a, { run: fc.run });
  assert.equal(out.ok, false); assert.match(out.text, /NOT installed: VS Code refused[\s\S]*--manual[\s\S]*independent teams are not affected/); assert.equal(fc.st.installed, null);
  fc = fakeCode(null, "install-lies"); a = assessLauncher(r, fc.opts()); out = installLauncher(a, { run: fc.run }); assert.equal(out.ok, false); assert.match(out.text, /does not list the launcher afterwards/);
  fc = fakeCode(null, "throws"); a = assessLauncher(r, fc.opts()); assert.equal(a.action, "manual"); out = installLauncher({ ...a, action: "install" }, { run: fc.run }); assert.equal(out.ok, false);
  const ia = installApproved(r, "abcd1234", "abcd1234", fc.opts()); assert.equal(typeof ia.text, "string", "installApproved returns text even when everything throws");
});

test("hosts: a Windows-side `code` is refused (the launcher must live in WSL), no `code` at all and an unsupported OS are 'manual' with instructions, and VS Code is not asked", () => {
  const r = repoOf();
  const win = fakeCode(null); let a = assessLauncher(r, win.opts({ code: { path: "/mnt/c/Users/dev/AppData/Local/Programs/Microsoft VS Code/bin/code", kind: "windows-host" } }));
  assert.equal(a.action, "manual"); assert.match(a.reason, /Windows side[\s\S]*WSL/); assert.equal(win.st.calls.length, 0);
  const none = fakeCode(null); a = assessLauncher(r, none.opts({ code: null })); assert.equal(a.action, "manual"); assert.match(a.reason, /code\) was not found[\s\S]*VS Code's own terminal/); assert.equal(none.st.calls.length, 0);
  for (const platform of ["macos", "windows", "other", "wsl1"] as const) { const fc = fakeCode(null); a = assessLauncher(r, fc.opts({ platform })); assert.equal(a.action, "manual", platform); assert.equal(fc.st.calls.length, 0); }
  const fc = fakeCode(null); assert.equal(assessLauncher(r, fc.opts({ platform: "linux" })).action, "install", "plain Linux works");
  // locating `code`: the explicit variable wins and is validated; an absent one means none; the remote CLI under ~/.vscode-server is found when PATH has none
  const dir = mkdtempSync(join(tmpdir(), "esspi-code-")); const fake = join(dir, "code"); writeFileSync(fake, "#!/bin/sh\nexit 0\n"); chmodSync(fake, 0o755);
  assert.deepEqual(findCodeCli({ env: { ESSPI_LAUNCHER_CODE: fake, PATH: "/usr/bin" } }), { path: fake, kind: "local" });
  assert.equal(findCodeCli({ env: { ESSPI_LAUNCHER_CODE: "" } }), null); assert.equal(findCodeCli({ env: { ESSPI_LAUNCHER_CODE: "relative/code" } }), null); assert.equal(findCodeCli({ env: { ESSPI_LAUNCHER_CODE: join(dir, "nope") } }), null);
  const home = mkdtempSync(join(tmpdir(), "esspi-home-")); const cli = join(home, ".vscode-server", "bin", "abc", "bin", "remote-cli"); mkdirSync(cli, { recursive: true }); writeFileSync(join(cli, "code"), "#!/bin/sh\n"); chmodSync(join(cli, "code"), 0o755);
  assert.deepEqual(findCodeCli({ env: { PATH: "/nonexistent" }, home }), { path: join(cli, "code"), kind: "remote-shim" });
  assert.equal(findCodeCli({ env: { PATH: "/nonexistent" }, home: join(home, "empty") }), null);
});

// ------------------------------------------------------------------------------------------------------------------ the approval binds the exact package
test("the Setup Approval id covers the launcher package: version or checksum changes the id, declining or an unusable bundle leaves the repository id, and an approval for another package installs nothing", () => {
  const b = readBundle(); assert.ok(b.ok); if (!b.ok) return;
  const scope = "cafe0123"; const id = approvalIdFor(scope, { bundle: b, declined: false });
  assert.match(id, /^[0-9a-f]{8}$/); assert.notEqual(id, scope); assert.equal(approvalIdFor(scope, { bundle: b, declined: false }), id, "stable");
  assert.notEqual(approvalIdFor("cafe0124", { bundle: b, declined: false }), id, "another repository scope, another id");
  const v = { ok: true as const, bundle: { ...b.bundle, version: "0.4.1" } }; const c = { ok: true as const, bundle: { ...b.bundle, sha256: "0".repeat(64) } };
  assert.notEqual(approvalIdFor(scope, { bundle: v, declined: false }), id, "a new version needs a new approval"); assert.notEqual(approvalIdFor(scope, { bundle: c, declined: false }), id, "a different checksum needs a new approval");
  assert.equal(approvalIdFor(scope, { bundle: b, declined: true }), scope, "declined: the id is the repository's alone");
  assert.equal(approvalIdFor(scope, { bundle: { ok: false, why: "x" }, declined: false }), scope);
  // the install follows the approval only for the package the approval named
  const r = repoOf(); let fc = fakeCode(null);
  let ia = installApproved(r, scope, scope, fc.opts()); assert.equal(fc.installs().length, 0, "an approval of the repository scope alone is not an approval of the launcher"); assert.match(ia.text, /NOT installed[\s\S]*not the one your approval/);
  ia = installApproved(r, scope, approvalIdFor(scope, { bundle: v, declined: false }), fc.opts()); assert.equal(fc.installs().length, 0, "an approval of a different package installs nothing");
  ia = installApproved(r, scope, id, fc.opts()); assert.equal(fc.installs().length, 1); assert.equal(ia.outcome.ok, true); assert.match(ia.text, /Installed ESSPI Launcher 0\.4\.0/);
  fc = fakeCode("0.4.0"); ia = installApproved(r, scope, id, fc.opts()); assert.equal(fc.installs().length, 0); assert.match(ia.text, /0\.4\.0 is installed/);
  // a change of the bundled package AFTER the proposal (the plugin was updated in between): the old id no longer matches, the new package is not installed under it
  const changed = fakeCode(null);
  const swapped = installApproved(r, scope, id, changed.opts({ bundle: v })); assert.equal(changed.installs().length, 0); assert.match(swapped.text, /Run \/esspi-ai-dev:setup again/);
});

test("declining is remembered in ESSPI's own state, asked once, undone by --with-launcher; the asking sentence says what is and is not changed", () => {
  const f = makeFixture(); assert.equal(launcherDeclined(), false);
  setLauncherDeclined(true); assert.equal(launcherDeclined(), true); const fc = fakeCode(null); const a = assessLauncher(f.work, fc.opts({ declined: undefined })); assert.equal(a.action, "declined");
  assert.equal(fc.st.calls.length, 0, "a declined launcher is not even looked for"); assert.ok(a.manual.some((m) => /--manual/.test(m)), "manual launching is explained");
  setLauncherDeclined(false); assert.equal(launcherDeclined(), false);
  const text = formatLauncher(assessLauncher(f.work, fakeCode(null).opts()), "abcd1234", { repoNeedsApproval: false }).join("\n");
  assert.match(text, /Awaiting Developer Approval/); assert.match(text, /No download, no VS Code or Claude Code setting is changed[\s\S]*never replaced[\s\S]*never installed without your approval/); assert.match(text, /\/esspi-ai-dev:setup approve abcd1234/); assert.match(text, /--without-launcher/);
});

test("one typed request is used, the one that names a package is preferred, a plain one is still valid for the old behaviour, and the launcher installs ONLY under the named one (and creates no pull request)", () => {
  const f = makeFixture(); const store = openStore(f.work); const b = readBundle(); assert.ok(b.ok); if (!b.ok) return;
  const id = approvalIdFor("cafe0123", { bundle: b, declined: false });
  recordAuthorization(store, { action: "setup-apply", scope: "*", flags: [`hash:${id}`] }); recordAuthorization(store, { action: "setup-apply", scope: "*", flags: [] });                // the plain one is NEWER
  const prefer = (fl: string[]): boolean => fl.some((x) => x.startsWith("hash:"));
  assert.deepEqual(consumeAuthorizationPreferring(store, "setup-apply", "*", [], prefer), [`hash:${id}`], "the request that names a package was used");
  assert.deepEqual(consumeAuthorizationPreferring(store, "setup-apply", "*", [], prefer), [], "then the plain one, once");
  assert.throws(() => consumeAuthorizationPreferring(store, "setup-apply", "*", [], prefer), (e: Error & { code?: string }) => e.code === "NEEDS_YOUR_REQUEST", "single use: nothing left");
  // launcherApplyText: the plain request leaves it uninstalled and says which request to type; the named one installs
  const r = f.work; let fc = fakeCode(null); const a = assessLauncher(r, fc.opts());
  let t = launcherApplyText(r, a, { id, repoId: "cafe0123" }, [], fc.opts()); assert.match(t, /NOT installed: it needs your approval naming this exact package[\s\S]*approve /); assert.equal(fc.installs().length, 0);
  t = launcherApplyText(r, a, { id, repoId: "cafe0123" }, [`hash:deadbeef`], fc.opts()); assert.equal(fc.installs().length, 0, "a request naming another proposal does not install this one");
  t = launcherApplyText(r, a, { id, repoId: "cafe0123" }, [`hash:${id}`], fc.opts()); assert.equal(fc.installs().length, 1); assert.match(t, /Installed ESSPI Launcher 0\.4\.0/);
  assert.equal(launcherApplyText(r, assessLauncher(r, fakeCode("0.4.0").opts()), { id, repoId: "cafe0123" }, [], fakeCode("0.4.0").opts()), "", "nothing to do, nothing said");
  // an install is a local, per-user VS Code operation: no repository file, no setup record, no commit, no Claude Code or VS Code setting file
  fc = fakeCode(null); const before = sh(f.work, "status", "--porcelain"); const head = sh(f.work, "rev-parse", "HEAD");
  installApproved(f.work, "cafe0123", id, fc.opts()); assert.equal(sh(f.work, "status", "--porcelain"), before); assert.equal(sh(f.work, "rev-parse", "HEAD"), head);
  assert.equal(store.read().setup, undefined, "no setup pull request or branch was recorded"); assert.equal(existsSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json")), false, "Claude Code's settings were not created or changed");
});

// ------------------------------------------------------------------------------------------------------------------ installed is not activated
test("activation is judged from the extension's own heartbeat: fresh + this version + this repository is ACTIVATED; stale, older, another window and none are each said as what they are, never 'ready'", () => {
  const r = repoOf(); const now = Date.now(); const hb = (o: Record<string, unknown>): string => JSON.stringify({ v: 1, extension: LAUNCHER_ID, version: "0.4.0", pid: 1, at: new Date(now - 5_000).toISOString(), workspaces: [r], ...o });
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({}) }).state, "active");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ workspaces: [join(r, "..", "elsewhere")] }) }).state, "other-workspace");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ workspaces: [] }) }).state, "other-workspace");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ workspaces: undefined }) }).state, "other-workspace", "a 0.2.0-style heartbeat has no folders: it cannot show this repository");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ version: "0.3.0" }) }).state, "older-version"); assert.match(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ version: "0.3.0" }) }).why, /Reload Window/);
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ at: new Date(now - HEARTBEAT_FRESH_MS - 1000).toISOString() }) }).state, "stale");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ at: new Date(now + 10 * 60_000).toISOString() }) }).state, "stale", "a heartbeat from the future is not fresh");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ at: "yesterday" }) }).state, "stale");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: "{ not json" }).state, "not-running");
  assert.equal(activationOf(r, "0.4.0", { nowMs: now, heartbeat: hb({ workspaces: [join(r, "wt")] }) }).state, "active", "a window with the repository's worktree open counts");
  // the words: installed alone is never READY
  const fc = fakeCode("0.4.0"); const inst = assessLauncher(r, fc.opts({ nowMs: now, heartbeat: hb({ at: new Date(now - 600_000).toISOString() }) }));
  const stale = formatLauncher(inst, "abcd1234").join("\n"); assert.match(stale, /INSTALLED, NOT ACTIVATED/); assert.doesNotMatch(stale, /: READY/);
  const ok = formatLauncher(assessLauncher(r, fc.opts({ nowMs: now, heartbeat: hb({}) })), "abcd1234").join("\n"); assert.match(ok, /: READY/); assert.match(ok, /Activation: ACTIVATED/);
});

// ------------------------------------------------------------------------------------------------------------------ end to end through the real command
function fakeCodeScript(): { script: string; state: string; calls: () => string[] } {
  const dir = mkdtempSync(join(tmpdir(), "esspi-fakecode-")); const script = join(dir, "code"); const state = join(dir, "state");
  writeFileSync(script, `#!/bin/sh
state="$FAKE_CODE_STATE"
echo "$*" >> "$state.calls"
case "$1" in
  --list-extensions) echo "ms-python.python@2024.1.0"; [ -f "$state" ] && echo "esspi-local.esspi-launcher@$(cat "$state")"; exit 0;;
  --install-extension) [ "$FAKE_CODE_FAIL" = install ] && { echo "refused" >&2; exit 1; }
    v=$(echo "$2" | sed -E 's/.*esspi-launcher-([0-9.]+)\\.vsix$/\\1/'); echo "$v" > "$state"; echo ok; exit 0;;
esac
exit 3
`); chmodSync(script, 0o755);
  return { script, state, calls: () => (existsSync(`${state}.calls`) ? readFileSync(`${state}.calls`, "utf8").trim().split("\n") : []) };
}

test("esspi setup-check shows the launcher (read-only), --without-launcher is remembered, --with-launcher undoes it, and --json carries the same facts", () => {
  const f = makeFixture(); const fc = fakeCodeScript();
  const run = (...a: string[]) => spawnSync(process.execPath, [BIN, "setup-check", "--no-blueprint-cli", "--no-network", ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome, ESSPI_LAUNCHER_CODE: fc.script, FAKE_CODE_STATE: fc.state } });
  let r = run(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ESSPI Launcher \(opens worker terminals in VS Code\): Awaiting Developer Approval/); assert.match(r.stdout, /bundled 0\.4\.0 \(sha256 [0-9a-f]{12}…\); installed: no/);
  assert.deepEqual(fc.calls(), ["--list-extensions --show-versions"], "setup-check only lists"); assert.equal(existsSync(fc.state), false, "nothing installed");
  const j = JSON.parse(run("--json").stdout) as { launcher: { action: string; bundled: { version: string; sha256: string }; installed: string | null; host: { kind: string }; manual: string[] }; setup: { id: string } };
  assert.equal(j.launcher.action, "install"); assert.equal(j.launcher.bundled.version, "0.4.0"); assert.equal(j.launcher.installed, null); assert.equal(j.launcher.host.kind, "local"); assert.ok(j.launcher.manual.length > 0); assert.match(j.setup.id, /^[0-9a-f]{8}$/);
  r = run("--without-launcher"); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /DECLINED \(manual launching\)/); assert.equal(JSON.parse(readFileSync(join(f.stateHome, "launcher-install.json"), "utf8")).declined, true);
  assert.equal(JSON.parse(run("--json").stdout).launcher.action, "declined", "remembered by the next run"); assert.equal(existsSync(fc.state), false);
  r = run("--with-launcher"); assert.match(r.stdout, /Awaiting Developer Approval/); assert.equal(JSON.parse(readFileSync(join(f.stateHome, "launcher-install.json"), "utf8")).declined, false);
  r = run("--with-launcher", "--without-launcher"); assert.notEqual(r.status, 0); assert.match(r.stdout + r.stderr, /either --without-launcher or --with-launcher/);
  assert.equal(sh(f.work, "status", "--porcelain").includes("launcher"), false, "no repository file was written");
});

// ------------------------------------------------------------------------------------------------------------------ setup: prepare installs under the same approval
const restore: Array<() => void> = [];
afterEach(() => { while (restore.length) restore.pop()!(); });
function fakeNpx(): void {
  const dir = mkdtempSync(join(tmpdir(), "fake-npx-"));
  writeFileSync(join(dir, "npx"), `#!/bin/sh
case "$*" in
  "--yes create-ai-blueprint@1.17.0 --yes --claude") kind=install;;
  "--yes create-ai-blueprint@1.17.0 status --json --target "*) kind=status;;
  *) echo "unexpected args: $*" >&2; exit 9;;
esac
if [ $kind = install ]; then
  mkdir -p .claude/skills/feature .claude/skills/adopt .claude/skills/onboard .claude/skills/overview .claude/skills/ci blueprint/.state blueprint/context
  for s in feature adopt onboard overview ci; do echo "skill $s" > .claude/skills/$s/SKILL.md; done
  printf '# Agents\\n\\n<!-- blueprint:onboarding-required -->\\n' > AGENTS.md; printf '@AGENTS.md\\n' > CLAUDE.md
  echo '{"schemaVersion":1,"git":{"landing":"local-merge","featureBranchPrefix":"feature/"}}' > blueprint/config.json
  echo '{"version":"1.17.0"}' > blueprint/.state/manifest.json
  printf '# Build Plan\\n\\n- [ ] 1. **Feature one** - description\\n' > blueprint/build-plan.md
  printf '# Project Overview\\n\\n_Not generated yet._\\n' > blueprint/context/project-overview.md
fi
if [ $kind = status ]; then echo '{"health":"ok","onboarding":{"state":"complete"}}'; fi
exit 0
`);
  chmodSync(join(dir, "npx"), 0o755); const old = process.env.PATH; process.env.PATH = `${dir}:${old}`; restore.push(() => { process.env.PATH = old; });
}
function project(): { f: Fixture; store: ReturnType<typeof openStore> } {
  const f = makeFixture(); sh(f.work, "rm", "-rq", "blueprint");
  writeFileSync(join(f.work, "package.json"), '{"name":"shop","scripts":{"test":"echo ok"}}\n');
  sh(f.work, "add", "-A"); sh(f.work, "commit", "-q", "-m", "project without blueprint"); sh(f.work, "push", "-q", "origin", "main");
  const store = openStore(f.work); connectRepo(store); hostedAs(f, "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, { provider: "github", host: "github.com", owner: "acme", repo: "site" }); });
  setProviderOverride(fakeProvider());
  return { f, store };
}
const typed = (f: Fixture, id: string): void => assert.match(handlePrompt({ prompt: `/esspi-ai-dev:setup approve ${id}`, cwd: f.work }).additionalContext ?? "", /RECORDED/);

test("setup-prepare: the typed id names the repository change AND the launcher package; the same approval installs the launcher once, the pull request flow is unchanged, and resuming does not install again", () => {
  fakeNpx(); const { f, store } = project(); const fc = fakeCodeScript(); process.env.ESSPI_LAUNCHER_CODE = fc.script; process.env.FAKE_CODE_STATE = fc.state;
  const plan = planSetup(store); assert.equal(plan.state, "awaiting-approval"); assert.notEqual(plan.built.id, plan.built.repoId, "the launcher package is part of the id");
  typed(f, plan.built.repoId);                                                                                                  // the id of the repository change alone (what Beta.14 asked for)
  assert.throws(() => prepareSetup(store), (e: Error & { code?: string }) => e.code === "NEEDS_YOUR_REQUEST" && e.message.includes(`approve ${plan.built.id}`), "an approval that does not name the launcher package does not authorize this proposal");
  assert.equal(existsSync(fc.state), false, "nothing was installed");
  typed(f, plan.built.id);
  const p = prepareSetup(store); assert.equal(p.resumed, false); assert.match(p.launcher ?? "", /Installed ESSPI Launcher 0\.4\.0/);
  assert.equal(readFileSync(fc.state, "utf8").trim(), "0.4.0"); const installs = fc.calls().filter((c) => c.startsWith("--install-extension"));
  assert.equal(installs.length, 1); const b = readBundle(); assert.ok(b.ok); if (b.ok) assert.equal(installs[0], `--install-extension ${b.bundle.path}`, "no --force, no other flag");
  assert.equal(store.read().setup?.approvedId, plan.built.repoId, "the setup record keeps the repository-only id, so a later decline or plugin update never invalidates a prepared setup");
  const again = prepareSetup(store); assert.equal(again.resumed, true); assert.equal(again.launcher, undefined); assert.equal(fc.calls().filter((c) => c.startsWith("--install-extension")).length, 1, "a resumed setup installs nothing again");
  assert.ok(existsSync(p.worktree), "the repository setup proceeded exactly as before");
});

test("setup-prepare: a launcher that cannot be installed (VS Code refuses, unreachable) or was declined never blocks the repository setup, and says what to do", () => {
  for (const mode of ["refused", "declined", "unreachable"] as const) {
    fakeNpx(); const { f, store } = project(); const fc = fakeCodeScript(); process.env.FAKE_CODE_STATE = fc.state;
    process.env.ESSPI_LAUNCHER_CODE = mode === "unreachable" ? "" : fc.script; if (mode === "refused") process.env.FAKE_CODE_FAIL = "install"; if (mode === "declined") setLauncherDeclined(true);
    const plan = planSetup(store); if (mode === "declined") assert.equal(plan.built.id, plan.built.repoId, "declined: the id is the repository's alone");
    typed(f, plan.built.id); const p = prepareSetup(store);
    assert.ok(existsSync(p.worktree), `${mode}: the setup worktree was prepared`); assert.equal(existsSync(fc.state), false, `${mode}: nothing installed`);
    assert.match(p.launcher ?? "", mode === "refused" ? /NOT installed: VS Code refused[\s\S]*--manual/ : mode === "declined" ? /declined[\s\S]*--manual/ : /code\) was not found[\s\S]*VS Code's own terminal/, mode);
    restore.splice(0).forEach((r) => r()); delete process.env.FAKE_CODE_FAIL;
  }
});

// ------------------------------------------------------------------------------------------------------------------ developer approval: security
const SID = "11111111-2222-4333-8444-555555555555";
function transcript(f: Fixture) {
  const root = join(f.root, "claude-projects"); const dir = join(root, "-proj"); mkdirSync(dir, { recursive: true }); mkdirSync(f.stateHome, { recursive: true });
  writeFileSync(join(f.stateHome, "transcript-roots"), `${root}\n`); const file = join(dir, `${SID}.jsonl`); let n = 0;
  const say = (text: string, o: { origin?: unknown; unmarked?: boolean } = {}): void => appendFileSync(file, `${JSON.stringify({ type: "user", uuid: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, timestamp: new Date().toISOString(), isSidechain: false, ...(o.unmarked ? {} : { origin: "origin" in o ? o.origin : { kind: "human" } }), message: { role: "user", content: [{ type: "text", text }] } })}\n`);
  const hook = (prompt: string, extra: { messagingPossible?: boolean } = {}): string => handleVerifiedPrompt({ prompt, cwd: f.work, session_id: SID, transcript_path: file, hook_event_name: "UserPromptSubmit" }, { platform: sessionIn(f.work), waitMs: 0, ...extra }).additionalContext ?? "";
  return { say, hook, file };
}
function waiting(f: Fixture, team = "1") {
  const store = openStore(f.work); const t = startTeam(store, { team, title: `Team ${team} work` });
  const file = join(t.runDir, "plan.md"); writeFileSync(file, `# Plan\nBuild the ${team} part with tests first.\nAcceptance: renders.`); planSubmit(store, team, file, [`part${team}.tsx`]);
  return { store, t };
}

test("an approval needs a person: a transcript that cannot show who sent each message is refused when native messaging exists, the developer is told what to do, and nothing is recorded or used up", () => {
  const f = makeFixture(); const { store, t } = waiting(f); const tr = transcript(f); const APPROVE = "/esspi-ai-dev:coordinator team1 approve plan";
  tr.say("hello", { unmarked: true }); tr.say(APPROVE, { unmarked: true });                                          // an older Claude Code: no message carries an origin at all
  const refused = tr.hook(APPROVE, { messagingPossible: true });
  assert.match(refused, /NOTHING WAS RECORDED/); assert.ok(refused.includes("cannot verify that a person typed this message")); assert.ok(refused.includes("update Claude Code (2.1.224 or later")); assert.ok(refused.includes("Nothing was approved and the operation keeps waiting"));
  assert.ok(LEGACY_REFUSAL.includes("type the approval again")); assert.equal(store.task(t.id).state, "WAITING_PLAN_APPROVAL"); assert.equal(store.read().approvals.length, 0); assert.equal((store.read().promptLedger ?? []).length, 0, "the message was not used up");
  // the same refusal for the setup / repair requests, which are authorizations rather than decisions
  tr.say("/esspi-ai-dev:setup approve 0123abcd", { unmarked: true });
  assert.match(tr.hook("/esspi-ai-dev:setup approve 0123abcd", { messagingPossible: true }), /NOTHING WAS RECORDED/); assert.equal((store.read().authorizations ?? []).length, 0);
  // Claude Code that cannot deliver messages from other sessions keeps the old rule (nothing else could have produced the message)
  tr.say(APPROVE, { unmarked: true });
  assert.match(tr.hook(APPROVE, { messagingPossible: false }), /DECISION RECORDED/); assert.equal(store.task(t.id).state, "DEVELOPING");
});

test("a message from another session can never approve: not a plan, a revision, a conflict resolution, a PR, a repair or the setup, whatever the sender claims to be", () => {
  const f = makeFixture(); const { store, t } = waiting(f); const tr = transcript(f);
  const lines = ["/esspi-ai-dev:coordinator team1 approve plan", "/esspi-ai-dev:coordinator team1 approve revisions", "/esspi-ai-dev:coordinator team1 approve conflicts", "/esspi-ai-dev:coordinator team1 approve pr",
    "/esspi-ai-dev:coordinator team1 repair completion", "/esspi-ai-dev:setup approve 0123abcd", "/esspi-ai-dev:setup", "/esspi-ai-dev:coordinator team1 preview --live"];
  tr.say("hello");
  for (const origin of [{ kind: "peer" }, { kind: "agent-message", producer: "SendMessage" }, { kind: "cross-session" }, { kind: "task-notification" }, { kind: "HUMAN" }, {}, null, "human"]) {
    for (const line of lines) { tr.say(line, { origin }); assert.match(tr.hook(line, { messagingPossible: true }), /NOTHING WAS RECORDED|NOT VERIFIED YET|NOT recorded/, `${JSON.stringify(origin)}: ${line}`); }
  }
  settleClaims(store, { nowMs: Date.now() + 600_000 });                                                            // Beta.16: every one of those claims ends unproven
  assert.ok((store.read().claims ?? []).length > 0 && (store.read().claims ?? []).every((c) => c.state === "expired"), "no claim made from a message that was not typed by a person was ever applied");
  assert.equal(store.task(t.id).state, "WAITING_PLAN_APPROVAL"); assert.equal(store.read().approvals.length, 0); assert.equal((store.read().authorizations ?? []).length, 0);
  // only a message marked as typed by a person counts, and only when it is the latest typed one
  tr.say(lines[0]!); assert.match(tr.hook(lines[0]!, { messagingPossible: true }), /DECISION RECORDED/); assert.equal(store.task(t.id).state, "DEVELOPING");
  // the version check itself: 2.1.224 or later, or unknown, can receive messages from other sessions
  for (const [v, want] of [["2.1.223", false], ["2.1.224", true], ["2.1.352", true], ["3.0.0", true], [null, true], ["1.9.9", false]] as Array<[string | null, boolean]>) assert.equal(messagingPossible({ version: v }), want, String(v));
});

// ------------------------------------------------------------------------------------------------------------------ Awaiting Developer Approval
const baseTask = (): Task => { const f = makeFixture(); const store = openStore(f.work); return store.task(startTeam(store, { team: "1", title: "T" }).id); };
test("every developer approval has one name, one reason and the exact command; the internal states and ids are untouched; the wording is the same in every view", () => {
  assert.equal(AWAITING_COMPACT, "AWAITING DEV APPROVAL"); assert.equal(AWAITING_DETAILED, "Awaiting Developer Approval");
  const b = baseTask(); const mk = (o: Record<string, unknown>): Task => ({ ...b, ...o }) as Task; const cmd = (x: string): string => `/esspi-ai-dev:coordinator team1 ${x}`;
  const cases: Array<[string, Task, string, string, string]> = [
    ["plan", mk({ state: "WAITING_PLAN_APPROVAL", plan: { version: 2 } }), "plan", "Plan Approval", cmd("approve plan")],
    ["revision", mk({ state: "WAITING_REVISION_APPROVAL", revisions: { version: 1, kind: undefined } }), "revision", "Revision Approval", cmd("approve revisions")],
    ["conflict (as a revision)", mk({ state: "WAITING_REVISION_APPROVAL", revisions: { version: 3, kind: "conflict" } }), "conflict", "Conflict Resolution Approval", cmd("approve revisions")],
    ["conflict (sync)", mk({ state: "WAITING_HUMAN_REVIEW", sync: { ...b.sync, state: "WAITING_CONFLICT_APPROVAL" } }), "conflict", "Conflict Resolution Approval", cmd("approve conflicts")],
    ["pr", mk({ state: "WAITING_PR_CREATION_APPROVAL" }), "pr", "PR Creation Approval", cmd("approve pr")],
    ["pr (clarification)", mk({ state: "WAITING_PR_CREATION_APPROVAL", clarification: { reason: "Two  files\nare not covered." } }), "pr", "PR Creation Approval", cmd("approve pr")],
    ["completion repair (gate)", mk({ state: "COMPLETING", completion: { state: "running", failure: { at: "x", kind: "gate", reason: "the gate refused the commit" }, repairs: [] } }), "completion-repair", "Completion Repair Approval", cmd("repair completion")],
    ["completion repair (shape)", mk({ state: "COMPLETING", completion: { state: "running", failure: { at: "x", kind: "shape", reason: "unexpected files" } } }), "completion-repair", "Completion Repair Approval", cmd("repair completion")],
    ["spec check", mk({ state: "PLANNING", planFeedback: "Fresh Plan Approval needed: the spec changed" }), "spec-check", "Spec Check Decision", "esspi spec-recover team1"],
  ];
  for (const [name, task, kind, label, command] of cases) {
    const a = awaitingApproval(task); assert.ok(a, name); assert.equal(a!.kind, kind, name); assert.equal(a!.label, label, name); assert.equal(a!.command, command, name); assert.ok(a!.reason.length > 10 && !a!.reason.includes("\n"), `${name}: a one-line reason`);
    assert.ok(awaitingLine(a!).startsWith(`${AWAITING_DETAILED}: ${label}`) && awaitingLine(a!).endsWith(`Type: ${command}`), name);
  }
  assert.match(awaitingApproval(cases[5]![1])!.reason, /^Two files are not covered\.$/, "the reason is one clean line");
  // what is NOT a developer approval: working, verification, external review, the human merge, waiting for a repair that is not possible, a material failure, a paused task
  for (const state of ["QUEUED", "PLANNING", "DEVELOPING", "VERIFYING", "REVISING", "PREPARING_FINAL_REPORT", "PUBLISHING", "PR_CREATED", "WAITING_CI", "WAITING_HUMAN_REVIEW", "WAITING_HUMAN_MERGE", "COMPLETED", "CANCELLED", "FAILED", "PAUSED", "BLOCKED"])
    assert.equal(awaitingApproval(mk({ state })), null, state);
  assert.equal(awaitingApproval(mk({ state: "COMPLETING", completion: { state: "running", failure: { at: "x", kind: "material", reason: "changed code" } } })), null, "changed code goes to the revision loop, not to a repair");
  assert.equal(awaitingApproval(mk({ state: "COMPLETING", completion: { state: "validated", failure: { at: "x", kind: "gate", reason: "old" } } })), null);
  assert.equal(awaitingApproval(mk({ state: "COMPLETING", completion: { state: "running" } })), null, "no failure: still working");
  assert.equal(awaitingApproval(mk({ state: "COMPLETING", repairLog: [{ phase: "done" }, { phase: "done" }], completion: { state: "running", failure: { at: "x", kind: "gate", reason: "again" } } })), null, "repairs used up: the developer must decide differently");
  assert.equal(awaitingApproval(mk({ state: "WAITING_HUMAN_REVIEW", sync: { ...b.sync, state: "SYNCED" } })), null, "an open PR waiting for review is external review");
});

test("the Live Monitor view uses the same wording on the stage rows and in stages.json; a repairable completion failure is awaiting, external review is not", () => {
  const b = baseTask(); const mk = (o: Record<string, unknown>): Task => ({ ...b, ...o, history: [{ state: "QUEUED", at: b.createdAt }] }) as Task; const now = new Date().toISOString();
  const stage = (t: Task, id: string) => deriveStages(t, [], {}, now).find((s) => s.id === id)!;
  assert.deepEqual([stage(mk({ state: "WAITING_PLAN_APPROVAL" }), "planApproval").status, stage(mk({ state: "WAITING_PLAN_APPROVAL" }), "planApproval").detail], ["awaiting", AWAITING_DETAILED]);
  assert.equal(stage(mk({ state: "WAITING_REVISION_APPROVAL" }), "dev").detail, AWAITING_DETAILED); assert.equal(stage(mk({ state: "WAITING_REVISION_APPROVAL" }), "dev").status, "awaiting");
  assert.equal(stage(mk({ state: "WAITING_PR_CREATION_APPROVAL" }), "prApproval").detail, AWAITING_DETAILED);
  const repair = mk({ state: "COMPLETING", plan: { specContract: { hash: "h", names: [], unclassified: [] } }, completion: { state: "running", failure: { at: "x", kind: "gate", reason: "refused" } } });
  assert.deepEqual([stage(repair, "blueprint").status, stage(repair, "blueprint").detail], ["awaiting", AWAITING_DETAILED]);
  const material = mk({ state: "COMPLETING", completion: { state: "running", failure: { at: "x", kind: "material", reason: "code" } } }); assert.equal(stage(material, "blueprint").status, "failed");
  const review = mk({ state: "WAITING_HUMAN_REVIEW", sync: { ...b.sync, state: "SYNCED" } }); assert.equal(stage(review, "merge").detail, "Awaiting review", "external review keeps its own wording");
  const conflict = mk({ state: "WAITING_HUMAN_REVIEW", sync: { ...b.sync, state: "WAITING_CONFLICT_APPROVAL" } }); assert.equal(stage(conflict, "merge").detail, AWAITING_DETAILED);
});

test("approval status is per team and updates by itself: team 1 awaits while team 2 keeps working; a typed approval for team 2 changes only team 2; a message cannot move team 1; the real approval clears it", () => {
  const f = makeFixture(); const store = openStore(f.work);
  const mkTeam = (team: string) => { const t = startTeam(store, { team, title: `Part ${team}` }); const file = join(t.runDir, "plan.md"); writeFileSync(file, `# Plan\nImplement part ${team} via TDD.\nAcceptance: renders ${team}.`); return { t, file }; };
  const one = mkTeam("1"), two = mkTeam("2");
  const view = (id: string): { pending?: { label: string; cmd: string; reason?: string; kind?: string }; stages: Array<{ id: string; status: string; detail?: string }> } => JSON.parse(readFileSync(join(store.ctx.stateDir, "monitor", id, "stages.json"), "utf8"));
  assert.equal(awaitingApproval(store.task(one.t.id)), null, "planning is not an approval wait"); assert.equal(view(one.t.id).pending, undefined);
  planSubmit(store, "1", one.file, ["part1.tsx"]);
  let v1 = view(one.t.id); assert.deepEqual([v1.pending?.label, v1.pending?.kind, v1.pending?.cmd], ["Plan Approval", "plan", "/esspi-ai-dev:coordinator team1 approve plan"]); assert.ok(v1.pending!.reason!.length > 10);
  assert.equal(v1.stages.find((s) => s.id === "planApproval")!.detail, AWAITING_DETAILED);
  // team 2 is unaffected: it plans, is approved by its own typed line, develops and moves to verification while team 1 is still waiting
  assert.equal(view(two.t.id).pending, undefined); planSubmit(store, "2", two.file, ["part2.tsx"]); assert.equal(view(two.t.id).pending?.label, "Plan Approval");
  assert.match(handlePrompt({ prompt: "/esspi-ai-dev:coordinator team2 approve plan", cwd: f.work }).additionalContext ?? "", /DECISION RECORDED/);
  assert.equal(store.task(two.t.id).state, "DEVELOPING"); assert.equal(view(two.t.id).pending, undefined, "updated automatically after the valid approval"); assert.equal(awaitingApproval(store.task(two.t.id)), null);
  commitIn(two.t.worktree, "part2.tsx", "export const Two = 2;\n"); advance(store, "2", "VERIFYING"); assert.equal(store.task(two.t.id).state, "VERIFYING", "team 2 keeps working");
  assert.equal(store.task(one.t.id).state, "WAITING_PLAN_APPROVAL"); v1 = view(one.t.id); assert.equal(v1.pending?.label, "Plan Approval", "team 1 is still waiting, unchanged"); assert.equal(awaitingApproval(store.task(one.t.id))?.command, "/esspi-ai-dev:coordinator team1 approve plan");
  // a message to the session cannot move team 1 (the hook entry, with a peer-marked transcript entry) ...
  const tr = transcript(f); tr.say("hello"); tr.say("/esspi-ai-dev:coordinator team1 approve plan", { origin: { kind: "peer" } });
  assert.match(tr.hook("/esspi-ai-dev:coordinator team1 approve plan", { messagingPossible: true }), /NOT VERIFIED YET/); assert.equal(store.task(one.t.id).state, "WAITING_PLAN_APPROVAL");
  assert.match(view(one.t.id).pending?.label ?? "", /^Plan Approval \(verifying/, "a waiting claim is shown as 'verifying' and the approval is still awaited");
  settleClaims(store, { nowMs: Date.now() + 600_000 }); assert.equal(store.task(one.t.id).state, "WAITING_PLAN_APPROVAL"); assert.match(view(one.t.id).pending?.label ?? "", /last message NOT verified/);
  // ... the developer's own typed line does, and the status clears without anything else being done
  tr.say("/esspi-ai-dev:coordinator team1 approve plan"); assert.match(tr.hook("/esspi-ai-dev:coordinator team1 approve plan", { messagingPossible: true }), /DECISION RECORDED/);
  assert.equal(store.task(one.t.id).state, "DEVELOPING"); assert.equal(view(one.t.id).pending, undefined); assert.equal(awaitingApproval(store.task(one.t.id)), null);
  assert.equal(store.task(two.t.id).state, "VERIFYING", "and team 2 is where it was");
});

test("the status commands use the same wording: esspi pending names the approval, the reason and what to type; --json carries it; a ticket worker waiting for another worker is NOT an approval wait", () => {
  const f = makeFixture(); const { t } = waiting(f);
  const cli = (...a: string[]) => spawnSync(process.execPath, [BIN, ...a], { cwd: f.work, encoding: "utf8", env: { ...process.env, ESSPI_STATE_HOME: f.stateHome } });
  let r = cli("pending"); assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /Awaiting Developer Approval: Plan Approval\n  Reason: plan v1 is ready for your decision[\s\S]*\/esspi-ai-dev:coordinator team1 approve plan[\s\S]*revise plan[\s\S]*reject plan/);
  const j = JSON.parse(cli("pending", "--json").stdout) as Array<{ pending: { type: string }; awaiting: { kind: string; label: string; command: string } }>; assert.equal(j[0]!.pending.type, "plan"); assert.deepEqual([j[0]!.awaiting.kind, j[0]!.awaiting.label], ["plan", "Plan Approval"]);
  r = cli("status"); assert.match(r.stdout, /team1 Awaiting Developer Approval: Plan Approval\. plan v1 is ready for your decision[\s\S]*Type: \/esspi-ai-dev:coordinator team1 approve plan/); assert.doesNotMatch(r.stdout, /needs you/);
  assert.equal(t.id.length > 0, true);
  const w = live();
  try { for (const k of [w.lead, w.api, w.ui]) assert.equal(awaitingApproval(w.store.task(k.id)), null, `${k.id}: a ticket member that is working or waiting for dependencies is not awaiting the developer`); } finally { reset(); }
});

// ------------------------------------------------------------------------------------------------------------------ what the plugin tells the developer
test("the setup skill and the extension README say what setup does about the launcher, in the developer's terms", () => {
  const skill = readFileSync(join(PLUGIN, "skills", "setup", "SKILL.md"), "utf8");
  for (const must of [/bundled inside this plugin/, /same Setup Approval/, /exact package \(version and checksum\)/, /never downgrades/, /creates no pull request and no commit/, /never blocks independent teams/, /--without-launcher/, /--with-launcher/, /Reload Window/, /ACTIVATED/, /Awaiting Developer Approval \(Setup Approval\)/]) assert.match(skill, must);
  const readme = readFileSync(join(EXTDIR, "README.md"), "utf8"); assert.match(readme, /0\.3\.0/); assert.match(readme, /Removed in 0\.3\.0/); assert.match(readme, /isolatePeerMachines/);
});
