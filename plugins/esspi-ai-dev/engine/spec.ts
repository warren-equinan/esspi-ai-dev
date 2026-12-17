// Spec contract protection. ESSPI observes AI Blueprint's feature spec (blueprint/context/current-feature.md); it never writes to it and does not
// replace it. What the developer approves at Plan Approval includes the spec's CONTRACT: goal, scope, build steps with their "Done when" criteria,
// files/areas, data contracts and testing. The ONLY edits that never count are the ones PROGRESS_EDITS_RULE lists: a build step's checkbox, the header's Status / Build
// attempt / Branch lines, and the "Build loop" and "Notes for the AI" sections. A note written anywhere else (for example as a line under a build step) IS a change of
// contract. If the contract changes, the task returns to the plan gate for a fresh approval.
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

/** A build step starts with a checkbox or a number; every other entry of "build steps" (a sub-bullet, a note, a paragraph) belongs to the step in front of it. */
const STEP_START = /^(- \[[ xX~]\]|\d+[.)])\s/;
/** The 1-based number of the build step an entry belongs to (0 = in front of the first step). */
function owningStep(lines: string[], index: number): number {
  let n = 0;
  for (let i = 0; i <= index; i++) if (STEP_START.test(lines[i]!)) n++;
  return n;
}

/**
 * Human-readable difference between the approved contract and the current one. With `where`, every changed entry of "build steps" says which step it belongs to
 * ("step 3"), so the exact lines to undo can be found without searching the whole spec.
 */
export function contractDiff(approved: Record<string, string[]>, current: Record<string, string[]>, where = false): string {
  const out: string[] = [];
  const tag = (n: string, lines: string[], l: string): string => { if (!where || n !== "build steps") return ""; const s = owningStep(lines, lines.indexOf(l)); return s ? `[step ${s}] ` : "[before step 1] "; };
  for (const n of [...new Set([...Object.keys(approved), ...Object.keys(current)])].sort()) {
    const a = approved[n], c = current[n];
    if (!a) { out.push(`+ new section "${n}"`, ...(c ?? []).map((l) => `    + ${l}`)); continue; }
    if (!c) { out.push(`- section "${n}" removed`); continue; }
    const removed = a.filter((l) => !c.includes(l)), added = c.filter((l) => !a.includes(l));
    if (removed.length || added.length) out.push(`~ section "${n}":`, ...removed.map((l) => `    - ${tag(n, a, l)}${l}`), ...added.map((l) => `    + ${tag(n, c, l)}${l}`));
  }
  return out.join("\n") || "(no textual difference)";
}

/**
 * What a developer or agent may change in the spec while the plan stays approved, and where notes and evidence go instead. This is the ONE statement of the rule: the team
 * skill, the Planning and Development agents and every rejection message use it, so they cannot disagree. (Everything else is part of the approved contract.)
 */
export const PROGRESS_EDITS_RULE = [
  "Allowed progress edits to the spec without a new Plan Approval: tick or untick a build step's checkbox; change the header's Status, Build attempt or Branch lines; write anything under \"## Build loop\" or \"## Notes for the AI\" (and under a section named in config specProgressSections).",
  "Not progress: any other added, removed or reworded line, including a note, result or sub-bullet written inside \"## Build steps\" (or under a step's Done when). Put notes under \"## Notes for the AI\" or in <runDir>/dev-notes.md, and test evidence in the checks of 'esspi verify-record'.",
].join("\n");

/** True when the difference contains an entry that is not a build step itself, added inside "build steps": the usual way a progress note ends up in the contract. */
export function addedNoteInSteps(approved: Record<string, string[]>, current: Record<string, string[]>): boolean {
  const a = approved["build steps"], c = current["build steps"];
  return Boolean(a && c && c.some((l) => !a.includes(l) && !STEP_START.test(l)));
}

/** The text a rejection carries: why, the exact difference with step numbers, and (when it explains the cause) how to undo or relocate it. */
export function driftText(d: { why: string; diff: string; hint?: string }): string { return [d.why, d.diff, d.hint].filter(Boolean).join("\n"); }

const driftHint = (approved: Record<string, string[]> | undefined, current: Record<string, string[]>): string =>
  `${addedNoteInSteps(approved ?? {}, current) ? "A note or sub-item was added inside \"Build steps\", which is part of the approved contract. " : ""}${PROGRESS_EDITS_RULE}\nRemove the lines marked + (restore those marked -) and run 'esspi spec-check' to confirm; only a real change of requirements needs a new plan.`;

export const activeSpecPath = (worktree: string): string => join(worktree, "blueprint", "context", "current-feature.md");
const readSafe = (f: string): string | null => (existsSync(f) && !lstatSync(f).isSymbolicLink() ? readFileSync(f, "utf8") : null);
export const readActiveSpec = (worktree: string): string | null => readSafe(activeSpecPath(worktree));

const ARCHIVE_PATH = /^blueprint\/history\/(features|fixes|rollbacks)\/[^/]+\.md$/;

/**
 * Spec archives Blueprint's /complete created on this branch, in ANY stage of its commit dance: committed, staged (git add, waiting for the commit approval),
 * modified in the working tree, or still untracked. An archive that already exists on the target branch is some earlier work's history and is not listed
 * unless this branch changed it.
 */
export function archivedSpecs(worktree: string, base: string): string[] {
  const lines = (args: string[]): string[] => git(worktree, args).out.split("\n").map((f) => f.trim()).filter(Boolean);
  const all = [
    ...changedFiles(worktree, base),                                                                  // committed on this branch
    ...lines(["diff", "--cached", "--name-only", "--no-renames"]),                                   // staged
    ...lines(["diff", "--name-only", "--no-renames"]),                                               // modified, tracked
    ...lines(["ls-files", "--others", "--exclude-standard", "--", "blueprint/history"]),            // untracked
  ];
  return [...new Set(all.filter((f) => ARCHIVE_PATH.test(f)))].sort();
}

/** The one-line comment Blueprint's /complete appends to an archive, right after the original spec bytes and two LF bytes. */
const ANNOTATION = /^<!-- blueprint:completion (\{.*\}) -->[ \t\r]*$/m;

export type ArchiveSplit = { ok: true; spec: string; annotated: boolean } | { ok: false; why: string };

/**
 * Separate an archive into the ORIGINAL spec and Blueprint's own appended material. Only text before the annotation is the spec: the annotation, Findings,
 * Independent review and try-guide are never contract. When the annotation records the spec's byte length and SHA-256 (Blueprint's completion archive does) they
 * must match the text in front of it: an archive whose spec bytes were edited after /complete is rejected here, independently of the contract comparison.
 * A legacy archive with no annotation, or an annotation without those fields, is accepted for this step and judged by the contract comparison alone.
 */
export function splitArchive(text: string): ArchiveSplit {
  const m = ANNOTATION.exec(text);
  if (!m) return { ok: true, spec: text, annotated: false };
  let note: { specBytes?: unknown; specSha256?: unknown };
  try { note = JSON.parse(m[1]!) as typeof note; } catch { return { ok: false, why: "the archive's completion annotation is not valid JSON" }; }
  if (note === null || typeof note !== "object") return { ok: false, why: "the archive's completion annotation is not an object" };
  const spec = text.slice(0, m.index);
  const between = spec.length;                                                                       // everything before the comment: spec bytes + the two LF separator bytes
  if (note.specBytes === undefined && note.specSha256 === undefined) return { ok: true, spec, annotated: true };
  if (typeof note.specBytes !== "number" || !Number.isInteger(note.specBytes) || note.specBytes < 0 || typeof note.specSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(note.specSha256)) {
    return { ok: false, why: "the archive's completion annotation has malformed specBytes or specSha256" };
  }
  const head = Buffer.from(text.slice(0, between), "utf8");
  if (note.specBytes > head.length) return { ok: false, why: `the archive is shorter than the ${note.specBytes} spec bytes its annotation records` };
  const original = head.subarray(0, note.specBytes);
  if (createHash("sha256").update(original).digest("hex") !== note.specSha256.toLowerCase()) return { ok: false, why: "the archived spec's bytes do not match the SHA-256 recorded in its completion annotation (the archive was edited after /complete)" };
  if (head.subarray(note.specBytes).toString("utf8").trim() !== "") return { ok: false, why: "unexpected text between the archived spec and its completion annotation" };
  return { ok: true, spec: original.toString("utf8"), annotated: true };
}

/**
 * True for a missing or empty active file, Blueprint's canonical reset stub, or any placeholder with no work item in it: no `##` section and no `# Feature:`, `# Fix:`
 * or `# Rollback:` heading. Anything with a section or such a heading is a real work item, so a rewritten spec can never borrow an archive's approval.
 */
export const isResetStub = (md: string | null): boolean => md === null || md.trim() === "" || (!/^## /m.test(md) && !/^# (Feature|Fix|Rollback)\b/im.test(md));

export type SpecStatus =
  | { kind: "ok"; via: "active" | "archive"; archive?: string }
  | { kind: "not-protected"; why: string }                       // no spec existed when the plan was approved: nothing to compare against
  | { kind: "drift"; via: "active" | "archive" | "missing"; diff: string; why: string; hint?: string; searched?: string[] };

export function specStatus(worktree: string, base: string, approved: { hash: string; names: string[] } | undefined, approvedSections: Record<string, string[]> | undefined, progress: string[]): SpecStatus {
  if (!approved) return { kind: "not-protected", why: "no Blueprint spec existed when the plan was approved" };
  const live = readActiveSpec(worktree);
  const liveContract = live === null ? null : parseContract(live, progress);
  if (liveContract && liveContract.hash === approved.hash) return { kind: "ok", via: "active" };
  // A real work item in the active file that differs from what was approved is a change of requirements, whatever sits in the history folder.
  if (liveContract && !isResetStub(live)) return { kind: "drift", via: "active", why: "the spec's requirements, scope or acceptance criteria changed after Plan Approval", diff: contractDiff(approvedSections ?? {}, liveContract.sections, true), hint: driftHint(approvedSections, liveContract.sections) };
  // After /complete the verified spec was archived and the active file reset to Blueprint's stub: the archive must match the approved contract on its own.
  const searched = archivedSpecs(worktree, base);
  const problems: string[] = []; let nearest: Record<string, string[]> | undefined;
  for (const f of searched) {
    const text = readSafe(join(worktree, f));
    if (text === null) continue;
    const split = splitArchive(text);
    if (!split.ok) { problems.push(`${f}: ${split.why}`); continue; }
    const c = parseContract(split.spec, progress, approved.names);
    if (c.hash === approved.hash) return { kind: "ok", via: "archive", archive: f };
    nearest ??= c.sections; problems.push(`${f}: its spec differs from the approved contract`);
  }
  if (nearest) return { kind: "drift", via: "archive", why: `the archived spec differs from the approved contract (${problems.join("; ")})`, diff: contractDiff(approvedSections ?? {}, nearest, true), hint: driftHint(approvedSections, nearest), searched };
  if (problems.length) return { kind: "drift", via: "archive", why: `no usable archived spec: ${problems.join("; ")}`, diff: "(archive rejected before comparison)", searched };
  return { kind: "drift", via: "missing", why: searched.length ? "the active spec was reset and no readable archived spec was found" : "Blueprint's active spec is missing or was reset, and no archived spec was found under blueprint/history/{features,fixes,rollbacks}/", diff: "(spec file not found)", searched };
}

// ---- completion helpers (Beta.8) -----------------------------------------------------------------------------------------------------------------------

export interface CompletionAnnotation { schemaVersion?: number; branch?: string; head?: string; baseCommit?: string; sourceTree?: string; landing?: string; specSha256?: string; specBytes?: number }

/** The fields of Blueprint's completion annotation comment, or null when the archive has none (or it is not valid JSON). */
export function parseAnnotation(text: string): CompletionAnnotation | null {
  const m = ANNOTATION.exec(text);
  if (!m) return null;
  try { const j = JSON.parse(m[1]!) as CompletionAnnotation; return j && typeof j === "object" ? j : null; } catch { return null; }
}

/** "feature" or "fix" from the spec's own heading (Blueprint 1.17 has no other kinds). */
export function specKind(md: string | null): "feature" | "fix" | null {
  if (!md) return null;
  if (/^# Fix\b/im.test(md)) return "fix";
  if (/^# Feature\b/im.test(md)) return "feature";
  return null;
}

/** Where the spec's own Design reference / scope text names the throwaway prototypes folder. Only then may /complete's cleanup delete it. */
export function namesPrototypes(sections: Record<string, string[]> | undefined): boolean {
  if (!sections) return false;
  return Object.entries(sections).some(([name, lines]) => name !== "(feature)" && lines.some((l) => /(^|[\s`'"(/])prototypes\//i.test(l)));
}
