// Beta.14 Phase 2: worker scope validation, against real Git repositories. The check reads commits and the working tree, never the worker's report.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkWorkerScope, type ScopeInput } from "../plugins/esspi-ai-dev/engine/workerscope.ts";
import { makeFixture, sh } from "./helpers.ts";

const put = (root: string, rel: string, body = "x\n"): void => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };
const commit = (w: string, msg = "work"): string => { sh(w, "add", "-A"); sh(w, "commit", "-q", "-m", msg); return sh(w, "rev-parse", "HEAD"); };

function repo() {
  const f = makeFixture(); const w = f.work;
  for (const [p, c] of [["src/api/a.ts", "a\n"], ["src/api/readme.md", "r\n"], ["src/ui/u.ts", "u\n"], ["src/shared/types.ts", "t\n"], ["docs/d.md", "d\n"]] as const) put(w, p, c);
  commit(w, "base"); const fork = sh(w, "rev-parse", "HEAD"); sh(w, "checkout", "-q", "-b", "child");
  const check = (extra: Partial<ScopeInput> = {}) => checkWorkerScope({ repo: w, forkSha: fork, head: "HEAD", ownership: ["src/api/**"], readOnly: ["src/shared/**"], ...extra });
  return { f, w, fork, check };
}
const has = (r: { violations: string[] }, re: RegExp): void => assert.ok(r.violations.some((v) => re.test(v)), `no violation matched ${re}; got:\n${r.violations.join("\n")}`);

test("work inside the owned paths passes: edits, additions, deletions, mode changes, nested directories", () => {
  const { w, check } = repo();
  assert.deepEqual(check(), { ok: true, violations: [], changed: [], commits: 0 }, "no work yet is fine");
  put(w, "src/api/a.ts", "a2\n"); put(w, "src/api/new/deep/b.ts"); commit(w, "one");
  sh(w, "rm", "-q", "src/api/readme.md"); chmodSync(join(w, "src/api/a.ts"), 0o755); commit(w, "two");
  const r = check(); assert.equal(r.ok, true, r.violations.join("\n")); assert.equal(r.commits, 2); assert.deepEqual(r.changed, ["src/api/a.ts", "src/api/new/deep/b.ts", "src/api/readme.md"]);
});

test("anything outside ownership is refused, by commit and by kind of change; read-only paths are named as such", () => {
  const { w, check } = repo();
  put(w, "src/ui/u.ts", "hacked\n"); put(w, "src/ui/extra.ts"); sh(w, "rm", "-q", "docs/d.md"); put(w, "src/shared/types.ts", "changed\n"); put(w, "package.json", "{}\n"); commit(w, "bad");
  const r = check(); assert.equal(r.ok, false);
  has(r, /changes src\/ui\/u\.ts, which this worker does not own/); has(r, /adds src\/ui\/extra\.ts/); has(r, /deletes docs\/d\.md/); has(r, /changes src\/shared\/types\.ts, which is read-only for this worker/); has(r, /changes package\.json/);
  assert.match(r.violations[0]!, /^commit [0-9a-f]{10}:/, "each violation says which commit");
});

test("a rename is a delete plus an add: both ends must be owned", () => {
  const { w, check } = repo();
  sh(w, "mv", "src/api/a.ts", "src/api/moved.ts"); commit(w, "inside"); assert.equal(check().ok, true);
  sh(w, "mv", "src/api/moved.ts", "src/ui/moved.ts"); commit(w, "out");
  const r = check(); assert.equal(r.ok, false); has(r, /adds src\/ui\/moved\.ts/);
  const { w: w2, check: check2 } = repo(); sh(w2, "mv", "src/ui/u.ts", "src/api/u.ts"); commit(w2, "in");
  const r2 = check2(); assert.equal(r2.ok, false); has(r2, /deletes src\/ui\/u\.ts/);                       // moving someone else's file INTO owned territory still deletes theirs
});

test("symbolic links and submodule links are refused even inside owned paths", () => {
  const { w, check } = repo();
  symlinkSync("../ui/u.ts", join(w, "src/api/link")); commit(w, "link");
  const r = check(); assert.equal(r.ok, false); has(r, /a symbolic link is not allowed: src\/api\/link/);
  const b = repo(); sh(b.w, "update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},src/api/sub`); sh(b.w, "commit", "-q", "-m", "gitlink");
  const r2 = b.check(); assert.equal(r2.ok, false); has(r2, /a submodule link is not allowed: src\/api\/sub/);
  const c = repo(); symlinkSync("/etc/passwd", join(c.w, "src/api/untracked-link")); const r3 = c.check(); assert.equal(r3.ok, false, "an uncommitted link is caught too"); has(r3, /uncommitted: a symbolic link is not allowed/);
  const d = repo(); put(d.w, "src/api/ok.ts"); put(d.w, ".gitmodules", "[submodule]\n"); commit(d.w, "mods"); assert.equal(d.check({ ownership: ["src/api/**", ".gitmodules"] }).ok, false, ".gitmodules is never allowed, even if owned");
});

test("protected folders are refused whatever the ownership says (defence in depth against a bad pattern)", () => {
  const { w, check } = repo();
  put(w, ".claude/settings.json", "{}\n"); put(w, "blueprint/build-plan.md", "x\n"); put(w, ".esspi/run/x", "x\n"); put(w, "Blueprint/other", "x\n");
  sh(w, "add", "-A", "-f"); sh(w, "commit", "-q", "-m", "protected");
  const r = check({ ownership: ["**"] }); assert.equal(r.ok, false);
  for (const p of [".claude", "blueprint", ".esspi", "Blueprint"]) has(r, new RegExp(`under ${p}/, which workers never change`));
});

test("paths that could collide or confuse: case, Unicode form, control characters, backslashes", () => {
  const { w, check } = repo();
  put(w, "src/api/README.md", "dup\n"); commit(w, "case");                                                // readme.md already exists in the fork
  has(check(), /src\/api\/README\.md collides with src\/api\/readme\.md under case or Unicode folding/);
  const b = repo(); put(b.w, "src/api/café.ts"); commit(b.w, "nfd"); has(b.check(), /not in Unicode NFC form/);
  const c = repo(); put(c.w, "src/api/we‮ird.ts"); commit(c.w, "bidi"); has(c.check(), /control or invisible character/);
  const d = repo(); put(d.w, "src/api/new\nline.ts"); commit(d.w, "newline"); has(d.check(), /control or invisible character/);
  const e = repo(); put(e.w, "src/api/back\\slash.ts"); commit(e.w, "bs"); has(e.check(), /backslash/);
  const f = repo(); put(f.w, "src/api/A.ts"); put(f.w, "src/api/a.TS"); commit(f.w, "two spellings added"); has(f.check(), /collides with/);
  const g = repo(); put(g.w, "src/Api/x.ts"); commit(g.w, "dir case"); has(g.check(), /differs from an owned path only by letter case or Unicode form/);
});

test("uncommitted work is checked: modified, staged, deleted and untracked paths", () => {
  const { w, check } = repo();
  put(w, "src/api/a.ts", "fine\n"); assert.equal(check().ok, true, "an owned edit that is not committed yet is fine");
  put(w, "src/ui/u.ts", "unstaged\n"); has(check(), /uncommitted: changes src\/ui\/u\.ts/);
  sh(w, "checkout", "--", "src/ui/u.ts"); assert.equal(check().ok, true);
  put(w, "docs/new.md"); has(check(), /uncommitted: adds docs\/new\.md/); sh(w, "add", "docs/new.md"); has(check(), /uncommitted: adds docs\/new\.md/, ); sh(w, "reset", "-q", "docs/new.md"); rmSync(join(w, "docs/new.md"));
  rmSync(join(w, "docs/d.md")); has(check(), /uncommitted: deletes docs\/d\.md/); sh(w, "checkout", "--", "docs/d.md");
  put(w, "src/api/sub/deep/new.ts"); assert.equal(check().ok, true, "untracked files are listed one by one, not as a folder");
  assert.equal(check({ worktree: false }).ok, true); put(w, "elsewhere.txt"); assert.equal(check({ worktree: false }).ok, true, "committed work only, when asked"); assert.equal(check().ok, false);
});

test("merging the ticket branch in is allowed; any other merge is not; what a merge adds by hand is held to the rules", () => {
  const { w, f, fork, check } = repo();
  put(w, "src/api/a.ts", "child work\n"); commit(w, "child 1");
  sh(w, "checkout", "-q", "main"); put(w, "docs/d.md", "ticket branch moved\n"); put(w, "src/shared/types.ts", "contract v2\n"); const ticketHead = commit(w, "ticket branch moves on");
  sh(w, "checkout", "-q", "child"); sh(w, "merge", "-q", "--no-ff", "-m", "sync", "main");
  const ok = check({ parentHead: ticketHead }); assert.equal(ok.ok, true, ok.violations.join("\n")); assert.equal(ok.commits, 2, "the worker's commit and its sync merge are judged; the ticket branch's own commit is not (it edits docs/ and the contract, which the worker may not)");
  const noParent = check(); assert.equal(noParent.ok, false, "without knowing the ticket branch, a merge cannot be recognised as one"); has(noParent, /second parent is not in the ticket branch/);
  // a merge of something that is NOT in the ticket branch
  sh(w, "checkout", "-q", "-b", "stranger", fork); put(w, "src/ui/u.ts", "from elsewhere\n"); commit(w, "elsewhere");
  sh(w, "checkout", "-q", "child"); sh(w, "merge", "-q", "--no-ff", "-m", "bad merge", "stranger");
  const bad = check({ parentHead: ticketHead }); assert.equal(bad.ok, false); has(bad, /second parent is not in the ticket branch/);
  void f;
});

test("an 'evil merge' that smuggles in changes no parent had is judged path by path", () => {
  const { w, check } = repo();
  put(w, "src/api/a.ts", "child\n"); commit(w, "child");
  sh(w, "checkout", "-q", "main"); put(w, "docs/d.md", "moved\n"); const ticketHead = commit(w, "ticket moves");
  sh(w, "checkout", "-q", "child"); sh(w, "merge", "-q", "--no-ff", "--no-commit", "main");
  put(w, "src/ui/u.ts", "smuggled\n"); put(w, "src/api/fine.ts", "ok\n"); sh(w, "add", "-A"); sh(w, "commit", "-q", "-m", "sync (with extras)");
  const r = check({ parentHead: ticketHead }); assert.equal(r.ok, false); has(r, /\(merge\): changes src\/ui\/u\.ts, which this worker does not own/);
  assert.ok(!r.violations.some((v) => /fine\.ts/.test(v)), "an owned path added in the merge is fine");
  assert.ok(!r.violations.some((v) => /docs\/d\.md/.test(v)), "what simply came from the ticket branch is not the worker's change");
});

test("an octopus merge, a root commit and rewritten history are refused", () => {
  const { w, fork, check } = repo();
  sh(w, "checkout", "-q", "main"); put(w, "docs/m.md"); const m1 = commit(w, "m1"); sh(w, "checkout", "-q", "-b", "other", fork); put(w, "docs/o.md"); commit(w, "o1");
  sh(w, "checkout", "-q", "child"); sh(w, "merge", "-q", "--no-ff", "-m", "octopus", "main", "other");
  has(check({ parentHead: m1 }), /not "bring the ticket branch up to date"/);
  const r = repo(); sh(r.w, "checkout", "-q", "--orphan", "fresh"); sh(r.w, "rm", "-rfq", "."); put(r.w, "src/api/a.ts"); sh(r.w, "add", "-A"); sh(r.w, "commit", "-q", "-m", "orphan");
  const res = r.check(); assert.equal(res.ok, false); has(res, /no longer descends from its fork commit/);
  const x = repo(); put(x.w, "src/api/a.ts", "v2\n"); commit(x.w, "w"); sh(x.w, "checkout", "-q", "main"); sh(x.w, "checkout", "-q", "-B", "child", x.fork); put(x.w, "src/api/a.ts", "other\n"); commit(x.w, "rewritten");
  assert.equal(x.check({ forkSha: x.fork }).ok, true, "a rewrite that still descends from the fork is just different work, judged as such");
  assert.equal(x.check({ forkSha: "f".repeat(40) }).ok, false, "an unknown fork commit is not trusted");
});

test("bad input fails closed: no ownership, a short fork id, a missing head", () => {
  const { check } = repo();
  const a = check({ ownership: [] }); assert.equal(a.ok, false); has(a, /grants no ownership/);
  const b = check({ forkSha: "abc" }); assert.equal(b.ok, false); has(b, /not a full commit id/);
  const c = check({ head: "no-such-branch" }); assert.equal(c.ok, false); has(c, /cannot be found/);
  const d = check({ parentHead: "no-such" }); assert.equal(d.ok, false); has(d, /ticket branch head cannot be found/);
});

test("many problems are capped, not unbounded", () => {
  const { w, check } = repo();
  for (let i = 0; i < 60; i++) put(w, `docs/f${i}.md`); commit(w, "many");
  const r = check(); assert.equal(r.ok, false); assert.equal(r.violations.length, 40, "at most 40 violations are listed"); assert.equal(r.changed.length, 60, "but every changed path is still counted");
});
