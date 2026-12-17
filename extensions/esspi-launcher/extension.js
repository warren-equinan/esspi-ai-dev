// ESSPI Launcher: a THIN VS Code extension that opens the interactive Claude Code terminals of a collaborative ticket's workers. It makes no decisions.
//
// What it does, in full:
//   1. watches the machine-wide launch inbox (<ESSPI state home>/launch/inbox) for small request files the ESSPI engine wrote;
//   2. for a request that belongs to one of THIS window's workspace folders, runs the one FIXED command   esspi ticket launch-spec --request <id>   and lets the ENGINE validate everything
//      (nonce, approval, delegation, worktree, "is a session already running?") and answer with the exact command line;
//   3. checks that answer against a strict allow-list (below) and opens ONE terminal with it (createTerminal with shellPath/shellArgs; no sendText, no shell, no keystrokes);
//   4. tells the engine whether the terminal opened:   esspi ticket launch-report --request <id> --result ok|failed.
// Since version 0.2.0 it also has ONE developer command, "ESSPI: Restart ticket lead": it runs the fixed command `esspi ticket lead-launch` (the engine refuses while the lead's session is still
// running and never ends one), and the request that command writes goes through exactly the same four steps above (the lead's command line has no prompt and always carries the messaging policy).
// What it never does: read a command, a path to run, an environment or any text from the request file (only the request id and the repository folder are read, and both are validated);
// pass a permission flag, `--plugin-dir` or any option beyond `--session-id|--resume <uuid> --name <name> [--settings <the ONE fixed policy>] <prompt>` (the policy is a session-only deny rule for Claude Code's native SendMessage and ListAgents, compared byte for byte with the constant below); touch Git, approvals, state, or Claude's own files;
// make a network connection; or start a second session (the engine refuses that, and the request is single-use). It is disabled in untrusted workspaces.
"use strict";
const path = require("node:path");

const REQUEST_FILE = /^(L-\d{8}-[0-9a-f]{8})\.json$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^ESSPI [A-Za-z0-9._-]{1,40} team \d{1,3}$/;
const TASK_ID = /T-\d{8}-[0-9a-f]{8}/;
const LEAD_NAME = /^ESSPI [A-Za-z0-9._-]{1,40} lead T\d{1,3}$/;
const LEAD_KEY = /^T\d{1,3}$/;
const PROMPT = /^Begin your ESSPI ticket task (T-\d{8}-[0-9a-f]{8}): follow the worker brief ESSPI gave you at session start\.$/;
const MAX_REQUEST_BYTES = 4096;
/** The only settings value this launcher will pass: a deny rule for the two native cross-session messaging tools. It can only ADD a restriction (Claude Code merges permission lists). */
const POLICY_JSON = '{"permissions":{"deny":["SendMessage","ListAgents"]}}';

/** Why a spec answered by the engine is NOT acceptable, or null. The launcher does not trust even the engine's answer beyond this shape. */
function specProblem(spec, requestId, repoRoot, realpath) {
  if (!spec || typeof spec !== "object") return "no spec";
  if (spec.requestId !== requestId) return "spec is for another request";
  if (typeof spec.shellPath !== "string" || !path.isAbsolute(spec.shellPath) || path.basename(spec.shellPath) !== "claude") return "the program is not an absolute path to 'claude'";
  if (typeof spec.cwd !== "string" || !path.isAbsolute(spec.cwd)) return "the folder is not absolute";
  const cwd = path.resolve(realpath(spec.cwd)), root = path.resolve(realpath(repoRoot));          // resolve again: a `..` segment can never step outside the check
  if (!(cwd === root || cwd.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) return "the folder is outside the repository";
  const a = spec.shellArgs;
  if (spec.role === "lead") {                                                                                            // the ticket LEAD's restart: six arguments, the policy is mandatory, no prompt
    if (!Array.isArray(a) || a.length !== 6 || a.some((x) => typeof x !== "string")) return "the arguments are not the expected six for a lead restart";
    if (a[0] !== "--session-id" && a[0] !== "--resume") return "the first argument is not --session-id or --resume";
    if (!UUID.test(a[1])) return "the session id is not a uuid";
    if (a[2] !== "--name" || !LEAD_NAME.test(a[3]) || a[3] !== spec.name) return "the name is not the fixed lead pattern";
    if (a[4] !== "--settings" || a[5] !== POLICY_JSON) return "a lead restart carries exactly --settings with the fixed messaging policy";
    if (!TASK_ID.test(String(spec.taskId))) return "the task id is malformed";
    return null;
  }
  if (!Array.isArray(a) || (a.length !== 5 && a.length !== 7) || a.some((x) => typeof x !== "string")) return "the arguments are not the expected five (or seven, with the messaging policy)";
  if (a[0] !== "--session-id" && a[0] !== "--resume") return "the first argument is not --session-id or --resume";
  if (!UUID.test(a[1])) return "the session id is not a uuid";
  if (a[2] !== "--name" || !NAME.test(a[3]) || a[3] !== spec.name) return "the name is not the fixed pattern";
  if (a.length === 7 && (a[4] !== "--settings" || a[5] !== POLICY_JSON)) return "the only option allowed after the name is --settings with the fixed messaging policy";
  const m = PROMPT.exec(a[a.length - 1]);
  if (!m || !TASK_ID.test(m[1]) || m[1] !== spec.taskId) return "the prompt is not the fixed prompt for this task";
  return null;
}

/** A regular file (not a link) that belongs to the current user and that nobody else can write: what the engine's own atomic writes produce. Anything else in the inbox is ignored. */
function ownFile(fs, p) {
  try { const st = fs.lstatSync(p); if (!st.isFile()) return false; if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false; return (st.mode & 0o022) === 0; } catch { return false; }
}

/** The `esspi` command, from the file the engine wrote. It must be an absolute path to a file named esspi that sits in a plugin folder called esspi-ai-dev. */
function readEsspi(fs, home, realpath) {
  if (!ownFile(fs, path.join(home, "launcher.json"))) return { error: "launcher.json is not a regular file owned by you and closed to other writers" };
  let info; try { info = JSON.parse(fs.readFileSync(path.join(home, "launcher.json"), "utf8")); } catch { return { error: "launcher.json is missing (the engine writes it with the first launch request)" }; }
  const bin = info && typeof info.esspi === "string" ? info.esspi : "";
  if (!path.isAbsolute(bin) || path.basename(bin) !== "esspi") return { error: "launcher.json does not name an 'esspi' command" };
  try {
    const real = realpath(bin);
    if (!fs.statSync(real).isFile()) return { error: "the esspi command is not a file" };
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(real)), ".claude-plugin", "plugin.json"), "utf8"));
    if (manifest.name !== "esspi-ai-dev") return { error: "the esspi command is not inside the esspi-ai-dev plugin" };
    // The engine states what it can do. A launcher.json written before capabilities existed means worker launching only; anything this launcher needs that the engine does not list is refused.
    const caps = Array.isArray(info.capabilities) ? info.capabilities.filter((c) => typeof c === "string") : ["launch1"];
    return { bin, capabilities: caps };
  } catch { return { error: "the esspi command could not be checked" }; }
}

/**
 * @param {{ vscode: any, fs: any, execFile: Function, home: string, log: (m: string) => void, setInterval?: Function, clearInterval?: Function, autoLaunch?: () => boolean }} d
 */
function createLauncher(d) {
  const { vscode, fs, execFile, home, log } = d;
  const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const inbox = path.join(home, "launch", "inbox");
  const seen = new Set();                // within this process only; the engine's single-use nonce is what protects across restarts
  let watcher = null, timer = null, last = null;

  const run = (bin, args, cwd) => new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: 30000, maxBuffer: 256 * 1024, env: process.env }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ""), err: String((stderr || (err && err.message)) || "").slice(0, 300) }));
  });
  const folders = () => (vscode.workspace.workspaceFolders || []).map((f) => realpath(f.uri.fsPath));
  const ours = (repoRoot) => { const r = realpath(repoRoot); if (path.dirname(r) === r) return false; /* never "/": every folder is inside it */ return folders().some((f) => f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep)); };

  async function handle(file) {
    const m = REQUEST_FILE.exec(file); if (!m) return;
    const id = m[1]; if (seen.has(id)) return;
    let req; try { const p = path.join(inbox, file); if (!ownFile(fs, p) || fs.statSync(p).size > MAX_REQUEST_BYTES) return; req = JSON.parse(fs.readFileSync(p, "utf8")); } catch { return; }
    if (!req || req.requestId !== id || typeof req.repoRoot !== "string" || !path.isAbsolute(req.repoRoot)) return;     // only these two fields are ever used
    if (!ours(req.repoRoot)) return;                                                                                      // another window's repository: leave it for that window
    if (d.autoLaunch && !d.autoLaunch()) return;                                                                          // the developer switched automatic launching off
    seen.add(id);
    const e = readEsspi(fs, home, realpath);
    if (e.error) { log(`request ${id}: ${e.error}`); return; }
    if (!e.capabilities.includes("launch1")) { log(`request ${id}: the ESSPI engine does not offer launch1; update the esspi-ai-dev plugin`); return; }
    const r = await run(e.bin, ["ticket", "launch-spec", "--request", id], req.repoRoot);
    if (!r.ok) { log(`request ${id}: the engine refused (${r.err.split("\n")[0]})`); return; }                             // nothing to report: no command was issued
    let spec; try { spec = JSON.parse(r.out); } catch { log(`request ${id}: the engine's answer was not JSON`); await run(e.bin, ["ticket", "launch-report", "--request", id, "--result", "failed", "--reason", "bad-spec"], req.repoRoot); return; }
    const bad = specProblem(spec, id, req.repoRoot, realpath);
    if (bad) { log(`request ${id}: refused to open a terminal (${bad})`); await run(e.bin, ["ticket", "launch-report", "--request", id, "--result", "failed", "--reason", "bad-spec"], req.repoRoot); return; }
    try {
      const opts = { name: spec.name, cwd: spec.cwd, shellPath: spec.shellPath, shellArgs: spec.shellArgs, isTransient: true };
      if (last && last.exitStatus === undefined) opts.location = { parentTerminal: last };                                // a split beside the previous worker's terminal
      const term = vscode.window.createTerminal(opts); last = term; term.show(true);
      log(`request ${id}: opened ${spec.name} (${spec.mode}, generation ${spec.generation})`);
      await run(e.bin, ["ticket", "launch-report", "--request", id, "--result", "ok"], req.repoRoot);
    } catch (err) {
      log(`request ${id}: the terminal could not be opened (${String(err && err.message).slice(0, 120)})`);
      await run(e.bin, ["ticket", "launch-report", "--request", id, "--result", "failed", "--reason", "terminal-failed"], req.repoRoot);
    }
  }

  /** The developer's command: ask the engine to restart the ticket lead with the messaging policy. Runs ONE fixed command (the only variable is a ticket key chosen from the engine's own list). */
  async function restartLead(pickKey) {
    const folder = (vscode.workspace.workspaceFolders || [])[0]; if (!folder) { vscode.window.showWarningMessage("ESSPI: open the repository folder first."); return; }
    const cwd = realpath(folder.uri.fsPath); const e = readEsspi(fs, home, realpath);
    if (e.error) { vscode.window.showWarningMessage(`ESSPI: ${e.error}`); return; }
    if (!e.capabilities.includes("lead-launch1")) { vscode.window.showWarningMessage("ESSPI: the installed esspi-ai-dev plugin cannot restart a ticket lead yet; update it."); return; }
    let r = await run(e.bin, ["ticket", "lead-launch"], cwd);
    const several = /Several tickets are open \(([^)]*)\)/.exec(r.err + r.out);
    if (!r.ok && several && pickKey) { const keys = several[1].split(",").map((x) => x.trim()).filter((x) => LEAD_KEY.test(x)); const key = keys.length ? await pickKey(keys) : null; if (!key || !LEAD_KEY.test(key)) return; r = await run(e.bin, ["ticket", "lead-launch", key], cwd); }
    if (r.ok) { log(`lead restart: ${r.out.split("\n")[0]}`); vscode.window.showInformationMessage("ESSPI: the ticket lead restart was requested; its terminal opens in a moment."); }
    else { log(`lead restart refused: ${r.err.split("\n")[0]}`); vscode.window.showWarningMessage(`ESSPI: ${r.err.split("\n")[0].slice(0, 280)}`); }
    await scan();
  }

  async function scan() { let names = []; try { names = fs.readdirSync(inbox); } catch { return; } for (const n of names.sort()) await handle(n); }
  function ensureWatch() { if (watcher) return; try { if (fs.existsSync(inbox)) { watcher = fs.watch(inbox, { persistent: false }, () => { void scan(); }); watcher.on("error", () => { watcher = null; }); } } catch { watcher = null; } }

  return {
    scan, handle, restartLead,
    start() { ensureWatch(); void scan(); const si = d.setInterval || setInterval; timer = si(() => { ensureWatch(); void scan(); }, 3000); if (timer && timer.unref) timer.unref(); },
    stop() { try { watcher && watcher.close(); } catch { /* closed */ } watcher = null; const ci = d.clearInterval || clearInterval; if (timer) ci(timer); timer = null; },
  };
}

function activate(context) {
  const vscode = require("vscode");
  const fs = require("node:fs"), os = require("node:os"), { execFile } = require("node:child_process");
  const out = vscode.window.createOutputChannel("ESSPI Launcher");
  const home = process.env.ESSPI_STATE_HOME ? path.resolve(process.env.ESSPI_STATE_HOME) : path.join(os.homedir(), ".esspi-ai-dev");
  const launcher = createLauncher({ vscode, fs, execFile, home, log: (m) => out.appendLine(m), autoLaunch: () => vscode.workspace.getConfiguration("esspi").get("autoLaunch", true) });
  context.subscriptions.push(out, { dispose: () => launcher.stop() }, vscode.commands.registerCommand("esspi.launcher.scan", () => launcher.scan()), vscode.commands.registerCommand("esspi.launcher.restartLead", () => launcher.restartLead((keys) => vscode.window.showQuickPick(keys, { placeHolder: "Which ticket lead?" }))));
  launcher.start();
  // An activation heartbeat for the zero-model smoke test (scripts/smoke.mjs): proof that THIS extension, at this version, is running on this machine, without starting any Claude session.
  // It holds no secret and grants nothing: nothing in ESSPI reads it for a decision.
  const beat = () => { let version = "unknown"; try { version = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version; } catch { /* the version is informational */ } return writeHeartbeat(fs, home, version); };
  beat(); const hb = setInterval(beat, 30_000); if (hb && hb.unref) hb.unref(); context.subscriptions.push({ dispose: () => clearInterval(hb) });
}
/** Write <home>/launcher-heartbeat.json (owner-only, atomic). Best effort: a failure here never affects launching. */
function writeHeartbeat(fs, home, version) {
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = path.join(home, "launcher-heartbeat.json"), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, extension: "esspi-local.esspi-launcher", version, pid: process.pid, at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}
function deactivate() {}

module.exports = { activate, deactivate, createLauncher, specProblem, readEsspi, writeHeartbeat, POLICY_JSON };
