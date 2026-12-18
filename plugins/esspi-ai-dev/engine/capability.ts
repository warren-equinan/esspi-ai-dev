// What THIS copy of the engine is able to do, and a way for another process to check that claim against the files instead of trusting it.
//
// A session says "I run an engine that understands collaborative state (schema 2)" by registering. A version string alone proves nothing (a plugin is a folder of
// files, and the version is a line in one of them), so a registration also carries the plugin root and a digest of the engine's files. Whoever relies on it
// recomputes that digest from the root recorded and checks the capability marker is present in those very files. A session from an older plugin cannot produce a
// matching record: its files contain no marker and it has no code that writes one.
//
// The markers below must stay in this file. Older engines (Beta.13 and before) do not have this file at all; Beta.14 has the schema 2 marker only. The schema 3 marker (Beta.15) is
// what lets the engine tell a session that understands the native-messaging ticket state from a Beta.14 session, whose plugin version string may well be the same.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const SCHEMA2_CAPABLE = true;
export const SCHEMA3_CAPABLE = true;
export const CAPABILITIES: readonly string[] = ["schema2", "schema3", "ticket1"];

export interface EngineIdentity { root: string; digest: string; capabilities: string[]; version: string }

const MARKER = /export const SCHEMA2_CAPABLE = true;/;
const MARKER3 = /export const SCHEMA3_CAPABLE = true;/;

export const pluginRootOf = (importUrl: string = import.meta.url): string => join(dirname(fileURLToPath(importUrl)), "..");

/** sha256 over every engine source file (name and bytes, in name order) plus the hook table. null when the folder is not a plugin tree. */
export function digestOf(root: string): string | null {
  try {
    const dir = join(root, "engine");
    if (!existsSync(dir)) return null;
    const h = createHash("sha256");
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts")).sort()) { h.update(`${f}\0`); h.update(readFileSync(join(dir, f))); h.update("\0"); }
    const hooks = join(root, "hooks", "hooks.json"); if (existsSync(hooks)) { h.update("hooks.json\0"); h.update(readFileSync(hooks)); }
    return h.digest("hex");
  } catch { return null; }
}
export function versionOf(root: string): string {
  try { return String((JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")) as { version?: unknown }).version ?? "unknown"); } catch { return "unknown"; }
}

/** The identity of the engine that is running this code. */
export function currentIdentity(root: string = pluginRootOf()): EngineIdentity {
  return { root, digest: digestOf(root) ?? "", capabilities: [...CAPABILITIES], version: versionOf(root) };
}

/**
 * Does the recorded identity still describe a real, capable plugin tree? (Nothing here trusts the record: it is recomputed from the files.)
 * `need` is the collaborative-state layout the caller relies on: "schema2" (Beta.14 or later) or "schema3" (Beta.15 or later).
 */
export function verifyIdentity(id: unknown, need: "schema2" | "schema3" = "schema2"): { ok: true } | { ok: false; why: string } {
  if (!id || typeof id !== "object") return { ok: false, why: "no engine identity is recorded" };
  const r = id as Partial<EngineIdentity>;
  if (typeof r.root !== "string" || typeof r.digest !== "string" || !/^[0-9a-f]{64}$/.test(r.digest) || !Array.isArray(r.capabilities)) return { ok: false, why: "the recorded engine identity is malformed" };
  if (!r.capabilities.includes("schema2")) return { ok: false, why: "the recorded engine does not claim collaborative-state support" };
  if (need === "schema3" && !r.capabilities.includes("schema3")) return { ok: false, why: "the recorded engine is Beta.14 or older: it does not understand the Beta.15 ticket state" };
  const cap = join(r.root, "engine", "capability.ts");
  let text: string; try { text = readFileSync(cap, "utf8"); } catch { return { ok: false, why: `the plugin folder ${r.root} no longer has the capability file (removed or replaced)` }; }
  if (!MARKER.test(text)) return { ok: false, why: `the plugin folder ${r.root} does not carry the collaborative-state capability` };
  if (need === "schema3" && !MARKER3.test(text)) return { ok: false, why: `the plugin folder ${r.root} does not carry the Beta.15 ticket-state capability` };
  const now = digestOf(r.root);
  if (now === null) return { ok: false, why: `the plugin folder ${r.root} cannot be read` };
  if (now !== r.digest) return { ok: false, why: `the plugin files in ${r.root} changed since this session started (a different engine than the one it registered)` };
  return { ok: true };
}
