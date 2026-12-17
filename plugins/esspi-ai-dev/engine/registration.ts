// Build-plan registration (Beta.9): the deterministic guarantee that the feature a task builds is registered, exactly once, in blueprint/build-plan.md BEFORE development
// starts, and that Blueprint's /complete only ever CHECKS IT OFF.
//
// Why this exists: Blueprint's /complete archives the spec and checks the task's item off in the build plan, as ONE work commit that the engine validates strictly
// (only a checkbox toggle is allowed in blueprint/build-plan.md). A new feature that was never registered used to make /complete append a new, already checked line, which
// the validator (rightly) refuses: "lines were added or removed (only checking off an item is part of completion)". Nothing used to guarantee the registration; it was an
// instruction to the Planning Agent. Now the engine does it:
//   * plan-submit  computes the registration (existing item / new item / not required), reserves a free ID under the state lock, shows it in the plan the developer approves
//                  (it is part of the plan hash) and refuses a plan whose spec disagrees with it.
//   * plan approval ensures it: the exact approved line is committed in ONE path-limited commit (only blueprint/build-plan.md, everything else untouched), or the
//                  existing item is verified. Development cannot start without it (see workflow.ts).
//   * COMPLETING   (completion.ts) re-validates it after the target moved, restores a line that went missing, and sends real conflicts to the existing conflict flow.
// Nothing here calls a model, renumbers an approved feature, rewrites history or touches anything but blueprint/build-plan.md.
import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILD_PLAN_PATH, filesAtRef, kebab, parseBuildPlan, type PlanItem } from "./blueprint.ts";
import { atomicWrite } from "./fsx.ts";
import { git, gitOk, headSha } from "./git.ts";
import { readActiveSpec, specKind } from "./spec.ts";
import type { Store } from "./state.ts";
import type { Registration, State, Task } from "./types.ts";
import { EsspiError, now, shortHash } from "./util.ts";

export const REG_BEGIN = "<!-- esspi:registration:begin -->";
export const REG_END = "<!-- esspi:registration:end -->";

const ITEM_LINE = /^\s*[-*]\s*\[( |x|X)\]\s*(\d+)\.\s*\*\*(.+?)\*\*/;
const FROM = /^\*\*From build-plan:\*\*\s*(?:feature\s*)?#?(\d+)/im;

/** The feature number Blueprint's spec records (`**From build-plan:** feature 5`), if any. */
export function specFeatureId(spec: string | null): number | undefined {
  const m = spec ? FROM.exec(spec) : null;
  return m ? Number(m[1]) : undefined;
}

const readSafe = (f: string): string | null => {
  try { return existsSync(f) && !lstatSync(f).isSymbolicLink() ? readFileSync(f, "utf8") : null; } catch { return null; }
};
export const planAtHead = (wt: string): string | null => { const r = git(wt, ["show", `HEAD:${BUILD_PLAN_PATH}`]); return r.code === 0 ? r.out : null; };
export const planInWorktree = (wt: string): string | null => readSafe(join(wt, BUILD_PLAN_PATH));
export const planAtRef = (repoRoot: string, ref: string): string | null => filesAtRef(repoRoot, ref).buildPlan;

/** The raw build-plan line of an item (exactly as written), so a registration restores the very text that was approved. */
export function rawItemLine(text: string | null, id: number): string | undefined {
  for (const l of (text ?? "").split("\n")) { const m = ITEM_LINE.exec(l); if (m && Number(m[2]) === id) return l.replace(/\r$/, ""); }
  return undefined;
}

/** The next free numeric ID: above every item of every given build plan and every ID another active team has reserved. Never reuses an ID. */
export function nextFreeId(plans: Array<string | null>, reserved: Array<number | undefined> = []): number {
  let max = 0;
  for (const t of plans) for (const i of parseBuildPlan(t)) max = Math.max(max, i.id);
  for (const r of reserved) if (r !== undefined) max = Math.max(max, r);
  return max + 1;
}

const clean = (s: string): string => s.replace(/\*+/g, "").replace(/\s+/g, " ").trim();

export const DESCRIPTION_LIMIT = 140;
/** A build-plan description of at most DESCRIPTION_LIMIT characters that never ends in the middle of a word: the whole text when it fits, else the first sentence when that fits,
 *  else the longest run of whole words that leaves room for "..." (a single unbroken word longer than the limit is the only case that is cut inside a word). */
export function shortDescription(text: string, limit = DESCRIPTION_LIMIT): string {
  if (text.length <= limit) return text;
  const sentence = /^.{1,}?[.!?](?=\s|$)/.exec(text)?.[0];
  if (sentence && sentence.length <= limit && sentence.length >= 20) return sentence;
  const room = limit - 3;
  let cut = text.lastIndexOf(" ", room);                       // a space at or before `room` ends the last whole word that fits
  if (cut < 1) cut = room;
  return `${text.slice(0, cut).replace(/[\s,;:(\-–—]+$/, "")}...`;
}

/** The line ESSPI registers for a new feature: Blueprint's own format (`- [ ] N. **Title** - description`), the description taken from the spec's Goal. */
export function registrationLine(id: number, title: string, spec: string | null): string {
  const goal = spec ? /^## Goal\s*\n+([^\n#][^\n]*)/im.exec(spec)?.[1] : undefined;
  const desc = shortDescription(clean(goal ?? "")) || "Registered by ESSPI from the approved plan.";
  return `- [ ] ${id}. **${clean(title)}** - ${desc}`;
}

/** Add one line after the last top-level item (with its indented sub-items), keeping everything else byte for byte. */
export function insertLine(text: string | null, line: string): string {
  const base = text ?? "";
  if (!base.trim()) return `# Build Plan\n\n${line}\n`;
  const cr = base.includes("\r\n") ? "\r" : "";
  const lines = base.split("\n");
  let last = -1;
  lines.forEach((l, i) => { if (/^[-*]\s*\[( |x|X)\]\s*\d+\./.test(l)) last = i; });
  if (last < 0) {
    const eol = cr ? "\r\n" : "\n";
    return `${base.endsWith("\n") ? base : base + eol}${eol}${line}${cr}\n`;
  }
  let end = last;
  while (end + 1 < lines.length && /^\s+\S/.test(lines[end + 1]!)) end++;
  lines.splice(end + 1, 0, `${line}${cr}`);
  return lines.join("\n");
}

// ---- what a build plan says about one feature ---------------------------------------------------------------------------------------------------------

export type PlanVerdict =
  | { kind: "ok"; item: PlanItem }
  | { kind: "missing" }
  | { kind: "id-taken"; other: PlanItem }          // this ID belongs to a different feature
  | { kind: "title-elsewhere"; other: PlanItem }   // this feature is registered under a different ID
  | { kind: "duplicate"; ids: number[] }           // more than one entry for this feature, or the ID is used twice
  | { kind: "done-elsewhere"; other: PlanItem };   // the feature is already checked off (before this task completed it)

/** Judge a build plan against ONE feature. `expectUnchecked` = the item must still be open (before this task's own /complete). */
export function verdictFor(f: { id?: number; title: string }, text: string | null, opts: { expectUnchecked?: boolean } = {}): PlanVerdict {
  const items = parseBuildPlan(text);
  const k = kebab(f.title);
  const byId = f.id === undefined ? [] : items.filter((i) => i.id === f.id);
  const byTitle = items.filter((i) => kebab(i.title) === k);
  const mine = byId.filter((i) => kebab(i.title) === k);
  const foreign = byId.filter((i) => kebab(i.title) !== k);
  if (foreign.length) return { kind: "id-taken", other: foreign[0]! };                       // the ID belongs to another feature (whatever else is registered)
  if (byId.length > 1) return { kind: "duplicate", ids: byId.map((i) => i.id) };
  if (mine.length === 1) {
    const extra = byTitle.filter((i) => i.id !== f.id);
    if (extra.length) return { kind: "duplicate", ids: [mine[0]!.id, ...extra.map((i) => i.id)] };
    if (opts.expectUnchecked && mine[0]!.done) return { kind: "done-elsewhere", other: mine[0]! };
    return { kind: "ok", item: mine[0]! };
  }
  if (byTitle.length > 1) return { kind: "duplicate", ids: byTitle.map((i) => i.id) };
  if (byTitle.length === 1) return byTitle[0]!.done ? { kind: "done-elsewhere", other: byTitle[0]! } : { kind: "title-elsewhere", other: byTitle[0]! };
  return { kind: "missing" };
}

export function describeVerdict(v: PlanVerdict, f: { id?: number; title: string }, where: string): string {
  switch (v.kind) {
    case "ok": return `build-plan item ${v.item.id} "${v.item.title}" is registered in ${where}`;
    case "missing": return `build-plan item ${f.id ?? "?"} "${f.title}" is not in ${where}`;
    case "id-taken": return `feature ID ${f.id} belongs to "${v.other.title}" in ${where}, not to "${f.title}" (another developer or team registered it first)`;
    case "title-elsewhere": return `"${f.title}" is already registered in ${where} as item ${v.other.id} (this task's approved registration is item ${f.id})`;
    case "duplicate": return `${where} has more than one entry for "${f.title}" or its ID (items ${v.ids.join(", ")})`;
    case "done-elsewhere": return `"${v.other.title}" (item ${v.other.id}) is already checked off in ${where}: another developer has completed this feature`;
  }
}

// ---- plan-submit: compute the registration ---------------------------------------------------------------------------------------------------------------

export interface PlanCtx { targetText: string | null; wcText: string | null; others: Task[] }

/**
 * What the registration of this task's feature will be, derived from its Blueprint spec, the reservation made at `start`, the build plan on the target and the one in the
 * worktree. A fix (or a task without a feature spec) needs none. A feature already in the plan is reused; a new one gets the next free ID (kept stable once chosen).
 */
export function proposeRegistration(task: Task, spec: string | null, ctx: PlanCtx): { reg: Registration; problems: string[] } {
  const f = task.feature;
  const kind = specKind(spec);
  if (!f || kind !== "feature") {
    return { reg: { mode: "not-required", title: f?.title ?? task.title, reason: kind === "fix" ? "a fix is not a build-plan item" : "this task has no Blueprint feature spec" }, problems: [] };
  }
  const problems: string[] = [];
  const title = f.title;
  const k = kebab(title);
  const tItems = parseBuildPlan(ctx.targetText), wItems = parseBuildPlan(ctx.wcText);
  const tHit = tItems.find((i) => kebab(i.title) === k), wHit = wItems.find((i) => kebab(i.title) === k);
  const otherIds = (id: number): boolean => ctx.others.some((o) => o.feature?.id === id && kebab(o.feature.title) !== k);
  let reg: Registration;

  if (f.planned && f.id !== undefined) {
    const hit = [tHit, wHit].find((i) => i && i.id === f.id);
    if (!hit) problems.push(`build-plan item ${f.id} ("${title}") reserved for this team is no longer in ${BUILD_PLAN_PATH}; start the task again or choose another item`);
    else if (hit.done) problems.push(`build-plan item ${hit.id} ("${hit.title}") is already checked off`);
    reg = { mode: "existing", id: f.id, title: hit?.title ?? title, line: rawItemLine(ctx.targetText, f.id) ?? rawItemLine(ctx.wcText, f.id) };
  } else if (tHit) {
    // Someone (another team or developer) registered this very feature since the task started: reuse it, never create a duplicate.
    if (tHit.done) problems.push(`"${tHit.title}" (item ${tHit.id}) is already checked off on the target: this feature has been completed`);
    reg = { mode: "existing", id: tHit.id, title: tHit.title, line: rawItemLine(ctx.targetText, tHit.id) };
  } else if (wHit) {
    // The Planning Agent already wrote the line through Blueprint's /feature flow: that exact line is what gets committed.
    if (wHit.done) problems.push(`the worktree build plan already has "${wHit.title}" checked off; it must be registered unchecked`);
    const taken = tItems.find((i) => i.id === wHit.id);
    if (taken) problems.push(`feature ID ${wHit.id} is already used by "${taken.title}" on ${task.targetRef}; the new entry needs a free ID (next free: ${nextFreeId([ctx.targetText, ctx.wcText], ctx.others.map((o) => o.feature?.id))})`);
    reg = { mode: "new", id: wHit.id, title: wHit.title, line: rawItemLine(ctx.wcText, wHit.id) };
  } else {
    let id = f.id;
    const used = (n: number): boolean => tItems.some((i) => i.id === n) || wItems.some((i) => i.id === n) || otherIds(n);
    if (id === undefined || used(id)) id = nextFreeId([ctx.targetText, ctx.wcText], ctx.others.map((o) => o.feature?.id));
    reg = { mode: "new", id, title, line: registrationLine(id, title, spec) };
  }

  const specId = specFeatureId(spec);
  if (reg.id !== undefined && specId !== undefined && specId !== reg.id) {
    problems.push(`the Blueprint spec says "From build-plan: feature ${specId}", but this feature is build-plan item ${reg.id}: change the spec's header to "feature ${reg.id}" (ESSPI does not renumber features on its own)`);
  }
  return { reg, problems };
}

/** The read-only block ESSPI appends to the plan, so the registration is part of exactly what the developer approves (and of the plan hash). */
export function registrationBlock(reg: Registration, targetRef: string): string {
  const body = reg.mode === "not-required"
    ? `- **Not required:** ${reg.reason ?? "no build-plan entry is needed"}. Nothing is added to blueprint/build-plan.md.`
    : reg.mode === "existing"
      ? `- **Existing item #${reg.id} "${reg.title}"** is already in blueprint/build-plan.md (unchecked). Nothing is added; it is reused.`
      : [`- **New feature #${reg.id} "${reg.title}".** When you approve this plan, ESSPI adds exactly this line, unchecked, to blueprint/build-plan.md in its own commit (only that file):`, "", `  \`${reg.line}\``];
  return [REG_BEGIN, "## Build-plan registration (written by ESSPI; part of what you approve)", "", ...(Array.isArray(body) ? body : [body]), "",
    `- Blueprint's /complete will **check this item off**; it never adds an entry. The ID is reserved for this team and is never renumbered without a fresh plan approval (target: ${targetRef}).`, REG_END].join("\n");
}
export const stripRegistrationBlock = (text: string): string => text.replace(new RegExp(`${REG_BEGIN}[\\s\\S]*?${REG_END}\\s*`, "g"), "").trimEnd();

// ---- the engine's one build-plan commit ---------------------------------------------------------------------------------------------------------------------

/** Multiset line difference: what `after` added to and removed from `before`. */
function lineDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const count = new Map<string, number>();
  for (const l of before.split("\n")) count.set(l, (count.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after.split("\n")) { const c = count.get(l) ?? 0; if (c > 0) count.set(l, c - 1); else added.push(l); }
  const removed: string[] = [];
  for (const [l, c] of count) for (let i = 0; i < c; i++) removed.push(l);
  return { added, removed };
}

/**
 * Write blueprint/build-plan.md and commit ONLY that path (`git commit --only`): staged and unstaged changes to any other file stay exactly as they were, the index is
 * never reset, and no history is rewritten. Returns the new head.
 */
function commitBuildPlan(wt: string, content: string, message: string): string {
  mkdirSync(dirname(join(wt, BUILD_PLAN_PATH)), { recursive: true });
  atomicWrite(join(wt, BUILD_PLAN_PATH), content);
  if (git(wt, ["ls-files", "--error-unmatch", "--", BUILD_PLAN_PATH]).code !== 0) gitOk(wt, ["add", "--", BUILD_PLAN_PATH]);
  const r = git(wt, ["commit", "--only", "-q", "-m", message, "--", BUILD_PLAN_PATH], 120_000);
  if (r.code !== 0) throw new EsspiError("REGISTRATION_COMMIT", `The build-plan registration commit failed: ${(r.err || r.out).trim().slice(0, 300)}. Nothing else was changed.`);
  return headSha(wt);
}

/** Put a missing registration line back (before /complete, never inside its bookkeeping commit). Idempotent: nothing happens when the item is already there. */
export function restoreRegistration(wt: string, reg: Registration): { restored: boolean; head: string } {
  if (reg.mode === "not-required" || reg.id === undefined || !reg.line) return { restored: false, head: headSha(wt) };
  const text = planAtHead(wt);
  if (verdictFor(reg, text).kind !== "missing") return { restored: false, head: headSha(wt) };
  const head = commitBuildPlan(wt, insertLine(text, reg.line), `chore(blueprint): restore build-plan item ${reg.id} "${reg.title}" before completion`);
  return { restored: true, head };
}

function fail(code: string, msg: string): never { throw new EsspiError(code, msg); }

/**
 * Called when the developer approves the plan (inside the approval's own state write), before the task may enter DEVELOPING. Makes the approved registration a fact in
 * the committed baseline: reuses an existing item, or commits the one approved line. Refuses (and the approval is not recorded) when it cannot be done safely.
 */
export function ensureRegistration(store: Store, s: State, task: Task): void {
  const wt = task.worktree;
  if (!task.plan) return;
  if (!existsSync(wt)) fail("NO_WORKTREE", "The task's worktree is missing, so its build-plan registration cannot be verified. Run 'esspi recover' first.");
  let reg = task.registration;
  if (!reg) {                                                                        // a plan submitted before Beta.9: derive it now, from the same rules
    const p = proposeRegistration(task, readActiveSpec(wt), { targetText: planAtRef(store.ctx.repoRoot, task.targetRef), wcText: planInWorktree(wt), others: Object.values(s.tasks).filter((o) => o.id !== task.id && !["COMPLETED", "CANCELLED", "FAILED"].includes(o.state)) });
    if (p.problems.length) fail("REGISTRATION_INVALID", `The build-plan registration is not valid: ${p.problems.join("; ")}.`);
    reg = p.reg;
  }
  if (reg.mode !== "not-required") {
    const f = { id: reg.id, title: reg.title };
    const targetText = planAtRef(store.ctx.repoRoot, task.targetRef);
    const vt = verdictFor(f, targetText, { expectUnchecked: true });
    if (!["ok", "missing"].includes(vt.kind)) fail("REGISTRATION_CONFLICT", `The approved build-plan registration no longer fits ${task.targetRef}: ${describeVerdict(vt, f, task.targetRef)}. Nothing was changed and the plan is NOT approved. Revise the plan (esspi plan-submit again) so the registration is proposed afresh; ESSPI never renumbers an approved feature on its own.`);
    const headText = planAtHead(wt);
    const vh = verdictFor(f, headText, { expectUnchecked: true });
    if (vh.kind === "ok") { reg.committed = reg.committed ?? false; reg.registeredHead = headSha(wt); }
    else if (vh.kind === "missing") {
      if (reg.mode === "existing") {
        if (vt.kind !== "ok") fail("REGISTRATION_CONFLICT", `The build-plan item ${reg.id} ("${reg.title}") this task was planned against is gone from ${BUILD_PLAN_PATH}. Nothing was changed. Revise the plan or start the task again.`);
        reg.registeredHead = headSha(wt);                                           // on the target, not yet merged into the branch: a later sync brings it; nothing to add
      } else {
        const wc = planInWorktree(wt);
        let content: string;
        if (wc === null || wc === headText) content = insertLine(headText, reg.line!);
        else {
          const d = lineDiff(headText ?? "", wc);
          if (d.removed.length === 0 && d.added.length === 1 && d.added[0]!.replace(/\r$/, "") === reg.line) content = wc;
          else return fail("REGISTRATION_DIRTY", `${BUILD_PLAN_PATH} has uncommitted changes other than the one line this plan registers (${[...d.added.map((l) => `+ ${l}`), ...d.removed.map((l) => `- ${l}`)].slice(0, 3).join(" | ").slice(0, 200)}). ESSPI never commits anything the developer did not approve. Commit or revert them, or revise the plan. The plan is NOT approved.`);
        }
        reg.registeredHead = commitBuildPlan(wt, content, `chore(blueprint): register build-plan item ${reg.id} "${reg.title}"`);
        reg.committed = true;
        store.event("registration-committed", { task: task.id, id: reg.id, title: reg.title, head: shortHash(reg.registeredHead) });
      }
    } else fail("REGISTRATION_CONFLICT", `The branch's build plan does not match the approved registration: ${describeVerdict(vh, f, "this branch")}. Nothing was changed and the plan is NOT approved.`);
    if (task.feature && reg.id !== undefined) task.feature = { ...task.feature, id: reg.id };
  }
  reg.registeredFor = task.plan.hash;
  reg.registeredAt = now();
  task.registration = reg;
  store.event("registration-ensured", { task: task.id, mode: reg.mode, id: reg.id, committed: Boolean(reg.committed) });
}

/** Last look at the freshly fetched target: this task's feature must not have been registered under another ID, taken by another feature, or completed by someone else. */
export function assertRegistrationFreeOnTarget(store: Store, task: Task, what: string): void {
  const reg = task.registration;
  if (!reg || reg.mode === "not-required") return;
  const f = { id: reg.id, title: reg.title };
  const v = verdictFor(f, planAtRef(store.ctx.repoRoot, task.targetRef), { expectUnchecked: true });
  if (v.kind !== "ok" && v.kind !== "missing") {
    throw new EsspiError("REGISTRATION_CONFLICT", `${what}: ${describeVerdict(v, f, task.targetRef)}. Nothing was pushed. Synchronize ('esspi sync team${task.team}') and resolve it through the existing conflict flow; ESSPI never renumbers an approved feature or creates a duplicate entry.`);
  }
}

/** The exact recovery procedure shown when the registration is missing AFTER Blueprint's /complete already archived the spec. Uses only existing mechanisms. */
export function recoveryProcedure(task: Task, reg: Registration | undefined, found: string): string {
  const id = reg?.id ?? task.feature?.id;
  const title = reg?.title ?? task.feature?.title ?? task.title;
  return [
    `${found}.`,
    "Blueprint's /complete already archived this feature, so it must NOT be run again and the committed history is never rewritten by ESSPI.",
    `Recovery (existing mechanisms only): 1) tell the developer exactly this; 2) run 'esspi complete-fail team${task.team} --reason "<this diagnosis>" --needs-changes' (it invalidates the approval and opens the revision loop; no token is needed once the lease is gone);`,
    `3) propose ONE revision: set build-plan item ${id ?? "?"} "${title}" to checked ([x]) in blueprint/build-plan.md and change nothing else; 4) on Revision Approval apply exactly that, then sync, verify, report and ask for PR Creation Approval again; the completion is then adopted from Git evidence (no second archive, no second /complete).`,
  ].join(" ");
}
