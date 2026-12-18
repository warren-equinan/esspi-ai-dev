// delegation.json: what the Team Orchestrator PROPOSES when it splits a ticket, and the deterministic checks the engine applies to it.
//
// The proposal is data written by an AI. It authorizes nothing. This module only decides whether it is well formed and safe to bind to an approved
// parent plan (delegate.ts does the binding). Every rule here is a pure function of the text, so the same proposal always gets the same verdict, and ALL
// problems are returned together so the orchestrator can fix them in one pass.
//
// Path patterns are deliberately small: a literal names exactly ONE path (use "dir/**" for a directory), "*" and "?" stay inside one path segment, and
// "**" as a whole segment means zero or more segments. Everything else (brackets, braces, negation, "..", absolute paths, backslashes, control
// characters) is refused rather than interpreted.
import { createHash } from "node:crypto";

export interface ProposalChild { key: string; title: string; summary?: string; ownership: string[]; readOnly?: string[]; dependsOn?: string[]; criteria: string[] }
export interface Proposal { v: 1; ticketId: string; criteria: string[]; children: ProposalChild[]; integrationOrder: string[]; contracts?: string[]; /** Why this many workers (Beta.17): complexity, independent areas, dependencies, file ownership, capacity. Required when a plan is submitted; part of the hashed proposal the developer approves. */ rationale?: string }

/** First path segments no worker may ever own: git internals, ESSPI's runtime folder, Claude Code's folder (worktrees, settings), and Blueprint's bookkeeping, which only the parent edits. */
export const FORBIDDEN_ROOTS = [".git", ".esspi", ".claude", "blueprint"] as const;
export const LIMITS = { children: 8, patterns: 40, patternLen: 200, title: 120, summary: 1000, criteria: 50, errors: 40, rationale: 1500, rationaleMin: 30 } as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CRITERION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const KEY = /^[a-z][a-z0-9-]{0,23}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/;

// ------------------------------------------------------------------------------------------------------------------ canonical form
export function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}
export const hashOf = (v: unknown): string => createHash("sha256").update(canon(v)).digest("hex");

// ------------------------------------------------------------------------------------------------------------------ patterns
/** Why a pattern is not acceptable, or null. */
export function patternProblem(p: unknown): string | null {
  if (typeof p !== "string" || !p) return "must be a non-empty string";
  if (p.length > LIMITS.patternLen) return `is longer than ${LIMITS.patternLen} characters`;
  if (CONTROL.test(p)) return "contains a control or invisible character";
  if (p !== p.normalize("NFC")) return "is not in Unicode NFC form";
  if (p.includes("\\")) return "contains a backslash (use /)";
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.startsWith("~")) return "must be relative to the repository root";
  if (p.startsWith("-")) return "must not start with '-'";
  if (/[\[\]{}!]/.test(p)) return "uses a glob feature that is not supported (only * ? ** are)";
  if (p.endsWith("/")) return "must not end with '/' (name a file, or use dir/**)";
  const segs = p.split("/");
  for (const s of segs) {
    if (s === "" ) return "has an empty path segment";
    if (s === "." || s === "..") return "contains a '.' or '..' segment";
    if (s.includes("**") && s !== "**") return "uses ** inside a segment (it must be a whole segment)";
    if (s !== s.trim()) return "has a segment with leading or trailing spaces";
  }
  for (const f of FORBIDDEN_ROOTS) if (mayIntersect(segs.map(fold), [f, "**"])) return `could match something under ${f}/, which workers may never own`;
  return null;
}

const fold = (s: string): string => s.normalize("NFC").toLowerCase();
const hasWild = (s: string): boolean => /[*?]/.test(s);
const segRegex = (s: string): RegExp => new RegExp(`^${s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
function segCompat(x: string, y: string): boolean {
  if (x === y) return true;
  if (!hasWild(x) && !hasWild(y)) return false;
  if (hasWild(x) && !hasWild(y)) return segRegex(x).test(y);
  if (hasWild(y) && !hasWild(x)) return segRegex(y).test(x);
  // Two wildcard segments: they cannot meet if their fixed beginnings, or their fixed endings, disagree ("*.ts" and "*.js"). Otherwise assume they can (conservative).
  const head = (s: string): string => s.slice(0, s.search(/[*?]/));
  const tail = (s: string): string => s.slice(Math.max(s.lastIndexOf("*"), s.lastIndexOf("?")) + 1);
  const [hx, hy, tx, ty] = [head(x), head(y), tail(x), tail(y)];
  if (!(hx.startsWith(hy) || hy.startsWith(hx))) return false;
  if (!(tx.endsWith(ty) || ty.endsWith(tx))) return false;
  return true;
}
/** Could some path match both segment lists? ("**" = zero or more segments.) Conservative: it may say yes for patterns that cannot actually meet, never no for ones that can. */
export function mayIntersect(a: string[], b: string[]): boolean {
  if (a.length === 0 && b.length === 0) return true;
  if (a[0] === "**") return mayIntersect(a.slice(1), b) || (b.length > 0 && mayIntersect(a, b.slice(1)));
  if (b[0] === "**") return mayIntersect(a, b.slice(1)) || (a.length > 0 && mayIntersect(a.slice(1), b));
  if (a.length === 0 || b.length === 0) return false;
  return segCompat(a[0]!, b[0]!) && mayIntersect(a.slice(1), b.slice(1));
}
/** Do two ownership patterns possibly claim the same path? Case and Unicode form are folded, because a case-insensitive file system treats those as one path. */
export const patternsOverlap = (a: string, b: string): boolean => mayIntersect(a.split("/").map(fold), b.split("/").map(fold));

/** Does `pattern` match this exact path? (Exact case: a path that matches only after folding is NOT a match; workerscope reports it as a collision.) */
export function globMatch(pattern: string, path: string): boolean {
  const m = (p: string[], s: string[]): boolean => {
    if (p.length === 0) return s.length === 0;
    if (p[0] === "**") return m(p.slice(1), s) || (s.length > 0 && m(p, s.slice(1)));
    if (s.length === 0) return false;
    return (hasWild(p[0]!) ? segRegex(p[0]!).test(s[0]!) : p[0] === s[0]) && m(p.slice(1), s.slice(1));
  };
  return m(pattern.split("/"), path.split("/"));
}

/** Is every path `inner` can match also matched by `outer`? Conservative (may say no for a pattern that is in fact covered). */
export function patternCovers(outer: string, inner: string): boolean {
  const cov = (o: string[], i: string[]): boolean => {
    if (i.length === 0) return o.every((x) => x === "**");
    if (o[0] === "**") return cov(o.slice(1), i) || cov(o, i.slice(1));
    if (o.length === 0 || i[0] === "**") return false;
    const ok = o[0] === i[0] || (hasWild(o[0]!) && (hasWild(i[0]!) ? o[0] === "*" : segRegex(o[0]!).test(i[0]!)));
    return ok && cov(o.slice(1), i.slice(1));
  };
  return cov(outer.split("/"), inner.split("/"));
}

// ------------------------------------------------------------------------------------------------------------------ the validator
export interface ValidateCtx {
  maxTeams: number;          // config ticket.maxTeams: workers per ticket
  planFiles: string[];       // the parent's approved plan.files: every owned pattern must lie inside them
}
export type Validation = { ok: true; proposal: Proposal; hash: string } | { ok: false; errors: string[] };

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const strArr = (x: unknown): x is string[] => Array.isArray(x) && x.every((e) => typeof e === "string");

export function validateProposal(raw: unknown, ctx: ValidateCtx): Validation {
  const errors: string[] = [];
  const err = (m: string): void => { if (errors.length < LIMITS.errors) errors.push(m); };
  if (!isObj(raw)) return { ok: false, errors: ["delegation.json must be a JSON object"] };
  const extra = (o: Record<string, unknown>, allowed: string[], where: string): void => { for (const k of Object.keys(o)) if (!allowed.includes(k)) err(`${where}: unknown field '${k.slice(0, 40)}' (refused rather than ignored)`); };
  extra(raw, ["v", "ticketId", "criteria", "children", "integrationOrder", "contracts", "rationale"], "delegation.json");
  if (raw.v !== 1) err("v must be 1");
  if (raw.rationale !== undefined && (typeof raw.rationale !== "string" || raw.rationale.length > LIMITS.rationale || CONTROL.test(raw.rationale.replace(/[\n\t]/g, " ")))) err(`rationale must be printable text up to ${LIMITS.rationale} characters`);
  if (typeof raw.ticketId !== "string" || !ID.test(raw.ticketId)) err("ticketId must be 1 to 64 letters, digits, '.', '_' or '-'");
  const criteria = raw.criteria;
  if (!strArr(criteria) || criteria.length < 1 || criteria.length > LIMITS.criteria) err(`criteria must be 1 to ${LIMITS.criteria} acceptance-criterion ids`);
  else { if (new Set(criteria).size !== criteria.length) err("criteria has duplicates"); for (const c of criteria) if (!CRITERION.test(c)) err(`criterion id '${c.slice(0, 40)}' is not valid`); }
  const children = raw.children;
  if (!Array.isArray(children)) err("children must be an array");
  const kids: ProposalChild[] = [];
  if (Array.isArray(children)) {
    const cap = Math.min(ctx.maxTeams, LIMITS.children);
    if (children.length === 1) err("one worker is an ordinary team task, not a ticket delegation: use a normal team instead");
    else if (children.length < 2) err("a delegation needs at least 2 children");
    if (children.length > cap) err(`${children.length} children exceed the limit of ${cap} workers per ticket (ticket.maxTeams)`);
    const keys = new Set<string>();
    children.slice(0, LIMITS.children + 1).forEach((c, idx) => {
      const w = `children[${idx}]`;
      if (!isObj(c)) { err(`${w} must be an object`); return; }
      extra(c, ["key", "title", "summary", "ownership", "readOnly", "dependsOn", "criteria"], w);
      if (typeof c.key !== "string" || !KEY.test(c.key)) err(`${w}.key must be a lowercase word (letters, digits, '-', up to 24)`);
      else if (keys.has(c.key)) err(`${w}.key '${c.key}' is used twice`); else keys.add(c.key);
      if (typeof c.title !== "string" || !c.title.trim() || c.title.length > LIMITS.title || CONTROL.test(c.title)) err(`${w}.title must be 1 to ${LIMITS.title} printable characters`);
      if (c.summary !== undefined && (typeof c.summary !== "string" || c.summary.length > LIMITS.summary || CONTROL.test(c.summary.replace(/[\n\t]/g, " ")))) err(`${w}.summary must be printable text up to ${LIMITS.summary} characters`);
      for (const f of ["ownership", "readOnly"] as const) {
        const v = c[f];
        if (v === undefined && f === "readOnly") continue;
        if (!strArr(v) || (f === "ownership" && v.length < 1) || v.length > LIMITS.patterns) { err(`${w}.${f} must be a list of ${f === "ownership" ? "1 to " : "up to "}${LIMITS.patterns} path patterns`); continue; }
        if (new Set(v).size !== v.length) err(`${w}.${f} has duplicates`);
        for (const p of v) { const why = patternProblem(p); if (why) err(`${w}.${f} '${String(p).slice(0, 60)}' ${why}`); }
      }
      if (c.dependsOn !== undefined && (!strArr(c.dependsOn) || c.dependsOn.length > LIMITS.children)) err(`${w}.dependsOn must be a list of child keys`);
      if (!strArr(c.criteria) || c.criteria.length < 1) err(`${w}.criteria must list at least one acceptance-criterion id this child delivers`);
      kids.push(c as unknown as ProposalChild);
    });
  }
  const keyList = kids.map((k) => k.key);
  const known = new Set(keyList);
  // dependencies: known keys, no self, no cycle
  for (const k of kids) for (const d of k.dependsOn ?? []) { if (!known.has(d)) err(`child '${k.key}' depends on unknown child '${String(d).slice(0, 30)}'`); else if (d === k.key) err(`child '${k.key}' depends on itself`); }
  if (kids.every((k) => strArr(k.dependsOn ?? [])) ) {
    const left = new Map(kids.map((k) => [k.key, new Set((k.dependsOn ?? []).filter((d) => known.has(d) && d !== k.key))]));
    for (let progress = true; progress && left.size;) { progress = false; for (const [k, deps] of left) if (deps.size === 0) { left.delete(k); for (const o of left.values()) o.delete(k); progress = true; } }
    if (left.size) err(`dependencies form a cycle among: ${[...left.keys()].join(", ")}`);
  }
  // integration order: a permutation of the keys, dependencies first
  const order = raw.integrationOrder;
  if (!strArr(order)) err("integrationOrder must list every child key once, dependencies first");
  else {
    if (order.length !== keyList.length || new Set(order).size !== order.length || order.some((k) => !known.has(k))) err("integrationOrder must contain every child key exactly once");
    else for (const k of kids) for (const d of k.dependsOn ?? []) if (order.indexOf(d) > order.indexOf(k.key)) err(`integrationOrder puts '${k.key}' before its dependency '${d}'`);
  }
  // contracts (parent-owned files)
  const contracts = raw.contracts;
  if (contracts !== undefined) {
    if (!strArr(contracts) || contracts.length > LIMITS.patterns) err("contracts must be a list of path patterns");
    else for (const p of contracts) { const why = patternProblem(p); if (why) err(`contracts '${String(p).slice(0, 60)}' ${why}`); }
  }
  // ownership: disjoint between children, disjoint from contracts, inside the approved plan's files, not overlapping the child's own read-only list
  const owned = (k: ProposalChild): string[] => (strArr(k.ownership) ? k.ownership.filter((p) => patternProblem(p) === null) : []);
  for (let i = 0; i < kids.length; i++) {
    for (let j = i + 1; j < kids.length; j++) for (const a of owned(kids[i]!)) for (const b of owned(kids[j]!)) if (patternsOverlap(a, b)) err(`'${kids[i]!.key}' owns '${a}' and '${kids[j]!.key}' owns '${b}': two children may not own the same path`);
    for (const a of owned(kids[i]!)) {
      for (const c of strArr(contracts) ? contracts : []) if (patternProblem(c) === null && patternsOverlap(a, c)) err(`'${kids[i]!.key}' owns '${a}', which overlaps parent-owned contract '${c}'`);
      for (const r of strArr(kids[i]!.readOnly) ? kids[i]!.readOnly! : []) if (patternProblem(r) === null && patternsOverlap(a, r)) err(`'${kids[i]!.key}' lists '${a}' as owned and '${r}' as read-only`);
      if (!ctx.planFiles.some((f) => patternCovers(f, a))) err(`'${kids[i]!.key}' owns '${a}', which is outside the files of the approved plan`);
    }
  }
  // criteria coverage
  if (strArr(criteria)) {
    const cset = new Set(criteria); const covered = new Set<string>();
    for (const k of kids) for (const c of strArr(k.criteria) ? k.criteria : []) { if (!cset.has(c)) err(`child '${k.key}' claims unknown criterion '${String(c).slice(0, 30)}'`); else covered.add(c); }
    const missing = criteria.filter((c) => !covered.has(c)); if (missing.length) err(`no child delivers criterion ${missing.slice(0, 8).join(", ")}`);
  }
  if (errors.length) return { ok: false, errors };
  const proposal = raw as unknown as Proposal;
  return { ok: true, proposal, hash: hashOf(proposal) };
}
