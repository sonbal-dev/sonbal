// One answer (fetched or rendered) sniffed and converted to Markdown, and the result put together (design 6.1-6.7).
// Nothing here loads the DOM or document libraries in this thread: conversion and page signals run in the worker.
import { attachedText } from "../attached-text.js";
import type { Core } from "../../core/index.js";
import { safeFileName } from "../../core/save.js";
import { SonbalError } from "../../core/types.js";
import type { WebCacheEntry } from "../cache-entry.js";
import { decodeText } from "../charset.js";
import { dartDocument, dartFiling, isDartFiling } from "../convert/dart.js";
import { portalFile } from "../convert/portal.js";
import { feedMarkdown } from "../convert/feed.js";
import type { HtmlFrame, HtmlSelect } from "../convert/html-types.js";
import { hwp5ToMarkdown } from "../convert/hwp5.js";
import { convert, type Converted } from "../convert/index.js";
import { convertNear } from "../pc-convert.js";
import { isYoutubeVideo, youtubeVideo } from "../convert/youtube.js";
import { isSearchPage, tidySearch } from "../convert/search-page.js";
import { isYoutubeList, youtubeList } from "../convert/youtube-list.js";
import type { RawResponse } from "../fetch.js";
import { lawArticle, onlyArticleHtml } from "../law-article.js";
import { withoutImages } from "../links.js";
import { withoutHiddenMarks } from "../page-snapshot.js";
import { membersOnlyNotice, renderNeed } from "../render-need.js";
import type { WebRule } from "../rules.js";
import { formatMime, sniff, type WebFormat } from "../sniff.js";
import { IMAGES_NO_TEXT, MAX_RESULT_CHARS, NOT_FOUND_ADVICE, NOT_FOUND_NOTE, NO_TEXT, SHORT_TEXT_CHARS, SITE_REFUSED_ADVICE, asSonbal, convertAdvice, emptyCauses, noteLine, shortTextNote, sizeText, thousands, type EmptyWhy, type ReadArgs, type ReadResult, type Step } from "./base.js";
import { framesetHtml } from "./direct.js";
import { DIALOG_REFUSES, DIALOG_SAID } from "./render.js";

function selectOf(rule: WebRule | undefined): HtmlSelect | undefined {
  const x = rule?.extract;
  if (!x) return undefined;
  const s: HtmlSelect = {};
  if (x.main) s.main = x.main;
  if (x.title) s.title = x.title;
  if (x.image_attr) s.imageAttr = x.image_attr;
  if (x.links) s.links = x.links;
  if (x.drop) s.drop = x.drop;
  if (x.last) s.last = x.last;
  return s;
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

const mdUrl = (u: string): string => (/[\s()<>]/.test(u) ? `<${u}>` : u);

export interface Body {
  markdown: string; title?: string; images: string[]; notes: string[];
  /** False for a bot-check or login page: not a successful read, so not cached (design 6.7). */
  cacheable: boolean;
  /** HTML with little text and a short <meta refresh>: the address it sends the reader to. */
  refresh?: string;
  /** Why the read goes on at `refresh`, when the page itself has no <meta refresh>. */
  refreshWhy?: string;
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
  /** What the page's scripts were still to fill in when it was read (see `unfilled`). */
  toFill?: string;
}

/** What a video read from the page's own data leaves out. */
export const YOUTUBE_NOTE = 'the video\'s own data, without its comments and related videos (render: "always" shows them, slower)';

/** What a YouTube page read in a browser is told: the same address costs a tenth without one. */
export const YOUTUBE_PLAIN = "a YouTube page comes cleaner and in about a second without render: \"always\": a video's facts and description, a search or a channel as a list; a browser is needed only for comments, or for more than the list's first part";

/** What a list read from the page's own data is. */
export const youtubeListNote = (n: number): string => `the first ${n} entries, as the page has them before it is scrolled and without the user's sign-in (render: "always" scrolls for more, ten times slower)`;

/** A <meta refresh> is followed only from a page with less visible text than this (the same bar as needing a browser). */
const REFRESH_MAX_TEXT = 600;

const NOTICE_BYTES = 8 * 1024;

/**
 * The words of an answer that is only a script with a message box and a step back (Korean public sites on an address they
 * do not take). Undefined when it is about signing in: the user's browser may be signed in and get the page.
 */
export function noticeOnly(html: string): string | undefined {
  if (!/\bhistory\.(?:back\s*\(|go\s*\(\s*-)|\b(?:window|self|top)\.close\s*\(/.test(html)) return undefined;
  const m = /\balert\s*\(\s*(["'`])((?:\\[^]|(?!\1)[^])*)\1\s*\)/.exec(html);
  const text = m?.[2]!.replace(/\\[nrt]/g, " ").replace(/\\(.)/g, "$1").replace(/\s+/g, " ").trim().slice(0, 300);
  return text === undefined || text === "" || /로그인|로그온|회원|세션|log.?in|sign.?in|session/i.test(text) ? undefined : text;
}

/** A site that lets visitors in by turns and has not let this one in. */
const WAITING_ROOM = /서비스 접속 ?대기 ?중|접속 ?대기 ?(?:순번|인원)|사용자가 많아 접속이 지연|you are now in line|virtual waiting room/i;

/**
 * `canRefresh`: a <meta refresh> may still be followed in this read (once per read). `rendered`: the page comes from a
 * browser, which ran its scripts and refreshes already: it is not judged for a browser again.
 */
async function convertHtml(...a: Parameters<typeof convertPage>): Promise<Body> {
  const [, raw, args, , , , rendered] = a, body = await convertPage(...a);
  return rendered && args.render === "always" && (isYoutubeVideo(raw.finalUrl) || isYoutubeList(raw.finalUrl)) ? { ...body, notes: [YOUTUBE_PLAIN, ...body.notes] } : body;
}
async function convertPage(core: Core, raw: RawResponse, args: ReadArgs, rule: WebRule | undefined, steps: Step[], canRefresh: boolean, rendered: boolean, loginHost: boolean, frames: HtmlFrame[] | undefined): Promise<Body> {
  // A browser's snapshot marks the elements it did not render; direct HTML's attribute of that name is the page's own.
  const opts = { baseUrl: raw.finalUrl, mode: args.mode, contentType: raw.contentTypeHeader, ...(frames?.length ? { frames } : {}), ...(rendered ? { hiddenMarks: true } : {}), ...(args.as_shown ? { asShown: true } : {}) };
  if (!rendered && args.render !== "always" && rule === undefined && isYoutubeVideo(raw.finalUrl)) {
    const video = youtubeVideo(new TextDecoder().decode(raw.bytes));
    if (video) {
      steps.push({ step: "convert", via: "youtube", ok: true });
      return { markdown: video.markdown, title: video.title, images: video.image !== undefined ? [video.image] : [], notes: [YOUTUBE_NOTE], cacheable: true };
    }
  }
  if (!rendered && args.render !== "always" && rule === undefined && isYoutubeList(raw.finalUrl)) {
    const list = youtubeList(new TextDecoder().decode(raw.bytes), raw.finalUrl);
    if (list) {
      steps.push({ step: "convert", via: "youtube", ok: true, detail: `${list.count} entries` });
      return { markdown: list.markdown, title: list.title, images: [], notes: [youtubeListNote(list.count)], cacheable: true };
    }
  }
  if (!rendered && args.render !== "always" && args.mode !== "full" && rule === undefined && isDartFiling(raw.finalUrl)) {
    const page = decodeText(raw.bytes, raw.contentTypeHeader, true), filing = dartFiling(page, raw.finalUrl);
    const only = filing === undefined && canRefresh ? dartDocument(page) : undefined;
    if (only !== undefined) return { markdown: "", images: [], notes: [], cacheable: false, refresh: only, refreshWhy: "the filing is one document, which its page loads with a script" };
    if (filing) {
      steps.push({ step: "convert", via: "dart", ok: true, detail: `${filing.parts} parts` });
      return { markdown: filing.markdown, title: filing.title, images: [], notes: [`the filing's list of ${filing.parts} parts; the text of each is behind its link`], cacheable: true };
    }
  }
  if (rendered && args.mode !== "full") {
    const page = new TextDecoder().decode(raw.bytes), less = onlyArticleHtml(raw.finalUrl, page);
    // So little text is left that the search for the main part would take it for the page's furniture: the article is cut out below.
    if (less !== page) { raw = { ...raw, bytes: new TextEncoder().encode(less) }; opts.mode = "full"; }
  }
  const select = selectOf(rule);
  // Notes that change how the text must be read: first in `notes`, and at the top of the text.
  const lead: string[] = [];
  let conv: Converted = await convertNear(core, raw.bytes, select ? { ...opts, select } : opts);
  if (rule && select && conv.page) {
    const p = conv.page;
    const short = rule.min_text !== undefined && p.contentChars < rule.min_text;
    if (p.mainMissed || short) {
      const found = p.mainMissed ? `its main selector "${select.main}" matched nothing` : `found ${p.contentChars} characters (under min_text ${rule.min_text})`;
      steps.push({ step: "rule", via: rule.id, ok: false, detail: `${found}; converted without the rule's selectors` });
      lead.push(`the site rule ${rule.id}${p.mainMissed ? ":" : ""} ${found}; this is the page converted without it`);
      conv = await convertNear(core, raw.bytes, opts);
    }
  }
  steps.push({ step: "convert", via: "html", ok: true });
  const p = conv.page;
  const said = !rendered && p?.visibleChars === 0 && raw.bytes.length < NOTICE_BYTES ? noticeOnly(decodeText(raw.bytes, raw.contentTypeHeader, true)) : undefined;
  if (said !== undefined) {
    throw new SonbalError("upstream_error", `the site answered with a notice and no page: "${said}"`, { steps, next_steps: ["Check the address and its parameters against the site's own link to the page: a list's links often carry one more value."] });
  }
  const refresh = !rendered && canRefresh && p?.refresh && p.visibleChars < REFRESH_MAX_TEXT && p.refresh !== raw.finalUrl ? p.refresh : undefined;
  // A soft 404 is the site's answer, not a page waiting for its scripts: not read again in a browser. The read fails on
  // it, except with render: "never" (the caller wants the server's page): then it is said on top.
  if (p?.notFound && args.render === "never") lead.push(`${NOT_FOUND_NOTE}; ${NOT_FOUND_ADVICE}`);
  // A table sent as an Excel file (kind.krx.co.kr's list of companies is HTML named .xls) is whole as it came: no script
  // runs in it, and a browser only downloads the same bytes again, to be converted a second time (15 s instead of 7).
  const sheet = /ms-excel|spreadsheet/.test(raw.contentType) && p !== undefined && p.visibleChars >= SHORT_TEXT_CHARS && !p.botCheck && !p.login;
  // A page that is about to be left for its <meta refresh> target is not judged for a browser.
  const need = rendered || refresh || (p?.notFound && args.render !== "always") ? { needed: false } : args.render === "always"
    ? { needed: true, reason: "render: always was asked" }
    : p && !sheet ? renderNeed({ ...(rule ? { rule } : {}), visibleChars: p.visibleChars, ...(p.bodyChars !== undefined ? { bodyChars: p.bodyChars } : {}), ...(p.bodyHead !== undefined ? { bodyText: p.bodyHead } : {}), text: p.textHead, ...(p.toFill !== undefined ? { toFill: p.toFill } : {}), botCheck: p.botCheck, login: p.login, loginHost })
      : { needed: false };
  const article = args.mode === "full" ? undefined : lawArticle(raw.finalUrl, conv.markdown);
  if (article !== undefined) lead.push(article.note);
  const results = args.mode !== "full" && isSearchPage(raw.finalUrl) ? tidySearch(conv.markdown) : undefined;
  if (results !== undefined) conv.notes.push("a search page: each result once, without advertisements and pictures (mode full keeps them); read the address of a result for its text");
  const shownText = article?.markdown ?? results ?? conv.markdown;
  const markdown = [...lead.map(noteLine), ...(shownText ? [shownText] : [])].join("\n\n");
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
    ...(p?.toFill !== undefined ? { toFill: p.toFill } : {}),
  };
}

/** The container of Office files before 2007 (.xls, .doc, .ppt). */
const isOldOffice = (b: Uint8Array): boolean => [0xd0, 0xcf, 0x11, 0xe0].every((x, i) => b[i] === x);

/** Converts an HWP 5 file (it needs the core: its converter is an optional module, run in a child process). */
type HwpConverter = (bytes: Uint8Array) => Promise<Converted>;

async function toMarkdown(core: Core, raw: RawResponse, format: WebFormat, mime: string, args: ReadArgs, rule: WebRule | undefined, steps: Step[], canRefresh: boolean, rendered: boolean, loginHost: boolean, frames: HtmlFrame[] | undefined, hwp?: HwpConverter): Promise<Body> {
  switch (format) {
    case "html": return convertHtml(core, raw, args, rule, steps, canRefresh, rendered, loginHost, frames);
    case "image": return { markdown: `![image](${mdUrl(raw.finalUrl)})`, images: [raw.finalUrl], notes: [], cacheable: true };
    case "json": {
      const text = decodeText(raw.bytes, raw.contentTypeHeader, false);
      try {
        const data: unknown = JSON.parse(text), file = canRefresh ? portalFile(raw.finalUrl, data) : undefined;
        if (file !== undefined) return { markdown: "", images: [], notes: [], cacheable: false, refresh: file, refreshWhy: "the address of the dataset's file" };
        return { markdown: fenced("json", JSON.stringify(data, null, 2)), images: [], notes: [], cacheable: true };
      } catch {
        const n = "the answer is not valid JSON; shown as text";
        return { markdown: withLead([n], tidyText(text)), images: [], notes: [n], cacheable: true };
      }
    }
    case "text": {
      const text = decodeText(raw.bytes, raw.contentTypeHeader, false);
      const feed = args.mode === "full" ? undefined : feedMarkdown(text);
      if (feed === undefined) return { markdown: tidyText(text), images: [], notes: [], cacheable: true };
      steps.push({ step: "convert", via: "feed", ok: true, detail: `${feed.entries} entries` });
      const note = `an RSS or Atom feed, shown as its ${feed.entries} entries${feed.cut > 0 ? ` (${feed.cut} long texts cut: open their links for the whole)` : ""}; mode full: the XML as sent`;
      return { markdown: feed.markdown, ...(feed.title ? { title: feed.title } : {}), images: [], notes: [note], cacheable: true };
    }
    case "binary": throw new SonbalError("bad_request", isOldOffice(raw.bytes)
      ? `this is an old Office file (${/\.(xls|doc|ppt|msg)$/i.exec(new URL(raw.finalUrl).pathname)?.[0]?.toLowerCase() ?? ".xls, .doc or .ppt"}, ${sizeText(raw.bytes.length)}), which is not read as text here; look for the same data as .xlsx, .csv or a page`
      : `this file type cannot be read as text (${mime}, ${sizeText(raw.bytes.length)})`);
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
export async function convertAnswer(c: ConvertCtx, raw: RawResponse, via: string, fetchedAt: number, canRefresh: boolean, rendered: boolean, frames?: HtmlFrame[]):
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
    body = await toMarkdown(core, raw, format, mime, args, rule, steps, canRefresh, rendered, loginHost, frames,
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
export interface FinishOptions { next_steps?: string[]; cacheable?: boolean; notes?: string[]; retry_in_s?: number; why?: EmptyWhy; failAdvice?: string[] }

/**
 * Puts a converted page together as the read's result: an HTML read that shows no text fails (unless it has content
 * images), one with little text says so on top (W2, W9); `images: none` strips the image links; the result is cut at
 * MAX_RESULT_CHARS. The cache and the original are the caller's.
 */
export function assembleResult(args: ReadArgs, steps: Step[], g: Got, lead: string[], o2: FinishOptions): ReadResult {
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
    // With no text of its own, what the page said in a dialog ("no such table") is its answer.
    const said = body.visibleChars === 0 ? g.notes?.find((n) => n.startsWith(DIALOG_SAID)) : undefined;
    if (said !== undefined && DIALOG_REFUSES.test(said)) throw new SonbalError("upstream_error", `the site refused access; ${said}`, { steps, next_steps: [SITE_REFUSED_ADVICE] });
    if (said !== undefined) throw new SonbalError("upstream_error", `${NO_TEXT}; ${said}`, { steps, next_steps: ["Check the address and its parameters: what the page said is above."] });
    if (WAITING_ROOM.test(body.markdown)) throw new SonbalError("upstream_error", "the site has too many visitors now and shows its waiting page instead", { steps, retry_in_s: 120, next_steps: ["Read it again in a few minutes, or use another source (say so)."] });
    if (body.visibleChars > 0) shortNote = shortTextNote(body.visibleChars, causes[0]);
    else if (Math.max(body.meaningfulImages ?? 0, g.meaningfulImages ?? 0) > 0) extraNotes.push(IMAGES_NO_TEXT);
    else throw new SonbalError("upstream_error", `${NO_TEXT}${causes.length ? ` (likely: ${causes.join(", ")})` : ""}`, { steps, ...(o2.next_steps?.length || o2.failAdvice?.length ? { next_steps: [...new Set([...(o2.next_steps ?? []), ...(o2.failAdvice ?? [])])] } : {}) });
  }
  const attached = format === "html" ? attachedText(body.markdown) : undefined;
  if (attached !== undefined) extraNotes.push(attached);
  const top = [...(shortNote !== undefined ? [shortNote] : []), ...(g.mismatch ? [g.mismatch] : []), ...lead, ...(g.lead ?? [])];
  let markdown = withLead(top, body.markdown);
  let images = body.images;
  if (args.images === "none") {
    markdown = format === "image" ? `[image](${mdUrl(raw.finalUrl)})` : withoutImages(markdown);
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

/** A page or file as read (directly or in a browser) and converted, with what the result needs to be put together. */
export interface Got {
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
