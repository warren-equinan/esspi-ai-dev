#!/usr/bin/env node
// Zero-model smoke test of the ESSPI Launcher (Beta.14 Phase 9). It answers four questions without starting a Claude Code session or sending a single model request:
//   1. Is the VSIX the one the source builds (the builder is reproducible, so the file's SHA-256 must equal a fresh build's)?
//   2. Is the extension installed in VS Code, at that version, with the same extension.js as the repository?
//   3. Did it ACTIVATE (it writes <state home>/launcher-heartbeat.json when VS Code loads it)?
//   4. Does the engine answer the launcher's own fixed command? (`esspi ticket launch-spec` for a request that does not exist must be refused cleanly: NO_REQUEST.)
// Nothing here talks to a model, to a Git host or to the network; the engine check runs in a throwaway repository with a throwaway state folder.
// A check that cannot be made on this machine (no `code` command, no installed copy yet) is reported SKIP with the reason, never PASS.
//   node extensions/esspi-launcher/scripts/smoke.mjs [--vsix <file>] [--home <state home>] [--esspi <path to bin/esspi>] [--code <command>] [--extensions-dir <dir>] [--max-age <seconds>]
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXTENSION_DIR, buildVsix, plan } from "./build-vsix.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const PASS = "PASS", FAIL = "FAIL", SKIP = "SKIP";

/** The checks, with every outside effect injected so the logic is tested without VS Code. `d` = { run(cmd, args, opts), fs, now, log }. */
export function runSmoke(o = {}) {
  const d = { run: (cmd, args, opts) => spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, ...opts }), now: () => Date.now(), ...(o.deps ?? {}) };
  const results = []; const add = (name, status, detail) => results.push({ name, status, detail });
  const manifest = plan(o.dir ?? EXTENSION_DIR); const id = `${manifest.publisher}.${manifest.name}`; const version = manifest.version;
  const home = o.home ?? (process.env.ESSPI_STATE_HOME ? resolve(process.env.ESSPI_STATE_HOME) : join(homedir(), ".esspi-ai-dev"));
  const vsix = o.vsix ?? join(o.dir ?? EXTENSION_DIR, "dist", `${manifest.name}-${version}.vsix`);

  // 1. the package
  if (!existsSync(vsix)) add("vsix", FAIL, `${vsix} does not exist; build it: node extensions/esspi-launcher/scripts/build-vsix.mjs`);
  else {
    const tmp = mkdtempSync(join(tmpdir(), "esspi-smoke-"));
    try {
      const fresh = buildVsix({ dir: o.dir ?? EXTENSION_DIR, out: tmp }); const have = readFileSync(vsix);
      add("vsix", sha256(have) === fresh.sha256 ? PASS : FAIL, sha256(have) === fresh.sha256 ? `${have.length} bytes, sha256 ${fresh.sha256} (identical to a fresh build)` : `the file (${sha256(have)}) is not what the source builds now (${fresh.sha256}): rebuild it`);
    } catch (e) { add("vsix", FAIL, `the package could not be checked: ${e.message}`); } finally { rmSync(tmp, { recursive: true, force: true }); }
  }

  // 2. installed in VS Code
  const code = o.code ?? "code";
  const listed = d.run(code, ["--list-extensions", "--show-versions"], {});
  if (listed.error || listed.status !== 0) add("installed", SKIP, `the '${code}' command is not available here (${listed.error ? listed.error.code ?? listed.error.message : `exit ${listed.status}`}); check Extensions in VS Code, or: code --list-extensions --show-versions`);
  else {
    const line = String(listed.stdout).split("\n").map((l) => l.trim()).find((l) => l.toLowerCase().startsWith(`${id.toLowerCase()}@`));
    add("installed", line === `${id}@${version}` || line?.toLowerCase() === `${id}@${version}`.toLowerCase() ? PASS : FAIL, line ? `${line}${line.endsWith(`@${version}`) ? "" : ` (this source is ${version}): update it`}` : `${id} is not installed: code --install-extension '${vsix}'`);
  }

  // 2b. the installed copy is the repository's code
  const dirs = o.extensionsDirs ?? [join(homedir(), ".vscode-server", "extensions"), join(homedir(), ".vscode", "extensions")];
  const installedDir = dirs.map((x) => { try { return readdirSync(x).filter((n) => n.toLowerCase().startsWith(`${id.toLowerCase()}-`)).sort().map((n) => join(x, n)); } catch { return []; } }).flat().pop();
  if (!installedDir) add("installed-files", SKIP, "no installed copy was found in the usual extensions folders (pass --extensions-dir)");
  else {
    try { const a = sha256(readFileSync(join(installedDir, "extension.js"))), b = sha256(readFileSync(join(o.dir ?? EXTENSION_DIR, "extension.js"))); add("installed-files", a === b ? PASS : FAIL, a === b ? `${installedDir}: extension.js identical to the repository's` : `${installedDir}: extension.js differs from the repository's: update the extension`); }
    catch (e) { add("installed-files", FAIL, `${installedDir}: ${e.message}`); }
  }

  // 3. activation
  try {
    const hb = JSON.parse(readFileSync(join(home, "launcher-heartbeat.json"), "utf8")); const st = statSync(join(home, "launcher-heartbeat.json"));
    const age = (d.now() - Date.parse(hb.at)) / 1000; const max = o.maxAge ?? 120;
    const own = typeof process.getuid !== "function" || st.uid === process.getuid();
    add("activated", hb.extension === id && hb.version === version && age >= -5 && age <= max && own ? PASS : FAIL, hb.extension !== id || hb.version !== version ? `the heartbeat is from ${hb.extension}@${hb.version}, not ${id}@${version}` : !own ? "the heartbeat file belongs to another user" : age > max ? `the last heartbeat is ${Math.round(age)}s old (more than ${max}s): the extension is not running; open a VS Code window with a trusted workspace` : `active (heartbeat ${Math.max(0, Math.round(age))}s ago, pid ${hb.pid})`);
  } catch { add("activated", SKIP, `no heartbeat at ${join(home, "launcher-heartbeat.json")}: the extension has not run on this machine yet (open a VS Code window with a trusted workspace after installing it)`); }

  // 4. the engine answers the launcher's fixed command (throwaway repository and state folder; no model)
  const esspi = o.esspi ?? resolve(HERE, "..", "..", "..", "plugins", "esspi-ai-dev", "bin", "esspi");
  if (!existsSync(esspi)) add("engine", FAIL, `${esspi} does not exist`);
  else {
    const tmp = mkdtempSync(join(tmpdir(), "esspi-smoke-repo-"));
    try {
      const env = { ...process.env, ESSPI_STATE_HOME: join(tmp, "state"), GIT_AUTHOR_NAME: "smoke", GIT_AUTHOR_EMAIL: "smoke@example.test", GIT_COMMITTER_NAME: "smoke", GIT_COMMITTER_EMAIL: "smoke@example.test" };
      const repo = join(tmp, "repo");
      for (const a of [["init", "-q", repo], ["-C", repo, "commit", "-q", "--allow-empty", "-m", "smoke"]]) d.run("git", a, { env });
      const r = d.run(process.execPath, [esspi, "ticket", "launch-spec", "--request", "L-00000000-00000000"], { cwd: repo, env });
      const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      add("engine", r.status !== 0 && /NO_REQUEST|No such launch request|TICKET_UNAVAILABLE|not available/i.test(text) ? PASS : FAIL, r.status !== 0 && /NO_REQUEST|No such launch request|TICKET_UNAVAILABLE|not available/i.test(text) ? "the engine answered the launcher's command and refused an unknown request cleanly" : `unexpected answer (exit ${r.status}): ${text.slice(0, 200)}`);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }

  // 5. the file the launcher trusts (written by the engine with the first launch request)
  try {
    const info = JSON.parse(readFileSync(join(home, "launcher.json"), "utf8")); const st = statSync(join(home, "launcher.json"));
    const okOwner = (typeof process.getuid !== "function" || st.uid === process.getuid()) && (st.mode & 0o022) === 0;
    const caps = Array.isArray(info.capabilities) ? info.capabilities : [];
    const need = ["launch1", "lead-launch1"].filter((c) => !caps.includes(c));
    add("launcher.json", okOwner && !need.length && String(info.esspi ?? "").endsWith("esspi") ? PASS : FAIL, !okOwner ? "launcher.json is not owned by you or is writable by others" : need.length ? `the engine does not list ${need.join(", ")}: update the plugin` : `protocol ${info.protocol}, capabilities ${caps.join(", ")}`);
  } catch { add("launcher.json", SKIP, "not written yet: the engine writes it with the first launch request (Stage A creates one without any model call)"); }
  return { results, ok: !results.some((r) => r.status === FAIL), id, version, vsix };
}

export const formatSmoke = (r) => [`ESSPI Launcher smoke test (${r.id}@${r.version}), no model calls`, ...r.results.map((x) => `  ${x.status.padEnd(4)} ${x.name.padEnd(15)} ${x.detail}`), r.ok ? `RESULT: no failures (${r.results.filter((x) => x.status === SKIP).length} skipped)` : "RESULT: FAILED"].join("\n");

function main(argv) {
  const get = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const r = runSmoke({ vsix: get("--vsix"), home: get("--home") && resolve(get("--home")), esspi: get("--esspi"), code: get("--code"), extensionsDirs: get("--extensions-dir") ? [resolve(get("--extensions-dir"))] : undefined, maxAge: get("--max-age") ? Number(get("--max-age")) : undefined });
  console.log(formatSmoke(r));
  return r.ok ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
