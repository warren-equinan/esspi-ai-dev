// The light half of approvals: signing, verifying and reading a decision record. NOTHING here imports the workflow, the coordinator or any other heavy module, so the
// state layer (which must re-check delegation authority on every write) and the workflow gates can use it without pulling the whole engine into an import cycle.
// approval.ts re-exports everything below, so existing imports keep working.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWrite, ensureDir } from "./fsx.ts";
import type { Store } from "./state.ts";
import type { Approval, ApprovalType, State, Task } from "./types.ts";

function keyFor(store: Store): Buffer {
  const file = join(store.ctx.stateDir, "keys", "approval.key");
  if (!existsSync(file)) {
    ensureDir(join(store.ctx.stateDir, "keys"));
    // wx-style creation race is harmless: atomicWrite replaces with a complete key and all readers re-read.
    if (!existsSync(file)) atomicWrite(file, randomBytes(32).toString("hex"));
  }
  const key = Buffer.from(readFileSync(file, "utf8").trim(), "hex");
  if (key.length < 32) throw new Error("ESSPI's approval signing key is damaged (too short); nothing is signed or verified with it. Restore it from a backup, or remove the file to start a new key (every earlier approval then needs to be given again).");
  return key;
}

/** Generic signing with the coordinator's key (used for developer-typed authorizations as well as approvals). */
export function signText(store: Store, text: string): string { return createHmac("sha256", keyFor(store)).update(text).digest("hex"); }
export function verifyText(store: Store, text: string, sig: string): boolean {
  const expect = Buffer.from(signText(store, text), "hex"); const got = Buffer.from(String(sig), "hex");
  return got.length === expect.length && timingSafeEqual(got, expect);
}

const payload = (a: Omit<Approval, "sig">): string =>
  JSON.stringify([a.id, a.taskId, a.team, a.type, a.decision, a.hash, a.feedback ?? "", a.approver, a.at]);

export function sign(store: Store, a: Omit<Approval, "sig">): string {
  return createHmac("sha256", keyFor(store)).update(payload(a)).digest("hex");
}

/** Phase 9: the provenance (session + typed-message id) of a record is covered by its own signature, so it cannot be edited or attached afterwards. */
export const viaPayload = (id: string, v: { session: string; prompt: string }): string => JSON.stringify(["via", id, v.session, v.prompt]);
export const signVia = (store: Store, id: string, v: { session: string; prompt: string }): string => signText(store, viaPayload(id, v));
/** A record with provenance must carry a valid provenance signature; a record from before Phase 9 has none and is judged as it always was. */
export function viaOk(store: Store, a: Pick<Approval, "id" | "via" | "viaSig">): boolean {
  if (!a.via) return a.viaSig === undefined;
  return typeof a.viaSig === "string" && verifyText(store, viaPayload(a.id, a.via), a.viaSig);
}

export function sigOk(store: Store, a: Approval): boolean {
  if (/^engine:/i.test(String(a.approver))) return false;     // "engine:..." names engine-issued authority (see delegate.ts). It is never a person, so no record claiming it counts as an approval.
  if (!viaOk(store, a)) return false;
  const { sig, via: _via, viaSig: _viaSig, ...rest } = a;
  const expect = Buffer.from(sign(store, rest), "hex");
  const got = Buffer.from(String(sig), "hex");
  return got.length === expect.length && timingSafeEqual(got, expect);
}

/** True when `id` is a genuine, untampered, developer-typed decision record for this task. Used to authorize a minor cycle from the developer's own feedback. */
export function genuineDecision(store: Store, s: State, taskId: string, id: string): Approval | undefined {
  const a = s.approvals.find((x) => x.id === id && x.taskId === taskId);
  return a && sigOk(store, a) ? a : undefined;
}

/**
 * True only if the latest decision for (task,type) is "approve", is bound to `currentHash`,
 * and carries a valid signature. Any mismatch (changed plan/code, other task, tampering) -> false.
 * Signature checking needs the store; callers without one use `isApprovedUnsigned` for hook-time reads.
 */
export function isApproved(s: State, task: Task, type: ApprovalType, currentHash: string, store?: Store): boolean {
  const recs = s.approvals.filter((a) => a.taskId === task.id && a.type === type);
  const last = recs[recs.length - 1];
  if (!last || last.decision !== "approve" || last.hash !== currentHash) return false;
  if (store && !sigOk(store, last)) return false;
  return true;
}

