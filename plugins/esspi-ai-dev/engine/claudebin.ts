// Finding the `claude` executable and asking it (offline, no model) which launch options it knows. Beta.14, Phase 6.
//
// A leaf module on purpose: launch.ts and messaging.ts both need it, and neither may import the other's graph.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The `claude` executable the ENGINE finds (never one named by a request file): an absolute PATH entry or a standard install folder, a regular executable file. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = (env.PATH ?? "").split(":").filter((d) => d.startsWith("/"));
  const cands = [...dirs.map((d) => join(d, "claude")), join(homedir(), ".local", "bin", "claude"), join(homedir(), ".claude", "local", "claude"), "/usr/local/bin/claude", "/usr/bin/claude"];
  for (const c of cands) { try { const st = statSync(c); if (st.isFile() && (st.mode & 0o111) !== 0) return c; } catch { /* not here */ } }
  return null;
}

let supportOverride: boolean | null = null;
/** Tests only: pretend every `claude` does (true) or does not (false) know `--settings`; null restores the real question. */
export const setSettingsSupportOverride = (v: boolean | null): void => { supportOverride = v; };
const cache = new Map<string, boolean>();

/**
 * Does this `claude` accept `--settings <file-or-json>` (and the session id flags the launcher uses)? Asked of the executable itself with `--help`: a local, offline, model-free
 * call. The answer is cached per executable file (path, size, modification time), so a Claude Code update is noticed. Anything unclear is "no": a restriction that cannot be
 * applied is never assumed.
 */
export function supportsSettingsFlag(claudePath: string | null | undefined): boolean {
  if (supportOverride !== null) return supportOverride;
  if (!claudePath) return false;
  let key = claudePath;
  try { const st = statSync(claudePath); key = `${claudePath}:${st.size}:${st.mtimeMs}`; } catch { return false; }
  const hit = cache.get(key); if (hit !== undefined) return hit;
  let ok = false;
  try {
    const r = spawnSync(claudePath, ["--help"], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, NO_COLOR: "1" }, maxBuffer: 4 * 1024 * 1024 });
    ok = r.status === 0 && /(^|\s)--settings\b/m.test(r.stdout ?? "") && /(^|\s)--session-id\b/m.test(r.stdout ?? "");
  } catch { ok = false; }
  cache.set(key, ok);
  return ok;
}
