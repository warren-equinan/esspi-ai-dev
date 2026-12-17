// Small shared helpers: hashing, ids, process execution, credential redaction.
// Node built-ins only. Uses erasable TypeScript syntax so Node can run it directly.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

export const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
export const now = (): string => new Date().toISOString();
export const shortHash = (h: string): string => h.slice(0, 8);
/** Two commit ids name the same commit when one is a prefix of the other (Bitbucket abbreviates SHAs to 12 characters in pull request answers). Needs at least 7 characters each. */
export const sameSha = (a?: string | null, b?: string | null): boolean => !!a && !!b && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

export function newId(prefix: string): string {
  const d = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  return `${prefix}-${d}-${randomBytes(4).toString("hex")}`;
}

export function slugify(s: string): string {
  const slug = s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return slug || "task";
}

// Token shapes: GitHub (ghp_/gho_/..., github_pat_), Atlassian/Bitbucket (ATBB app/repository tokens, ATATT user API tokens, ATCTT/ATTAT access tokens), Slack.
const TOKEN_RE = /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AT(?:BB|ATT|CTT|TAT)[A-Za-z0-9_=+\/.-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g;

/** Exact secret values that are loaded at run time (a Bitbucket token, its Basic header form). A secret registered here is removed from every string redact() sees, whatever its shape. Memory only; never persisted. */
const secrets = new Set<string>();
export function registerSecret(value: string | undefined | null): void {
  const v = String(value ?? "");
  if (v.length >= 8) secrets.add(v);
}
export const forgetSecrets = (): void => { secrets.clear(); };

/** Strip embedded credentials and token-shaped strings from any text before it is logged or shown. */
export function redact(text: string): string {
  let out = String(text)
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1<redacted>@")
    .replace(TOKEN_RE, "<redacted-token>")
    .replace(/(authorization:\s*)(bearer|basic|token)\s+\S+/gi, "$1$2 <redacted>");
  for (const s of secrets) if (out.includes(s)) out = out.split(s).join("<redacted-secret>");
  return out;
}

/** Environment variables that may carry a provider credential (the optional fallback to the credential file). They are never handed to any process ESSPI starts for an agent: `claude -p` workers, dev servers, git, gh. */
export const CREDENTIAL_ENV = ["ESSPI_BITBUCKET_EMAIL", "ESSPI_BITBUCKET_API_TOKEN", "ESSPI_BITBUCKET_ACCESS_TOKEN"] as const;
export function scrubCredentialEnv<T extends Record<string, string | undefined>>(env: T): T {
  const out = { ...env } as Record<string, string | undefined>;
  for (const n of CREDENTIAL_ENV) delete out[n];
  return out as T;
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
      ...scrubCredentialEnv(process.env), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", ...opts.env,
      // A project's git hooks live in files an agent can edit, so every git process ESSPI spawns runs with hooks
      // disabled: agent-authored hook code must never run during ESSPI's merge, push or sync. (Applies only to git processes started by ESSPI, not to the developer's own git use.)
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null",
      // refs/replace/* is writable by any session that can run git: a replacement object would change what every diff, rev-list and merge-base of the engine sees. Never honoured.
      GIT_NO_REPLACE_OBJECTS: "1",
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
