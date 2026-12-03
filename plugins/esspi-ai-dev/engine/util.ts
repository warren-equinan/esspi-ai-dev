// Small shared helpers: hashing, ids, process execution, credential redaction.
// Node built-ins only. Uses erasable TypeScript syntax so Node can run it directly.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
export const now = (): string => new Date().toISOString();
export const shortHash = (h: string): string => h.slice(0, 8);

export function newId(prefix: string): string {
  const d = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `${prefix}-${d}-${randomBytes(4).toString("hex")}`;
}

export function slugify(s: string): string {
  const slug = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || "task";
}

const TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|ATBB[A-Za-z0-9_=-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g;

/** Strip embedded credentials and token-shaped strings from any text before it is logged or shown. */
export function redact(text: string): string {
  return String(text)
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1<redacted>@")
    .replace(TOKEN_RE, "<redacted-token>")
    .replace(/(authorization:\s*)(bearer|basic|token)\s+\S+/gi, "$1$2 <redacted>");
}

export interface RunResult { code: number | null; out: string; err: string; timedOut: boolean }

/** Run a program without a shell. `err` is redacted; `out` is raw (callers redact before logging). */
export function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string; env?: Record<string, string> } = {}): RunResult {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 60_000,
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", ...opts.env,
      // ESSPI runs OUTSIDE the OS sandbox (excludedCommands). A project's git hooks live in files an agent can edit, so every git process ESSPI spawns runs with hooks
      // disabled: a hook must never execute unconfined. (Applies only to git processes started by ESSPI, not to the developer's own git use.)
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
    },
  });
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const err = r.error && !timedOut ? String(r.error.message) : (r.stderr ?? "");
  return { code: r.status, out: r.stdout ?? "", err: redact(err), timedOut };
}

export class EsspiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
