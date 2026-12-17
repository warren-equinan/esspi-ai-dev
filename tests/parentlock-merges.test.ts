// Beta.14 Phase 8 security review: the parent edit lock and MERGE COMMITS. Phase 7 made the lock judge the lead's commits `--first-parent --no-merges` so that a sync merge of the moved
// target was not read as the lead's own edit; that opened a hole (a merge commit could carry an edit past the lock). The lock now judges every merge by its provenance in Git:
// the parents after the first must be history the target already has, and every locked path the merge changed must have the target's own version. These tests try to hide edits.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parentLockViolations } from "../plugins/esspi-ai-dev/engine/parentlock.ts";
import { activateTicket, integrateChild } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import { advanceOrigin, commitIn } from "./helpers.ts";
import { git, refused, reset, ticket } from "./ticket-helpers.ts";

const started = () => { const w = ticket(); w.submit(); w.approve(); activateTicket(w.store, "T1"); return w; };
const lead = (w: ReturnType<typeof started>) => w.store.read().tasks[w.lead.id]!;
const viol = (w: ReturnType<typeof started>): string[] => parentLockViolations(w.store.read(), lead(w));
const identity = (wt: string): void => { git(wt, "config", "user.email", "t@example.test"); git(wt, "config", "user.name", "t"); };
/** The target moves (another developer's merged PR): a locked path of a worker AND the specification change on origin/main. */
function moveTarget(w: ReturnType<typeof started>): void {
  advanceOrigin(w.f, "src/ui/from-target.ts", "export const t = 1;\n", "another developer, ui area"); advanceOrigin(w.f, "blueprint/history/other.md", "someone else's feature\n", "another developer, bookkeeping");
  git(w.f.work, "fetch", "-q", "origin");
}

test("a sync merge of the moved target, even into a worker's area and into blueprint/, is the engine's operation: no violation", () => {
  try {
    const w = started(); const wt = lead(w).worktree; identity(wt); commitIn(wt, "docs/lead-note.md", "free file\n"); moveTarget(w);
    git(wt, "merge", "--no-edit", "-q", "origin/main");
    assert.equal(git(wt, "rev-list", "--merges", "--count", `${lead(w).ticket!.forkSha}..HEAD`), "1", "a real merge commit was made");
    assert.deepEqual(viol(w), [], viol(w).join("\n"));
  } finally { reset(); }
});

test("a fast-forward sync (the lead had nothing of its own) puts the target's commits on the first-parent line: they are the target's, not the lead's", () => {
  try {
    const w = started(); const wt = lead(w).worktree; moveTarget(w); git(wt, "merge", "--ff-only", "-q", "origin/main");
    assert.equal(git(wt, "rev-parse", "HEAD"), git(wt, "rev-parse", "origin/main")); assert.deepEqual(viol(w), []);
  } finally { reset(); }
});

test("a merge of a branch the target does NOT have cannot carry an edit of a locked path past the lock", () => {
  try {
    const w = started(); const wt = lead(w).worktree; identity(wt); const main = git(wt, "rev-parse", "--abbrev-ref", "HEAD");
    git(wt, "switch", "-q", "-c", "side"); commitIn(wt, "src/ui/smuggled.ts", "export const s = 1;\n"); git(wt, "switch", "-q", main); commitIn(wt, "docs/lead.md", "x\n");
    git(wt, "merge", "--no-ff", "--no-edit", "-q", "side");
    const v = viol(w); assert.equal(v.length, 1, v.join("\n")); assert.match(v[0]!, /merge [0-9a-f]{10} brings history the target does not have and changes src\/ui\/smuggled\.ts/);
    // and the integration refuses, naming it; a worker's hand-off is not even needed to see that
    const api = w.child("api"); w.work("api", { "src/api/a.ts": "1" }); refused(() => integrateChild(w.store, "T1", api.team), "PARENT_EDIT_LOCK", /smuggled\.ts/);
  } finally { reset(); }
});

test("an 'evil merge': a merge of the target whose merge commit also edits a locked path by hand is caught (the version is not the target's)", () => {
  try {
    const w = started(); const wt = lead(w).worktree; identity(wt); commitIn(wt, "docs/lead-note.md", "free file\n"); moveTarget(w);
    git(wt, "merge", "--no-commit", "--no-ff", "-q", "origin/main"); mkdirSync(join(wt, "src/ui"), { recursive: true }); writeFileSync(join(wt, "src/ui/from-target.ts"), "export const t = 'edited inside the merge';\n"); writeFileSync(join(wt, "src/ui/new-by-hand.ts"), "x\n");
    git(wt, "add", "-A"); git(wt, "commit", "-q", "-m", "merge origin/main");
    const v = viol(w); assert.ok(v.some((x) => /from-target\.ts[\s\S]*hand edit inside the merge/.test(x) || /hand edit inside the merge[\s\S]*from-target\.ts/.test(x) || /changes src\/ui\/from-target\.ts to a version/.test(x)), v.join("\n")); assert.ok(v.some((x) => /new-by-hand\.ts/.test(x)), "a file the target does not have is also a hand edit");
  } finally { reset(); }
});

test("a merge that touches no locked path is not the lock's business, and an octopus merge with one foreign parent is judged like any other foreign merge", () => {
  try {
    const w = started(); const wt = lead(w).worktree; identity(wt); const main = git(wt, "rev-parse", "--abbrev-ref", "HEAD");
    git(wt, "switch", "-q", "-c", "docsonly"); commitIn(wt, "docs/a.md", "a\n"); git(wt, "switch", "-q", main); commitIn(wt, "docs/b.md", "b\n"); git(wt, "merge", "--no-ff", "--no-edit", "-q", "docsonly");
    assert.deepEqual(viol(w), [], "a foreign branch that only changes free files");
    git(wt, "switch", "-q", "-c", "o1"); commitIn(wt, "docs/o1.md", "1\n"); git(wt, "switch", "-q", main); git(wt, "switch", "-q", "-c", "o2"); commitIn(wt, "src/ui/o2.ts", "2\n"); git(wt, "switch", "-q", main); commitIn(wt, "docs/c.md", "c\n");
    git(wt, "merge", "--no-ff", "--no-edit", "-q", "o1", "o2"); const v = viol(w); assert.equal(v.length, 1, v.join("\n")); assert.match(v[0]!, /o2\.ts/);
  } finally { reset(); }
});

test("a merge made AFTER a worker was integrated may change that worker's area (the lock ended for it), and the engine's own integration is never a violation", () => {
  try {
    const w = started(); const wt = lead(w).worktree; identity(wt); const api = w.child("api"), ui = w.child("ui"); const main = git(wt, "rev-parse", "--abbrev-ref", "HEAD");
    w.work("api", { "src/api/a.ts": "1" }); integrateChild(w.store, "T1", api.team);
    git(wt, "switch", "-q", "-c", "side"); commitIn(wt, "src/api/lead-fix.ts", "fix\n"); git(wt, "switch", "-q", main); commitIn(wt, "docs/x.md", "x\n"); git(wt, "merge", "--no-ff", "--no-edit", "-q", "side");
    assert.deepEqual(viol(w), [], "src/api/** is free once api is integrated");
    git(wt, "switch", "-q", "-c", "side2"); commitIn(wt, "src/ui/early.ts", "too early\n"); git(wt, "switch", "-q", main); commitIn(wt, "docs/y.md", "y\n"); git(wt, "merge", "--no-ff", "--no-edit", "-q", "side2");
    assert.equal(viol(w).length, 1, "ui is still active"); void ui;
  } finally { reset(); }
});
