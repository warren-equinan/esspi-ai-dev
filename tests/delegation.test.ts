// Beta.14 Phase 2: delegation.json schema and validators. Pure functions: no repository, no state, no model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canon, globMatch, hashOf, patternCovers, patternProblem, patternsOverlap, validateProposal, type ValidateCtx } from "../plugins/esspi-ai-dev/engine/delegation.ts";

const CTX: ValidateCtx = { maxTeams: 3, planFiles: ["src/**", "docs/**", "tests/**"] };
const base = (): any => ({
  v: 1, ticketId: "ABC-123", criteria: ["C1", "C2", "C3"],
  contracts: ["src/shared/types.ts"],
  children: [
    { key: "api", title: "API endpoint", summary: "Add the endpoint", ownership: ["src/api/**"], readOnly: ["src/shared/**"], dependsOn: [], criteria: ["C1", "C2"] },
    { key: "ui", title: "UI form", ownership: ["src/ui/**", "tests/ui/**"], dependsOn: ["api"], criteria: ["C3"] },
  ],
  integrationOrder: ["api", "ui"],
});
const errorsOf = (mut: (p: any) => void, ctx: ValidateCtx = CTX): string[] => { const p = base(); mut(p); const v = validateProposal(p, ctx); assert.equal(v.ok, false, "expected the proposal to be refused"); return v.ok ? [] : v.errors; };
const refuses = (mut: (p: any) => void, re: RegExp, ctx?: ValidateCtx): void => { const e = errorsOf(mut, ctx); assert.ok(e.some((x) => re.test(x)), `no error matched ${re}; got:\n${e.join("\n")}`); };

test("a well-formed proposal is accepted, and its hash is the same however the JSON was written", () => {
  const v = validateProposal(base(), CTX); assert.equal(v.ok, true);
  const shuffled = JSON.parse(JSON.stringify(base(), (_k, val) => (val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).reverse()) : val)));
  const w = validateProposal(shuffled, CTX); assert.equal(w.ok, true);
  if (v.ok && w.ok) { assert.equal(v.hash, w.hash, "key order does not change the hash"); assert.match(v.hash, /^[0-9a-f]{64}$/); }
  const changed = base(); changed.children[0].ownership = ["src/api/**", "src/extra/**"];
  const x = validateProposal(changed, CTX); assert.equal(x.ok, true); if (v.ok && x.ok) assert.notEqual(v.hash, x.hash, "any change to the split changes the hash the person approved");
  assert.equal(canon({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}'); assert.equal(hashOf({ a: 1 }), hashOf({ a: 1 }));
});

test("every problem is reported together, not one per attempt", () => {
  const e = errorsOf((p) => { p.v = 2; p.ticketId = "bad id!"; p.children[0].key = "API"; p.children[1].ownership = []; p.integrationOrder = ["x"]; });
  assert.ok(e.length >= 4, e.join("\n"));
});

test("shape: not an object, unknown fields, wrong types", () => {
  for (const x of [null, [], "x", 3]) assert.equal(validateProposal(x, CTX).ok, false);
  refuses((p) => { p.extra = 1; }, /unknown field 'extra'/);
  refuses((p) => { p.children[0].approved = true; }, /unknown field 'approved'/);
  refuses((p) => { p.children = "x"; }, /children must be an array/);
  refuses((p) => { p.children[0] = 5; }, /children\[0\] must be an object/);
  refuses((p) => { p.criteria = []; }, /criteria must be 1 to/);
  refuses((p) => { p.criteria = ["C1", "C1"]; }, /duplicates/);
  refuses((p) => { p.children[0].title = ""; }, /title/);
  refuses((p) => { p.children[0].title = "a\u202eb"; }, /title/);
});

test("child count: at least two (one worker is an ordinary team), at most ticket.maxTeams", () => {
  refuses((p) => { p.children = [p.children[0]]; p.integrationOrder = ["api"]; p.children[0].criteria = ["C1", "C2", "C3"]; }, /ordinary team task/);
  refuses((p) => { p.children = []; }, /at least 2/);
  const many = (n: number) => (p: any) => { p.children = Array.from({ length: n }, (_, i) => ({ key: `w${i}`, title: `W${i}`, ownership: [`src/w${i}/**`], criteria: i === 0 ? ["C1", "C2", "C3"] : ["C1"] })); p.integrationOrder = p.children.map((c: any) => c.key); };
  refuses(many(4), /4 children exceed the limit of 3/);
  assert.equal(validateProposal((() => { const p = base(); many(4)(p); return p; })(), { ...CTX, maxTeams: 4 }).ok, true, "raising ticket.maxTeams allows it");
  refuses(many(9), /exceed the limit/, { ...CTX, maxTeams: 20 });                                      // never above the hard cap of 8
});

test("keys: lowercase words, unique", () => {
  for (const k of ["API", "1x", "a_b", "a b", "", "x".repeat(25), "../x"]) refuses((p) => { p.children[0].key = k; p.integrationOrder = [k, "ui"]; p.children[1].dependsOn = []; }, /key must be a lowercase word/);
  refuses((p) => { p.children[1].key = "api"; p.integrationOrder = ["api", "api"]; p.children[1].dependsOn = []; }, /used twice/);
});

test("dependencies: known, not self, no cycles; integration order lists every child once, dependencies first", () => {
  refuses((p) => { p.children[1].dependsOn = ["nope"]; }, /unknown child 'nope'/);
  refuses((p) => { p.children[0].dependsOn = ["api"]; }, /depends on itself/);
  refuses((p) => { p.children[0].dependsOn = ["ui"]; }, /cycle among: api, ui|cycle among: ui, api/);
  refuses((p) => { p.integrationOrder = ["ui", "api"]; }, /puts 'ui' before its dependency 'api'/);
  refuses((p) => { p.integrationOrder = ["api"]; }, /every child key exactly once/);
  refuses((p) => { p.integrationOrder = ["api", "ui", "ui"]; }, /every child key exactly once/);
  refuses((p) => { p.integrationOrder = ["api", "zzz"]; }, /every child key exactly once/);
  refuses((p) => { p.integrationOrder = "api,ui"; }, /integrationOrder must list/);
  const three = (p: any) => { p.children.push({ key: "db", title: "DB", ownership: ["src/db/**"], dependsOn: ["ui"], criteria: ["C1"] }); p.children[0].dependsOn = ["db"]; p.integrationOrder = ["api", "ui", "db"]; };
  refuses(three, /cycle/);
});

test("path patterns: anything that could escape, alias, or touch a protected folder is refused", () => {
  const bad: Array<[string, RegExp]> = [
    ["/etc/passwd", /relative/], ["C:/x", /relative/], ["~/x", /relative/], ["../x", /'\.\.'/], ["src/../x", /'\.\.'/], ["src/./x", /'\.\.'/], ["src\\x", /backslash/], ["-rf", /start with '-'/], ["src//x", /empty path segment/],
    ["src/x/", /end with '\/'/], ["src/a\u0000b", /control/], ["src/a\nb", /control/], ["src/a\u202eb", /control/], ["src/caf\u0065\u0301.ts", /NFC/], ["src/[ab].ts", /not supported/], ["src/{a,b}.ts", /not supported/], ["!src/x", /not supported/],
    ["src/a**b", /whole segment/], ["", /non-empty/], ["x".repeat(201), /longer than/], ["src/ x", /leading or trailing spaces/],
    [".git/config", /under \.git/], [".git/**", /under \.git/], [".esspi/run/x", /under \.esspi/], [".claude/settings.json", /under \.claude/], ["blueprint/build-plan.md", /under blueprint/], ["Blueprint/x", /under blueprint/], [".GIT/hooks/x", /under \.git/],
    ["**", /under/], ["*", /under/], ["?git/x", /under \.git/], [".*/x", /under/], ["*/x", /under/],
  ];
  for (const [pat, re] of bad) { const why = patternProblem(pat); assert.ok(why && re.test(why), `${JSON.stringify(pat)}: got ${why}`); }
  for (const ok of ["src/api/**", "src/*.ts", "src/a?.ts", "docs/README.md", "src/**/x.ts", "a.ts"]) assert.equal(patternProblem(ok), null, ok);
  refuses((p) => { p.children[0].ownership = [".git/hooks/pre-commit"]; }, /could match something under \.git/);
  refuses((p) => { p.children[0].ownership = ["blueprint/**"]; }, /under blueprint/);
  refuses((p) => { p.children[0].readOnly = ["../secret"]; }, /readOnly '\.\.\/secret'/);
  refuses((p) => { p.children[0].ownership = Array.from({ length: 41 }, (_, i) => `src/a${i}/**`); }, /1 to 40 path patterns/);
  refuses((p) => { p.children[0].ownership = ["src/api/**", "src/api/**"]; }, /duplicates/);
});

test("ownership must be disjoint between children: literals, wildcards, directories, case and Unicode spellings", () => {
  const pairs: Array<[string, string, boolean]> = [
    ["src/api/**", "src/api/x.ts", true], ["src/api/**", "src/ui/**", false], ["src/*.ts", "src/a.ts", true], ["src/*.ts", "src/a/b.ts", false], ["src/**", "src/api/**", true], ["src/**/x.ts", "src/a/b/x.ts", true],
    ["src/**/x.ts", "src/a/y.ts", false], ["src/a?.ts", "src/ab.ts", true], ["src/a?.ts", "src/abc.ts", false], ["src/*.ts", "src/*.js", false], ["src/a*", "src/*b", true], ["SRC/API/**", "src/api/x.ts", true],
    ["src/caf\u00e9.ts", "src/cafe\u0301.ts", true], ["docs/**", "src/**", false], ["**/x.ts", "src/x.ts", true], ["src/api", "src/api/x", false], ["a/**/b", "a/b", true],
  ];
  for (const [a, b, want] of pairs) { assert.equal(patternsOverlap(a, b), want, `${a} vs ${b}`); assert.equal(patternsOverlap(b, a), want, `${b} vs ${a}`); }
  refuses((p) => { p.children[1].ownership = ["src/api/handlers/**"]; }, /'api' owns 'src\/api\/\*\*' and 'ui' owns 'src\/api\/handlers\/\*\*'/);
  refuses((p) => { p.children[1].ownership = ["SRC/Api/Readme.md"]; }, /two children may not own the same path/);
  refuses((p) => { p.children[1].ownership = ["src/*/x.ts"]; }, /two children may not own the same path/);
  refuses((p) => { p.children[0].ownership = ["src/shared/**"]; }, /overlaps parent-owned contract/);
  refuses((p) => { p.children[0].readOnly = ["src/api/x.ts"]; }, /owned and 'src\/api\/x.ts' as read-only/);
});

test("ownership must lie inside the files of the approved plan", () => {
  refuses((p) => { p.children[0].ownership = ["scripts/deploy.sh"]; }, /outside the files of the approved plan/);
  refuses((p) => { p.children[0].ownership = ["src/**"]; p.children[1].ownership = ["docs/**"]; p.contracts = ["tests/c.ts"]; }, /./, { ...CTX, planFiles: ["src/api/**", "docs/**"] });
  assert.equal(validateProposal(base(), { ...CTX, planFiles: ["src/**", "tests/**"] }).ok, true);
  assert.equal(validateProposal(base(), { ...CTX, planFiles: ["src/api/**"] }).ok, false);
  assert.equal(validateProposal(base(), { ...CTX, planFiles: [] }).ok, false, "a plan that names no files delegates nothing");
});

test("criteria: every ticket criterion is delivered by some child, and no child claims an unknown one", () => {
  refuses((p) => { p.children[1].criteria = []; }, /at least one acceptance-criterion/);
  refuses((p) => { p.children[1].criteria = ["C9"]; }, /unknown criterion 'C9'/);
  refuses((p) => { p.children[1].criteria = ["C1"]; }, /no child delivers criterion C3/);
  refuses((p) => { p.criteria = ["C1", "C2", "C3", "C4"]; }, /no child delivers criterion C4/);
  refuses((p) => { p.criteria = ["C 1"]; }, /criterion id/);
});

test("contracts (parent-owned files) are valid patterns too", () => {
  refuses((p) => { p.contracts = ["../x"]; }, /contracts '\.\.\/x'/);
  refuses((p) => { p.contracts = "x"; }, /contracts must be/);
  const p = base(); delete p.contracts; assert.equal(validateProposal(p, CTX).ok, true, "contracts are optional");
});

test("globMatch is exact-case, segment-aware, and ** spans directories", () => {
  assert.equal(globMatch("src/api/**", "src/api/a/b.ts"), true); assert.equal(globMatch("src/api/**", "src/api"), true, "** matches zero segments");
  assert.equal(globMatch("src/api/**", "src/apix/b.ts"), false); assert.equal(globMatch("src/*.ts", "src/a/b.ts"), false); assert.equal(globMatch("src/*.ts", "src/a.ts"), true);
  assert.equal(globMatch("src/Api/**", "src/api/x"), false, "case differs: not owned");
  assert.equal(globMatch("a?c", "abc"), true); assert.equal(globMatch("a?c", "a/c"), false);
  assert.equal(globMatch("src/a.b", "src/aXb"), false, "'.' is a literal dot, not a wildcard"); assert.equal(globMatch("src/a+b", "src/a+b"), true);
});

test("patternCovers: a plan file pattern covers an owned pattern only when it certainly contains it", () => {
  assert.equal(patternCovers("src/**", "src/api/**"), true); assert.equal(patternCovers("src/api/**", "src/**"), false); assert.equal(patternCovers("src/api/**", "src/api/x.ts"), true);
  assert.equal(patternCovers("src/*.ts", "src/a.ts"), true); assert.equal(patternCovers("src/*.ts", "src/a.js"), false); assert.equal(patternCovers("src/*", "src/*"), true); assert.equal(patternCovers("src/x.ts", "src/x.ts"), true);
  assert.equal(patternCovers("docs/**", "src/**"), false);
});
