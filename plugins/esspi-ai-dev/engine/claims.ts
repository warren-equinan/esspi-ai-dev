// Developer messages that wait for their proof (Beta.16).
//
// THE ORDER OF EVENTS THIS IS BUILT FOR. Claude Code runs the UserPromptSubmit hook BEFORE it writes the typed message into the session's transcript: the entry is stamped 10-30 ms after the
// hook returns, and a brand-new session's transcript file does not exist while the first hook runs (seen in real Beta.15 sessions: every first attempt was refused, and a retyped identical
// message only "worked" because it matched the PREVIOUS entry). Waiting inside the hook can never succeed, so the hook only records a CLAIM and the proof is looked for later.
//
// WHAT A CLAIM IS. "A message with this text, in this session, was submitted at this moment, for this task and this version of what it decides". It carries NO authority: it is not an
// approval, and it grants nothing. It is signed (a record edited by hand is refused), expires after two minutes, and is bound when it is made to the exact task, operation and approval hash
// the developer was looking at.
//
// WHEN IT BECOMES AN APPROVAL. Only in `settleClaims`, which runs whenever ESSPI next runs (every `esspi` command, the next prompt, a session start, `esspi settle`, the background watcher). It
// needs, all at once: (1) Claude Code's own transcript of THAT session, in a folder ESSPI trusts, owned by this user and not writable by others; (2) an entry in it marked by Claude Code as typed
// by a person (origin.kind = "human"; a peer message, a sub-agent hand-back, a notification or a tool result never counts), with exactly the claimed text; (3) that entry stamped at or just
// after the claim (an older identical message is never accepted); (4) that entry not used before. The entry is then used up and the claim moved to "settling" in ONE locked write, so two
// processes settling at the same moment cannot both apply it; only the process that won applies the decision, and it applies it against the bound task and hash (a plan or report that changed
// since is refused as stale, nothing is approved). Anything that fails closes: the claim expires or fails with the reason, and the developer types the message again.
//
// WHAT THIS DOES NOT DO. Same limit as Beta.14 (see provenance.ts): code that runs as the same operating-system user can still write a transcript or edit ESSPI's files; this protects against an
// AI session's tool calls and other sessions' messages, not against arbitrary local code.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { signText, verifyText } from "./approval.ts";
import { sleepSync } from "./fsx.ts";
import { CLAIM_TTL_MS, findProof, readEntries, transcriptRef, type Evidence } from "./provenance.ts";
import type { Store } from "./state.ts";
import type { Claim, State } from "./types.ts";
import { newId, now } from "./util.ts";

const MAX_CLAIMS = 40;
const LEDGER_MAX = 400;
const SETTLING_STALE_MS = 60_000;
const SHOW_PROBLEM_MS = 15 * 60_000;
/** Claude Code writes a typed message within milliseconds of the hook. A claim older than this that still has no proof is not worth waiting for (it is looked at once per command until it expires), so a stray claim can never stall every command. */
const YOUNG_MS = 8_000;

export const refusalText = (why: string): string => `[esspi] NOTHING WAS RECORDED: ESSPI could not prove that you typed this message in a Claude Code session (${why}). If you did type it, send it again; if you did not, it was refused on purpose. Do not proceed as if it were approved.`;
export const receivedText = "[esspi] YOUR MESSAGE WAS RECEIVED BUT IS NOT VERIFIED YET, so NOTHING IS APPROVED OR RECORDED yet. Claude Code writes your typed message into the session transcript just after this hook returns, and ESSPI records a decision only after it has seen that entry. Run `esspi settle` now: it confirms the message (a moment) and prints the decision and what to do next. If it says the message could not be verified, tell the developer exactly what it says. Do not proceed as if it were approved.";

const payload = (c: Omit<Claim, "sig" | "state" | "settledAt" | "why" | "result" | "delivered" | "proof" | "recoveries">): string =>
  JSON.stringify([c.id, c.session, c.transcript, c.cwd, createHash("sha256").update(c.prompt).digest("hex"), c.at, c.expiresAt, c.offset, c.bind]);

/** What applies a proven claim (registered by hooks.ts, which owns the recording step). `ok` false = the decision itself was refused (stale, not waiting ...). */
export type ClaimApplier = (c: Claim, evidence: Evidence) => { ok: boolean; text: string };
let applier: ClaimApplier | null = null;
export const setClaimApplier = (f: ClaimApplier | null): void => { applier = f; };
export const claimApplierReady = (): boolean => applier !== null;

/** Record a claim. `at` is when the hook started handling the message. Never grants anything. */
export function createClaim(store: Store, a: { session: string; transcript: string; cwd: string; prompt: string; offset: number; bind: Claim["bind"]; at?: string }): Claim {
  const at = a.at ?? now();
  const base = { id: newId("C"), v: 1 as const, session: a.session, transcript: a.transcript, cwd: a.cwd, prompt: a.prompt, at, expiresAt: new Date(Date.parse(at) + CLAIM_TTL_MS).toISOString(), offset: a.offset, bind: a.bind };
  const claim: Claim = { ...base, state: "pending", sig: signText(store, payload(base)) };
  store.mutate((s) => {
    const cutoff = Date.now() - 24 * 3600_000;
    s.claims = [...(s.claims ?? []).filter((c) => c.state === "pending" || c.state === "settling" || Date.parse(c.settledAt ?? c.at) > cutoff), claim].slice(-MAX_CLAIMS);
    store.event("claim-created", { claim: claim.id.slice(0, 10), session: a.session.slice(0, 8), kind: a.bind.kind });
  });
  return claim;
}

export interface SettleReport { notes: string[]; pending: number }

function finish(store: Store, id: string, state: Claim["state"], why: string, text: string, deliver: boolean): string {
  store.mutate((s) => {
    const c = s.claims?.find((x) => x.id === id); if (!c || (c.state !== "pending" && c.state !== "settling")) return;
    c.state = state; c.settledAt = now(); c.why = why.slice(0, 240); c.result = text.slice(0, 4000); c.delivered = deliver;
    store.event(state === "expired" ? "claim-expired" : "claim-failed", { claim: id.slice(0, 10), why: why.slice(0, 200) });
  });
  return text;
}

/**
 * Look for the proof of every waiting claim and apply those that are proven. `waitMs`: how long to keep looking (the message is normally there within milliseconds; a command waits a few
 * seconds, a hook does not wait). `deliver: false` = a silent caller (the watcher): results stay for the next command to print. Returns what to tell the developer and the agent.
 */
export function settleClaims(store: Store, o: { waitMs?: number; messagingPossible?: boolean; deliver?: boolean; /** The clock for expiry (tests). */ nowMs?: number } = {}): SettleReport {
  const clock = (): number => o.nowMs ?? Date.now();
  const notes: string[] = []; const deliver = o.deliver !== false;
  if (!applier || !existsSync(store.stateFile)) return { notes, pending: 0 };
  const deadline = Date.now() + Math.max(0, o.waitMs ?? 0);
  const waiting = (s: State): Claim[] => (s.claims ?? []).filter((c) => c.state === "pending" || c.state === "settling");
  let lastWhy = new Map<string, string>();
  for (;;) {
    const s = store.read();
    const live = waiting(s).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));      // the newest claim first: it is the one the developer's latest message belongs to; an older stray claim cannot take its message
    if (!live.length) break;
    const used = new Set((s.promptLedger ?? []).map((x) => x.k));
    const matches = new Map<string, Array<{ c: Claim; ev: Evidence }>>();                // proven claims, grouped by the transcript entry that proves them
    for (const c of live) {
      if (c.state === "settling") {                                                       // another process proved it and is applying it right now; one that stopped is taken over
        if (clock() - Date.parse(c.settledAt ?? c.at) > SETTLING_STALE_MS) { const n = recover(store, c, deliver, clock()); if (n) notes.push(n); }
        continue;
      }
      const j = judge(store, c, used, o);
      if (j.kind === "match") { const k = `${j.evidence.session}:${j.evidence.prompt}`; matches.set(k, [...(matches.get(k) ?? []), { c, ev: j.evidence }]); }
      else if (j.kind === "refuse") {
        const n = finish(store, c.id, "failed", j.why, refusalText(j.why), deliver); if (deliver) notes.push(n);
      } else if ((j.kind === "none" && j.used) || sibling(s, c)) {                         // a duplicate (a second copy of the hook) of a message already handled: it grants nothing and says nothing
        finish(store, c.id, "failed", "a duplicate of a message that was already handled", "", true);
      } else if (clock() > Date.parse(c.expiresAt)) {
        const n = finish(store, c.id, "expired", j.why, refusalText(`${j.why}; ESSPI waited ${Math.round(CLAIM_TTL_MS / 1000)} seconds`), deliver); if (deliver) notes.push(n);
      } else lastWhy.set(c.id, j.why);
    }
    // ONE typed message can settle ONE claim. Two claims proven by the same entry are either copies of one request (the same task, operation and version: the newest is applied, the others end
    // silently) or requests for different things (another team, ticket or version): which one the developer meant cannot be known, so the message is used up and NEITHER is applied.
    for (const group of matches.values()) {
      const [first, ...rest] = group;                                                    // newest claim first (the list is sorted)
      const kinds = new Set(group.map((m) => JSON.stringify(m.c.bind)));
      if (kinds.size > 1) { const n = commitAmbiguous(store, group.map((m) => m.c), first!.ev, deliver); notes.push(...n); continue; }
      const n = commit(store, first!.c, first!.ev, deliver); if (n) notes.push(n);
      for (const m of rest) finish(store, m.c.id, "failed", "a duplicate of a message that was already handled", "", true);
    }
    const left = waiting(store.read());
    const worthWaiting = left.some((c) => c.state === "settling" || clock() - Date.parse(c.at) < YOUNG_MS);
    if (!left.length || !worthWaiting || Date.now() >= deadline) break;
    sleepSync(100);
  }
  // what is still waiting says why (shown by the live monitor and `esspi status`); written only when it changed
  const still = waiting(store.read());
  if (still.length && lastWhy.size) store.mutate((s) => { for (const c of s.claims ?? []) { const w = lastWhy.get(c.id); if (w && c.state === "pending" && c.why !== w) c.why = w; } });
  // results another process settled (the watcher, a hook) that nobody has shown yet
  if (deliver) {
    const undelivered = (store.read().claims ?? []).filter((c) => c.result && c.delivered === false);
    if (undelivered.length) {
      store.mutate((s) => { for (const c of s.claims ?? []) if (undelivered.some((u) => u.id === c.id)) c.delivered = true; });
      notes.push(...undelivered.map((c) => c.result!));
    }
  }
  return { notes, pending: waiting(store.read()).length };
}

/** Another claim for the same text, in the same session, made within a split second of this one (two copies of one hook start together; a message typed again is seconds later) and already decided: this one is its duplicate. */
function sibling(s: State, c: Claim): boolean {
  return (s.claims ?? []).some((x) => x.id !== c.id && x.session === c.session && x.prompt === c.prompt && Math.abs(Date.parse(x.at) - Date.parse(c.at)) < 800 && (x.state === "applied" || x.state === "refused"));
}
type Judged = ReturnType<typeof findProof>;
/** Is the claim's signed record exactly as the hook made it? (The fields that change while it is settled are not part of the signature.) */
function intact(store: Store, c: Claim): boolean {
  const { sig, state, settledAt, why, result, delivered, proof, recoveries, ...base } = c; void state; void settledAt; void why; void result; void delivered; void proof; void recoveries;
  return verifyText(store, payload(base), sig);
}
function judge(store: Store, c: Claim, used: ReadonlySet<string>, o: { messagingPossible?: boolean }): Judged {
  if (!intact(store, c)) return { kind: "refuse", why: "the record of this request was altered" };
  const t = transcriptRef(c.session, c.transcript, { allowMissing: true });
  if (typeof t === "string") return { kind: "refuse", why: t };
  if (!t.exists) return { kind: "none", why: "the session's transcript file has not been created yet" };
  let entries; try { entries = readEntries(t.file); } catch { return { kind: "none", why: "the session's transcript could not be read" }; }
  return findProof(c, t.file, entries, used, o);
}

/** Use the proof up and mark the claim, in ONE locked write; only the winner applies the decision. Returns the text to show, or null when this process did not win. */
function commit(store: Store, c: Claim, ev: Evidence, deliver: boolean): string | null {
  const k = `${ev.session}:${ev.prompt}`;
  const won = store.mutate((s) => {
    const cur = s.claims?.find((x) => x.id === c.id);
    if (!cur || cur.state !== "pending") return false;                                    // another process took it
    const l = s.promptLedger ?? [];
    if (l.some((x) => x.k === k)) { cur.state = "failed"; cur.settledAt = now(); cur.why = "that message was already used"; cur.result = refusalText("that message was already used for another request; a message is applied one time"); cur.delivered = false; return false; }
    s.promptLedger = [...l, { k, at: now(), outcome: "used" }].slice(-LEDGER_MAX);       // used up BEFORE anything is decided: a refused decision still uses the message up
    cur.state = "settling"; cur.settledAt = now(); cur.proof = ev.prompt;
    return true;
  });
  if (!won) return null;
  let res: { ok: boolean; text: string };
  try { res = applier!(c, ev); } catch (e) { res = { ok: false, text: `[esspi] Your request was NOT recorded (failing closed): ${(e as Error).message}` }; }
  store.mutate((s) => {
    const cur = s.claims?.find((x) => x.id === c.id); if (!cur) return;
    cur.state = res.ok ? "applied" : "refused"; cur.settledAt = now(); cur.result = res.text.slice(0, 4000); cur.delivered = deliver; cur.why = res.ok ? undefined : res.text.replace(/^\[esspi\]\s*/, "").slice(0, 240);
  });
  store.event("claim-settled", { claim: c.id.slice(0, 10), session: ev.session.slice(0, 8), prompt: ev.prompt.slice(0, 8), ok: res.ok });
  return res.text;
}

/** The same typed message proves claims that ask for different things: it is used up and none of them is applied. */
function commitAmbiguous(store: Store, claims: Claim[], ev: Evidence, deliver: boolean): string[] {
  const k = `${ev.session}:${ev.prompt}`;
  const why = "the same message matches requests for different teams, tickets or versions, so ESSPI cannot tell which one you meant";
  const text = refusalText(`${why}; nothing was approved. Check the current state with \`esspi status\` and type the approval again`);
  const ids = new Set(claims.map((c) => c.id));
  const failed = store.mutate((s) => {
    const l = s.promptLedger ?? [];
    if (!l.some((x) => x.k === k)) s.promptLedger = [...l, { k, at: now(), outcome: "ambiguous" }].slice(-LEDGER_MAX);
    let n = 0;
    for (const c of s.claims ?? []) if (ids.has(c.id) && c.state === "pending") { c.state = "failed"; c.settledAt = now(); c.why = why; c.result = ""; c.delivered = true; n++; }
    return n;
  });
  if (!failed) return [];
  store.mutate((s) => { const c = s.claims?.find((x) => ids.has(x.id) && x.state === "failed" && x.why === why); if (c) { c.result = text; c.delivered = deliver; } });     // the developer is told once, on the first claim
  store.event("claim-ambiguous", { claims: claims.length, session: ev.session.slice(0, 8) });
  return deliver ? [text] : [];
}

/**
 * A settlement that stopped half way (the process died after using the message up and before it recorded the outcome). Never leaves the claim stuck and never applies twice:
 * (1) if the decision/request is already on record under this very message it is marked applied, nothing is applied again; (2) otherwise ONE process takes it over (a compare-and-set on
 * the claim) and applies it, because the message was proven and used and nothing was recorded; (3) a claim already taken over twice fails closed.
 */
function recover(store: Store, c: Claim, deliver: boolean, nowMs: number): string | null {
  const ev: Evidence | null = c.proof ? { session: c.session, prompt: c.proof, transcript: c.transcript } : null;
  const stamp = new Date(nowMs).toISOString();
  const taken = store.mutate((s) => {
    const cur = s.claims?.find((x) => x.id === c.id);
    if (!cur || cur.state !== "settling" || nowMs - Date.parse(cur.settledAt ?? cur.at) <= SETTLING_STALE_MS) return "no";    // another process took it over, or finished it, first
    if (!ev || (cur.recoveries ?? 0) >= 2 || !intact(store, cur) || !(s.promptLedger ?? []).some((x) => x.k === `${ev.session}:${ev.prompt}`)) return "give-up";       // only a record ESSPI made, whose message was really used up, is ever re-applied
    const there = (s.approvals ?? []).some((a) => a.via?.session === ev.session && a.via.prompt === ev.prompt) || (s.authorizations ?? []).some((a) => a.via?.session === ev.session && a.via.prompt === ev.prompt);
    if (there) { cur.state = "applied"; cur.settledAt = stamp; cur.why = undefined; cur.result = `[esspi] Your message was recorded (an earlier attempt finished it before stopping).`; cur.delivered = deliver; return "recorded"; }
    cur.recoveries = (cur.recoveries ?? 0) + 1; cur.settledAt = stamp;                     // the claim stays "settling": the next process to see it stale takes it over only after the same interval
    return "apply";
  });
  if (taken === "no") return null;
  if (taken === "give-up") { const t = refusalText("an earlier attempt to apply this message was interrupted and could not be completed"); return finish(store, c.id, "failed", "an earlier attempt to apply this message was interrupted", t, deliver); }
  if (taken === "recorded") { store.event("claim-recovered", { claim: c.id.slice(0, 10), how: "already-recorded" }); return deliver ? "[esspi] Your message was recorded." : null; }
  let res: { ok: boolean; text: string };
  try { res = applier!(c, ev!); } catch (e) { res = { ok: false, text: `[esspi] Your request was NOT recorded (failing closed): ${(e as Error).message}` }; }
  store.mutate((s) => {
    const cur = s.claims?.find((x) => x.id === c.id); if (!cur || cur.state !== "settling") return;
    cur.state = res.ok ? "applied" : "refused"; cur.settledAt = now(); cur.result = res.text.slice(0, 4000); cur.delivered = deliver; cur.why = res.ok ? undefined : res.text.replace(/^\[esspi\]\s*/, "").slice(0, 240);
  });
  store.event("claim-recovered", { claim: c.id.slice(0, 10), how: "re-applied", ok: res.ok });
  return res.text;
}

// ---- views (live monitor, `esspi status`, diagnostics) ------------------------------------------------------------------------------------------------
const boundTask = (c: Claim): string | undefined => c.bind.taskId;

/** What the developer should see next to a task that is awaiting their approval: a message being verified, or why the last one was not. Pure. */
export function claimNotice(s: State, taskId: string, nowMs = Date.now()): { verifying: boolean; problem?: string } {
  const mine = (s.claims ?? []).filter((c) => boundTask(c) === taskId).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (mine.some((c) => (c.state === "pending" || c.state === "settling") && Date.parse(c.expiresAt) > nowMs)) return { verifying: true };
  const last = mine[0];
  if (last && (last.state === "expired" || last.state === "failed" || last.state === "refused") && nowMs - Date.parse(last.settledAt ?? last.at) < SHOW_PROBLEM_MS) return { verifying: false, problem: (last.why ?? "it could not be verified").slice(0, 160) };
  return { verifying: false };
}

/** Plain lines for `esspi provenance-check`: every recent claim and why it stands where it does. */
export function claimsReport(s: State): string[] {
  const cs = (s.claims ?? []).slice(-8);
  if (!cs.length) return ["No developer message has been submitted for verification in this repository yet."];
  return cs.map((c) => `${c.at}  ${c.state.toUpperCase().padEnd(8)} session ${c.session.slice(0, 8)}  ${c.bind.kind === "decision" ? `team ${c.bind.team} ${c.bind.type} (version ${c.bind.hash.slice(0, 8)})` : `${c.bind.action} ${c.bind.scope}`}${c.why ? `  — ${c.why}` : ""}`);
}
