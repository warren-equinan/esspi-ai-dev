// Spec contract protection. ESSPI observes AI Blueprint's feature spec (blueprint/context/current-feature.md); it never writes to it and does not
// replace it. What the developer approves at Plan Approval includes the spec's CONTRACT: goal, scope, build steps with their "Done when" criteria,
// files/areas, data contracts and testing. Blueprint's own progress bookkeeping (Status, Build attempt, ticked steps, notes) may change freely.
// If the contract changes, the task returns to the plan gate for a fresh approval.
//
// Blueprint's /complete archives the verified spec to blueprint/history/{features,fixes,rollbacks}/ and resets the active file, so the check
// accepts a matching ARCHIVED spec (extra annotation sections Blueprint appends to an archive are ignored; only the approved section names count).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { changedFiles, git } from "./git.ts";

export const CONTRACT_SECTIONS = ["goal", "design reference", "in scope", "out of scope", "build steps", "files / areas", "data / contracts", "testing"];
/** Known bookkeeping sections in Blueprint's spec template. Anything NOT listed here or above counts as contract (fail closed); extend via config `specProgressSections`. */
export const DEFAULT_PROGRESS_SECTIONS = ["build loop", "notes for the ai"];

export interface SpecContract { hash: string; sections: Record<string, string[]>; names: string[]; unclassified: string[] }

const norm = (l: string): string => l.replace(/\s+/g, " ").trim();

/**
 * Break a section body into logical entries: each list item, table row, sub-heading or paragraph is ONE entry, however it is wrapped.
 * Re-wrapping prose or reflowing a list item is formatting, not a change of scope.
 */
function logicalLines(body: string): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  const flush = (): void => { if (cur !== null && norm(cur)) out.push(norm(cur)); cur = null; };
  for (const raw of body.split("\n")) {
    const l = raw.trim();
    if (!l) { flush(); continue; }
    if (/^([-*+]|\d+\.)\s/.test(l) || /^#{3,}\s/.test(l) || l.startsWith("|")) { flush(); cur = l; }
    else cur = cur === null ? l : `${cur} ${l}`;
  }
  flush();
  return out;
}

export function parseContract(md: string, progress: string[] = DEFAULT_PROGRESS_SECTIONS, onlyNames?: string[]): SpecContract {
  const parts = md.replace(/\r\n/g, "\n").split(/^## /m);
  const sections: Record<string, string[]> = {};
  const unclassified: string[] = [];
  // Header: keep the feature identity (title and build-plan item); ignore Status, Build attempt and Branch (progress / bookkeeping).
  const head = (parts[0] ?? "").split("\n").map(norm).filter((l) => /^# /.test(l) || /^\*\*From build-plan:\*\*/i.test(l));
  if (head.length && (!onlyNames || onlyNames.includes("(feature)"))) sections["(feature)"] = head;
  for (const p of parts.slice(1)) {
    const nl = p.indexOf("\n");
    const name = norm(nl < 0 ? p : p.slice(0, nl)).toLowerCase();
    if (progress.includes(name)) continue;
    if (onlyNames && !onlyNames.includes(name)) continue;               // archived spec: ignore annotation sections Blueprint appended
    if (!CONTRACT_SECTIONS.includes(name)) unclassified.push(name);
    let lines = logicalLines(nl < 0 ? "" : p.slice(nl + 1));
    if (name === "build steps") lines = lines.map((l) => l.replace(/^- \[[xX~ ]\]/, "- [ ]"));      // ticking a step is progress, not scope
    sections[name] = lines;
  }
  if (onlyNames) for (const n of onlyNames) if (!(n in sections)) sections[n] = [];   // a removed section (or header) is a change
  const names = Object.keys(sections).sort();
  const hash = createHash("sha256").update(JSON.stringify(names.map((n) => [n, sections[n]]))).digest("hex");
  return { hash, sections, names, unclassified };
}

/** Human-readable difference between the approved contract and the current one. */
export function contractDiff(approved: Record<string, string[]>, current: Record<string, string[]>): string {
  const out: string[] = [];
  for (const n of [...new Set([...Object.keys(approved), ...Object.keys(current)])].sort()) {
    const a = approved[n], c = current[n];
    if (!a) { out.push(`+ new section "${n}"`, ...(c ?? []).map((l) => `    + ${l}`)); continue; }
    if (!c) { out.push(`- section "${n}" removed`); continue; }
    const removed = a.filter((l) => !c.includes(l)), added = c.filter((l) => !a.includes(l));
    if (removed.length || added.length) out.push(`~ section "${n}":`, ...removed.map((l) => `    - ${l}`), ...added.map((l) => `    + ${l}`));
  }
  return out.join("\n") || "(no textual difference)";
}

export const activeSpecPath = (worktree: string): string => join(worktree, "blueprint", "context", "current-feature.md");
const readSafe = (f: string): string | null => (existsSync(f) && !lstatSync(f).isSymbolicLink() ? readFileSync(f, "utf8") : null);
export const readActiveSpec = (worktree: string): string | null => readSafe(activeSpecPath(worktree));

/** Spec archives Blueprint's /complete created on this branch (committed or still untracked). */
export function archivedSpecs(worktree: string, base: string): string[] {
  const added = changedFiles(worktree, base).filter((f) => /^blueprint\/history\/(features|fixes|rollbacks)\/[^/]+\.md$/.test(f));
  const untracked = git(worktree, ["ls-files", "--others", "--exclude-standard", "--", "blueprint/history"]).out.split("\n").filter((f) => /^blueprint\/history\/(features|fixes|rollbacks)\/[^/]+\.md$/.test(f));
  return [...new Set([...added, ...untracked])];
}

export type SpecStatus =
  | { kind: "ok"; via: "active" | "archive" }
  | { kind: "not-protected"; why: string }                       // no spec existed when the plan was approved: nothing to compare against
  | { kind: "drift"; via: "active" | "archive" | "missing"; diff: string; why: string };

export function specStatus(worktree: string, base: string, approved: { hash: string; names: string[] } | undefined, approvedSections: Record<string, string[]> | undefined, progress: string[]): SpecStatus {
  if (!approved) return { kind: "not-protected", why: "no Blueprint spec existed when the plan was approved" };
  const live = readActiveSpec(worktree);
  const liveContract = live === null ? null : parseContract(live, progress);
  if (liveContract && liveContract.hash === approved.hash) return { kind: "ok", via: "active" };
  for (const f of archivedSpecs(worktree, base)) {                          // after /complete: the verified spec was archived and the active file reset
    const text = readSafe(join(worktree, f));
    if (text !== null && parseContract(text, progress, approved.names).hash === approved.hash) return { kind: "ok", via: "archive" };
  }
  if (liveContract) return { kind: "drift", via: "active", why: "the spec's requirements, scope or acceptance criteria changed after Plan Approval", diff: contractDiff(approvedSections ?? {}, liveContract.sections) };
  return { kind: "drift", via: "missing", why: "the active spec is missing and no archived spec matching the approved contract was found", diff: "(spec file not found)" };
}
