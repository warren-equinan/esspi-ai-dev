// Beta.12: the project's Git remote is the selected one (not always `origin`), GitHub and Bitbucket remotes can coexist, and a remote that is re-pointed to another host is never followed silently:
// it is detected, publishing and new teams pause, existing tasks stay with the repository they were created for, and the developer revalidates (read-only checks first).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { connectRepo, openStore, publish, setProviderOverride, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { postPendingComments } from "../plugins/esspi-ai-dev/engine/conflictjob.ts";
import { describeIdentity, driftMessage, identityOfMeta, noteDrift, selectedRemote } from "../plugins/esspi-ai-dev/engine/hosting.ts";
import { tick } from "../plugins/esspi-ai-dev/engine/monitor.ts";
import type { Task } from "../plugins/esspi-ai-dev/engine/types.ts";
import { BIN, fakeProvider, makeFixture, sh } from "./helpers.ts";

// The made-up hosts (git@github.com:..., git@bitbucket.org:...) are served by the fixture's own bare repository: this "ssh" ignores the host and runs git-upload-pack on it, so fetches
// work while the remote's URL still reads as GitHub or Bitbucket (an `insteadOf` rewrite would hide the URL from detection).
const sshDir = mkdtempSync(join(tmpdir(), "esspi-ssh-")); const sshScript = join(sshDir, "fake-ssh.sh");
writeFileSync(sshScript, '#!/bin/sh\nshift\ncase "$1" in git-upload-pack*) exec git-upload-pack "$ESSPI_TEST_REPO" ;; esac\nexit 1\n'); chmodSync(sshScript, 0o755);
process.env.GIT_SSH_COMMAND = sshScript; process.env.GIT_SSH_VARIANT = "simple"; process.env.GIT_TERMINAL_PROMPT = "0";
afterEach(() => setProviderOverride(null));
const throwsCode = (fn: () => unknown, code: string, re?: RegExp) => assert.throws(fn, (e: Error & { code?: string }) => e.code === code && (!re || re.test(e.message)), `expected ${code}`);
const GH = { provider: "github", host: "github.com", owner: "acme", repo: "site" } as const;

/** A project connected as GitHub acme/site with `teams` teams started. The fixture's remote is a local path (so teams can start); once they have, the remote's URL becomes the GitHub one
 *  and the identity is stated, exactly what `esspi setup-check --apply` saves. Fetches still work through the fake ssh above. */
function githubProject(teams = 1) {
  const f = makeFixture(); const store = openStore(f.work);
  const ts = Array.from({ length: teams }, (_, i) => startTeam(store, { team: String(i + 1), title: `Task ${i + 1}` }));
  const local = sh(f.work, "remote", "get-url", "origin"); process.env.ESSPI_TEST_REPO = local;
  sh(f.work, "remote", "set-url", "origin", "git@github.com:acme/site.git");
  store.mutate((s) => { Object.assign(s.repo!, GH); for (const t of ts) s.tasks[t.id]!.hosting = { provider: "github", host: "github.com", repo: "acme/site" }; });
  return { f, store, t: ts[0]!, ts, local };
}

test("the selected remote: explicit, then the connected one, then config `remote`, then origin, then the only remote; several remotes with no choice is ambiguous, never guessed", () => {
  const f = makeFixture(); const store = openStore(f.work);
  sh(f.work, "remote", "rename", "origin", "local");                                    // no `origin` any more
  sh(f.work, "remote", "add", "github", "git@github.com:acme/site.git"); sh(f.work, "remote", "add", "bitbucket", "git@bitbucket.org:acme/site.git");
  assert.equal(selectedRemote(store), null, "three remotes, none chosen");
  assert.equal(selectedRemote(store, "bitbucket"), "bitbucket"); assert.equal(selectedRemote(store, "nope"), null); assert.equal(selectedRemote(store, "bit bucket; rm"), null);
  mkdirSync(store.ctx.stateDir, { recursive: true }); mkdirSync(dirname(store.configFile), { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ remote: "github" }));
  assert.equal(selectedRemote(store), "github", "the developer's config picks one of several");
  assert.equal(selectedRemote(store, "bitbucket"), "bitbucket", "an explicit choice wins");
  writeFileSync(store.configFile, JSON.stringify({ remote: "../../etc" })); assert.equal(selectedRemote(store), null, "an invalid setting is ignored");
  sh(f.work, "remote", "remove", "github"); sh(f.work, "remote", "rename", "local", "origin");
  assert.equal(selectedRemote(store), "origin");
  sh(f.work, "remote", "remove", "bitbucket"); assert.equal(selectedRemote(store), "origin");
  store.mutate((s) => { s.repo = { provider: "github", remote: "origin", targetRef: "origin/main" }; });
  sh(f.work, "remote", "add", "bitbucket", "git@bitbucket.org:acme/site.git");
  writeFileSync(store.configFile, JSON.stringify({ remote: "bitbucket" }));
  assert.equal(selectedRemote(store), "origin", "a connected repository keeps the remote it was connected with");
});

test("GitHub and Bitbucket remotes coexist: each is detected on its own, and the credential check follows --remote", () => {
  const f = makeFixture(); const store = openStore(f.work);
  sh(f.work, "remote", "rename", "origin", "local"); sh(f.work, "remote", "add", "github", "git@github.com:acme/site.git"); sh(f.work, "remote", "add", "bitbucket", "git@bitbucket.org:acme/site.git");
  const dir = mkdtempSync(join(tmpdir(), "esspi-cred-")); chmodSync(dir, 0o700); const file = join(dir, "credentials.json");
  writeFileSync(file, JSON.stringify({ version: 1, credentials: { "bitbucket.org/acme/site": { type: "repository-access-token", token: "SECRETTOKEN987654321" } } }), { mode: 0o600 }); chmodSync(file, 0o600);
  const env = { ...process.env, ESSPI_CREDENTIALS_FILE: file, ESSPI_STATE_HOME: f.stateHome };
  const run = (...a: string[]) => { try { return execFileSync(BIN, a, { cwd: f.work, env, encoding: "utf8" }); } catch (e) { return String((e as { stdout?: string }).stdout ?? ""); } };
  assert.match(run("credentials", "check"), /No remote is selected/);
  assert.match(run("credentials", "check", "--remote", "github"), /GitHub; ESSPI uses the GitHub CLI/);
  const bb = run("credentials", "check", "--remote", "bitbucket");
  assert.match(bb, /Matched: entry "bitbucket\.org\/acme\/site"/); assert.ok(!bb.includes("SECRETTOKEN987654321"));
  mkdirSync(dirname(store.configFile), { recursive: true }); writeFileSync(store.configFile, JSON.stringify({ remote: "bitbucket" }));
  assert.match(run("credentials", "check"), /Matched: entry/, "config `remote` is used when nothing is passed");
});

test("a remote re-pointed from GitHub to Bitbucket is detected, changes nothing by itself, and pauses publishing and new teams (nothing is pushed or created)", () => {
  const { f, store, t, local } = githubProject();
  const prov = fakeProvider(); setProviderOverride(prov);
  let asked = 0; const auth = prov.authStatus; prov.authStatus = (h, r) => { asked++; return auth(h, r); };
  assert.equal(noteDrift(store), null, "an unchanged remote has no drift");
  sh(f.work, "remote", "set-url", "origin", "git@bitbucket.org:acme/site.git");
  const d = noteDrift(store)!;
  assert.equal(d.provider, "bitbucket-cloud"); assert.equal(store.read().repo!.provider, "github", "the connected identity is not rewritten");
  assert.match(driftMessage(store.read().repo)!, /Bitbucket Cloud bitbucket\.org\/acme\/site.*GitHub github\.com\/acme\/site/s);
  assert.equal(connectRepo(store).provider, "github", "a plain connect keeps the old identity too");
  throwsCode(() => startTeam(store, { team: "2", title: "Footer" }), "HOSTING_CHANGED", /not started/);
  assert.equal(Object.keys(store.read().tasks).length, 1, "no task was created");
  store.mutate((s) => { s.tasks[t.id]!.state = "PUBLISHING"; });
  throwsCode(() => publish(store, "1"), "HOSTING_CHANGED");
  assert.equal(asked, 0, "refused before any request to either host");
  assert.equal(sh(f.work, "ls-remote", "--heads", local, t.branch), "", "nothing was pushed");
  // moving the remote back clears the note, and work resumes
  sh(f.work, "remote", "set-url", "origin", "git@github.com:acme/site.git");
  assert.equal(noteDrift(store), null); assert.equal(store.read().repo!.drift, undefined);
});

test("revalidation: the new host must be readable first; the old identity stays on failure; on success tasks keep their original repository and publishing for them is refused", () => {
  const { f, store, t, ts } = githubProject(2);
  const legacy = ts[1]!;
  store.mutate((s) => { delete s.tasks[legacy.id]!.hosting; });                         // a task written by Beta.11
  const prov = fakeProvider(); setProviderOverride(prov);
  sh(f.work, "remote", "set-url", "origin", "git@bitbucket.org:acme/new.git");
  noteDrift(store);
  const auth = prov.authStatus; prov.authStatus = () => ({ ok: false, detail: "no credential" });
  throwsCode(() => connectRepo(store, { revalidate: true }), "HOSTING_UNVERIFIED");
  assert.equal(store.read().repo!.provider, "github"); assert.ok(store.read().repo!.drift, "still pending");
  prov.authStatus = auth; const val = prov.validateRepo; prov.validateRepo = () => ({ ok: false, detail: "no access to acme/new" });
  throwsCode(() => connectRepo(store, { revalidate: true }), "HOSTING_UNVERIFIED", /no access to acme\/new/);
  assert.equal(store.read().repo!.repo, "site");
  prov.validateRepo = val;
  const meta = connectRepo(store, { revalidate: true });
  assert.deepEqual([meta.provider, meta.host, meta.owner, meta.repo, meta.drift], ["github", "github.com", "acme", "new", undefined].map((x, i) => i === 0 ? "bitbucket-cloud" : i === 1 ? "bitbucket.org" : x));
  assert.deepEqual(store.task(t.id).hosting, { provider: "github", host: "github.com", repo: "acme/site" }, "an existing task keeps its repository");
  assert.deepEqual(store.task(legacy.id).hosting, { provider: "github", host: "github.com", repo: "acme/site" }, "a task without a record gets the identity that was left");
  store.mutate((s) => { s.tasks[t.id]!.state = "PUBLISHING"; });
  throwsCode(() => publish(store, "1"), "TASK_HOSTING_MISMATCH", /never redirect/);
  assert.equal(describeIdentity(identityOfMeta(meta)), "Bitbucket Cloud bitbucket.org/acme/new");
});

test("monitor: a task of the old repository is read FROM the old repository; the new repository's PR with the same number is not mixed in", () => {
  const { f, store, ts } = githubProject(2);
  const [t, t2] = ts as [Task, Task];
  sh(f.work, "remote", "set-url", "origin", "git@bitbucket.org:acme/new.git");
  const prov = fakeProvider(); setProviderOverride(prov);
  const asked: string[] = [];
  const orig = prov.getPr;
  prov.getPr = (r, n) => { asked.push(`${r.host}/${r.owner}/${r.repo}#${n}`); return orig(r, n); };
  store.mutate((s) => {
    Object.assign(s.repo!, { provider: "bitbucket-cloud", host: "bitbucket.org", owner: "acme", repo: "new" });      // as after a revalidated switch
    s.tasks[t.id]!.pr = { number: 5, url: "u", state: "OPEN" } as never; s.tasks[t.id]!.state = "WAITING_CI";        // belongs to GitHub acme/site
    s.tasks[t2.id]!.hosting = { provider: "bitbucket-cloud", host: "bitbucket.org", repo: "acme/new" }; s.tasks[t2.id]!.pr = { number: 5, url: "u2", state: "OPEN" } as never; s.tasks[t2.id]!.state = "WAITING_CI";
  });
  tick(store, { force: true });
  assert.ok(asked.includes("github.com/acme/site#5"), `the old task was read from its own repository (${asked.join(", ")})`);
  assert.ok(asked.every((a) => a === "github.com/acme/site#5" || a.startsWith("bitbucket.org/acme/new#")), "nothing was read from anywhere else");
  assert.equal(asked.filter((a) => a === "github.com/acme/site#5").length >= 1, true);
});

test("monitor: while the remote is re-pointed (not yet revalidated) PRs are still read from the connected repository, and the pause is announced", () => {
  const { f, store, t } = githubProject();
  const prov = fakeProvider(); setProviderOverride(prov);
  const refs: string[] = []; const orig = prov.getPr; prov.getPr = (r, n) => { refs.push(`${r.host}/${r.owner}/${r.repo}`); return orig(r, n); };
  store.mutate((s) => { s.tasks[t.id]!.pr = { number: 5, url: "u", state: "OPEN" } as never; s.tasks[t.id]!.state = "WAITING_CI"; });
  sh(f.work, "remote", "set-url", "origin", "git@bitbucket.org:acme/site.git");
  tick(store, { force: true }); tick(store, { force: true });
  assert.ok(store.read().repo!.drift, "drift recorded");
  assert.ok(refs.length > 0 && refs.every((r) => r === "github.com/acme/site"), `reads stay with the original repository (${refs.join(", ")})`);
  const n = JSON.stringify(store.read()).match(/now points at/g) ?? [];
  assert.ok(n.length >= 1, "announced");
});

test("a conflict-update comment is posted only to the repository its pull request lives in", () => {
  const { store, t } = githubProject();
  const calls: number[] = [];
  const prov = fakeProvider(); prov.commentPr = (_r, n) => { calls.push(n); return { ok: true, detail: "posted", data: { posted: true } }; };
  store.mutate((s) => { const x = s.tasks[t.id]!; x.pr = { number: 9, url: "u", state: "OPEN" }; x.conflictJob = { state: "published", key: "k", files: ["a.ts"], targetSha: "abc1234", via: "approved", published: { at: new Date().toISOString(), head: "h" } } as never; });
  const bb = { ...prov, id: "bitbucket-cloud" as const, commentPr: prov.commentPr };
  postPendingComments(store, bb, { host: "bitbucket.org", owner: "acme", repo: "new" });
  assert.deepEqual(calls, [], "the task belongs to GitHub acme/site: no comment on another repository");
  postPendingComments(store, prov, { host: "github.com", owner: "acme", repo: "site" });
  assert.deepEqual(calls, [9], "its own repository is fine");
});
