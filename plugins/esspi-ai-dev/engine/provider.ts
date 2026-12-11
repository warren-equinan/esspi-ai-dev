// Git-hosting providers behind one small interface, so the coordinator never talks to GitHub directly.
//
// Only GitHub is supported (through the official `gh` CLI; the plugin never sees or stores tokens).
// Any other host is detected as "unknown": local work, worktrees, approvals and verification still run,
// and every remote operation is blocked with a clear message. To add a provider later, implement
// `Provider` and register it in `providerFor`; nothing else needs to change.
import type { PrRecord } from "./types.ts";
import { redact, run } from "./util.ts";

export interface RepoRef { host: string; owner: string; repo: string }
/** Why a GitHub request failed, so the monitor can back off the right way: a rate limit waits longer than a network blip, and neither is ever reported as "clean". */
export type FailureKind = "rate-limit" | "network" | "auth" | "error";
export interface ProviderResult<T = Record<string, never>> { ok: boolean; detail: string; data?: T; kind?: FailureKind }

export interface Provider {
  id: "github";
  label: string;
  tooling(): ProviderResult<{ version: string }>;
  authStatus(host: string): ProviderResult<{ account?: string }>;
  validateRepo(ref: RepoRef): ProviderResult<{ nameWithOwner: string; defaultBranch: string; viewerPermission: string }>;
  getPr(ref: RepoRef, number: number): ProviderResult<PrRecord>;
  findPrByBranch(ref: RepoRef, branch: string): ProviderResult<PrRecord | null>;
  createPr(ref: RepoRef, args: { head: string; base: string; title: string; body: string }): ProviderResult<{ number: number; url: string }>;
  /** Post ONE comment on an existing PR, identified by a hidden marker: when a comment with the marker is already there nothing is posted (idempotent across retries and recovery). */
  commentPr?(ref: RepoRef, number: number, body: string, marker: string): ProviderResult<{ posted: boolean }>;
}

/** Classify the text of a failed `gh` call. Pure. */
export function classifyGhFailure(text: string, timedOut = false): FailureKind {
  if (timedOut) return "network";
  if (/rate limit|secondary rate|abuse detection|HTTP 429|retry[- ]after/i.test(text)) return "rate-limit";
  if (/HTTP 40[13]|bad credentials|authentication|auth login|requires authentication|not logged in/i.test(text)) return /rate limit/i.test(text) ? "rate-limit" : "auth";
  if (/could not resolve host|no such host|connection (refused|reset|timed out)|timed? ?out|network is unreachable|temporary failure|dial tcp|\bEOF\b|TLS|HTTP 5\d\d|bad gateway|service unavailable|gateway time-?out/i.test(text)) return "network";
  return "error";
}

/** Parse https, ssh (scp-like) and ssh:// remote URLs. Credentials are discarded. */
export function parseRemote(url: string): RepoRef | null {
  const u = url.trim();
  let m = /^https?:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) m = /^(?:[^@/]+@)?([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(u);
  return m ? { host: m[1]!.toLowerCase(), owner: m[2]!, repo: m[3]! } : null;
}

export function providerIdFor(host: string, extraGithubHosts: string[] = []): "github" | "unknown" {
  const h = host.toLowerCase();
  if (h === "github.com" || extraGithubHosts.map((x) => x.toLowerCase()).includes(h)) return "github";
  return "unknown";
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
  return id === "github" ? github : null;
}
