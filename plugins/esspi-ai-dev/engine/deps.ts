// Dependency readiness (Beta.13): is THIS team's worktree able to run its tests, and may ESSPI make it so?
//
// Rules, in short:
//   * Node projects only (npm, pnpm, yarn, bun). Everything else (PHP, Python, Ruby, Go, Rust, JVM) is DETECT-ONLY: ESSPI says what it found and installs nothing.
//   * The project's own package manager and lockfile decide. A frozen install only (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --immutable|--frozen-lockfile`, `bun install --frozen-lockfile`),
//     so the lockfile is never rewritten. No lockfile, or several that disagree: nothing is installed.
//   * Install scripts are OFF unless the plan the developer approved says they are needed (`plan-submit --deps-scripts "<why>"`). Dependencies are never installed by `esspi start`, by a hook or by
//     a monitor: only `esspi deps-prepare teamN`, and only after the plan carrying the "Dependencies" block was approved (the block is part of the plan hash).
//   * It validates the REAL worktree: the task's own worktree root, on its own branch, with a node_modules that is a real folder inside it. A node_modules that is a symlink (into another team's
//     worktree, or the main checkout) is refused and never written through: a shared node_modules would let one team's install change another team's tests.
//   * It touches one task's worktree under a per-task lock. No repository-wide lock; other teams can prepare at the same time.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { isApproved } from "./approval.ts";
import { tryLock } from "./fsx.ts";
import { git } from "./git.ts";
import { previewEnv } from "./preview.ts";
import { needWorktree } from "./recover.ts";
import type { Store } from "./state.ts";
import { teamKey, type DepsPlan, type Task } from "./types.ts";
import { EsspiError, now, redact, sha256, shortHash } from "./util.ts";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export const DEPS_BEGIN = "<!-- esspi:deps:begin -->";
export const DEPS_END = "<!-- esspi:deps:end -->";
const LOCKFILES: Array<[string, PackageManager]> = [["bun.lockb", "bun"], ["bun.lock", "bun"], ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"]];
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];
const OTHER_STACKS: Array<[string, string]> = [["composer.json", "PHP (composer)"], ["requirements.txt", "Python (pip)"], ["pyproject.toml", "Python"], ["Gemfile", "Ruby (bundler)"], ["go.mod", "Go"], ["Cargo.toml", "Rust (cargo)"], ["pom.xml", "Java (maven)"], ["build.gradle", "Java/Kotlin (gradle)"]];

export type NodeModulesState = "ok" | "missing" | "incomplete" | "symlink" | "foreign";
export interface DepsInspection {
  stack: "node" | "other" | "none"; pm?: PackageManager; lockfile?: string; lockSha?: string; lockfiles: string[];
  nodeModules?: NodeModulesState; missing: string[]; scriptsDefined: string[]; others: string[];
  problems: string[];                       // why ESSPI cannot install (ambiguous or absent lockfile, unreadable manifest)
  ready: boolean;                           // the dependencies are present (or there is nothing ESSPI manages)
  noLockfile?: boolean;                     // a Node project with no lockfile at all: never reported as ready without a warning
}

const readJson = (f: string): Record<string, unknown> | null => { try { return JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>; } catch { return null; } };

/** Read-only look at one worktree. */
export function inspectDeps(worktree: string): DepsInspection {
  const others = OTHER_STACKS.filter(([f]) => existsSync(join(worktree, f))).map(([, n]) => n);
  const pkgFile = join(worktree, "package.json");
  if (!existsSync(pkgFile)) return { stack: others.length ? "other" : "none", lockfiles: [], missing: [], scriptsDefined: [], others, problems: [], ready: true };
  const out: DepsInspection = { stack: "node", lockfiles: [], missing: [], scriptsDefined: [], others, problems: [], ready: false };
  const pkg = readJson(pkgFile);
  if (!pkg) { out.problems.push("package.json is unreadable"); return out; }
  out.scriptsDefined = INSTALL_SCRIPTS.filter((s) => typeof (pkg.scripts as Record<string, unknown> | undefined)?.[s] === "string");
  out.lockfiles = LOCKFILES.filter(([f]) => existsSync(join(worktree, f))).map(([f]) => f);
  const pms = [...new Set(out.lockfiles.map((f) => LOCKFILES.find(([x]) => x === f)![1]))];
  const field = /^(npm|pnpm|yarn|bun)@/.exec(String(pkg.packageManager ?? ""))?.[1] as PackageManager | undefined;
  if (pms.length === 1) {
    out.pm = pms[0]; out.lockfile = out.lockfiles.find((f) => LOCKFILES.find(([x]) => x === f)![1] === out.pm);
    if (field && field !== out.pm) out.problems.push(`package.json says packageManager ${field} but the lockfile is ${out.lockfile} (${out.pm}); ESSPI will not choose between them`);
  } else if (pms.length > 1) {
    if (field && pms.includes(field)) { out.pm = field; out.lockfile = out.lockfiles.find((f) => LOCKFILES.find(([x]) => x === f)![1] === field); }
    else out.problems.push(`several lockfiles (${out.lockfiles.join(", ")}) and package.json does not name the package manager: ESSPI will not guess`);
  } else {
    out.pm = field; out.noLockfile = true;
    out.problems.push("there is no lockfile: ESSPI installs only exactly what a lockfile specifies and never creates one");
  }
  if (out.lockfile) { try { out.lockSha = sha256(readFileSync(join(worktree, out.lockfile))); } catch { /* unreadable: reported by the install */ } }

  const nm = join(worktree, "node_modules");
  let st; try { st = lstatSync(nm); } catch { st = null; }
  if (!st) out.nodeModules = "missing";
  else if (st.isSymbolicLink()) out.nodeModules = "symlink";
  else if (!st.isDirectory()) out.nodeModules = "foreign";
  else {
    let inside = false;
    try { const w = realpathSync(worktree); const r = realpathSync(nm); inside = r === join(w, "node_modules"); } catch { /* not resolvable */ }
    if (!inside) out.nodeModules = "foreign";
    else {
      const declared = { ...(pkg.dependencies as Record<string, string> | undefined), ...(pkg.devDependencies as Record<string, string> | undefined) };
      out.missing = Object.entries(declared).filter(([n, v]) => !/^(workspace:|file:|link:|portal:)/.test(String(v)) && !existsSync(join(nm, ...n.split("/"))) && !isLink(join(nm, ...n.split("/")))).map(([n]) => n);
      out.nodeModules = out.missing.length ? "incomplete" : "ok";
    }
  }
  out.ready = out.nodeModules === "ok";
  return out;
}
const isLink = (p: string): boolean => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** The exact frozen install for a package manager; scripts off unless `scripts`. */
export function frozenInstall(worktree: string, pm: PackageManager, scripts: boolean): { cmd: string; args: string[] } {
  const off = scripts ? [] : ["--ignore-scripts"];
  if (pm === "npm") return { cmd: "npm", args: ["ci", ...off] };
  if (pm === "pnpm") return { cmd: "pnpm", args: ["install", "--frozen-lockfile", ...off] };
  if (pm === "bun") return { cmd: "bun", args: ["install", "--frozen-lockfile", ...off] };
  const berry = (() => { try { return /^__metadata:/m.test(readFileSync(join(worktree, "yarn.lock"), "utf8")); } catch { return false; } })();
  return berry ? { cmd: "yarn", args: ["install", "--immutable", ...(scripts ? [] : ["--mode=skip-build"])] } : { cmd: "yarn", args: ["install", "--frozen-lockfile", ...off] };
}
const show = (c: { cmd: string; args: string[] }): string => `${c.cmd} ${c.args.join(" ")}`;

/** What the plan would authorize, worked out by ESSPI itself. null = nothing to say (no manifest and no other stack), so plans of such projects are unchanged. */
export function planDeps(task: Task, scriptsReason?: string): DepsPlan | null {
  const d = inspectDeps(task.worktree);
  if (d.stack === "none") return null;
  if (d.stack === "other") return { stack: "other", installable: false, scripts: "off", detected: d.others, note: `${d.others.join(", ")} detected: ESSPI checks and reports only; it installs nothing for this stack` };
  const scripts = Boolean(scriptsReason?.trim());
  const installable = Boolean(d.pm && d.lockfile && d.problems.length === 0);
  return {
    stack: "node", pm: d.pm, lockfile: d.lockfile, lockSha: d.lockSha, installable, noLockfile: d.noLockfile || undefined, scripts: scripts ? "on" : "off", scriptsReason: scripts ? scriptsReason!.trim().slice(0, 300) : undefined,
    scriptsDefined: d.scriptsDefined, detected: d.others.length ? d.others : undefined,
    command: installable ? show(frozenInstall(task.worktree, d.pm!, scripts)) : undefined,
    note: installable ? "frozen install of exactly what the lockfile specifies" : `ESSPI will not install: ${d.problems.join("; ")}`,
  };
}

/** The warning for a Node project that has no lockfile: it is never silent (plan, deps-check and the install refusal all say it) and ESSPI never creates the lockfile. */
export const NO_LOCKFILE_WARNING = "WARNING: package.json has no lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock or bun.lockb), so dependency readiness cannot be established. ESSPI will NOT install anything and will NOT generate a lockfile for this task; versions are unpinned and a result may differ from the one in CI. Install the dependencies yourself in the team's worktree if the tests need them, and treat their readiness as UNVERIFIED. If the project should have a lockfile, adding one is a separate change the developer decides on (it would belong in a plan's files).";

/** The block appended to the plan the developer reads and approves. It is part of the plan hash. */
export function depsBlock(p: DepsPlan): string {
  const body: string[] = p.stack === "other"
    ? [`${p.note}.`]
    : p.noLockfile
    ? [NO_LOCKFILE_WARNING]
    : !p.installable
    ? [`ESSPI will NOT install dependencies for this task (${p.note.replace(/^ESSPI will not install: /, "")}). Install them yourself in the team's worktree if the tests need them.`]
    : [
      `- package manager: ${p.pm} (lockfile ${p.lockfile}, ${shortHash(p.lockSha ?? "")}); frozen install only, the lockfile is never rewritten`,
      `- Approving THIS plan authorizes ESSPI to run, in this team's worktree only and only when 'esspi deps-prepare' is called after approval (never at 'esspi start'): \`${p.command}\``,
      p.scripts === "on"
        ? `- install scripts are ON because this plan says they are needed: ${p.scriptsReason}. They run third-party code with YOUR user access.`
        : `- install scripts are OFF${p.scriptsDefined?.length ? ` (the project defines ${p.scriptsDefined.join(", ")}; they will not run. If the tests need them, revise the plan: "dependencies need install scripts: <why>")` : ""}. Dependencies' own install scripts are skipped too.`,
      `- adding or changing a dependency is a change to package.json and the lockfile: it must be in this plan's files, or ESSPI refuses to install.`,
    ];
  return [DEPS_BEGIN, "## Dependencies (authorized by approving this plan)", ...body, DEPS_END].join("\n");
}

const PREPARE_STATES = ["DEVELOPING", "REVISING", "VERIFYING", "ADVANCED_REVIEW"];

export interface DepsResult { ok: boolean; detail: string }

function describe(task: Task, d: DepsInspection): string {
  if (d.stack === "none") return `Team ${task.team}: no package.json; nothing for ESSPI to check.`;
  if (d.stack === "other") return `Team ${task.team}: ${d.others.join(", ")} detected. ESSPI reports only for this stack; install what the project needs yourself.`;
  const nm = { ok: "present", missing: "NOT installed", incomplete: `incomplete (missing: ${d.missing.slice(0, 6).join(", ")}${d.missing.length > 6 ? ", ..." : ""})`, symlink: "a SYMLINK (refused: it may belong to another team or the main checkout)", foreign: "not a real folder inside this worktree (refused)" }[d.nodeModules!];
  return [`Team ${task.team} (${task.id}): ${d.pm ?? "no package manager"}${d.lockfile ? `, lockfile ${d.lockfile}` : ", no lockfile"}; node_modules ${nm}.`,
    d.scriptsDefined.length ? `Install scripts defined by the project: ${d.scriptsDefined.join(", ")} (off unless the approved plan says they are needed).` : "",
    ...(d.noLockfile ? [NO_LOCKFILE_WARNING] : d.problems.map((p) => `Problem: ${p}.`)),
    d.noLockfile ? (d.ready ? "UNVERIFIED: node_modules exists, but with no lockfile its contents cannot be checked against anything pinned." : "Not ready: node_modules is missing or incomplete and ESSPI will not install without a lockfile.") :
    d.ready ? "Ready." : task.plan?.deps?.installable ? `Not ready. After plan approval run: esspi deps-prepare team${task.team}` : "Not ready, and the approved plan does not authorize an install: install the dependencies yourself in the worktree, or revise the plan."].filter(Boolean).join("\n");
}

/** Read-only. */
export function depsCheck(store: Store, teamArg: string): DepsResult {
  const task = store.activeTask(store.read(), teamKey(teamArg));
  needWorktree(task);
  const d = inspectDeps(task.worktree);
  return { ok: d.ready && !d.noLockfile, detail: describe(task, d) };      // no lockfile = never "ready", even when node_modules happens to exist
}

const manifestDiff = (worktree: string, lockfile?: string): string => git(worktree, ["diff", "--", "package.json", ...(lockfile ? [lockfile] : [])]).out;

/** Is this worktree really this task's own checkout (not a symlink into another team's)? */
function ownWorktree(task: Task): string | null {
  try {
    const real = realpathSync(task.worktree);
    const top = git(task.worktree, ["rev-parse", "--show-toplevel"]).out.trim();
    const branch = git(task.worktree, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim();
    if (!top || realpathSync(top) !== real) return `${task.worktree} is not the root of its own git worktree`;
    if (branch !== task.branch) return `${task.worktree} is on branch ${branch}, not this task's ${task.branch}`;
    return null;
  } catch (e) { return `cannot validate the worktree (${(e as Error).message})`; }
}

/** Install exactly what the approved plan authorized, in this task's worktree only. Never runs at `start`; idempotent when the dependencies are already there. */
export function depsPrepare(store: Store, teamArg: string): DepsResult {
  const s0 = store.read();
  const t0 = store.activeTask(s0, teamKey(teamArg));
  needWorktree(t0);
  if (!t0.plan || !isApproved(s0, t0, "plan", t0.plan.hash, store)) throw new EsspiError("NOT_APPROVED", "Dependencies are installed only after the developer approved the plan that lists them.");
  if (!PREPARE_STATES.includes(t0.state)) throw new EsspiError("WRONG_STATE", `Dependencies are prepared while the task is ${PREPARE_STATES.join(", ")} (it is ${t0.state}).`);
  const planned = t0.plan.deps;
  if (!planned) throw new EsspiError("NO_DEPS_PLAN", `The approved plan has no Dependencies block (it was approved before ESSPI described dependencies, or the project has no package.json), so ESSPI does not install anything. If the tests need dependencies, install them yourself in ${t0.worktree}, or revise the plan so it lists them.`);
  if (planned.stack !== "node" || !planned.installable) throw new EsspiError("DEPS_NOT_AUTHORIZED", `The approved plan does not authorize an install: ${planned.noLockfile ? NO_LOCKFILE_WARNING : `${planned.note}.`}`);
  const bad = ownWorktree(t0); if (bad) throw new EsspiError("DEPS_UNSAFE", `Refusing to install: ${bad}.`);
  const d = inspectDeps(t0.worktree);
  if (d.nodeModules === "symlink" || d.nodeModules === "foreign") throw new EsspiError("DEPS_UNSAFE", `Refusing to install: node_modules in ${t0.worktree} is ${d.nodeModules === "symlink" ? "a symbolic link" : "not a real folder inside this worktree"}. An install through it would change a tree that is not this team's (another team's worktree or the main checkout). Remove the link yourself, then run 'esspi deps-prepare' again.`);
  if (d.ready) return { ok: true, detail: `Dependencies are already present in team ${t0.team}'s worktree (${d.pm}); nothing was run.` };
  // What the developer approved must still be what would run.
  const drift: string[] = [];
  if (d.pm !== planned.pm) drift.push(`the package manager is now ${d.pm ?? "unknown"} (the plan said ${planned.pm})`);
  if (d.lockfile !== planned.lockfile) drift.push(`the lockfile is now ${d.lockfile ?? "missing"} (the plan said ${planned.lockfile})`);
  const inPlan = (f: string): boolean => t0.plan!.files.includes(f);
  if (d.lockSha !== planned.lockSha && !(d.lockfile && inPlan(d.lockfile))) drift.push(`${d.lockfile} changed after the plan was approved and is not one of the plan's files`);
  if (d.problems.length) drift.push(...d.problems);
  if (drift.length) throw new EsspiError("DEPS_MISMATCH", `The install would not match what the plan showed: ${drift.join("; ")}. Nothing was installed. Revise the plan (and get it approved) or install by hand.`);

  const cmd = frozenInstall(t0.worktree, d.pm!, planned.scripts === "on");
  const run = tryLock(store.lockPath(`deps-${t0.id}`), () => {
    const logDir = join(store.ctx.stateDir, "deps"); mkdirSync(logDir, { recursive: true });
    const log = join(logDir, `${t0.id}.log`);
    const fd = openSync(log, "a", 0o600);
    const env = { ...previewEnv(), ...(planned.scripts === "on" ? {} : { npm_config_ignore_scripts: "true", YARN_ENABLE_SCRIPTS: "false" }) };
    const before = manifestDiff(t0.worktree, d.lockfile);                          // edits already in the worktree (a lockfile the plan lists) are not the install's doing
    const r = spawnSync(cmd.cmd, cmd.args, { cwd: t0.worktree, env, stdio: ["ignore", fd, fd], timeout: 15 * 60_000 });
    closeSync(fd);
    return { status: r.status, error: r.error, log, before };
  }, { leaseMs: 16 * 60_000 });
  if (!run) throw new EsspiError("DEPS_BUSY", "Another process is installing this task's dependencies right now. Nothing was started twice.");
  if (run.error || run.status !== 0) {
    store.event("deps-prepare-failed", { task: t0.id, cmd: cmd.cmd, status: run.status });
    throw new EsspiError("INSTALL_FAILED", `'${show(cmd)}' failed${run.error ? ` (${redact(run.error.message)})` : ` (exit ${String(run.status)})`}. See ${run.log}. Nothing else was changed by ESSPI.`);
  }
  const after = inspectDeps(t0.worktree);
  const touched = manifestDiff(t0.worktree, after.lockfile) !== run.before ? "package.json or the lockfile" : "";
  if (touched) { store.event("deps-prepare-failed", { task: t0.id, cmd: cmd.cmd, why: "lockfile changed" }); throw new EsspiError("DEPS_LOCK_CHANGED", `The install changed ${touched.split("\n").join(", ")} (a frozen install should not). ESSPI did not revert it: look at 'git diff' and decide.`); }
  if (!after.ready) { store.event("deps-prepare-failed", { task: t0.id, cmd: cmd.cmd, why: "incomplete" }); throw new EsspiError("INSTALL_INCOMPLETE", `The install finished but node_modules is ${after.nodeModules}${after.missing.length ? ` (missing: ${after.missing.slice(0, 6).join(", ")})` : ""}. See ${run.log}.`); }
  store.mutate((s) => { const t = s.tasks[t0.id]; if (t) t.deps = { at: now(), pm: d.pm!, command: show(cmd), scripts: planned.scripts === "on", lockSha: d.lockSha }; });
  store.event("deps-prepared", { task: t0.id, pm: d.pm, scripts: planned.scripts === "on" });
  return { ok: true, detail: `Installed with \`${show(cmd)}\` in team ${t0.team}'s worktree (install scripts ${planned.scripts === "on" ? "ON, as the approved plan says" : "off"}). Log: ${run.log}.` };
}
