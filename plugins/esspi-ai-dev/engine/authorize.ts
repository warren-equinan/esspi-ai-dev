// Human authorization for the few ESSPI verbs that run OUTSIDE the OS sandbox or change its policy.
//
// `excludedCommands: ["esspi *"]` makes `esspi` unconfined, so anything an agent can ask `esspi` to do is a way out of the sandbox. Verified by live test: extra commands cannot ride
// along (chains, pipes, redirects, substitutions all stay sandboxed). What remains is what `esspi` itself can be told to do. Most verbs are bounded (git/gh with hooks disabled,
// approvals required for publishing). These are not, so they need a request the developer TYPED:
//   preview start     runs the project's own `dev` script (and, with --install, dependency install scripts): agent-authored code, unconfined
//   workspace open/enable/disable   launches VS Code / changes ESSPI configuration
//   sandbox require|optional        changes the sandbox policy itself
//   setup --apply     saves repository metadata (remote/target) and may enable the workspace view
// Mechanism = the same as plan/PR approvals: the UserPromptSubmit hook records the typed request (signed with the coordinator's key, 10 minutes, single use) and
// the CLI consumes it. An agent cannot type a prompt, cannot read the key, and the CLI has no verb to create one.
import { newId, now } from "./util.ts";
import { EsspiError } from "./util.ts";
import { signText, verifyText } from "./approval.ts";
import type { Store } from "./state.ts";
import type { Authorization } from "./types.ts";

export type AuthAction = Authorization["action"];
/** How long a typed request stays usable. Setup is a conversation, so its request lasts longer; everything else is "do it now". */
const TTL_MIN: Record<AuthAction, number> = { preview: 10, workspace: 10, "sandbox-policy": 10, "setup-apply": 60 };

const payload = (a: Omit<Authorization, "sig" | "consumedAt">): string => JSON.stringify([a.id, a.action, a.scope, [...a.flags].sort(), a.at, a.expiresAt]);

/** Called only from the UserPromptSubmit hook, for a message the developer typed. */
export const ttlMinutes = (a: AuthAction): number => TTL_MIN[a];

export function recordAuthorization(store: Store, args: { action: AuthAction; scope: string; flags: string[] }): Authorization {
  return store.mutate((s) => {
    const base = { id: newId("U"), action: args.action, scope: args.scope, flags: args.flags, at: now(), expiresAt: new Date(Date.now() + TTL_MIN[args.action] * 60_000).toISOString() };
    const rec: Authorization = { ...base, sig: signText(store, payload(base)) };
    // keep the list small: drop anything expired for a day or consumed
    const cutoff = Date.now() - 24 * 3600 * 1000;
    s.authorizations = [...(s.authorizations ?? []).filter((x) => !x.consumedAt && Date.parse(x.expiresAt) > cutoff), rec];
    store.event("authorization-recorded", { action: rec.action, scope: rec.scope, flags: rec.flags });
    return rec;
  });
}

const HOW: Record<AuthAction, (scope: string) => string> = {
  preview: (t) => `/esspi-ai-dev:coordinator team${t} preview [--live] [--install]`,
  workspace: (sc) => `/esspi-ai-dev:coordinator workspace ${sc}`,
  "sandbox-policy": (sc) => `/esspi-ai-dev:coordinator sandbox ${sc}`,
  "setup-apply": () => "/esspi-ai-dev:setup",
};

/**
 * Use up one valid request. Every flag the command carries must have been in the typed request. Fails closed: missing, expired, already used, altered or
 * wider-than-asked all refuse.
 */
export function consumeAuthorization(store: Store, action: AuthAction, scope: string, flags: string[]): void {
  const need = new EsspiError("NEEDS_YOUR_REQUEST", `This action runs outside the OS sandbox or changes its policy, so it needs YOUR explicit request, typed by you (agents cannot create one): ${HOW[action](scope)}`);
  store.mutate((s) => {
    const now2 = Date.now();
    const cands = (s.authorizations ?? []).filter((a) => a.action === action && a.scope === scope && !a.consumedAt && Date.parse(a.expiresAt) > now2 && verifyText(store, payload(a), a.sig));
    const ok = cands.reverse().find((a) => flags.every((f) => a.flags.includes(f)));
    if (!ok) {
      const widened = cands.length ? ` (your request did not include: ${flags.filter((f) => !cands.some((a) => a.flags.includes(f))).join(", ") || "this exact command"})` : "";
      throw new EsspiError(need.code, need.message + widened);
    }
    ok.consumedAt = now();
    store.event("authorization-used", { action, scope, flags });
  });
}
