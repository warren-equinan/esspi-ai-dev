// Process discovery behind ONE interface, so the rest of the engine never contains operating-system specific code.
//
// Collaborative ticket mode must be able to answer two questions about the machine: "which Claude Code sessions are running here, and where?" and "which session
// is the one that started this hook?". Today one implementation answers them (Linux, through /proc, which covers WSL). On every other platform the answer is
// honestly "cannot establish": ticket mode reports a clear diagnostic and stays unavailable, and nothing else changes. Independent teams never call into this file.
//
//   Native Windows : no adapter yet. Ticket mode is unavailable, independent teams are unaffected. (A Windows adapter needs process listing through CIM/WMI or
//                    the Toolhelp API, and a different notion of start time; it is deliberately not written in this release.)
//   macOS          : no adapter yet (`ps -o lstart` could provide it). Same behaviour: unavailable, with this diagnostic.
//   Linux and WSL  : supported.
import { existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";

export interface SessionProbe { pid: number; cwd: string; startTime: string; cmd: string[]; /** The whole command line (bounded), so a session can be recognised by the id on it. Optional: older fakes and adapters may not provide it. */ argv?: string[]; /** The real executable of the process (Linux: the target of /proc/<pid>/exe). Optional: fakes and adapters that cannot read it leave it out. */ exe?: string }
export type ListResult = { ok: true; procs: SessionProbe[] } | { ok: false; why: string };
export type SessionLister = () => ListResult;
export type OwnerResult = { ok: true; session: SessionProbe } | { ok: false; why: string };

export interface Platform {
  /** Short name used in diagnostics and tests. */
  readonly id: string;
  /** Can this platform list sessions reliably enough for ticket mode? */
  readonly supported: boolean;
  /** One plain sentence for the developer when it is not (empty when supported). */
  diagnostic(): string;
  /** Every running Claude Code session on this machine that the current user may see. */
  listSessions: SessionLister;
  /** The Claude Code session that (transitively) started the process `pid`: the nearest ancestor that is a session. */
  owningSession(pid: number): OwnerResult;
  /** Is this exact process (pid AND start time) still running? Unknown is reported as such, never as "dead". */
  isAlive(pid: number, startTime: string): boolean | "unknown";
  /** The parent process id, when the platform can tell (Phase 9: used to see that a session was started BY another session, which is never a developer's own). */
  parentOf?(pid: number): number | null;
}

const base = (p: string): string => p.split("/").pop() ?? p;
/** Does this command line look like a Claude Code session? Shared by the adapters so they agree. */
export const looksLikeClaude = (cmd: string[]): boolean =>
  base(cmd[0] ?? "") === "claude" || /\/claude\/versions\/[^/]+$/.test(cmd[0] ?? "") || (/^node(js)?$/.test(base(cmd[0] ?? "")) && /(^|\/)claude(-code)?(\/cli\.js)?$/.test(cmd[1] ?? ""));

/**
 * Is this executable plausibly Claude Code's own? A process that merely CALLS itself `claude` (`exec -a claude sleep`, or a renamed copy of any program) is not a session:
 * its command line says claude, its executable does not. The real binary is `claude` itself, a versioned file under `.../claude/versions/<v>`, or `node` running Claude's
 * own script. An executable that sits in a world-writable scratch folder (/tmp, /var/tmp, /dev/shm) is never accepted: that is where an impersonator would put one.
 * HONEST SCOPE. This raises the cost of impersonating a session from renaming any process to planting a program with the right name outside scratch folders, as the same user.
 * Code that already runs as the same operating-system user can still do that; this is not a security boundary against it.
 */
export function exeLooksLikeClaude(exe: string | undefined, cmd: string[]): boolean {
  if (!exe) return false;
  const e = exe.replace(/ \(deleted\)$/, "");
  if (/^\/(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/.test(e)) return false;
  if (/\/claude\/versions\/[^/]+$/.test(e) || base(e) === "claude") return true;
  if (/^node(js)?$/.test(base(e))) return /(^|\/)claude(-code)?(\/cli\.js)?$/.test(cmd[1] ?? "");
  return false;
}
/** A command line that runs Claude Code non-interactively (`claude -p`, `--print`): no developer types into it. */
export const isPrintMode = (argv: string[] | undefined): boolean => (argv ?? []).some((a) => /^(-p|--print)$/.test(a));

// ------------------------------------------------------------------------------------------------------------------ Linux / WSL
function linuxProbe(pid: number): SessionProbe | null {
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const startTime = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
    let exe: string | undefined; try { exe = readlinkSync(`/proc/${pid}/exe`); } catch { /* a process of another user: its executable cannot be read, and it is not ours to judge */ }
    return { pid, cwd: readlinkSync(`/proc/${pid}/cwd`), startTime, cmd: cmd.slice(0, 3), argv: cmd.slice(0, 64).map((a) => a.slice(0, 200)), ...(exe ? { exe } : {}) };
  } catch { return null; }
}
/** A running process is a session only when its command line AND its executable say so (see exeLooksLikeClaude). */
const isSession = (p: SessionProbe): boolean => looksLikeClaude(p.cmd) && exeLooksLikeClaude(p.exe, p.cmd);
const linuxParent = (pid: number): number | null => {
  try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); const n = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]); return Number.isInteger(n) && n > 0 ? n : null; } catch { return null; }
};

export const linuxPlatform: Platform = {
  id: "linux-proc",
  supported: true,
  diagnostic: () => "",
  listSessions: () => {
    if (!existsSync("/proc/self/stat")) return { ok: false, why: "this system has no /proc, so running sessions cannot be listed" };
    let names: string[];
    try { names = readdirSync("/proc").filter((n) => /^\d+$/.test(n)); } catch (e) { return { ok: false, why: `/proc cannot be read (${(e as Error).message})` }; }
    const procs: SessionProbe[] = [];
    for (const n of names) {
      const p = linuxProbe(Number(n));
      if (p && isSession(p)) procs.push(p);                                   // a process that ended meanwhile, or belongs to someone else, is not ours to judge
    }
    return { ok: true, procs };
  },
  owningSession: (pid) => {
    let cur: number | null = pid;
    for (let hops = 0; cur && cur > 1 && hops < 32; hops++) {
      const p = linuxProbe(cur);
      if (p && isSession(p)) return { ok: true, session: p };
      cur = linuxParent(cur);
    }
    return { ok: false, why: "no Claude Code session was found among this process's ancestors" };
  },
  parentOf: (pid) => linuxParent(pid),
  isAlive: (pid, startTime) => { const p = linuxProbe(pid); if (!p) return existsSync(`/proc/${pid}`) ? "unknown" : false; return p.startTime === startTime; },
};

// ------------------------------------------------------------------------------------------------------------------ everything else
export function unsupportedPlatform(os: string): Platform {
  const why = `Collaborative ticket mode is not available on ${os} in this release: it needs to list running Claude Code sessions, and that is only implemented for Linux and WSL. Independent teams (/esspi-ai-dev:team) work as usual here.`;
  return {
    id: `unsupported-${os}`, supported: false, diagnostic: () => why,
    listSessions: () => ({ ok: false, why }), owningSession: () => ({ ok: false, why }), isAlive: () => "unknown",
  };
}

let override: Platform | null = null;
/** Tests install a fake; production never calls this. */
export const setPlatformOverride = (p: Platform | null): void => { override = p; };
export function currentPlatform(): Platform {
  if (override) return override;
  return process.platform === "linux" ? linuxPlatform : unsupportedPlatform(process.platform === "win32" ? "native Windows" : process.platform === "darwin" ? "macOS" : process.platform);
}
