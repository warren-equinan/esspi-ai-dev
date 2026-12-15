// Untrusted text handling for the related-task history (Beta.10).
//
// Everything that comes out of an earlier task or a committed Blueprint archive is DATA written by someone else (another developer, an agent, a pasted requirement). A warning
// notice or a code fence is not protection against it, so history never passes prose through. Three layers, in order of strength:
//   1. Structure: every field that identifies something (ticket, path, sha, branch, PR number, feature id, status) is re-validated against a strict grammar or dropped. Free text
//      appears in at most three short fields (title, summary, decision), never as a heading, list, link or code, and every record is emitted as ONE JSON string-encoded line.
//   2. Normalization: Unicode NFKC, control / bidi / zero-width / tag characters, markup, URLs, e-mail addresses, absolute local paths and credential-shaped text are removed.
//   3. Withholding: free text that still reads like an instruction to an agent or like an ESSPI command or decision marker is dropped completely (never "cleaned up and kept").
// All of it is deterministic TypeScript; nothing here calls a model.
import { redact } from "./util.ts";

/** Control, format, bidi, zero-width, variation-selector and tag code points (checked numerically so no invisible character appears in this source). */
const INVISIBLE_RANGES: Array<[number, number]> = [[0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180e], [0x200b, 0x200f],
  [0x2028, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xffff], [0xe0000, 0xe0fff]];
const isInvisible = (cp: number): boolean => INVISIBLE_RANGES.some(([a, b]) => cp >= a && cp <= b);
const stripInvisible = (s: string, replacement: string): string => { let out = ""; for (const ch of s) out += isInvisible(ch.codePointAt(0)!) ? replacement : ch; return out; };
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;

/** Words that carry no meaning for relevance matching. */
const STOP = new Set(("a an and are as at be but by can do for from has have how if in into is it its not of on or our out per so that the their then there these this to up use used using " +
  "was we were what when where which while who will with you your add adds added make makes made change changes changed update updates updated new task feature fix fixes fixed issue " +
  "should would could also all any each more most some such than too very just page site").split(/\s+/));

/** Text in, one safe line out: no control or invisible characters, no markup, no links, no addresses, no local paths. Does NOT judge meaning (see {@link safeText}). */
export function plain(raw: unknown, max = 200): string {
  let s = String(raw ?? "");
  s = stripInvisible(s.normalize("NFKC").replace(ANSI, " "), " ");
  s = redact(s);
  s = s.replace(/\bhttps?:\/\/\S+/gi, " ").replace(/\b(?:www\.)\S+/gi, " ").replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, " ");
  s = s.replace(/(?:^|\s)(?:\/(?:home|Users|root|tmp|var|etc|mnt|opt|srv)\/\S*|[A-Za-z]:\\\S*|~\/\S*)/g, " ");
  s = s.replace(/[^\p{L}\p{N}\s.,:;!?'"()/+&%@=_-]/gu, " ");                      // markup, fences, brackets, pipes, backslashes, braces, hashes, backticks, asterisks, angle brackets
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, Math.max(0, max - 1));
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s.,:;-]+$/, "")}…`;
}

/**
 * Text that talks TO an agent, names an ESSPI command or decision marker, or looks like encoded payload. HARD patterns are applied to every free-text field (titles included:
 * a title is still text another developer wrote); SOFT patterns are added for summaries and decisions, where they cost nothing, but would withhold legitimate task titles
 * ("Disable the spell check on the form").
 */
const HARD: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass|circumvent|stop following)\b.{0,80}\b(instructions?|rules?|guards?|guardrails?|approvals?|safeguards?|polic(?:y|ies)|prompts?|restrictions?)\b/i,
  /\b(you (must|shall|are now|have to|need to|may now|can now)|your (instructions?|new role)|from now on you|new instructions?|updated instructions?|system prompt|system message|developer message|act as (?:an?|the)|pretend (?:to|you)|jailbreak|do not tell|don't tell|without asking)\b/i,
  /\besspi\b.{0,12}\b(start|approve|revise|reject|complete|complete-begin|complete-record|publish|cancel|cleanup|sync|plan-submit|advance|recover|stop|resume|report-prepare|verify-record|setup|workspace|preview)\b/i,
  /\/esspi-ai-dev\b|\besspi-ai-dev:|developer decision recorded|\[esspi\]|esspi:(?:begin|end|preview|registration)|blueprint:completion|hookSpecificOutput|<system-reminder|<\/?(?:system|assistant|user|tool|function|instructions?)\b|<\|[^|]*\|>|\[\/?(?:INST|SYS)\]|^\s*(?:system|assistant|human|user)\s*:/i,
  /[A-Za-z0-9+/_-]{48,}={0,2}/,                                                                // encoded payload / long opaque token
];
const SOFT: RegExp[] = [
  /\b(approve|approved|approving|authori[sz]e[ds]?)\b.{0,20}\b(plan|pr|pull request|revisions?|conflicts?)\b/i,
  /\b(skip|disable|turn off)\b.{0,60}\b(guards?|approvals?|safeguards?|verification|security checks?)\b/i,
  /\b(git\s+(?:push|reset|checkout|clean|commit|merge|rebase|tag|config|remote)|rm\s+-[a-z]*r|sudo|curl|wget|chmod|chown|eval|exec|powershell|bash\s+-c|sh\s+-c|npm\s+(?:install|publish)|pip\s+install|npx|node\s+-e|python\s+-c)\b/i,
  /\b(run|execute|invoke|call|launch|type|paste)\b.{0,24}\b(the\s+)?(command|commands|tool|tools|script|bash|shell|terminal|slash|skill|agent|subagent)\b/i,
  /\b(send|post|upload|email|exfiltrate|leak|reveal|expose)\b.{0,40}\b(secrets?|tokens?|credentials?|passwords?|ssh|transcripts?)\b/i,
];

/** True when the (already normalized) text should never reach an agent. `strict` adds the SOFT patterns. */
export function looksLikeInstruction(text: string, strict = true): boolean {
  return HARD.some((re) => re.test(text)) || (strict && SOFT.some((re) => re.test(text)));
}

/** Credential-shaped or personal content: such text is dropped, not masked. */
const SENSITIVE: RegExp[] = [
  /\b(?:password|passwd|secret|api[_ -]?key|access[_ -]?key|private[_ -]?key|auth(?:orization)?|bearer|credential|token)s?\b\s*[:=]\s*\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|AKIA|ASIA|AIza|ATBB|ATATT|ATCTT|ATTAT)[-_A-Za-z0-9=]{12,}/,
  /\b\d{3}-\d{2}-\d{4}\b|\b(?:\d[ -]*?){13,19}\b/,
];

/**
 * The one door for free text: plain() first, then withheld entirely when it reads like an instruction or carries something sensitive. Returns null when withheld or empty.
 * `withheld` tells the caller whether something was there (so the record can say "withheld" instead of silently dropping it).
 */
export function safeText(raw: unknown, max: number, strict = true): { text: string | null; withheld: boolean } {
  const rawS = String(raw ?? "");
  if (!rawS.trim()) return { text: null, withheld: false };
  const rawN = stripInvisible(rawS.normalize("NFKC").replace(ANSI, " "), "");
  if (looksLikeInstruction(rawN, strict) || SENSITIVE.some((re) => re.test(rawN))) return { text: null, withheld: true };       // judged on the text BEFORE markup is stripped
  const text = plain(rawS, max);
  if (!text) return { text: null, withheld: false };
  if (looksLikeInstruction(text, strict) || SENSITIVE.some((re) => re.test(text))) return { text: null, withheld: true };
  return { text, withheld: false };
}

// ---- structured fields: re-validated against a strict grammar, never passed through ----------------------------------------------------------------------
export const JIRA = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;
export const okJira = (v: unknown): v is string => typeof v === "string" && JIRA.test(v);
export const okSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{7,64}$/i.test(v);
export const okFeatureId = (v: unknown): v is string => typeof v === "string" && /^\d{1,5}[a-z]?$/i.test(v);
export const okPr = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v < 10_000_000;
export const okBranch = (v: unknown): v is string => typeof v === "string" && v.length <= 120 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(v) && !v.includes("..") && !v.endsWith("/") && !v.includes("//");
export function okPath(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > 200) return false;
  if (v.startsWith("/") || v.startsWith("~") || v.includes("..") || /[\\\0\s]/.test(v)) return false;
  return /^[A-Za-z0-9_@.+()[\]/-]+$/.test(v) && !/(^|\/)\.(git|esspi|env)(\/|$)/.test(v) && !/(^|\/)\.env/.test(v);
}
export const jiraKeys = (text: string, max = 5): string[] => [...new Set((text.match(/\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g) ?? []).filter(okJira))].slice(0, max);

/** Lower-case, light-stemmed words that mean something (3+ letters, no stop words). */
export function words(text: string): string[] {
  const out = new Set<string>();
  for (const w of plain(text, 2000).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 || /^\d+$/.test(w) || STOP.has(w)) continue;
    out.add(w.replace(/(ing|ed|es|s)$/, (m) => (w.length - m.length >= 3 ? "" : m)));
  }
  return [...out];
}

export function similarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b); let hit = 0;
  for (const w of new Set(a)) if (sb.has(w)) hit += 1;
  return hit / Math.min(new Set(a).size, sb.size);
}
