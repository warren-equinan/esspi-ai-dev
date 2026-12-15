// Git-hosting providers behind one small interface, so the coordinator never talks to a host directly.
//
// Supported: GitHub (through the official `gh` CLI; ESSPI never sees or stores that token) and Bitbucket Cloud (REST API, bitbucket.ts; the credential comes from a developer-created
// protected file, credentials.ts). Bitbucket Data Center is RECOGNISED (so it is never mistaken for something else) but not implemented: its REST API differs from Cloud's in every
// path, field and authentication detail, and it could not be verified. Any other host is "unknown": local work, worktrees, approvals and verification still run, and every remote
// operation is blocked with a clear message. To add a provider, implement `Provider` and register it in `providerFor`; nothing else needs to change.
//
// There is deliberately NO merge, decline, approve or edit method on this interface, and the HTTP layer would refuse such a request anyway (httpallow.ts): ESSPI never merges.
import type { PrRecord } from "./types.ts";
import { bitbucketCloud } from "./bitbucket.ts";
import { redact, run } from "./util.ts";

export interface RepoRef { host: string; owner: string; repo: string; /** Set when the URL shape alone identifies the provider (Data Center's /scm/KEY/repo.git). */ hint?: ProviderId }
export type ProviderId = "github" | "bitbucket-cloud" | "bitbucket-dc" | "unknown";
export type SupportedProviderId = "github" | "bitbucket-cloud";
export const PROVIDER_IDS: readonly ProviderId[] = ["github", "bitbucket-cloud", "bitbucket-dc", "unknown"];
/** Why a GitHub request failed, so the monitor can back off the right way: a rate limit waits longer than a network blip, and neither is ever reported as "clean". */
export type FailureKind = "rate-limit" | "network" | "auth" | "error";
export interface ProviderResult<T = Record<string, never>> { ok: boolean; detail: string; data?: T; kind?: FailureKind; /** The provider said how long to wait (Retry-After). */ retryAfterSeconds?: number }

export interface Provider {
  id: SupportedProviderId;
  label: string;
  /** How people call it in messages: "GitHub", "Bitbucket". */
  noun: string;
  /** Where this provider's CI configuration lives, for setup messages. */
  ciHint: string;
  tooling(): ProviderResult<{ version: string }>;
  authStatus(host: string, ref?: RepoRef): ProviderResult<{ account?: string }>;
  validateRepo(ref: RepoRef): ProviderResult<{ nameWithOwner: string; defaultBranch: string; viewerPermission: string }>;
  getPr(ref: RepoRef, number: number): ProviderResult<PrRecord>;
  findPrByBranch(ref: RepoRef, branch: string): ProviderResult<PrRecord | null>;
  createPr(ref: RepoRef, args: { head: string; base: string; title: string; body: string }): ProviderResult<{ number: number; url: string }>;
  /** Post ONE comment on an existing PR, identified by a hidden marker: when a comment with the marker is already there nothing is posted (idempotent across retries and recovery). */
  commentPr?(ref: RepoRef, number: number, body: string, marker: string): ProviderResult<{ posted: boolean }>;
  /** Optional batch read: ONE request for all the tracked pull requests. Numbers missing from `prs` were not in the answer and need a single getPr. The records carry no `ci` (read it with getCi). */
  getPrs?(ref: RepoRef, numbers: number[]): ProviderResult<{ prs: Record<number, PrRecord> }>;
  /** Optional separate CI read. When a provider has it, getPr/getPrs leave `ci` out and the monitor decides when CI needs re-reading. */
  getCi?(ref: RepoRef, number: number, headSha?: string): ProviderResult<{ ci: NonNullable<PrRecord["ci"]> }>;
  /** Identity of the rate-limited account for the shared request budget; null when this provider has no API budget (GitHub through gh). */
  budgetKey?(ref: RepoRef): string | null;
}

/** Classify the text of a failed `gh` call. Pure. */
export function classifyGhFailure(text: string, timedOut = false): FailureKind {
  if (timedOut) return "network";
  if (/rate limit|secondary rate|abuse detection|HTTP 429|retry[- ]after/i.test(text)) return "rate-limit";
  if (/HTTP 40[13]|bad credentials|authentication|auth login|requires authentication|not logged in/i.test(text)) return /rate limit/i.test(text) ? "rate-limit" : "auth";
  if (/could not resolve host|no such host|connection (refused|reset|timed out)|timed? ?out|network is unreachable|temporary failure|dial tcp|\bEOF\b|TLS|HTTP 5\d\d|bad gateway|service unavailable|gateway time-?out/i.test(text)) return "network";
  return "error";
}

const HOST_ALIASES: Record<string, string> = { "ssh.bitbucket.org": "bitbucket.org", "altssh.bitbucket.org": "bitbucket.org", "ssh.github.com": "github.com" };      // Bitbucket moved SSH from bitbucket.org to ssh.bitbucket.org (found in the live test); the API host is unchanged

/** Parse https, ssh (scp-like) and ssh:// remote URLs. Credentials are discarded; well-known SSH-over-443 host names map to the real host. Bitbucket Data Center's /scm/KEY/repo.git is flagged. */
export function parseRemote(url: string): RepoRef | null {
  const u = url.trim();
  const ref = (host: string, owner: string, repo: string, hint?: ProviderId): RepoRef => { const h = host.toLowerCase(); return { host: HOST_ALIASES[h] ?? h, owner, repo, ...(hint ? { hint } : {}) }; };
  const dc = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(?:.+\/)?scm\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (dc) return ref(dc[1]!, dc[2]!, dc[3]!, "bitbucket-dc");
  let m = /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) m = /^(?:[^@/]+@)?([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(u);
  return m ? ref(m[1]!, m[2]!, m[3]!) : null;
}

export interface DetectConfig { provider?: unknown; providerHosts?: unknown; githubHosts?: unknown }
export interface Detection { id: ProviderId; how: "config-host" | "config" | "github-hosts" | "known-host" | "url-shape" | "none"; note?: string }
const asId = (v: unknown): ProviderId | null => (typeof v === "string" && (PROVIDER_IDS as readonly string[]).includes(v) && v !== "unknown" ? (v as ProviderId) : null);

/**
 * Which provider hosts this remote? Explicit configuration always wins over a guess:
 *   1. config.providerHosts["<host>"]  (a company host or an SSH alias)      2. config.provider (every host)      3. config.githubHosts (Beta.11 setting, kept)
 *   4. the well-known public hosts github.com / bitbucket.org                5. the URL shape (Data Center's /scm/KEY/repo.git)
 * Anything else is "unknown" and never guessed, with a note that says what to do. A host that merely LOOKS like Bitbucket is reported as ambiguous, not accepted.
 */
export function detectProvider(ref: RepoRef | null, cfg: DetectConfig = {}): Detection {
  if (!ref) return { id: "unknown", how: "none", note: "the remote is not a hosted repository URL" };
  const host = ref.host.toLowerCase();
  const map = cfg.providerHosts && typeof cfg.providerHosts === "object" && !Array.isArray(cfg.providerHosts) ? (cfg.providerHosts as Record<string, unknown>) : {};
  for (const [k, v] of Object.entries(map)) if (k.toLowerCase() === host) {
    const id = asId(v);
    return id ? { id, how: "config-host" } : { id: "unknown", how: "none", note: `config providerHosts["${k}"] is not one of github, bitbucket-cloud, bitbucket-dc` };
  }
  if (cfg.provider !== undefined) {
    const id = asId(cfg.provider);
    return id ? { id, how: "config" } : { id: "unknown", how: "none", note: 'config "provider" is not one of github, bitbucket-cloud, bitbucket-dc' };
  }
  const gh = Array.isArray(cfg.githubHosts) ? cfg.githubHosts.map((x) => String(x).toLowerCase()) : [];
  if (host === "github.com" || gh.includes(host)) return { id: "github", how: host === "github.com" ? "known-host" : "github-hosts" };
  if (host === "bitbucket.org") return { id: "bitbucket-cloud", how: "known-host" };
  if (ref.hint === "bitbucket-dc") return { id: "bitbucket-dc", how: "url-shape", note: "the /scm/<KEY>/<repo>.git URL shape is Bitbucket Data Center's" };
  if (/bitbucket/i.test(host)) return { id: "unknown", how: "none", note: `${host} looks like Bitbucket but ESSPI cannot tell Cloud from Data Center (or an SSH alias) by name` };
  return { id: "unknown", how: "none" };
}

/** Beta.11 signature, kept for callers that only know a host name. */
export function providerIdFor(host: string, extraGithubHosts: string[] = [], cfg: DetectConfig = {}): ProviderId {
  return detectProvider({ host, owner: "", repo: "" }, { ...cfg, githubHosts: [...extraGithubHosts, ...(Array.isArray(cfg.githubHosts) ? cfg.githubHosts : [])] }).id;
}

/** What to tell the developer when a remote operation is blocked because the provider is not supported. Never suggests a guess. */
export function unsupportedMessage(id: ProviderId, host: string | undefined, note?: string, configFile?: string): string {
  const h = host ?? "(unknown host)";
  if (id === "bitbucket-dc") return `${h} is Bitbucket Data Center. It is recognised but not supported in this release (GitHub and Bitbucket Cloud are); remote publishing is blocked for this repository. Local work, worktrees, approvals and verification are unaffected.`;
  const where = configFile ? ` in ${configFile}` : " in ESSPI's per-repository config";
  return `${h} is not a supported Git host (GitHub and Bitbucket Cloud are)${note ? `: ${note}` : ""}. If it is one of them behind a company host or an SSH alias, say so explicitly${where}, for example {"providerHosts": {"${h}": "bitbucket-cloud"}}; ESSPI never guesses. Local work, worktrees, approvals and verification are unaffected; remote publishing is blocked.`;
}

const ghBin = (): string => process.env.ESSPI_GH_BIN || "gh";
const slug = (r: RepoRef): string => `${r.host}/${r.owner}/${r.repo}`;

function ciFromRollup(rollup: unknown): PrRecord["ci"] {
  if (!Array.isArray(rollup) || rollup.length === 0) return "UNKNOWN"; // no checks reported is not "passing"
  let pending = false;
  for (const c of rollup as Array<Record<string, string>>) {
    const concl = (c.conclusion ?? "").toUpperCase();
    const status = (c.status ?? "").toUpperCase();
    const state = (c.state ?? "").toUpperCase();
    if (["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(concl) || ["FAILURE", "ERROR"].includes(state)) return "FAILING";
    if ((status && status !== "COMPLETED") || state === "PENDING" || state === "EXPECTED") pending = true;
  }
  return pending ? "PENDING" : "PASSING";
}

function normalizePr(j: Record<string, unknown>): PrRecord {
  const merged = Boolean(j.mergedAt);
  const state = merged ? "MERGED" : (String(j.state ?? "UNKNOWN").toUpperCase() as PrRecord["state"]);
  const mc = j.mergeCommit as { oid?: string } | null | undefined;
  return {
    number: typeof j.number === "number" ? j.number : undefined,
    url: typeof j.url === "string" ? j.url : undefined,
    state: ["OPEN", "CLOSED", "MERGED"].includes(String(state)) ? state : "UNKNOWN",
    mergedAt: (j.mergedAt as string | null) ?? null,
    mergeCommit: mc?.oid ?? null,
    headSha: j.headRefOid as string | undefined,
    baseRef: j.baseRefName as string | undefined,
    ci: ciFromRollup(j.statusCheckRollup),
    reviewDecision: (j.reviewDecision as string | null) ?? null,
    mergeable: String(j.mergeable ?? "UNKNOWN"),
  };
}

const PR_FIELDS = "number,url,state,mergedAt,mergeCommit,baseRefName,headRefOid,mergeable,reviewDecision,statusCheckRollup";

export const github: Provider = {
  id: "github",
  label: "GitHub (gh CLI)",
  noun: "GitHub",
  ciHint: ".github/workflows/*.yml",
  tooling() {
    const r = run(ghBin(), ["--version"], { timeoutMs: 15_000 });
    if (r.code !== 0) return { ok: false, detail: "GitHub CLI (gh) not found. Ask your developer to approve installing it from https://cli.github.com." };
    return { ok: true, detail: r.out.split("\n")[0]!.trim(), data: { version: r.out.split("\n")[0]!.trim() } };
  },
  authStatus(host) {
    const r = run(ghBin(), ["auth", "status", "--hostname", host], { timeoutMs: 20_000 });
    const text = redact(r.out + "\n" + r.err);
    if (r.code !== 0) {
      return { ok: false, detail: `Not authenticated to ${host}. Run this yourself in a terminal: gh auth login --hostname ${host} --web` };
    }
    const acct = /Logged in to \S+ (?:account|as) (\S+)/.exec(text)?.[1];
    return { ok: true, detail: `Authenticated to ${host}${acct ? ` as ${acct}` : ""}`, data: { account: acct } };
  },
  validateRepo(ref) {
    const r = run(ghBin(), ["repo", "view", slug(ref), "--json", "nameWithOwner,defaultBranchRef,viewerPermission"], { timeoutMs: 30_000 });
    if (r.code !== 0) return { ok: false, detail: `Cannot read ${slug(ref)}: ${r.err.trim().split("\n")[0] ?? "unknown error"}` };
    try {
      const j = JSON.parse(r.out) as { nameWithOwner: string; defaultBranchRef?: { name: string }; viewerPermission: string };
      return {
        ok: true,
        detail: `Repository readable. Permission: ${j.viewerPermission}. (Permission metadata does not prove every write is allowed.)`,
        data: { nameWithOwner: j.nameWithOwner, defaultBranch: j.defaultBranchRef?.name ?? "", viewerPermission: j.viewerPermission },
      };
    } catch {
      return { ok: false, detail: "Unexpected output from gh repo view." };
    }
  },
  getPr(ref, number) {
    const r = run(ghBin(), ["pr", "view", String(number), "--repo", slug(ref), "--json", PR_FIELDS], { timeoutMs: 30_000 });
    if (r.code !== 0) return { ok: false, kind: classifyGhFailure(r.err, r.timedOut), detail: `PR status unknown: ${r.err.trim().split("\n")[0] ?? "gh failed"}` };
    try {
      return { ok: true, detail: "ok", data: normalizePr(JSON.parse(r.out) as Record<string, unknown>) };
    } catch {
      return { ok: false, detail: "PR status unknown: unparsable gh output" };
    }
  },
  findPrByBranch(ref, branch) {
    const r = run(ghBin(), ["pr", "list", "--repo", slug(ref), "--head", branch, "--state", "all", "--json", PR_FIELDS, "--limit", "1"], { timeoutMs: 30_000 });
    if (r.code !== 0) return { ok: false, kind: classifyGhFailure(r.err, r.timedOut), detail: `PR lookup failed: ${r.err.trim().split("\n")[0] ?? "gh failed"}` };
    try {
      const arr = JSON.parse(r.out) as Array<Record<string, unknown>>;
      return { ok: true, detail: "ok", data: arr[0] ? normalizePr(arr[0]) : null };
    } catch {
      return { ok: false, detail: "PR lookup failed: unparsable gh output" };
    }
  },
  createPr(ref, a) {
    const r = run(ghBin(), ["pr", "create", "--repo", slug(ref), "--head", a.head, "--base", a.base, "--title", a.title, "--body", a.body], { timeoutMs: 60_000 });
    if (r.code !== 0) return { ok: false, detail: `PR creation failed: ${r.err.trim().split("\n")[0] ?? "gh failed"}` };
    const url = /https?:\/\/\S+\/pull\/(\d+)/.exec(r.out);
    if (!url) return { ok: false, detail: "PR may have been created but its URL could not be read; check GitHub before retrying." };
    return { ok: true, detail: "created", data: { number: Number(url[1]), url: url[0] } };
  },
  commentPr(ref, number, body, marker) {
    const l = run(ghBin(), ["pr", "view", String(number), "--repo", slug(ref), "--json", "comments"], { timeoutMs: 30_000 });
    if (l.code !== 0) return { ok: false, kind: classifyGhFailure(l.err, l.timedOut), detail: `PR comments unreadable: ${l.err.trim().split("\n")[0] ?? "gh failed"}` };
    try {
      const j = JSON.parse(l.out) as { comments?: Array<{ body?: string }> };
      if ((j.comments ?? []).some((c) => String(c.body ?? "").includes(marker))) return { ok: true, detail: "already posted", data: { posted: false } };
    } catch { return { ok: false, kind: "error", detail: "PR comments unreadable: unparsable gh output" }; }
    const r = run(ghBin(), ["pr", "comment", String(number), "--repo", slug(ref), "--body", `${body}\n\n${marker}`], { timeoutMs: 30_000 });
    if (r.code !== 0) return { ok: false, kind: classifyGhFailure(r.err, r.timedOut), detail: `PR comment failed: ${r.err.trim().split("\n")[0] ?? "gh failed"}` };
    return { ok: true, detail: "posted", data: { posted: true } };
  },
};

export function providerFor(id: string): Provider | null {
  return id === "github" ? github : id === "bitbucket-cloud" ? bitbucketCloud : null;
}

/** "GitHub", "Bitbucket", or a neutral phrase for an unsupported host. */
export const nounFor = (id: string | undefined): string => (id === "github" ? "GitHub" : id === "bitbucket-cloud" || id === "bitbucket-dc" ? "Bitbucket" : "the Git host");
