#!/usr/bin/env node
// Puts the launcher's package INSIDE the ESSPI plugin, so that `/esspi-ai-dev:setup` installs it from the plugin the developer already has (nothing to download, nothing to locate):
//   plugins/esspi-ai-dev/launcher/esspi-launcher-<version>.vsix   the reproducible package (build-vsix.mjs)
//   plugins/esspi-ai-dev/launcher/manifest.json                   { v, id, version, file, sha256, size }: the identity ESSPI checks before it installs anything
// The build is reproducible, so a fresh build of the sources must equal the bundled bytes (a test checks this; so does `--check`). Older bundled packages are removed: the plugin carries ONE.
//   node extensions/esspi-launcher/scripts/bundle-launcher.mjs [--check]
// It installs nothing and publishes nothing.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildVsix } from "./build-vsix.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_LAUNCHER_DIR = resolve(HERE, "..", "..", "..", "plugins", "esspi-ai-dev", "launcher");

/** Build into a scratch folder and return what the bundled folder must contain. */
export function expected(scratch) {
  const r = buildVsix({ out: scratch });
  const file = `esspi-launcher-${r.version}.vsix`;
  return { r, file, manifest: { v: 1, id: r.id, version: r.version, file, sha256: r.sha256, size: r.bytes } };
}

export function bundle({ dir = PLUGIN_LAUNCHER_DIR, scratch, check = false } = {}) {
  const e = expected(scratch);
  const bytes = readFileSync(e.r.path);
  const manifestText = `${JSON.stringify(e.manifest, null, 2)}\n`;
  if (check) {
    const ok = existsSync(join(dir, e.file)) && readFileSync(join(dir, e.file)).equals(bytes) && existsSync(join(dir, "manifest.json")) && readFileSync(join(dir, "manifest.json"), "utf8") === manifestText;
    return { ok, ...e.manifest };
  }
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (/^esspi-launcher-.*\.vsix$/.test(f) && f !== e.file) rmSync(join(dir, f));
  writeFileSync(join(dir, e.file), bytes); writeFileSync(join(dir, "manifest.json"), manifestText);
  return { ok: true, ...e.manifest };
}

function main(argv) {
  const check = argv.includes("--check");
  const scratch = join(process.env.TMPDIR || "/tmp", `esspi-launcher-bundle-${process.pid}`);
  try {
    const r = bundle({ scratch, check });
    console.log(`${check ? (r.ok ? "bundled launcher matches the sources" : "BUNDLED LAUNCHER DIFFERS FROM THE SOURCES") : "bundled"}: ${r.id} ${r.version} sha256 ${r.sha256}`);
    return r.ok ? 0 : 1;
  } catch (e) { console.error(`bundle-launcher: ${e.message}`); return 1; }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
