// Beta.14 Phase 8: packaging of the ESSPI Launcher VS Code extension, proven OFFLINE: a dependency-free builder (Node only) writes a deterministic .vsix from an explicit allow-list.
// What this proves: the file is byte-for-byte reproducible, holds exactly the intended files with the same bytes as the sources, its manifest agrees with package.json, and a package.json
// that would need runtime dependencies, another entry point or untrusted-workspace support cannot be built. What it does NOT prove: that VS Code accepts and installs the file; that is the
// first release-blocking item of the live validation plan (nothing is installed into the developer's VS Code by these tests).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { buildVsix, EXTENSION_DIR, installText, plan, zip } from "../extensions/esspi-launcher/scripts/build-vsix.mjs";
import { LAUNCHER_CAPABILITIES } from "../plugins/esspi-ai-dev/engine/launch.ts";

const tmp = (): string => mkdtempSync(join(tmpdir(), "esspi-vsix-"));
const pkg = (dir = EXTENSION_DIR): Record<string, any> => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

/** An independent, minimal zip reader (central directory first, as unzip does): names, methods, sizes, CRC check. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])); assert.ok(end >= 0, "end of central directory");
  const count = buf.readUInt16LE(end + 10); let p = buf.readUInt32LE(end + 16); const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50); const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), size = buf.readUInt32LE(p + 24), nl = buf.readUInt16LE(p + 28), el = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString("utf8"); assert.equal(method, 0, "stored, so the bytes never depend on a zlib version");
    assert.equal(buf.readUInt32LE(off), 0x04034b50); const lnl = buf.readUInt16LE(off + 26), lel = buf.readUInt16LE(off + 28); const data = buf.subarray(off + 30 + lnl + lel, off + 30 + lnl + lel + size);
    assert.equal(crc32(data), crc, `crc of ${name}`); out.set(name, Buffer.from(data)); p += 46 + nl + el + cl;
  }
  return out;
}

test("the package is reproducible: building twice (different folders, different times) gives the identical bytes and sha256", () => {
  const a = tmp(), b = tmp();
  try {
    const r1 = buildVsix({ out: a }); utimesSync(join(EXTENSION_DIR, "extension.js"), new Date(), new Date(Date.now() - 86_400_000)); const r2 = buildVsix({ out: b });
    assert.equal(readFileSync(r1.path).equals(readFileSync(r2.path)), true); assert.equal(r1.sha256, r2.sha256); assert.equal(r1.bytes, r2.bytes);
    assert.equal(r1.path.endsWith(`esspi-launcher-${pkg().version}.vsix`), true); assert.equal(r1.id, "esspi-local.esspi-launcher");
  } finally { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); }
});

test("the package holds exactly the allow-listed files, byte-identical to the sources: no tests, no scripts, no dist, no dotfiles, no node_modules", () => {
  const out = tmp();
  try {
    const r = buildVsix({ out }); const files = unzip(readFileSync(r.path));
    assert.deepEqual([...files.keys()], ["[Content_Types].xml", "extension.vsixmanifest", "extension/package.json", "extension/extension.js", "extension/readme.md"]);
    assert.equal(files.get("extension/package.json")!.equals(readFileSync(join(EXTENSION_DIR, "package.json"))), true);
    assert.equal(files.get("extension/extension.js")!.equals(readFileSync(join(EXTENSION_DIR, "extension.js"))), true);
    assert.equal(files.get("extension/readme.md")!.equals(readFileSync(join(EXTENSION_DIR, "README.md"))), true);
    for (const n of files.keys()) assert.doesNotMatch(n, /(^|\/)(\.|node_modules|dist|scripts|tests?)(\/|$)|\.\./);
    assert.ok(r.bytes < 100_000, "a thin launcher stays small");
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the vsix manifest agrees with package.json: identity, version, engine, workspace extension kind, no extension dependencies", () => {
  const p = plan(); const j = pkg(); const manifest = p.entries.find(([n]) => n === "extension.vsixmanifest")![1].toString("utf8");
  assert.match(manifest, new RegExp(`<Identity Language="en-US" Id="${j.name}" Version="${j.version.replace(/\./g, "\\.")}" Publisher="${j.publisher}" />`));
  assert.match(manifest, /Microsoft\.VisualStudio\.Code\.Engine" Value="\^1\.90\.0"/); assert.match(manifest, /ExtensionKind" Value="workspace"/); assert.match(manifest, /ExtensionDependencies" Value=""/); assert.match(manifest, /ExtensionPack" Value=""/);
  assert.match(manifest, /<Asset Type="Microsoft\.VisualStudio\.Code\.Manifest" Path="extension\/package\.json"/);
  assert.equal(p.id, "esspi-local.esspi-launcher"); assert.equal(p.file, `esspi-launcher-${j.version}.vsix`); assert.match(j.version, /^\d+\.\d+\.\d+$/);
  assert.equal(j.version, "0.4.0", "the extension version moves with any change to extension.js (independent of the plugin version)");
  assert.deepEqual(j.extensionKind, ["workspace"]); assert.equal(j.capabilities.untrustedWorkspaces.supported, false);
});

test("the extension is thin by construction: no dependencies, no scripts, only Node built-ins and vscode are required, both commands are contributed and registered, and the engine offers every capability it asks for", () => {
  const j = pkg(); const js = readFileSync(join(EXTENSION_DIR, "extension.js"), "utf8");
  for (const k of ["dependencies", "devDependencies", "scripts", "extensionDependencies", "extensionPack", "bin"]) assert.equal(j[k], undefined, k);
  const requires = [...js.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]!); assert.ok(requires.length > 0);
  for (const r of requires) assert.ok(["node:path", "node:fs", "node:os", "node:child_process", "vscode"].includes(r), `unexpected require: ${r}`);
  const code = js.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");                                                    // comments say what it never does; only code is judged
  assert.doesNotMatch(code, /\b(eval|new Function|sendText|child_process\.exec\b|spawn\()|https?:\/\/(?!schemas)/, "no eval, no keystrokes, no shell string, no network");
  assert.deepEqual(j.contributes.commands.map((c: any) => c.command).sort(), ["esspi.launcher.scan"]);
  for (const c of j.contributes.commands) assert.ok(js.includes(`registerCommand("${c.command}"`), `${c.command} is registered`);
  // 0.4.0 asks only for what the engine offers: no lead-restart capability remains.
  const asked = [...js.matchAll(/capabilities\.includes\("([^"]+)"\)/g)].map((m) => m[1]!); assert.deepEqual(asked, ["launch1", "close1"]);
  for (const cap of asked) assert.ok(LAUNCHER_CAPABILITIES.includes(cap), `the engine offers ${cap}`);
});

test("the engine offers the worker launch capability only: Beta.14's lead restart is gone", () => {
  assert.deepEqual([...LAUNCHER_CAPABILITIES], ["launch1", "close1"]);
});

test("a package.json that would break the launcher's guarantees cannot be built: dependencies, another entry point, another extension kind, untrusted workspaces, a bad version, a missing file", () => {
  const base = tmp();
  try {
    const mk = (mut: (j: Record<string, any>) => void, remove?: string): string => {
      const d = mkdtempSync(join(base, "x-")); for (const f of ["package.json", "extension.js", "README.md"]) cpSync(join(EXTENSION_DIR, f), join(d, f));
      const j = pkg(d); mut(j); writeFileSync(join(d, "package.json"), JSON.stringify(j)); if (remove) rmSync(join(d, remove)); return d;
    };
    assert.doesNotThrow(() => plan(mk(() => {})));
    assert.throws(() => plan(mk((j) => { j.dependencies = { left_pad: "1.0.0" }; })), /no runtime dependencies/);
    assert.throws(() => plan(mk((j) => { j.main = "./out/extension.js"; })), /main must be/);
    assert.throws(() => plan(mk((j) => { j.extensionKind = ["ui"]; })), /extensionKind/);
    assert.throws(() => plan(mk((j) => { j.capabilities.untrustedWorkspaces.supported = true; })), /untrusted/);
    assert.throws(() => plan(mk((j) => { j.version = "1.0"; })), /MAJOR\.MINOR\.PATCH/);
    assert.throws(() => plan(mk((j) => { j.publisher = "Evil Corp; x"; })), /publisher/);
    assert.throws(() => plan(mk((j) => { j.engines.vscode = "*"; })), /engines\.vscode/);
    assert.throws(() => plan(mk(() => {}, "README.md")), /README\.md is missing/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("the command line: builds into the folder it is given, prints the exact install, update and uninstall commands, installs and publishes nothing, and refuses unknown arguments", () => {
  const out = tmp();
  try {
    const script = join(EXTENSION_DIR, "scripts", "build-vsix.mjs");
    const text = execFileSync(process.execPath, [script, "--out", out], { encoding: "utf8" });
    assert.match(text, /code --install-extension '[^\n]+esspi-launcher-0\.4\.0\.vsix'\n/); assert.match(text, /--install-extension '[^\n]+\.vsix' --force/); assert.match(text, /code --uninstall-extension esspi-local\.esspi-launcher/); assert.match(text, /sha256  [0-9a-f]{64}/);
    assert.match(text, /Nothing here publishes anything/);
    const bad = spawnSync(process.execPath, [script, "--publish"], { encoding: "utf8" }); assert.equal(bad.status, 2); assert.match(bad.stderr, /unknown argument/);
    assert.match(installText(buildVsix({ out })), /Reload Window/);
  } finally { rmSync(out, { recursive: true, force: true }); }
});

test("the zip writer is a faithful zip: CRCs, sizes and names round-trip, including an empty file and non-ASCII names", () => {
  const entries: Array<[string, Buffer]> = [["a.txt", Buffer.from("hello\n")], ["dir/empty", Buffer.alloc(0)], ["dir/ü.md", Buffer.from("x".repeat(70_000))]];
  const back = unzip(zip(entries)); assert.deepEqual([...back.keys()], entries.map(([n]) => n)); for (const [n, d] of entries) assert.equal(back.get(n)!.equals(d), true, n);
  assert.equal(zip(entries).equals(zip(entries)), true);
});
