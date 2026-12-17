// Optional VS Code Workspace Manager (Phase 6): one multi-root `.code-workspace` file showing the original
// checkout plus the active team worktrees, so you can read any team's code without switching branches.
//
// What this is NOT: a new agent, workflow stage, approval gate or Git operation. It is an editor VIEW.
// It makes no model calls, creates/removes no worktrees, changes no branches, and never opens, reloads or
// replaces a VS Code window unless you run `workspace open`. A multi-root workspace is not a security
// boundary: the guard hook denies cross-team and original-checkout writes no matter what VS Code shows.
import { isLeadId } from "./identity.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { copyFileSync } from "node:fs";
import { atomicWrite, ensureDir, readJson, withLock, writeJson } from "./fsx.ts";
import { isClean } from "./git.ts";
import { isInside, realish } from "./paths.ts";
import type { Store } from "./state.ts";
import { teamKey, type Task } from "./types.ts";
import { EsspiError, now, run, sha256 } from "./util.ts";
import { isTerminal } from "./workflow.ts";

export interface WsMeta {
  schema: 1;
  managed: Record<string, { name: string; taskId: string | null }>; // canonical path -> what we generated
  hidden: string[]; // task ids hidden from the view by the developer (persisted until restored)
  lastWrittenHash?: string;
  lastWrittenAt?: string;
  lastOpenedHash?: string;
  lastOpenedAt?: string;
  lastError?: string;
  overflow?: string[];
}
const emptyMeta = (): WsMeta => ({ schema: 1, managed: {}, hidden: [] });

export const workspaceDir = (store: Store): string => join(store.ctx.stateDir, "workspace");
export const workspaceFile = (store: Store): string => join(workspaceDir(store), "esspi-ai-dev.code-workspace");
const metaFile = (store: Store): string => join(workspaceDir(store), "meta.json");
const readMeta = (store: Store): WsMeta => readJson<WsMeta>(metaFile(store), emptyMeta());

// ---- tolerant JSONC (VS Code allows comments and trailing commas) --------------------------------------
export function parseJsonc(text: string): { value: unknown; hadComments: boolean } {
  let out = ""; let hadComments = false; let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!; const n = text[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n ?? ""; i++; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && n === "/") { hadComments = true; while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && n === "*") { hadComments = true; i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return { value: JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")), hadComments };
}

// ---- editor detection ----------------------------------------------------------------------------------
export interface EditorInfo { cli: boolean; version?: string; host: "wsl" | "linux" | "macos" | "windows" | "other"; remote: boolean }
export const codeBin = (): string => process.env.ESSPI_CODE_BIN || "code";

export function detectEditor(): EditorInfo {
  const v = run(codeBin(), ["--version"], { timeoutMs: 15_000 });
  const host = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos"
    : /microsoft/i.test(run("uname", ["-r"]).out) ? "wsl" : process.platform === "linux" ? "linux" : "other";
  return { cli: v.code === 0, version: v.code === 0 ? v.out.split("\n")[0]?.trim() : undefined, host, remote: Boolean(process.env.SSH_CONNECTION || process.env.REMOTE_CONTAINERS) };
}

// ---- what should be shown ------------------------------------------------------------------------------
export interface Entry { path: string; name: string; taskId: string | null }
export interface Desired { entries: Entry[]; overflow: string[]; rejected: string[]; hidden: string[] }

/** "Develop the header" -> "Header", "Build the hero banner" -> "Hero banner". */
export function labelFor(task: Task): string {
  const t = task.title.replace(/^(develop|build|create|implement|add|fix|make)\s+(the\s+|a\s+|an\s+)?/i, "").trim() || task.title;
  const cap = t.charAt(0).toUpperCase() + t.slice(1);
  return `${isLeadId(task.team) ? "Ticket" : "Team"} ${task.team} — ${cap.length > 28 ? cap.slice(0, 27) + "…" : cap}`;
}

/** Ticket leads first (T1, T2...), then development teams by number. Number("T1") is NaN, which would make every comparison false and the order arbitrary. */
const teamOrder = (t: Task): number => (isLeadId(t.team) ? Number(t.team.slice(1)) - 1_000_000 : Number(t.team));
const byTeam = (a: Task, b: Task): number => teamOrder(a) - teamOrder(b) || a.createdAt.localeCompare(b.createdAt);

export function computeDesired(store: Store, meta: WsMeta): Desired {
  const cfg = store.config().workspaceManager;
  const s = store.read();
  const entries: Entry[] = [{ path: realish(store.ctx.repoRoot), name: `${basename(store.ctx.repoRoot)} — Main`, taskId: null }];
  const overflow: string[] = []; const rejected: string[] = []; const hidden: string[] = [];
  for (const t of Object.values(s.tasks).sort(byTeam)) {
    if (t.state === "QUEUED") continue; // nothing exists on disk yet; it appears when its dependencies are merged
    const wt = realish(t.worktree);
    // Completed/cancelled tasks leave the view only once their worktree is gone or clean; dirty ones are preserved.
    if (isTerminal(t.state) && (!existsSync(wt) || isClean(wt))) continue;
    if (!existsSync(wt)) { rejected.push(`team ${t.team}: worktree missing (${t.worktree})`); continue; }
    if (!statSync(wt).isDirectory() || !isInside(wt, store.ctx.worktreesDir)) { rejected.push(`team ${t.team}: path is not inside the registered worktrees folder (possible symlink escape); not shown`); continue; }
    if (meta.hidden.includes(t.id)) { hidden.push(`team ${t.team}`); continue; }
    if (entries.length >= cfg.maxRoots) { overflow.push(`team ${t.team}`); continue; }
    entries.push({ path: wt, name: labelFor(t), taskId: t.id });
  }
  return { entries, overflow, rejected, hidden };
}

/** Relative to the workspace file when both live under a common deeper ancestor; absolute otherwise. */
export function pathFor(file: string, target: string): string {
  const rel = relative(dirname(file), target);
  const common = dirname(file).split(sep).filter(Boolean).filter((seg, i) => seg === target.split(sep).filter(Boolean)[i]).length;
  return common >= 2 && !isAbsolute(rel) ? rel.split(sep).join("/") : target;
}

// ---- reconcile -----------------------------------------------------------------------------------------
export interface ReconcileResult { changed: boolean; file: string; added: string[]; removed: string[]; keptUser: string[]; warnings: string[]; manualEditDetected: boolean; backup?: string }

export function reconcile(store: Store, opts: { rebuild?: boolean } = {}): ReconcileResult {
  ensureDir(workspaceDir(store));
  return withLock(store.lockPath("workspace"), () => {
    const file = workspaceFile(store);
    const meta = readMeta(store);
    const want = computeDesired(store, meta);
    const warnings = [...want.rejected.map((r) => `not shown: ${r}`), ...want.overflow.length ? [`not shown (limit ${store.config().workspaceManager.maxRoots} roots): ${want.overflow.join(", ")}`] : []];
    const wantByPath = new Map(want.entries.map((e) => [e.path, e]));

    let doc: Record<string, unknown> = { folders: [], settings: {} };
    let existingText: string | null = null; let hadComments = false; let backup: string | undefined;
    if (existsSync(file)) {
      existingText = readFileSync(file, "utf8");
      try {
        const p = parseJsonc(existingText);
        if (!p.value || typeof p.value !== "object" || Array.isArray(p.value)) throw new Error("not an object");
        doc = p.value as Record<string, unknown>; hadComments = p.hadComments;
      } catch (e) {
        if (!opts.rebuild) throw new EsspiError("WORKSPACE_FILE_INVALID", `The workspace file is not valid JSON (${(e as Error).message}): ${file}. Nothing was overwritten. Fix it, or run 'esspi workspace sync --rebuild' to back it up and regenerate it.`);
        backup = `${file}.bak`; copyFileSync(file, backup);
        doc = { folders: [], settings: {} };
      }
    }
    const manualEditDetected = Boolean(existingText && meta.lastWrittenHash && sha256(existingText) !== meta.lastWrittenHash);

    const folders: Array<Record<string, unknown>> = Array.isArray(doc.folders) ? (doc.folders as Array<Record<string, unknown>>) : [];
    const next: Array<Record<string, unknown>> = [];
    const seen = new Set<string>(); const removed: string[] = []; const keptUser: string[] = []; const added: string[] = [];
    const newManaged: WsMeta["managed"] = {};

    for (const f of folders) {
      if (typeof f.path !== "string") { next.push(f); keptUser.push(String(f.name ?? f.uri ?? "(remote folder)")); continue; } // uri/remote roots are the user's; untouched
      const literal = resolve(dirname(file), f.path);                                                                  // as written (before symlinks)
      const canon = realish(literal);
      // An entry is ours if we generated its literal path, even if that path now resolves somewhere else (symlink swap).
      const wasManaged = Boolean(meta.managed[canon] || meta.managed[literal]);
      if (seen.has(canon)) continue;                                                                                   // dedupe by canonical path
      seen.add(canon);
      const target = wantByPath.get(canon);
      if (wasManaged && !target) { removed.push(String(f.name ?? canon)); continue; }                                  // no longer wanted (done / hidden / gone)
      if (target) {                                                                                                    // keep, adopt as managed; respect a user's rename
        const userRenamed = wasManaged && typeof f.name === "string" && f.name !== (meta.managed[canon] ?? meta.managed[literal])!.name;
        next.push({ ...f, name: userRenamed ? f.name : target.name, path: pathFor(file, canon) });
        newManaged[canon] = { name: target.name, taskId: target.taskId };
      } else { next.push(f); keptUser.push(String(f.name ?? canon)); }                                                 // user-added root: never touched
    }
    for (const e of want.entries) {
      if (seen.has(e.path)) continue;
      next.push({ name: e.name, path: pathFor(file, e.path) });
      newManaged[e.path] = { name: e.name, taskId: e.taskId };
      added.push(e.name);
    }
    doc.folders = next;
    if (!doc.settings || typeof doc.settings !== "object") doc.settings = {};
    const text = JSON.stringify(doc, null, 2) + "\n";
    const changed = text !== existingText;
    if (changed) {
      if (existingText && (manualEditDetected || hadComments) && !backup) { backup = `${file}.bak`; copyFileSync(file, backup); }
      if (hadComments) warnings.push("The file contained comments; they cannot be preserved when ESSPI rewrites it (a backup was kept).");
      atomicWrite(file, text);
    }
    writeJson(metaFile(store), { ...meta, managed: newManaged, lastWrittenHash: sha256(changed ? text : existingText ?? text), lastWrittenAt: changed ? now() : meta.lastWrittenAt, lastError: undefined, overflow: want.overflow } satisfies WsMeta);
    if (changed) store.event("workspace-sync", { added, removed, keptUser: keptUser.length });
    return { changed, file, added, removed, keptUser, warnings, manualEditDetected, backup };
  });
}

export const isEnabled = (store: Store): boolean => store.config().workspaceManager.enabled;

/** Called by lifecycle events. A workspace problem must NEVER block development or publishing: it is only recorded. */
export function safeReconcile(store: Store): void {
  try {
    if (!isEnabled(store)) return;
    reconcile(store);
  } catch (e) {
    try {
      ensureDir(workspaceDir(store));
      withLock(store.lockPath("workspace"), () => writeJson(metaFile(store), { ...readMeta(store), lastError: (e as Error).message }));
      store.event("workspace-error", { error: (e as Error).message });
    } catch { /* recording the error is best effort too */ }
  }
}

// ---- commands ------------------------------------------------------------------------------------------
function setEnabled(store: Store, enabled: boolean): void {
  ensureDir(store.ctx.stateDir);
  withLock(store.lockPath("config"), () => {
    const cur = readJson<Record<string, unknown>>(store.configFile, {});
    const ws = { ...((cur.workspaceManager as Record<string, unknown>) ?? {}), enabled };
    writeJson(store.configFile, { ...cur, workspaceManager: ws });
  });
}

export function enable(store: Store): string {
  const ed = detectEditor();
  setEnabled(store, true);
  const r = reconcile(store);
  return [`Workspace Manager ENABLED for this repository (it is opt-in and was off).`, `File: ${r.file}`,
    ed.cli ? `VS Code CLI found (${ed.version}); nothing is opened until you run: /esspi-ai-dev:coordinator workspace open` : `VS Code CLI ('code') not found; ${manualHelp(r.file)}`].join("\n");
}
export function disable(store: Store): string {
  setEnabled(store, false);
  return "Workspace Manager DISABLED. The generated file was left as is (delete it yourself if you like); no VS Code window was touched.";
}

const manualHelp = (file: string): string => `open it manually: VS Code → File → Open Workspace from File… → ${file}  (or File → Add Folder to Workspace for each worktree, then Save Workspace As).`;

export function syncText(store: Store, rebuild = false): string {
  if (!isEnabled(store)) return "Workspace Manager is disabled (opt-in). Enable it with: /esspi-ai-dev:coordinator workspace enable";
  const r = reconcile(store, { rebuild });
  const lines = [r.changed ? `Workspace file updated: ${r.file}` : `Workspace file already up to date: ${r.file}`];
  if (r.added.length) lines.push(`  added: ${r.added.join(", ")}`);
  if (r.removed.length) lines.push(`  removed from view: ${r.removed.join(", ")} (nothing was deleted or stopped)`);
  if (r.keptUser.length) lines.push(`  kept your own entries: ${r.keptUser.join(", ")}`);
  if (r.manualEditDetected) lines.push("  manual edits detected: merged, your changes were preserved" + (r.backup ? ` (backup: ${r.backup})` : ""));
  lines.push(...r.warnings.map((w) => `  warning: ${w}`));
  lines.push("VS Code does not refresh an already-open workspace by itself: reload the window, or use File → Add Folder to Workspace. ESSPI never reloads windows that may have running terminals.");
  return lines.join("\n");
}

export function openText(store: Store): string {
  if (!isEnabled(store)) return "Workspace Manager is disabled (opt-in). Enable it with: /esspi-ai-dev:coordinator workspace enable";
  const r = reconcile(store);
  const ed = detectEditor();
  if (!ed.cli) return `The VS Code CLI ('code') is not available here, so nothing was opened. The file is ready: ${manualHelp(r.file)}`;
  // --new-window: never replace the window you are working in (it may have active terminals).
  const o = run(codeBin(), ["--new-window", r.file], { timeoutMs: 30_000 });
  if (o.code !== 0) return `'code' failed (${o.err.trim() || "unknown error"}). The file is ready: ${manualHelp(r.file)}`;
  withLock(store.lockPath("workspace"), () => writeJson(metaFile(store), { ...readMeta(store), lastOpenedHash: readMeta(store).lastWrittenHash, lastOpenedAt: now() }));
  return `Asked VS Code to open the workspace in a NEW window (your current window and its terminals were not touched): ${r.file}\nIf that workspace was already open, reload it to see changes made since.`;
}

export function setHidden(store: Store, teamArg: string, hide: boolean): string {
  if (!isEnabled(store)) return "Workspace Manager is disabled (opt-in). Enable it with: /esspi-ai-dev:coordinator workspace enable";
  const team = teamKey(teamArg);
  const task = store.activeTask(store.read(), team);
  ensureDir(workspaceDir(store));
  withLock(store.lockPath("workspace"), () => {
    const meta = readMeta(store);
    meta.hidden = hide ? [...new Set([...meta.hidden, task.id])] : meta.hidden.filter((id) => id !== task.id);
    writeJson(metaFile(store), meta);
  });
  const r = reconcile(store);
  return hide
    ? `Team ${team} hidden from the workspace view${r.changed ? "" : " (it was not shown)"}. Nothing was stopped, deleted or discarded; the team and any preview keep running. Restore with: /esspi-ai-dev:coordinator workspace add team${team}`
    : `Team ${team} is shown in the workspace view again.`;
}

export function statusText(store: Store): string {
  const ed = detectEditor(); const meta = readMeta(store); const file = workspaceFile(store);
  const L = [`Workspace Manager: ${isEnabled(store) ? "ENABLED" : "disabled (opt-in; enable with 'workspace enable')"}`, `File: ${file}${existsSync(file) ? "" : " (not generated yet)"}`,
    `Editor: ${ed.cli ? `VS Code CLI ${ed.version}` : "VS Code CLI not found (manual open instructions apply)"} | host: ${ed.host}${ed.remote ? " (remote session)" : ""}`];
  if (existsSync(file)) {
    L.push(`Last updated: ${meta.lastWrittenAt ?? "unknown"}`, `Last opened by ESSPI: ${meta.lastOpenedAt ?? "never"}`);
    try {
      const doc = parseJsonc(readFileSync(file, "utf8")).value as { folders?: Array<{ name?: string; path?: string }> };
      const rows = (doc.folders ?? []).map((f) => `  ${meta.managed[realish(isAbsolute(f.path ?? "") ? f.path! : resolve(dirname(file), f.path ?? ""))] ? "managed" : "yours  "}  ${f.name ?? "(unnamed)"}  →  ${f.path ?? "(remote)"}`);
      L.push("Roots:", ...rows);
    } catch (e) { L.push(`File problem: ${(e as Error).message}`); }
    L.push(meta.lastOpenedHash && meta.lastOpenedHash !== meta.lastWrittenHash ? "Pending refresh: the file changed since you last opened it; reload the VS Code window or use Add Folder to Workspace." : "Pending refresh: none known (ESSPI cannot see whether an open window has reloaded).");
  }
  const hidden = meta.hidden.map((id) => store.read().tasks[id]).filter((t): t is Task => Boolean(t)).map((t) => `team ${t.team}`);
  if (hidden.length) L.push(`Hidden from the view (still running): ${hidden.join(", ")}`);
  if (meta.overflow?.length) L.push(`Not shown (root limit): ${meta.overflow.join(", ")}`);
  if (meta.lastError) L.push(`Last error (development was NOT blocked): ${meta.lastError}`);
  L.push("This is an editor view only. It is not a security boundary: the guard hook still blocks cross-team and original-checkout writes.");
  return L.join("\n");
}
