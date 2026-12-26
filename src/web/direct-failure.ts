// What a failed direct read leads to (W6 spec 2.4): a bot refusal, which a browser may get past and which marks the site
// "browser first"; a failure a browser may still read past (a network error, an HTML error page), which marks nothing
// (ruling W10); or the final answer (404 and 410, a site asking to wait, an API's own error, a refusal by policy).
import { decodeEntities } from "../core/plain-text.js";
import type { SonbalError } from "../core/types.js";
import { BLOCK_BREAK, isBotCheckText, networkBlockMatch } from "./bot-check.js";
import { decodeText } from "./charset.js";
import type { RawResponse } from "./fetch.js";
import { sniff } from "./sniff.js";
import { isPcSideUrl } from "./pc-address.js";
import { isJsPlaceholder } from "./render-need.js";

/** bot: a bot refusal (browser first may be marked); browser: try the browser, no mark; final: fail as today. */
export type DirectRoute = "bot" | "browser" | "final";

/** The failure when the browser could not read the page either: both causes. */
export const BOTH_FAILED = (direct: string, render: string): string => `${direct}; rendering failed (${render})`;

/** Step codes of failed direct reads that have no network error code (controller ruling, Task 9 fix round 1). */
export const STEP_CODES = {
  redirectLoop: "REDIRECT_LOOP", blockedByPolicy: "BLOCKED_BY_POLICY", tooLarge: "TOO_LARGE", badPcAnswer: "BAD_PC_ANSWER", noLocation: "NO_LOCATION",
  /** The site's "page not found" page sent with status 200. */
  soft404: "SOFT_404",
} as const;

/**
 * The code a failed direct-read step keeps, for diagnosis: the network error's own code, else a word for the kind of
 * failure; another failure keeps its cause in capitals (a refused redirect: BAD_REQUEST, a cancelled read: UNREACHABLE).
 * A malformed PC answer is told apart by the caller (badPcAnswer).
 */
export function stepCode(e: SonbalError, badPcAnswer = false): string {
  if (e.extra.net) return e.extra.net.code;
  if (badPcAnswer) return STEP_CODES.badPcAnswer;
  if (e.extra.redirect_loop) return STEP_CODES.redirectLoop;
  if (e.cause === "blocked_by_policy") return STEP_CODES.blockedByPolicy;
  if (e.extra.setting === "web.max_bytes") return STEP_CODES.tooLarge;
  return e.cause.toUpperCase();
}

/** How much of an error page is looked at for its text. */
const ERROR_HEAD_BYTES = 16 * 1024;
const ERROR_TEXT_CHARS = 200;
/** How much of a page's text is judged for bot wording. */
const JUDGE_TEXT_CHARS = 2500;
/** A plain-text error this short is a block's bare word ("403", "Forbidden"), not a message to read. */
const SHORT_TEXT_BYTES = 1024;
/**
 * Refusals a site's bot protection answers a non-browser client with, as a page: 401 ("enable JS"), 403, 406 (Akamai
 * and ModSecurity, seen on invesco.com, which a browser reads), 418.
 */
const BLOCK_STATUSES = new Set([401, 403, 406, 418]);
/** Network failures a browser may still get past (a DNS filter or a reset that only hits this process, a certificate chain Chrome completes). */
const BROWSER_NET_KINDS = new Set(["dns", "reset", "connect_timeout", "cert"]);

/** The head of an answer as text, scripts, styles and comments left out but tags kept; undefined for a binary answer. */
function decodedHead(raw: RawResponse, limit = ERROR_HEAD_BYTES): string | undefined {
  const head = raw.bytes.subarray(0, limit);
  if (head.subarray(0, 1024).includes(0)) return undefined;
  return decodeText(head, raw.contentTypeHeader, true)
    // The name ends at a space, "/" or ">": <template-card> or <script-loader> is a custom element, not one of these.
    .replace(/<(script|style|noscript|template)(?=[\s/>])[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    // One the head's limit cut before its end: its code is not the page's text either.
    .replace(/<(script|style|noscript|template)(?=[\s/>])[\s\S]*$/i, " ")
    .replace(/<!--[\s\S]*$/, " ")
    .replace(/<[a-z/][^>]*$/i, " ");
}

const textOfHtml = (html: string): string =>
  decodeEntities(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

/** Characters of an HTML error page's text that an API's error answer carries instead of the page. */
export const PAGE_TEXT_CHARS = 300;

/**
 * An API's error answered with an HTML page (a firewall, gateway or proxy page) instead of the API's own answer: its
 * title and the start of its text, scripts, styles and tags left out. Undefined when the body is not an HTML page.
 */
export function htmlPageSummary(body: string, contentType: string | null): { page_title?: string; page_text: string } | undefined {
  const html = /html/i.test(contentType ?? "") || /^\s*<(!doctype\s+html|html[\s>])/i.test(body);
  if (!html) return undefined;
  const title = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(body)?.[1];
  const page_title = title === undefined ? "" : textOfHtml(title).slice(0, 120);
  const bodyPart = body.replace(/<head[\s>][\s\S]*?<\/head\s*>/i, " ");
  const stripped = bodyPart
    .replace(/<(script|style|noscript|template)(?=[\s/>])[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const page_text = textOfHtml(stripped).slice(0, PAGE_TEXT_CHARS);
  return page_title ? { page_title, page_text } : { page_text };
}

/** The first `max` characters (200 for a message, 2500 for judging) of an error page's text, tags and scripts left out; "" for a binary answer. */
export function errorText(raw: RawResponse, max = ERROR_TEXT_CHARS): string {
  const html = decodedHead(raw);
  if (html === undefined) return "";
  // The short message is the page's title and what it says, not the site's menu (Apple's "Page Not Found" after 200 letters of it).
  const said = max > ERROR_TEXT_CHARS ? "" : textOfHtml(html.replace(/<(svg|nav|header|footer)(?=[\s/>])[\s\S]*?<\/\1\s*>/gi, " ").replace(/<svg(?=[\s/>])[\s\S]*$/i, " "));
  return (said !== "" ? said : textOfHtml(html)).slice(0, max);
}

const pageTitle = (html: string): string | undefined => {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  return m ? textOfHtml(m[1]!) : undefined;
};

/** A header that says nothing about the kind: none, or the generic binary types. */
const GENERIC_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream"]);

/**
 * An HTML or XHTML answer, or one with no body: a page a browser would show, not an API's error. When the header is
 * missing or generic the bytes decide (a BOM or leading comment does not hide an HTML page).
 */
function isPage(raw: RawResponse): boolean {
  if (raw.bytes.length === 0 || raw.contentType === "text/html" || raw.contentType === "application/xhtml+xml") return true;
  const header = raw.contentTypeHeader.split(";")[0]!.trim().toLowerCase();
  if (!GENERIC_TYPES.has(header) && !GENERIC_TYPES.has(raw.contentType)) return false;
  if (decodedHead(raw) === undefined) return false;   // a NUL byte: binary, whatever the address ends in
  return sniff({ bytes: raw.bytes, contentType: "", url: raw.finalUrl }).format === "html";
}

/**
 * A direct answer that a site's bot protection gave (a 401, 403, 406 or 418 page, a bot-check page or an "enable JavaScript"
 * page, as HTML, with no body, or as a bare short text such as the "403" Cloudflare gives clients it takes for bots):
 * a browser may get past it. An API's JSON or XML error is the answer itself, not a page to render.
 * Bot wording is judged first, so a 429 that carries a bot check is one; only then does a request to wait stand (W6 2.5).
 */
export function botRefusal(raw: RawResponse): boolean {
  const page = isPage(raw);
  if (page) {
    const html = decodedHead(raw);
    const text = html === undefined ? "" : textOfHtml(html).slice(0, JUDGE_TEXT_CHARS);
    // the guards in isBotCheckText (6000 characters, the short-page rule) look at the page's whole visible text
    const whole = html === undefined ? 0 : textOfHtml(decodedHead(raw, Infinity) ?? html).length;
    if (html !== undefined && isBotCheckText(text, pageTitle(html), undefined, whole)) return true;
    if (raw.retryInS !== undefined) return false;   // the site asked to wait: a browser would be told the same
    return BLOCK_STATUSES.has(raw.status) || isJsPlaceholder(text);
  }
  if (raw.retryInS !== undefined) return false;
  return raw.contentType === "text/plain" && raw.bytes.length <= SHORT_TEXT_BYTES && raw.status === 403;
}

/**
 * Where a direct fetch that threw goes. A refused connection goes to the browser only for an address off the PC (a
 * local server that is off fails at once, ruling P5); the whole-response timeout stays final (ruling P6), but
 * not one without any answer: such a server may let programs wait and answer a browser (kind.krx.co.kr, for a while).
 */
export function routeOfError(e: SonbalError, url: string): DirectRoute {
  if (e.extra.redirect_loop) return "browser";   // a browser keeps the cookies the hops set
  const kind = e.extra.net?.kind;
  if (kind === undefined) return "final";
  if (BROWSER_NET_KINDS.has(kind)) return "browser";
  // The two could not agree on the encryption: OpenSSL refuses old servers (many of Korean offices) that Chrome speaks to.
  if (/^ERR_SSL_/.test(e.extra.net?.code ?? "")) return "browser";
  if ((kind === "refused" || e.extra.net?.code === "NO_ANSWER") && !isPcSideUrl(url)) return "browser";
  return "final";
}

/** Where an error answer (status 400 or more) goes: a site's HTML error page may be one it gives programs only (a 400). */
export function routeOfStatus(raw: RawResponse): DirectRoute {
  if (botRefusal(raw)) return "bot";
  if (raw.status === 404 || raw.status === 410) return "final";
  if (raw.retryInS !== undefined) return "final";   // rate_limited (spec 2.4, 2.5)
  if (raw.status >= 400 && isPage(raw)) return "browser";
  return "final";
}

/** A 2xx answer is judged for block wording only when its whole text is under this: then it is only the notice. */
const BLOCK_OK_MAX_CHARS = 1500;
/** In a 2xx page, the wording counts only this near the start (a notice says it first; a page about blocks later). */
const BLOCK_OK_HEAD_CHARS = 300;
/** A 2xx page, or any JSON answer, larger than this is not judged at all (a block notice is small). */
const BLOCK_MAX_BYTES = 256 * 1024;
/** How much of a block answer's text its failure quotes. */
const BLOCK_QUOTE_CHARS = 120;
/**
 * The top-level JSON fields an API puts its own error in; nothing else of a JSON answer is judged. A 2xx answer's
 * title and description are content (an issue's title, a repository's description), so only error answers' count.
 */
const JSON_ERROR_FIELDS = ["message", "error", "detail", "title", "reason", "description"] as const;
const JSON_OK_FIELDS = ["message", "error", "detail", "reason"] as const;
/** Block-level tags of a page: each one ends a sentence for the framing check (a menu is not part of the heading after it). */
const BLOCK_TAGS = /<\/?(?:address|article|aside|blockquote|body|br|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|title|tr|ul)\b[^>]*>/gi;

/** What the block judgment needs of an answer (a direct fetch's, a browser's page, or a connector call's). */
export type JudgedAnswer = Pick<RawResponse, "status" | "bytes" | "contentType" | "contentTypeHeader" | "finalUrl">;

const quoted = (s: string): string => {
  const t = s.split(BLOCK_BREAK).join(" ").replace(/\s+/g, " ").trim();
  return t.length > BLOCK_QUOTE_CHARS ? `${t.slice(0, BLOCK_QUOTE_CHARS)}...` : t;
};

/** The answer as JSON (with its text's length) when it is JSON, by its type or by its text when the type says nothing. */
function jsonOf(raw: JudgedAnswer): { value: unknown; chars: number } | undefined {
  if (raw.bytes.length > BLOCK_MAX_BYTES || raw.bytes.subarray(0, 1024).includes(0)) return undefined;
  const typed = /json/.test(raw.contentType);
  const text = decodeText(raw.bytes, raw.contentTypeHeader, false).replace(/^﻿/, "").trim();
  if (!typed && !/^[{[]/.test(text)) return undefined;
  try { return { value: JSON.parse(text) as unknown, chars: text.length }; } catch { return undefined; }
}

/** The texts of a JSON answer that may carry a block notice: the listed top-level fields, and error.message. */
function jsonMessages(v: unknown, fields: readonly string[]): string[] {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return [];
  const o = v as Record<string, unknown>;
  const out: string[] = [];
  for (const k of fields) if (typeof o[k] === "string") out.push(o[k]);
  const e = o.error;
  if (typeof e === "object" && e !== null && !Array.isArray(e) && typeof (e as Record<string, unknown>).message === "string") {
    out.push((e as Record<string, unknown>).message as string);
  }
  return out;
}

/**
 * The network-block wording of an answer (ruling R2 and its fix rounds), quoted for the failure; undefined when it has
 * none. `requestUrl` is the address asked for: wording that only echoes it is not a notice.
 * - JSON with status 400 or more: only its top-level message, error, detail, title, reason and description strings, and
 *   error.message; never the rest of the body (a search result or a log that mentions scraping).
 * - JSON with status 2xx: only message, error, detail, reason and error.message (a title or description is content),
 *   and only when the whole JSON text is under 1500 characters.
 * - Any other answer with status 400 or more: the first 2500 characters of its text (a page's visible text).
 * - A 2xx page: only when its whole visible text is under 1500 characters, and only a match in its first 300.
 * - A 2xx plain-text (or other non-page) answer is the file as served, never a notice; a binary answer is never judged.
 * A page's block-level tags end sentences for the framing check (networkBlockMatch).
 */
export function networkBlockQuote(raw: JudgedAnswer, requestUrl?: string): string | undefined {
  const echo = [requestUrl, raw.finalUrl].filter((u): u is string => typeof u === "string" && u !== "").join(" ");
  const error = raw.status >= 400;
  const json = jsonOf(raw);
  if (json !== undefined) {
    if (!error && json.chars >= BLOCK_OK_MAX_CHARS) return undefined;
    for (const t of jsonMessages(json.value, error ? JSON_ERROR_FIELDS : JSON_OK_FIELDS)) {
      const head = t.slice(0, JUDGE_TEXT_CHARS);
      const m = networkBlockMatch(head, echo ? { echo } : {});
      if (m !== undefined) return quoted(head.length <= BLOCK_QUOTE_CHARS ? head : m);
    }
    return undefined;
  }
  const asRaw = raw as RawResponse;   // decodedHead and isPage read only the fields above
  const page = isPage(asRaw);
  if (!error && (!page || raw.bytes.length > BLOCK_MAX_BYTES)) return undefined;
  const head = decodedHead(asRaw, error ? ERROR_HEAD_BYTES : Infinity);
  if (head === undefined) return undefined;
  // A page's text keeps a mark where each block-level tag was; the length limits count the text without the marks.
  const marked = page ? textOfHtml(head.replace(BLOCK_TAGS, ` ${BLOCK_BREAK} `)) : head.replace(/\s+/g, " ").trim();
  const text = marked.split(BLOCK_BREAK).join("");
  if (!error && text.replace(/\s+/g, " ").trim().length >= BLOCK_OK_MAX_CHARS) return undefined;
  const judged = marked.slice(0, (error ? JUDGE_TEXT_CHARS : BLOCK_OK_HEAD_CHARS) + (marked.length - text.length));
  const m = networkBlockMatch(judged, echo ? { echo } : {});
  return m === undefined ? undefined : quoted(judged);
}
