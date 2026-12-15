// A synchronous HTTPS client with no dependency. ESSPI's engine is synchronous, so each request runs in a short-lived child node process (httpworker.ts) that gets the request on stdin.
// Security properties (each covered by a test):
//   - the credential is in stdin only: never in argv, the environment, a file or a log;
//   - only the approved origin and the operations in httpallow.ts are possible, checked here and again in the worker;
//   - redirects are never followed and every pagination link is validated against the same allow-list before it is used, so a credential cannot be sent to another host;
//   - the response size and the time are capped; the child gets a minimal environment (no tokens; proxy and CA settings are passed through so corporate networks still work).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { whyNotAllowed, type Allow } from "./httpallow.ts";
import { redact } from "./util.ts";

export interface HttpRequest { method: string; url: string; authorization?: string; body?: unknown; timeoutMs?: number; maxBytes?: number; allow: Allow }
export type HttpResponse =
  | { ok: true; status: number; headers: Record<string, string>; json: unknown; text: string }
  | { ok: false; kind: "blocked" | "network" | "timeout" | "toolarge"; error: string };

const WORKER = join(dirname(fileURLToPath(import.meta.url)), "httpworker.ts");
const PASS_ENV = ["PATH", "SYSTEMROOT", "SystemRoot", "TMP", "TEMP", "TMPDIR", "HOME", "USERPROFILE", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"];

/** Test hook: counts every request that was actually attempted (the request budget uses its own counter; this one lets tests prove "no request was made"). */
export const httpStats = { attempted: 0, blocked: 0 };

export function httpRequest(req: HttpRequest): HttpResponse {
  const why = whyNotAllowed(req.method, req.url, req.allow);
  if (why) { httpStats.blocked++; return { ok: false, kind: "blocked", error: `blocked before sending: ${why}` }; }
  httpStats.attempted++;
  const env: Record<string, string> = {};
  for (const k of PASS_ENV) { const v = process.env[k]; if (v !== undefined) env[k] = v; }
  const timeoutMs = req.timeoutMs ?? 30_000;
  const payload = JSON.stringify({
    method: req.method, url: req.url, headers: req.authorization ? { Authorization: req.authorization } : {},
    body: req.body === undefined ? undefined : JSON.stringify(req.body), timeoutMs, maxBytes: req.maxBytes ?? 4 * 1024 * 1024, allow: req.allow,
  });
  const r = spawnSync(process.execPath, [WORKER], { input: payload, encoding: "utf8", timeout: timeoutMs + 5000, env, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) return { ok: false, kind: (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" ? "timeout" : "network", error: redact(r.error?.message ?? r.stderr?.slice(0, 200) ?? "the HTTP helper failed") };
  let o: { ok: boolean; status?: number; headers?: Record<string, string>; body?: string; kind?: "blocked" | "network" | "timeout" | "toolarge"; error?: string };
  try { o = JSON.parse(r.stdout); } catch { return { ok: false, kind: "network", error: "the HTTP helper returned an unreadable answer" }; }
  if (!o.ok) return { ok: false, kind: o.kind ?? "network", error: redact(o.error ?? "request failed") };
  let json: unknown = null;
  if (o.body) { try { json = JSON.parse(o.body); } catch { json = null; } }
  return { ok: true, status: o.status ?? 0, headers: o.headers ?? {}, json, text: o.body ?? "" };
}

/** Is this pagination/`next` link safe to follow? Same allow-list as any request: same origin, same repository, an approved read path. */
export const safeNextLink = (link: unknown, allow: Allow): string | null => (typeof link === "string" && link.length < 2000 && whyNotAllowed("GET", link, allow) === null ? link : null);
