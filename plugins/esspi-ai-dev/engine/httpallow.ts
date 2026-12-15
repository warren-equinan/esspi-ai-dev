// The ONLY Bitbucket API operations ESSPI can ever perform, as data. Checked by the caller AND again inside the worker process that makes the request (httpworker.ts), so a bug in
// either side cannot widen it. Pull-request WRITE permission also allows merging, declining, approving and editing a pull request at the API level; none of those paths is listed
// here, so there is no code path in ESSPI that can reach them, whatever a caller asks for. (An agent that bypasses ESSPI entirely is a different threat: see the shell guard and
// docs/SECURITY-REVIEW.md. This module is not a sandbox for other processes.)

export interface Allow {
  /** Exact origin the request must go to, e.g. https://api.bitbucket.org (or http://127.0.0.1:PORT for a loopback test server named in the credential file). */
  origin: string;
  /** Path prefix of the API, e.g. /2.0. */
  basePath: string;
  workspace: string;
  repo: string;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Why this request is not allowed, or null when it is. `urlText` is the full request URL. */
export function whyNotAllowed(method: string, urlText: string, allow: Allow): string | null {
  let u: URL;
  try { u = new URL(urlText); } catch { return "not a valid URL"; }
  if (u.origin !== allow.origin) return `host ${u.host} is not the approved provider endpoint`;
  if (u.username || u.password) return "credentials in the URL are not allowed";
  if (u.hash) return "a URL fragment is not allowed";
  if (/%2e|%2f|%5c|\\|\/\/|\.\./i.test(u.pathname)) return "path contains an encoded or relative segment";
  const base = `${allow.basePath.replace(/\/+$/, "")}/repositories/${allow.workspace}/${allow.repo}`.toLowerCase();
  const path = u.pathname.toLowerCase().replace(/\/+$/, "");
  if (path !== base && !path.startsWith(`${base}/`)) return "path is outside the one approved repository";
  const rel = path.slice(base.length);
  const m = method.toUpperCase();
  const rules: Array<[RegExp, string[]]> = [
    [/^$/, ["GET"]],                                                    // the repository itself (default branch, access check)
    [/^\/pullrequests$/, ["GET", "POST"]],                              // list / create
    [/^\/pullrequests\/\d{1,9}$/, ["GET"]],                             // read one. No PUT: it could change the destination branch.
    [/^\/pullrequests\/\d{1,9}\/comments$/, ["GET", "POST"]],           // marker de-duplication / one comment
    [/^\/pullrequests\/\d{1,9}\/statuses$/, ["GET"]],
    [/^\/commit\/[0-9a-f]{7,40}\/statuses$/, ["GET"]],                  // CI for the PR head
  ];
  for (const [re, methods] of rules) if (re.test(rel)) return methods.includes(m) ? null : `${m} is not an approved operation for this path`;
  return "this API path is not an approved operation (merge, decline, approve, edit and delete are never performed by ESSPI)";
}

export const originOf = (base: string): { origin: string; basePath: string } => { const u = new URL(base); return { origin: u.origin, basePath: u.pathname.replace(/\/+$/, "") }; };
