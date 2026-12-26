// Which part of the page is its content when it is no article: the main element, a page without its menus, a front page.
import { isChromeName } from "../../chrome-name.js";
import { collapseSpace } from "../../detect.js";
import { BLOCKS, FOOTER, HIDDEN_SELECTOR_MARKED, LINKS_MAX, dense, linkChars, queryAll, removeAll, type Doc, type El } from "./dom.js";

/**
 * Readability can leave out a page's own heading and lead paragraph when they sit outside the block it picked
 * (documentation pages keep them in a header above the sections). The smallest <main>, <article> or [role=main] that
 * holds the extracted text and only a little more (at most CONTAINER_EXTRA_CHARS and CONTAINER_EXTRA_SHARE more) is
 * shown instead; a container with more than that (navigation, related links, a whole wiki chrome) is not.
 */
const CONTAINER_EXTRA_CHARS = 1000;

const CONTAINER_EXTRA_SHARE = 0.25;
/** The same when the article came without its first paragraphs. */
export const LOST_LEAD_EXTRA_SHARE = 0.6;
export const PROBE_CHARS = 60;
/** A page this short, of which the extract is a sentence or two, with this many links it has not, is a list of them (a company's letters by year). */
export const INDEX_CHARS = 2000, INDEX_KEPT_CHARS = 400, INDEX_LINKS = 8;

export function linksLost(document: Doc, kept: string): number {
  const has = dense(kept);
  return new Set(queryAll(document, "a[href]").filter((a) => a.closest("nav, header, footer, aside, [role=navigation]") === null).map((a) => dense(a.textContent ?? "")).filter((t) => t !== "" && !has.includes(t))).size;
}

/** A block this long is prose. */
const PROSE_BLOCK_CHARS = 80;
/** Such an extract that holds less than this share of the page is said to be one. */
export const LOSSY_SHARE = 0.7;
/** An extract with less than this share of prose is a list, a form or an app's page, not an article. */
export const PROSE_SHARE = 0.3;
/** The page's main part is shown in place of such an extract only when it says at least this much. */
const MAIN_MIN_CHARS = 40;

/** The share of `root`'s text in blocks of prose: text of its own, long, and not a link's. */
export function proseShare(root: El): number {
  const all = dense(root.textContent ?? "").length;
  if (all === 0) return 0;
  let prose = 0;
  // Which blocks hold a block, from one walk: asking each for its inner ones took 1.5 s on a page of 1.1 MB.
  const blocks = queryAll(root, "p, li, blockquote, pre, dd, td, div, section, ul, ol, table"), outer = new Set<El>();
  for (const b of blocks) for (let up = b.parentElement as El | null; up !== null && !outer.has(up); up = up.parentElement as El | null) outer.add(up);
  for (const el of blocks) {
    if (outer.has(el) || /^(?:UL|OL|TABLE)$/.test(el.tagName)) continue;
    const t = dense(el.textContent ?? "").length;
    if (t < PROSE_BLOCK_CHARS) continue;
    const links = queryAll(el, "a[href]").reduce((n, a) => n + dense(a.textContent ?? "").length, 0);
    if (links < t / 2 && !el.closest?.("a[href]")) prose += t;
  }
  return prose / all;
}

const SKIP_TO_MAIN = /본문|주요\s*내용|main content|skip to (?:the )?(?:main|content)/i;
/** An extract with less of the prose in the page's main part than this is dropped for the main part itself. */
export const MAIN_PROSE_SHOWN = 0.6;
/** One with less than this of all its text (a shop's goods and prices are no prose) is shown, and what it leaves out is said. */
export const MAIN_ALL_SAID = 0.5;
export const proseChars = (el: El): number => proseShare(el) * dense(el.textContent ?? "").length;

export function largestMain(document: Doc): El | undefined {
  const all = queryAll(document, "main, [role=main]").map((el) => ({ el, n: dense(el.textContent ?? "").length })).sort((a, b) => b.n - a.n);
  return all[0]?.el ?? skipTarget(document);
}

const SKIP_LINK = /^(?:[^\n]{0,12}(?:본문|메뉴|콘텐츠|컨텐츠)[^\n]{0,8}(?:바로\s*가기|건너뛰기)|skip (?:to|navigation)\b[^\n]{0,40})$/i;
const COOKIE_BAR = ["cookie-banner", "cookies-banner", "cookie-message", "cookie-consent", "cookie-notice", "cookie-bar", "cookiebanner", "cookieconsent", "onetrust-banner"].flatMap((s) => [`[class*="${s}"]`, `[id*="${s}"]`]).join(", ");
const COOKIE_BAR_MAX = 2_000;
/** The same words at the top of every public site of a country: that this is one. */
const GOV_NOTICE = /^.{0,60}(?:official website(?:s)? (?:of the united states government|use \.gov)|대한민국 공식 전자정부 누리집)/i;
const GOV_NOTICE_MAX = 900;

/**
 * The page of something for sale says so to search engines and link previews. Its longest prose is a review or a blurb,
 * which article extraction takes for the page, without the name, the maker and the price.
 */
export function isGoods(document: Doc): boolean {
  const type = document.querySelector('meta[property="og:type"]')?.getAttribute("content") ?? "";
  if (/^(?:product|book|books\.book|og:product)\b/i.test(type.trim())) return true;
  if (document.querySelector('[itemscope][itemtype*="schema.org/Product" i]') !== null) return true;
  const said = queryAll(document, 'script[type="application/ld+json"]').slice(0, 10).map((s) => s.textContent ?? "").join("\n");
  return /"@type"\s*:\s*\[?\s*"(?:Product|Book|(?:Software|Mobile)Application|VideoGame)"/.test(said) && !/"@type"\s*:\s*\[?\s*"(?:\w*Article|BlogPosting|Review|Recipe)"/.test(said.replace(/"review"\s*:\s*[[{][\s\S]*?"@type"\s*:\s*"Review"/g, ""));
}

/** The page from its headline on, without what stands above it (menus, banners, a search box) and its footer; undefined when no headline is found. */
export function fromHeading(document: Doc, title: string): El | undefined {
  const name = dense(title);
  const body = document.body!.cloneNode(true) as El;
  const head = queryAll(body, "h1, h2").find((h) => { const t = dense(h.textContent ?? ""); return t.length >= 2 && name.startsWith(t) && h.closest(`${PAGE_CHROME}, a`) === null; })
    // A shop that marks no headline: the smallest box that says the name and nothing else.
    ?? queryAll(body, "span, div, strong, p, a").find((e) => { const t = dense(e.textContent ?? ""); return t.length >= 6 && name.startsWith(t) && !e.closest(PAGE_CHROME) && t.length >= dense(title.split(/ [|\-:–] /)[0] ?? "").length; });
  if (!head) return undefined;
  const half = dense(body.textContent ?? "").length / 2;
  for (let e = head; e !== body && e.parentElement; e = e.parentElement as El) {
    // Beside the headline, in its own part of the page, stand the picture and the like.
    if (dense(e.parentElement.textContent ?? "").length < half) continue;
    while (e.previousSibling) e.previousSibling.remove();
  }
  for (const el of queryAll(body, `${PAGE_CHROME}, [id^=footer i], [class^=footer i]`)) if (!el.contains(head)) el.remove();
  return body;
}

/** What stands around a page's text for its use and says nothing about it: links that skip to a part, a cookie notice. */
export function dropAround(root: El): void {
  // The box a short page is written in may open with such a notice, or be named after one: what holds the page is not the notice.
  const all = dense(root.textContent ?? "").length, holds = (e: El): boolean => dense(e.textContent ?? "").length > all / 2;
  for (const a of queryAll(root, 'a[href^="#"]')) if (SKIP_LINK.test(collapseSpace(a.textContent ?? ""))) a.remove();
  for (const e of queryAll(root, "div, section, aside, header")) {
    const t = collapseSpace(e.textContent ?? "");
    if (t.length <= GOV_NOTICE_MAX && GOV_NOTICE.test(t) && !holds(e) && queryAll(e, "main, article, h1").length === 0) e.remove();
  }
  for (const e of queryAll(root, COOKIE_BAR)) if (e !== root && dense(e.textContent ?? "").length <= COOKIE_BAR_MAX && !holds(e) && queryAll(e, "main, article, h1").length === 0) e.remove();
}

/** Whether an element is the first of a row of the same kind (section1, section2, ...) that together say as much again: not the main part, its first block. */
function firstOfBlocks(el: El): boolean {
  const words = (e: El): string[] => (e.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
  const stem = (e: El): string => (e.getAttribute("id") ?? "").replace(/\d+/g, "#");
  const own = words(el), id = stem(el);
  let others = 0;
  for (let e = el.nextElementSibling as El | null; e !== null; e = e.nextElementSibling as El | null) {
    if (e.localName === el.localName && ((id.includes("#") && stem(e) === id) || (own.length > 0 && words(e).join(" ") === own.join(" ")))) others += dense(e.textContent ?? "").length;
  }
  return others >= dense(el.textContent ?? "").length;
}

/** Text that is no link, after the part a skip link leads to: this much, and this many times the part itself, and the link led to the start of the content only. */
const GOES_ON_CHARS = 2_000, GOES_ON_TIMES = 4;

/** The box around `el` that holds what the page goes on with after it, when that is most of what it says (a company's name, then its figures); undefined when `el` is the content. */
function goesOnIn(el: El): El | undefined {
  const own = dense(el.textContent ?? "").length;
  let after = 0;
  for (let e = el; e.parentElement && e.localName !== "body"; e = e.parentElement as El) {
    for (let n = e.nextElementSibling as El | null; n !== null; n = n.nextElementSibling as El | null) {
      if (n.matches(`${PAGE_CHROME}, aside, script, style, template, noscript`) || isChromeName(`${n.getAttribute("id") ?? ""} ${n.getAttribute("class") ?? ""}`)) continue;
      after += dense(n.textContent ?? "").length - linkChars(n);
    }
    if (after >= GOES_ON_CHARS && after >= GOES_ON_TIMES * own) return e.parentElement as El;
  }
  return undefined;
}

/** The part a page's own "skip to the main content" link leads to (public sites in Korea have one, and often no <main>). */
function skipTarget(document: Doc): El | undefined {
  for (const a of queryAll(document, 'a[href^="#"]').slice(0, 20)) {
    if (!SKIP_TO_MAIN.test(`${a.textContent ?? ""} ${a.getAttribute("title") ?? ""}`)) continue;
    const id = (a.getAttribute("href") ?? "").slice(1);
    const el = id === "" ? null : document.getElementById(id) as El | null;
    if (el === null || el.localName === "body" || el.closest(PAGE_CHROME) !== null) continue;
    if (dense(el.textContent ?? "").length < MAIN_MIN_CHARS) continue;
    const more = goesOnIn(el);
    if (more === undefined && !firstOfBlocks(el)) return el;
    const all = more ?? el.parentElement as El | null;
    return all === null || all.localName === "body" ? undefined : all;
  }
  return undefined;
}

/** The names a page without <main> gives its main part, and how much of the page beside its header, menus and footer it must hold. */
const MAIN_NAMES = new Set(["content", "contents", "main-content", "main_content", "maincontent", "main-contents", "content-area", "content_area"]);
const NAMED_MAIN_SHARE = 0.6;

/** The part a page names its content, when it holds most of what the page says outside its header, menus and footer. */
function namedMain(document: Doc): El | undefined {
  const NAMED = '[id*="content" i], [class*="content" i]';
  if (queryAll(document, NAMED).length === 0) return undefined;
  const body = document.body!.cloneNode(true) as El;
  removeAll(body, ["script", "style", "template", "noscript", PAGE_CHROME]);
  for (const e of queryAll(body, "[id], [class]")) if (body.contains(e) && MENU_NAME.test(`${e.getAttribute("id") ?? ""} ${e.getAttribute("class") ?? ""}`) && e.querySelector("table, h1") === null) e.remove();
  const all = dense(body.textContent ?? "").length;
  let best: { el: El; chars: number } | undefined;
  for (const el of queryAll(body, NAMED)) {
    const names = `${el.getAttribute("id") ?? ""} ${el.getAttribute("class") ?? ""}`.toLowerCase().split(/\s+/);
    if (!names.some((n) => MAIN_NAMES.has(n))) continue;
    const chars = dense(el.textContent ?? "").length;
    if (chars >= MAIN_MIN_CHARS && chars >= NAMED_MAIN_SHARE * all && (best === undefined || chars > best.chars)) best = { el, chars };
  }
  return best?.el;
}

export const PAGE_CHROME = "nav, [role=navigation], header, [role=banner], footer, [role=contentinfo], [data-test=footer], [data-testid=footer]";
/** A layer over the page (a search panel, a voice prompt) that is closed until someone opens it. */
const CLOSED_LAYER = '[role=dialog], [aria-modal=true], [style*="display:none"], [style*="display: none"]';

/**
 * A page that marks its main part, without its menus, header and footer. Not the main part alone: a shop may keep the
 * goods in the cart beside it, in an <aside>. Undefined where the page marks none, or little is left.
 */
export function withoutChrome(document: Doc): El | undefined {
  const MAIN = "main, [role=main]";
  if (queryAll(document, MAIN).length === 0) return (skipTarget(document) ?? namedMain(document))?.cloneNode(true) as El | undefined;
  const body = document.body!.cloneNode(true) as El;
  for (const el of queryAll(body, `${PAGE_CHROME}, ${CLOSED_LAYER}`)) if (!el.closest?.(MAIN) && queryAll(el, MAIN).length === 0) el.remove();
  return dense(body.textContent ?? "").length >= MAIN_MIN_CHARS ? body : undefined;
}

/** A block with this many links, which are this much of its text, is a menu (or a list of links). */
const ASIDE_REST_CHARS = 100;
export const MENU_LINKS = 8, MENU_LINK_SHARE = 0.65;
/** A menu's words are short (a list of headlines or goods is not one): its links' mean length, and what must be left of the page. */
const MENU_WORD_CHARS = 12, MENUS_LEAVE = 200;
/** A <nav> or <header> with this many links is a menu though its words are longer ("Dow Jones Futures"), still shorter than headlines. */
const BIG_MENU_LINKS = 40, BIG_MENU_WORD_CHARS = 24;
/** What public sites call the menus they keep in the page beside the header (a site map, the menu for phones). */
const MENU_NAME = /(?:^|[\s_-])(?:toc[-_]?(?:section|container|wrap\w*)|all[-_]?menu|full[-_]?menu|menu[-_]?full|layer[-_]?menu|mega[-_]?menu|site[-_]?map|mobile[-_]?(?:nav|menu)|main[-_]?menu|gnb|lnb|snb|quick[-_]?menu|nav[-_]?menu[-_]?list)/i;
/** The copies a slide show puts before its first slide and after its last to go round (bxSlider, Slick, Swiper, Owl, Splide, Glide). */
export const SLIDE_COPIES = ".bx-clone, .slick-cloned, .swiper-slide-duplicate, .owl-item.cloned, .splide__slide--clone, .glide__slide--clone";
const TEMPLATE_ONLY = /^\s*(?:\{\{[^{}]*\}\}\s*)+$/;

/** Takes out a template's places that no script has filled ("{{ article.title }}" beside the articles): text that is nothing else, not code shown as such. */
export function dropTemplates(n: El): void {
  for (const c of Array.from(n.childNodes) as El[]) {
    if (c.nodeType === 3) { if (TEMPLATE_ONLY.test(c.textContent ?? "")) c.textContent = " "; }
    else if (c.nodeType === 1 && !/^(pre|code|kbd|samp|textarea)$/.test(c.localName)) dropTemplates(c);
  }
}

/** A first heading that is only the site's logo: a link to its front page (older sites put it in <div id="header">). */
function isLogo(h1: El): boolean {
  const a = h1.querySelector("a[href]") as El | null;
  if (a === null || dense(a.textContent ?? "") !== dense(h1.textContent ?? "")) return false;
  try { const u = new URL(a.getAttribute("href") ?? "", "http://x.invalid/"); return u.search === "" && /^\/(?:[\w-]{1,12}\/){0,3}(?:(?:index|main|home)(?:\.\w{1,5})?)?\/?$/i.test(u.pathname); } catch { return false; }
}

/**
 * The menus of a page that is no article: what its tags or names call a header, menu or footer and what is mostly
 * short links. Never one that holds the page's heading, main part or a table, nor what would leave next to nothing.
 */
export function dropMenus(root: El): number {
  let left = dense(root.textContent ?? "").length, n = 0;
  for (const el of queryAll(root, "header, nav, footer, aside, [role=banner], [role=navigation], [role=contentinfo], [data-test=footer], [data-testid=footer], [id], [class]")) {
    if (el === root || !root.contains(el)) continue;
    const tag = /^(header|nav|footer|aside)$/.test(el.localName) || /^footer$/.test(el.getAttribute("data-test") ?? el.getAttribute("data-testid") ?? "") || /^(banner|navigation|contentinfo)$/.test(el.getAttribute("role") ?? "");
    const name = `${el.getAttribute("id") ?? ""} ${el.getAttribute("class") ?? ""}`;
    // Inside the main part a "header" is a section's own (its heading and its few links), not the page's.
    if (!MENU_NAME.test(name) && ((!tag && !isChromeName(name)) || el.closest?.("main, article, [role=main]"))) continue;
    const chars = dense(el.textContent ?? "").length;
    if (chars === 0 || left - chars < MENUS_LEAVE) continue;
    // The page's own footer goes whatever it holds (its legal text), when most of the page is above it.
    const footer = el.matches("footer, [role=contentinfo], [data-test=footer], [data-testid=footer]") && chars < left / 2;
    const links = queryAll(el, "a[href]").length, words = linkChars(el);
    // What is left of a side bar once its menu went: a few links and buttons.
    const rest = el.localName === "aside" && links > 0 && chars < ASIDE_REST_CHARS && words >= chars / 3;
    if (!footer && !rest && (links < MENU_LINKS || words < MENU_LINK_SHARE * chars || words > (tag && links >= BIG_MENU_LINKS ? BIG_MENU_WORD_CHARS : MENU_WORD_CHARS) * links)) continue;
    if (queryAll(el, "main, article, [role=main], h1, table").some((h) => h.localName !== "h1" || !isLogo(h))) continue;
    el.remove();
    left -= chars;
    n++;
  }
  return n;
}

/**
 * A site's whole menu often stands in the page two or three times (for the desktop, for phones, as a site map): a link
 * of a link list that an earlier one already gave, with the same words, is left out. Answers how many.
 */
export function dropRepeatedLinks(root: El): number {
  const seen = new Set<string>(), again: El[] = [];
  const dense8 = new Map<El, boolean>();
  const inLinkList = (a: El): boolean => {
    let el = a.parentElement as El | null;
    for (let i = 0; el !== null && el !== root && i < 6; i++, el = el.parentElement as El | null) {
      if (/^(table|tr|td|p|h1)$/.test(el.localName)) return false;
      let yes = dense8.get(el);
      if (yes === undefined) { yes = queryAll(el, "a[href]").length >= MENU_LINKS && linkChars(el) >= MENU_LINK_SHARE * dense(el.textContent ?? "").length; dense8.set(el, yes); }
      if (yes) return true;
    }
    return false;
  };
  for (const a of queryAll(root, "a[href]").slice(0, LINKS_MAX)) {
    const text = dense(a.textContent ?? "");
    if (text === "" || !inLinkList(a)) continue;
    const key = `${a.getAttribute("href")} ${text}`;
    if (seen.has(key)) again.push(a); else seen.add(key);
  }
  if (again.length < MENU_LINKS) return 0;
  for (const a of again) {
    let el: El = a;
    // What held only the link goes with it: an empty list item or heading says nothing.
    for (let up = el.parentElement as El | null; up !== null && up !== root && dense(up.textContent ?? "") === dense(el.textContent ?? "") && queryAll(up, "img, input, table").length === 0; up = up.parentElement as El | null) el = up;
    el.remove();
  }
  return again.length;
}

/** The part of a front page to show: without its chrome, when that is most of it (a "skip to the content" link may lead to its first block only). */
export function frontPart(document: Doc, bodyChars: number): El | undefined {
  const part = withoutChrome(document);
  return part !== undefined && dense(part.textContent ?? "").length >= FRONT_ARTICLE_SHARE * bodyChars * 0.9 ? part : undefined;
}

/** An extract with this share of a front page's text outside its menus is the page. */
export const FRONT_ARTICLE_SHARE = 0.8;

/** A site's front page: many parts side by side, never one article, whatever the extraction finds in it. */
export function isFrontPage(url: string): boolean {
  try { return /^\/(?:(?:[\w-]{1,12}\/)?(?:index|main|home)(?:\.\w{1,5})?\/?)?$/i.test(new URL(url).pathname) && new URL(url).search === ""; } catch { return false; }
}

/** `extraShare`: how much more than the article the container may hold. */
export function semanticContainer(document: Doc, articleText: string, extraShare?: number): El | undefined {
  const a = dense(articleText);
  const n = a.length;
  if (n < PROBE_CHARS * 2) return undefined;
  const probes = [a.slice(0, PROBE_CHARS), a.slice(Math.floor(n / 2), Math.floor(n / 2) + PROBE_CHARS)];
  let best: { el: El; chars: number } | undefined;
  for (const el of queryAll(document, "main, article, [role=main]")) {
    const t = dense(el.textContent ?? "");
    const extra = t.length - n;
    if (extra < 0 || (extraShare === undefined && extra > CONTAINER_EXTRA_CHARS) || extra > (extraShare ?? CONTAINER_EXTRA_SHARE) * n) continue;
    if (!probes.every((p) => t.includes(p))) continue;
    if (!best || t.length < best.chars) best = { el, chars: t.length };
  }
  return best?.el;
}

const NOT_IN_FOOTER = "main, article, [role=main], h1";
/** Share of the pick's words that must appear in the footer. Words, not runs of text: Readability rebuilds the blocks. */
const FOOTER_WORD_SHARE = 0.9;

export function inFooter(document: Doc, articleText: string): boolean {
  const words = articleText.split(/\s+/).filter((w) => w.length >= 2);
  if (words.length === 0) return false;
  for (const el of queryAll(document, FOOTER)) {
    if (el.tagName === "BODY" || el.tagName === "HTML" || queryAll(el, NOT_IN_FOOTER).length > 0) continue;
    const t = dense(el.textContent ?? "");
    if (t.length < dense(articleText).length * 0.5) continue;
    let found = 0;
    for (const w of words) if (t.includes(w)) found++;
    if (found >= FOOTER_WORD_SHARE * words.length) return true;
  }
  return false;
}

const CHROME = `header, nav, aside, [role=banner], [role=navigation], [role=complementary], ${FOOTER}`;

export function textOutsideChrome(document: Doc, hiddenMarks: boolean): string {
  const body = (document.body ?? document.documentElement) as El | null;
  if (!body) return "";
  const copy = body.cloneNode(true) as El;
  // What the browser did not render (a hidden login modal, a mobile-only menu) is not judged.
  if (hiddenMarks) for (const el of queryAll(copy, HIDDEN_SELECTOR_MARKED)) el.remove();
  // Div-based layouts name their header, menus and sidebar by id or class instead of by tag (W6 2.6). A container that
  // holds most of the page's text is its content wrapper whatever its name: never stripped.
  const total = collapseSpace(copy.textContent ?? "").length;
  const named = queryAll(copy, "[id], [class]").filter((el) => isChromeName(`${el.getAttribute("id") ?? ""} ${el.getAttribute("class") ?? ""}`)
    && collapseSpace(el.textContent ?? "").length * 2 <= total);
  for (const el of [...queryAll(copy, CHROME), ...named]) {
    if (el.tagName === "BODY" || el.tagName === "HTML" || queryAll(el, NOT_IN_FOOTER).length > 0) continue;
    el.remove();
  }
  // textContent runs the blocks' texts together ("...있습니다주문조회"): a line break between blocks keeps the sentences
  // apart for the members-only judgment.
  for (const el of queryAll(copy, BLOCKS)) {
    el.before(BLOCK_BREAK);
    el.after(BLOCK_BREAK);
  }
  return collapseKeepingBreaks(copy.textContent ?? "");
}

/** A private-use character, so the page's own line breaks (source formatting) do not count as block boundaries. */
const BLOCK_BREAK = "\uE000";

/** Whitespace collapsed to one space; each run of block boundaries (with the spaces around it) becomes one line break. */
function collapseKeepingBreaks(s: string): string {
  return s.replace(/\s+/g, " ").replace(/ ?\uE000[ \uE000]*/g, "\n").replace(/^\n|\n$/g, "").trim();
}
