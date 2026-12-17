// Bot-check pages by their visible text, title and address. No DOM library here: the browser renderer runs in the
// daemon's own thread and passes the text the page shows, while detect.ts (in the converter worker) parses the HTML
// first. Both use this one test, so a direct read and a rendered one agree on what a bot check is.

// Specific phrases are strong evidence anywhere in the first 2500 characters.
const BOT_SPECIFIC = /just a moment\.\.\.|performing security verification|checking your browser|attention required|verify you are human|vercel security checkpoint|we(?:'|’)re verifying your browser|are you a robot|잠시만 기다리십시오|접근이 차단/i;
// Broad phrases also appear in ordinary articles: only the title, or a very short page, counts.
// "Powered and protected by" is the whole text of Akamai Bot Manager's challenge page (its logo carries the name).
const BOT_BROAD = /access denied|blocked by network security|you don't have permission to access|request (?:was |has been )?blocked|unusual traffic|powered and protected by|please enable cookies/i;
const BOT_URL_MARKS = ["__cf_chl", "/cdn-cgi/challenge-platform/"];

/** Whether a page is a bot check, from its visible text (scripts, styles, noscript and template removed; spaces collapsed). */
/** `textLength` is the page's whole visible length when `text` is only its start (the guards below use it). */
export function isBotCheckText(text: string, title?: string, url?: string, textLength = text.length): boolean {
  if (url && BOT_URL_MARKS.some((m) => url.includes(m))) return true;
  if (textLength >= 6000) return false;
  if (title && (BOT_SPECIFIC.test(title) || BOT_BROAD.test(title))) return true;
  const head = text.slice(0, 2500);
  return BOT_SPECIFIC.test(head) || (textLength < 1500 && BOT_BROAD.test(head));
}

// An edge server's static refusal ("Access Denied ... You don't have permission to access ... on this server. Reference #...").
// It is final: no script runs on it, so waiting for it to clear only costs the bot-check wait.
const STATIC_DENY = /you don(?:'|’)t have permission to access[\s\S]{0,400}?on this server/i;

/**
 * Whether a bot-check page is a static refusal that never resolves (so the read does not wait for it to clear). A
 * challenge that a script solves (a "Just a moment" interstitial, anything BOT_SPECIFIC names) is not one.
 */
export function isStaticDenyText(text: string, title?: string, textLength = text.length): boolean {
  if (textLength >= 1500) return false;
  const head = text.slice(0, 2500);
  if (BOT_SPECIFIC.test(head) || (title !== undefined && BOT_SPECIFIC.test(title))) return false;
  return STATIC_DENY.test(head);
}

/**
 * The explicit wording of an IP or network block (ruling R2): a site, or its edge server, that stopped answering this
 * network for a while. Strict on purpose: only a block notice says these, not an article about scraping (and the callers
 * judge only an error answer's start or a short answer's whole text).
 */
export const NETWORK_BLOCK_PATTERNS: readonly RegExp[] = [
  /\b(?:this|your) ip(?: address)? (?:is|has been|was) (?:temporarily |permanently )?(?:blocked|banned|denied)\b/i,
  /\bsuspected (?:web )?scraping\b/i,
  /\bblocked due to (?:suspected )?(?:automated|unusual|scraping)\b/i,
  /\btoo many requests from (?:this|your) ip\b/i,
];

/** Words before a match, in its sentence, that make it a question or advice about blocks, not a block notice. */
const QUESTION_FRAMING = /\b(?:if|whether|why|how to|what to do)\b|경우|방법|왜/i;
/**
 * Where a sentence starts: after one of these, or after BLOCK_BREAK (a block-level tag of a page: a heading after a
 * menu is a sentence of its own).
 */
const SENTENCE_END = /[.!?。\n:;\u001e]/g;
/** Framing counts only this close before the match (a menu's "Why us" far before a heading does not). */
const FRAMING_LOOKBACK = 40;
/** What callers put at a page's block-level tags before taking its text (see networkBlockMatch). */
export const BLOCK_BREAK = "\u001e";

const wordsOf = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w !== "");

/**
 * The first network-block wording in `text` that is a block notice (ruling R2, fix round 1), or undefined. A match is
 * passed over when its sentence asks or advises about blocks in the 40 characters before it ("if", "whether", "why",
 * "how to", "what to do", 경우, 방법, 왜; a sentence ends at . ! ? : ; a line break or BLOCK_BREAK), or when all its words
 * are in `echo` (the request address, decoded: an answer echoing a query).
 */
export function networkBlockMatch(text: string, o: { echo?: string } = {}): string | undefined {
  const t = text.replace(/[ \t\r\f\v]+/g, " ");
  let echo: Set<string> | undefined;
  if (o.echo !== undefined) {
    let decoded = o.echo;
    try { decoded = decodeURIComponent(o.echo.replace(/\+/g, " ")); } catch { /* keep it as it is */ }
    echo = new Set(wordsOf(decoded));
  }
  const found: Array<{ at: number; text: string }> = [];
  for (const p of NETWORK_BLOCK_PATTERNS) {
    for (const m of t.matchAll(new RegExp(p.source, `${p.flags.replace("g", "")}g`))) found.push({ at: m.index, text: m[0] });
  }
  found.sort((a, b) => a.at - b.at);
  for (const m of found) {
    const before = t.slice(0, m.at);
    let start = 0;
    for (const e of before.matchAll(SENTENCE_END)) start = e.index + 1;
    if (QUESTION_FRAMING.test(before.slice(Math.max(start, m.at - FRAMING_LOOKBACK)))) continue;
    if (echo && wordsOf(m.text).every((w) => echo.has(w))) continue;
    return m.text;
  }
  return undefined;
}

/** Whether a text says this IP or network is blocked (see networkBlockMatch). */
export function isNetworkBlockText(text: string, o: { echo?: string } = {}): boolean {
  return networkBlockMatch(text, o) !== undefined;
}
