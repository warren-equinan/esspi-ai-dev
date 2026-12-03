// Is the `esspi` program that agents call the trusted, installed one? Advisory checks shown by `esspi doctor`; nothing is blocked or changed.
//
// `esspi` holds the approval key and publishes on the developer's behalf, so it must come from the installed plugin, not from a folder an agent can write
// (the project, or the temp folder), and PATH must not let a program in the current folder shadow it. This is a best-effort check on a same-user machine.
import { accessSync, constants, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { RepoCtx } from "./paths.ts";
import { isInside } from "./paths.ts";

const which = (name: string, searchPath: string): string | undefined => {
  for (const d of searchPath.split(delimiter)) { const p = join(d, name); try { accessSync(p, constants.X_OK); return p; } catch { /* next */ } }
  return undefined;
};

/** Human-readable warnings; empty when the environment looks right. */
export function executableWarnings(ctx: RepoCtx): string[] {
  const out: string[] = [];
  const path = process.env.PATH ?? "";
  if (path.split(delimiter).some((d) => d === "" || d === "." || !d.startsWith("/"))) out.push("PATH contains an empty or relative entry (a program in the current folder could shadow 'esspi')");
  const found = which("esspi", path);
  if (found) {
    const real = realpathSync(found);
    const writable = [ctx.repoRoot, process.env.TMPDIR ?? tmpdir()].find((w) => isInside(real, w));
    if (writable) out.push(`'esspi' resolves to ${real}, inside ${writable}, a folder agents can write: it should come from the installed plugin`);
  }
  return out;
}
