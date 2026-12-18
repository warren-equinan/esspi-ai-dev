// ESSPI Launcher 0.4.0: a THIN VS Code extension that opens the interactive Claude Code terminals of a collaborative ticket's workers, and, once the ticket is
// finished, closes exactly those terminals again. It makes no decisions.
//
// What it does, in full:
//   1. watches the machine-wide launch inbox (<ESSPI state home>/launch/inbox) for small request files the ESSPI engine wrote;
//   2. for a request that belongs to one of THIS window's workspace folders, runs the one FIXED command   esspi ticket launch-spec --request <id>   and lets the ENGINE validate everything
//      (nonce, approval, delegation, worktree, "is a session already running?") and answer with the exact command line;
//   3. checks that answer against a strict allow-list (below) and opens ONE terminal with it (createTerminal with shellPath/shellArgs; no sendText, no shell, no keystrokes);
//   4. tells the engine whether the terminal opened:   esspi ticket launch-report --request <id> --result ok|failed;
//   5. writes a small heartbeat file (version, process, the folders of this window) so ESSPI setup can tell "installed" from "running here".
// Since 0.3.0 there is no ticket-lead restart and no messaging policy: ticket members talk through Claude Code's own SendMessage / ListAgents, which neither ESSPI nor this extension touches.
// What it never does: read a command, a path to run, an environment or any text from the request file (only the request id and the repository folder are read, and both are validated);
// pass a permission flag, `--plugin-dir` or any option beyond `--session-id|--resume <uuid> --name <name> [--settings <the ONE fixed value {"isolatePeerMachines":true}>] <prompt>` (compared byte for byte
// with the constant below; it only makes Claude Code ask before a message leaves this machine); touch Git, approvals, state, or Claude's own files;
// make a network connection; or start a second session (the engine refuses that, and the request is single-use). It is disabled in untrusted workspaces.
//
// CLOSING (0.4.0, protocol close1). A request file C-<id>.json (the same inbox, the same two fields read) makes it run the one FIXED command   esspi ticket close-spec --request <id>,
// then (immediately before disposing anything) the FIXED command   esspi ticket close-check --request <id>,   and report with   esspi ticket close-report --request <id> --result closed|not-found|left-open.
// "closed" is reported only after VS Code CONFIRMED that the terminals ended. The engine has judged everything, twice (this ticket, its worker, its immutable launch and session ids,
// "nobody newer", "the session provably ended its turn"); this file adds its own, independent proof of OWNERSHIP before it touches a terminal: it closes a terminal only if THIS extension opened it for exactly
// that launch request (id, session id, name, folder) and, after a restart, only if the terminal's process id and name still match what was recorded then. It never closes a terminal it did not
// open (the ticket lead's, an independent team's, any manual one), never one whose proof is partial, and it uses VS Code's own terminal.dispose(): no process is killed by this code, no
// keystroke is sent. Anything it cannot prove is LEFT OPEN and said so. Setting esspi.autoClose (default on) switches closing off.
"use strict";
const path = require("node:path");

const REQUEST_FILE = /^([LC]-\d{8}-[0-9a-f]{8})\.json$/;
const LAUNCH_ID = /^L-\d{8}-[0-9a-f]{8}$/;
const CLOSE_ID = /^C-\d{8}-[0-9a-f]{8}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^ESSPI [A-Za-z0-9._-]{1,40} team \d{1,3}$/;
const TASK_ID = /T-\d{8}-[0-9a-f]{8}/;
const PROMPT = /^Begin your ESSPI ticket task (T-\d{8}-[0-9a-f]{8}): follow the worker brief ESSPI gave you at session start\.$/;
const MAX_REQUEST_BYTES = 4096;
/** The only settings value this launcher will pass: Claude Code's `isolatePeerMachines` switch, which makes a session ask before a message reaches ANOTHER machine. It can only add a prompt; it restricts nothing on this machine. */
const ISOLATE_JSON = '{"isolatePeerMachines":true}';

/** Why a spec answered by the engine is NOT acceptable, or null. The launcher does not trust even the engine's answer beyond this shape. */
function specProblem(spec, requestId, repoRoot, realpath) {
  if (!spec || typeof spec !== "object") return "no spec";
  if (spec.requestId !== requestId) return "spec is for another request";
  if (typeof spec.shellPath !== "string" || !path.isAbsolute(spec.shellPath) || path.basename(spec.shellPath) !== "claude") return "the program is not an absolute path to 'claude'";
  if (typeof spec.cwd !== "string" || !path.isAbsolute(spec.cwd)) return "the folder is not absolute";
  const cwd = path.resolve(realpath(spec.cwd)), root = path.resolve(realpath(repoRoot));          // resolve again: a `..` segment can never step outside the check
  if (!(cwd === root || cwd.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) return "the folder is outside the repository";
  if (spec.role === "lead") return "ticket-lead restarts no longer exist (the lead is your own session)";
  const a = spec.shellArgs;
  if (!Array.isArray(a) || (a.length !== 5 && a.length !== 7) || a.some((x) => typeof x !== "string")) return "the arguments are not the expected five (or seven, with the isolation setting)";
  if (a[0] !== "--session-id" && a[0] !== "--resume") return "the first argument is not --session-id or --resume";
  if (!UUID.test(a[1])) return "the session id is not a uuid";
  if (a[2] !== "--name" || !NAME.test(a[3]) || a[3] !== spec.name) return "the name is not the fixed pattern";
  if (a.length === 7 && (a[4] !== "--settings" || a[5] !== ISOLATE_JSON)) return "the only option allowed after the name is --settings with the fixed isolatePeerMachines value";
  const m = PROMPT.exec(a[a.length - 1]);
  if (!m || !TASK_ID.test(m[1]) || m[1] !== spec.taskId) return "the prompt is not the fixed prompt for this task";
  return null;
}

/** Why a close spec answered by the engine is NOT acceptable, or null. Same stance as specProblem: the shape is checked, not trusted. */
function closeSpecProblem(spec, requestId, repoRoot, realpath) {
  if (!spec || typeof spec !== "object") return "no spec";
  if (spec.requestId !== requestId) return "spec is for another request";
  if (typeof spec.taskId !== "string" || !/^T-\d{8}-[0-9a-f]{8}$/.test(spec.taskId)) return "the task id is not the fixed pattern";
  if (typeof spec.cwd !== "string" || !path.isAbsolute(spec.cwd)) return "the folder is not absolute";
  const cwd = path.resolve(realpath(spec.cwd)), root = path.resolve(realpath(repoRoot));
  if (!(cwd === root || cwd.startsWith(root.endsWith(path.sep) ? root : root + path.sep))) return "the folder is outside the repository";
  if (!Array.isArray(spec.targets) || spec.targets.length < 1 || spec.targets.length > 8) return "the targets are not one to eight launches";
  const seenLaunch = new Set();
  for (const t of spec.targets) {
    if (!t || typeof t !== "object") return "a target is not an object";
    if (typeof t.launchId !== "string" || !LAUNCH_ID.test(t.launchId)) return "a launch id is not the fixed pattern";
    if (seenLaunch.has(t.launchId)) return "a launch is named twice"; seenLaunch.add(t.launchId);
    if (typeof t.sessionId !== "string" || !UUID.test(t.sessionId)) return "a session id is not a uuid";
    if (typeof t.name !== "string" || !NAME.test(t.name)) return "a name is not the fixed pattern";
  }
  return null;
}

/** The record this extension keeps for a terminal it opened: owner-only, one small file per launch request. Proof that THIS extension opened THAT terminal for THAT launch. */
function terminalRecordFile(home, launchId) { return path.join(home, "launch", "terminals", `${launchId}.json`); }
function writeTerminalRecord(fs, home, rec) {
  try {
    const dir = path.join(home, "launch", "terminals"); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = terminalRecordFile(home, rec.launchId), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, ...rec }), { mode: 0o600 }); fs.renameSync(tmp, file); return true;
  } catch { return false; }
}
function readTerminalRecord(fs, home, launchId) {
  try { const p = terminalRecordFile(home, launchId); if (!ownFile(fs, p)) return null; const r = JSON.parse(fs.readFileSync(p, "utf8")); return r && r.launchId === launchId ? r : null; } catch { return null; }
}
function dropTerminalRecord(fs, home, launchId) { try { fs.unlinkSync(terminalRecordFile(home, launchId)); } catch { /* already gone */ } }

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
  const delay = (ms) => new Promise((r) => { const t = (d.setTimeout || setTimeout)(() => r(undefined), ms); if (t && t.unref) t.unref(); });
  const mine = new Map();                // launch request id -> { terminal, rec }: the terminals THIS process opened (a restart forgets it; the record files below survive)

  const run = (bin, args, cwd) => new Promise((resolve) => {
    execFile(bin, args, { cwd, timeout: 30000, maxBuffer: 256 * 1024, env: process.env }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || ""), err: String((stderr || (err && err.message)) || "").slice(0, 300) }));
  });
  const folders = () => (vscode.workspace.workspaceFolders || []).map((f) => realpath(f.uri.fsPath));
  const ours = (repoRoot) => { const r = realpath(repoRoot); if (path.dirname(r) === r) return false; /* never "/": every folder is inside it */ return folders().some((f) => f === r || f.startsWith(r.endsWith(path.sep) ? r : r + path.sep)); };

  async function handle(file) {
    const m = REQUEST_FILE.exec(file); if (!m) return;
    const id = m[1]; if (seen.has(id)) return;
    if (id[0] === "C") return handleClose(file, id);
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
      const rec = { launchId: id, taskId: spec.taskId, sessionId: spec.sessionId, name: spec.name, cwd: spec.cwd, repoRoot: req.repoRoot, at: new Date().toISOString() };
      mine.set(id, { terminal: term, rec });
      void Promise.race([Promise.resolve(term.processId), delay(5000)]).then((pid) => { writeTerminalRecord(fs, home, { ...rec, processId: Number.isInteger(pid) ? pid : null }); }, () => { writeTerminalRecord(fs, home, { ...rec, processId: null }); });
      log(`request ${id}: opened ${spec.name} (${spec.mode}, generation ${spec.generation})`);
      await run(e.bin, ["ticket", "launch-report", "--request", id, "--result", "ok"], req.repoRoot);
    } catch (err) {
      log(`request ${id}: the terminal could not be opened (${String(err && err.message).slice(0, 120)})`);
      await run(e.bin, ["ticket", "launch-report", "--request", id, "--result", "failed", "--reason", "terminal-failed"], req.repoRoot);
    }
  }

  const report = (e, id, repoRoot, result, reason) => run(e.bin, ["ticket", "close-report", "--request", id, "--result", result, ...(reason ? ["--reason", reason] : [])], repoRoot);
  const liveTerminals = () => Array.from(vscode.window.terminals || []).filter((t) => t && t.exitStatus === undefined);

  /** Find THE terminal this launch opened, with proof. Returns { terminal } | { gone: true } | { unproven: reason }. */
  async function terminalFor(t, spec) {
    const m = mine.get(t.launchId);
    if (m) {                                                                                                   // opened by this very process: identity of the object, plus the recorded facts
      if (m.rec.sessionId !== t.sessionId || m.rec.name !== t.name || m.rec.taskId !== spec.taskId || m.rec.cwd !== spec.cwd) return { unproven: "the recorded launch does not match the instruction" };
      return liveTerminals().includes(m.terminal) ? { terminal: m.terminal } : { gone: true };
    }
    const rec = readTerminalRecord(fs, home, t.launchId);                                                      // after a restart: only the record file, then process id + name (+ arguments when VS Code shows them)
    if (!rec) return liveTerminals().some((x) => x.name === t.name) ? { unproven: "a terminal with this name exists but this extension has no record of opening it" } : { gone: true };
    if (rec.sessionId !== t.sessionId || rec.name !== t.name || rec.taskId !== spec.taskId || rec.cwd !== spec.cwd) return { unproven: "the recorded launch does not match the instruction" };
    if (!Number.isInteger(rec.processId)) return liveTerminals().some((x) => x.name === t.name) ? { unproven: "the terminal's process id was never recorded" } : { gone: true };
    for (const x of liveTerminals()) {
      if (x.name !== rec.name) continue;
      let pid; try { pid = await Promise.race([Promise.resolve(x.processId), delay(3000)]); } catch { continue; }
      if (pid !== rec.processId) continue;
      const args = x.creationOptions && x.creationOptions.shellArgs;
      if (Array.isArray(args) && !args.includes(t.sessionId)) return { unproven: "the terminal's own arguments name another session" };
      return { terminal: x };
    }
    return liveTerminals().some((x) => x.name === t.name) ? { unproven: "a terminal with this name exists but its process id is not the recorded one" } : { gone: true };
  }

  async function handleClose(file, id) {
    let req; try { const p = path.join(inbox, file); if (!ownFile(fs, p) || fs.statSync(p).size > MAX_REQUEST_BYTES) return; req = JSON.parse(fs.readFileSync(p, "utf8")); } catch { return; }
    if (!req || req.requestId !== id || typeof req.repoRoot !== "string" || !path.isAbsolute(req.repoRoot)) return;
    if (!ours(req.repoRoot)) return;
    seen.add(id);
    const e = readEsspi(fs, home, realpath);
    if (e.error) { log(`close request ${id}: ${e.error}`); return; }
    if (!e.capabilities.includes("close1")) { log(`close request ${id}: the ESSPI engine does not offer close1; update the esspi-ai-dev plugin`); return; }
    if (d.autoClose && !d.autoClose()) { log(`close request ${id}: esspi.autoClose is off; the terminal stays open`); await report(e, id, req.repoRoot, "left-open", "disabled"); return; }
    const r = await run(e.bin, ["ticket", "close-spec", "--request", id], req.repoRoot);
    if (!r.ok) { log(`close request ${id}: the engine refused (${r.err.split("\n")[0]})`); return; }                       // the engine records its own refusal
    let spec; try { spec = JSON.parse(r.out); } catch { log(`close request ${id}: the engine's answer was not JSON`); await report(e, id, req.repoRoot, "left-open", "bad-spec"); return; }
    const bad = closeSpecProblem(spec, id, req.repoRoot, realpath);
    if (bad) { log(`close request ${id}: refused to close anything (${bad})`); await report(e, id, req.repoRoot, "left-open", "bad-spec"); return; }
    // Prove ownership of EVERY target first; close only if every terminal that exists is proven (one unproven terminal means none is touched).
    const found = []; let gone = 0;
    for (const t of spec.targets) {
      let f; try { f = await terminalFor(t, spec); } catch { f = { unproven: "the terminal could not be examined" }; }
      if (f.unproven) { log(`close request ${id}: left open (${f.unproven})`); await report(e, id, req.repoRoot, "left-open", "not-proven"); return; }
      if (f.gone) gone++; else found.push({ t, terminal: f.terminal });
    }
    if (!found.length) { for (const t of spec.targets) { mine.delete(t.launchId); dropTerminalRecord(fs, home, t.launchId); } log(`close request ${id}: no terminal of this launcher exists any more`); await report(e, id, req.repoRoot, "not-found"); return; }
    // IMMEDIATELY BEFORE DISPOSAL the engine is asked again (close-check): it repeats every check at this moment, so a request that sat waiting can never close a session that became active
    // since. Only its go-ahead (the same targets, nothing new) lets this code touch a terminal; the terminals are then re-identified once more, on this side, right before they are disposed.
    const c = await run(e.bin, ["ticket", "close-check", "--request", id], req.repoRoot);
    if (!c.ok) { log(`close request ${id}: the engine withdrew its instruction (${c.err.split("\n")[0]}); nothing was closed`); return; }   // the engine records its own refusal
    let go; try { go = JSON.parse(c.out); } catch { log(`close request ${id}: the engine's go-ahead was not JSON`); await report(e, id, req.repoRoot, "left-open", "bad-spec"); return; }
    if (closeSpecProblem(go, id, req.repoRoot, realpath) || JSON.stringify(go) !== JSON.stringify(spec)) { log(`close request ${id}: the go-ahead differs from the instruction; nothing was closed`); await report(e, id, req.repoRoot, "left-open", "bad-spec"); return; }
    const again = [];
    for (const f of found) {
      let g; try { g = await terminalFor(f.t, spec); } catch { g = { unproven: "the terminal could not be examined" }; }
      if (g.unproven || g.gone || g.terminal !== f.terminal) { log(`close request ${id}: left open (${g.unproven || "the terminal changed while the engine was being asked"})`); await report(e, id, req.repoRoot, "left-open", "not-proven"); return; }
      again.push(f);
    }
    try {
      for (const f of again) f.terminal.dispose();                                                              // a REQUEST to close: VS Code's own API, nothing else
      // Asking is not closing: the engine is told "closed" only once VS Code confirms that every terminal is really gone.
      const gone = async (f) => { for (let i = 0; i < 50; i++) { if (f.terminal.exitStatus !== undefined || !liveTerminals().includes(f.terminal)) return true; await delay(100); } return false; };
      const confirmed = await Promise.all(again.map(gone));
      if (!confirmed.every(Boolean)) { log(`close request ${id}: VS Code did not confirm that the terminal ended; it is left as it is`); await report(e, id, req.repoRoot, "left-open", "close-unconfirmed"); return; }
      for (const f of again) { mine.delete(f.t.launchId); dropTerminalRecord(fs, home, f.t.launchId); if (last === f.terminal) last = null; }
      log(`close request ${id}: closed ${again.length} terminal(s) of ${spec.targets[0].name} through VS Code (confirmed)`);
      await report(e, id, req.repoRoot, "closed");
    } catch (err) {
      log(`close request ${id}: a terminal could not be closed (${String(err && err.message).slice(0, 120)})`);
      await report(e, id, req.repoRoot, "left-open", "close-failed");
    }
  }

  if (vscode.window.onDidCloseTerminal) {                                                                       // a terminal that closed by itself (or by the developer) leaves nothing to keep
    try { vscode.window.onDidCloseTerminal((t) => { for (const [k, m] of mine) if (m.terminal === t) { mine.delete(k); dropTerminalRecord(fs, home, k); } }); } catch { /* optional */ }
  }

  async function scan() { let names = []; try { names = fs.readdirSync(inbox); } catch { return; } for (const n of names.sort()) await handle(n); }
  function ensureWatch() { if (watcher) return; try { if (fs.existsSync(inbox)) { watcher = fs.watch(inbox, { persistent: false }, () => { void scan(); }); watcher.on("error", () => { watcher = null; }); } } catch { watcher = null; } }

  return {
    scan, handle, mine,
    start() { ensureWatch(); void scan(); const si = d.setInterval || setInterval; timer = si(() => { ensureWatch(); void scan(); }, 3000); if (timer && timer.unref) timer.unref(); },
    stop() { try { watcher && watcher.close(); } catch { /* closed */ } watcher = null; const ci = d.clearInterval || clearInterval; if (timer) ci(timer); timer = null; },
  };
}

function activate(context) {
  const vscode = require("vscode");
  const fs = require("node:fs"), os = require("node:os"), { execFile } = require("node:child_process");
  const out = vscode.window.createOutputChannel("ESSPI Launcher");
  const home = process.env.ESSPI_STATE_HOME ? path.resolve(process.env.ESSPI_STATE_HOME) : path.join(os.homedir(), ".esspi-ai-dev");
  const launcher = createLauncher({ vscode, fs, execFile, home, log: (m) => out.appendLine(m), autoLaunch: () => vscode.workspace.getConfiguration("esspi").get("autoLaunch", true), autoClose: () => vscode.workspace.getConfiguration("esspi").get("autoClose", true) });
  context.subscriptions.push(out, { dispose: () => launcher.stop() }, vscode.commands.registerCommand("esspi.launcher.scan", () => launcher.scan()));
  launcher.start();
  // An activation heartbeat for the zero-model smoke test (scripts/smoke.mjs): proof that THIS extension, at this version, is running on this machine, without starting any Claude session.
  // It holds no secret and grants nothing: nothing in ESSPI reads it for a decision.
  const beat = () => { let version = "unknown"; try { version = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version; } catch { /* the version is informational */ } const workspaces = (vscode.workspace.workspaceFolders || []).map((f) => { try { return fs.realpathSync(f.uri.fsPath); } catch { return f.uri.fsPath; } }); return writeHeartbeat(fs, home, version, workspaces); };
  beat(); const hb = setInterval(beat, 30_000); if (hb && hb.unref) hb.unref(); context.subscriptions.push({ dispose: () => clearInterval(hb) });
}
/** Write <home>/launcher-heartbeat.json (owner-only, atomic): the version, this process and the folders of this window. Best effort: a failure here never affects launching. It grants nothing; ESSPI setup only reads it to say whether the launcher is running for a repository. */
function writeHeartbeat(fs, home, version, workspaces) {
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = path.join(home, "launcher-heartbeat.json"), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, extension: "esspi-local.esspi-launcher", version, capabilities: ["launch1", "close1"], pid: process.pid, workspaces: Array.isArray(workspaces) ? workspaces.filter((w) => typeof w === "string").slice(0, 20) : [], at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}
function deactivate() {}

module.exports = { activate, deactivate, createLauncher, specProblem, closeSpecProblem, readEsspi, writeHeartbeat, writeTerminalRecord, readTerminalRecord, ISOLATE_JSON };
