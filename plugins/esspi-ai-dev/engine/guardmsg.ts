// What a guard refusal says. Every refusal that depends on the task's state or on an approval names: what was blocked and by which rule, the task's state, the reason, the supported
// alternative and, ONLY where a typed approval command really exists, that exact command. It never mentions a command that does not exist, never hints at a way around the rule and
// never contains a secret (it is built from fixed text, the task state and the team number).
import type { TaskState } from "./types.ts";

export interface Situation { /** why edits are blocked in this state, in the task's own terms */ why: string; /** what to do in this state, using commands that exist */ instead: string; /** the exact command the DEVELOPER types, when one exists for this state */ approval?: string }

const APPROVE = (kind: "plan" | "pr" | "revisions") => (team: string): string => `/esspi-ai-dev:coordinator team${team} approve ${kind}`;

const SITUATIONS: Partial<Record<TaskState, (team: string) => Situation>> = {
  INITIALIZING: () => ({ why: "the task has no plan yet", instead: "write the plan in your run folder and the Blueprint spec under blueprint/, then run 'esspi plan-submit'" }),
  ANALYZING: () => ({ why: "the task is still being analysed and has no approved plan", instead: "finish the analysis, write the plan and the Blueprint spec, then run 'esspi plan-submit'" }),
  PLANNING: () => ({ why: "the plan has not been approved yet", instead: "finish the plan (run folder and blueprint/), then run 'esspi plan-submit'" }),
  WAITING_PLAN_APPROVAL: (t) => ({ why: "the plan is waiting for the developer's Plan Approval", instead: "wait; no code is written until the developer approves this exact plan version", approval: APPROVE("plan")(t) }),
  VERIFYING: () => ({ why: "independent verification is running and the verified code is frozen", instead: "record the result with 'esspi verify-record'; if it finds a problem ESSPI routes the task to the repair or revision step, and code may be changed there" }),
  ADVANCED_REVIEW: () => ({ why: "the advanced review is running and the reviewed code is frozen", instead: "record the review with 'esspi verify-record'" }),
  PROPOSING_REVISIONS: () => ({ why: "revisions are being proposed, not yet approved", instead: "write the proposal, then run 'esspi revisions-submit'" }),
  WAITING_REVISION_APPROVAL: (t) => ({ why: "the proposed revisions are waiting for the developer's Revision Approval", instead: "wait; the revisions are applied only after the developer approves exactly what was proposed", approval: APPROVE("revisions")(t) }),
  PREPARING_FINAL_REPORT: () => ({ why: "the verified code is frozen while the final report is prepared", instead: "run 'esspi report-prepare' with the title and body file" }),
  WAITING_PR_CREATION_APPROVAL: (t) => ({ why: "the verified code is frozen: the developer is reviewing exactly this version for PR Creation Approval", instead: "wait; a change after approval requires a new report and a new approval", approval: APPROVE("pr")(t) }),
  COMPLETING: () => ({ why: "Blueprint's /complete is running and only its own bookkeeping may change", instead: "finish /complete, then run 'esspi complete-record'; if /complete refuses, run 'esspi complete-fail' and report it" }),
  PUBLISHING: () => ({ why: "the approved version is being published", instead: "wait for 'esspi publish' to finish" }),
  WAITING_CI: () => ({ why: "the pull request is open and its checks are running; the published code is frozen", instead: "wait for the checks; a failure is routed by ESSPI to the repair or revision step" }),
  WAITING_HUMAN_REVIEW: () => ({ why: "the pull request is waiting for the human reviewer", instead: "wait; requested changes reach you through ESSPI's feedback step" }),
  WAITING_HUMAN_MERGE: () => ({ why: "the pull request is waiting to be merged by a human", instead: "wait for the merge" }),
};

export function situationOf(state: TaskState | string, team: string): Situation {
  const f = SITUATIONS[state as TaskState];
  if (f) return f(team);
  return { why: `edits are not part of the ${state} step`, instead: "run 'esspi status' to see what the task is waiting for" };
}

/** A complete refusal, in the fixed order: what, rule, state, reason, alternative, approval (only when it exists). */
export function refusal(o: { blocked: string; rule: string; state?: string; team?: string; why?: string; instead?: string; approval?: string; noApprovalCommand?: boolean }): string {
  const sit = o.state !== undefined ? situationOf(o.state, o.team ?? "?") : undefined;
  const why = o.why ?? sit?.why;
  const instead = o.instead ?? sit?.instead;
  const approval = o.approval ?? sit?.approval;
  return [
    `Blocked: ${o.blocked} (rule: ${o.rule}).`,
    o.state !== undefined ? `Task state: ${o.state}.` : "",
    why ? `Why: ${why}.` : "",
    instead ? `Instead: ${instead}.` : "",
    approval ? `Approval: the developer types ${approval}.` : o.noApprovalCommand ? "There is no approval command for this; agents may not do it." : "",
  ].filter(Boolean).join(" ");
}
