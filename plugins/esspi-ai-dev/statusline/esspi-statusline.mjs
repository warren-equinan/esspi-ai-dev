#!/usr/bin/env node
// ESSPI AI-Dev live workflow monitor: the Claude Code status line renderer.
//
// Claude Code runs this command (settings.json "statusLine") every refresh interval and on each assistant message, with a JSON document on stdin, and shows
// whatever it prints under the prompt, redrawn in place. This file only READS and FORMATS: it never writes, never runs Git, never touches the network or a
// transcript, and prints nothing outside an ESSPI team's worktree. It has no imports from the engine so it starts fast and cannot break when the engine changes.
//
// Data (written by the engine, see engine/livemon.ts):  <stateDir>/monitor/<taskId>/{stages,agents,activity,tokens}.json, found through the worktree index.
// Terminal: COLUMNS and LINES come from Claude Code. Claude Code shows floor((LINES - 8) / 2) - 1 status rows (measured on 2.1.340, with the mode footer showing), so the layout degrades
// in steps (separators, then folded finished stages, then a compact view) rather than letting the terminal cut it off.
import { readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

export const VERSION = 1;
const stateHome = (env = process.env) => (env.ESSPI_STATE_HOME ? resolve(env.ESSPI_STATE_HOME) : join(homedir(), ".esspi-ai-dev"));
const readJson = (f, fallback) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return fallback; } };

// ---- text safety and measuring -------------------------------------------------------------------------------------------------------------------------
/** Same rule as engine/livemon.ts clean(): nothing from a title, branch or file name may carry an escape sequence into the terminal. */
export function clean(text, max = 80) {
  let s = String(text ?? "");
  s = s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b[@-_]/g, "");
  s = s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}
const ANSI = /\x1b\[[0-9;]*m/g;
const cw = (cp) => (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0x1f300 && cp <= 0x1faff))) ? 2 : 1;
const vlen = (s) => { let n = 0; for (const ch of s.replace(ANSI, "")) n += cw(ch.codePointAt(0)); return n; };
/** Shorten PLAIN text (no colour codes) to `n` columns. */
function fit(s, n) {
  if (n <= 0) return "";
  if (vlen(s) <= n) return s;
  let out = ""; let w = 0;
  for (const ch of s) { const c = cw(ch.codePointAt(0)); if (w + c > n - 1) break; out += ch; w += c; }
  return `${out}…`;
}

// ---- colours -------------------------------------------------------------------------------------------------------------------------------------------
function palette(on) {
  const c = (code) => (on ? `\x1b[${code}m` : "");
  return { r: c(0), b: c(1), green: c("32"), blue: c("38;5;75"), yellow: c("33"), grey: c("90"), red: c("31"), lav: c("38;5;183"), white: c("97") };
}
const SPIN = ["◐", "◓", "◑", "◒"];

// ---- formatting ----------------------------------------------------------------------------------------------------------------------------------------
const two = (n) => String(n).padStart(2, "0");
export function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${two(Math.floor(s / 60))}m ${two(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}
const fmtN = (n) => Math.round(n).toLocaleString("en-US");
const short = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}k` : fmtN(n));

function stageTime(st, now) {
  const base = (st.ms ?? 0) + (st.since ? Math.max(0, now - Date.parse(st.since)) : 0);
  return base;
}

// ---- layout --------------------------------------------------------------------------------------------------------------------------------------------
/**
 * @param view   { stages, agents, activity, tokens, input }  (already read from disk; `input` is Claude Code's stdin JSON)
 * @param opts   { width, height, mode: "detailed"|"compact", now, color }
 * @returns string[]
 */
export function layout(view, opts) {
  if (view.ready) return readyLayout(view.ready, opts);
  const { stages: sf0, activity: act0, tokens, input } = view;
  // Everything read from a file is cleaned again here: the renderer is the last thing before the terminal, so it does not trust the files.
  const sf = { ...sf0, stages: sf0.stages.map((s) => ({ ...s, label: clean(s.label, 40), detail: s.detail === undefined ? undefined : clean(s.detail, 30) })),
    pending: sf0.pending ? { label: clean(sf0.pending.label, 64), cmd: clean(sf0.pending.cmd, 120), reason: sf0.pending.reason ? clean(sf0.pending.reason, 160) : "" } : undefined, final: sf0.final ? { ...sf0.final, text: clean(sf0.final.text, 120) } : undefined };
  const activity = act0 ? { ...act0, text: clean(act0.text, 80) } : act0;
  const P = palette(opts.color !== false);
  const now = opts.now ?? Date.now();
  const width = Math.max(20, Math.min(opts.width || 100, 200));
  const inner = Math.max(16, Math.min(width - 4, 100));
  const rows = Math.max(1, Math.floor(((opts.height || 40) - 8) / 2) - 1);      // measured on Claude Code 2.1.340: 45 lines -> 17 rows, 30 -> 10, 24 -> 7 (the mode footer takes one)
  const over = !!sf.final;
  const wide = inner >= 64;

  // --- pieces
  const live = over ? (sf.final.ok ? `${P.green}✓ ${sf.state === "INTEGRATED" ? "INTEGRATED" : "COMPLETED"}${P.r}` : `${P.red}✗ ${sf.state === "CANCELLED" ? "CANCELLED" : "FAILED"}${P.r}`) : `${P.green}● LIVE${P.r}`;
  const liveW = vlen(live);
  // Collaborative ticket (Beta.14): an additive block read from ticket.json. Without it (every independent team) nothing below changes.
  const tk = view.ticket && view.ticket.v === 1 && Array.isArray(view.ticket.workers) ? view.ticket : null;
  const titleL = tk ? (tk.role === "lead" ? `ESSPI AI-DEV | TICKET ${clean(sf.team, 8)}` : `ESSPI AI-DEV | TEAM ${clean(sf.team, 8)} · ticket ${clean(tk.ticketId, 24)}`) : `ESSPI AI-DEV | TEAM ${clean(sf.team, 8)}`;
  const taskText = clean(sf.title, 160);
  const sep = `${P.grey}${"─".repeat(inner)}${P.r}`;
  const twoCol = (left, leftPlain, right, rightPlain) => {
    if (!rightPlain) return left;
    const gap = Math.max(1, inner - vlen(leftPlain) - vlen(rightPlain));
    return `${left}${" ".repeat(gap)}${right}`;
  };

  const header1 = () => { const t = fit(titleL, Math.max(4, inner - liveW - 1)); return twoCol(`${P.b}${P.lav}${t}${P.r}`, t, live, "x".repeat(liveW)); };
  const headerTask = () => `${P.white}Task: ${fit(taskText, inner - 6)}${P.r}`;
  const headerMerged = () => {
    const room = inner - liveW - 1;
    const left = `${titleL} · ${taskText}`;
    const t = fit(left, room);
    return twoCol(`${P.b}${P.lav}${t}${P.r}`, t, live, "x".repeat(liveW));
  };

  const icon = (s) => {
    switch (s) {
      case "done": return `${P.green}✓${P.r}`;
      case "running": return `${P.blue}${SPIN[Math.floor(now / 2000) % 4]}${P.r}`;
      case "awaiting": return `${P.yellow}●${P.r}`;
      case "failed": return `${P.red}✗${P.r}`;
      case "interrupted": return `${P.red}!${P.r}`;
      case "skipped": return `${P.grey}–${P.r}`;
      default: return `${P.grey}○${P.r}`;                                  // pending, conditional
    }
  };
  const labelColor = (s) => (s === "done" ? P.white : s === "running" ? P.b + P.blue : s === "awaiting" ? P.yellow : s === "failed" || s === "interrupted" ? P.red : P.grey);
  const rightColor = (s) => (s === "running" ? P.blue : s === "awaiting" ? P.yellow : s === "failed" || s === "interrupted" ? P.red : P.grey);
  const rightText = (st) => {
    const timed = st.timed && ["done", "running", "failed", "interrupted"].includes(st.status)
      && !(st.status === "done" && st.detail && stageTime(st, now) < 1000);   // an approval step has no run time: show "Approved"
    let t = timed ? fmtDur(stageTime(st, now)) : st.detail ?? "";
    if (timed && st.detail && st.status !== "done" && st.status !== "running") t = `${st.detail} ${t}`;
    if (timed && wide && st.tokens) t += `  ${short(st.tokens)} tok`;
    return t;
  };
  const stageRow = (st) => {
    const r = rightText(st);
    const room = inner - 2 - (r ? vlen(r) + 2 : 0);
    const label = fit(st.label, Math.max(6, room));
    const left = `${icon(st.status)} ${labelColor(st.status)}${label}${P.r}`;
    return twoCol(left, `x ${label}`, r ? `${rightColor(st.status)}${r}${P.r}` : "", r);
  };
  const foldRow = (n, status, text, tms) => {
    const left = `${status === "done" ? P.green + "✓" : P.grey + "○"}${P.r} ${status === "done" ? P.white : P.grey}${fit(text, inner - 14)}${P.r}`;
    const r = status === "done" && tms > 0 ? fmtDur(tms) : "";
    return twoCol(left, `x ${fit(text, inner - 14)}`, r ? `${P.grey}${r}${P.r}` : "", r);
  };

  // --- ticket pieces (counts and states only; message text never reaches this file)
  const num = (x) => (Number.isFinite(x) ? Math.max(0, Math.floor(x)) : 0);
  const STATUS = { waiting: "waiting for dependencies", "worktree-pending": "setting up", ready: "ready", running: "running", interrupted: "INTERRUPTED", "session-unknown": "session unknown", "launch-requested": "launching", "launch-failed": "launch failed", "not-launched": "no session yet", paused: "paused", "handed-off": "handed off", integrated: "integrated", ended: "ended", reverify: "re-verify after sync" };
  const wIcon = (w) => (w.status === "integrated" ? `${P.green}✓${P.r}` : w.status === "handed-off" ? `${P.yellow}✓${P.r}` : w.status === "running" ? `${P.blue}${SPIN[Math.floor(now / 2000) % 4]}${P.r}` : w.status === "interrupted" || w.status === "launch-failed" ? `${P.red}!${P.r}` : w.status === "waiting" || w.status === "ended" ? `${P.grey}○${P.r}` : `${P.yellow}●${P.r}`);
  const ticketSummary = () => {
    if (!tk) return "";
    const p = tk.progress ?? {};
    const text = `Ticket ${clean(tk.ticketId, 24)} · ${num(p.integrated)}/${num(p.total)} integrated${num(tk.handedOff) ? ` · ${num(tk.handedOff)} handed off` : ""}${tk.role === "worker" ? ` · lead ${clean(tk.lead?.team, 6)} ${clean(tk.lead?.state, 16)}` : ""}`;
    return `${P.lav}${fit(text, inner)}${P.r}`;
  };
  const workerRow = (w) => {
    const dep = w.status === "waiting" ? w.deps.filter((d) => d.state !== "INTEGRATED").map((d) => clean(d.key, 12)).join(",") : "";
    const right = `${STATUS[w.status] ?? clean(w.status, 16)}${dep ? ` (${dep})` : ""}`;
    const rc = w.status === "interrupted" || w.status === "launch-failed" ? P.red : w.status === "integrated" ? P.green : w.status === "running" ? P.blue : P.grey;
    const left = `team ${clean(w.team, 4)} ${clean(w.key, 14)} · ${clean(w.stage, 16)}`;
    const rightFit = fit(right, Math.max(8, inner - 6 - 8));
    const room = Math.max(6, inner - 2 - vlen(rightFit) - 2);
    const l = fit(left, room);
    return twoCol(`${wIcon(w)} ${P.white}${l}${P.r}`, `x ${l}`, `${rc}${rightFit}${P.r}`, rightFit);
  };
  const ticketFull = () => (tk ? [ticketSummary, ...tk.workers.slice(0, 8).map((w) => () => workerRow(w))] : []);
  const badgeOnly = () => { if (!tk) return ""; const p = tk.progress ?? {}; return `T ${num(p.integrated)}/${num(p.total)}`; };

  // --- footer pieces
  const pending = sf.pending;
  // Beta.15: one wording for every developer approval. Compact: AWAITING DEV APPROVAL. Detailed: Awaiting Developer Approval, with the reason. Both name the approval and the exact command.
  const isCompact = opts.mode === "compact" || rows < 5;
  const approvalLine = () => isCompact
    ? `${P.b}${P.yellow}${fit(`AWAITING DEV APPROVAL: ${pending.label} → ${pending.cmd}`, inner)}${P.r}`
    : `${P.yellow}${fit(`Awaiting Developer Approval: ${pending.label}  →  ${pending.cmd}`, inner)}${P.r}`;                    // the command is never cut; the reason has its own line below when there is room
  const activityLine = () => {
    if (over) return `${sf.final.ok ? P.green : P.red}${fit(sf.final.text, inner)}${P.r}`;
    if (pending) return approvalLine();
    if (sf.next) return `${P.yellow}${fit(`Next: ${sf.next}`, inner)}${P.r}`;                    // Beta.17: a worker ESSPI brought up to date must verify again; this is the exact next step
    const stale = activity?.at && now - Date.parse(activity.at) > 10 * 60_000;
    const text = activity?.text && !stale ? activity.text : "Idle";
    return `${P.blue}${fit(`Activity: ${text}`, inner)}${P.r}`;
  };
  const taskTok = tokens?.task ? tokens.task.input + tokens.task.cacheRead + tokens.task.cacheCreate + tokens.task.output : null;
  const sessIn = input?.context_window?.total_input_tokens, sessOut = input?.context_window?.total_output_tokens;
  const sessTok = Number.isFinite(sessIn) && Number.isFinite(sessOut) && sessIn + sessOut > 0 ? sessIn + sessOut : null;   // a session that has not spoken yet has no number to show
  const tokensText = (budget) => {
    if (taskTok === null && sessTok === null) return "Tokens: n/a";
    let t = taskTok === null ? "Tokens: n/a" : `Tokens: ${fmtN(taskTok)}`;
    if (taskTok !== null && budget > 52) { const inn = tokens.task.input + tokens.task.cacheRead + tokens.task.cacheCreate; t += ` (in ${short(inn)} · out ${short(tokens.task.output)})`; }
    if (sessTok !== null && vlen(t) + 18 < budget) t += ` · session ${fmtN(sessTok)}`;
    return t;
  };
  const elapsed = () => `Elapsed: ${fmtDur((sf.endedAt ? Date.parse(sf.endedAt) : now) - Date.parse(sf.createdAt))}`;
  const tokElapsedLine = () => {
    const e = elapsed();
    const t = fit(tokensText(inner - vlen(e) - 2), inner - vlen(e) - 2);
    return twoCol(`${P.lav}${t}${P.r}`, t, `${P.white}${e}${P.r}`, e);
  };
  const branchLine = () => `${P.grey}${fit(`Branch: ${clean(sf.branch, 100)}`, inner)}${P.r}`;
  const oneFooterLine = () => {
    const e = elapsed(); const b = `Branch: ${clean(sf.branch, 100)}`;
    const left = fit(`${tokensText(30)}`, Math.max(10, inner - vlen(e) - vlen(b) - 6));
    const line = `${left} | ${e} | ${b}`;
    return `${P.lav}${fit(line, inner)}${P.r}`;
  };

  // --- compact views
  const current = sf.stages.find((s) => ["running", "awaiting", "interrupted", "failed"].includes(s.status)) ?? sf.stages.find((s) => s.status === "pending") ?? sf.stages[sf.stages.length - 1];
  const SHORT = { setup: "Setup", scout: "Scout", plan: "Plan", planApproval: "Approve", dev: "Dev", verify: "Verify", advanced: "Review", preview: "Preview", prApproval: "PR-OK", blueprint: "Complete", prCreate: "PR", merge: "Merge", complete: "Done", wDelegation: "Delegated", handoff: "Handoff", integration: "Integrate", delegate: "Delegate", parallel: "Parallel", integrate: "Integrate" };
  const ribbon = () => {
    const parts = sf.stages.map((s) => {
      const t = s.timed && s.status === "running" ? ` ${fmtDur(stageTime(s, now))}` : "";
      return `${icon(s.status)}${labelColor(s.status)}${SHORT[s.id] ?? s.label}${t}${P.r}`;
    });
    let out = ""; let w = 0;
    for (const p of parts) { const pw = vlen(p) + 1; if (w + pw > inner) { out += `${P.grey}…${P.r}`; break; } out += `${p} `; w += pw; }
    return out.trimEnd();
  };
  const compact = (n) => {
    if (n <= 1 && pending && !over) return [`${P.b}${P.yellow}${fit(`AWAITING DEV APPROVAL: ${pending.label} → ${pending.cmd}`, inner)}${P.r}`];
    if (n <= 1) {
      const cur = current ? `${current.label}${current.timed && current.status === "running" ? ` ${fmtDur(stageTime(current, now))}` : ""}` : "";
      const e = elapsed();
      const l = fit(`ESSPI ${tk && tk.role === "lead" ? "" : "T"}${clean(sf.team, 4)} ${over ? (sf.final.ok ? "✓" : "✗") : "●"} ${cur} | ${tokensText(0)} | ${e}${tk ? ` | ${badgeOnly()}` : ""}`, inner);
      return [`${P.b}${P.lav}${l}${P.r}`];
    }
    if (n === 2 && pending && !over) return [headerMerged(), approvalLine()];                       // the approval is what the developer must act on: it replaces the stage ribbon on a two-line monitor
    if (tk && n === 2) { const r = ribbon(); const b = badgeOnly(); return [headerMerged(), vlen(r) + vlen(b) + 2 <= inner ? `${r}  ${P.lav}${b}${P.r}` : r]; }
    if (n === 2) return [headerMerged(), ribbon()];
    if (tk) return [headerMerged(), ribbon(), ticketSummary()];
    return [headerMerged(), ribbon(), tokElapsedLineWithActivity()];
  };
  function tokElapsedLineWithActivity() {
    if (pending && !over) return activityLine();
    const act = over ? sf.final.text : (activity?.text && !(activity?.at && now - Date.parse(activity.at) > 600_000) ? activity.text : "Idle");
    const e = elapsed();
    const line = `${fit(`${act} | ${tokensText(30)}`, Math.max(8, inner - vlen(e) - 3))} | ${e}`;
    return `${P.blue}${fit(line, inner)}${P.r}`;
  }

  if (opts.mode === "compact" || rows < 5) return compact(Math.min(rows, 3)).map((l) => l);

  // --- detailed: the richest frame that fits, folding finished stages and then far-off pending ones only when it must
  const reasonLine = pending && pending.reason && !over ? () => `${P.yellow}${fit(`Reason: ${pending.reason}`, inner)}${P.r}` : null;
  // While a developer approval is waiting, a frame that shows its reason is preferred to one that does not, even at the price of folding more finished stages.
  const reasonFrames = reasonLine ? [{ h: [header1, headerTask, () => sep], f: [activityLine, reasonLine, tokElapsedLine, branchLine] }, { h: [header1, headerTask], f: [activityLine, reasonLine, tokElapsedLine, branchLine] }, { h: [headerMerged], f: [activityLine, reasonLine, tokElapsedLine, branchLine] }] : [];
  const frames = [
    { h: [header1, headerTask, () => sep], f: [() => sep, activityLine, tokElapsedLine, branchLine] },
    { h: [header1, headerTask, () => sep], f: [activityLine, tokElapsedLine, branchLine] },
    { h: [header1, headerTask], f: [activityLine, tokElapsedLine, branchLine] },
    { h: [headerMerged], f: [activityLine, tokElapsedLine, branchLine] },
    { h: [headerMerged], f: [activityLine, oneFooterLine] },
  ];
  const st = sf.stages;
  const doneIdx = []; st.forEach((s, i) => { if (s.status === "done" || s.status === "skipped") doneIdx.push(i); });
  const lead = (() => { let k = 0; while (k < st.length && (st[k].status === "done" || st[k].status === "skipped")) k++; return k; })();
  const tailStart = (() => { let i = st.length; while (i > 0 && (st[i - 1].status === "pending" || st[i - 1].status === "conditional")) i--; return i; })();
  const tailCount = st.length - Math.max(tailStart, lead + 1);
  const build = (foldHead, foldTail) => {
    const out = [];
    if (foldHead >= 2) {
      const group = st.slice(0, foldHead);
      const doneN = group.filter((s) => s.status === "done").length;
      const total = group.reduce((a, s) => a + (s.status === "done" && s.timed ? stageTime(s, now) : 0), 0);
      out.push(() => foldRow(group.length, "done", `${doneN} earlier stage${doneN === 1 ? "" : "s"} complete`, total));
      st.slice(foldHead).forEach((s, i) => { void i; out.push(() => stageRow(s)); });
    } else st.forEach((s) => out.push(() => stageRow(s)));
    if (foldTail >= 2) {
      const keep = out.length - foldTail;
      const rest = st.slice(st.length - foldTail);
      out.splice(keep, foldTail, () => foldRow(foldTail, "pending", `${foldTail} more stages pending (${rest.map((s) => (SHORT[s.id] ?? s.label)).join(", ")})`, 0));
    }
    return out;
  };
  // A ticket member keeps its ticket lines in preference to unfolded stages: the full block, then its one-line summary, then (only when nothing else fits) none.
  const tlOptions = tk ? [ticketFull(), [ticketSummary], []] : [[]];
  for (const frameSet of reasonFrames.length ? [reasonFrames, frames] : [frames]) for (const tl of tlOptions) {
    for (let foldTail = 0; foldTail <= Math.max(0, tailCount); foldTail += foldTail === 0 ? Math.max(2, 1) : 1) {
      if (foldTail === 1) continue;
      for (let foldHead = 0; foldHead <= lead; foldHead++) {
        if (foldHead === 1) continue;
        const body = build(foldHead, foldTail);
        for (const fr of frameSet) {
          if (fr.h.length + body.length + tl.length + fr.f.length <= rows) return [...fr.h.map((x) => x()), ...body.map((x) => x()), ...tl.map((x) => x()), ...fr.f.map((x) => x())];
        }
      }
    }
  }
  return compact(Math.min(rows, 3));
}

/**
 * READY FOR NEXT TASK (Beta.17): what a ticket lead's session shows once its ticket's monitor was retired (or its final summary window has passed). Nothing is running and nothing is waiting:
 * the next ticket's monitor appears here by itself as soon as that ticket begins.
 */
function readyLayout(r, opts) {
  const P = palette(opts.color !== false);
  const width = Math.max(20, Math.min(opts.width || 100, 200));
  const inner = Math.max(16, Math.min(width - 4, 100));
  const rows = Math.max(1, Math.floor(((opts.height || 40) - 8) / 2) - 1);
  const head = `ESSPI AI-DEV | TICKET ${clean(r.team, 8)}`;
  const state = `${P.green}● READY FOR NEXT TASK${P.r}`;
  if (opts.mode === "compact" || rows < 3) return [`${P.b}${P.lav}${fit(`ESSPI ${clean(r.team, 8)} ● READY FOR NEXT TASK`, inner)}${P.r}`];
  const lines = [`${P.b}${P.lav}${fit(head, Math.max(4, inner - 24))}${P.r}  ${state}`];
  if (r.title) lines.push(`${P.grey}${fit(`Previous task completed: ${clean(r.title, 100)}`, inner)}${P.r}`);
  if (rows >= 3 && r.title) lines.push(`${P.grey}${fit("History, reports and metrics are kept. Start the next ticket here; its monitor appears by itself.", inner)}${P.r}`);
  return lines.slice(0, Math.max(1, rows));
}

// ---- lookup (files only) -------------------------------------------------------------------------------------------------------------------------------
function findView(cwd, home) {
  const idx = readJson(join(home, "monitor-index.json"), null);
  if (!idx) return null;
  let real = cwd; try { real = realpathSync(cwd); } catch { /* keep as given */ }
  let best = null;
  for (const [wt, v] of Object.entries(idx)) {
    let w = wt; try { w = realpathSync(wt); } catch { /* the worktree may be gone */ }
    if ((real === w || real.startsWith(w.endsWith(sep) ? w : w + sep)) && (!best || w.length > best.w.length)) best = { w, v };
  }
  return best ? { ...best.v, worktree: best.w } : null;
}

/** The lead session's NEXT ticket: the newest entry of the same repository state and the same lead slot that began after the previous ticket ended (Beta.17). Index and view files only. */
function successorOf(hit, home, after) {
  const idx = readJson(join(home, "monitor-index.json"), null); if (!idx) return null;
  let best = null;
  for (const v of Object.values(idx)) {
    if (!v || v.ready || v.stateDir !== hit.stateDir || !v.team || v.team !== hit.team || v.taskId === hit.taskId) continue;
    if (!(Date.parse(v.at) > after)) continue;
    if (!best || Date.parse(v.at) > Date.parse(best.at)) best = v;
  }
  return best;
}

export function readView(input, env = process.env, now = Date.now()) {
  const home = stateHome(env);
  const cwd = input?.workspace?.current_dir ?? input?.cwd;
  if (!cwd) return null;
  let hit = findView(cwd, home);
  if (!hit) return null;
  let stages = null; let dir;
  const load = (h) => { dir = join(h.stateDir, "monitor", h.taskId); const st = readJson(join(dir, "stages.json"), null); return st && Array.isArray(st.stages) ? st : null; };
  // A retired view, or a final summary whose window has passed: this session is READY FOR NEXT TASK - unless its next ticket has already begun, whose monitor is then shown.
  const lapsed = (st) => !!(st?.final?.until && now >= Date.parse(st.final.until));
  if (hit.ready) stages = null; else stages = load(hit);
  if (hit.ready || lapsed(stages)) {
    if (!/^T\d+$/.test(String(hit.team ?? stages?.team ?? ""))) return null;                  // only a ticket lead's session has a "next task"; a retired worker's session shows nothing (and is never pointed at a later task of the same team number)
    const after = hit.ready ? Date.parse(hit.ready.endedAt) : Date.parse(stages.endedAt ?? stages.createdAt);
    const next = hit.team ? successorOf(hit, home, after) : null;
    if (next) { const st = load(next); if (st) { hit = next; stages = st; } else return { ready: { team: clean(hit.team ?? "", 8), title: clean(hit.ready?.title ?? stages?.title ?? "", 120) }, input, home }; }
    else return { ready: { team: clean(hit.team ?? stages?.team ?? "", 8), title: clean(hit.ready?.title ?? stages?.title ?? "", 120) }, input, home };
  }
  if (!stages) return null;
  return { stages, activity: readJson(join(dir, "activity.json"), null), tokens: readJson(join(dir, "tokens.json"), null), ticket: readJson(join(dir, "ticket.json"), null), input, home };
}

/** Everything the status line prints for this stdin document. Pure apart from reading files; returns "" when this session is not an ESSPI team's. */
export function render(raw, env = process.env, now = Date.now()) {
  let input = {}; try { input = JSON.parse(raw || "{}"); } catch { /* an empty or odd document: nothing to show */ }
  const home = stateHome(env);
  const install = readJson(join(home, "statusline.json"), {});
  let chained = "";
  if (install?.chain && typeof install.chain === "string") {
    const r = spawnSync("sh", ["-c", install.chain], { input: raw, encoding: "utf8", timeout: 1500, env });
    chained = (r.stdout ?? "").replace(/\s+$/, "");
  }
  let block = "";
  try {
    if (install?.enabled !== false) {
      const view = readView(input, env, now);
      if (view) {
        const mode = install?.mode === "compact" ? "compact" : "detailed";
        const width = Number(env.COLUMNS) || 100, height = Number(env.LINES) || 40;
        block = layout(view, { width, height, mode, now, color: !env.NO_COLOR }).join("\n");
      }
    }
  } catch { block = ""; }                                                  // a rendering problem must never show up as noise in the terminal
  return [chained, block].filter(Boolean).join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let raw = ""; try { raw = readFileSync(0, "utf8"); } catch { /* no stdin */ }
  const out = render(raw);
  if (out) process.stdout.write(`${out}\n`);
}
