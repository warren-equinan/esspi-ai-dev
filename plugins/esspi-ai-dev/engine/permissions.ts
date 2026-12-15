// Recommended Claude Code permission rules, as printed text. ESSPI NEVER writes these into any settings file: the developer chooses where (user or project).
// Every rule family below was exercised against a real Claude Code 2.1.335 session (see docs/SECURITY-REVIEW.md); they are an independent layer that Claude Code
// itself enforces, and they cover forms our command-text guard cannot (and vice versa: wrappers like `sh -c '...'` slip past the built-in matcher but not our parser).
import { homedir } from "node:os";
import { credentialPaths } from "./protect.ts";
import { stateHome } from "./paths.ts";

const tilde = (p: string): string => (p.startsWith(homedir()) ? "~" + p.slice(homedir().length) : `/${p}`);   // absolute paths use the `//` prefix in permission rules

export interface Recommended { permissions: { deny: string[]; blockWritesOutsideWorkingDirectories: true } }

export function recommendedPermissions(extraProtected: string[] = []): Recommended {
  const reads = [stateHome(), ...credentialPaths(extraProtected)].map((p) => `Read(${tilde(p)}${/\.(json|yml)$|credentials(\.json)?$|netrc$/.test(p) ? "" : "/**"})`);
  const bash = [
    "git push *", "git * push *",                                                                     // verified live: direct, -c option, variable and quote-split forms
    "gh pr merge *", "gh pr create *", "gh pr close *", "gh pr edit *", "gh pr review *", "gh pr ready *",
    "curl *api.bitbucket.org*", "wget *api.bitbucket.org*", "curl * -u *bitbucket*", "curl *bitbucket.org* -X *", "curl *bitbucket.org* --request *", "curl *bitbucket.org* -d *", "curl *bitbucket.org* --data*",   // Bitbucket's write scope can also merge: ESSPI's engine is the only caller
    "gh repo delete *", "gh release *", "gh workflow run *", "gh secret *", "gh auth token *",
  ].map((c) => `Bash(${c})`);
  return { permissions: { deny: [...new Set([...reads, ...bash])], blockWritesOutsideWorkingDirectories: true } };
}

export const PERMISSIONS_NOTES = [
  "Where to put it: merge the \"permissions\" block into ~/.claude/settings.json (all projects) or a project's .claude/settings.json. ESSPI does not write it for you.",
  "Verified live on Claude Code 2.1.335: Read(...) deny rules (incl. the ~/ form) stop the Read tool and Bash cat/glob/substitution reads; Bash(git push *) deny stops direct, -c, variable and quote-split pushes and does NOT stop `esspi publish` (which pushes from inside its own process); gh pr merge/create deny rules fire while `gh --version` and `git status` still run.",
  "Known limits: `sh -c 'git push'` slips past the built-in matcher (ESSPI's guard catches it); an interpreter that builds a command or path at runtime slips past BOTH. These rules and ESSPI's guard are best-effort guardrails, not a security boundary: nothing here confines a shell, a script or a dev server, which run with your own access. GitHub branch protection and a least-privilege token are the real boundary for publishing; Claude Code's own sandbox is your separate choice.",
  "blockWritesOutsideWorkingDirectories needs no extra configuration with ESSPI: each team's run folder is inside its worktree.",
];
