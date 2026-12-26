// Page signals: visible text, bot-check pages, login screens, and whether a page needs a real browser to read.
import { isBotCheckText } from "./bot-check.js";
import { isChromeName } from "./chrome-name.js";
import { parseHTML } from "./deps-dom.js";
import { HIDDEN_ATTR } from "./page-snapshot.js";

import { renderNeed } from "./render-need.js";
import type { WebRule } from "./rules.js";

type Doc = ReturnType<typeof parseHTML>["document"];

export const HIDDEN_SELECTOR = "script, style, noscript, template";
export const collapseSpace = (s: string): string => s.replace(/\s+/g, " ").trim();

const END_TAG = /<\/(?:body|html)\s*>/i;
/**
 * A page may close <body> and <html> and go on (a server that puts one whole page into another): a browser keeps reading,
 * the parser drops the rest. Closing tags with an element after them are taken out; the end of the page is its end.
 */
function endOnce(html: string): string {
  const first = html.search(END_TAG);
  if (first === -1) return html;
  let last = html.length;   // the last opening tag of the page
  do last = html.lastIndexOf("<", last - 1); while (last > first && !/[a-z]/i.test(html[last + 1] ?? ""));
  return last <= first ? html : html.slice(0, last).replace(new RegExp(END_TAG, "gi"), "") + html.slice(last);
}

/** Parse a page or a bare fragment (a fragment without <html>/<body> is wrapped so nothing is lost). */
export function parsePage(html: string): Doc {
  const whole = /<(?:html|body)[\s>]/i.test(html);
  const document = parseHTML(whole ? endOnce(html) : `<html><body>${html}</body></html>`).document;
  tidyRoot(document);
  return document;
}

/**
 * <html> holds a <head> and then a <body>, as a browser makes it. The parser keeps what the page wrote (a <meta> before
 * the <head>, a <script> between the two), and then answers document.body with a new empty one: a page without text.
 */
function tidyRoot(document: Doc): void {
  const root = document.documentElement;
  if (root?.localName !== "html") return;
  const kids = Array.from(root.children);
  const head = kids.find((k) => k.localName === "head"), body = kids.find((k) => k.localName === "body" || k.localName === "frameset");
  if (body === undefined) return;
  for (const k of kids) {
    if (k === head || k === body) continue;
    const before = kids.indexOf(k) < kids.indexOf(body);
    if (k.localName === "head" || (before && /^(?:meta|link|script|style|title|base|noscript|template)$/.test(k.localName))) { if (head !== undefined) head.appendChild(k); else k.remove(); }
    else if (before) body.insertBefore(k, body.firstChild); else body.appendChild(k);
  }
}

/** The text a reader would see in a parsed page; removes scripts, styles, noscript and template in place. */
export function documentText(document: Doc): string {
  for (const el of Array.from(document.querySelectorAll(HIDDEN_SELECTOR))) el.remove();
  return collapseSpace((document.body ?? document.documentElement)?.textContent ?? "");
}

export function visibleText(html: string): string { return documentText(parsePage(html)); }

export function isBotCheck(html: string, title?: string, url?: string, text: string = visibleText(html)): boolean {
  return isBotCheckText(text, title, url);
}

// The login word must be the last path segment (/login, /member/login, /nidlogin.login), not just somewhere in the path.
const LOGIN_SEGMENT = /^(?:nid)?(?:login|signin)(?:\.[a-z]+)?$/i;
const NON_FIELD_INPUT = new Set(["hidden", "submit", "button", "image", "reset"]);

/** Whether the address is a sign-in page's own (a sign-in host, or a last path segment such as /login or login.jsp). */
export function isLoginUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.hostname === "accounts.google.com") return true;
    if (u.hostname === "nid.naver.com" && u.pathname.toLowerCase().startsWith("/nidlogin")) return true;
    const last = u.pathname.split("/").filter(Boolean).pop();
    return !!last && LOGIN_SEGMENT.test(last);
  } catch { return false; }   // not a URL: judge by the page alone
}

// A sign-in page that asks for something else first (an organization's domain, an e-mail address) has no password
// field yet and an address of its own (account.kakaocloud.com/domain?redirect_uri=<the console>). It still says what
// it is: its address carries where to go back to after signing in, and its title says sign-in.
const RETURN_PARAM = /^(?:redirect(?:_?ur[il])?|return(?:_?(?:url|to))?|returnto|continue|next|rurl|goto|service|callback(?:_?url)?)$/i;
const SIGN_IN_TITLE = /로그인|sign[\s-]?in|log[\s-]?in|signin|login/i;
/** A page this long with a sign-in title is a content page that offers sign-in, not a sign-in page. */
const SIGN_IN_REDIRECT_MAX_CHARS = 2000;

/** Whether a short page is a sign-in step a site sent the reader to: a return address in its own, a sign-in title. */
export function isSignInRedirect(finalUrl: string, title: string | undefined, visibleChars: number): boolean {
  if (visibleChars >= SIGN_IN_REDIRECT_MAX_CHARS || !SIGN_IN_TITLE.test(title ?? "")) return false;
  try {
    for (const [k, v] of new URL(finalUrl).searchParams) if (RETURN_PARAM.test(k) && /^https?:\/\//i.test(v)) return true;
  } catch { /* not a URL */ }
  return false;
}

/** A password field in a form with at most this many visible fields is a sign-in form (an auction site's has two password fields and five fields in all). */
export const LOGIN_FORM_MAX_FIELDS = 6;
/**
 * A sign-in title: the phrase alone, before a separator ("로그인 - Site"), or followed by "to ..." / "하기", or last after one ("Site | Log in"); Latin
 * words on word boundaries. "Login form tutorial" and "로그인 오류 해결 방법" are articles about signing in, not sign-in pages.
 */
const SIGN_IN_PHRASE = "로그인|(?:sign[ -]?in|log[ -]?in)(?![a-z])";
const SIGN_IN_TITLE_STRICT = new RegExp(String.raw`^\s*(?:${SIGN_IN_PHRASE})(?:\s*(?:$|[-|–—·:]|하기)|\s+to\b)|[-|–—·:]\s*(?:${SIGN_IN_PHRASE})\s*$`, "i");
/** A password field in page chrome (a sidebar or header login box) does not make the page a sign-in page. */
const CHROME_TAGS = "aside, nav, header, [role=navigation], [role=complementary]";
function inPageChrome(el: NonNullable<El>): boolean {
  if (el.closest(CHROME_TAGS)) return true;
  // Below <body>: a class on the body itself (no-sidebar, has-header-image) names the page's layout, not a chrome part.
  for (let n = el.parentElement; n && n.tagName.toUpperCase() !== "BODY" && n.tagName.toUpperCase() !== "HTML"; n = n.parentElement) {
    if (isChromeName(`${n.getAttribute("id") ?? ""} ${n.getAttribute("class") ?? ""}`)) return true;
  }
  return false;
}
const COMMENT_FIELD = /comment|memo|content|reply|댓글|내용/i;
type El = ReturnType<Doc["querySelector"]>;
const isVisibleField = (f: NonNullable<El>): boolean =>
  !NON_FIELD_INPUT.has((f.getAttribute("type") ?? "").toLowerCase()) && !f.hasAttribute("hidden") && f.getAttribute("aria-hidden") !== "true";
const visibleFields = (form: NonNullable<El>): NonNullable<El>[] => Array.from(form.querySelectorAll("input, textarea, select")).filter(isVisibleField);
/** A guest comment form (name, password, comment) on an article: a textarea, or a field named for a comment. */
const isCommentForm = (fields: NonNullable<El>[]): boolean => fields.some((f) => f.tagName === "TEXTAREA" || (f.tagName === "INPUT" &&
  COMMENT_FIELD.test(`${f.getAttribute("name") ?? ""} ${f.getAttribute("id") ?? ""} ${f.getAttribute("placeholder") ?? ""}`)));
const inCommentForm = (p: NonNullable<El>): boolean => { const form = p.closest("form"); return !!form && isCommentForm(visibleFields(form)); };

/**
 * Whether the page is a sign-in page. Only password fields of the page itself count: not in a template (a large app
 * page carries its sign-in dialog's markup there), not in an element the browser did not render (HIDDEN_ATTR, honoured only
 * with `o.hiddenMarks`, for a browser's snapshot: a hidden login modal) and not in page chrome (a sidebar or header login box). One outside a
 * guest comment form, with a sign-in phrase in the title or the first main heading, makes a sign-in page at any length;
 * otherwise a short page, or one with such a field in a form of at most LOGIN_FORM_MAX_FIELDS visible fields.
 */
export function isLoginPage(finalUrl: string, html: string, visibleChars: number, title?: string, o: { hiddenMarks?: boolean } = {}): boolean {
  if (isLoginUrl(finalUrl)) return true;
  if (!/type\s*=\s*["']?password/i.test(html)) return false;
  const document = parsePage(html);
  const fields = Array.from(document.querySelectorAll("input[type=password]")).filter((p) => !p.closest("template") && !(o.hiddenMarks && p.closest(`[${HIDDEN_ATTR}]`)) && !inPageChrome(p));
  if (fields.length === 0) return false;
  const titled = SIGN_IN_TITLE_STRICT.test(collapseSpace(title ?? "")) || SIGN_IN_TITLE_STRICT.test(collapseSpace(document.querySelector("h1")?.textContent ?? ""));
  if (titled && fields.some((p) => !inCommentForm(p))) return true;
  if (visibleChars >= 2000) return false; // a long page with a sign-in form somewhere is still a content page
  if (visibleChars < 600) return true;
  return fields.some((p) => {
    const form = p.closest("form");
    if (!form) return false;
    const visible = visibleFields(form);
    return !isCommentForm(visible) && visible.length <= LOGIN_FORM_MAX_FIELDS;
  });
}

// A site's "page not found" page sent with status 200 (a soft 404): short, and saying so in its address, its title or
// its first words. FnGuide sends a moved address to /Error/NotFound?404;<the address> this way.
const NOT_FOUND_MAX_CHARS = 600;
const NOT_FOUND_PATH = /(?:^|[/_.-])(?:404|not-?found|page-?not-?found)(?:$|[/_.;-])/i;
const NOT_FOUND_PHRASE = "page not found|404 not found|페이지(?:를|가)?\\s*찾을\\s*수\\s*없|페이지가\\s*(?:없|존재하지\\s*않)|존재하지\\s*않는\\s*페이지";
/**
 * A short page's title says not found when the phrase starts it (alone or before a separator) or ends it after one:
 * "404 Not Found", "페이지 없음 - Site", "Site | Page not found". "Peugeot 404 review | Cars" does not.
 */
const NOT_FOUND_TITLE_WORDS = `404(?:\\s*not\\s*found)?|not\\s*found|error\\s*404|페이지\\s*없음|${NOT_FOUND_PHRASE}`;
const NOT_FOUND_TITLE = new RegExp(
  `^\\s*(?:${NOT_FOUND_TITLE_WORDS})[가-힣]*(?=[ \\t]*(?:$|[-|–—·:!.,([\\]]))|[-|–—·:]\\s*(?:${NOT_FOUND_TITLE_WORDS})[가-힣]*[ \\t!.]*$`, "i");
const NOT_FOUND_TEXT = new RegExp(NOT_FOUND_PHRASE, "i");
/** A title that starts with such a phrase is the page's own answer: judged up to this many characters of text. */
export const NOT_FOUND_TITLE_MAX_CHARS = 1500;
export const NOT_FOUND_TITLE_START = /^\s*(?:페이지를\s*찾을\s*수\s*없[가-힣]*|page not found|오류\s*메[세시]지|error\s*404)(?=[ \t]*(?:$|[-|–—·:!.,([\]]))/i;

/** The words a page at a 404-like address must also show, in its title or first words, to count as not found. */
const NOT_FOUND_AGREES = /404|not\s*found|error|oops|오류|에러|찾을\s*수\s*없|없는\s*페이지/i;
/** An address a site sends a bad request to ("/errorPage"), and how long that page may be with the site's menus around its one sentence. */
const ERROR_PATH = /\/error(?:[-_]?page)?(?:\.\w{1,5})?\/?$/i, ERROR_PAGE_MAX_CHARS = 4000;
/** Whether a short page (up to 1500 characters when its title is the phrase, alone or before a separator) is the site's "page not found" page, judged by its address, its title and its first words. */
export function isNotFoundPage(finalUrl: string, title: string | undefined, text: string): boolean {
  if (text.length < ERROR_PAGE_MAX_CHARS && NOT_FOUND_TEXT.test(text)) {
    try { if (ERROR_PATH.test(new URL(finalUrl).pathname)) return true; } catch { /* judged below */ }
  }
  if (text.length >= NOT_FOUND_MAX_CHARS) return NOT_FOUND_TITLE_START.test(title ?? "") && text.length < NOT_FOUND_TITLE_MAX_CHARS;
  try {
    if (NOT_FOUND_PATH.test(new URL(finalUrl).pathname) && NOT_FOUND_AGREES.test(`${title ?? ""} ${text.slice(0, 200)}`)) return true;
  } catch { /* not a URL: judge by the title and text */ }
  return NOT_FOUND_TITLE.test(title ?? "") || NOT_FOUND_TEXT.test(text.slice(0, 200));
}

/** The longest delay of a <meta refresh> that is followed: a longer one is a page meant to be read first. */
export const REFRESH_MAX_DELAY_S = 5;
const REFRESH_HEAD_CHARS = 32 * 1024;
const META_TAG = /<meta\b[^>]*>/gi;

/**
 * The absolute http(s) address of a `<meta http-equiv="refresh" content="N; url=...">` in the first 32 KB, when N is at
 * most REFRESH_MAX_DELAY_S; undefined otherwise. Whether to follow it is the caller's call (a page with little text).
 */
export function metaRefresh(html: string, baseUrl: string): string | undefined {
  for (const [tag] of html.slice(0, REFRESH_HEAD_CHARS).matchAll(META_TAG)) {
    if (!/\bhttp-equiv\s*=\s*["']?refresh\b/i.test(tag)) continue;
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const value = (content?.[1] ?? content?.[2] ?? content?.[3] ?? "").trim();
    const m = /^(\d+(?:\.\d*)?)\s*(?:[;,]\s*(?:url\s*=\s*)?(.*))?$/i.exec(value);
    if (!m || Number(m[1]) > REFRESH_MAX_DELAY_S) return undefined;
    const target = (m[2] ?? "").trim().replace(/^(['"])(.*)\1$/, "$2").trim();
    if (!target) return undefined;   // a plain reload of the same page
    try {
      const u = new URL(target, baseUrl);
      return u.protocol === "http:" || u.protocol === "https:" ? u.href : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

/** `text` is the page's visible text when the caller already has it (saves a second parse of `html`). */
export function needsRender(o: {
  rule?: Pick<WebRule, "render">; visibleChars: number; html: string; text?: string; botCheck: boolean; login: boolean; loginHost: boolean;
}): { needed: boolean; reason?: string } {
  if (o.text !== undefined) return renderNeed({ ...o, text: o.text });
  // The text is only needed for the last check: parse the page only when the other signals did not decide.
  const quick = renderNeed({ ...o, text: "" });
  return quick.needed || o.rule?.render === "never" ? quick : renderNeed({ ...o, text: visibleText(o.html) });
}
