// What a task is in a collaborative ticket: the lead (parent), a worker (child), or neither (an independent team, which is every task Beta.13 ever created).
//
// Everything that must treat the three differently asks here, so there is ONE definition. Independent teams have no `ticket` record and no lead identity; for them
// every function below says "no" and nothing about their behaviour changes.
import { isLeadId } from "./identity.ts";
import type { Task } from "./types.ts";
import { EsspiError } from "./util.ts";

export const isChild = (t: Pick<Task, "ticket">): boolean => t.ticket?.role === "child";
export const isParent = (t: Pick<Task, "ticket" | "team">): boolean => t.ticket?.role === "parent" && isLeadId(t.team);
export const isCollaborative = (t: Pick<Task, "ticket" | "team">): boolean => t.ticket !== undefined || isLeadId(t.team);

/**
 * Operations that belong to the ONE Blueprint lifecycle of a ticket, which only its lead runs (once, on the ticket branch). A worker never starts them, whatever its
 * state or approvals, and whatever it was told: Blueprint's /complete, the shared build plan, the specification archive, the pull request, a worker's own plan.
 * (A worker's own "hand-off" is a different, internal operation; see ticket.ts. It never runs Blueprint's /complete.)
 */
export function refuseChild(t: Task, what: string): void {
  if (isChild(t)) throw new EsspiError("CHILD_NOT_ALLOWED", `${what} is not available to a ticket worker (team ${t.team}). Only the ticket lead runs Blueprint's /complete, updates the shared build plan, archives the specification and creates the pull request, once, for the whole ticket. A worker implements and verifies its delegated work, commits it, and hands it off with: esspi ticket handoff team${t.team}`);
}
/** The lead owns the ticket's Blueprint feature and pull request; it must not start them while workers are still unfinished. */
export const OPEN_CHILD_STATES = ["INITIALIZING", "DEVELOPING", "REVISING", "VERIFYING", "PROPOSING_REVISIONS", "WAITING_REVISION_APPROVAL", "ADVANCED_REVIEW", "DONE_CHILD", "PAUSED", "BLOCKED"];
