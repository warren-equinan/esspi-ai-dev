// Human authorization for the few ESSPI verbs that start project code or change the developer's environment.
//
// `esspi` runs with the developer's own access, so anything an agent can ask it to do happens with that access. Most verbs are bounded (git/gh with hooks disabled,
// approvals required for publishing). These are not, so they need a request the developer TYPED:
//   preview start     runs the project's own `dev` script (and, with --install, dependency install scripts): agent-authored code
//   workspace open/enable/disable   launches VS Code / changes ESSPI configuration
//   setup --apply     saves repository metadata (remote/target), may enable the workspace view and the live monitor (a statusLine entry in the user settings)
//   complete-repair   rolls back a failed, never-published completion commit so Blueprint's /complete can run again (the engine validates everything else itself)
//   statusline enable|disable  adds / removes the live monitor's statusLine entry in the developer's Claude Code settings
// Mechanism = the same as plan/PR approvals: the UserPromptSubmit hook records the typed request (signed with the coordinator's key, 10 minutes, single use) and
// the CLI consumes it. An agent cannot type a prompt, cannot read the key, and the CLI has no verb to create one.
import { newId, now } from "./util.ts";
import { EsspiError } from "./util.ts";
import { isApproved, signText, verifyText } from "./approval.ts";
import type { Store } from "./state.ts";
import type { Authorization, Task } from "./types.ts";

export type AuthAction = Authorization["action"];
/** How long a typed request stays usable. Setup is a conversation, so its request lasts longer; everything else is "do it now". */
const TTL_MIN: Record<AuthAction, number> = { preview: 10, workspace: 10, "setup-apply": 60, statusline: 10, "complete-repair": 15 };

const payload = (a: Omit<Authorization, "sig" | "consumedAt">): string => JSON.stringify([a.id, a.action, a.scope, [...a.flags].sort(), a.at, a.expiresAt, a.taskId ?? "", a.planHash ?? ""]);

/** Called only from the UserPromptSubmit hook, for a message the developer typed. */
export const ttlMinutes = (a: AuthAction): number => TTL_MIN[a];

export function recordAuthorization(store: Store, args: { action: AuthAction; scope: string; flags: string[]; via?: { session: string; prompt: string } }): Authorization {
  return store.mutate((s) => {
    const base = { id: newId("U"), action: args.action, scope: args.scope, flags: args.flags, at: now(), expiresAt: new Date(Date.now() + TTL_MIN[args.action] * 60_000).toISOString() };
    const rec: Authorization = { ...base, sig: signText(store, payload(base)), ...(args.via ? { via: args.via } : {}) };
    // keep the list small: drop anything expired for a day or consumed
    const cutoff = Date.now() - 24 * 3600 * 1000;
    s.authorizations = [...(s.authorizations ?? []).filter((x) => !x.consumedAt && Date.parse(x.expiresAt) > cutoff), rec];
    store.event("authorization-recorded", { action: rec.action, scope: rec.scope, flags: rec.flags, ...(args.via ? { session: args.via.session.slice(0, 8), prompt: args.via.prompt.slice(0, 8) } : {}) });
    return rec;
  });
}

const HOW: Record<AuthAction, (scope: string) => string> = {
  preview: (t) => `/esspi-ai-dev:coordinator team${t} preview [--live] [--install]`,
  workspace: (sc) => `/esspi-ai-dev:coordinator workspace ${sc}`,
  "setup-apply": () => "/esspi-ai-dev:setup",
  statusline: (sc) => `/esspi-ai-dev:monitor ${sc}`,
  "complete-repair": (t) => `/esspi-ai-dev:coordinator team${t} repair completion`,
};

/**
 * Use up one valid request. Every flag the command carries must have been in the typed request. Fails closed: missing, expired, already used, altered or
 * wider-than-asked all refuse.
 */
export function consumeAuthorization(store: Store, action: AuthAction, scope: string, flags: string[]): void { consumeAuthorizationPreferring(store, action, scope, flags, undefined); }

/**
 * The same, but when several valid requests exist it uses up one that `prefer` accepts (a more specific request the developer typed, for example
 * `/esspi-ai-dev:setup approve <id>`), else the newest that satisfies `flags`. It always uses up exactly ONE request and returns the flags that request carried, so the caller
 * can tell whether the more specific approval was the one used. A request that does not carry a flag is never treated as if it did.
 */
export function consumeAuthorizationPreferring(store: Store, action: AuthAction, scope: string, flags: string[], prefer: ((flags: string[]) => boolean) | undefined): string[] {
  const need = new EsspiError("NEEDS_YOUR_REQUEST", `This action starts project code or changes your environment, so it needs YOUR explicit request, typed by you (agents cannot create one): ${HOW[action](scope)}`);
  let used: string[] = [];
  store.mutate((s) => {
    const now2 = Date.now();
    const cands = (s.authorizations ?? []).filter((a) => !a.taskId && a.action === action && a.scope === scope && !a.consumedAt && Date.parse(a.expiresAt) > now2 && verifyText(store, payload(a), a.sig));
    cands.reverse();
    const ok = (prefer ? cands.find((a) => flags.every((f) => a.flags.includes(f)) && prefer(a.flags)) : undefined) ?? cands.find((a) => flags.every((f) => a.flags.includes(f)));
    if (!ok) {
      const widened = cands.length ? ` (your request did not include: ${flags.filter((f) => !cands.some((a) => a.flags.includes(f))).join(", ") || "this exact command"})` : "";
      throw new EsspiError(need.code, need.message + widened);
    }
    ok.consumedAt = now();
    used = [...ok.flags];
    store.event("authorization-used", { action, scope, flags });
  });
  return used;
}

// ---- task-scoped preview authorization (granted by approving a plan) ----------------------------------------------------------------------------------
// Approving a plan also approves the "Local preview" block ESSPI added to it (the exact dev command, how dependencies would be installed, which env files
// would be copied). That approval is recorded here, only by the approvals hook, only for a plan the developer just approved. It is bound to ONE task and ONE
// plan version, can start the VERIFIED preview on 127.0.0.1 as often as the task needs (first start, refresh after revisions), and ends when the plan
// changes or the task ends. It never covers --live, --allow-shared-services, a different command, or dependency changes the plan did not list.
const TASK_AUTH_DAYS = 90;

/** Called only by the approvals hook, right after a plan approval was recorded. Returns null when the plan has no preview to authorize. */
export function recordTaskPreviewAuth(store: Store, team: string): Authorization | null {
  if (!store.config().autoPreview) return null;
  return store.mutate((s) => {
    const id = s.teams[team]?.activeTaskId; const task = id ? s.tasks[id] : undefined;
    const pv = task?.plan?.preview;
    if (!task || !task.plan || !pv?.command) return null;
    if (!isApproved(s, task, "plan", task.plan.hash, store)) return null;
    const base = { id: newId("U"), action: "preview" as const, scope: team, flags: pv.install === "lockfile" ? ["install"] : [], at: now(), expiresAt: new Date(Date.now() + TASK_AUTH_DAYS * 86_400_000).toISOString(), taskId: task.id, planHash: task.plan.hash };
    const rec: Authorization = { ...base, sig: signText(store, payload(base)) };
    s.authorizations = [...(s.authorizations ?? []).filter((x) => !(x.taskId === task.id && x.planHash === task.plan!.hash)), rec];   // one per task + plan version
    store.event("authorization-recorded", { action: "preview", scope: team, task: task.id, via: "plan-approval", flags: rec.flags });
    return rec;
  });
}

/** The task authorization for the CURRENT plan version, or a refusal that tells the developer how to proceed by typing the request instead. */
export function taskPreviewAuth(store: Store, task: Task): { install: boolean } {
  const s = store.read();
  const typed = `/esspi-ai-dev:coordinator team${task.team} preview [--install]`;
  const fail = (why: string): never => { throw new EsspiError("NEEDS_YOUR_REQUEST", `The automatic preview is not authorized (${why}). Approving a plan with a preview authorizes it; otherwise it needs YOUR typed request: ${typed}`); };
  if (!task.plan) return fail("the task has no approved plan");
  if (!isApproved(s, task, "plan", task.plan.hash, store)) return fail("the current plan version is not approved");
  const a = (s.authorizations ?? []).filter((x) => x.taskId === task.id && x.planHash === task.plan!.hash && x.action === "preview" && verifyText(store, payload(x), x.sig) && Date.parse(x.expiresAt) > Date.now()).pop();
  if (!a) return fail("the plan was approved without a preview, or before automatic preview existed");
  store.event("authorization-used", { action: "preview", scope: task.team, task: task.id, via: "plan-approval" });
  return { install: a.flags.includes("install") };
}
