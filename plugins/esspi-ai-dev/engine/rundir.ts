// A team's runtime folder (<worktree>/.esspi/run) and its recovery copy in the coordinator's central state.
//
// The run folder lives inside the worktree so it is private to the team and inside its working directory. Because it lives there, it disappears with the
// worktree; everything an approval depends on is therefore ALSO archived centrally when submitted, and the whole folder is snapshotted at safe checkpoints
// (stop, each approval request, cancel, cleanup, completion) so that `esspi recover` can put back what existed at the last checkpoint.
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { ensureDir } from "./fsx.ts";
import type { Store } from "./state.ts";
import type { Task } from "./types.ts";
import { now } from "./util.ts";
import { writeOutcome } from "./outcome.ts";

const META = ".archive-meta.json";

/**
 * Create the run folder and its self-ignoring marker. A team's runtime files stay out of Git two ways: the repo-local exclude and the
 * `.esspi/.gitignore` created here.
 */
export function prepareRunDir(runDir: string): void {
  ensureDir(runDir);
  const marker = join(dirname(runDir), ".gitignore");
  if (!existsSync(marker)) writeFileSync(marker, "*\n");
}

export const archiveDirOf = (store: Store, task: Task): string => join(store.ctx.stateDir, "tasks", task.id, "run-archive");

export interface ArchiveResult { files: number; bytes: number; dest: string }

/** Snapshot the run folder into central state (symlinks skipped, size-capped). Written to a temp folder then swapped in, so a crash never leaves a half archive. */
export function archiveRunDir(store: Store, task: Task): ArchiveResult | null {
  if (!existsSync(task.runDir)) return null;
  const dest = archiveDirOf(store, task);
  const tmp = `${dest}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  ensureDir(dirname(dest));
  let files = 0, bytes = 0;
  cpSync(task.runDir, tmp, {
    recursive: true,
    filter: (src) => {
      try {
        const st = lstatSync(src);
        if (st.isSymbolicLink()) return false;
        if (st.isFile()) { if (st.size > 5_000_000 || bytes + st.size > 50_000_000) return false; files += 1; bytes += st.size; }
        return true;
      } catch { return false; }
    },
  });
  writeFileSync(join(tmp, META), JSON.stringify({ at: now(), files, bytes, state: task.state }));
  rmSync(dest, { recursive: true, force: true });
  renameSync(tmp, dest);
  store.event("run-archived", { task: task.id, files, bytes });
  return { files, bytes, dest };
}

/** Best-effort checkpoint: never lets a recovery-copy problem block the workflow. */
export function checkpointRunDir(store: Store, task: Task): void {
  writeOutcome(store.ctx.stateDir, task);                                                // the agents / tokens / final facts of the task, saved before a worktree or monitor view can go (best effort)
  try { archiveRunDir(store, task); } catch { /* recovery copy is best effort */ }
}

export interface RestoreResult { restored: string[]; keptExisting: string[]; archivedAt?: string; hadArchive: boolean }

/** Put archived run files back. NEVER overwrites a file that already exists. */
export function restoreRunDir(store: Store, task: Task): RestoreResult {
  const src = archiveDirOf(store, task);
  const res: RestoreResult = { restored: [], keptExisting: [], hadArchive: existsSync(src) };
  if (!res.hadArchive) return res;
  try { res.archivedAt = (JSON.parse(readFileSync(join(src, META), "utf8")) as { at: string }).at; } catch { /* old archive without metadata */ }
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile() || e.name === META) continue;
      const rel = relative(src, p); const target = join(task.runDir, rel);
      if (existsSync(target)) { res.keptExisting.push(rel); continue; }
      ensureDir(dirname(target));
      cpSync(p, target, { force: false, errorOnExist: false });
      res.restored.push(rel);
    }
  };
  walk(src);
  return res;
}
