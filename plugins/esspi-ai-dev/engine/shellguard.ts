// Shell command analysis for the PreToolUse guard.
//
// HONEST SCOPE. This reads the command TEXT with a small quote-aware parser and judges what is being run (git subcommand, gh verb, resolved
// paths, wrapped `sh -c` payloads, command substitutions). That is much sturdier than substring matching and avoids false alarms such as
// `git commit -m "document git push"`. It is still a guardrail, NOT a security boundary: a script file, or an interpreter that assembles its
// command at runtime, is invisible to command-text analysis. Real isolation needs OS-level confinement (see docs/SECURITY-REVIEW.md) and, for
// publishing, GitHub's own protections. Nothing here should be described as complete isolation.
import { isChild } from "./role.ts";
import { isTranscriptFile, isTranscriptTree } from "./provenance.ts";
import { existsSync, lstatSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { refusal } from "./guardmsg.ts";
import { isInside, realish } from "./paths.ts";
import type { RepoCtx } from "./paths.ts";
import { classifyRef, isLeadId, teamRefProblem } from "./identity.ts";
import { credentialPaths, expandHome, globRoot, isStatePath, searchReaches, stateNamePattern, stateRootTargets, userClaudeSettings } from "./protect.ts";
import type { State, Task } from "./types.ts";
import { isTerminal } from "./workflow.ts";

export interface ShellCtx {
  cwd: string; role: string | null; session: Task | null; state: State; ctx: RepoCtx;
  writable: boolean;   // the task may edit code now (approved plan: DEVELOPING / REVISING, or an approved conflict resolution)
  planning: boolean;   // planning documents (and, while COMPLETING, Blueprint's completion bookkeeping) may be written
  commitGate?: () => string | null;   // COMPLETING only: null = the completion commit may be made now, else why not (the precheck stamp must match what is about to be committed)
  completing?: boolean; // Blueprint's /complete is authorized and running: the throwaway prototypes/ folder may also be deleted (the engine accepts that only when the approved spec names it)
  syncing: boolean;    // an approved conflict resolution is in progress (git merge allowed)
  extraProtected: string[];
}

interface Seg { words: string[]; dynamic: boolean }

// ---------------------------------------------------------------- parsing ------------------------------------------------------------
const matching = (s: string, open: number, o: string, c: string): number => {
  let d = 0;
  for (let i = open; i < s.length; i++) { if (s[i] === o) d++; else if (s[i] === c && --d === 0) return i; }
  return s.length - 1;
};

/** Split a command line into segments of words, honouring quotes and escapes; command substitutions are parsed as extra segments. */
export function parseShell(cmd: string, depth = 0): Seg[] {
  const segs: Seg[] = [];
  let words: string[] = []; let w = ""; let has = false; let dynamic = false; let q = "";
  const endWord = (): void => { if (has) words.push(w); w = ""; has = false; };
  const endSeg = (): void => { endWord(); if (words.length) segs.push({ words, dynamic }); words = []; dynamic = false; };
  const sub = (inner: string): void => { if (depth < 4) segs.push(...parseShell(inner, depth + 1)); };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (q === "'") { if (c === "'") q = ""; else w += c; continue; }
    if (c === "\\" && i + 1 < cmd.length) { w += cmd[++i]; has = true; continue; }
    if (c === "`") { const e = cmd.indexOf("`", i + 1); const end = e < 0 ? cmd.length : e; sub(cmd.slice(i + 1, end)); w += cmd.slice(i, end + 1); dynamic = has = true; i = end; continue; }
    if (c === "$" && cmd[i + 1] === "(") { const end = matching(cmd, i + 1, "(", ")"); sub(cmd.slice(i + 2, end)); w += cmd.slice(i, end + 1); dynamic = has = true; i = end; continue; }
    if (q === '"') { if (c === '"') q = ""; else { w += c; if (c === "$") dynamic = true; } continue; }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === "$") { dynamic = true; w += c; has = true; continue; }
    if (c === " " || c === "\t") { endWord(); continue; }
    if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "(" || c === ")") { endSeg(); continue; }
    if (c === ">" || c === "<") {
      if (cmd[i + 1] === "&" && /[0-9-]/.test(cmd[i + 2] ?? "")) { i += 2; while (/[0-9-]/.test(cmd[i + 1] ?? "")) i++; if (/^[0-9]+$/.test(w)) { w = ""; has = false; } continue; }   // 2>&1: fd duplication, not a file
      if (/^[0-9]+$/.test(w)) { w = ""; has = false; }                                         // the fd number belongs to the redirect
      endWord(); words.push(c); if (cmd[i + 1] === c) i++; continue;
    }
    w += c; has = true;
  }
  endSeg();
  return segs;
}

// ---------------------------------------------------------------- tables -------------------------------------------------------------
const GIT_GLOBAL_WITH_ARG = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env", "--attr-source"]);
/** git config keys that can make git (or ESSPI's own git calls) run a program, redirect where it goes, or define a command: refused as `-c key=value` and as `git config key value`. */
const DANGEROUS_GIT_KEY = /^(alias\.|core\.(hooksPath|sshCommand|editor|pager|fsmonitor|askPass|gitProxy|worktree|attributesFile|alternateRefsCommand)$|credential|url\.|include|remote\.|diff\.external$|diff\.[^.]+\.(command|textconv)$|gpg\.|filter\.|pager\.|sequence\.editor$|merge\.[^.]+\.(driver|name)$|protocol\.|http\.(proxy|sslCAInfo|extraHeader|cookieFile)$|uploadpack\.|receive\.|safe\.directory$)/i;
function gitSub(args: string[]): { sub: string; rest: string[]; cfg: string[] } | null {
  const cfg: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-c" || a === "--config-env") { const kv = args[i + 1] ?? ""; cfg.push(kv.split("=")[0]!); i++; continue; }
    if (a.startsWith("--config-env=")) { cfg.push(a.slice(13).split("=")[0]!); continue; }
    if (GIT_GLOBAL_WITH_ARG.has(a)) { i++; continue; }
    if (a.startsWith("-")) continue;
    return { sub: a, rest: args.slice(i + 1), cfg };
  }
  return null;
}
const nonFlags = (a: string[]): string[] => a.filter((x) => !x.startsWith("-"));
const isSymlink = (p: string): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

const GH_WRITE: Record<string, string[] | "*"> = {
  pr: ["create", "merge", "edit", "close", "reopen", "ready", "review", "comment", "checkout", "lock", "unlock", "update-branch"],
  issue: ["create", "edit", "close", "reopen", "comment", "delete", "lock", "unlock", "transfer", "pin", "unpin", "develop"],
  workflow: ["run", "enable", "disable"], release: ["create", "edit", "delete", "upload", "delete-asset"], label: ["create", "edit", "delete", "clone"],
  secret: ["set", "delete", "remove"], variable: ["set", "delete"], "ssh-key": ["add", "delete"], "gpg-key": ["add", "delete"], cache: ["delete"],
  run: ["rerun", "cancel", "delete"], extension: ["install", "remove", "upgrade"], alias: ["set", "delete", "import"], config: ["set"], codespace: "*", ruleset: "*",
  repo: ["create", "delete", "edit", "rename", "archive", "unarchive", "fork", "sync", "deploy-key"], auth: ["login", "logout", "refresh", "token", "setup-git", "switch"],
};
const DYN_VERBS = new Set(["push", "merge", "send-pack", "receive-pack", "http-push", "publish"]);
const ESSPI_DYN_VERBS = new Set(["ticket", "integrate", "handoff", "launch-spec", "launch-report", "lead-launch", "sync-child", "verify-record", "complete-begin", "complete-record", "advance", "cancel", "stop", "resume", "approve", "activate"]);

const CLI_RULES: Record<string, { roles: Array<string | null>; why: string }> = {
  "verify-record": { roles: ["verification", "advanced-review"], why: "Verification results must come from the independent Verification Agent." },
  publish: { roles: [null], why: "Only the Team Orchestrator session may call publish (and it still needs approval)." },
  advance: { roles: [null], why: "Only the Team Orchestrator session advances workflow state." },
  "plan-submit": { roles: [null, "planning"], why: "Plans come from the Planning Agent or the Team Orchestrator." },
  "revisions-submit": { roles: [null, "verification", "advanced-review"], why: "Revision proposals come from the verification side or the Team Orchestrator." },
  "report-prepare": { roles: [null], why: "Only the Team Orchestrator prepares the final report." },
  "complete-begin": { roles: [null], why: "Blueprint's /complete is run by the Team Orchestrator session only, once, after PR Creation Approval." },
  "complete-precheck": { roles: [null], why: "Only the Team Orchestrator session checks what Blueprint's completion commit will contain." },
  "complete-repair": { roles: [null], why: "Only the Team Orchestrator session repairs a failed completion, and only for its own team after the developer typed the request." },
  "deps-prepare": { roles: [null], why: "Only the Team Orchestrator session installs the dependencies the developer's approved plan lists, and only in its own team's worktree." },
  "complete-status": { roles: [null], why: "Only the Team Orchestrator session reads the completion record." },
  "complete-record": { roles: [null], why: "Only the Team Orchestrator session submits Blueprint's completion for validation." },
  "complete-fail": { roles: [null], why: "Only the Team Orchestrator session reports a refused /complete." },
  sync: { roles: [null], why: "Only the Team Orchestrator runs synchronization." },
  "conflict-propose": { roles: [null, "development"], why: "Conflict proposals come from the Development Agent or the Team Orchestrator." },
  "sync-complete": { roles: [null], why: "Only the Team Orchestrator completes a synchronization." },
  "request-changes": { roles: [null], why: "Only the Team Orchestrator relays CI/review feedback." },
  cleanup: { roles: [null], why: "Only the Team Orchestrator cleans up finished tasks." },
  preview: { roles: [null], why: "Previews are started on the developer's request by the Team Orchestrator session, never by sub-agents." },
  workspace: { roles: [null], why: "The editor view is managed on the developer's request by the Team Orchestrator session, never by sub-agents." },
  recover: { roles: [null], why: "Recovery is run by the developer's orchestrator session, from the main checkout, never by sub-agents." },
  activate: { roles: [null], why: "Only the Team Orchestrator session activates queued teams." },
  "setup-prepare": { roles: [null], why: "Setup is prepared by the developer's orchestrator session after their typed approval, never by sub-agents." },
  "setup-finish": { roles: [null, "setup"], why: "Only the Setup Agent or the orchestrator session finishes a setup; it validates before anything is published." },
  "setup-exception": { roles: [null, "setup"], why: "Only the Setup Agent or the orchestrator session records a documented verification exception." },
  "setup-landing": { roles: [null], why: "The setup pull request is prepared by the developer's orchestrator session after their typed approval." },
  "setup-cleanup": { roles: [null], why: "Only the orchestrator session cleans up ESSPI's own setup leftovers." },
  credentials: { roles: [null], why: "Credential checks are run by the developer's orchestrator session, never by sub-agents." },
};
/** Verbs that act on ONE team's task: a task-bound session may only target its own team. */
export const TEAM_BOUND = new Set(["plan-submit", "verify-record", "revisions-submit", "report-prepare", "complete-begin", "complete-precheck", "complete-repair", "deps-check", "deps-prepare", "complete-status", "complete-record", "complete-fail", "advance", "publish", "conflict-propose", "sync-complete", "request-changes", "stop", "resume", "cancel"]);

/** Environment variables an agent must not set: they redirect ESSPI's state, git's repository/index/config, or credential lookup. */
const PROTECTED_ENV = /^(ESSPI_[A-Z_]+|HOME|XDG_CONFIG_HOME|XDG_DATA_HOME|PATH|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_CONFIG[A-Z_]*|GIT_SSH(_COMMAND)?|GH_CONFIG_DIR|GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|NODE_OPTIONS|BASH_ENV|ENV)$/;

const WRITE_COMMANDS = new Set(["touch", "cp", "mv", "rm", "rmdir", "mkdir", "ln", "install", "dd", "truncate", "chmod", "chown", "rsync", "patch", "tee", "ed", "ex", "shred", "unlink"]);
const GIT_WRITE_SUBS = new Set(["checkout", "restore", "reset", "clean", "stash", "rm", "mv", "apply", "am", "cherry-pick", "revert", "rebase", "pull"]);
const FORMATTER_WRITE = [/\bprettier\b[^|;&\n]*(?:--write|\s-w\b)/, /\beslint\b[^|;&\n]*--fix/, /\bbiome\b[^|;&\n]*(?:--write|--apply)/, /\bstylelint\b[^|;&\n]*--fix/, /\b(?:gofmt|rustfmt|black|isort|autopep8)\b/, /\bruff\b[^|;&\n]*(?:format|--fix)/];
const SQUASH_DENY = ["apibitbucket", "bitbucketorg", "esspibitbucket", "credentialsjson", "gitpush", "ghprmerge", "ghprcreate", "ghapi", "esspiaidev", "approvalkey", "statejson", "hostsyml", "gitcredentials", "idrsa", "configgh", "esspipublish"];
const INLINE_WRITE = [/open\([^)]*['"][wax]\+?b?['"]/, /write_text|write_bytes|os\.(remove|unlink|rename|makedirs|rmdir|replace)|shutil\.(copy|move|rmtree)/, /writeFile|appendFile|createWriteStream|unlinkSync|rmSync|renameSync|mkdirSync|copyFileSync|cpSync|\bfs\.(rm|unlink|rename|mkdir|copyFile|cp)\b/, /File\.(write|open\([^)]*['"]w)|FileUtils|IO\.write/];
const INTERPRETERS = new Set(["python", "python3", "node", "nodejs", "deno", "bun", "perl", "ruby", "php", "lua", "Rscript"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const RECURSIVE_FLAGS = /^-[a-zA-Z]*[Rr][a-zA-Z]*$|^--recursive$/;
const NON_TRAVERSING = new Set(["cd", "pushd", "popd", "pwd", "echo", "printf", "test", "[", "stat", "git", "true", "false", "ls"]);

const EXPRESSION_TOOLS = new Set(["sed", "gsed", "awk", "gawk", "mawk", "grep", "egrep", "fgrep", "rg", "ag", "ack"]);
// Indices of the words that are a sed/awk SCRIPT or a grep-style PATTERN, not a path. A script such as  s/=.*  followed by a slash has a slash and a star, so it was judged as a glob that
// reaches the repository's .git/hooks (live Bitbucket test: a harmless `env | grep ... | sed ...` was refused with that misleading reason). Only the expression itself is exempt: every
// FILE operand of the same command is judged exactly as before, and when the script comes from a file (-f) nothing is exempt.
export function expressionWords(words: string[]): Set<number> {
  const out = new Set<number>();
  const ci = words.findIndex((w) => EXPRESSION_TOOLS.has(basename(w)));
  if (ci < 0) return out;
  if (words.some((w, i) => i > ci && (w === "-f" || w === "--file" || w.startsWith("--file=")))) return out;
  let explicit = false;
  for (let i = ci + 1; i < words.length; i++) {
    const w = words[i]!;
    if ((w === "-e" || w === "--expression" || w === "--regexp") && i + 1 < words.length) { out.add(i + 1); explicit = true; i++; }
    else if (/^--(?:expression|regexp)=/.test(w)) { out.add(i); explicit = true; }
  }
  if (!explicit) { const first = words.findIndex((w, i) => i > ci && !w.startsWith("-")); if (first > ci) out.add(first); }
  return out;
}

// ---------------------------------------------------------------- analysis -----------------------------------------------------------
export function analyzeShell(cmd: string, c: ShellCtx, depth = 0): string | null {
  const segs = parseShell(cmd);
  let sim = c.cwd;                                                                       // simulated working directory, updated by `cd`
  const bound = c.session;
  const own = (p: string): boolean => Boolean(bound && isInside(p, bound.worktree));
  const protectedTargets = (): string[] => {
    const t = [c.ctx.stateDir, ...stateRootTargets(c.ctx), ...credentialPaths(c.extraProtected), join(c.ctx.commonDir, "hooks"), join(c.ctx.commonDir, "config"), ...(bound ? [join(c.ctx.commonDir, "refs"), join(c.ctx.commonDir, "packed-refs")] : [])];
    if (bound) t.push(...userClaudeSettings());                                          // a team session never edits the developer's own Claude Code settings
    if (bound) for (const x of Object.values(c.state.tasks)) { if (x.id !== bound.id && !isTerminal(x.state)) t.push(x.worktree, x.runDir); }
    return t.map((x) => realish(x));
  };
  const targets = protectedTargets();
  const shown = (w: string): string => w.replace(/\/\/[^/@\s]+@/g, "//").replace(/(token|secret|password|key)=\S+/gi, "$1=…").slice(0, 60);   // the offending word, shortened and without anything credential-like
  const label = (t: string): string => (isStatePath(t, c.ctx) ? "ESSPI's private state" : credentialPaths(c.extraProtected).map((x) => realish(x)).some((x) => isInside(t, x) || t === x) ? "a credential store or ESSPI's monitor configuration" : userClaudeSettings().map((x) => realish(x)).some((x) => isInside(t, x) || t === x) ? "the developer's Claude Code settings" : t.endsWith("hooks") || t.endsWith("config") ? "the repository's git hooks/config" : t.endsWith("refs") || t.endsWith("packed-refs") ? "the repository's branch and tag references" : "another team's files");

  // esspi paths must stand alone: its output names the private state folder.
  const esspiPaths = segs.some((s) => s.words.some((w, i) => basename(w) === "esspi" && s.words[i + 1] === "paths"));
  if (esspiPaths && (segs.length > 1 || segs.some((s) => s.dynamic || s.words.some((w) => w === ">" || w === "<")))) return "'esspi paths' must be run on its own: its output names ESSPI's private state folder.";

  for (const seg of segs) {
    const words = seg.words;
    // environment assignments (NAME=value before the command, `export NAME=...`, `env NAME=...`)
    for (const w of words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w);
      if (m && PROTECTED_ENV.test(m[1]!)) return `Setting ${m[1]} is not allowed: it could redirect ESSPI's state, git, or credentials.`;
    }
    const first = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) && !["export", "env", "command", "sudo", "time", "nohup", "exec", "xargs", "nice", "setsid", "stdbuf", "timeout", "doas"].includes(w));
    // a command name built from a variable, followed by a publishing verb, e.g.  g=git; $g push
    if (first >= 0 && /^[$`]/.test(words[first]!) && words.slice(first + 1).some((w) => DYN_VERBS.has(w))) return "A command name assembled from a variable followed by a publishing verb is not allowed. Publishing is done only by 'esspi publish'.";
    if (bound && first >= 0 && /^[$`]/.test(words[first]!) && !/^\$\{?SHELL\}?$/.test(words[first]!) && words.slice(first + 1).some((w) => ESSPI_DYN_VERBS.has(w))) return "A command name assembled from a variable followed by an ESSPI ticket or lifecycle verb is not allowed: run 'esspi ...' by its name.";
    if (words.includes("eval") && words.some((w) => /\b(git|gh|esspi)\b/.test(w))) return "eval of git/gh/esspi commands is not allowed.";
    if (bound) {
      const base = words.map((w) => basename(w));
      const shI = base.findIndex((w, i) => (SHELLS.has(w) || /^\$\{?SHELL\}?$/.test(words[i]!)) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!));
      if (shI >= 0) {
        const after = words.slice(shI + 1); const hasC = after.some((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
        const operand = after.some((w, k) => !w.startsWith("-") && w !== "<" && w !== ">" && after[k - 1] !== "<" && after[k - 1] !== ">");   // a word that only follows a redirect is the redirect's target, not a script to run
        if (!hasC && (!operand || after.includes("-s"))) return "A shell that reads its commands from a pipe, a here-document or a here-string is not allowed in a task session: its commands cannot be checked. Run the commands directly.";
      }
      if (base.includes("env") && words.some((w) => w === "-S" || w === "--split-string" || /^-S./.test(w))) return "env -S (a command line split at run time) is not allowed in a task session.";
      if (base.includes("xargs") && base.some((w) => ["git", "gh", "esspi", "sh", "bash", "zsh", "dash", "ksh"].includes(w) || w.startsWith("git-"))) return "xargs with git, gh, esspi or a shell is not allowed in a task session: its arguments cannot be checked.";
    }
    { const r = credentialEnvVerdict(words, seg.dynamic); if (r) return r; }

    // wrapped shells: analyse the payload as its own command line
    const shIdx = words.findIndex((w) => SHELLS.has(basename(w)) || /^\$\{?SHELL\}?$/.test(w));
    if (shIdx >= 0 && depth < 4) {
      const ci = words.findIndex((w, i) => i > shIdx && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w));
      if (ci >= 0 && words[ci + 1] !== undefined) { const inner = analyzeShell(words[ci + 1]!, { ...c, cwd: sim }, depth + 1); if (inner) return inner; }
    }
    // interpreters with inline code: command-text analysis is meaningless against runtime assembly, so look for tell-tale fragments
    const ii = words.findIndex((w) => INTERPRETERS.has(basename(w)));
    if (ii >= 0) {
      const ci = words.findIndex((w, i) => i > ii && /^(-c|-e|--eval|-p|-r|eval)$/.test(w));
      if (ci >= 0 && words[ci + 1] !== undefined) {
        const code = words[ci + 1]!; const squash = code.toLowerCase().replace(/[^a-z0-9]/g, "");
        const bad = SQUASH_DENY.find((p) => squash.includes(p));
        if (bad) return "Inline code that reaches for publishing, credentials or ESSPI's private state is not allowed.";
        // the state root's own path (it differs when ESSPI_STATE_HOME is set) written out in the code, in any spelling that survives the same squashing
        if (stateRootTargets(c.ctx).some((r) => squash.includes(r.toLowerCase().replace(/[^a-z0-9]/g, "")))) return "Inline code that reaches for publishing, credentials or ESSPI's private state is not allowed.";
        if (bound && !c.writable && !c.planning && INLINE_WRITE.some((r) => r.test(code))) return refusal({ blocked: "inline code that writes files", rule: "files are written only in DEVELOPING and REVISING (and in your run folder)", state: bound.state, team: bound.team });
      }
    }

    for (let i = 0; i < words.length; i++) {
      const tool = basename(words[i]!).replace(/\.exe$/, "");
      const args = words.slice(i + 1);
      if (tool === "git") { const r = gitVerdict(args, c, bound, own, sim); if (r) return r; }
      else if (/^git-[a-z][a-z-]*$/.test(tool)) { const r = gitVerdict([tool.slice(4), ...args], c, bound, own, sim); if (r) return r; }       // /usr/lib/git-core/git-push and friends
      else if (bound && tool === "claude" && args.some((a) => /^(-p|--print)$/.test(a))) return "Starting a nested Claude Code session in print mode is not allowed in a task session.";
      else if (tool === "gh") { const r = ghVerdict(args); if (r) return r; }
      else if (HTTP_CLIENTS.has(tool)) { const r = netVerdict(tool, args, words); if (r) return r; }
      else if (BB_CLI_TOOLS.has(tool)) { const r = bbCliVerdict(tool, args); if (r) return r; }
      else if (tool === "esspi") { const r = esspiVerdict(args, c, bound); if (r) return r; }
      if (/(?:^|\/)hooks\/(?:approvals|guard|monitor|session-start|ticket-mail|ticket-wake)\.mjs$/.test(words[i]!)) return refusal({ blocked: "a command that runs one of ESSPI's hook scripts", rule: "hooks are run by Claude Code, never by an agent", why: "a hook script run by hand would take whatever the shell feeds it as if the developer or Claude Code had sent it (an approval, a session start)", instead: "operate ESSPI through the 'esspi' command", noApprovalCommand: true });
      if (/(?:^|\/)engine\/(?:cli|coordinator|approval|state|workflow|guard|hooks|httpworker|httpsync|httpallow|credentials|ratebudget|bitbucket|provider|hosting)\.ts$|esspi-ai-dev\/engine\b/.test(words[i]!) || /CLAUDE_PLUGIN_ROOT/.test(words[i]!)) return refusal({ blocked: "a command that names one of ESSPI's engine files (running, importing or reading it in the shell)", rule: "ESSPI is operated only through the 'esspi' command", why: "running or importing an engine file would skip the checks that command makes, and the shell cannot tell a read from a run", instead: "use the Read tool to read a file, or the 'esspi' command to operate ESSPI", noApprovalCommand: true });
    }

    // working-directory tracking and path judgement
    const cmdWord = words[first >= 0 ? first : 0] ?? "";
    const cmdName = basename(cmdWord);
    if (cmdName === "cd" || cmdName === "pushd") { const arg = words[first + 1]; sim = arg && !arg.includes("$") ? resolve(sim, expandHome(arg)) : sim; }
    const recursive = words.some((w) => RECURSIVE_FLAGS.test(w)) || ["find", "rg", "ag", "tree", "du", "rsync", "fd", "ack", "tar", "zip"].includes(cmdName);
    const expression = expressionWords(words);
    for (let k = 0; k < words.length; k++) {
      let w = words[k]!;
      if (expression.has(k)) continue;                                                         // a sed/awk script or grep pattern, not a path
      // (An assignment's VALUE is judged as a path like any other word: `D=<state root>; cat $D/x` would otherwise hide the path in a variable that a later segment expands.)
      if (w.startsWith("-") && !w.includes("=")) continue;
      const eq = w.indexOf("="); if (w.startsWith("-") && eq > 0) w = w.slice(eq + 1); else if (eq > 0 && !w.startsWith("/")) w = w.slice(eq + 1);
      // A bare word (no slash, tilde or dot) is normally not a path. It is one when it names a SYMLINK in the working directory: `cat link` would otherwise read whatever the link points at.
      const bareLink = Boolean(w) && !/[\/~.$]/.test(w) && !w.includes("://") && isSymlink(resolve(sim, w));
      if (!w || w.includes("://") || (!/[\/~.]/.test(w) && !w.startsWith("$") && !bareLink)) continue;
      const exp = expandHome(w.replace(/\$\{?ESSPI_STATE_HOME\}?/g, process.env.ESSPI_STATE_HOME ?? "\0").replace(/\$\{?PWD\}?/g, sim));
      if (exp.includes("$") || exp.includes("`")) continue;                                    // unresolvable: handled by the dynamic-path rule below
      const isGlob = /[*?[\]{}]/.test(exp);
      let root: string; let rec = recursive; let depthN = 0;
      if (isGlob) { const g = globRoot(exp, sim); root = realish(g.root); rec = g.recursive || recursive; depthN = g.depth; }
      else root = realish(isAbsolute(exp) ? exp : resolve(sim, exp));
      if (own(root)) continue;
      // Claude Code's session transcripts are what a developer's typed decision is checked against (provenance.ts): not written by anything a task runs, and not read through the shell.
      if (isTranscriptFile(root) || (/\.jsonl\b/.test(w) && isTranscriptTree(root)) || ((WRITE_COMMANDS.has(cmdName) || words.some((x) => /^>>?$/.test(x))) && isTranscriptTree(root))) return refusal({ blocked: `this command (the word "${shown(words[k]!)}" points into Claude Code's session transcripts)`, rule: "transcripts are Claude Code's own record and the proof of what the developer typed", state: bound?.state, team: bound?.team, why: "a changed transcript could make a message the developer never typed look typed by them", instead: "use the Read tool for a diagnostic read; never write a transcript", noApprovalCommand: true });
      for (const t of targets) {
        if (isInside(root, t)) return refusal({ blocked: `this command (the word "${shown(words[k]!)}" points into ${label(t)})`, rule: "a session may use only its own worktree and run folder", state: bound?.state, team: bound?.team, why: `${label(t)} belongs to ESSPI, to another team or to the developer`, instead: "work with paths inside your own worktree", noApprovalCommand: true });
        // the path is a folder ABOVE a protected one: harmless for cd/ls/pwd, but not for anything that walks or copies it
        if (isInside(t, root) && (isGlob ? searchReaches(root, rec, depthN, t) : rec && (!NON_TRAVERSING.has(cmdName) || words.some((x) => RECURSIVE_FLAGS.test(x))))) return refusal({ blocked: `this command (the word "${shown(words[k]!)}" is a folder above ${label(t)} and the command walks into folders)`, rule: "a recursive command may not walk into another team's files, ESSPI's state, credentials or the repository's git hooks and configuration", state: bound?.state, team: bound?.team, why: "the path or pattern covers more than your own worktree", instead: "name a folder inside your own worktree, or use the Grep and Glob tools", noApprovalCommand: true });
      }
    }
    // a path assembled at runtime that names a protected store
    if (seg.dynamic && (stateNamePattern().test(words.join(" ")) || /(approval\.key|state\.json|\/keys\/|hosts\.yml|\.git-credentials|\.ssh\b|\.aws\b|\.config\/gh)/.test(words.join(" ")))) return "A command that builds a path to ESSPI's state or a credential store is not allowed.";

    // pre-approval writes (task-bound sessions only)
    if (bound && !c.writable) {
      const writes = WRITE_COMMANDS.has(cmdName) || (cmdName === "sed" && words.some((w) => /^-[a-zA-Z]*i/.test(w))) || (cmdName === "perl" && words.some((w) => /^-[a-zA-Z]*i/.test(w))) || (cmdName === "awk" && words.includes("inplace"))
        || (cmdName === "git" && GIT_WRITE_SUBS.has(gitSub(words.slice(first + 1))?.sub ?? "")) || FORMATTER_WRITE.some((r) => r.test(words.join(" ")))
        || words.includes(">") || (words.some((w) => /^>>?$/.test(w)));
      if (writes && cmdName !== "esspi") {
        const roots = [bound.runDir, ...(c.planning ? [join(bound.worktree, "blueprint")] : []), ...(c.completing ? [join(bound.worktree, "prototypes")] : [])];
        const redirectTargets = words.filter((w, k) => k > 0 && /^>>?$/.test(words[k - 1] ?? ""));
        // While COMPLETING, Blueprint's cleanup may name its target without a slash (`rm -rf prototypes`, `git rm -r prototypes`): a bare word that is an existing path counts as a target too, and must be inside an allowed root.
        const bare = c.completing ? words.filter((w, k) => k > first && !w.startsWith("-") && !/[\/]/.test(w) && !/[$`*?]/.test(w) && existsSync(resolve(sim, w))) : [];
        const cands = [...new Set([...redirectTargets, ...words.filter((w) => !w.startsWith("-") && /[\/]/.test(w)), ...bare])];
        const ok = cands.length > 0 && cands.every((w) => w === "/dev/null" || roots.some((r) => isInside(realish(resolve(sim, expandHome(w))), r)));
        if (!ok) return refusal({ blocked: "this file-writing command", rule: "files are written only in DEVELOPING and REVISING; only your run folder" + (c.planning ? " and blueprint/" : "") + " are writable in this step", state: bound.state, team: bound.team });
      }
    }
    if (bound && c.planning && words.some((w, k) => ["npm", "pnpm", "yarn"].includes(basename(w)) && ["install", "i", "add"].includes(words[k + 1] ?? ""))) return refusal({ blocked: "installing dependencies", rule: "dependencies are part of the approved plan", state: bound.state, team: bound.team, why: "an install runs third-party code and changes what the plan covers", instead: "list the dependency in the plan you submit with 'esspi plan-submit'; the developer approves it with the plan" });
  }
  return null;
}

function gitVerdict(args: string[], c: ShellCtx, bound: Task | null, own: (p: string) => boolean, sim: string): string | null {
  void own; void sim;
  const g = gitSub(args);
  if (!g) return null;
  const { sub, rest, cfg } = g;
  const all = args;
  const badKey = cfg.find((k) => DANGEROUS_GIT_KEY.test(k));
  if (badKey) return `git -c ${badKey}=... is not allowed: it could define a command or redirect git (aliases, hooks, helpers, remotes and credentials are the developer's own).`;
  if (bound && ["update-ref", "symbolic-ref", "commit-tree", "pack-refs", "reflog", "gc", "prune", "fsck", "notes"].includes(sub) && !(sub === "reflog" && ["show", "exists"].includes(nonFlags(rest)[0] ?? "show"))) return refusal({ blocked: `git ${sub}`, rule: "branches and refs move only through ESSPI's own steps", state: bound.state, team: bound.team, why: "writing a ref directly would put commits where the engine's scope and lock checks never see them", instead: "commit in your own worktree; the lead integrates with 'esspi ticket integrate'", noApprovalCommand: true });
  if (bound && sub === "tag" && nonFlags(rest).length > 0 && !rest.some((a) => /^(-l|--list|--contains|--points-at|--merged|--no-merged)$/.test(a))) return "Creating or deleting tags is not allowed in a task session (a tag named like the target branch could shadow it).";
  if (bound && sub === "fetch" && nonFlags(rest).slice(1).some((a) => a.includes(":"))) return "git fetch into a local ref is not allowed in a task session (it could move a branch the engine judges).";
  if (bound && sub === "branch" && rest.some((a) => /^-[a-zA-Z]*[fFu]|^--(force|set-upstream-to)(=|$)/.test(a))) return "Moving or re-pointing a branch is not allowed in a task session.";
  if (/[$`]/.test(sub)) return "A git subcommand assembled from a variable or substitution is not allowed (it could be a push or other forbidden operation).";
  if (["push", "send-pack", "receive-pack", "http-push"].includes(sub)) return "Pushing is done only by 'esspi publish', after PR Creation Approval.";
  if (sub === "remote" && ["add", "set-url", "remove", "rm", "rename", "set-head", "set-branches"].includes(nonFlags(rest)[0] ?? "")) return refusal({ blocked: "changing a Git remote", rule: "remotes are the developer's own configuration", state: bound?.state, team: bound?.team, why: "ESSPI pins the repository identity of every task, and a changed remote would silently change where work is published", instead: "leave remotes as they are; repository changes go through 'esspi setup-check' by the developer", noApprovalCommand: true });
  if (sub === "branch" && rest.some((a) => /^-[a-zA-Z]*[dDmMcC]|^--(delete|move|copy)$/.test(a))) return refusal({ blocked: "deleting, renaming or copying a branch", rule: "task branches are managed by ESSPI", state: bound?.state, team: bound?.team, why: "each task's branch is tied to its worktree and its approvals", instead: "use 'esspi cancel' or 'esspi recover' when a task itself must end or be rebuilt", noApprovalCommand: true });
  if (sub === "worktree" && ["remove", "prune", "move", "add", "lock", "unlock", "repair"].includes(nonFlags(rest)[0] ?? "")) return "Worktrees are managed by 'esspi' only.";
  if (sub === "reset" && rest.includes("--hard")) return refusal({ blocked: "git reset --hard", rule: "uncommitted work is never discarded wholesale by an agent", state: bound?.state, team: bound?.team, why: "it would destroy changes that were not committed", instead: "restore a single file with 'git checkout -- <file>'", noApprovalCommand: true });
  if (sub === "clean" && rest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === "--force")) return refusal({ blocked: "git clean -f", rule: "untracked files are never deleted wholesale by an agent", state: bound?.state, team: bound?.team, why: "it would delete files git does not track, including your own notes", instead: "remove the specific file you created, by name", noApprovalCommand: true });
  if (sub === "rebase" || sub === "pull") return "No rebase or pull: synchronization is done by 'esspi sync' (merge, no history rewriting).";
  if (sub === "switch" || (sub === "checkout" && rest.indexOf("--") < 0)) {       // `git checkout -- <file>` and `git checkout <rev> -- <file>` restore files; anything else moves branches
    return "Switching or creating branches is not allowed inside a task worktree (use 'git checkout -- <file>' to restore files).";
  }
  if (sub === "filter-branch" || sub === "filter-repo" || sub === "replace") return "History rewriting is not allowed.";
  if (sub === "credential" || sub === "credential-store" || sub === "credential-cache") return "Git credential helpers are not available to agents.";
  if (sub === "add" && rest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === "--force" || /(^|\/)\.esspi(\/|$)/.test(a))) return "Force-adding ignored files (and anything under .esspi) is not allowed: runtime files are never published.";
  if (sub === "update-index" && rest.some((a) => /--add|--cacheinfo|--force-remove|--assume-unchanged|--skip-worktree/.test(a))) return "Editing the git index directly is not allowed.";
  if (sub === "config") {
    const key = nonFlags(rest)[0] ?? "";
    if (/alias\./i.test(key) || rest.includes("--global") || rest.includes("--system") || DANGEROUS_GIT_KEY.test(key)) {
      if (nonFlags(rest).length >= 2 || rest.includes("--unset") || rest.includes("--add") || rest.includes("--replace-all")) return refusal({ blocked: "changing git configuration", rule: "aliases, hooks, credentials, remotes and global settings are the developer's own", state: bound?.state, team: bound?.team, why: "a changed git configuration could redirect or bypass ESSPI's checks", instead: "reading the configuration is fine", noApprovalCommand: true });
    }
  }
  if (bound?.conflictJob?.merging && ["commit", "merge", "reset", "revert", "cherry-pick", "am", "stash", "restore"].includes(sub)) return "ESSPI started this merge and commits it itself, after it has checked the resolution ('esspi conflict-job finish'). Edit the conflicted files only; do not run git commit, merge, reset or stash.";
  if (sub === "commit" && bound && c.commitGate) { const g = c.commitGate(); if (g) return g; }
  if (sub === "merge" && !c.syncing) return "Merging is done by 'esspi sync' (or, after 'approve conflicts', inside the task worktree).";
  if (all.some((a) => /^--(git-dir|work-tree)(=|$)/.test(a)) && bound) return "Redirecting git to another repository or work tree is not allowed.";
  return null;
}

function ghVerdict(args: string[]): string | null {
  const pos = nonFlags(args.filter((a, i) => !(i > 0 && /^(-R|--repo|--hostname)$/.test(args[i - 1]!))));
  const group = pos[0] ?? ""; const action = pos[1] ?? "";
  if (/[$`]/.test(group + action)) return "A gh command assembled from a variable or substitution is not allowed.";
  if (group === "api") {
    const gql = pos[1] === "graphql";
    const flags = args.join(" ");
    const method = /(?:-X|--method)[ =]*([A-Za-z]+)/i.exec(flags)?.[1]?.toUpperCase();
    const fields = args.some((a) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a) || /^-[fF]/.test(a));
    if (gql && /mutation/i.test(flags)) return "GitHub GraphQL mutations are not allowed from agents.";
    if (gql && args.some((a) => /^--input(=|$)/.test(a) || /=@/.test(a) || /^@/.test(a))) return "gh api graphql with a query read from a file or stdin is not allowed from agents (its text cannot be checked for a mutation).";
    if (method && method !== "GET" && method !== "HEAD") return "Mutating GitHub API calls are not allowed from agents.";
    if (fields && !gql && method !== "GET") return "gh api with request fields sends a POST; mutating GitHub API calls are not allowed from agents.";
    return null;
  }
  const w = GH_WRITE[group];
  if (w === "*" || (Array.isArray(w) && w.includes(action))) return group === "auth" ? "Authentication is human-controlled: run it yourself in your own terminal." : group === "pr" ? "PR operations go through 'esspi publish'. ESSPI never merges." : `'gh ${group} ${action}' changes GitHub state and is not allowed from agents.`;
  if (group === "auth" && args.some((a) => /^(-t|--show-token)$/.test(a))) return "Showing credentials is not allowed.";
  return null;
}

const HTTP_CLIENTS = new Set(["curl", "wget", "http", "https", "xh", "xhs", "httpie", "aria2c", "lwp-request", "nc", "ncat", "netcat", "socat", "telnet", "openssl"]);
const RAW_SOCKET = new Set(["nc", "ncat", "netcat", "socat", "telnet", "openssl"]);
const BITBUCKET_HOST = /(?:^|[^a-z0-9-])(?:[a-z0-9-]+\.)*bitbucket\.org\b|bitbucket-?cloud/i;
const BB_CLI_TOOLS = new Set(["bb", "bbcli", "bitbucket", "bitbucket-cli", "bitbucket-cloud", "acli", "atlassian"]);
const BB_CLI_SUBS = new Set(["pr", "pullrequest", "pullrequests", "pull-request", "repo", "repository", "auth", "api", "merge", "login", "token"]);
/** Flags that attach a credential to a request (basic auth, bearer, netrc, header files, config files). */
const CRED_FLAGS = /^(-u|--user|--basic|--oauth2-bearer|--netrc|--netrc-file|--netrc-optional|-K|--config|--http-user|--http-password|--user=|--password|--ftp-user|--ftp-password|-a|--auth|--auth-type|--ask-password)(=|$)/;
const AUTH_HEADER = /^(?:authorization|proxy-authorization|x-api-key|private-token)\s*:/i;
const WRITE_FLAGS = /^(-d|--data(-[a-z]+)?|-F|--form|-T|--upload-file|--json|--post-data|--post-file|--body-data|--form-string)(=|$)/;

function netVerdict(tool: string, args: string[], words: string[]): string | null {
  const text = words.join(" ");
  const gh = /github\.com|githubusercontent\.com|ghcr\.io/i.test(text);
  const bb = BITBUCKET_HOST.test(text);
  if (!gh && !bb) return null;
  const writes = args.some((a) => WRITE_FLAGS.test(a)) || /(?:-X|--request|--method)[ =]*(POST|PUT|PATCH|DELETE)/i.test(text) || args.some((a) => /^(POST|PUT|PATCH|DELETE)$/.test(a));   // the last form is httpie's `http POST url`
  if (gh && !bb && tool !== "curl" && tool !== "wget") return null;                 // GitHub keeps its earlier, narrower rule
  if (gh && !bb) return writes ? `${tool} requests that send data to GitHub are not allowed from agents.` : null;
  // Bitbucket: its write scope can also merge, so agents get no direct API path at all.
  if (RAW_SOCKET.has(tool)) return `${tool} to Bitbucket is not allowed from agents. Bitbucket access goes through ESSPI's engine only.`;
  if (/api\.bitbucket\.org/i.test(text)) return `Direct calls to the Bitbucket API are not allowed from agents (its write permission can also merge). ESSPI's engine makes the allowed requests.`;
  if (writes) return `${tool} requests that send data to Bitbucket are not allowed from agents.`;
  if (args.some((a) => CRED_FLAGS.test(a) || AUTH_HEADER.test(a.replace(/^["']|["']$/g, "")) || /^(-H|--header)=?(?:authorization|proxy-authorization)\s*:/i.test(a)) || args.some((a, i) => /^(-H|--header)$/.test(args[i - 1] ?? "") && AUTH_HEADER.test(a))) return `Sending credentials to Bitbucket from a command is not allowed.`;
  if (/(?:^|\s)(?:-u|--user)\s|:\/\/[^\s\/@]+:[^\s\/@]+@/i.test(text)) return "Sending credentials to Bitbucket from a command is not allowed.";
  return null;
}

/** Bitbucket command-line clients: only their pull-request, repository, auth and raw API commands are refused (so an unrelated tool with a similar name still runs). */
function bbCliVerdict(tool: string, args: string[]): string | null {
  const pos = args.filter((a) => !a.startsWith("-"));
  if (pos.some((a) => BB_CLI_SUBS.has(a.toLowerCase()))) return `'${tool}' pull-request, repository, authentication and API commands are not available to agents. Bitbucket access goes through ESSPI's engine only.`;
  return null;
}

const CRED_ENV_NAME = /ESSPI_BITBUCKET_[A-Z_]*|ESSPI_CREDENTIALS_FILE/;
/** Naming ESSPI's credential variables, or dumping the whole environment while they are set, is refused. */
function credentialEnvVerdict(words: string[], dynamic: boolean): string | null {
  if (words.some((w) => CRED_ENV_NAME.test(w))) return "ESSPI's credential variables may not be named or read from a command.";
  const joined = words.join(" ");
  if (/\/proc\/[^\s]*\/environ|\/proc\/self\/environ/.test(joined) && Object.keys(process.env).some((k) => CRED_ENV_NAME.test(k))) return "Reading a process environment is not allowed while ESSPI credentials are in the environment.";
  if (Object.keys(process.env).some((k) => /^ESSPI_BITBUCKET_/.test(k))) {
    const cmd = words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const name = cmd >= 0 ? basename(words[cmd]!) : "";
    const rest = words.slice(cmd + 1).filter((a) => !a.startsWith("-"));
    const dumps = (name === "printenv" && rest.length === 0) || (name === "env" && rest.length === 0) || (name === "export" && words.slice(cmd + 1).some((a) => /^-[a-z]*p/.test(a)))
      || (name === "declare" || name === "typeset") && words.slice(cmd + 1).some((a) => /^-[a-z]*[xp]/.test(a)) || (name === "set" && rest.length === 0) || (name === "compgen" && words.includes("-e")) || (name === "export" && rest.length === 0);
    if (dumps) return "Dumping the environment is not allowed while ESSPI credentials are in it.";
  }
  void dynamic;
  return null;
}

/**
 * `esspi ticket ...`. Only the orchestrator session runs them (never a sub-agent), and each acts only for the identity it runs as: a worker hands off and syncs ITSELF, a lead
 * activates and integrates ITS OWN ticket, an independent team does neither. (The engine re-checks parentage from state; this is the guardrail in front of it.)
 */
function ticketVerdict(words: string[], c: ShellCtx, bound: Task | null): string | null {
  const sub = words[0] ?? "";
  if (sub === "status") return null;
  // The launcher's two fixed commands are run by the VS Code extension (a program, not a Claude session). No session, bound or not, has a reason to run them, and a forged request must
  // never be completed from inside one.
  if (sub === "launch-spec" || sub === "launch-report") return `'esspi ticket ${sub}' is run only by ESSPI's VS Code launcher, never from a Claude Code session.`;
  // The lead's own restart is the DEVELOPER's decision (it ends nothing, but it opens a session in their name): run in a terminal of their own or by the VS Code command, never by a Claude session.
  if (sub === "lead-launch") return `'esspi ticket lead-launch' is run by the developer in a terminal of their own (or by the VS Code command 'ESSPI: Restart ticket lead'), never from a Claude Code session. Tell the developer to close this session (/exit) and run it.`;
  if (sub === "launch" || sub === "resume") {
    if (c.role !== null) return `'esspi ticket ${sub}' is not available to ${c.role}.`;
    if (bound && !isLeadId(bound.team)) return `'esspi ticket ${sub}' belongs to the ticket lead or to the developer; this session is ${isChild(bound) ? "a ticket worker" : `team ${bound.team}`}. A worker never starts sessions.`;
    return bound ? teamRefProblem(`ticket ${sub}`, words.slice(1, 2), { team: bound.team, id: bound.id }) : null;
  }
  if (sub === "lead-command") {                                                                                    // prints the command that restarts the LEAD's conversation with the messaging policy
    if (c.role !== null) return `'esspi ticket ${sub}' is not available to ${c.role}.`;
    if (bound && !isLeadId(bound.team)) return `'esspi ticket ${sub}' belongs to the ticket lead or to the developer; this session is ${isChild(bound) ? "a ticket worker" : `team ${bound.team}`}.`;
    return bound ? teamRefProblem(`ticket ${sub}`, words.slice(1, 2), { team: bound.team, id: bound.id }) : null;
  }
  if (!["start", "activate", "handoff", "integrate", "sync-child"].includes(sub)) return `'esspi ticket ${sub}' is not a ticket command (start, activate, handoff, integrate, sync-child, lead-command, lead-launch, launch, resume, status).`;
  if (c.role !== null) return `'esspi ticket ${sub}' is not available to ${c.role}. Ticket operations are run by the orchestrator session only.`;
  const lead = bound !== null && isLeadId(bound.team), worker = bound !== null && isChild(bound);
  if (sub === "start") return bound ? "A ticket is started from the developer's main checkout, not from inside a team's or a ticket's worktree." : null;
  if (sub === "activate" || sub === "integrate") {
    if (bound && !lead) return `'esspi ticket ${sub}' belongs to the ticket lead (T<number>); this session is ${worker ? "a ticket worker" : `team ${bound.team}`}.`;
    return bound ? teamRefProblem(`ticket ${sub}`, words.slice(1, 2), { team: bound.team, id: bound.id }) : null;     // integrate's second word names one of the lead's own workers; the engine verifies parentage
  }
  if (!worker) return `'esspi ticket ${sub}' is run by a ticket worker from its own worktree${bound ? `; this session is team ${bound.team}${lead ? " (the ticket lead)" : ", an independent team"}` : ""}.`;
  return teamRefProblem(`ticket ${sub}`, words.slice(1), { team: bound!.team, id: bound!.id });
}

/**
 * `esspi mail`: only a ticket member, from its own worktree, and only to a team reference (the engine checks the recipient is in the SAME ticket). There is no way to name the sender:
 * it is whoever's worktree the command runs in, so flags that look like one are refused rather than ignored.
 */
function mailVerdict(words: string[], raw: string[], c: ShellCtx, bound: Task | null): string | null {
  const sub = words[0] ?? "status";
  if (!["send", "inbox", "ack", "status"].includes(sub)) return `'esspi mail ${sub}' is not a mailbox command (send, inbox, ack, status).`;
  if (sub === "status") return null;
  if (c.role !== null) return `'esspi mail ${sub}' is not available to ${c.role}. The team's own session sends and reads its mail.`;
  if (!bound || !(isChild(bound) || isLeadId(bound.team))) return bound ? `Team ${bound.team} is an independent team: it has no ticket mailbox.` : `'esspi mail ${sub}' is run by a ticket member from inside its own worktree.`;
  if (raw.some((a) => /^--(from|sender|as|team|ticket|to)(=|$)/i.test(a))) return "A message's sender is the member whose worktree runs the command; it cannot be named. Give the recipient as the first word after 'send'.";
  if (sub === "send") {
    const r = classifyRef(words[1] ?? "");
    if (r.kind !== "dev" && r.kind !== "lead" && r.kind !== "task") return "Name the recipient as team<N>, T<n> (the ticket lead) or a task id.";
  }
  return null;
}

function esspiVerdict(args: string[], c: ShellCtx, bound: Task | null): string | null {
  const verb = nonFlags(args)[0];
  if (!verb) return null;
  if (/[$`]/.test(verb)) return "An esspi verb assembled from a variable or substitution is not allowed.";
  if (verb === "ticket") return ticketVerdict(nonFlags(args).slice(1), c, bound);
  if (verb === "mail") return mailVerdict(nonFlags(args).slice(1), args, c, bound);
  const rule = CLI_RULES[verb];
  if (rule && !rule.roles.includes(c.role)) return `'esspi ${verb}' is not available to ${c.role ?? "this session"}. ${rule.why}`;
  if ((verb === "report" || verb === "metrics") && bound) {
    // A ticket's report and metrics (plans, every worker's scope findings, mail counts) belong to its lead and to the developer; a worker or an independent team reads neither.
    const r = classifyRef(nonFlags(args)[1] ?? "");
    if (r.kind === "lead" && !(isLeadId(bound.team) && r.id === bound.team)) return refusal({ blocked: `the ${verb} of ticket lead ${r.id}`, rule: "a ticket's report and metrics are read by its own lead and by the developer", state: bound.state, team: bound.team, why: `this session is ${isChild(bound) ? "a ticket worker" : `team ${bound.team}`}`, instead: isChild(bound) ? `use 'esspi report team${bound.team}' for your own task, and 'esspi ticket status' for the ticket` : `run 'esspi ${verb} team${bound.team}'`, noApprovalCommand: true });
  }
  if (verb === "report" && args.includes("--final") && bound) {
    // The final report's CONTENT (evidence, findings, what the approval does) is the task's own: a team session may read only its own, by team number or by its own task id.
    const ref = nonFlags(args)[1] ?? "";
    const r = classifyRef(ref);
    const mine = r.kind === "dev" ? r.team === bound.team : r.kind === "lead" ? r.id === bound.team : r.kind === "task" ? r.id === bound.id : false;
    if (!mine) return refusal({ blocked: `reading ${ref ? `'${ref}'` : "a final report"}`, rule: "a team may read only its own final report", state: bound.state, team: bound.team, why: `this session belongs to team ${bound.team}`, instead: `run 'esspi report team${bound.team} --final'`, noApprovalCommand: true });
  }
  if (TEAM_BOUND.has(verb)) {
    if (!bound) return `'esspi ${verb}' must run from inside the task worktree of the team it acts on.`;
    // Every identity-like word is judged (see identity.ts): another team's number or task id, "Team2", a ticket-lead id and a word that merely looks like an identity are all refused,
    // where the guard used to look at the first word only and let anything it did not recognise through.
    const why = teamRefProblem(verb, nonFlags(args).slice(1), { team: bound.team, id: bound.id });
    if (why) return why;
  }
  return null;
}
