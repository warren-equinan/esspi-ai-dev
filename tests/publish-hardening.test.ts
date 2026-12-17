// Beta.13: (A) the target moving during the real push and PR creation, and (B) duplicate PR comments, retries and interrupted publishing.
//
// A. `publish` looks at the target several times (the start, immediately before the push, after the push and before the PR is created, and once more after the PR exists). That NARROWS the
//    window; it cannot close it: nothing makes "check the target, push, create the PR" atomic on a hosting service. The tests below move the target at each of those moments, with a real
//    `git fetch` / `git push` against a local bare repository, by running a side effect right after the Nth git transport call (see `raceSsh`), and state what is and is not detected.
// B. A conflict-update comment carries a hidden marker; the hosting adapter looks for it before it posts, the job remembers that it posted, and a claim keeps two processes from posting at once.
//
// Everything here is simulated against a local bare repository and a fake hosting provider (and a fake `gh` for the GitHub adapter); none of it is a live GitHub or Bitbucket run.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { postPendingComments } from "../plugins/esspi-ai-dev/engine/conflictjob.ts";
import { repoRef, publish } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { github } from "../plugins/esspi-ai-dev/engine/provider.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import type { ConflictJob, PrRecord } from "../plugins/esspi-ai-dev/engine/types.ts";
import { sh } from "./helpers.ts";
import { code, finish, renew, task, teams, type H, type T } from "./completion-world.ts";

const events = (h: H): Array<Record<string, unknown>> => readFileSync(h.store.eventsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const remoteTip = (h: H, branch: string): string => sh(h.f.work, "ls-remote", "--heads", "origin", branch).split("\t")[0]!.trim();

// ---- A. a target that moves while publish is pushing and creating the PR ---------------------------------------------------------------------------------------------------
/**
 * A fake ssh like the one `hostedAs` installs, with one addition: it counts the transport calls of the current publish (fetch = upload-pack, push = receive-pack), writes them to a log, and
 * after the Nth fetch RETURNS it runs a side effect (another developer pushing). So the side effect lands exactly between that fetch and whatever publish does next.
 */
function raceSsh(h: H): { dir: string; sequence: () => string[]; arm: (afterFetch: number, action: string) => void; clone: string } {
  const dir = mkdtempSync(join(tmpdir(), "esspi-race-")); const shim = join(dir, "ssh.sh");
  writeFileSync(shim, [
    "#!/bin/sh", "shift",
    'case "$1" in',
    '  git-upload-pack*) n=$(cat "$RACE_DIR/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$RACE_DIR/n"; echo fetch >> "$RACE_DIR/log"',
    '     git-upload-pack "$ESSPI_TEST_REPO"; rc=$?',
    '     if [ -f "$RACE_DIR/at" ] && [ "$n" = "$(cat "$RACE_DIR/at")" ]; then rm -f "$RACE_DIR/at"; (unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE; sh "$RACE_DIR/action.sh") >/dev/null 2>&1; fi; exit $rc ;;',
    '  git-receive-pack*) echo push >> "$RACE_DIR/log"; exec git-receive-pack "$ESSPI_TEST_REPO" ;;',
    "esac", "exit 1", "",
  ].join("\n")); chmodSync(shim, 0o755);
  Object.assign(process.env, { GIT_SSH_COMMAND: shim, GIT_SSH_VARIANT: "simple", RACE_DIR: dir });
  const clone = mkdtempSync(join(h.f.root, "dev2-")); sh(h.f.root, "clone", "-q", h.f.origin, clone);
  const seq = () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean) : []);
  return {
    dir, clone, sequence: seq,
    arm: (afterFetch, action) => { writeFileSync(join(dir, "n"), "0"); writeFileSync(join(dir, "log"), ""); writeFileSync(join(dir, "action.sh"), `cd "${clone}" || exit 1\n${action}\n`); writeFileSync(join(dir, "at"), String(afterFetch)); },
  };
}
/** Another developer's merged change to an unrelated file on the target. */
const OTHER_PUSHES_MAIN = 'git pull -q --rebase origin main; echo "$(date +%s%N)" >> unrelated.txt; git add -A; git -c user.name=o -c user.email=o@example.test commit -qm "other developer: merged PR"; git push -q origin main';
const noArm = (r: ReturnType<typeof raceSsh>): void => { writeFileSync(join(r.dir, "n"), "0"); writeFileSync(join(r.dir, "log"), ""); };

/** A published-ready team (completion valid, approval current), with the race ssh installed. */
function ready(): { h: H; x: T; r: ReturnType<typeof raceSsh> } {
  const { h, xs } = teams(1); const x = xs[0]!; finish(h, x);
  assert.equal(task(h, x).state, "PUBLISHING");
  return { h, x, r: raceSsh(h) };
}
/** What publish does, in order, for a clean run: learn it so the tests do not hard-code how many fetches precede the push. */
function learnSequence(): { fetchesBeforePush: number; total: string[] } {
  const { h, r } = ready(); noArm(r);
  assert.equal(publish(h.store, "1").created, true);
  const seq = r.sequence(); const iPush = seq.indexOf("push"); assert.ok(iPush > 0, `a push happened: ${seq.join(",")}`);
  return { fetchesBeforePush: seq.slice(0, iPush).filter((s) => s === "fetch").length, total: seq };
}

test("A0. publish looks at the target again right before the push, after the push (before the PR) and after the PR exists: the transport sequence is what the code claims", () => {
  const { fetchesBeforePush, total } = learnSequence();
  assert.ok(fetchesBeforePush >= 2, "the start-of-publish fetch AND a fresh one immediately before the push");
  assert.deepEqual(total.slice(fetchesBeforePush, fetchesBeforePush + 3), ["push", "fetch", "fetch"], "after the push: a look before the PR is created, and a look once it exists");
});

test("A1. the target moves right after the start-of-publish fetch: the fresh look before the push catches it: nothing is pushed, no PR, the approval is invalidated", () => {
  const { fetchesBeforePush } = learnSequence();
  const { h, x, r } = ready(); r.arm(fetchesBeforePush - 1, OTHER_PUSHES_MAIN);               // after the fetch that precedes the immediate pre-push look
  assert.equal(code(() => publish(h.store, "1")), "STALE_APPROVAL");
  assert.equal(remoteTip(h, task(h, x).branch), "", "nothing was pushed"); assert.equal(h.prov.created.length, 0);
  assert.equal(task(h, x).state, "PREPARING_FINAL_REPORT"); assert.equal(task(h, x).completion!.state, "validated", "the valid completion is kept, never re-run");
  assert.ok(events(h).some((e) => e.kind === "publish-target-moved" && e.stage === "before-push"));
  renew(h, x); assert.equal(publish(h.store, "1").created, true); assert.equal(h.prov.created.length, 1);
});

test("A2. the target moves after the pre-push look and before the push lands: the push still happens (it is the approved work, a fast-forward of its own branch), but the PR is NOT created for a version the developer did not approve", () => {
  const { fetchesBeforePush } = learnSequence();
  const { h, x, r } = ready(); r.arm(fetchesBeforePush, OTHER_PUSHES_MAIN);                  // after the pre-push look returned, before git push
  assert.equal(code(() => publish(h.store, "1")), "STALE_APPROVAL");
  assert.notEqual(remoteTip(h, task(h, x).branch), "", "the branch was pushed: that cannot be undone and is harmless (no force, no PR)");
  assert.equal(h.prov.created.length, 0, "no pull request exists to duplicate or to mislead");
  assert.ok(events(h).some((e) => e.kind === "publish-target-moved" && e.stage === "before-pr"));
  assert.equal(task(h, x).state, "PREPARING_FINAL_REPORT");
  // the normal loop finishes it: sync merges the moved target onto the branch, the developer approves again, and the SAME branch is updated with an ordinary push
  renew(h, x);
  const second = publish(h.store, "1"); assert.equal(second.created, true); assert.equal(h.prov.created.length, 1, "exactly one PR in the end");
  assert.equal(remoteTip(h, task(h, x).branch), sh(task(h, x).worktree, "rev-parse", "HEAD"));
});

test("A3. the target moves between the look before the PR and the PR's creation: the PR is created (the approval was current at the last look), the move is DETECTED right after and recorded for the sync flow", () => {
  const { fetchesBeforePush } = learnSequence();
  const { h, x, r } = ready(); r.arm(fetchesBeforePush + 1, OTHER_PUSHES_MAIN);              // after the look that precedes createPr
  const out = publish(h.store, "1");
  assert.equal(out.created, true); assert.equal(h.prov.created.length, 1);
  assert.match(out.note ?? "", /moved .* while the pull request was being published/);
  assert.match(out.note ?? "", /nothing was merged|Nothing was merged/);
  const t = task(h, x); assert.equal(t.sync.state, "STALE"); assert.ok(events(h).some((e) => e.kind === "publish-target-moved" && e.stage === "after-pr"));
  assert.equal(t.state, "WAITING_CI", "the PR stays; a human merges; the branch is synchronized at its next safe checkpoint");
});

test("A4. a move AFTER the last look cannot be detected by publish at all (no claim otherwise): the PR is created normally, and the monitor's next poll is what notices it", () => {
  const { fetchesBeforePush } = learnSequence();
  const { h, x, r } = ready(); r.arm(fetchesBeforePush + 2, OTHER_PUSHES_MAIN);              // after the final look (the one made once the PR exists)
  const out = publish(h.store, "1");
  assert.equal(out.created, true); assert.equal(out.note, undefined, "publish had no way to know");
  assert.equal(task(h, x).sync.state === "STALE", false);
  tick(h.store, { force: true });
  assert.equal(task(h, x).sync.state, "STALE", "the next poll sees that the branch lacks the new target tip");
  assert.equal(h.prov.created.length, 1);
});

test("A5. someone else pushes to this task's own branch between the look and the push: the host refuses the non-fast-forward, ESSPI never forces, and the other commit stays", () => {
  const { fetchesBeforePush } = learnSequence();
  const { h, x, r } = ready(); const branch = task(h, x).branch;
  r.arm(fetchesBeforePush, `git checkout -q -b theirs; echo hi > theirs.txt; git add -A; git -c user.name=o -c user.email=o@example.test commit -qm "someone else"; git push -q origin theirs:${branch}`);
  assert.equal(code(() => publish(h.store, "1")), "PUSH_FAILED");
  const theirs = remoteTip(h, branch); assert.notEqual(theirs, ""); assert.notEqual(theirs, sh(task(h, x).worktree, "rev-parse", "HEAD"), "not overwritten");
  assert.equal(h.prov.created.length, 0); assert.equal(task(h, x).state, "PUBLISHING", "the approval is untouched; the developer looks at the other commit first");
});

test("A6. when the target cannot be re-verified right before an irreversible step, publish stops (before the push) instead of guessing", () => {
  const { h, x, r } = ready(); noArm(r);
  sh(h.f.work, "remote", "set-url", "origin", "git@github.com:acme/site.git");               // unchanged URL; now make every fetch fail by pointing the fake transport at nothing
  process.env.ESSPI_TEST_REPO = join(r.dir, "nowhere.git");
  const c = code(() => publish(h.store, "1"));
  assert.ok(["OFFLINE", "AUTH", "NO_REMOTE_REF", "REMOTE_CHANGED"].includes(c ?? ""), String(c));
  assert.equal(h.prov.created.length, 0); assert.equal(task(h, x).state, "PUBLISHING");
  process.env.ESSPI_TEST_REPO = h.f.origin;
});

// ---- B. duplicate PR comments, retries, interruption ---------------------------------------------------------------------------------------------------------------
type Mode = "ok" | "down" | "lost-response" | "crash";
/** The fake provider's comment endpoint, with the real adapters' marker rule (a comment carrying the marker is never posted twice) and four ways to misbehave. */
function commenting(h: H): { host: string[]; calls: () => number; mode: (m: Mode) => void; inner: (fn: () => void) => void } {
  const host: string[] = []; let calls = 0; let mode: Mode = "ok"; let inner: (() => void) | undefined;
  h.prov.commentPr = (_r, _n, body, marker) => {
    calls += 1; const run = inner; inner = undefined; run?.();
    if (mode === "down") return { ok: false, kind: "network", detail: "PR comment failed: connection refused" };
    if (host.some((c) => c.includes(marker))) return { ok: true, detail: "already posted", data: { posted: false } };
    host.push(`${body}\n\n${marker}`);
    if (mode === "lost-response") return { ok: false, kind: "network", detail: "PR comment failed: timed out waiting for the answer" };
    if (mode === "crash") throw new Error("the process was killed");
    return { ok: true, detail: "posted", data: { posted: true } };
  };
  return { host, calls: () => calls, mode: (m) => { mode = m; }, inner: (fn) => { inner = fn; } };
}
/** A task whose PR is open and whose conflict update was published: exactly the state in which the comment is due. */
function commentDue(): { h: H; x: T; c: ReturnType<typeof commenting>; post: () => string[]; job: () => ConflictJob } {
  const { h, xs } = teams(1); const x = xs[0]!; finish(h, x); assert.equal(publish(h.store, "1").created, true);
  const c = commenting(h);
  h.store.mutate((s) => {
    const t = s.tasks[x.t.id]!;
    t.conflictJob = { key: "k1", targetSha: "a".repeat(40), headSha: "b".repeat(40), files: ["app.txt"], kind: "minor", reasons: [], state: "published", attempts: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), via: "approved", published: { at: new Date().toISOString(), head: "b".repeat(40) } };
  });
  return { h, x, c, post: () => postPendingComments(h.store, h.prov, repoRef(h.store.read().repo!)), job: () => task(h, x).conflictJob! };
}

test("B1. one comment however often it is retried: repeated posting, the monitor's poll and a second call all post nothing more, and make no further request to the host", () => {
  const { h, c, post, job } = commentDue();
  assert.equal(post().length, 1); assert.equal(c.host.length, 1); assert.ok(job().comment);
  const before = c.calls();
  post(); post(); tick(h.store, { force: true }); post();
  assert.equal(c.host.length, 1); assert.equal(c.calls(), before, "a recorded comment is never even asked about again");
  assert.match(c.host[0]!, /esspi-conflict-update:k1/);
});

test("B2. a host that is down: each failure is counted and posts nothing; the first success posts exactly once; after three failures ESSPI stops asking (a human can see it in the output)", () => {
  const { c, post, job } = commentDue();
  c.mode("down"); assert.match(post()[0]!, /not posted/); assert.match(post()[0]!, /not posted/);
  assert.equal(job().commentTries, 2); assert.equal(c.host.length, 0); assert.equal(job().comment, undefined);
  c.mode("ok"); assert.match(post()[0]!, /posted/); assert.equal(c.host.length, 1); assert.equal(job().comment!.pr, task_pr(job));
  post(); assert.equal(c.host.length, 1);
  const w = commentDue(); w.c.mode("down"); for (let i = 0; i < 4; i++) w.post();
  assert.equal(w.job().commentTries, 3, "capped"); w.c.mode("ok"); assert.deepEqual(w.post(), [], "gave up: it does not keep hammering a host"); assert.equal(w.c.host.length, 0);
});
const task_pr = (job: () => ConflictJob): number => job().comment!.pr;

test("B3. the host accepted the comment but the answer was lost (a timeout): the retry finds the marker on the PR and records it, so the PR still has ONE comment", () => {
  const { c, post, job } = commentDue();
  c.mode("lost-response"); assert.match(post()[0]!, /not posted/); assert.equal(c.host.length, 1); assert.equal(job().comment, undefined);
  c.mode("ok"); const out = post()[0]!; assert.match(out, /already had the conflict comment/);
  assert.equal(c.host.length, 1, "still exactly one comment on the PR"); assert.ok(job().comment);
});

test("B4. the process dies right after the host accepted the comment (before it was recorded): another process does not post during the claim, and after it expires finds the marker instead of posting again", () => {
  const { c, post, job } = commentDue();
  c.mode("crash"); assert.throws(() => post(), /killed/);
  assert.equal(c.host.length, 1); assert.equal(job().comment, undefined); assert.ok(job().commentClaim, "the claim is still held by the dead process");
  c.mode("ok"); const calls = c.calls(); assert.deepEqual(post(), [], "within the claim window nothing is sent");
  assert.equal(c.calls(), calls); assert.equal(c.host.length, 1);
});

test("B4b. ... and once the dead process's claim has expired, the retry finds the marker and records it: still one comment", () => {
  const { h, x, c, post, job } = commentDue();
  c.mode("crash"); assert.throws(() => post(), /killed/);
  h.store.mutate((s) => { s.tasks[x.t.id]!.conflictJob!.commentClaim = new Date(Date.now() - 3 * 60_000).toISOString(); });
  c.mode("ok"); assert.match(post()[0]!, /already had the conflict comment/);
  assert.equal(c.host.length, 1); assert.ok(job().comment); assert.equal(job().commentClaim, undefined);
});

test("B5. two processes posting at the same moment: the claim lets one through; the other makes no request at all", () => {
  const { h, c, post, job } = commentDue();
  c.inner(() => { assert.deepEqual(postPendingComments(h.store, h.prov, repoRef(h.store.read().repo!)), [], "the second process finds the claim"); });
  assert.equal(post().length, 1);
  assert.equal(c.calls(), 1, "exactly one request reached the host"); assert.equal(c.host.length, 1); assert.ok(job().comment);
});

test("B6. a comment goes only to its own task's PR and repository, never to another team's PR", () => {
  const { h, xs } = teams(2); const [a, b] = xs as [T, T];
  finish(h, a); finish(h, b); publish(h.store, "1"); publish(h.store, "2");
  const c = commenting(h); const stamp = new Date().toISOString();
  h.store.mutate((s) => { s.tasks[a.t.id]!.conflictJob = { key: "ka", targetSha: "a".repeat(40), headSha: "b".repeat(40), files: ["x"], kind: "minor", reasons: [], state: "published", attempts: 1, createdAt: stamp, updatedAt: stamp, via: "approved" }; });
  postPendingComments(h.store, h.prov, repoRef(h.store.read().repo!));
  assert.equal(c.host.length, 1); assert.match(c.host[0]!, /esspi-conflict-update:ka/); assert.equal(task(h, b).conflictJob, undefined);
});

// the REAL GitHub adapter, against a fake `gh` that keeps the PR's comments in a file (so it is the adapter's own marker check that is being tested)
function fakeGh(): { dir: string; log: () => string[][]; comments: () => Array<{ body: string }>; env: (k: string, v: string | undefined) => void } {
  const dir = mkdtempSync(join(tmpdir(), "esspi-gh-")); const bin = join(dir, "gh");
  writeFileSync(bin, [`#!${process.execPath}`, "const fs = require('fs'); const D = process.env.FAKE_GH_DIR; const a = process.argv.slice(2);",
    "fs.appendFileSync(D + '/log', JSON.stringify(a) + '\\n'); const cf = D + '/comments.json'; const cs = () => (fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, 'utf8')) : []);",
    "if (a[0] === 'pr' && a[1] === 'view') { process.stdout.write(JSON.stringify({ comments: cs() })); process.exit(0); }",
    "if (a[0] === 'pr' && a[1] === 'comment') { const c = cs(); c.push({ body: a[a.indexOf('--body') + 1] }); fs.writeFileSync(cf, JSON.stringify(c)); if (process.env.FAKE_GH_LOSE_ANSWER === '1') { process.stderr.write('i/o timeout'); process.exit(1); } process.exit(0); }",
    "process.exit(1);", ""].join("\n")); chmodSync(bin, 0o755);
  writeFileSync(join(dir, "log"), "");
  process.env.ESSPI_GH_BIN = bin; process.env.FAKE_GH_DIR = dir;
  return {
    dir, log: () => readFileSync(join(dir, "log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]),
    comments: () => (existsSync(join(dir, "comments.json")) ? (JSON.parse(readFileSync(join(dir, "comments.json"), "utf8")) as Array<{ body: string }>) : []),
    env: (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; },
  };
}
const REF = { host: "github.com", owner: "acme", repo: "site" };

test("B7. the real GitHub adapter: it reads the PR's comments first and posts only when the marker is absent, including after a lost answer", () => {
  const gh = fakeGh();
  try {
    const marker = "<!-- esspi-conflict-update:k9 -->";
    assert.equal(github.commentPr!(REF, 7, "Conflict resolved.", marker).data?.posted, true);
    assert.equal(github.commentPr!(REF, 7, "Conflict resolved.", marker).data?.posted, false, "the marker is found: nothing posted");
    assert.equal(gh.comments().length, 1); assert.equal(gh.log().filter((a) => a[1] === "comment").length, 1, "one `gh pr comment` in total");
    // the answer to the post is lost (gh exits non-zero after the comment landed): the retry must not post a second one
    const m2 = "<!-- esspi-conflict-update:k10 -->"; gh.env("FAKE_GH_LOSE_ANSWER", "1");
    assert.equal(github.commentPr!(REF, 7, "Second update.", m2).ok, false);
    gh.env("FAKE_GH_LOSE_ANSWER", undefined);
    assert.equal(github.commentPr!(REF, 7, "Second update.", m2).data?.posted, false);
    assert.equal(gh.comments().length, 2, "two different updates, one comment each");
    assert.equal(gh.comments().filter((c) => c.body.includes(m2)).length, 1);
  } finally { delete process.env.ESSPI_GH_BIN; delete process.env.FAKE_GH_DIR; delete process.env.FAKE_GH_LOSE_ANSWER; }
});

// ---- interrupted publishing: the PR must never be created twice -----------------------------------------------------------------------------------------------------
/** The fake host knows the PRs it created, so a lookup by branch finds one (as the real hosts do). */
function lookup(h: H): void {
  h.prov.findPrByBranch = (_r, branch) => {
    const i = h.prov.created.findIndex((c) => c.head === branch);
    return { ok: true, detail: "ok", data: i < 0 ? null : ({ number: 7 + i, url: `https://example.test/pull/${7 + i}`, state: "OPEN", ci: "PENDING" } as PrRecord) };
  };
}

test("B8. interrupted publishing: the host created the PR but the answer was lost, then the process died after creating it: publishing again adopts the existing PR; there is never a second one", () => {
  // (a) the response is lost: the host has the PR, ESSPI is told it failed
  const a = teams(1); const xa = a.xs[0]!; finish(a.h, xa); lookup(a.h);
  const create = a.h.prov.createPr; let first = true;
  a.h.prov.createPr = (r, args) => { const res = create(r, args); if (first) { first = false; return { ok: false, kind: "network", detail: "PR creation failed: connection reset" }; } return res; };
  assert.equal(code(() => publish(a.h.store, "1")), "PR_CREATE"); assert.equal(a.h.prov.created.length, 1); assert.equal(task(a.h, xa).state, "PUBLISHING");
  const again = publish(a.h.store, "1"); assert.equal(again.created, false, "adopted, not created"); assert.equal(a.h.prov.created.length, 1);
  assert.equal(task(a.h, xa).pr!.number, 7); assert.equal(task(a.h, xa).state, "WAITING_CI");
  // (b) the process is killed right after the PR was created, before ESSPI recorded it
  const b = teams(1); const xb = b.xs[0]!; finish(b.h, xb); lookup(b.h);
  const create2 = b.h.prov.createPr; let kill = true;
  b.h.prov.createPr = (r, args) => { const res = create2(r, args); if (kill) { kill = false; throw new Error("killed after the host created the PR"); } return res; };
  assert.throws(() => publish(b.h.store, "1"), /killed/); assert.equal(b.h.prov.created.length, 1); assert.equal(task(b.h, xb).state, "PUBLISHING");
  const resumed = publish(b.h.store, "1"); assert.equal(resumed.created, false); assert.equal(b.h.prov.created.length, 1);
  assert.ok(events(b.h).some((e) => e.kind === "publish-push-skipped"), "the branch was already on the remote at exactly this head: nothing was pushed twice");
  assert.equal(task(b.h, xb).state, "WAITING_CI");
  assert.equal(code(() => publish(b.h.store, "1")), "NOT_APPROVED", "and a third call changes nothing");
});

test("B9. two publish calls at the same moment for one task: the second is told another process is publishing and does nothing (one push, one PR)", () => {
  const { h, xs } = teams(1); const x = xs[0]!; finish(h, x); lookup(h);
  const create = h.prov.createPr; let nested: string | undefined;
  h.prov.createPr = (r, args) => { nested = code(() => publish(h.store, "1")); return create(r, args); };   // a second session calls publish while the first is mid-creation
  assert.equal(publish(h.store, "1").created, true);
  assert.equal(nested, "PUBLISH_BUSY"); assert.equal(h.prov.created.length, 1);
});
