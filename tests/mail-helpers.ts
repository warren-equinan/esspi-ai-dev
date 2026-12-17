// Shared scene for the Phase 4 tests: a started ticket with its two workers activated (so each has a worktree, a delegation and a pending launch request).
import { mkdirSync, writeFileSync } from "node:fs";
import { activateTicket } from "../plugins/esspi-ai-dev/engine/ticket.ts";
import type { Store } from "../plugins/esspi-ai-dev/engine/state.ts";
import { ticket } from "./ticket-helpers.ts";

export function live(opts: Parameters<typeof ticket>[0] = {}) {
  const w = ticket(opts); w.submit(); w.approve(); activateTicket(w.store, "T1");
  return { ...w, api: w.child("api"), ui: w.child("ui") };
}
/** Write the repository's config.json (mailbox limits and so on). */
export function setConfig(store: Store, cfg: Record<string, unknown>): void { mkdirSync(store.ctx.stateDir, { recursive: true }); writeFileSync(store.configFile, JSON.stringify(cfg)); }
export const sec = (n: number): number => n * 1000;
