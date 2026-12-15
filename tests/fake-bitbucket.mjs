// A fake Bitbucket Cloud REST API for offline tests. It runs in its OWN process: ESSPI's HTTP client blocks the calling process while a request is in flight (spawnSync), so the server cannot share it.
// Usage: node fake-bitbucket.mjs [expectedToken]. Prints "PORT <n>" on stdout. Control endpoints live under /__ctl (never part of the Bitbucket API):
//   POST /__ctl/state   {prs?, statuses?, comments?, repo?}   replace pieces of the model
//   POST /__ctl/rule    {match, status?, headers?, body?, location?, nextHost?, afterHandle?, times?}   a one-off or repeating override for a request whose "METHOD path" matches the regex.
//                       afterHandle: the request IS processed normally (a pull request really is created) but the answer is replaced: a lost or failed response.
//   GET  /__ctl/log     every API request seen: {method, path, query, auth}
//   POST /__ctl/reset   clear the log and the rules
import { createServer } from "node:http";

const TOKEN = process.argv[2] ?? "TESTTOKEN12345678";
const model = { maxPage: 100, repo: { full_name: "acme/site", scm: "git", mainbranch: { name: "main" } }, prs: [], statuses: {}, comments: {}, nextId: 100 };
let log = [];
let rules = [];

let override = null;
const send = (res, status, body, headers = {}) => { if (override) { ({ status, body, headers } = { status: override.status ?? 500, body: override.body ?? {}, headers: override.headers ?? {} }); override = null; } res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
const page = (req, values, pagelen, q) => {
  const n = Math.max(1, Math.min(model.maxPage, 100, Number(q.get("pagelen")) || 10));
  const p = Math.max(1, Number(q.get("page")) || 1);
  const out = { pagelen: n, page: p, size: values.length, values: values.slice((p - 1) * n, p * n) };
  if (p * n < values.length) { const u = new URL(req.url, `http://${req.headers.host}`); u.searchParams.set("page", String(p + 1)); out.next = u.toString(); }
  return out;
};
const prJson = (p) => ({ type: "pullrequest", id: p.id, title: p.title, state: p.state, updated_on: p.updated_on ?? "2026-01-01T00:00:00.000000+00:00", ...(p.closed_on ? { closed_on: p.closed_on } : {}),
  links: { html: { href: `https://bitbucket.org/acme/site/pull-requests/${p.id}` } }, source: { branch: { name: p.branch }, commit: { hash: p.head }, repository: { full_name: "acme/site" } },
  destination: { branch: { name: p.base ?? "main" } }, ...(p.merge_commit ? { merge_commit: { hash: p.merge_commit } } : {}), ...(p.participants ? { participants: p.participants } : {}) });

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : undefined;
    if (url.pathname.startsWith("/__ctl/")) {
      const what = url.pathname.slice(7);
      if (what === "state") { Object.assign(model, body); return send(res, 200, { ok: true }); }
      if (what === "rule") { rules.push({ times: Infinity, ...body }); return send(res, 200, { ok: true }); }
      if (what === "log") return send(res, 200, log);
      if (what === "model") return send(res, 200, model);
      if (what === "reset") { log = []; rules = []; return send(res, 200, { ok: true }); }
      return send(res, 404, {});
    }
    const auth = req.headers.authorization ?? "";
    log.push({ method: req.method, path: url.pathname, query: url.search, auth: auth === `Bearer ${TOKEN}` || auth === `Basic ${Buffer.from(`me@example.com:${TOKEN}`).toString("base64")}` ? "ok" : auth ? "wrong" : "none", body });
    const key = `${req.method} ${url.pathname}${url.search}`;
    const rule = rules.find((r) => new RegExp(r.match).test(key) && r.times > 0);
    if (rule && rule.afterHandle) { rule.times--; override = rule; }
    else if (rule && !rule.nextHost) {
      rule.times--;
      if (rule.location) return send(res, rule.status ?? 302, "", { location: rule.location });
      return send(res, rule.status ?? 200, rule.body ?? {}, rule.headers ?? {});
    }
    if (log[log.length - 1].auth !== "ok") return send(res, 401, { type: "error", error: { message: "bad credentials" } });
    const m = /^\/2\.0\/repositories\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return send(res, 404, { type: "error", error: { message: "no such path" } });
    const rel = m[3] ?? "";
    if (req.method === "GET" && rel === "") return send(res, 200, model.repo, { "x-oauth-scopes": "repository, pullrequest:write" });
    if (rel === "/pullrequests" && req.method === "GET") {
      const states = url.searchParams.getAll("state");
      const q = url.searchParams.get("q") ?? "";
      const br = /source\.branch\.name="([^"]+)"/.exec(q)?.[1];
      let list = model.prs.filter((p) => (states.length ? states.includes(p.state) : true) && (!br || p.branch === br));
      const out = page(req, list.map(prJson), 10, url.searchParams);
      if (rule?.nextHost && out.next) { rule.times--; out.next = out.next.replace(/^http:\/\/[^/]+/, rule.nextHost); }
      return send(res, 200, out, { "x-oauth-scopes": "repository, pullrequest:write" });
    }
    if (rel === "/pullrequests" && req.method === "POST") {
      const p = { id: model.nextId++, title: body.title, state: "OPEN", branch: body.source.branch.name, base: body.destination.branch.name, head: "abcdef123456", description: body.description };
      model.prs.push(p);
      return send(res, 201, prJson(p));
    }
    const one = /^\/pullrequests\/(\d+)$/.exec(rel);
    if (one && req.method === "GET") { const p = model.prs.find((x) => x.id === Number(one[1])); return p ? send(res, 200, prJson(p)) : send(res, 404, { type: "error", error: { message: "no such pull request" } }); }
    const cm = /^\/pullrequests\/(\d+)\/comments$/.exec(rel);
    if (cm && req.method === "GET") return send(res, 200, page(req, (model.comments[cm[1]] ?? []).map((raw) => ({ content: { raw } })), 100, url.searchParams));
    if (cm && req.method === "POST") { (model.comments[cm[1]] ??= []).push(body.content.raw); return send(res, 201, { id: 1, content: { raw: body.content.raw } }); }
    const st = /^\/commit\/([0-9a-f]+)\/statuses$/.exec(rel);
    if (st && req.method === "GET") { const k = Object.keys(model.statuses).find((h) => h.startsWith(st[1]) || st[1].startsWith(h)); return send(res, 200, page(req, k ? model.statuses[k] : [], 100, url.searchParams)); }
    // anything else (merge, decline, approve, PUT, DELETE ...) is recorded in the log above and refused: a test that sees it in the log has found a bug
    return send(res, 405, { type: "error", error: { message: "not supported by the fake" } });
  });
});
server.listen(0, "127.0.0.1", () => { console.log(`PORT ${server.address().port}`); });
