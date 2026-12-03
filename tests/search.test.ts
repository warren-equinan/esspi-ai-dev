// Glob/Grep isolation + credential protection for the file tools.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { globRoot, searchReaches } from "../plugins/esspi-ai-dev/engine/protect.ts";
import { makeFixture } from "./helpers.ts";

function setup() {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Header" }); const t2 = startTeam(store, { team: "2", title: "Footer" });
  const run = (tool: string, input: Record<string, unknown>, cwd = t1.worktree) => decide({ tool_name: tool, tool_input: input, cwd }).decision;
  return { f, store, t1, t2, run };
}
const H = homedir();

test("default and legitimate searches stay available: own worktree, own run folder, shared resources outside the team folders", () => {
  const { store, t1, run } = setup();
  assert.equal(run("Glob", { pattern: "**/*.ts" }), "allow");                                   // no path => rooted at the session's own worktree
  assert.equal(run("Grep", { pattern: "x" }), "allow");
  assert.equal(run("Grep", { pattern: "x", path: join(t1.worktree, "src") }), "allow");
  assert.equal(run("Glob", { pattern: `${t1.worktree}/src/**/*.tsx` }), "allow");
  assert.equal(run("Grep", { pattern: "x", path: t1.runDir }), "allow");
  assert.equal(run("Grep", { pattern: "x", path: join(store.ctx.repoRoot, "docs") }), "allow", "approved shared project resource: a folder of the original checkout that is not above the teams");
  assert.equal(run("Glob", { pattern: "/usr/share/**/*.md" }), "allow");
  assert.equal(run("Glob", { pattern: `${store.ctx.repoRoot}/*.md` }), "allow", "a one-level listing of the checkout root cannot reach into the team folders");
  assert.equal(run("Glob", { pattern: "../" + "nothing" }), "allow", "a relative pattern that resolves to a harmless place");
});

test("another team's files cannot be searched: its worktree, its run folder, absolute patterns, and any folder ABOVE the teams", () => {
  const { store, t2, run } = setup();
  assert.equal(run("Grep", { pattern: "x", path: t2.worktree }), "deny");
  assert.equal(run("Grep", { pattern: "x", path: t2.runDir }), "deny");
  assert.equal(run("Glob", { pattern: `${t2.worktree}/**/*.ts` }), "deny", "Glob accepts absolute patterns that escape the working directory (verified live); they are resolved and judged");
  assert.equal(run("Glob", { pattern: `${t2.worktree}/src/a.ts` }), "deny");
  assert.equal(run("Grep", { pattern: "x", path: store.ctx.worktreesDir }), "deny");
  assert.equal(run("Grep", { pattern: "x", path: store.ctx.repoRoot }), "deny", "the repository root contains .claude/worktrees");
  assert.equal(run("Grep", { pattern: "x", path: join(store.ctx.repoRoot, ".claude") }), "deny");
  assert.equal(run("Glob", { pattern: `${store.ctx.repoRoot}/**/*.md` }), "deny");
  assert.equal(run("Glob", { pattern: `${store.ctx.repoRoot}/.claude/*/*/*.ts` }), "deny", "deep enough to reach team 2's folder");
  assert.equal(run("Glob", { pattern: "../*/**" }), "deny", "relative pattern climbing to the worktrees folder");
  assert.equal(run("Grep", { pattern: "x", glob: `${t2.worktree}/**` }), "deny", "Grep's glob is resolved too");
  assert.equal(run("Grep", { pattern: "x", path: "..", glob: "*.ts" }), "deny");
});

test("ESSPI state and credential stores cannot be searched, read or written by any agent session", () => {
  const { store, run } = setup();
  assert.equal(run("Grep", { pattern: "x", path: store.ctx.stateDir }), "deny");
  assert.equal(run("Glob", { pattern: `${store.ctx.stateDir}/**` }), "deny");
  for (const p of [".ssh", ".config/gh", ".aws"]) { assert.equal(run("Grep", { pattern: "x", path: join(H, p) }), "deny", p); assert.equal(run("Read", { file_path: join(H, p, "x") }), "deny", p); assert.equal(run("Write", { file_path: join(H, p, "x") }), "deny", p); }
  assert.equal(run("Read", { file_path: join(H, ".git-credentials") }), "deny");
  assert.equal(run("Read", { file_path: "~/.ssh/id_rsa" }), "deny", "~ is expanded before judging");
  assert.equal(run("Glob", { pattern: "~/.config/gh/*" }), "deny");
  assert.equal(run("Grep", { pattern: "x", path: H }), "deny", "the home folder contains the credential stores");
  assert.equal(run("Grep", { pattern: "x", path: store.ctx.repoRoot }, store.ctx.repoRoot), "allow", "an unbound developer-level session may still search the project");
  assert.equal(run("Grep", { pattern: "x", path: join(H, ".ssh") }, store.ctx.repoRoot), "deny", "...but never credentials");
});

test("extra credential locations can be added in config", () => {
  const { store, run } = setup();
  assert.equal(run("Read", { file_path: join(H, ".my-vault", "token") }), "allow");
  mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ protectedPaths: [".my-vault"] }));
  assert.equal(run("Read", { file_path: join(H, ".my-vault", "token") }), "deny");
});

test("pattern/root maths: literal prefix, recursion and depth are judged correctly", () => {
  assert.deepEqual(globRoot("/a/b/*.ts", "/x"), { root: "/a/b", recursive: false, depth: 1 });
  assert.deepEqual(globRoot("/a/b/**/c.ts", "/x"), { root: "/a/b", recursive: true, depth: 2 });
  assert.deepEqual(globRoot("/a/b/c.ts", "/x"), { root: "/a/b", recursive: false, depth: 0 });
  assert.equal(globRoot("../y/*.ts", "/x/z").root, "/x/y");
  assert.equal(searchReaches("/a", false, 1, "/a/b/c"), false); assert.equal(searchReaches("/a", false, 2, "/a/b/c"), true);
  assert.equal(searchReaches("/a", true, 0, "/a/b/c"), true); assert.equal(searchReaches("/a/b/c/d", false, 1, "/a/b/c"), true); assert.equal(searchReaches("/z", true, 0, "/a/b/c"), false);
});
