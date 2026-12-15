// Bitbucket Cloud provider (REST API 2.0, https://api.bitbucket.org/2.0). Deterministic TypeScript: no CLI, no MCP server, no model call, no dependency.
//
// What this adapter can do, and the one thing it can never do
//   Reads: repository + default branch, pull requests (one, a batch, by source branch), commit statuses (CI), comments (for de-duplication).
//   Writes: create ONE pull request, post ONE comment. Nothing else exists: there is no merge, decline, approve, edit or delete call, and httpallow.ts would refuse one. A token with
//   pull-request WRITE scope can merge at the API level (Bitbucket has no separate merge scope), so this restriction is enforced here, in the HTTP layer and in the shell guard, not by
//   trusting the token to be narrow.
//
// Honest normalisation
//   state    OPEN -> OPEN, MERGED -> MERGED (needs closed_on / updated_on as the merge time), DECLINED / SUPERSEDED -> CLOSED, anything else -> UNKNOWN.
//   CI       commit statuses of the PR head, latest per key: FAILED / STOPPED -> FAILING, INPROGRESS -> PENDING, all SUCCESSFUL -> PASSING; none at all -> UNKNOWN (never "passing").
//   review   changes_requested by anyone -> CHANGES_REQUESTED; at least one approval and every assigned reviewer approved -> APPROVED; otherwise no decision (null). Bitbucket's own
//            branch restrictions (required approvals, builds) are NOT evaluated: a human merges, and Bitbucket enforces them at that moment.
//   mergeable not polled (extra requests); ESSPI's conflict detection is a local `git merge-tree` simulation that needs no provider. Reported as "UNKNOWN", never as clean.
// Every request is counted in the shared rolling budget (ratebudget.ts), including pages and failed attempts.
import { credentialHelp, resolveCredential, type ResolvedCredential } from "./credentials.ts";
import { httpRequest, safeNextLink } from "./httpsync.ts";
import { originOf, type Allow } from "./httpallow.ts";
import type { FailureKind, Provider, ProviderResult, RepoRef } from "./provider.ts";
import { clearRateLimit, limitedFor, manualCheckActive, noteRateLimit, recordRequest } from "./ratebudget.ts";
import type { PrRecord } from "./types.ts";
import { redact } from "./util.ts";

const HOST = "bitbucket.org";
const DEFAULT_BASE = "https://api.bitbucket.org/2.0";
const MAX_PAGES = 3;
const MAX_DESCRIPTION = 30_000;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
const HEX = /^[0-9a-f]{7,40}$/i;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

// ---- normalisation (pure; exported for tests) ------------------------------------------------------------------------------------------------------------
export function reviewDecisionOf(participants: unknown): string | null {
  if (!Array.isArray(participants)) return null;
  const ps = participants.map(obj);
  if (ps.some((p) => p.state === "changes_requested")) return "CHANGES_REQUESTED";
  const reviewers = ps.filter((p) => p.role === "REVIEWER");
  const anyApproved = ps.some((p) => p.approved === true || p.state === "approved");
  if (anyApproved && reviewers.every((p) => p.approved === true || p.state === "approved")) return "APPROVED";
  return null;
}

export function ciOf(statuses: unknown[]): NonNullable<PrRecord["ci"]> {
  const latest = new Map<string, Json>();
  for (const s of statuses.map(obj)) {
    const key = str(s.key) ?? str(s.name) ?? "?";
    const prev = latest.get(key);
    const t = Date.parse(str(s.updated_on) ?? str(s.created_on) ?? "") || 0;
    if (!prev || t >= (Date.parse(str(prev.updated_on) ?? str(prev.created_on) ?? "") || 0)) latest.set(key, s);
  }
  if (latest.size === 0) return "UNKNOWN";                                          // no pipeline/status reported is not "passing"
  let pending = false;
  for (const s of latest.values()) {
    const st = String(s.state ?? "").toUpperCase();
    if (st === "FAILED" || st === "STOPPED") return "FAILING";
    if (st === "SUCCESSFUL") continue;
    pending = true;                                                                   // INPROGRESS or anything unrecognised: not done, never "passing"
  }
  return pending ? "PENDING" : "PASSING";
}

export function normalizeBitbucketPr(j: Json): PrRecord {
  const raw = String(j.state ?? "").toUpperCase();
  const mergedTime = str(j.closed_on) ?? str(j.updated_on) ?? null;
  const merged = raw === "MERGED";
  const state: PrRecord["state"] = raw === "OPEN" ? "OPEN" : merged ? (mergedTime ? "MERGED" : "UNKNOWN") : raw === "DECLINED" || raw === "SUPERSEDED" ? "CLOSED" : "UNKNOWN";
  const html = str(obj(obj(j.links).html).href);
  const out: PrRecord = {
    number: typeof j.id === "number" ? j.id : undefined,
    url: html,
    state,
    mergedAt: state === "MERGED" ? mergedTime : null,
    mergeCommit: str(obj(j.merge_commit).hash) ?? null,
    headSha: str(obj(obj(j.source).commit).hash),
    baseRef: str(obj(obj(j.destination).branch).name),
    mergeable: "UNKNOWN",
  };
  if (Array.isArray(j.participants)) out.reviewDecision = reviewDecisionOf(j.participants);   // absent (not null) when the answer carried no participants: unknown, not "no review"
  const stamp = str(j.updated_on); if (stamp) out.stamp = stamp;
  return out;
}

// ---- requests --------------------------------------------------------------------------------------------------------------------------------------------
interface Ctx { cred: ResolvedCredential; base: string; allow: Allow; ws: string; repo: string; key: string; warnings: string[] }
type Failure = ProviderResult<never> & { ok: false };
const fail = (detail: string, kind: FailureKind = "error", retryAfterSeconds?: number): Failure => ({ ok: false, detail: redact(detail), kind, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) });

function context(ref: RepoRef): Ctx | Failure {
  const ws = ref.owner.toLowerCase(), repo = ref.repo.toLowerCase();
  if (!SLUG.test(ws) || !SLUG.test(repo)) return fail(`"${ref.owner}/${ref.repo}" is not a valid Bitbucket workspace/repository name`);
  const c = resolveCredential(HOST, ref.owner, ref.repo);
  if (!c.ok) return fail(c.detail, c.reason === "missing" ? "auth" : "error");
  const base = c.cred.apiBase ?? DEFAULT_BASE;
  const { origin, basePath } = originOf(base);
  return { cred: c.cred, base, allow: { origin, basePath, workspace: ws, repo }, ws, repo, key: `bitbucket:${c.cred.identity}`, warnings: c.warnings };
}
const isCtx = (c: Ctx | Failure): c is Ctx => (c as Failure).ok !== false;

interface Answer { status: number; json: unknown; headers: Record<string, string> }
function apiMessage(json: unknown): string {
  const m = str(obj(obj(json).error).message) ?? str(obj(json).message);
  return m ? `: ${m.replace(/\s+/g, " ").slice(0, 160)}` : "";
}

/** One counted request. Maps every non-2xx answer to a failure kind the monitor can back off on. */
function call(c: Ctx, method: "GET" | "POST", rel: string, query: Record<string, string | string[]> = {}, body?: unknown, absolute?: string): Answer | Failure {
  const repoPath = `${c.base}/repositories/${c.ws}/${c.repo}`;
  let url = absolute;
  if (!url) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) for (const x of Array.isArray(v) ? v : [v]) q.append(k, x);
    url = `${repoPath}${rel}${q.toString() ? `?${q.toString()}` : ""}`;
  }
  // After a 429 the provider's Retry-After is honoured for EVERY caller on this credential (monitor, publishing, a manual check): sending more only extends the penalty. Nothing is sent or counted.
  const wait = manualCheckActive() ? 0 : limitedFor(c.key);
  if (wait > 0) return fail(`Bitbucket asked this account to slow down (429); ESSPI sends no request for another ${wait}s. Nothing is lost: it is safe to try again after that.`, "rate-limit", wait);
  recordRequest(c.key);                                                              // every attempt counts: pages, retries, failures, writes
  const r = httpRequest({ method, url, authorization: c.cred.authorization(), body, allow: c.allow });
  if (!r.ok) return fail(`Bitbucket request failed: ${r.error}`, r.kind === "timeout" || r.kind === "network" ? "network" : "error");
  const { status, json, headers } = r;
  if (status >= 200 && status < 300) { clearRateLimit(c.key); return { status, json, headers }; }
  const why = apiMessage(json);
  if (status === 401) return fail(`Bitbucket rejected the credential (401)${why}. Check that the token has not expired or been revoked${c.cred.type === "user-api-token" ? " and that the email is the Atlassian account email it was created under" : ""}.`, "auth");
  if (status === 403) return fail(`Bitbucket denied this request (403)${why}. The token lacks a required permission, or the account has no access to this repository.`, "auth");
  if (status === 404) return fail(`Bitbucket answered 404${why}: the repository or pull request does not exist, or this credential cannot see it (Bitbucket reports both as 404).`, "error");
  if (status === 429) { const ra = Number(headers["retry-after"]); const secs = noteRateLimit(c.key, ra); return fail(`Bitbucket is rate limiting this account (429)${why}. ESSPI sends nothing more for ${secs}s.`, "rate-limit", secs); }
  if (status >= 300 && status < 400) return fail(`Bitbucket answered a redirect (${status}); ESSPI never follows redirects.`, "error");
  if (status >= 500) return fail(`Bitbucket is not answering properly (${status})${why}.`, "network");
  return fail(`Bitbucket answered ${status}${why}.`, "error");
}
const bad = (a: unknown): a is Failure => (a as Failure).ok === false;

/** Follow `next` links, each validated against the allow-list before use (same host, same repository, an approved read path). */
function pages(c: Ctx, rel: string, query: Record<string, string | string[]>, max = MAX_PAGES): { values: unknown[]; headers: Record<string, string> } | Failure {
  const values: unknown[] = []; let headers: Record<string, string> = {};
  let a = call(c, "GET", rel, query);
  for (let i = 0; ; i++) {
    if (bad(a)) return a;
    headers = a.headers; const j = obj(a.json);
    if (Array.isArray(j.values)) values.push(...j.values);
    const next = j.next === undefined ? null : safeNextLink(j.next, c.allow);
    if (j.next !== undefined && next === null) return fail("Bitbucket returned a pagination link outside the approved repository endpoint; it was not followed.");
    if (!next || i + 1 >= max) return { values, headers };
    a = call(c, "GET", rel, {}, undefined, next);
  }
}

const scopeWarnings = (headers: Record<string, string>): string[] => {
  const h = headers["x-oauth-scopes"]; if (!h) return [];
  const scopes = h.split(/[\s,]+/).filter(Boolean);
  const out: string[] = [];
  if (!scopes.some((s) => /^(?:write:pullrequest:bitbucket|pullrequest:write)$/.test(s))) out.push("the token does not list a pull-request WRITE scope, so creating the pull request will fail");
  const broad = scopes.filter((s) => /(?:^|:)(?:admin|delete)(?::|$)/.test(s));
  if (broad.length) out.push(`the token carries broader scopes than ESSPI needs (${broad.join(", ")}); a narrower token is safer`);
  return out;
};

// ---- the provider ----------------------------------------------------------------------------------------------------------------------------------------
export const bitbucketCloud: Provider = {
  id: "bitbucket-cloud",
  label: "Bitbucket Cloud (REST API)",
  noun: "Bitbucket",
  ciHint: "bitbucket-pipelines.yml",
  tooling() { return { ok: true, detail: "Bitbucket Cloud REST API (built in: no CLI to install)", data: { version: "api 2.0" } }; },

  authStatus(_host, ref) {
    if (!ref) return { ok: false, detail: "A Bitbucket credential is looked up per repository; the repository was not given." };
    const c = context(ref); if (!isCtx(c)) return c;
    const a = call(c, "GET", "");
    if (bad(a)) return a;
    return { ok: true, detail: `Authenticated to Bitbucket Cloud with a ${c.cred.label} (${c.cred.source === "file" ? `credential file entry "${c.cred.matchKey}"` : "environment variables"})${c.warnings.length ? `. Note: ${c.warnings.join("; ")}` : ""}`, data: { account: c.cred.label } };
  },

  validateRepo(ref) {
    const c = context(ref); if (!isCtx(c)) return c;
    const a = call(c, "GET", "");
    if (bad(a)) return fail(`Cannot read ${ref.host}/${ref.owner}/${ref.repo}: ${a.detail}`, a.kind);
    const j = obj(a.json);
    if (str(j.scm) && j.scm !== "git") return fail(`${ref.owner}/${ref.repo} is a ${String(j.scm)} repository; only Git is supported.`);
    const prs = call(c, "GET", "/pullrequests", { state: "OPEN", pagelen: "1" });
    if (bad(prs)) return fail(`The repository is readable but its pull requests are not: ${prs.detail} Pull-request read permission is required (Pull requests: Read, or scope read:pullrequest:bitbucket).`, prs.kind);
    const warn = [...c.warnings, ...scopeWarnings(prs.headers)];
    return {
      ok: true,
      detail: `Repository and pull requests readable with a ${c.cred.label}. Write permission cannot be proven without writing: the first publish confirms it.${warn.length ? ` Notes: ${warn.join("; ")}.` : ""}`,
      data: { nameWithOwner: str(j.full_name) ?? `${ref.owner}/${ref.repo}`, defaultBranch: str(obj(j.mainbranch).name) ?? "", viewerPermission: "READ_CONFIRMED" },
    };
  },

  getPr(ref, number) {
    const c = context(ref); if (!isCtx(c)) return c;
    const a = call(c, "GET", `/pullrequests/${number}`);
    if (bad(a)) return { ...a, detail: `PR status unknown: ${a.detail}` };
    return { ok: true, detail: "ok", data: normalizeBitbucketPr(obj(a.json)) };
  },

  getPrs(ref, numbers) {
    const c = context(ref); if (!isCtx(c)) return c;
    const want = new Set(numbers);
    const r = pages(c, "/pullrequests", { state: "OPEN", pagelen: "50", sort: "-updated_on" });
    if (bad(r)) return { ...r, detail: `PR status unknown: ${r.detail}` };
    const prs: Record<number, PrRecord> = {};
    for (const v of r.values) { const p = normalizeBitbucketPr(obj(v)); if (p.number !== undefined && want.has(p.number)) prs[p.number] = p; }
    return { ok: true, detail: "ok", data: { prs } };
  },

  findPrByBranch(ref, branch) {
    if (!BRANCH.test(branch)) return fail(`PR lookup failed: "${branch.slice(0, 60)}" is not a branch name ESSPI will put in a query`);
    const c = context(ref); if (!isCtx(c)) return c;
    const r = pages(c, "/pullrequests", { q: `source.branch.name="${branch}"`, state: ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"], sort: "-created_on", pagelen: "10" }, 1);
    if (bad(r)) return { ...r, detail: `PR lookup failed: ${r.detail}` };
    const mine = r.values.map(obj).filter((p) => str(obj(obj(p.source).branch).name) === branch && (str(obj(obj(p.source).repository).full_name) ?? `${c.ws}/${c.repo}`).toLowerCase() === `${c.ws}/${c.repo}`);
    const pick = mine.find((p) => p.state === "OPEN") ?? mine[0];                    // an open one first, else the newest, like the GitHub adapter's "newest of all states"
    return { ok: true, detail: "ok", data: pick ? normalizeBitbucketPr(pick) : null };
  },

  createPr(ref, a) {
    if (!BRANCH.test(a.head) || !BRANCH.test(a.base)) return fail("PR creation failed: a branch name is not one ESSPI will send");
    const c = context(ref); if (!isCtx(c)) return c;
    const desc = a.body.length > MAX_DESCRIPTION ? `${a.body.slice(0, MAX_DESCRIPTION)}\n\n_(description truncated by ESSPI to fit Bitbucket's limit)_` : a.body;
    const r = call(c, "POST", "/pullrequests", {}, { title: a.title.slice(0, 255), description: desc, source: { branch: { name: a.head } }, destination: { branch: { name: a.base } }, close_source_branch: false });
    if (bad(r)) return { ...r, detail: `PR creation failed: ${r.detail}` };
    const j = obj(r.json); const url = str(obj(obj(j.links).html).href);
    if (typeof j.id !== "number" || !url || !/^https:\/\//.test(url)) return fail("PR may have been created but its id or URL could not be read; check Bitbucket before retrying.");
    return { ok: true, detail: "created", data: { number: j.id, url } };
  },

  commentPr(ref, number, body, marker) {
    const c = context(ref); if (!isCtx(c)) return c;
    const l = pages(c, `/pullrequests/${number}/comments`, { pagelen: "100", sort: "-created_on" });
    if (bad(l)) return { ...l, detail: `PR comments unreadable: ${l.detail}` };
    if (l.values.some((v) => str(obj(obj(v).content).raw)?.includes(marker))) return { ok: true, detail: "already posted", data: { posted: false } };
    const r = call(c, "POST", `/pullrequests/${number}/comments`, {}, { content: { raw: `${body.slice(0, 20_000)}\n\n${marker}` } });
    if (bad(r)) return { ...r, detail: `PR comment failed: ${r.detail}` };
    return { ok: true, detail: "posted", data: { posted: true } };
  },

  getCi(ref, number, headSha) {
    const c = context(ref); if (!isCtx(c)) return c;
    const rel = headSha && HEX.test(headSha) ? `/commit/${headSha.toLowerCase()}/statuses` : `/pullrequests/${number}/statuses`;
    const r = pages(c, rel, { pagelen: "100" });
    if (bad(r)) return { ...r, detail: `CI status unknown: ${r.detail}` };
    return { ok: true, detail: "ok", data: { ci: ciOf(r.values) } };
  },

  budgetKey(ref) {
    const c = resolveCredential(HOST, ref.owner, ref.repo);
    return c.ok ? `bitbucket:${c.cred.identity}` : null;
  },
};

export { credentialHelp };
