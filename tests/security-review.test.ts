// Regression tests that came out of the security review. The gaps it found now have real tests in identity.test.ts, search.test.ts,
// spec-contract.test.ts, recover.test.ts and shell-guard.test.ts (the former `todo` specs were promoted to hard tests there).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openStore, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { codeIdentity } from "../plugins/esspi-ai-dev/engine/git.ts";
import { makeFixture, sh } from "./helpers.ts";

const sha = (p: string): string => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : "none");

test("identity: the temporary index never touches the developer's real staging area, and leaves nothing behind", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  const gitdir = sh(t.worktree, "rev-parse", "--absolute-git-dir");
  writeFileSync(join(t.worktree, "staged.ts"), "export const s = 1;\n"); sh(t.worktree, "add", "staged.ts");
  writeFileSync(join(t.worktree, "app.txt"), "modified, not staged\n"); rmSync(join(t.worktree, "package.json")); writeFileSync(join(t.worktree, "untracked.ts"), "export const u = 1;\n");
  const snap = () => ({ index: sha(join(gitdir, "index")), cached: sh(t.worktree, "diff", "--cached", "--stat"), status: sh(t.worktree, "status", "--porcelain=v1"), stray: readdirSync(gitdir).filter((n) => n.startsWith("esspi-index")) });
  const before = snap(); const ids = [codeIdentity(t.worktree), codeIdentity(t.worktree)]; const after = snap();
  assert.deepEqual(after, before); assert.equal(after.stray.length, 0); assert.equal(ids[0], ids[1]);
});

test("identity: staged, unstaged, deleted, untracked and executable-bit changes each change it", () => {
  const f = makeFixture(); const store = openStore(f.work); const t = startTeam(store, { team: "1", title: "Header" });
  const seen = new Set([codeIdentity(t.worktree)]);
  writeFileSync(join(t.worktree, "new.ts"), "1\n"); seen.add(codeIdentity(t.worktree));
  sh(t.worktree, "add", "new.ts"); writeFileSync(join(t.worktree, "new.ts"), "2\n"); seen.add(codeIdentity(t.worktree));
  rmSync(join(t.worktree, "app.txt")); seen.add(codeIdentity(t.worktree));
  chmodSync(join(t.worktree, "new.ts"), 0o755); seen.add(codeIdentity(t.worktree));
  assert.equal(seen.size, 5, "every kind of change produced a distinct identity");
});
