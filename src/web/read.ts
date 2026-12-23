// The read pipeline (design 6.1-6.7 and 7): one web address to Markdown, step by step. The address is checked, the
// site rule applied, the cache asked, the page fetched directly (every redirect checked again), its format sniffed and
// converted, and an HTML page's signals read. A page that needs a browser (or a direct read that failed in a way a browser
// may get past: a bot refusal, a network error, an HTML error page; see direct-failure.ts) goes to the renderers in
// core.renderers (the user's own browser through the extension, then the dedicated window; on a hub, attached PCs and
// the hub's own browser in the order of hubRenderers), whose page or file is sniffed and converted the same way; when
// every renderer fails, the server HTML comes back with a Note. The user's own browser (and a PC's, which has its
// person's sign-ins) has the last word: a sign-in page, members-only notice or bot check it loaded ends the read
// (design 4, 5.4). A whole read has a 90 s budget. Every attempt is a step; when nothing could be read the
// SonbalError carries the steps (extra.steps).
// Nothing here loads the DOM or document libraries in this thread: conversion and page signals run in the worker.
import { PLUGIN_PREFIX, PluginRenderer } from "./plugin-renderer.js";
import { BRAND } from "../brand.js";
import { adminPageRefusal, requestBlockedOrigins } from "../core/admin-origin.js";
import type { Core } from "../core/index.js";
import { hostNotFound } from "../core/http.js";
import { safeFileName } from "../core/save.js";
import { SonbalError, type FailureExtra, type ReadStep, type SessionInfo } from "../core/types.js";
import { blockFailure, BLOCK_REST_MS, BlockRests, blockSkipDetail, pcNetwork, SELF_NETWORK, STATIC_DENY_WHY, type Rest } from "./block-rest.js";
import { WEB_CACHE_TTL_S, type WebCacheEntry } from "./cache-entry.js";
import { decodeText } from "./charset.js";
import { BROWSER_FIRST_MS, BROWSER_FIRST_NS, Cooldowns } from "./cooldown.js";
import { convert, type Converted } from "./convert/index.js";
import { isFrameset, type HtmlFrame, type HtmlSelect } from "./convert/html-types.js";
import { hwp5ToMarkdown } from "./convert/hwp5.js";
import { BOTH_FAILED, errorText, networkBlockQuote, routeOfError, routeOfStatus, STEP_CODES, stepCode } from "./direct-failure.js";
import { fetchRaw, type RawResponse } from "./fetch.js";
import { fetchFrames, FRAMES_BUDGET_MS } from "./frameset.js";
import { isBadPcAnswer, pcFetchNode, pcFetchRaw } from "./pc-fetch.js";
import { isPcSideAddress, isPcSideUrl as pcSide } from "./pc-address.js";
import { hubRenderers, PcRenderer, PcUnavailable } from "./pc-renderer.js";
import { membersOnlyNotice, renderNeed } from "./render-need.js";
import { withoutHiddenMarks } from "./page-snapshot.js";
import { CERT_TEXT, DIALOGS_MAX, MIN_RENDER_MS, STAGES_SEP, stagesText, type CertKind, type PageDialog, type Renderer, type RenderRequest, type RenderResult } from "./render-types.js";
import type { WebRule } from "./rules.js";
import { formatMime, sniff, type WebFormat } from "./sniff.js";

export const MAX_URL_CHARS = 4096;
export const MAX_RESULT_CHARS = 3_000_000;

export type Step = ReadStep;

export interface ReadArgs {
  url: string;
  render: "auto" | "always" | "never";
  via: string;
  mode: "article" | "full";
  images: "links" | "none" | "attach";
  max_images: number;
  fresh: boolean;
  /** Keep the received bytes in `original`. The cache never holds them, so such a call always fetches. */
  save_original?: boolean;
}

export interface ReadResult {
  markdown: string;
  title?: string;
  final_url: string;
  format: WebFormat;
  /** The route that produced the result: "direct", or the renderer's id ("extension", "local"). */
  via: string;
  steps: Step[];
  notes: string[];
  images?: string[];
  /** The received file, only when `save_original` was asked. */
  original?: { bytes: Uint8Array; name: string; mime: string };
  /** When the page was fetched (epoch ms); for a cached result, the time of the read that filled the cache. */
  fetchedAt: number;
  /** True when the result came from the cache (its first step says so). */
  cached?: boolean;
  /** What to do instead when the text was read but is of no use (an all-garbled PDF), or when the browser read failed. */
  next_steps?: string[];
  /** A server-HTML fallback whose browser read may work later: when to try again (seconds). */
  retry_in_s?: number;
}

/**
 * A PC-side address (localhost, a private IP, a local name) that the hub does not read on its own network: the session's
 * PC cannot fetch it now (not connected, or a version without web.fetch), or the hub's own read was sent there.
 */
export const PC_SIDE_REFUSAL = "this address is on your PC, which the hub does not read on its own network; your PC fetches it when it is connected to the hub (and you give the address itself, or via \"pc\"), or read it on this PC directly";
/** The vias that read in a browser at once, without a direct fetch first. */
const RENDER_VIAS = new Set(["browser", "local", "server"]);
/** A hub without a browser of its own, asked to read in it (via "local" or "server"). */
export const HUB_NO_BROWSER = "this hub has no browser";
export const HUB_BROWSER_ADVICE = `Use the hub's :browser image, set web.browser.path, or leave via out: an attached PC with ${BRAND.product} reads the page in its browser.`;
/** A renderer's navigation limit (a bot check adds its own wait of at most 30 s). */
export const RENDER_TIMEOUT_MS = 30_000;
/**
 * A whole read's time budget (design 4, 5.4). A renderer still running when it ends is stopped through its signal;
 * one with less than MIN_RENDER_MS left is not started. The direct fetch keeps its own limits.
 */
export const READ_BUDGET_MS = 90_000;
export { MIN_RENDER_MS };
export { stagesText };
/**
 * What the user's own browser (the extension) leaves of its deadline for the renderer after it (P2): that renderer's
 * minimum. The hub and an attached PC apply the same rule to their own renderer lists.
 */
export const extensionReserve = (isExtension: boolean, laterRenderer: boolean): number => (isExtension && laterRenderer ? MIN_RENDER_MS : 0);
/**
 * Whether the user's own browser may pass Chrome's HTTPS-First or certificate warning with UI Automation, which takes
 * the focus for a moment: only for a signed-in site (a rule with login: true, or a recorded login host), or when no
 * dedicated window could read the page next (none in this read's renderers after it, or none available). Otherwise the
 * extension leaves the page to the dedicated window. Safe Browsing stays final either way.
 */
export function warningPassFor(signedIn: boolean, later: readonly Renderer[]): "allow" | "skip" {
  return signedIn || !later.some((n) => n.id === "local" && (n.available?.() ?? true)) ? "allow" : "skip";
}
/** A render's navigation limit leaves this much of the budget for what follows the navigation. */
const RENDER_MARGIN_MS = 5_000;
const BUDGET_SKIPPED = "skipped (time budget)";
const BUDGET_STOPPED = "stopped (time budget)";
const NO_RENDERER = "no renderer is set up";
const BOT_CHECK_UNRESOLVED = "bot check unresolved after 30 s";
/** A static block page ("Access Denied" from an edge server): nothing waited, and waiting would not clear it. */
export const SITE_REFUSED = "the site refused access (a static block page; waiting does not clear it)";
/** SITE_REFUSED's advice: there is no check to pass, and the browser does not rest on the site (no cooldown). */
export const SITE_REFUSED_ADVICE = "the site refuses access to this page: try again later, or read the same content from another source (say so)";
/** The advice after a bot check (design 6.5) and after a sign-in page (design 6.3). */
export const passCheckAdvice = (url: string): string =>
  `open it with browser_open(${JSON.stringify(url)}), pass the check in the dedicated window, then read again`;
export const signInAdvice = (url: string): string =>
  `sign in with browser_open(${JSON.stringify(url)}) (choose "keep me signed in" or similar), then read again`;
/** The same advice when the user's own browser (the extension) loaded the page: the user acts in that browser. */
export const ownSignInAdvice = (url: string): string =>
  `sign in with \`browser_open(${JSON.stringify(url)})\` in your own browser, then read again`;
export const ownPassCheckAdvice = (url: string): string =>
  `pass the check with \`browser_open(${JSON.stringify(url)})\` in your own browser, then read again`;
/** Given at most once per MCP session (design 4, 6), also when the dedicated window read the page. */
export const INSTALL_EXTENSION_ADVICE = `install the ${BRAND.product} extension in your everyday browser: \`${BRAND.cli} browser extension install\``;
export const ACCEPT_EXTENSION_ADVICE = `accept the extension connection on the admin page or with ${BRAND.cli} browser status`;
const COOLDOWN_ADVICE = "after passing the check, call again with fresh: true (it tries the browser before the cooldown ends)";
const RENDER_RETRY_ADVICE = "Call again in a moment: the browser read failed (steps say why); if it fails again, read the same content from another source (say so).";
const VIA_VALUES = "auto, direct, browser, pc, local, server or plugin:<id>";
const CACHE_STEP: Step = { step: "cache", via: "cache", ok: true, detail: "served from the cache (read in the last 5 minutes)" };
/** A browser's own word for a name that resolves nowhere: only then is "Host not found" the cause of a DNS failure (W5). */
const NAME_NOT_RESOLVED = /ERR_NAME_NOT_RESOLVED/;

/** The advice for a file that cannot be read as text here (an unknown binary, a damaged or locked PDF, a size cap). */
export const KEEP_FILE_ADVICE = 'Call again with save_original: "name" to keep the file as is (its text cannot be read here).';
export const CONVERTER_FAILED_ADVICE = 'Try again later; if it fails again, call with save_original: "name" to keep the file as is.';

/** next_steps of a failed conversion, unless the error brought its own (a time limit, a busy converter). */
function convertAdvice(format: WebFormat, e: SonbalError): string[] {
  if (e.extra.next_steps?.length) return e.extra.next_steps;
  return [e.cause === "bad_request" ? KEEP_FILE_ADVICE : CONVERTER_FAILED_ADVICE];
}

/** An HTML read whose pages show no text, no content image (W2, W9). */
export const NO_TEXT = "the page shows no text";
/** What a renderer's page with no text and no content image is called when the server HTML answers instead. */
export const EMPTY_RENDER = "the browser showed an empty page";
/** A page with no text but with content images (a comic, a scanned notice, a gallery): a success with this note. */
export const IMAGES_NO_TEXT = "the page has images but no text";
/** An HTML result with fewer visible characters than this carries a note on top. */
export const SHORT_TEXT_CHARS = 200;
export const shortTextNote = (n: number, cause?: string): string => `very little text (${n} chars)${cause ? `; likely ${cause}` : ""}`;
/** Why a page may show no (or little) text, most specific first (spec 2.3). */
export type EmptyCause = "frameset" | "javascript only" | "sign-in" | "a bot check" | "a block page" | "time ran out";
/**
 * The likely causes of a page without text, in this order. `renderReason`: the page needed a browser; it is a cause only
 * when no renderer produced the page (`rendered` false: rendering was not allowed, or every renderer failed).
 */
export function emptyCauses(g: { frameset: boolean; renderReason?: string; login: boolean; botCheck: boolean; refused?: boolean; budgetOver: boolean; rendered: boolean }): EmptyCause[] {
  return [
    ...(g.frameset ? ["frameset" as const] : []),
    ...(g.renderReason !== undefined && !g.rendered ? ["javascript only" as const] : []),
    ...(g.login ? ["sign-in" as const] : []),
    ...(g.botCheck ? ["a bot check" as const] : []),
    ...(g.refused ? ["a block page" as const] : []),
    ...(g.budgetOver ? ["time ran out" as const] : []),
  ];
}

const thousands = (n: number): string => n.toLocaleString("en-US");
const noteLine = (n: string): string => `> Note: ${n}.`;
const bad = (message: string, steps: Step[] = []): SonbalError => new SonbalError("bad_request", message, { steps });

export function sizeText(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/** The decoded HTML of an answer that is a frameset page, else undefined. The check is on the raw bytes; only a frameset is decoded. */
function framesetHtml(raw: RawResponse): string | undefined {
  if (sniff({ bytes: raw.bytes, contentType: raw.contentType, ...(raw.filename !== undefined ? { filename: raw.filename } : {}), url: raw.finalUrl }).format !== "html") return undefined;
  const utf16 = (raw.bytes[0] === 0xff && raw.bytes[1] === 0xfe) || (raw.bytes[0] === 0xfe && raw.bytes[1] === 0xff);
  const text = utf16 ? decodeText(raw.bytes, raw.contentTypeHeader, true) : new TextDecoder("latin1").decode(raw.bytes);
  if (!isFrameset(text)) return undefined;
  return utf16 ? text : decodeText(raw.bytes, raw.contentTypeHeader, true);
}

/** Refuses `url` when it is this daemon's admin page (the same refusal the pipeline gives connectors). */
export function refuseAdminPage(core: Core, url: string, steps: Step[]): void {
  const r = adminPageRefusal(requestBlockedOrigins(core), url, "the web reader");
  if (!r) return;
  core.log.warn(`web reader: a request to the admin page (${r.origin}) was refused`);
  throw new SonbalError("blocked_by_policy", r.error, { setting: "admin_page", next_steps: r.next_steps, steps });
}

/** The host name as the private-address check takes it (IPv6 without brackets); "" when not an address. */
const hostOf = (url: string): string => { try { return new URL(url).hostname.replace(/^\[(.*)\]$/, "$1"); } catch { return ""; } };

/** The check made before each redirect is followed: the admin page, and for an attached session a PC-side address. */
export function hopCheck(core: Core, attached: boolean, steps: Step[]): (next: string) => void {
  return (next) => {
    refuseAdminPage(core, next, steps);
    if (attached && pcSide(next)) throw bad(`${PC_SIDE_REFUSAL} (the site redirected to ${new URL(next).hostname})`, steps);
  };
}

/** The failure for an HTTP error answer (status 400 or more), its step pushed: rate_limited when the site asked to wait. */
export function statusFailure(raw: RawResponse, steps: Step[], via = "direct"): SonbalError {
  const text = errorText(raw);
  const detail = `${raw.status}${text ? `: ${text}` : ""}`;
  if (raw.retryInS !== undefined) {
    steps.push({ step: "fetch", via, ok: false, cause: "rate_limited", detail, code: String(raw.status) });
    return new SonbalError("rate_limited", `the site answered ${detail}; it asks to wait ${raw.retryInS} s`, { retry_in_s: raw.retryInS, http_status: raw.status, steps });
  }
  steps.push({ step: "fetch", via, ok: false, cause: "upstream_error", detail, code: String(raw.status) });
  return new SonbalError("upstream_error", `the site answered ${detail}`, { http_status: raw.status, steps });
}

/** The address checked and normalized (fragment dropped); throws bad_request. Both the given and the normalized form must fit 4096 characters. */
export function parseAddress(raw: unknown): URL {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) throw bad("url is required: an http(s) address");
  if (s.length > MAX_URL_CHARS) throw bad(`the address is longer than ${MAX_URL_CHARS} characters`);
  let u: URL;
  try { u = new URL(s); } catch { throw bad(`not a valid address: ${s.slice(0, 200)}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw bad(`only http and https addresses are read (this one is ${u.protocol.replace(/:$/, "")})`);
  if (u.username || u.password) throw bad("addresses with a user name or password in them (user:password@host) are not read");
  u.hash = ""; // never sent, and the same page either way
  // Percent-encoding (spaces, Korean paths, IDN hosts) can make the normalized address longer than the given one.
  if (u.href.length > MAX_URL_CHARS) throw bad(`the address is longer than ${MAX_URL_CHARS} characters once encoded (${u.href.length})`);
  return u;
}

/** `hub`: this daemon is a hub (attached PCs render for it). */
function checkVia(via: string, render: ReadArgs["render"], hub: boolean, plugins: readonly string[]): void {
  if (via === "auto" || via === "direct") return;
  if (via === "pc" && !hub) {
    throw bad(`via "pc" renders on a PC attached to a hub, and this ${BRAND.product} is not a hub; use via "auto", "direct", "browser" or "local"`);
  }
  if (via === "server" && !hub) {
    throw bad(`via "server" reads in a hub's own browser, and this ${BRAND.product} is not a hub; use via "local" for this computer's dedicated browser`);
  }
  if (RENDER_VIAS.has(via) || via === "pc") {
    if (render === "never") throw bad(`via "${via}" reads in a browser, which render: "never" rules out; leave render out or use via "direct"`);
    return;
  }
  if (via.startsWith(PLUGIN_PREFIX)) {
    const id = via.slice(PLUGIN_PREFIX.length);
    if (!plugins.includes(id)) {
      throw bad(`no renderer plugin named "${id.slice(0, 40)}" is installed here${plugins.length ? ` (installed: ${plugins.join(", ")})` : ""}; the user installs one with \`${BRAND.cli} plugin add <folder>\``);
    }
    if (render === "never") throw bad(`via "${via}" renders, which render: "never" rules out; leave render out or use via "direct"`);
    return;
  }
  throw bad(`via must be one of ${VIA_VALUES} (got "${via.slice(0, 100)}")`);
}

/** `pcNode`: the PC that fetched it (a read fetched on a PC is kept per PC). */
const cacheKey = (u: URL, a: ReadArgs, pcNode?: string): string => [u.href, a.render, a.via, a.mode, a.images, ...(pcNode !== undefined ? [`pc:${pcNode}`] : [])].join("|");

function copy(r: ReadResult): ReadResult {
  return {
    ...r, steps: r.steps.map((s) => ({ ...s })), notes: [...r.notes], ...(r.images ? { images: [...r.images] } : {}),
    ...(r.next_steps ? { next_steps: [...r.next_steps] } : {}),
  };
}

function asSonbal(e: unknown): SonbalError {
  if (e instanceof SonbalError) return e;
  if (e instanceof Error && e.name === "AbortError") return new SonbalError("unreachable", "the read was cancelled");
  return new SonbalError("upstream_error", e instanceof Error ? e.message : String(e));
}

function selectOf(rule: WebRule | undefined): HtmlSelect | undefined {
  const x = rule?.extract;
  if (!x) return undefined;
  const s: HtmlSelect = {};
  if (x.main) s.main = x.main;
  if (x.title) s.title = x.title;
  if (x.image_attr) s.imageAttr = x.image_attr;
  if (x.drop) s.drop = x.drop;
  if (x.last) s.last = x.last;
  return s;
}

function fetchDetail(raw: RawResponse): string {
  const n = raw.redirects.length;
  return `${raw.status} ${raw.contentType}, ${raw.bytes.length} bytes${n ? `, ${n} redirect${n === 1 ? "" : "s"}` : ""}`;
}

/** The received file's name (Content-Disposition, else the last path segment), made safe to save under (safeFileName). */
function originalName(raw: RawResponse): string {
  const fromHeader = raw.filename ? safeFileName(raw.filename) : "download";
  if (fromHeader !== "download") return fromHeader;
  let segment = "";
  try { segment = new URL(raw.finalUrl).pathname.split("/").filter(Boolean).pop() ?? ""; } catch { /* keep "" */ }
  try { segment = decodeURIComponent(segment); } catch { /* keep it encoded */ }
  return safeFileName(segment);
}

/** A fence longer than any backtick run inside, so the content cannot close it. */
function fenced(lang: string, body: string): string {
  const longest = Math.max(0, ...Array.from(body.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${body}\n${fence}`;
}

function stripImages(md: string): string {
  return md
    .replace(/\[!\[[^\]]*\]\((?:<[^>]*>|[^)]*)\)\]\((?:<[^>]*>|[^)]*)\)/g, "")   // a linked image
    .replace(/!\[[^\]]*\]\((?:<[^>]*>|[^)]*)\)/g, "")
    .replace(/\n{3,}/g, "\n\n").trim();
}

const mdUrl = (u: string): string => (/[\s()<>]/.test(u) ? `<${u}>` : u);

interface Body {
  markdown: string; title?: string; images: string[]; notes: string[];
  /** False for a bot-check or login page: not a successful read, so not cached (design 6.7). */
  cacheable: boolean;
  /** HTML with little text and a short <meta refresh>: the address it sends the reader to. */
  refresh?: string;
  /** What to do instead when the text is of no use (an all-garbled PDF). */
  next_steps?: string[];
  /** A directly read page that needs a browser to show its content (design 6.3): why. */
  renderReason?: string;
  /** HTML only: the page's visible text length (inlined frames included) and its content images. */
  visibleChars?: number;
  meaningfulImages?: number;
  /** HTML only: the page is a frameset. */
  frameset?: boolean;
  /** HTML only: why the page would need a browser, also when none may be used (render: never); undefined when it does not. */
  needReason?: string;
  /** The page is a bot check or a sign-in page (HTML only). */
  botCheck?: boolean;
  login?: boolean;
  /** A login host's short page with a members-only notice (see membersOnlyNotice): not cached either. */
  membersOnly?: boolean;
  /** The site's "page not found" page sent with status 200 (a soft 404). */
  notFound?: boolean;
}

/** A browser read that met HTTP authentication, which only the user can answer. */
export const HTTP_AUTH = "the site asks for a user name and password (HTTP authentication)";

/** Dialogs quoted in the note, and characters of each. */
const DIALOGS_QUOTED = 5;
const DIALOG_QUOTE_CHARS = 200;

/** The note for a read that passed a certificate warning. */
export const certNote = (k: CertKind): string => `the connection's certificate could not be verified (${CERT_TEXT[k]}); the page was read anyway`;
/** The note for a read in the user's own browser that passed Chrome's HTTPS-First warning (W6 Task 20). */
export const HTTP_NOTE = "the page was read over an unencrypted http connection (Chrome's HTTPS-First warning was passed)";

/** The notes on top for the warnings a browser read passed: HTTP_NOTE, or certNote once for a certificate. */
function passedNotes(res: RenderResult): string[] {
  const w = res.warningPassed;
  const notes = [...(w?.kind === "https_first" ? [HTTP_NOTE] : w?.kind === "certificate" ? [certNote(w.cert)] : []), ...(res.certificate ? [certNote(res.certificate)] : [])];
  return [...new Set(notes)];
}

/** The note for the windows a page opened during a browser read (they are closed with the read, never read). */
export const popupsNote = (n: number): string => `the page opened ${n} window${n === 1 ? "" : "s"} (closed)`;

/** What the page's dialogs said, and how they were answered. */
export function dialogNote(dialogs: PageDialog[]): string {
  const quoted = dialogs.slice(0, DIALOGS_QUOTED).map((d) => {
    const m = collapse(d.message);
    return `${d.type} "${m.length > DIALOG_QUOTE_CHARS ? `${m.slice(0, DIALOG_QUOTE_CHARS)}...` : m}"`;
  });
  const more = dialogs.length > DIALOGS_QUOTED ? ` and ${dialogs.length - DIALOGS_QUOTED} more` : "";
  const count = dialogs.length >= DIALOGS_MAX ? `${DIALOGS_MAX} or more dialogs` : dialogs.length === 1 ? "a dialog" : `${dialogs.length} dialogs`;
  return `the page showed ${count}, answered as a person reading it would (confirm: OK, prompt: its default): ${quoted.join("; ")}${more}`;
}
const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

export const NOT_FOUND_NOTE = "the site answered with its \"page not found\" page (with status 200)";
export const NOT_FOUND_ADVICE = "the address may be wrong or may have moved; look for the page from the site's home or search";
/** A soft 404 can be a real page whose title says "not found": render: "never" returns it with the note. */
export const NOT_FOUND_KEEP = 'if this is the page you meant all the same, read it again with render: "never": it comes back with a note';

/** A <meta refresh> is followed only from a page with less visible text than this (the same bar as needing a browser). */
const REFRESH_MAX_TEXT = 600;

/**
 * `canRefresh`: a <meta refresh> may still be followed in this read (once per read). `rendered`: the page comes from a
 * browser, which ran its scripts and refreshes already: it is not judged for a browser again.
 */
async function convertHtml(raw: RawResponse, args: ReadArgs, rule: WebRule | undefined, steps: Step[], canRefresh: boolean, rendered: boolean, loginHost: boolean, frames: HtmlFrame[] | undefined): Promise<Body> {
  // A browser's snapshot marks the elements it did not render; direct HTML's attribute of that name is the page's own.
  const opts = { baseUrl: raw.finalUrl, mode: args.mode, contentType: raw.contentTypeHeader, ...(frames?.length ? { frames } : {}), ...(rendered ? { hiddenMarks: true } : {}) };
  const select = selectOf(rule);
  // Notes that change how the text must be read: first in `notes`, and at the top of the text.
  const lead: string[] = [];
  let conv: Converted = await convert("html", raw.bytes, select ? { ...opts, select } : opts);
  if (rule && select && conv.page) {
    const p = conv.page;
    const short = rule.min_text !== undefined && p.contentChars < rule.min_text;
    if (p.mainMissed || short) {
      const found = p.mainMissed ? `its main selector "${select.main}" matched nothing` : `found ${p.contentChars} characters (under min_text ${rule.min_text})`;
      steps.push({ step: "rule", via: rule.id, ok: false, detail: `${found}; converted without the rule's selectors` });
      lead.push(`the site rule ${rule.id}${p.mainMissed ? ":" : ""} ${found}; this is the page converted without it`);
      conv = await convert("html", raw.bytes, opts);
    }
  }
  steps.push({ step: "convert", via: "html", ok: true });
  const p = conv.page;
  const refresh = !rendered && canRefresh && p?.refresh && p.visibleChars < REFRESH_MAX_TEXT && p.refresh !== raw.finalUrl ? p.refresh : undefined;
  // A soft 404 is the site's answer, not a page waiting for its scripts: not read again in a browser. The read fails on
  // it, except with render: "never" (the caller wants the server's page): then it is said on top.
  if (p?.notFound && args.render === "never") lead.push(`${NOT_FOUND_NOTE}; ${NOT_FOUND_ADVICE}`);
  // A page that is about to be left for its <meta refresh> target is not judged for a browser.
  const need = rendered || refresh || (p?.notFound && args.render !== "always") ? { needed: false } : args.render === "always"
    ? { needed: true, reason: "render: always was asked" }
    : p ? renderNeed({ ...(rule ? { rule } : {}), visibleChars: p.visibleChars, ...(p.bodyChars !== undefined ? { bodyChars: p.bodyChars } : {}), ...(p.bodyHead !== undefined ? { bodyText: p.bodyHead } : {}), text: p.textHead, ...(p.toFill !== undefined ? { toFill: p.toFill } : {}), botCheck: p.botCheck, login: p.login, loginHost })
      : { needed: false };
  const markdown = [...lead.map(noteLine), ...(conv.markdown ? [conv.markdown] : [])].join("\n\n");
  // Judged on a rendered page too: one still showing the notice in the browser lacks a sign-in.
  const membersOnly = p ? membersOnlyNotice({ loginHost, visibleChars: p.visibleChars, ...(p.bodyChars !== undefined ? { bodyChars: p.bodyChars } : {}), ...(p.bodyHead !== undefined ? { bodyText: p.bodyHead } : {}), text: p.textHead }) : false;
  return {
    markdown, ...(conv.title ? { title: conv.title } : {}), images: conv.images ?? [], notes: [...lead, ...conv.notes],
    cacheable: !(p?.botCheck || p?.login || membersOnly),
    ...(refresh ? { refresh } : {}),
    ...(p ? { visibleChars: p.visibleChars, meaningfulImages: p.meaningfulImages } : {}),
    ...(need.needed ? { needReason: need.reason ?? "it needs a browser" } : {}),
    ...(need.needed && args.render !== "never" ? { renderReason: need.reason ?? "it needs a browser" } : {}),
    ...(p?.notFound && args.render !== "never" ? { notFound: true } : {}),
    ...(p?.botCheck ? { botCheck: true } : {}), ...(p?.login ? { login: true } : {}), ...(membersOnly ? { membersOnly: true } : {}),
  };
}

/** Converts an HWP 5 file (it needs the core: its converter is an optional module, run in a child process). */
type HwpConverter = (bytes: Uint8Array) => Promise<Converted>;

async function toMarkdown(raw: RawResponse, format: WebFormat, mime: string, args: ReadArgs, rule: WebRule | undefined, steps: Step[], canRefresh: boolean, rendered: boolean, loginHost: boolean, frames: HtmlFrame[] | undefined, hwp?: HwpConverter): Promise<Body> {
  switch (format) {
    case "html": return convertHtml(raw, args, rule, steps, canRefresh, rendered, loginHost, frames);
    case "image": return { markdown: `![image](${mdUrl(raw.finalUrl)})`, images: [raw.finalUrl], notes: [], cacheable: true };
    case "json": {
      const text = decodeText(raw.bytes, raw.contentTypeHeader, false);
      try {
        return { markdown: fenced("json", JSON.stringify(JSON.parse(text), null, 2)), images: [], notes: [], cacheable: true };
      } catch {
        const n = "the answer is not valid JSON; shown as text";
        return { markdown: withLead([n], tidyText(text)), images: [], notes: [n], cacheable: true };
      }
    }
    case "text": return { markdown: tidyText(decodeText(raw.bytes, raw.contentTypeHeader, false)), images: [], notes: [], cacheable: true };
    case "binary": throw new SonbalError("bad_request", `this file type cannot be read as text (${mime}, ${sizeText(raw.bytes.length)})`);
    default: {
      const conv = format === "hwp" && hwp ? await hwp(raw.bytes)
        : await convert(format, raw.bytes, { baseUrl: raw.finalUrl, mode: args.mode, contentType: raw.contentTypeHeader });
      steps.push({ step: "convert", via: format, ok: true, ...(conv.pages !== undefined ? { detail: `${conv.pages} page${conv.pages === 1 ? "" : "s"}` } : {}) });
      // A document's notes (rows not shown, a scan, dropped images, garbled text, sheets skipped) all change how the
      // text reads: they go at its top too, so a saved .md keeps them.
      return {
        markdown: withLead(conv.notes, conv.markdown), ...(conv.title ? { title: conv.title } : {}), images: [], notes: [...conv.notes], cacheable: true,
        ...(conv.next_steps?.length ? { next_steps: [...conv.next_steps] } : {}),
      };
    }
  }
}

const tidyText = (t: string): string => t.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n");
/** The text with `lead` notes as "> Note:" lines on top. */
const withLead = (lead: string[], text: string): string => [...lead.map(noteLine), ...(text ? [text] : [])].join("\n\n");

/** Cuts the text to MAX_RESULT_CHARS, the Note included, never inside a surrogate pair. */
function capResult(markdown: string, notes: string[]): string {
  if (markdown.length <= MAX_RESULT_CHARS) return markdown;
  const n = `the result was cut at ${thousands(MAX_RESULT_CHARS)} characters (the whole text has ${thousands(markdown.length)})`;
  const tail = `\n\n${noteLine(n)}`;
  let end = MAX_RESULT_CHARS - tail.length;
  const c = markdown.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  notes.push(n);
  return markdown.slice(0, end) + tail;
}

/** What converting one answer needs of its read: the core, the arguments, the site rule, the steps list and the sign-in judgment. */
interface ConvertCtx {
  core: Core;
  args: ReadArgs;
  rule: WebRule | undefined;
  steps: Step[];
  /** Whether the answer is from a signed-in site (members-only notices are looked for). */
  loginHost: (raw: RawResponse) => boolean;
  onProgress?: (msg: string) => void;
}

/** Sniffs and converts one answer (direct or rendered); `early` is a result that ends the read (an unconvertible file kept for saving). */
async function convertAnswer(c: ConvertCtx, raw: RawResponse, via: string, fetchedAt: number, canRefresh: boolean, rendered: boolean, frames?: HtmlFrame[]):
Promise<{ got: Omit<Got, "visited"> } | { early: ReadResult }> {
  const { core, args, rule, steps } = c;
  const sniffed = sniff({ bytes: raw.bytes, contentType: raw.contentType, ...(raw.filename !== undefined ? { filename: raw.filename } : {}), url: raw.finalUrl });
  // A rule's format settles only what the bytes leave open (binary, plain text); bytes that are clearly something else
  // win, with a note (an error page at a PDF address is read as the page it is, not as a damaged PDF).
  const inconclusive = sniffed.format === "binary" || sniffed.format === "text";
  const format = rule?.format && inconclusive ? rule.format : sniffed.format;
  const mismatch = rule?.format && !inconclusive && rule.format !== sniffed.format
    ? `the site rule ${rule.id} expects ${rule.format}, but the answer is ${sniffed.format}; read as ${sniffed.format}` : undefined;
  if (mismatch) steps.push({ step: "rule", via: rule!.id, ok: false, detail: mismatch });
  const mime = format === sniffed.format ? sniffed.mime : formatMime(format);
  // A browser's page is saved without the marks its snapshot put on the elements the browser did not render.
  const original = args.save_original ? {
    bytes: rendered && format === "html" ? new TextEncoder().encode(withoutHiddenMarks(new TextDecoder().decode(raw.bytes))) : raw.bytes,
    name: originalName(raw), mime,
  } : undefined;
  const loginHost = c.loginHost(raw);
  let body: Body;
  try {
    body = await toMarkdown(raw, format, mime, args, rule, steps, canRefresh, rendered, loginHost, frames,
      (bytes) => hwp5ToMarkdown(core, bytes, c.onProgress ? { onProgress: c.onProgress } : {}));
  } catch (e) {
    const se = asSonbal(e);
    steps.push({ step: "convert", via: format, ok: false, cause: se.cause, detail: se.message });
    if (!original) throw new SonbalError(se.cause, se.message, { ...se.extra, steps, next_steps: convertAdvice(format, se) });
    // The file could not be turned into text, but the caller asked for the file itself: hand it over (never cached).
    const n = `${se.message}; the original file is kept for saving`;
    return { early: { markdown: noteLine(n), final_url: raw.finalUrl, format, via, steps, notes: [n], fetchedAt, original } };
  }
  // Only a page short of text is asked whether it was a frameset (a cause of that, see emptyCauses).
  if (format === "html" && (body.visibleChars ?? 0) < SHORT_TEXT_CHARS && framesetHtml(raw) !== undefined) body.frameset = true;
  return { got: { raw, format, ...(mismatch ? { mismatch } : {}), body, ...(original ? { original } : {}), via, fetchedAt } };
}

/** What `finish` and `readRendered` may add to a result's assembly. */
interface FinishOptions { next_steps?: string[]; cacheable?: boolean; notes?: string[]; retry_in_s?: number; why?: EmptyWhy; failAdvice?: string[] }

/**
 * Puts a converted page together as the read's result: an HTML read that shows no text fails (unless it has content
 * images), one with little text says so on top (W2, W9); `images: none` strips the image links; the result is cut at
 * MAX_RESULT_CHARS. The cache and the original are the caller's.
 */
function assembleResult(args: ReadArgs, steps: Step[], g: Got, lead: string[], o2: FinishOptions): ReadResult {
  const { raw, format, body } = g;
  // An HTML read that shows no text fails, unless it has content images; one with little text says so on top (W2, W9).
  // Text, JSON and files are exempt. A failure is never cached.
  const extraNotes = [...(o2.notes ?? [])];
  let shortNote: string | undefined;
  if (format === "html" && body.visibleChars !== undefined && body.visibleChars < SHORT_TEXT_CHARS) {
    const causes = emptyCauses({
      frameset: o2.why?.frameset === true || body.frameset === true,
      ...(body.needReason !== undefined && !body.login && !body.botCheck && !body.membersOnly ? { renderReason: body.needReason } : {}),
      login: o2.why?.login === true || body.login === true || body.membersOnly === true,
      botCheck: o2.why?.botCheck === true || body.botCheck === true,
      refused: o2.why?.refused === true,
      budgetOver: o2.why?.budgetOver === true,
      rendered: g.rendered === true,
    });
    if (body.visibleChars > 0) shortNote = shortTextNote(body.visibleChars, causes[0]);
    else if (Math.max(body.meaningfulImages ?? 0, g.meaningfulImages ?? 0) > 0) extraNotes.push(IMAGES_NO_TEXT);
    else throw new SonbalError("upstream_error", `${NO_TEXT}${causes.length ? ` (likely: ${causes.join(", ")})` : ""}`, { steps, ...(o2.next_steps?.length || o2.failAdvice?.length ? { next_steps: [...new Set([...(o2.next_steps ?? []), ...(o2.failAdvice ?? [])])] } : {}) });
  }
  const top = [...(shortNote !== undefined ? [shortNote] : []), ...(g.mismatch ? [g.mismatch] : []), ...lead, ...(g.lead ?? [])];
  let markdown = withLead(top, body.markdown);
  let images = body.images;
  if (args.images === "none") {
    markdown = format === "image" ? `[image](${mdUrl(raw.finalUrl)})` : stripImages(markdown);
    images = [];
  }
  const notes = [...top, ...extraNotes, ...body.notes, ...(g.notes ?? [])];
  markdown = capResult(markdown, notes);
  const next = [...new Set([...(body.next_steps ?? []), ...(o2.next_steps ?? [])])];
  return {
    markdown, ...(body.title ? { title: body.title } : {}), final_url: raw.finalUrl, format, via: g.via, steps, notes, fetchedAt: g.fetchedAt,
    ...(images.length ? { images } : {}), ...(next.length ? { next_steps: next } : {}),
    ...(o2.retry_in_s !== undefined ? { retry_in_s: o2.retry_in_s } : {}),
  };
}

export interface ReadOptions {
  signal?: AbortSignal;
  /** Told what takes long (a browser read, the browser module's download), for the caller's progress reports. */
  onProgress?: (msg: string) => void;
  /** The list the read's steps are appended to, so the caller can show them while the read is still running. */
  steps?: Step[];
}

/** A page or file as read (directly or in a browser) and converted, with what the result needs to be put together. */
interface Got {
  raw: RawResponse; format: WebFormat; mismatch?: string; body: Body; original?: ReadResult["original"];
  /** "direct" or the renderer's id. */
  via: string;
  fetchedAt: number;
  /** Every address read (redirects and a followed <meta refresh> included): the PC-side flag and the hosts checked on a cache hit. */
  visited: string[];
  /** Notes that change how the text reads (on top of it), and notes for `notes` only. */
  lead?: string[];
  notes?: string[];
  /** Read in a browser, whether through the egress filter, and which browser (see WebCacheEntry). */
  rendered?: boolean;
  filtered?: boolean;
  renderedBy?: WebCacheEntry["renderedBy"];
  /** Content images the browser counted in the page and its frames (more than the converted HTML shows: loaded sizes). */
  meaningfulImages?: number;
}

/** What else is known about a page that shows little or no text, beyond its own body (see emptyCauses). */
interface EmptyWhy { frameset?: boolean; login?: boolean; botCheck?: boolean; refused?: boolean; budgetOver?: boolean }

/**
 * A renderer that did not give the page: why, for the Note, the advice and the final failure. `skipped`: the renderer
 * could not take the read (the extension's error with extra.skip: not installed, an excluded host, ...).
 */
interface RenderFailure {
  via: string;
  /**
   * `refused`: a static block page (SITE_REFUSED): no check to pass, so no browser_open advice and no cooldown.
   * `blocked`: skipped, the renderer's network rests on the site after it blocked that network (block-rest.ts).
   */
  kind: "cooldown" | "bot_check" | "refused" | "blocked" | "login" | "not_found" | "no_browser" | "no_pc" | "skipped" | "error";
  detail: string;
  error: SonbalError;
  /** The renderer is the user's own browser (authoritative): its advice is to act in that browser. */
  own?: boolean;
}

/** Failure kinds that make way for another renderer's own cause as the main failure. */
const SECONDARY_KINDS = new Set<RenderFailure["kind"]>(["cooldown", "blocked", "no_pc", "skipped"]);
/** Skips that hold for the next 5 minutes (settings), so a server-HTML fallback after them may be cached. */
const STABLE_SKIPS = new Set<FailureExtra["extension"]>(["not_installed", "excluded", "dedicated", "deny"]);

/** A renderer's page or file as a direct answer would carry it. The browser's HTML is UTF-8 already (its <meta charset> no longer applies). */
function renderedRaw(res: RenderResult): RawResponse | undefined {
  const common = { finalUrl: res.final_url, status: res.status, redirects: [], elapsedMs: 0 };
  if (res.kind === "file" && res.file) {
    const type = res.file.mime.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
    return { ...common, contentType: type, contentTypeHeader: res.file.mime, ...(res.file.name ? { filename: res.file.name } : {}), bytes: res.file.bytes };
  }
  if (res.html === undefined) return undefined;
  return { ...common, contentType: "text/html", contentTypeHeader: "text/html; charset=utf-8", bytes: new TextEncoder().encode(res.html) };
}

/** What to do after the renderers failed: their own advice, the browser_open one after a bot check or a sign-in page. */
function renderAdvice(failures: RenderFailure[], url: string): string[] {
  const out: string[] = [];
  for (const f of failures) {
    if (f.kind === "skipped" || f.kind === "blocked") continue;   // the extension's own advice is added by the reader (install once per session)
    const passCheck = f.own ? ownPassCheckAdvice(url) : passCheckAdvice(url);
    if (f.kind === "bot_check") out.push(passCheck);
    else if (f.kind === "refused") out.push(SITE_REFUSED_ADVICE);
    else if (f.kind === "cooldown") out.push(passCheck, COOLDOWN_ADVICE);
    else if (f.kind === "login") out.push(f.own ? ownSignInAdvice(url) : signInAdvice(url));
    else if (f.error.extra.next_steps?.length) out.push(...f.error.extra.next_steps);
    else if (f.kind === "error" && f.error.cause === "unreachable") out.push(RENDER_RETRY_ADVICE);
  }
  return [...new Set(out)];
}

/**
 * Whether a server-HTML fallback may be cached: only when the browser read failed for a reason that holds for the
 * next 5 minutes (no browser found, no renderer set up). A bot check, a cooldown, a sign-in page, no PC to render on or a
 * failure that may pass (a browser still being prepared, a crash, a timeout) is tried again on the next call.
 */
const fallbackCacheable = (failures: RenderFailure[]): boolean =>
  failures.every((f) => f.kind === "no_browser" || (f.kind === "skipped" && STABLE_SKIPS.has(f.error.extra.extension)));

/** `r` with `more` next_steps (advice for this session only, so never in the cached copy). */
function withAdvice(r: ReadResult, more: string[]): ReadResult {
  if (more.length === 0) return r;
  return { ...r, next_steps: [...new Set([...(r.next_steps ?? []), ...more])] };
}

/** The failure's extra without the renderer-internal skip flag. */
function publicExtra(extra: FailureExtra): FailureExtra {
  const out = { ...extra };
  delete out.skip;
  delete out.final;
  return out;
}

/** The notes a rendered page's own signals give (a sign-in page, a bot check, a not-found page): said, not failed. */
function signalNotes(b: Body): string[] {
  return [
    ...(b.login ? ["the page asks to sign in (a sign-in page)"] : []),
    ...(b.membersOnly ? ["the page shows a members-only notice (the account may not be signed in here)"] : []),
    ...(b.botCheck ? ["the page is a bot check"] : []),
    ...(b.notFound ? [NOT_FOUND_NOTE] : []),
  ];
}

/**
 * A page a browser already rendered (a control tab's snapshot) as read_url would answer it: the same conversion
 * (`convertAnswer`), image list, `images: none` and size cap as read_url's render path, and the same failure for a page
 * that shows nothing. What the page is (a sign-in page, a bot check, a not-found page, a members-only notice) is a note,
 * not a failure: the tab shows it to the user as it is. `o.via` names where the page came from (default "tab"); `o.steps`
 * is the list the steps are appended to.
 */
export async function readRendered(core: Core, r: RenderResult, args: ReadArgs, _session: SessionInfo, o: { via?: string; steps?: Step[] } = {}): Promise<ReadResult> {
  const steps: Step[] = o.steps ?? [];
  const via = o.via ?? "tab";
  const raw = renderedRaw(r);
  if (!raw) throw new SonbalError("upstream_error", "the browser gave neither a page nor a file", { steps });
  let rule: WebRule | undefined;
  try { rule = core.webRules.match(new URL(r.final_url))?.rule; } catch { /* an address that is none has no rule */ }
  steps.push({ step: "render", via, ok: true, detail: `${r.status > 0 ? `${r.status} ` : ""}${raw.contentType}, ${raw.bytes.length} bytes` });
  // The page is in the user's own browser: any site may be one they are signed in to.
  const c = await convertAnswer({ core, args, rule, steps, loginHost: () => true }, raw, via, core.clock.now(), false, true, r.kind === "html" ? r.frames : undefined);
  if ("early" in c) return c.early;
  const g: Got = { ...c.got, visited: [r.final_url], rendered: true, ...(r.meaningfulImages !== undefined ? { meaningfulImages: r.meaningfulImages } : {}) };
  return assembleResult(args, steps, g, [], { notes: [...signalNotes(g.body), ...(r.notes ?? [])] });
}

/**
 * Reads one address. Throws a SonbalError whose `extra.steps` lists the attempts when nothing could be read; the
 * result of a read that worked is cached for 5 minutes (without `original`).
 */
export async function readUrl(core: Core, args: ReadArgs, session: SessionInfo, o: ReadOptions = {}): Promise<ReadResult> {
  const startedAt = core.clock.now();
  /** The same moment in real time: the browser steps' deadlines are epoch ms on this clock (fake timers drive it in tests). */
  const startedReal = Date.now();
  const u = parseAddress(args.url);
  const attached = session.route === "attached";
  // A hub renders on attached PCs (an attached PC's session only exists on a hub).
  const hub = core.nodeJobs !== undefined || attached;
  if (attached && isPcSideAddress(u) && pcFetchNode(core, session) === undefined) throw bad(PC_SIDE_REFUSAL);
  refuseAdminPage(core, u.href, []);
  const pluginRenderers = core.plugins.renderers();
  checkVia(args.via, args.render, hub, pluginRenderers.map((r) => r.plugin.manifest.id));
  const use = core.config.get().web.browser.use;
  if (args.via === "local" && use === "extension") {
    throw bad('via "local" reads in the dedicated window, which web.browser.use: extension rules out; leave via out or use via "browser"');
  }

  const steps: Step[] = o.steps ?? [];
  const failWith = (e: SonbalError, extra: FailureExtra = {}): SonbalError => new SonbalError(e.cause, e.message, { ...e.extra, ...extra, steps });

  // The rule comes before the cache: its rewritten address is checked like the one asked for.
  const matched = core.webRules.match(u);
  const rule = matched?.rule;
  const target = matched?.url ?? u.href;
  if (matched) {
    steps.push({ step: "rule", via: matched.rule.id, ok: true, detail: target !== u.href ? `address rewritten to ${target}` : "site rule applied" });
    if (attached && pcSide(target) && pcFetchNode(core, session) === undefined) throw bad(`${PC_SIDE_REFUSAL} (the site rule ${matched.rule.id} points to ${new URL(target).hostname})`, steps);
    refuseAdminPage(core, target, steps);
  }

  // An attached session's PC fetches PC-side addresses (and, with via "pc", any address) itself, when it takes web.fetch.
  // Decided on the address after the site rule: a rewrite to a PC-side address is the PC's, never the hub's own.
  const fetchNode = attached && (pcSide(target) || args.via === "pc") ? pcFetchNode(core, session) : undefined;
  if (attached && pcSide(target) && fetchNode === undefined) throw bad(PC_SIDE_REFUSAL, steps);

  const host = hostOf(target);
  // The renderers this read may use, in order: on a hub the PCs and the hub's own browser (hubRenderers). web.browser.use
  // chooses between this daemon's own browsers (a PC applies its own setting); via "local" (on a hub also "server": the
  // hub's own browser) and via "pc" keep one kind.
  // Plugin renderers come after these (design 6.3 item 5): via "plugin:<id>" uses that one alone, and web.browser.use
  // does not choose among them.
  const allowed = (r: Renderer): boolean => (args.via.startsWith(PLUGIN_PREFIX) ? r.id === args.via
    : r instanceof PluginRenderer ? args.via === "auto" || args.via === "direct"
    : args.via === "local" ? r.id === "local" : args.via === "server" ? r.id === "local" || r.id === "extension" : args.via === "pc" ? r.id === "pc"
    : r.id === "pc" || (use === "extension" ? r.id === "extension" : use === "dedicated" ? r.id !== "extension" : true));
  // A read served by the session's PC renders only there: not on another PC (a sign-in PC) nor in the hub's browser,
  // which would load a PC-side address on the wrong network.
  const ownPcOnly = (r: Renderer): boolean => fetchNode === undefined || r instanceof PcUnavailable || (r instanceof PcRenderer && r.node.id === fetchNode);
  const renderers: Renderer[] = [...(hub ? hubRenderers(core, session, host) : core.renderers), ...pluginRenderers].filter(allowed).filter(ownPcOnly);
  // via "server" (or "local") on a hub names the hub's own browser: one that has none says so, with what gives it one.
  if (core.nodeJobs !== undefined && (args.via === "server" || args.via === "local") && !core.renderers.some((r) => r.id === "local") && !(args.via === "server" && core.extension.paired())) {
    throw new SonbalError("unreachable", HUB_NO_BROWSER, { setting: "web.browser.path", next_steps: [HUB_BROWSER_ADVICE], steps });
  }
  // While the user's own browser reads (an extension is paired and in use, or a PC whose own browser renders), any site
  // may be one the user is signed in to there: a members-only notice is looked for on every host, not only on the
  // recorded login hosts (design 4, 5.4 and section 7).
  const ownBrowser = (!attached && use !== "dedicated" && core.renderers.some((r) => r.id === "extension") && core.extension.paired())
    || renderers.some((r) => r instanceof PcRenderer && r.ownBrowser);

  const key = cacheKey(u, args, fetchNode);
  if (!args.fresh && !args.save_original) {
    const hit = core.webCache.get(key);
    // A result that came from a PC-side address (here, on the hub) is never handed to an attached PC's session. Under
    // network.private_addresses: deny, a result read through a private address is not served either (a switch or a
    // lock takes effect at once, not after 5 minutes): its hosts are checked again, and the read goes to the network.
    // A rendered page reaches an attached PC's session only when its own PC rendered it, or the PC that recorded the
    // site's sign-in (where its read goes first): never one of this daemon's own browser (its scripts ran on this
    // machine's network) nor another PC's (that PC's sign-ins and network). Under deny only a page rendered through the
    // egress filter is served: the hosts list misses the browser's own redirects and subresources, so it cannot be
    // checked again.
    const denied = core.config.get().network.private_addresses === "deny";
    const by = hit?.renderedBy;
    const ownRender = by !== undefined && by !== "self"
      && (by === `pc:${session.node}` || core.loginHosts.whereOf(host) === `node:${by.slice("pc:".length)}`);
    const usable = hit && !(attached && ((hit.pcSide && fetchNode === undefined) || (hit.rendered && !ownRender)))
      && !(denied && hit.rendered && !hit.filtered)
      && !(denied && (hit.pcSide || (await Promise.all(hit.hosts.map((h) => core.isPrivateHost(h)))).some(Boolean)));
    if (hit && usable) {
      const r = copy(hit.result);
      return { ...r, steps: [{ ...CACHE_STEP }, ...r.steps], cached: true };
    }
  }

  // A site that blocked this network (ruling R3): nothing is requested there until the rest ends, by any via and with
  // fresh: true too (a cache hit above is still served). The network is the session's PC's when its PC fetches the read.
  const rests = BlockRests.of(core);
  const directNet = fetchNode !== undefined ? pcNetwork(fetchNode) : SELF_NETWORK;
  // Fetched on the PC, the redirects were followed there, on its own network: only the hub's admin page is refused.
  const fetchVia = fetchNode !== undefined ? "pc" : "direct";
  const timeZone = core.config.get().timezone;
  const restFailure = (rest: Rest, httpStatus?: number, resting = true, pcHolds = false): SonbalError => {
    const b = blockFailure(rest, timeZone, resting, pcHolds);
    return new SonbalError("rate_limited", b.message, { retry_in_s: b.retry_in_s, next_steps: b.next_steps, steps, ...(httpStatus !== undefined ? { http_status: httpStatus } : {}) });
  };
  /** The rest's refusals, which pass a fetch's error handling as they are (their step is pushed already). */
  const restRefusals = new WeakSet<SonbalError>();
  /** Fails the read at once when this network rests on `h`: its step says so, and no request is sent. */
  const restCheck = (h: string): void => {
    const rest = h === "" ? undefined : rests.active(directNet, h);
    if (!rest) return;
    steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: blockSkipDetail(rest.leftMs) });
    const e = restFailure(rest);
    restRefusals.add(e);
    throw e;
  };
  /** The network a renderer reads from: an attached PC's own, else this daemon's. */
  const netOf = (r: Renderer): string => (r instanceof PcRenderer ? pcNetwork(r.node.id)
    : r instanceof PluginRenderer && r.plugin.manifest.network === "remote" ? r.id : SELF_NETWORK);
  // The direct fetch's network rests on the host: the read fails at once, unless a renderer on another network (an
  // attached PC whose own network does not rest) may read the page; then only the direct fetch and the renderers on
  // the resting network are skipped.
  const directRest = rests.active(directNet, host);
  if (directRest) {
    steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: blockSkipDetail(directRest.leftMs) });
    const mayRenderHere = args.render !== "never" && args.via !== "direct" && rule?.render !== "never";
    const elsewhere = mayRenderHere && renderers.some((r) => !(r instanceof PcUnavailable) && netOf(r) !== directNet && rests.active(netOf(r), host) === undefined);
    if (!elsewhere) throw restFailure(directRest);
  }
  /** Starts the rest after a block answer and returns the read's failure: the answer itself is never content. */
  const blockedBy = async (network: string, h: string, why: string, retryAfterS?: number, httpStatus?: number): Promise<SonbalError> => {
    const { rest, saved, resting } = rests.start(network, h, why, retryAfterS);
    await saved;
    return restFailure(rest, httpStatus, resting);
  };
  /** A PC refused a job because its own network rests on the host: the same rest is kept here for that PC's network. */
  const mirrored = async (network: string, h: string, e: SonbalError): Promise<{ rest: Rest; resting: boolean; pcHolds: true }> => {
    const { rest, saved, resting } = rests.mirror(network, e.extra.block_rest!.host ?? h, e.extra.block_rest!.why, e.extra.retry_in_s ?? BLOCK_REST_MS / 1000);
    await saved;
    return { rest, resting, pcHolds: true };
  };

  /** Sniffs and converts one answer (direct or rendered); `early` is a result that ends the read (an unconvertible file kept for saving). */
  const convertRaw = (raw: RawResponse, via: string, fetchedAt: number, canRefresh: boolean, rendered: boolean, frames?: HtmlFrame[]): ReturnType<typeof convertAnswer> =>
    convertAnswer({
      core, args, rule, steps, ...(o.onProgress ? { onProgress: o.onProgress } : {}),
      // A signed-in site (a rule with login: true, or a domain a browser_open window recorded), by the address asked
      // for or the one the answer came from (a redirect to a sign-in host); every site while the user's own browser reads.
      loginHost: (r) => ownBrowser || rule?.login === true || core.loginHosts.has(hostOf(target)) || core.loginHosts.has(hostOf(r.finalUrl)),
    }, raw, via, fetchedAt, canRefresh, rendered, frames);

  /** Puts the result together, caches it when it may be, and returns it. */
  const finish = (g: Got, lead: string[] = [], o2: FinishOptions = {}): ReadResult => {
    const { body } = g;
    const result = assembleResult(args, steps, g, lead, o2);
    if (body.cacheable && o2.cacheable !== false) {
      const hosts = [...new Set(g.visited.map(hostOf).filter((h) => h !== ""))];
      core.webCache.set(key, {
        result: copy(result), pcSide: g.visited.some(pcSide), hosts,
        ...(g.rendered ? { rendered: true, filtered: g.filtered === true, renderedBy: g.renderedBy ?? "self" } : {}),
      }, WEB_CACHE_TTL_S);
    }
    return g.original ? { ...result, original: g.original } : result;
  };

  // 1. The direct read, unless a browser route was asked. Every redirect is checked like the first address, before it is followed.
  const mayRender = args.render !== "never" && args.via !== "direct" && rule?.render !== "never";
  const hop = fetchNode !== undefined ? (next: string): void => refuseAdminPage(core, next, steps) : hopCheck(core, attached, steps);
  const visited: string[] = [];
  let direct: Got | undefined;
  /**
   * The direct read failed in a way a browser may get past (spec 2.4). `markFirst`: a browser success then marks the
   * site "browser first" (a bot refusal, a redirect loop: ruling W10); other failures leave no mark.
   */
  let directError: SonbalError | undefined;
  let markFirst = false;
  /** The last address the direct fetch went to (a redirect's, once a hop was followed): the one a failure is about. */
  let lastAddress = target;
  let directFailedAt = target;
  // A redirect to a host this network rests on is not followed.
  const tracked = (next: string): void => { hop(next); restCheck(hostOf(next)); lastAddress = next; };
  /** The direct read met the site's bot protection (a 401, 403, ... page): a browser's static refusal then starts a rest. */
  let directRefused = false;
  // A site that punishes non-browser requests (a rule's direct: false, or one whose bot protection refused the direct
  // read before while a browser read it: ruling R38) is read in the browser first: the direct request alone can get this
  // network blocked there for a while, the user's own browser included. Only when a browser can read here.
  const browserFirst = Cooldowns.shared(core.kv, core.clock, (m) => core.log.warn(m), { ns: BROWSER_FIRST_NS, durationMs: BROWSER_FIRST_MS });
  const canRender = renderers.some((r) => !(r instanceof PcUnavailable));
  const skipDirect = args.via === "auto" && mayRender && canRender
    && (rule?.direct === false || browserFirst.active("direct", host) !== undefined);
  if (skipDirect && directRest === undefined) {
    steps.push({ step: "fetch", via: "direct", ok: false, cause: "skipped", detail: rule?.direct === false
      ? `skipped (the site rule ${rule.id} reads this site in the browser first)`
      : "skipped (this site's bot protection refused a direct read before; read in the browser first)" });
  }
  if (!RENDER_VIAS.has(args.via) && !args.via.startsWith(PLUGIN_PREFIX) && !skipDirect && directRest === undefined) {
    let next = target;
    let refreshed = false;
    for (;;) {
      let raw: RawResponse;
      lastAddress = next;
      if (next !== target) restCheck(hostOf(next));   // a <meta refresh> to a resting host
      try {
        raw = fetchNode !== undefined
          ? await pcFetchRaw(core, fetchNode, next, { hop: tracked, ...(o.signal ? { signal: o.signal } : {}) })
          : await fetchRaw(core, next, { hop: tracked, deadline: startedAt + READ_BUDGET_MS, ...(o.signal ? { signal: o.signal } : {}) });
      } catch (e) {
        const se = asSonbal(e);
        if (restRefusals.has(se)) throw se;
        // The session's PC refused: its own network rests on the host. The hub keeps that rest for the PC's network.
        if (fetchNode !== undefined && se.extra.block_rest) {
          const m = await mirrored(directNet, hostOf(lastAddress) || host, se);
          steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: blockSkipDetail(m.rest.leftMs) });
          throw restFailure(m.rest, undefined, m.resting, m.pcHolds);
        }
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: se.cause, detail: se.message, code: stepCode(se, isBadPcAnswer(se)) });
        // A redirect loop goes to the browser, which keeps the cookies the hops set, and marks the site browser first
        // after a browser success (as a bot refusal does).
        if (mayRender && se.extra.redirect_loop) { directError = se; markFirst = true; break; }
        // A network error goes to a browser that can read here, judged on the address that failed (P5).
        if (mayRender && canRender && routeOfError(se, lastAddress) === "browser") { directError = se; directFailedAt = lastAddress; break; }
        throw failWith(se);
      }
      // A block answer (ruling R2), whatever its type or status, fails the read and makes this network rest on the host.
      const answeredBy = hostOf(raw.finalUrl) || hostOf(next);
      const quote = networkBlockQuote(raw, next);
      if (quote !== undefined) {
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: `${raw.status}: ${quote}`, code: String(raw.status) });
        throw await blockedBy(directNet, answeredBy, `it answered ${raw.status}: ${quote}`, raw.retryAfterS, raw.status);
      }
      // A 429 that does not say how long to wait, twice (the second to a request sent after the first came back).
      if (raw.status === 429 && !raw.siteWait) {
        const started = rests.tooManyRequests(directNet, answeredBy, raw.sentMark ?? rests.sendMark());
        if (started) {
          steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "rate_limited", detail: `429: ${errorText(raw) || "too many requests"}`, code: "429" });
          await started.saved;
          throw restFailure(started.rest, 429, started.resting);
        }
      }
      if (raw.status >= 400) {
        const se = statusFailure(raw, steps, fetchVia);
        visited.push(next, ...raw.redirects, raw.finalUrl);
        const route = mayRender ? routeOfStatus(raw) : "final";
        // A browser may get past the bot protection; an HTML error page may be one the site gives programs only.
        if (route === "bot") { directError = se; markFirst = true; directRefused = true; break; }
        if (route === "browser" && canRender) { directError = se; break; }
        throw se;
      }
      if (raw.status >= 300) {
        // Redirects with a Location were followed; one left over had none, or one that is not an address. Its body is no content.
        steps.push({ step: "fetch", via: fetchVia, ok: false, cause: "upstream_error", detail: `${raw.status} without a usable Location`, code: STEP_CODES.noLocation });
        throw new SonbalError("upstream_error", `the site answered a redirect (${raw.status}) without a usable Location`, { http_status: raw.status, steps });
      }
      steps.push({ step: "fetch", via: fetchVia, ok: true, detail: fetchDetail(raw) });
      const fetchedAt = core.clock.now();
      visited.push(next, ...raw.redirects, raw.finalUrl);
      // A frameset page has no text of its own: its same-origin frames are fetched through the same guards (W1).
      let frames: HtmlFrame[] | undefined;
      const pageHtml = framesetHtml(raw);
      if (pageHtml !== undefined) {
        const got = await fetchFrames(core, raw.finalUrl, pageHtml, {
          hop, via: fetchVia, deadline: startedAt + FRAMES_BUDGET_MS, ...(o.signal ? { signal: o.signal } : {}),
          fetch: (url, signal) => fetchNode !== undefined
            ? pcFetchRaw(core, fetchNode, url, { hop, signal })
            : fetchRaw(core, url, { hop, signal }),
        });
        steps.push(got.step);
        visited.push(...got.visited);
        frames = got.frames;
      }
      const c = await convertRaw(raw, fetchVia, fetchedAt, !refreshed, false, frames);
      if ("early" in c) return c.early;
      if (c.got.body.notFound && args.render !== "always") {
        // The page converted, but it is the site's not-found page: its convert step says so instead of a second one.
        const notFoundStep: Step = { step: "convert", via: "html", ok: false, cause: "upstream_error", detail: NOT_FOUND_NOTE, code: STEP_CODES.soft404 };
        const last = steps[steps.length - 1];
        if (last?.step === "convert" && last.ok) steps[steps.length - 1] = notFoundStep; else steps.push(notFoundStep);
        throw new SonbalError("upstream_error", NOT_FOUND_NOTE, { steps, next_steps: [NOT_FOUND_ADVICE, NOT_FOUND_KEEP] });
      }
      // A page with little text that sends the reader on with <meta refresh> is followed once, checked like a redirect.
      const refresh = c.got.body.refresh;
      if (!refresh) { direct = { ...c.got, visited }; break; }
      refreshed = true;
      steps.push({ step: "refresh", via: fetchVia, ok: true, detail: `the page has a <meta refresh> to ${refresh} and little text; followed` });
      hop(refresh);
      next = refresh;
    }
  }

  const reason = direct?.body.renderReason;
  if (direct && reason !== undefined && args.via === "direct") {
    return finish(direct, [`this page needs a browser to show its content (${reason}); via "direct" reads the server HTML only`]);
  }
  if (direct && (reason === undefined || !mayRender)) return finish(direct);

  // 2. The renderers, in order (design 6.3; design 4, 5.4): a cooling-down one is skipped, a bot check it cannot wait
  // out starts its cooldown, and the next one is tried; one that cannot take the read (extra.skip) makes way for the
  // next. The user's own browser (an authoritative renderer) has the last word: a sign-in page, members-only notice or
  // bot check it loaded ends the loop.
  const cooldowns = Cooldowns.shared(core.kv, core.clock, (m) => core.log.warn(m));
  const failures: RenderFailure[] = [];
  /** Records a renderer's failure: its step (at `at` in `steps`, by default last) and its failure. */
  const failed = (r: Renderer, kind: RenderFailure["kind"], cause: SonbalError["cause"], detail: string, error?: SonbalError, at = steps.length): void => {
    // A browser read that failed after timing some stages (the extension at its deadline): they stay in its step.
    const stages = error?.extra.stages;
    steps.splice(at, 0, {
      step: "render", via: r.id, ok: false, cause, detail: stages?.length && !detail.includes(STAGES_SEP) ? `${detail}${STAGES_SEP}${stagesText(stages)}` : detail,
      ...(stages?.length ? { stages } : {}),
    });
    failures.push({ via: r.id, kind, detail, error: error ?? new SonbalError(cause, detail), ...(r.authoritative ? { own: true } : {}) });
  };
  /** The extension's advice for this session: install it (once per session), accept a pending connection. */
  const extensionAdvice = (): string[] => {
    const skipped = (why: FailureExtra["extension"]): boolean => failures.some((f) => f.kind === "skipped" && f.error.extra.extension === why);
    return [
      ...(skipped("not_installed") && core.extension.adviseInstallOnce(session.id) ? [INSTALL_EXTENSION_ADVICE] : []),
      ...(skipped("pending") ? [ACCEPT_EXTENSION_ADVICE] : []),
    ];
  };
  if (renderers.length === 0) steps.push({ step: "render", via: "none", ok: false, cause: "unreachable", detail: NO_RENDERER });
  const req: RenderRequest = {
    url: target, timeout_ms: RENDER_TIMEOUT_MS, max_bytes: core.config.get().web.max_bytes,
    denyPrivate: core.config.get().network.private_addresses === "deny",
    ...(rule?.wait ? { wait: { ...rule.wait } } : {}), ...(o.onProgress ? { onProgress: o.onProgress } : {}),
  };
  /** Set when the budget ran out during a render (the core's clock may not show it: the budget's timer is real time). */
  let budgetOver = false;
  const budgetLeft = (): number => (budgetOver ? 0 : READ_BUDGET_MS - (core.clock.now() - startedAt));
  /** The user's own browser loaded the page and it asked for a sign-in or a check: no other renderer, no server HTML. */
  let ended = false;
  /** The last page a renderer gave with no text and no content image, and whether any such page was a frameset. */
  let emptyGot: Got | undefined;
  let emptyFrameset = false;
  const directWhy = (): EmptyWhy => ({ ...(direct?.body.frameset ? { frameset: true } : {}), ...(direct?.body.login || direct?.body.membersOnly ? { login: true } : {}), ...(direct?.body.botCheck ? { botCheck: true } : {}) });
  /** What the failed attempts say about an empty result: a bot check, the budget. */
  const attemptsWhy = (): EmptyWhy => ({
    ...(failures.some((f) => f.kind === "bot_check") ? { botCheck: true } : {}),
    ...(failures.some((f) => f.kind === "refused") ? { refused: true } : {}),
    ...(failures.some((f) => f.kind === "login") ? { login: true } : {}),
    ...(budgetOver || failures.some((f) => f.detail === BUDGET_SKIPPED || f.detail === BUDGET_STOPPED) ? { budgetOver: true } : {}),
  });
  for (const [at, r] of renderers.entries()) {
    // A PC that cannot take the read (no browser, none online): its failure is the step, and no job is sent.
    if (r instanceof PcUnavailable) { failed(r, "no_pc", r.error.cause, r.error.message, r.error); continue; }
    // The network this renderer reads from: an attached PC's own, else this daemon's.
    const renderNet = netOf(r);
    const netRest = rests.active(renderNet, host);
    if (netRest !== undefined) {
      failed(r, "blocked", "rate_limited", blockSkipDetail(netRest.leftMs), restFailure(netRest));
      continue;
    }
    const rest = args.fresh ? undefined : cooldowns.active(r.id, host);
    if (rest !== undefined) {
      const min = Math.ceil(rest / 60_000);
      failed(r, "cooldown", "rate_limited", `skipped (bot-check cooldown, ${min} min left)`, new SonbalError("rate_limited",
        `${r.label} rests on ${host} for ${min} more min after a bot check it could not wait out`, { retry_in_s: Math.ceil(rest / 1000) }));
      continue;
    }
    const left = budgetLeft();
    if (left < MIN_RENDER_MS) { failed(r, "error", "unreachable", BUDGET_SKIPPED); continue; }
    if (!r.announcesRead) o.onProgress?.(`reading ${host} in ${r.label}`);
    // The budget's end stops the renderer through its signal (a wait for the extension and its read can outlast it).
    const budget = new AbortController();
    const timer = setTimeout(() => { budgetOver = true; budget.abort(); }, left);
    timer.unref?.();
    const signal = o.signal ? AbortSignal.any([o.signal, budget.signal]) : budget.signal;
    let res: RenderResult;
    try {
      // The browser step ends by this epoch time. The user's own browser leaves the next renderer its minimum (P2).
      const later = renderers.slice(at + 1).some((n) => !(n instanceof PcUnavailable));
      const deadline = startedReal + READ_BUDGET_MS - RENDER_MARGIN_MS - extensionReserve(r.id === "extension", later);
      // The user's own browser here is told whether it may pass a warning; an attached PC decides for its own browsers,
      // told whether the site is a signed-in one.
      const signedIn = rule?.login === true || core.loginHosts.has(host);
      const warningPass = r.id === "extension" ? warningPassFor(signedIn, renderers.slice(at + 1)) : undefined;
      res = await r.render({ ...req, timeout_ms: Math.min(RENDER_TIMEOUT_MS, left - RENDER_MARGIN_MS), deadline, ...(warningPass ? { warningPass } : {}), ...(signedIn ? { signedIn } : {}) }, signal);
    } catch (e) {
      const se = asSonbal(e);
      // A final failure (the browser's own block of the page: Safe Browsing) ends the read: no other renderer and no
      // server-HTML fallback, since the page given another way would pass the warning.
      if (se.extra.final) { failed(r, "error", se.cause, se.message, se); throw failWith(new SonbalError(se.cause, se.message, publicExtra(se.extra))); }
      if (o.signal?.aborted) { failed(r, "error", se.cause, se.message, se); throw failWith(new SonbalError(se.cause, se.message, publicExtra(se.extra))); }
      if (budget.signal.aborted) {
        // The stages the browser timed before it was stopped stay in the step; the failure keeps its plain detail.
        failed(r, "error", "unreachable", BUDGET_STOPPED, se.extra.stages ? new SonbalError("unreachable", BUDGET_STOPPED, { stages: se.extra.stages }) : undefined);
        continue;
      }
      if (se.extra.skip) { failed(r, "skipped", se.cause, se.message, se); continue; }
      // The PC refused: its own network rests on the host. The hub keeps that rest; the next renderer may read.
      if (r instanceof PcRenderer && se.extra.block_rest) {
        const m = await mirrored(renderNet, host, se);
        failed(r, "blocked", "rate_limited", blockSkipDetail(m.rest.leftMs), restFailure(m.rest, undefined, m.resting, m.pcHolds));
        continue;
      }
      // HTTP authentication (Basic, Digest, NTLM): a browser asks for the user name and password in a dialog of its own,
      // which a background read never shows, so it fails at once. The user signs in once in their own browser, which
      // then remembers the credentials for the session; another renderer would fail the same way.
      if (/ERR_INVALID_AUTH_CREDENTIALS/.test(se.message)) {
        failed(r, "login", "upstream_error", HTTP_AUTH, se);
        if (r.authoritative) { ended = true; break; }
        continue;
      }
      const blocked = se.extra.blocked?.length ? ` (refused: ${se.extra.blocked.join(", ")})` : "";
      failed(r, se.extra.setting === "web.browser.path" ? "no_browser" : "error", se.cause, `${se.message}${blocked}`, se);
      continue;
    } finally {
      clearTimeout(timer);
    }
    // An attached PC's session read in this daemon's own browser (its PC could not take it): a page that went to a local
    // or private address there reached the hub's network, refused as a redirect of the direct read is (hopCheck).
    // Frames on such an address are dropped.
    if (attached && r.id !== "pc") {
      if (pcSide(res.final_url)) {
        const to = hostOf(res.final_url);
        failed(r, "error", "bad_request", `the page went to ${to} in the browser (an address on the hub's network)`);
        throw bad(`${PC_SIDE_REFUSAL} (the page went to ${to} in ${r.label})`, steps);
      }
      if (res.frames?.some((f) => pcSide(f.url))) {
        const frames = res.frames.filter((f) => !pcSide(f.url));
        if (frames.length > 0) res.frames = frames; else delete res.frames;
      }
    }
    // A block answer in the browser's page (ruling R2) fails the read and makes the renderer's network rest on the host.
    const shown = renderedRaw(res);
    const shownQuote = shown ? networkBlockQuote({ ...shown, status: res.status > 0 ? res.status : 200 }, target) : undefined;
    if (shownQuote !== undefined) {
      failed(r, "error", "rate_limited", `the site answered ${res.status} in the browser: ${shownQuote}`);
      throw await blockedBy(renderNet, hostOf(res.final_url) || host, `it answered ${res.status} in ${r.label}: ${shownQuote}`, undefined, res.status);
    }
    if (res.challenge === "unresolved") {
      // A static block page is not a check that waiting or a person clears: no cooldown, its own advice. When the direct
      // read from the same network was refused too, the network rests on the host (ruling R3): the next call would only
      // knock again.
      if (res.refused) {
        failed(r, "refused", "upstream_error", SITE_REFUSED);
        // Keyed on the host the page ended on (after its redirects), which is the one that refused.
        if (directRefused && renderNet === directNet) throw await blockedBy(renderNet, hostOf(res.final_url) || host, STATIC_DENY_WHY);
      } else {
        await cooldowns.start(r.id, host);
        failed(r, "bot_check", "upstream_error", BOT_CHECK_UNRESOLVED);
      }
      if (r.authoritative) { ended = true; break; }
      continue;
    }
    // An error page (status 400 or more). The user's own browser's one is still judged: sites serve their sign-in page
    // or members-only notice with 401 or 403, and the dedicated window (without the user's sign-ins) would not do better
    // with any other error either, so the loop ends there. Another renderer's error page makes way for the next one.
    const httpError = res.kind === "html" && res.status >= 400;
    const httpFailed = (at?: number): void => failed(r, "error", "upstream_error", `the site answered ${res.status} in the browser`,
      new SonbalError("upstream_error", `the site answered ${res.status} in ${r.label}`, { http_status: res.status }), at);
    if (httpError && !r.authoritative) { httpFailed(); continue; }
    const raw = shown;
    if (!raw) { failed(r, "error", "upstream_error", "the renderer gave neither a page nor a file"); continue; }
    const blocked = res.blocked?.length ? `; the address filter refused ${res.blocked.join(", ")}` : "";
    const status = res.status > 0 ? `${res.status} ` : "";   // 0: the browser saw no status (a download from a script)
    // An error page's render step is its failure, put here once the page has been judged.
    const renderAt = steps.length;
    if (!httpError) {
      steps.push({
        step: "render", via: r.id, ok: true,
        detail: `${status}${raw.contentType}, ${raw.bytes.length} bytes${res.on ? `; ${res.on}` : ""}${res.challenge === "waited" ? "; a bot check cleared while waiting" : ""}${blocked}${res.deferred ? `; ${res.deferred}` : ""}${res.stages?.length ? `${STAGES_SEP}${stagesText(res.stages)}` : ""}`,
        ...(res.stages?.length ? { stages: res.stages } : {}),
      });
    }
    const fetchedAt = core.clock.now();
    let c: Awaited<ReturnType<typeof convertRaw>>;
    try {
      c = await convertRaw(raw, r.id, fetchedAt, false, true, res.kind === "html" ? res.frames : undefined);
    } catch (e) {
      // Its convert step is in `steps`; the next renderer, or the server HTML, may still do.
      if (!(e instanceof SonbalError)) throw e;
      if (httpError) { httpFailed(renderAt); break; }
      failures.push({ via: r.id, kind: "error", detail: `what the browser gave could not be converted (${e.message})`, error: e });
      continue;
    }
    if ("early" in c) {
      if (httpError) { httpFailed(renderAt); break; }   // an error page is never handed over as the file
      return c.early;
    }
    const b = c.got.body;
    if (b.notFound) {
      failed(r, "not_found", "upstream_error", NOT_FOUND_NOTE, undefined, renderAt);
      if (r.authoritative) { ended = true; break; }
      continue;
    }
    if (b.login || b.membersOnly || b.botCheck) {
      if (b.login) failed(r, "login", "upstream_error", "still a sign-in page in the browser", undefined, renderAt);
      else if (b.membersOnly) failed(r, "login", "upstream_error", "still a members-only notice in the browser", undefined, renderAt);
      else {
        await cooldowns.start(r.id, host);
        failed(r, "bot_check", "upstream_error", "still a bot-check page in the browser", undefined, renderAt);
      }
      if (r.authoritative) { ended = true; break; }
      continue;
    }
    if (httpError) { httpFailed(renderAt); break; }
    const rendered: Got = {
      ...c.got, visited: [...visited, target, res.final_url], rendered: true, filtered: req.denyPrivate,
      renderedBy: r instanceof PcRenderer ? `pc:${r.node.id}` : "self",
      meaningfulImages: Math.max(direct?.body.meaningfulImages ?? 0, res.meaningfulImages ?? 0),
      ...(res.certificate || res.warningPassed || res.blocked?.length
        ? { lead: [...passedNotes(res), ...(res.blocked?.length ? [`the address filter refused some of the page's requests (${res.blocked.join(", ")}); parts of the page may be missing`] : [])] }
        : {}),
      ...(res.challenge === "waited" || res.dialogs?.length || res.notes?.length || res.popups
        ? { notes: [...(res.challenge === "waited" ? ["a bot check cleared by itself while the browser waited"] : []), ...(res.dialogs?.length ? [dialogNote(res.dialogs)] : []), ...(res.popups ? [popupsNote(res.popups)] : []), ...(res.notes ?? [])] }
        : {}),
    };
    // A page with no text and no content image is not a read: the next renderer is tried, and the last empty page is
    // judged (NO_TEXT, with the causes of every attempt) when none does better (spec 2.3, after all routes).
    if (rendered.format === "html" && c.got.body.visibleChars === 0 && Math.max(c.got.body.meaningfulImages ?? 0, res.meaningfulImages ?? 0) === 0) {
      // The page keeps its (ok) render step; the failure is for the causes and the fallback Note.
      failures.push({ via: r.id, kind: "error", detail: EMPTY_RENDER, error: new SonbalError("upstream_error", EMPTY_RENDER), ...(r.authoritative ? { own: true } : {}) });
      emptyGot = { ...rendered, meaningfulImages: res.meaningfulImages ?? 0 };   // judged on this page alone, not the direct read's images
      emptyFrameset ||= c.got.body.frameset === true;
      continue;
    }
    await cooldowns.clear(r.id, host);
    // The direct read met the site's bot protection (or a redirect loop) and a browser got through: the next reads go to
    // the browser first. Any other direct failure leaves no mark, so the next read starts direct again (ruling W10).
    if (markFirst || direct?.body.botCheck) await browserFirst.start("direct", host);
    return withAdvice(finish(rendered, [], { why: directWhy() }), extensionAdvice());
  }
  // 3. Every renderer failed: the server HTML with a Note (not after the user's own browser had the last word), or the
  // failure with each attempt.
  // The direct fetch's network rested on the host and no renderer on another network read it: the rest is the answer,
  // unless a renderer there failed for a cause of its own (a sign-in page, not found), which stays the main failure (the
  // rest is in the steps).
  if (directRest !== undefined && !failures.some((f) => !SECONDARY_KINDS.has(f.kind))) throw restFailure(directRest);
  // A renderer's own cause leads; skips (the extension not installed, ...) follow. Each attempt keeps its step.
  const ordered = [...failures.filter((f) => f.kind !== "skipped"), ...failures.filter((f) => f.kind === "skipped")];
  const causes = ordered.length > 0 ? ordered.map((f) => `${f.via}: ${f.detail}`).join("; ") : NO_RENDERER;
  const advice = renderAdvice(failures, target);
  const more = extensionAdvice();
  const signIn = failures.some((f) => f.kind === "login");
  // Every renderer that gave a page gave an empty one. The server HTML with text or content images still answers (below);
  // a sign-in or not-found page another attempt met is reported as that (below). Otherwise this is an empty read: judged
  // on the last empty page, with the causes of every attempt.
  const directUsable = direct !== undefined && !direct.body.notFound
    && (direct.format !== "html" || (direct.body.visibleChars ?? 0) > 0 || (direct.body.meaningfulImages ?? 0) > 0);
  const notFound = direct?.body.notFound === true || failures.some((f) => f.kind === "not_found");
  if (emptyGot && !ended && !signIn && !directUsable && !notFound) {
    return finish(emptyGot, [], { next_steps: advice, failAdvice: more, why: { ...directWhy(), ...(emptyFrameset ? { frameset: true } : {}), ...attemptsWhy() } });
  }
  if (direct && !signIn && !ended && !notFound) {   // a renderer that met the site's not-found page is believed
    // A cooldown's wait is left out: after passing the check, a fresh read works at once (its advice says so).
    const retries = failures.filter((f) => f.kind !== "cooldown" && f.kind !== "blocked").map((f) => f.error.extra.retry_in_s).filter((s): s is number => s !== undefined);
    return withAdvice(finish(direct, [`rendering failed (${causes}); this is the server HTML only`], {
      next_steps: advice, failAdvice: more, cacheable: fallbackCacheable(failures), why: attemptsWhy(),
      ...(reason !== undefined ? { notes: [`the page needs a browser (${reason})`] } : {}),
      ...(retries.length ? { retry_in_s: Math.min(...retries) } : {}),
    }), more);
  }
  const next = [...new Set([...advice, ...more])];
  if (directError) {
    // A name that did not resolve here is "not found" only when the browser could not resolve it either (W5): a DNS
    // filter may hold back this process alone. Then a browser's advice to call again does not apply.
    const nowhere = directError.extra.net?.kind === "dns"
      && failures.some((f) => NAME_NOT_RESOLVED.test(f.detail) || NAME_NOT_RESOLVED.test(f.error.message));
    const steer = nowhere ? more : next;
    throw new SonbalError(directError.cause, nowhere ? hostNotFound(hostOf(directFailedAt)) : BOTH_FAILED(directError.message, causes), {
      ...directError.extra, steps, ...(steer.length ? { next_steps: steer } : {}),
    });
  }
  // A renderer's own cause is the main failure; a skip, a cooldown or a PC that could not take the read only when
  // there is nothing else.
  const main = failures.find((f) => f.kind === "login") ?? failures.find((f) => !SECONDARY_KINDS.has(f.kind))
    ?? failures.find((f) => f.kind !== "skipped") ?? failures[0];
  if (!main) throw new SonbalError("unreachable", NO_RENDERER, { steps });
  if (signIn) throw new SonbalError("upstream_error", "the page asks to sign in, also in the browser", { steps, next_steps: next });
  if (notFound) throw new SonbalError("upstream_error", NOT_FOUND_NOTE, { steps, next_steps: [...new Set([NOT_FOUND_ADVICE, ...next, NOT_FOUND_KEEP])] });
  // One renderer's own cause (besides skips) is said as it is, as when it was the only renderer.
  const own = failures.filter((f) => f.kind !== "skipped").length;
  const message = own === 1 && main.kind !== "skipped" ? main.error.message : `rendering failed (${causes})`;
  throw new SonbalError(main.error.cause, message, { ...publicExtra(main.error.extra), steps, ...(next.length ? { next_steps: next } : {}) });
}
