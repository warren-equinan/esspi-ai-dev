#!/usr/bin/env node
// Builds the ESSPI Launcher VSIX with NOTHING but Node: no vsce, no npm install, no network. A .vsix is a zip file; this writes one deterministically:
//   - an explicit allow-list of files (package.json, extension.js, README.md, plus the two packaging descriptors): nothing else can slip in (no tests, no dist, no scripts, no dotfiles);
//   - entries in a fixed order, a fixed timestamp, STORED (not compressed) so the bytes do not depend on the zlib version: the same sources always give the identical file;
//   - the same layout `vsce package` produces ([Content_Types].xml, extension.vsixmanifest, extension/...), so `code --install-extension` accepts it.
// Usage:  node extensions/esspi-launcher/scripts/build-vsix.mjs [--out <folder>]      (default folder: extensions/esspi-launcher/dist, which Git ignores)
// It prints the file, its size and sha256, and the install / update / uninstall commands. It installs nothing and publishes nothing.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const EXTENSION_DIR = resolve(HERE, "..");
const SEMVER = /^\d+\.\d+\.\d+$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,48}$/;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1, DOS_TIME = 0;          // 2026-01-01 00:00:00, always: the package never depends on when it was built

let table;
function crc32(buf) {
  if (!table) { table = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; } }
  let c = 0xffffffff; for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0;
}

/** A stored zip of [name, Buffer] entries, in the given order. */
export function zip(entries) {
  const locals = [], centrals = []; let offset = 0;
  for (const [name, data] of entries) {
    const n = Buffer.from(name, "utf8"), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8); lh.writeUInt16LE(DOS_TIME, 10); lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(DOS_TIME, 12); ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(0o100644 << 16 >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data); centrals.push(ch, n); offset += 30 + n.length + data.length;
  }
  const central = Buffer.concat(centrals); const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Reads and checks the extension folder; returns what the package will contain. Throws a plain Error naming the first problem. */
export function plan(dir = EXTENSION_DIR) {
  const pj = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const bad = (m) => { throw new Error(`package.json: ${m}`); };
  if (!NAME.test(pj.name ?? "")) bad("name must be lowercase letters, digits and dashes");
  if (!NAME.test(pj.publisher ?? "")) bad("publisher must be lowercase letters, digits and dashes");
  if (!SEMVER.test(pj.version ?? "")) bad("version must be MAJOR.MINOR.PATCH");
  if (!/^\^?\d+\.\d+\.\d+$/.test(pj.engines?.vscode ?? "")) bad("engines.vscode must be a plain version range such as ^1.90.0");
  if (pj.main !== "./extension.js") bad("main must be ./extension.js (the one file this package ships)");
  if (pj.dependencies && Object.keys(pj.dependencies).length) bad("this extension has no runtime dependencies, and a package with dependencies would need them bundled");
  if (!Array.isArray(pj.extensionKind) || pj.extensionKind.join() !== "workspace") bad("extensionKind must be [\"workspace\"] (it runs where the repository and the state folder are)");
  if (pj.capabilities?.untrustedWorkspaces?.supported !== false) bad("untrusted workspaces must stay unsupported");
  const files = [["extension/package.json", "package.json"], ["extension/extension.js", "extension.js"], ["extension/readme.md", "README.md"]];
  const entries = files.map(([as, from]) => { const p = join(dir, from); if (!existsSync(p)) bad(`${from} is missing`); return [as, readFileSync(p)]; });
  const id = `${pj.publisher}.${pj.name}`;
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(pj.name)}" Version="${xml(pj.version)}" Publisher="${xml(pj.publisher)}" />
    <DisplayName>${xml(pj.displayName ?? pj.name)}</DisplayName>
    <Description xml:space="preserve">${xml(pj.description ?? "")}</Description>
    <Tags></Tags>
    <Categories>${xml((pj.categories ?? ["Other"]).join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(pj.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.EnabledApiProposals" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
  </Assets>
</PackageManifest>
`;
  const types = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/Content-Types"><Default Extension=".json" ContentType="application/json"/><Default Extension=".js" ContentType="application/javascript"/><Default Extension=".md" ContentType="text/markdown"/><Default Extension=".vsixmanifest" ContentType="text/xml"/></Types>
`;
  return { id, name: pj.name, publisher: pj.publisher, version: pj.version, file: `${pj.name}-${pj.version}.vsix`, entries: [["[Content_Types].xml", Buffer.from(types)], ["extension.vsixmanifest", Buffer.from(manifest)], ...entries] };
}

/** Build the package into `out` (default: <extension>/dist). Returns { path, bytes, sha256, id, version }. */
export function buildVsix(o = {}) {
  const p = plan(o.dir ?? EXTENSION_DIR); const out = resolve(o.out ?? join(o.dir ?? EXTENSION_DIR, "dist"));
  const bytes = zip(p.entries); mkdirSync(out, { recursive: true }); const path = join(out, p.file); writeFileSync(path, bytes);
  return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), id: p.id, version: p.version, files: p.entries.map(([n]) => n) };
}

const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;     // a path with a space (or a quote) must survive being pasted into a shell
export const installText = (r) => `Built ${r.path}
  size    ${r.bytes} bytes
  sha256  ${r.sha256}
  files   ${r.files.join(", ")}

Install (in a terminal of YOUR OWN, inside the WSL distribution when you use VS Code Remote-WSL; this is NOT done for you):
  code --install-extension ${q(r.path)}
Update (build the new version first; the version in package.json must be higher):
  code --install-extension ${q(r.path)} --force
Uninstall:
  code --uninstall-extension ${r.id}
Then run "Developer: Reload Window". Nothing here publishes anything.
`;

function main(argv) {
  let out; for (let i = 0; i < argv.length; i++) { if (argv[i] === "--out") out = argv[++i]; else { console.error(`unknown argument: ${argv[i]}`); return 2; } }
  if (out !== undefined && (!out || (!isAbsolute(out) && out.startsWith("-")))) { console.error("--out needs a folder"); return 2; }
  try { process.stdout.write(installText(buildVsix({ out }))); return 0; } catch (e) { console.error(`build-vsix: ${e.message}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
