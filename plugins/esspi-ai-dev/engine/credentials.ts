// Provider credentials (Bitbucket). Read-only for ESSPI: the DEVELOPER creates the credential file; ESSPI never creates, writes, refreshes or prints a credential.
//
// Where the secret lives
//   1. A credential file OUTSIDE every repository and outside ESSPI's state folder (Linux/macOS: ~/.config/esspi-ai-dev/credentials.json, Windows: %APPDATA%\esspi-ai-dev\credentials.json;
//      ESSPI_CREDENTIALS_FILE overrides the path). It is on the protected-path list, so agent Read/Glob/Grep and shell commands that name it are refused.
//   2. Optional fallback: environment variables ESSPI_BITBUCKET_EMAIL + ESSPI_BITBUCKET_API_TOKEN, or ESSPI_BITBUCKET_ACCESS_TOKEN. An environment variable is inherited by every
//      process the shell starts, so ESSPI removes these names from the environment of everything it starts for an agent (util.run, the headless conflict worker, dev servers) and the
//      shell guard refuses commands that print them. It cannot take them out of a Claude Code session that was already started with them set: prefer the file.
//
// File safety (fail closed)
//   Linux/macOS: the file must be a regular file (not a symlink), owned by the current user, with no group/other permission bits, in a folder that is not world-writable.
//   Windows: file modes do not exist, so ESSPI reads the ACL with `icacls` and refuses a file that Everyone / Users / Authenticated Users can access. If the ACL cannot be read it says so
//   (a warning, because refusing every Windows machine would be worse) and tells the developer how to lock the file down.
//
// What never leaves this module: the token. Callers get an opaque object whose Authorization header is built on demand, and every loaded secret is registered with redact().
import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { redact, registerSecret, run } from "./util.ts";

export type CredentialType = "user-api-token" | "repository-access-token";

export interface CredentialEntry { type: CredentialType; token: string; email?: string; apiBase?: string }
export interface CredentialFile { version: 1; credentials: Record<string, CredentialEntry> }

export interface ResolvedCredential {
  type: CredentialType;
  source: "file" | "env";
  /** Which entry matched (a host, workspace or repository key, or "environment"). Not a secret. */
  matchKey: string;
  /** Stable, non-secret identity of whoever the provider rate-limits (shared by every repository that uses this credential). */
  identity: string;
  /** Masked account label for messages ("a***@example.com" or "repository access token"). */
  label: string;
  /** Only honoured when it comes from the credential file, is https, or plain http to a loopback address (tests, a local proxy). Undefined = the provider's own API. */
  apiBase?: string;
  /** The Authorization header value. Built on demand; never stored, logged or put in a command line. */
  authorization(): string;
}

export type CredentialResult =
  | { ok: true; cred: ResolvedCredential; warnings: string[] }
  | { ok: false; reason: "missing" | "unsafe" | "invalid"; detail: string };

export function credentialsPath(): string {
  if (process.env.ESSPI_CREDENTIALS_FILE) return resolve(process.env.ESSPI_CREDENTIALS_FILE);
  if (process.platform === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "esspi-ai-dev", "credentials.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "esspi-ai-dev", "credentials.json");
}

export const maskEmail = (e: string): string => { const [u = "", d = ""] = e.split("@"); return `${u.slice(0, 1)}***@${d}`; };

// ---- file safety ---------------------------------------------------------------------------------------------------------------------------------------
export interface FileSafety { ok: boolean; problems: string[]; warnings: string[] }
/** Principals that must never have access to the credential file on Windows. */
const BROAD_PRINCIPALS = /(?:^|[\s\\])(?:Everyone|Users|Authenticated Users|BUILTIN\\Users|NT AUTHORITY\\Authenticated Users):\s*\(/im;
/** Pure: judge `icacls <file>` output. */
export function judgeIcacls(output: string): FileSafety {
  const problems: string[] = [];
  if (BROAD_PRINCIPALS.test(output)) problems.push("the Windows ACL lets Everyone, Users or Authenticated Users read this file");
  return { ok: problems.length === 0, problems, warnings: [] };
}
export function lockdownHelp(file: string): string {
  return process.platform === "win32"
    ? `PowerShell:  icacls "${file}" /inheritance:r /grant:r "$($env:USERNAME):(R,W)"`
    : `chmod 600 "${file}" && chmod 700 "${dirname(file)}"`;
}

export function assessFileSafety(file: string, platform: string = process.platform): FileSafety {
  const problems: string[] = []; const warnings: string[] = [];
  let st;
  try { st = lstatSync(file); } catch (e) { return { ok: false, problems: [`cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}`], warnings }; }
  if (st.isSymbolicLink()) return { ok: false, problems: ["the credential file is a symbolic link; ESSPI does not follow it"], warnings };
  if (!st.isFile()) return { ok: false, problems: ["the credential path is not a regular file"], warnings };
  if (st.size > 64 * 1024) return { ok: false, problems: ["the credential file is unexpectedly large"], warnings };
  if (platform === "win32") {
    const r = run("icacls", [file], { timeoutMs: 10_000 });
    if (r.code !== 0) warnings.push(`could not read the file's Windows ACL (icacls unavailable); make sure only your own account can read it. ${lockdownHelp(file)}`);
    else { const j = judgeIcacls(r.out); problems.push(...j.problems); }
  } else {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) problems.push("the credential file is owned by another user");
    if ((st.mode & 0o077) !== 0) problems.push(`the credential file is accessible to other users (mode ${(st.mode & 0o777).toString(8)})`);
    try {
      const d = statSync(dirname(file));
      if ((d.mode & 0o002) !== 0) problems.push("the folder holding the credential file is writable by everyone");
      else if ((d.mode & 0o020) !== 0) warnings.push("the folder holding the credential file is writable by its group");
    } catch { /* the file was readable a moment ago; the folder check is best effort */ }
  }
  if (problems.length) problems.push(`fix it yourself: ${lockdownHelp(file)}`);
  return { ok: problems.length === 0, problems, warnings };
}

// ---- parsing -------------------------------------------------------------------------------------------------------------------------------------------
const SAFE_TOKEN = /^[\x21-\x7e]{8,4096}$/;                                   // printable ASCII, no whitespace: a header value can never be split
const SAFE_EMAIL = /^[^\s:@]+@[^\s:@]+\.[^\s:@]+$/;

function loopback(u: URL): boolean { return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname); }
/** An apiBase is accepted only from the credential file: https, or http to loopback. Returns the normalised base (no trailing slash) or a problem. */
export function checkApiBase(raw: unknown): { ok: true; base: string } | { ok: false; why: string } {
  if (typeof raw !== "string") return { ok: false, why: "apiBase must be a string" };
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false, why: "apiBase is not a URL" }; }
  if (u.username || u.password) return { ok: false, why: "apiBase must not contain credentials" };
  if (u.search || u.hash) return { ok: false, why: "apiBase must not carry a query or fragment" };
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback(u))) return { ok: false, why: "apiBase must be https (plain http is accepted only for a loopback address)" };
  return { ok: true, base: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

export function parseCredentialFile(text: string): { ok: true; file: CredentialFile } | { ok: false; detail: string } {
  let j: unknown;
  try { j = JSON.parse(text); } catch { return { ok: false, detail: "the credential file is not valid JSON" }; }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return { ok: false, detail: "the credential file must be a JSON object" };
  const o = j as { version?: unknown; credentials?: unknown };
  if (o.version !== 1) return { ok: false, detail: 'the credential file needs "version": 1' };
  if (typeof o.credentials !== "object" || o.credentials === null || Array.isArray(o.credentials)) return { ok: false, detail: 'the credential file needs a "credentials" object' };
  const out: Record<string, CredentialEntry> = {};
  for (const [rawKey, v] of Object.entries(o.credentials as Record<string, unknown>)) {
    const key = rawKey.trim().toLowerCase().replace(/\/+$/, "");
    if (!/^[a-z0-9.-]+(?:\/[a-z0-9._-]+){0,2}$/.test(key)) return { ok: false, detail: `credential key "${rawKey.slice(0, 60)}" must look like "bitbucket.org", "bitbucket.org/workspace" or "bitbucket.org/workspace/repository"` };
    const e = v as Record<string, unknown> | null;
    if (!e || typeof e !== "object") return { ok: false, detail: `credential "${key}" must be an object` };
    if (e.type !== "user-api-token" && e.type !== "repository-access-token") return { ok: false, detail: `credential "${key}": type must be "user-api-token" or "repository-access-token"` };
    if (typeof e.token !== "string" || !SAFE_TOKEN.test(e.token)) return { ok: false, detail: `credential "${key}": the token is missing or not a single printable token` };
    const entry: CredentialEntry = { type: e.type, token: e.token };
    if (e.type === "user-api-token") {
      if (typeof e.email !== "string" || !SAFE_EMAIL.test(e.email)) return { ok: false, detail: `credential "${key}": a user API token needs the Atlassian account "email" it belongs to` };
      entry.email = e.email;
    } else if (e.email !== undefined) return { ok: false, detail: `credential "${key}": a repository access token takes no email` };
    if (e.apiBase !== undefined) { const b = checkApiBase(e.apiBase); if (!b.ok) return { ok: false, detail: `credential "${key}": ${b.why}` }; entry.apiBase = b.base; }
    out[key] = entry;
  }
  return { ok: true, file: { version: 1, credentials: out } };
}

function build(entry: CredentialEntry, source: "file" | "env", matchKey: string): ResolvedCredential {
  const basic = entry.type === "user-api-token" ? Buffer.from(`${entry.email}:${entry.token}`).toString("base64") : "";
  registerSecret(entry.token); if (basic) registerSecret(basic);
  const header = entry.type === "user-api-token" ? `Basic ${basic}` : `Bearer ${entry.token}`;
  return {
    type: entry.type, source, matchKey,
    identity: entry.type === "user-api-token" ? `user:${entry.email!.toLowerCase()}` : `token:${matchKey}`,
    label: entry.type === "user-api-token" ? `user API token (${maskEmail(entry.email!)})` : "repository access token",
    apiBase: entry.apiBase, authorization: () => header,
  };
}

/** Most specific entry wins: host/workspace/repository, then host/workspace, then host. */
export function pickEntry(file: CredentialFile, host: string, owner: string, repo: string): { key: string; entry: CredentialEntry } | null {
  const h = host.toLowerCase(), o = owner.toLowerCase(), r = repo.toLowerCase();
  for (const key of [`${h}/${o}/${r}`, `${h}/${o}`, h]) { const entry = file.credentials[key]; if (entry) return { key, entry }; }
  return null;
}

export function credentialHelp(host: string, owner: string, repo: string): string[] {
  const file = credentialsPath();
  return [
    `No Bitbucket credential is configured for ${host}/${owner}/${repo}. ESSPI never creates credentials; create one yourself (least privilege):`,
    "  Repository access token (only if your plan offers it; not verified on a free plan; Bitbucket > repository > Repository settings > Access tokens): permissions Repositories: Read, Pull requests: Read + Write.",
    "  OR a scoped API token (the kind tested live; Atlassian account > Security > API tokens, 'Create API token with scopes', app Bitbucket): scopes read:repository:bitbucket, read:pullrequest:bitbucket, write:pullrequest:bitbucket (the minimum set was not isolated in testing).",
    `Then put it in ${file} (create the folder and file yourself, lock it down, ESSPI refuses a file other users can read):`,
    `  { "version": 1, "credentials": { "${host}/${owner}/${repo}": { "type": "repository-access-token", "token": "<paste>" } } }`,
    `  or { "version": 1, "credentials": { "${host}": { "type": "user-api-token", "email": "<your Atlassian account email>", "token": "<paste>" } } }`,
    `  lock it down:  ${lockdownHelp(file)}`,
    "Never paste a token into the chat, a command line or a repository file. Git pushes use your own SSH key or Git credential helper, which is separate from this API credential.",
  ];
}

export function resolveCredential(host: string, owner: string, repo: string): CredentialResult {
  const file = credentialsPath();
  let exists = true;
  try { lstatSync(file); } catch { exists = false; }
  if (exists) {
    const safety = assessFileSafety(file);
    if (!safety.ok) return { ok: false, reason: "unsafe", detail: `Refusing to use ${file}: ${safety.problems.join("; ")}.` };
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch (e) { return { ok: false, reason: "invalid", detail: `Cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? "error"}.` }; }
    const parsed = parseCredentialFile(text);
    if (!parsed.ok) return { ok: false, reason: "invalid", detail: `${file}: ${redact(parsed.detail)}.` };
    for (const e of Object.values(parsed.file.credentials)) { registerSecret(e.token); }
    const hit = pickEntry(parsed.file, host, owner, repo);
    if (hit) return { ok: true, cred: build(hit.entry, "file", hit.key), warnings: safety.warnings };
    // a file without a matching entry falls through to the environment fallback below, then to "missing"
  }
  const t = process.env.ESSPI_BITBUCKET_ACCESS_TOKEN;
  if (t) {
    if (!SAFE_TOKEN.test(t)) return { ok: false, reason: "invalid", detail: "ESSPI_BITBUCKET_ACCESS_TOKEN is not a single printable token." };
    return { ok: true, cred: build({ type: "repository-access-token", token: t }, "env", "environment"), warnings: ["the credential comes from an environment variable, which other processes started from this shell can read; prefer the credential file"] };
  }
  const em = process.env.ESSPI_BITBUCKET_EMAIL, tk = process.env.ESSPI_BITBUCKET_API_TOKEN;
  if (em && tk) {
    if (!SAFE_TOKEN.test(tk) || !SAFE_EMAIL.test(em)) return { ok: false, reason: "invalid", detail: "ESSPI_BITBUCKET_EMAIL / ESSPI_BITBUCKET_API_TOKEN are not a valid email and a single printable token." };
    return { ok: true, cred: build({ type: "user-api-token", token: tk, email: em }, "env", "environment"), warnings: ["the credential comes from environment variables, which other processes started from this shell can read; prefer the credential file"] };
  }
  return { ok: false, reason: "missing", detail: credentialHelp(host, owner, repo).join("\n") };
}
