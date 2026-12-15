// Runs in its OWN short-lived node process (started by httpsync.ts): one HTTPS request, then exit. The request, including the Authorization header, arrives on stdin, so a credential is
// never in a command line, an environment variable or a file. It re-checks the allow-list, never follows a redirect, never talks to a host other than the approved origin, and caps the
// response size. It reads no credential store of its own: it can only send what its parent gave it.
import http from "node:http";
import https from "node:https";
import { whyNotAllowed, type Allow } from "./httpallow.ts";

interface Req { method: string; url: string; headers: Record<string, string>; body?: string; timeoutMs: number; maxBytes: number; allow: Allow }
const KEEP = ["retry-after", "x-ratelimit-limit", "x-ratelimit-nearlimit", "x-ratelimit-resource", "x-oauth-scopes", "content-type"];

const done = (o: unknown): never => { process.stdout.write(JSON.stringify(o)); process.exit(0); };

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  let r: Req;
  try { r = JSON.parse(raw) as Req; } catch { return done({ ok: false, kind: "blocked", error: "malformed request" }); }
  const why = whyNotAllowed(r.method, r.url, r.allow);
  if (why) return done({ ok: false, kind: "blocked", error: why });
  const u = new URL(r.url);
  const lib = u.protocol === "https:" ? https : http;
  if (u.protocol === "http:" && !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) return done({ ok: false, kind: "blocked", error: "plain http is only allowed to a loopback address" });
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "esspi-ai-dev", ...r.headers };
  if (r.body !== undefined) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = String(Buffer.byteLength(r.body)); }
  const req = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, path: `${u.pathname}${u.search}`, method: r.method.toUpperCase(), headers, agent: false, timeout: r.timeoutMs }, (res) => {
    const chunks: Buffer[] = []; let size = 0;
    res.on("data", (c: Buffer) => { size += c.length; if (size > r.maxBytes) { req.destroy(); done({ ok: false, kind: "toolarge", error: "response too large" }); } else chunks.push(c); });
    res.on("end", () => {
      const headers: Record<string, string> = {};
      for (const k of KEEP) { const v = res.headers[k]; if (typeof v === "string") headers[k] = v.slice(0, 500); }
      done({ ok: true, status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString("utf8") });     // a 3xx is returned as it is: redirects are never followed
    });
    res.on("error", () => done({ ok: false, kind: "network", error: "connection lost while reading the response" }));
  });
  req.on("timeout", () => { req.destroy(); done({ ok: false, kind: "timeout", error: "request timed out" }); });
  req.on("error", (e: NodeJS.ErrnoException) => done({ ok: false, kind: "network", error: `${e.code ?? "network error"}${e.code === "ENOTFOUND" ? " (host not found)" : ""}` }));
  if (r.body !== undefined) req.write(r.body);
  req.end();
});
