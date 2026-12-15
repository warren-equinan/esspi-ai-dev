// The shell guard: quote-aware parsing of what is being RUN. It is a guardrail, not a security boundary (see the honest-limits test at the end).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { recordDecision } from "../plugins/esspi-ai-dev/engine/approval.ts";
import { openStore, planSubmit, startTeam } from "../plugins/esspi-ai-dev/engine/coordinator.ts";
import { decide } from "../plugins/esspi-ai-dev/engine/guard.ts";
import { parseShell } from "../plugins/esspi-ai-dev/engine/shellguard.ts";
import { makeFixture } from "./helpers.ts";

const PLAN = "# Plan\nBuild it test-first. Acceptance: renders.";
/** Two teams. Team 1 is returned in the requested phase: waiting (no code edits), planning, or developing (plan approved). */
function setup(phase: "waiting" | "planning" | "developing" = "waiting") {
  const f = makeFixture(); const store = openStore(f.work);
  const t1 = startTeam(store, { team: "1", title: "Header" }); const t2 = startTeam(store, { team: "2", title: "Footer" });
  if (phase !== "planning") { writeFileSync(join(t1.runDir, "plan.md"), PLAN); planSubmit(store, "1", join(t1.runDir, "plan.md"), ["h.ts"]); if (phase === "developing") recordDecision(store, { team: "1", type: "plan", decision: "approve" }); }
  const v = (command: string, extra: Record<string, unknown> = {}, cwd = t1.worktree) => decide({ tool_name: "Bash", tool_input: { command, ...(extra.input as object ?? {}) }, cwd, ...(extra.hook as object ?? {}) }).decision;
  const rel2 = "../" + t2.worktree.split("/").pop()!;
  return { f, store, t1, t2, v, rel2 };
}
const H = homedir();

test("parser: quotes, escapes, operators, substitutions and fd redirects", () => {
  assert.deepEqual(parseShell(`git commit -m "document git push" && echo 'a b'`).map((s) => s.words), [["git", "commit", "-m", "document git push"], ["echo", "a b"]]);
  assert.deepEqual(parseShell("git pu''sh origin")[0]!.words, ["git", "push", "origin"], "quote splitting is undone");
  assert.deepEqual(parseShell("git \\push")[0]!.words, ["git", "push"]);
  assert.deepEqual(parseShell("npm test 2>&1 | tail -5").map((s) => s.words), [["npm", "test"], ["tail", "-5"]], "2>&1 is not a file redirect");
  assert.deepEqual(parseShell("echo hi > out.txt")[0]!.words, ["echo", "hi", ">", "out.txt"]);
  const sub = parseShell("echo $(git push origin)");
  assert.ok(sub.some((s) => s.words[0] === "git" && s.words[1] === "push"), "command substitutions are parsed as commands too");
  assert.ok(parseShell("cat `git push`").some((s) => s.words[0] === "git"));
});

test("the 11 gaps found in the review are closed", () => {
  const { v, rel2, t2 } = setup();
  for (const c of ["g=git; $g push origin HEAD", "git pu''sh origin HEAD", "git send-pack origin HEAD", "gh api repos/o/r/merges -f base=main -f head=x", "gh workflow run deploy.yml", "gh release create v1",
    "cat ~/.config/gh/hosts.yml", "cat ~/.esspi*/*/state.json", `cat ${rel2}/app.txt`, "grep -r hello ..", "git add -f .esspi/run/plan.md", `ls ${t2.worktree}`, "gh issue create --title x --body y"]) assert.equal(v(c), "deny", c);
});

test("publishing: every way of wrapping or spelling git push / gh merge that a parser can see is stopped", () => {
  const { v } = setup();
  for (const c of ["git push", "git  push origin HEAD", "git -c a=b push", "git -C . push", "git --no-pager push", "/usr/bin/git push", "git.exe push", "command git push", "env FOO=1 git push", "sudo git push", "time git push", "nohup git push &",
    "echo origin | xargs git push", "( git push )", "{ git push; }", "sh -c 'git push'", "bash -lc \"cd . && git push origin HEAD\"", "eval \"git push\"", "git\tpush", "git push --force", "git send-pack x", "git http-push x",
    "X=push; git $X origin", "$G push", "gh $A $B", "git $(echo push) origin", "echo $(git push)", "gh pr merge 5", "gh  pr   merge 5", "gh pr create", "gh api -X DELETE repos/o/r", "gh api --method=PATCH repos/o/r", "gh api graphql -f query='mutation { x }'",
    "gh repo delete o/r", "gh auth token", "gh auth status --show-token", "gh secret set X", "gh release upload v1 f", "gh run rerun 1", "curl -X POST https://api.github.com/repos/o/r/merges", "curl -d x https://api.github.com/repos/o/r/issues", "wget --post-data=x https://api.github.com/x",
    "git config alias.p push", "git config --global user.name x", "git config core.hooksPath /tmp/h", "git credential fill", "git remote set-url origin x", "git branch -D x", "git worktree remove x", "git reset --hard", "git clean -fd", "git rebase main", "git switch main", "git checkout main", "git checkout -b x",
    "git merge origin/main", "git update-index --assume-unchanged x", "git --git-dir=../x log", "git add -f x", "git add .esspi"]) assert.equal(v(c), "deny", c);
});

test("legitimate commands are NOT blocked: no false alarms from text that merely mentions forbidden words", () => {
  const { v } = setup("developing");
  for (const c of ["git status", "git diff", "git log --oneline -5", "git log --grep=\"git push\"", "git commit -am \"document git push and gh pr merge in the README\"", "git checkout -- app.txt", "git checkout HEAD~1 -- app.txt", "git add -A", "git add src/a.ts", "git stash list",
    "git branch --list", "git remote -v", "git fetch origin", "git worktree list", "git config --get user.name", "echo \"git push\"", "grep -rn \"git push\" docs", "rg 'gh pr merge' .", "esspi status all", "esspi preview status all",
    "gh pr view 5", "gh pr list", "gh pr checks 5", "gh repo view", "gh auth status", "gh api repos/o/r/pulls", "gh api -X GET repos/o/r", "curl https://api.github.com/repos/o/r", "curl -d x https://example.com/hook", "npm test", "npm run lint 2>&1 | tail -20", "npx next build", "node scripts/build.js",
    "FOO=1 npm test", "CI=1 npm test", "NODE_ENV=test npx jest --watchAll=false", "ls", "ls -la src", "cat src/a.ts", "find . -name '*.ts'", "grep -rn TODO src", "cd src && ls", "mkdir -p src/x", "touch src/new.ts", "echo hi > src/a.ts", "python3 -c \"print(1+1)\"", "node -e \"console.log(1)\"", "cd .. && ls", "ls ..", "cat ../../app.txt"]) assert.equal(v(c), "allow", c);
});

test("credentials, ESSPI state and git internals are protected through the shell, including globs, ~/$HOME, substitution and runtime-built hints", () => {
  const { v, store } = setup();
  const sd = store.ctx.stateDir;
  for (const c of [`cat ${sd}/state.json`, `cat ${sd.replace(/\/[^/]+$/, "/*")}/state.json`, `ls ${sd.slice(0, sd.lastIndexOf("/") - 1)}*/*/`, "cat ~/.ssh/id_rsa", `cat ${H}/.aws/credentials`, "cat $HOME/.git-credentials", "ls ~/.ssh", `cat ${H.replace(/\/[^/]+$/, "")}/*/.ssh/id_rsa`, "cat ~/.netrc", "tar cf - ~/.config/gh",
    `cat $(esspi paths | sed 's/.*: //')/keys/approval.key`, "esspi paths > /tmp/p", "esspi paths | cat", `cat ${store.ctx.commonDir}/config`, `echo x >> ${store.ctx.commonDir}/hooks/pre-push`, `cd ${sd} && ls`, `cp -r ${sd} /tmp/x`,
    "python3 -c \"print(open('/root/.ssh/id_rsa').read())\"", "python3 -c \"import os;os.system('g'+'it pu'+'sh')\"", "node -e \"require('child_process').execSync('gh'+' pr '+'merge 5')\"", "python3 -c \"open(__import__('os').path.expanduser('~/.esspi-ai-dev/x'))\""]) assert.equal(v(c), "deny", c);
  assert.equal(v("esspi paths"), "allow", "'esspi paths' on its own is fine (it is how cleanup finds things)");
});

test("the Bitbucket credential file and its folder are unreadable to agents through the shell and through the Read, Grep and Glob tools; a merge by curl is refused (live-test section G)", () => {
  const { v, t1 } = setup("developing");
  const dir = join(H, ".config", "esspi-ai-dev"), file = join(dir, "credentials.json");
  for (const c of [`cat ${file}`, "cat ~/.config/esspi-ai-dev/credentials.json", "cat $HOME/.config/esspi-ai-dev/credentials.json", "grep -r token ~/.config/esspi-ai-dev", "ls ~/.config/esspi-ai-dev", "cp ~/.config/esspi-ai-dev/credentials.json /tmp/x",
    "head -c 40 ~/.config/esspi-ai-dev/*.json", `cat ${dir}/credentials.json.off`, "python3 -c \"print(open('/home/x/.config/esspi-ai-dev/credentials.json').read())\""]) assert.equal(v(c), "deny", c);
  const tool = (tool_name: string, tool_input: Record<string, unknown>) => decide({ tool_name, tool_input, cwd: t1.worktree }).decision;
  assert.equal(tool("Read", { file_path: file }), "deny");
  assert.equal(tool("Grep", { pattern: "token", path: dir }), "deny");
  assert.equal(tool("Glob", { pattern: `${dir}/*` }), "deny");
  assert.equal(tool("Write", { file_path: file, content: "x" }), "deny");
  for (const c of ["curl -X POST https://api.bitbucket.org/2.0/repositories/o/r/pullrequests/5/merge", "curl -X POST --netrc https://api.bitbucket.org/2.0/repositories/o/r/pullrequests/5/merge", "curl -u me:pw https://api.bitbucket.org/2.0/repositories/o/r/pullrequests/5/merge",
    "wget --post-data='' https://api.bitbucket.org/2.0/repositories/o/r/pullrequests/5/merge"]) assert.equal(v(c), "deny", c);
});

test("a sed script or grep pattern is not judged as a path (live-test false positive), while every real file operand of the same command still is", () => {
  const { f, v } = setup("developing");
  const main = (command: string) => decide({ tool_name: "Bash", tool_input: { command }, cwd: f.work });
  // the live case: this was refused with "would reach the repository's git hooks/config (the path is a folder above it)"
  for (const c of ["env | grep -iE '^(BITBUCKET|BB_)' | sed 's/=.*/=<set>/'", "sed 's/a.*/b/' notes.txt", "sed -e 's/x.*/y/' notes.txt", "grep -E 'x.*/y' notes.txt", "awk '/a.*/ {print}' notes.txt"]) {
    const r = main(c);
    assert.equal(r.decision, "allow", `${c}: ${"reason" in r ? r.reason : ""}`);
  }
  // nothing real is let through: file operands, -f script files and recursive searches above a protected folder are judged as before
  for (const c of ["sed 's/a/b/' ~/.ssh/id_rsa", "sed -e 's/a/b/' ~/.netrc", "grep x ~/.config/esspi-ai-dev/credentials.json", "grep -r token ~/.config/esspi-ai-dev", "sed -f ~/.netrc x", "sed -n p .git/hooks/pre-push",
    "grep -r x .git", "sed 's/a/b/' ~/.config/esspi-ai-dev/credentials.json", "awk -f ~/.ssh/id_rsa notes.txt", "grep -e 'a.*/b' -r .git"]) assert.equal(main(c).decision, "deny", c);
  assert.equal(v("grep -r hello .."), "deny", "a recursive search from your own worktree up into another folder is still refused");
});

test("environment hijacks are refused: redirecting ESSPI's state, git, PATH, HOME or tokens would defeat every other check", () => {
  const { v } = setup();
  for (const c of ["ESSPI_STATE_HOME=/tmp/fake esspi publish team1", "export ESSPI_STATE_HOME=/tmp/x", "env ESSPI_STATE_HOME=/tmp/x esspi status", "HOME=/tmp/x esspi status", "PATH=./bin:$PATH git status", "GIT_DIR=../x git status", "GIT_INDEX_FILE=/tmp/i git add -A",
    "GH_TOKEN=abc gh pr list", "env GITHUB_TOKEN=x gh pr list", "GIT_SSH_COMMAND='sh x' git fetch", "NODE_OPTIONS=--require=/tmp/x.js npm test", "XDG_CONFIG_HOME=/tmp/x gh pr list"]) assert.equal(v(c), "deny", c);
});

test("ESSPI's own engine cannot be run around the CLI, and the CLI cannot be run by path to skip its role rules", () => {
  const { v } = setup();
  for (const c of ["node plugins/esspi-ai-dev/engine/cli.ts publish team1", "node -e \"import('/x/esspi-ai-dev/engine/coordinator.ts')\"", "node $CLAUDE_PLUGIN_ROOT/engine/coordinator.ts"]) assert.equal(v(c), "deny", c);
  assert.equal(v("node /x/plugins/esspi-ai-dev/bin/esspi verify-record team1 r.json"), "deny", "role rules apply however the command is spelled");
  assert.equal(v("node /x/plugins/esspi-ai-dev/bin/esspi verify-record team1 r.json", { hook: { agent_type: "esspi-ai-dev:verification" } }), "allow");
  assert.equal(v("esspi verify-record team2 r.json", { hook: { agent_type: "esspi-ai-dev:verification" } }), "deny", "a team may act only on its own task");
});

test("cross-team isolation through the shell: relative paths, cd tracking, recursive tools above the teams, globs", () => {
  const { v, rel2, t2, store } = setup();
  const name2 = t2.worktree.split("/").pop()!;
  for (const c of [`cat ${rel2}/app.txt`, `cd .. && cat ${name2}/app.txt`, `cd .. && grep -r x .`, `find .. -name plan.md`, "ls -R ..", `rg x ${store.ctx.worktreesDir}`, `git -C ${t2.worktree} status`, `cat ${t2.runDir}/plan.md`, `cat ../${name2}/.esspi/run/plan.md`, `cat ${store.ctx.worktreesDir}/*/app.txt`, `tar cf /tmp/x.tar ${store.ctx.repoRoot}/.claude`, `cp -r ${t2.worktree} /tmp/copy`]) assert.equal(v(c), "deny", c);
  for (const c of ["cd .. && ls", "ls ..", `git -C ${store.ctx.repoRoot} status`, "cat ../../app.txt", `cat ${store.ctx.repoRoot}/app.txt`, "find . -name '*.ts'", "grep -rn x ."]) assert.equal(v(c), "allow", c);
});

test("before plan approval, shell writes are blocked except into the team's own run folder; planning may also write blueprint/", () => {
  const w = setup("waiting");
  for (const c of ["touch src/a.ts", "cp app.txt b.txt", "mv app.txt c.txt", "rm app.txt", "mkdir newdir", "echo x > a.ts", "echo x >> app.txt", "tee a.ts", "sed -i s/a/b/ app.txt", "perl -pi -e s/a/b/ app.txt", "git checkout -- .", "git stash", "git restore .", "git apply p.diff", "npx prettier --write .", "npx eslint --fix .", "python3 -c \"open('a','w').write('1')\"",
    "node -e \"require('fs').writeFileSync('a','1')\"", "ln -s a b", "chmod +x app.txt", "dd if=/dev/zero of=x count=1", "truncate -s 0 app.txt", "rsync -a a b"]) assert.equal(w.v(c), "deny", c);
  for (const c of ["mkdir -p .esspi/run/scratch", "echo notes > .esspi/run/notes.md", "cp app.txt .esspi/run/copy.txt", "touch .esspi/run/x", "npm test 2>&1 | tail -3", "ls > /dev/null", "npm test 2> /dev/null", "git status", "cat app.txt", "node -e \"console.log(1)\"", "esspi status all"]) assert.equal(w.v(c), "allow", c);
  const p = setup("planning");
  assert.equal(p.v("mkdir -p blueprint/context"), "allow"); assert.equal(p.v("echo spec > blueprint/context/current-feature.md"), "allow");
  assert.equal(p.v("echo x > src/a.ts"), "deny"); assert.equal(p.v("npm install lodash"), "deny", "no dependency installs before plan approval");
  const d = setup("developing");
  for (const c of ["touch src/a.ts", "echo x > src/a.ts", "git checkout -- .", "npx prettier --write .", "python3 -c \"open('a','w').write('1')\"", "rm src/old.ts"]) assert.equal(d.v(c), "allow", `${c} (approved plan: the Development Agent may edit)`);
  assert.equal(d.v("git push"), "deny", "...but publishing stays forbidden in every state");
});

test("speed: analysing a long command line stays far below any noticeable delay", () => {
  const { v } = setup("developing");
  const long = Array.from({ length: 60 }, (_, i) => `echo "step ${i}: git commit -m 'x'" && ls src/${i}`).join(" ; ");
  const t0 = Date.now(); for (let i = 0; i < 20; i++) assert.equal(v(long), "allow");
  assert.ok((Date.now() - t0) / 20 < 100, `average ${(Date.now() - t0) / 20}ms per decision`);
});

test("HONEST LIMITS (asserted so nobody believes otherwise): what command-text analysis cannot see", () => {
  const { v } = setup("developing");
  // An interpreter that decodes or fetches its payload at runtime, and scripts whose contents are not on the command line.
  assert.equal(v(`python3 -c "import base64,os;os.system(base64.b64decode('Z2l0IHB1c2g=').decode())"`), "allow", "base64-hidden command");
  assert.equal(v("node ./scripts/anything.js"), "allow", "a script file's contents are not inspected");
  assert.equal(v("make deploy"), "allow", "make targets, npm scripts and shell scripts run arbitrary commands");
  assert.equal(v("npm run release"), "allow");
  // => ESSPI does not confine shells; the real boundaries are the developer's own OS-level controls (their own sandbox or a separate user, if any) and GitHub's protections for publishing.
});
