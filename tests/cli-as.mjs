// Runs the real `esspi` command (cli.ts main) as its own process, as a ticket member's Claude Code session would: the operating-system process tree is the one thing a test
// process cannot have, so this harness installs the engine's own test seam (a fake platform that says "the session that started me runs in <session folder>") and registers that
// session, exactly as the plugin's SessionStart hook does. Everything else (state on disk, locks, Git, the verbs) is the real thing and is shared with other processes.
//   node tests/cli-as.mjs <session folder | -> <esspi arguments...>        ("-": no Claude Code session at all, a plain terminal)
import { main } from "../plugins/esspi-ai-dev/engine/cli.ts";
import { openStore } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { setPlatformOverride } from "../plugins/esspi-ai-dev/engine/platform.ts";
import { registerSession } from "../plugins/esspi-ai-dev/engine/sessions.ts";
const [sessionCwd, ...args] = process.argv.slice(2);
if (sessionCwd && sessionCwd !== "-") {
  const me = { pid: 9001, cwd: sessionCwd, startTime: "1", cmd: ["claude"], argv: ["claude"] };
  const platform = { id: "fake", supported: true, diagnostic: () => "", listSessions: () => ({ ok: true, procs: [me] }), owningSession: () => ({ ok: true, session: me }), isAlive: () => true };
  setPlatformOverride(platform);
  try { registerSession(openStore(sessionCwd), { platform }); } catch { /* no state yet */ }
}
process.exitCode = main(args);
