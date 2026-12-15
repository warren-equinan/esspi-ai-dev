// Which Git host does a repository's remote point at, and what do we say when ESSPI cannot publish there? One place, so setup, connect, publish and the monitor agree.
import { remotes, remoteUrlRaw } from "./git.ts";
import { detectProvider, nounFor, parseRemote, unsupportedMessage, type Detection, type DetectConfig, type ProviderId, type RepoRef } from "./provider.ts";
import type { Store } from "./state.ts";
import type { RepoMeta, Task } from "./types.ts";

export interface Hosting { ref: RepoRef | null; detection: Detection; id: ProviderId }

/** The explicit-provider settings that live in the developer's own per-repository ESSPI config (never in the repository, never credentials). */
export const detectConfigOf = (store: Store): DetectConfig => { const c = store.config(); return { provider: c.provider, providerHosts: c.providerHosts, githubHosts: c.githubHosts }; };

export function detectHosting(store: Store, remote: string): Hosting {
  let url = "";
  try { url = remoteUrlRaw(store.ctx.repoRoot, remote); } catch { url = ""; }
  const ref = url ? parseRemote(url) : null;
  const detection = detectProvider(ref, detectConfigOf(store));
  return { ref, detection, id: detection.id };
}

/** Why a remote operation cannot run for this repository (null = it can). */
export function blockedMessage(store: Store, meta: RepoMeta | null): string | null {
  if (!meta) return "No repository is connected yet. Run /esspi-ai-dev:setup first.";
  if (meta.provider === "github" || meta.provider === "bitbucket-cloud") return null;
  const det = meta.host ? detectProvider({ host: meta.host, owner: meta.owner ?? "", repo: meta.repo ?? "", ...(meta.provider === "bitbucket-dc" ? { hint: "bitbucket-dc" as const } : {}) }, detectConfigOf(store)) : null;
  return unsupportedMessage(meta.provider, meta.host, det?.note, store.configFile);
}

export const noun = (meta: RepoMeta | null | undefined): string => nounFor(meta?.provider);

// ---- which remote, and did it move? ------------------------------------------------------------------------------------------------------------------------------

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/;
/**
 * The ONE place that decides which Git remote a project uses. Order: an explicit choice (--remote), the remote the repository was connected with, the developer's `remote` setting,
 * `origin`, the only remote there is. Several remotes (for example `github` and `bitbucket`) with none of those is ambiguous and returns null: ESSPI never picks one.
 */
export function selectedRemote(store: Store, explicit?: string): string | null {
  const names = remotes(store.ctx.repoRoot).map((r) => r.name);
  const ok = (n: unknown): n is string => typeof n === "string" && REMOTE_NAME.test(n) && names.includes(n);
  if (explicit !== undefined) return ok(explicit) ? explicit : null;
  const connected = store.read().repo?.remote;
  if (connected && ok(connected)) return connected;
  const cfg = store.config().remote;
  if (ok(cfg)) return cfg;
  if (names.includes("origin")) return "origin";
  return names.length === 1 ? names[0]! : null;
}

export interface Identity { provider: ProviderId; host?: string; owner?: string; repo?: string }
export const identityOfMeta = (m: { provider: ProviderId; host?: string; owner?: string; repo?: string }): Identity => ({ provider: m.provider, host: m.host?.toLowerCase(), owner: m.owner?.toLowerCase(), repo: m.repo?.toLowerCase() });
export const sameIdentity = (a: Identity, b: Identity): boolean => a.provider === b.provider && (a.host ?? "") === (b.host ?? "") && (a.owner ?? "") === (b.owner ?? "") && (a.repo ?? "") === (b.repo ?? "");
export const describeIdentity = (i: Identity): string => `${i.provider === "github" ? "GitHub" : i.provider === "bitbucket-cloud" ? "Bitbucket Cloud" : i.provider === "bitbucket-dc" ? "Bitbucket Data Center" : "an unrecognised host"} ${i.host ? `${i.host}/` : ""}${i.owner && i.repo ? `${i.owner}/${i.repo}` : "(no repository)"}`;

/** What the connected remote's URL says NOW, as an identity (null when the remote cannot be read). */
export function currentIdentity(store: Store, meta: RepoMeta): Identity | null {
  let url = "";
  try { url = remoteUrlRaw(store.ctx.repoRoot, meta.remote); } catch { return null; }
  const ref = url ? parseRemote(url) : null;
  const det = detectProvider(ref, detectConfigOf(store));
  return { provider: det.id, host: ref?.host?.toLowerCase(), owner: ref?.owner?.toLowerCase(), repo: ref?.repo?.toLowerCase() };
}

/**
 * Has the connected remote started pointing at another host or repository? Records (or clears) `repo.drift` and returns it. It NEVER changes the connected identity: tasks keep
 * reading and publishing against the repository they were created for until the developer revalidates the change with `setup-check --apply`.
 */
export function noteDrift(store: Store): NonNullable<RepoMeta["drift"]> | null {
  const meta = store.read().repo;
  if (!meta) return null;
  const now = currentIdentity(store, meta);
  if (!now) return meta.drift ?? null;                                                       // unreadable remote: keep what we knew, claim nothing new
  const same = sameIdentity(identityOfMeta(meta), now);
  if (same && !meta.drift) return null;
  if (same && meta.drift) { store.mutate((s) => { if (s.repo) delete s.repo.drift; }); store.event("repo-drift-cleared", { remote: meta.remote }); return null; }
  if (meta.drift && sameIdentity(meta.drift, now)) return meta.drift;
  const drift = { ...now, since: new Date().toISOString() };
  store.mutate((s) => { if (s.repo) s.repo.drift = drift; });
  store.event("repo-drift", { remote: meta.remote, was: describeIdentity(identityOfMeta(meta)), now: describeIdentity(now) });
  return drift;
}

/** Why remote work is paused while the remote points somewhere else; null when it does not. */
export function driftMessage(meta: RepoMeta | null | undefined): string | null {
  if (!meta?.drift) return null;
  return `The remote '${meta.remote}' now points at ${describeIdentity(meta.drift)}, but this repository is connected to ${describeIdentity(identityOfMeta(meta))}. ESSPI does not redirect anything on its own: nothing is pushed, no pull request is created and no new setup is published until you revalidate the change by typing /esspi-ai-dev:setup (it checks the new host read-only and then asks you to approve). Pull requests that already exist keep being read from the repository they belong to.`;
}

/** Does a task's own recorded repository match this provider and repository? A task without a record (Beta.11), or one created while the host was unrecognised (it had no repository
 *  to be tied to and could not publish or be read), belongs to the connected repository. */
export function hostingMatches(h: Task["hosting"], id: ProviderId, ref: RepoRef | null): boolean {
  if (!h || (h.provider === "unknown" && !h.repo)) return true;
  if (h.provider !== id) return false;
  if (!ref) return false;
  if (h.repo && h.repo.toLowerCase() !== `${ref.owner}/${ref.repo}`.toLowerCase()) return false;
  if (h.host && h.host.toLowerCase() !== ref.host.toLowerCase()) return false;
  return true;
}
/** The provider and repository a task was created for, when its record is complete enough to read it. */
export function taskTarget(h: Task["hosting"]): { id: ProviderId; ref: RepoRef } | null {
  if (!h?.repo || !h.host) return null;
  const [owner, repo] = h.repo.split("/");
  return owner && repo ? { id: h.provider, ref: { host: h.host, owner, repo } } : null;
}
