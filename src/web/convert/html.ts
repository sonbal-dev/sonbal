// HTML to Markdown: Readability for articles, a whole-page conversion otherwise, with site selectors.
import { Readability, TurndownService, gfm, parseHTML } from "../deps.js";
import { isChromeName } from "../chrome-name.js";
import { collapseSpace, documentText, parsePage } from "../detect.js";
import { IMAGE_MIN_PX } from "../render-types.js";
import { HIDDEN_ATTR } from "../page-snapshot.js";

/** The elements a browser snapshot marked as not rendered (see HIDDEN_ATTR). */
const HIDDEN_SELECTOR_MARKED = `[${HIDDEN_ATTR}]`;

import { creditLine, headMatter, readCredits } from "./credits.js";
import { putBack, putBackSections, unfilled } from "./lost.js";
import { isFrameset, type HtmlFrame, type HtmlSelect } from "./html-types.js";
export { isFrameset, type HtmlFrame, type HtmlSelect };
export interface HtmlOptions {
  baseUrl: string; mode: "article" | "full"; select?: HtmlSelect;
  /** Child frames: each one whose address equals an <iframe src> takes that iframe's place (see inlineFrames). */
  frames?: HtmlFrame[];
  /**
   * The HTML comes from a browser snapshot: its HIDDEN_ATTR marks are the browser's (elements it did not render) and
   * are honoured. In HTML read directly the attribute is the page's own and is ignored.
   */
  hiddenMarks?: boolean;
}
export interface HtmlResult {
  markdown: string; title?: string; images: string[];
  /** Length of `text`. */
  visibleChars: number;
  /** Visible text of the whole page (scripts, styles, noscript, template removed; whitespace collapsed), inlined frames included. */
  text: string;
  /**
   * Visible text of the page itself, without inlined frames: what bot-check and sign-in signals are judged on (an
   * embedded challenge widget or sign-in box in a frame does not make the page one). Equals `text` without frames.
   */
  ownText: string;
  /** <img>s of the whole page (inlined frames included) a reader would see as content, see meaningfulImages. */
  meaningfulImages: number;
  /** Length of the visible text of the part converted (the main selector's element, the article, or the page). */
  contentChars: number;
  /**
   * Length of the visible text outside the page's header, menus and footer (each one holding no main, article or h1):
   * a page its scripts fill in can carry a long footer and menus and nothing else (a shop's search page read directly).
   */
  bodyChars: number;
  /** What the page's scripts are still to fill in (a table with no rows), when something is. */
  toFill?: string;
  /** The visible text outside the header, menus and footer (bodyChars is its length). */
  bodyText: string;
  /** True when a main selector was given and matched nothing. */
  mainMissed: boolean;
  notes: string[];
}

type Doc = ReturnType<typeof parseHTML>["document"];
type El = NonNullable<ReturnType<Doc["querySelector"]>>;
type Td = InstanceType<typeof TurndownService>;

// The usual places lazy-loading pages keep the real image address.
const DEFAULT_IMAGE_ATTRS = ["data-src", "data-lazy-src", "data-original"];
const SKIP_HREF = /^(?:#|javascript:|mailto:|tel:|data:)/i;
// Article extraction looks like a lost fragment only when its visible text is both under this share of the page's
// visible text and shorter than ARTICLE_MIN_CHARS. Visible text, not Markdown: menus and sidebars of links inflate a
// whole page's Markdown with their URLs, and a real article on a link-heavy page (documentation, news portals) is often
// a fifth of the page's text. 1500 characters is a short news story; a fragment that long is still worth reading.
const ARTICLE_MIN_SHARE = 0.25;
const ARTICLE_MIN_CHARS = 1500;
const MAX_SPAN = 100;

function absolute(value: string, base: string): string | undefined {
  try { return new URL(value, base).href; } catch { return undefined; }
}

/** The largest candidate of a srcset ("a.jpg 480w, b.jpg 960w" or "1x, 2x" descriptors). */
function largestSrcset(srcset: string): string | undefined {
  let best: { url: string; size: number } | undefined;
  for (const part of srcset.split(/\s*,\s+/)) {
    const [url, desc] = part.trim().split(/\s+/);
    if (!url || url.startsWith("data:")) continue;
    const size = parseFloat(desc ?? "") || 1;
    if (!best || size > best.size) best = { url, size };
  }
  return best?.url;
}

function imageSource(img: El, imageAttrs: string[]): string | undefined {
  for (const a of [...imageAttrs, "src"]) {
    const v = img.getAttribute(a)?.trim();
    if (v && !v.startsWith("data:")) return v; // inline data: placeholders never count
  }
  const own = img.getAttribute("srcset");
  if (own) return largestSrcset(own);
  const picture = img.closest("picture");
  for (const source of Array.from(picture?.querySelectorAll("source[srcset]") ?? [])) {
    const found = largestSrcset(source.getAttribute("srcset") ?? "");
    if (found) return found;
  }
  return undefined;
}

function absolutize(root: El | Doc, base: string, imageAttrs: string[]): void {
  for (const img of Array.from(root.querySelectorAll("img"))) {
    const src = imageSource(img, imageAttrs);
    const abs = src ? absolute(src, base) : undefined;
    if (abs) img.setAttribute("src", abs); else img.removeAttribute("src");
  }
  for (const a of Array.from(root.querySelectorAll("a[href]"))) {
    const v = a.getAttribute("href")!.trim();
    if (SKIP_HREF.test(v)) continue;
    const abs = absolute(v, base);
    if (abs) a.setAttribute("href", abs);
  }
}

/** `html` as a whole document: a bare `<body>` without `<html>` would otherwise be parsed empty. */
function wholeDocument(html: string): string {
  if (/<html[\s>]/i.test(html)) return html;
  return `<html>${/<body[\s>]/i.test(html) ? html : `<body>${html}</body>`}</html>`;
}


export { IMAGE_MIN_PX };

/** How many <img> under `root` are content, not icons: width and height attributes both over IMAGE_MIN_PX, or a non-empty alt. */
function meaningfulImages(root: Doc | El): number {
  let n = 0;
  for (const img of Array.from(root.querySelectorAll("img"))) {
    const big = (a: string): boolean => Number.parseFloat(img.getAttribute(a) ?? "") > IMAGE_MIN_PX;
    if ((img.getAttribute("alt") ?? "").trim() !== "" || (big("width") && big("height"))) n++;
  }
  return n;
}

const ZERO_SIZE = /^0+(?:\.0*)?(?:px|%)?$/i;

/**
 * A frameset document has no body: its frames are its content. Builds a body of one <iframe src> per <frame src>, in
 * document order with the zero-size frames (a header frame of `rows="0,*"`) last, and removes the framesets; the
 * iframes are filled by inlineFrames. A child's size token is the parent's `rows` (else `cols`) entry at its index; a
 * missing entry counts as non-zero. A zero-size frameset makes its whole subtree zero-size. <noframes> is ignored.
 */
function framesetBody(document: Doc): void {
  const roots = queryAll(document, "frameset").filter((f) => !f.parentElement || f.parentElement.localName !== "frameset");
  if (roots.length === 0) return;
  const shown: string[] = [];
  const hidden: string[] = [];
  const walk = (set: El, zero: boolean): void => {
    const tokens = (set.getAttribute("rows") ?? set.getAttribute("cols") ?? "").split(",").map((t) => t.trim());
    let index = 0;
    for (const child of Array.from(set.children) as El[]) {
      const name = child.localName;
      if (name !== "frame" && name !== "frameset") continue;
      const childZero = zero || ZERO_SIZE.test(tokens[index++] ?? "*");
      if (name === "frameset") { walk(child, childZero); continue; }
      const src = child.getAttribute("src")?.trim();
      if (src) (childZero ? hidden : shown).push(src);
    }
  };
  for (const root of roots) walk(root, false);
  const body = document.createElement("body");
  for (const src of [...shown, ...hidden]) {
    const iframe = document.createElement("iframe");
    iframe.setAttribute("src", src);
    body.appendChild(iframe);
  }
  for (const root of roots) root.remove();
  const old = document.body;
  if (old && (old.textContent ?? "").trim() === "" && old.children.length === 0) old.remove();
  (document.documentElement as El).appendChild(body);
}

/**
 * Puts each child frame's body where its <iframe> is (design 4, 5.3 step 5), so a page whose content is in a frame (a
 * blog's post frame) reads without a site rule. Only a frame whose address equals an <iframe src>, resolved against the
 * page that holds the iframe, is put in; a frame no iframe points to is left out. Each frame is put in once, so frames
 * that point at each other cannot loop. A frame's links, images and inner iframes are made absolute against the frame's
 * own address first (the page's address would resolve them wrongly).
 */
function inlineFrames(document: Doc, frames: HtmlFrame[], base: string, imageAttrs: string[]): void {
  const byUrl = new Map<string, string>();
  // A frame is matched by its address without the fragment (a src of "page.html#top" is the frame fetched as "page.html").
  const plain = (u: string | undefined): string | undefined => u?.replace(/#.*$/s, "");
  for (const f of frames) {
    const url = plain(absolute(f.url, f.url));
    if (url !== undefined && !byUrl.has(url)) byUrl.set(url, f.html);
  }
  const queue = queryAll(document, "iframe[src], frame[src]").map((el) => ({ el, base }));
  /** Iframes no frame's address matched, for the second pass. */
  const unmatched: { el: El; url: string }[] = [];
  const inline = (item: { el: El }, url: string, html: string): void => {
    const frame = parsePage(wholeDocument(html));
    framesetBody(frame);
    absolutize(frame, url, imageAttrs);
    // The chosen image address is in src now: a relative lazy-load attribute left behind would resolve against the page.
    for (const img of queryAll(frame, "img")) for (const a of [...imageAttrs, "srcset"]) img.removeAttribute(a);
    for (const inner of queryAll(frame, "iframe[src]")) {
      const abs = absolute(inner.getAttribute("src")!.trim(), url);
      if (abs) inner.setAttribute("src", abs);
    }
    const holder = document.createElement("div");
    holder.innerHTML = ((frame.body ?? frame.documentElement) as El).innerHTML;
    for (const inner of queryAll(holder, "iframe[src]")) queue.push({ el: inner, base: url });
    item.el.replaceWith(holder);
  };
  for (let item = queue.shift(); item && byUrl.size > 0; item = queue.shift()) {
    const url = plain(absolute(item.el.getAttribute("src")!.trim(), item.base));
    if (url === undefined) continue;
    const html = byUrl.get(url);
    if (html === undefined) { unmatched.push({ el: item.el, url }); continue; }
    byUrl.delete(url);
    inline(item, url, html);
  }
  // A frame whose address changed after it loaded (a redirect, or its script's history.pushState: Naver Map's results
  // frame goes from /place/list to /restaurant/list) matches no src. It takes the place of the first iframe left of
  // the same origin, in page order, when it is the only frame left of that origin (otherwise which is which is a guess).
  const origin = (u: string): string | undefined => { try { return new URL(u).origin; } catch { return undefined; } };
  const left = [...byUrl.entries()].map(([url, html]) => ({ url, html, origin: origin(url) }));
  for (const item of unmatched) {
    const o = origin(item.url);
    const same = left.filter((f) => f.origin !== undefined && f.origin === o);
    if (same.length !== 1 || unmatched.filter((u) => origin(u.url) === o).length !== 1) continue;
    left.splice(left.indexOf(same[0]!), 1);
    inline(item, same[0]!.url, same[0]!.html);
  }
}

function readTitle(document: Doc, spec: string | undefined, fallback: string | undefined): string | undefined {
  if (spec) {
    const at = spec.lastIndexOf("@");
    const css = at >= 0 ? spec.slice(0, at) : spec;
    const attr = at >= 0 ? spec.slice(at + 1) : undefined;
    try {
      const el = document.querySelector(css);
      const v = collapseSpace((attr ? el?.getAttribute(attr) : el?.textContent) ?? "");
      if (v) return v;
    } catch { /* invalid selector: fall through */ }
  }
  return fallback || collapseSpace(document.title ?? "") || undefined;
}

function queryAll(root: El | Doc, css: string): El[] { try { return Array.from(root.querySelectorAll(css)); } catch { return []; } }
/** Messages a page keeps ready and does not show ("You signed out in another tab"). Only these: hidden text can be content. */
const UNSHOWN_MESSAGE = ["[role=alert]", "[role=tooltip]", "[class*=flash]", "[class*=toast]", "[class*=snackbar]"].map((s) => `${s}[hidden]`).join(", ");

/** A heading with blocks inside came out as an empty "#" and a line of its own. */
function oneLineHeadings(document: Doc): void {
  for (const h of queryAll(document, "h1, h2, h3, h4, h5, h6")) {
    for (const b of queryAll(h, "div, p, section, header")) {
      const s = document.createElement("span");
      s.innerHTML = ` ${b.innerHTML} `;
      b.replaceWith(s);
    }
  }
}

const COMMENTS = "ytd-comments, #comments, #disqus_thread, [class~=comments], [class*=comment-list], [class*=comment_list], [class*=commentList], [id*=comment_list], [id*=commentList], [class*=reply_list]";
const COMMENTS_MIN = 200;

/** How long the page's comments are when the extract is without them; 0 when it has none or holds them. */
function commentsLeftOut(document: Doc, body: string): number {
  let most = "";
  for (const el of queryAll(document, COMMENTS)) { const t = collapseSpace(el.textContent ?? ""); if (t.length > most.length) most = t; }
  if (most.length < COMMENTS_MIN) return 0;
  const middle = dense(most).slice(Math.floor(dense(most).length / 2)).slice(0, 40);
  return dense(body).includes(middle) ? 0 : most.length;
}

/** What a block of code never holds: such a <pre> is a page's own text in fixed width and is converted as before. */
const NOT_CODE = "img, table, p, ul, ol, h1, h2, h3, h4, h5, h6, input, textarea, button, iframe";
const LINE = "div, li, span[class~=line], span[class~=token-line]";

/**
 * Code as its plain text in <pre><code>, the one shape that becomes a fenced block: a <pre> without <code>, or with its
 * lines in elements of their own, came out as escaped text (a manual's SQL as "\\[ WHERE \\]") or on a single line.
 */
function plainCode(document: Doc): void {
  for (const pre of queryAll(document, "pre")) {
    if (pre.querySelector(NOT_CODE) !== null) continue;
    const only = pre.children.length === 1 && pre.children[0]!.tagName === "CODE" ? pre.children[0]! as El : undefined;
    for (const br of queryAll(pre, "br")) br.replaceWith(document.createTextNode("\n"));
    const lines = queryAll(pre, LINE).filter((l) => l.querySelector(LINE) === null);
    const whole = pre.textContent ?? "";
    const broken = lines.length > 1 && !whole.trim().includes("\n");
    if (only !== undefined && !broken) continue;
    const text = broken ? lines.map((l) => l.textContent ?? "").join("\n") : whole;
    if (text.trim() === "") continue;
    const code = document.createElement("code");
    const lang = /(?:^|\s)(?:language|lang|brush:?|highlight-source)-?\s?([a-z][\w+#-]*)/i.exec(`${pre.getAttribute("class") ?? ""} ${only?.getAttribute("class") ?? pre.querySelector("code")?.getAttribute("class") ?? ""}`)?.[1];
    if (lang !== undefined) code.setAttribute("class", `language-${lang}`);
    code.textContent = text;
    pre.innerHTML = "";
    pre.appendChild(code);
  }
}

/** A link's tooltip that repeats its text, or is a text of its own (a whole commit message), is not carried along. */
const LINK_TITLE_MAX = 120;
function dropLinkTitles(document: Doc): void {
  for (const a of queryAll(document, "a[title]")) {
    const title = a.getAttribute("title") ?? "", t = dense(title), text = dense(a.textContent ?? "");
    if (title.length > LINK_TITLE_MAX || t === "" || (text !== "" && (text.includes(t) || t === text))) a.removeAttribute("title");
  }
}

function removeAll(root: El | Doc, selectors: string[]): void { for (const s of selectors) for (const el of queryAll(root, s)) el.remove(); }

/**
 * Make every table plain enough for GFM: a table nested in a cell becomes its text, colspan/rowspan are expanded so
 * each row has the same column count, and the first row becomes the header. A rowspan's text is repeated down its rows
 * and a header cell's across its columns (a group heading over its columns); a data cell's colspan, and any cell that
 * spans the whole table, leave the cells beside it empty (an infobox's "Area | Area | 605 km² | 605 km²").
 */
function normalizeTables(document: Doc): void {
  // What a cell holds for sorting only, never shown (0000000019480724 before a date).
  for (const e of queryAll(document, 'td span[style*="display:none"], td span[style*="display: none"], th span[style*="display:none"], td .sortkey')) e.remove();
  const tables = Array.from(document.querySelectorAll("table"));
  for (const t of tables.reverse()) { // innermost first, so an outer nested table already holds plain text
    if (!t.parentElement?.closest("td, th")) continue;
    const cells = Array.from(t.querySelectorAll("td, th")).map((c) => collapseSpace(c.textContent ?? "")).filter(Boolean);
    t.replaceWith(document.createTextNode(cells.join(" / ")));
  }
  for (const t of Array.from(document.querySelectorAll("table"))) rebuildTable(document, t);
}

function rebuildTable(document: Doc, table: El): void {
  const rows = Array.from(table.querySelectorAll("tr"));
  if (!rows.some((row) => Array.from(row.children).some((cell) => /^(?:TD|TH)$/i.test(cell.tagName)))) {
    // No cells (a caption only, an empty tbody or empty rows): the GFM table rule would fail on it; keep its text.
    const text = collapseSpace(table.textContent ?? "");
    if (!text) { table.remove(); return; }
    const p = document.createElement("p");
    p.textContent = text;
    table.replaceWith(p);
    return;
  }
  const isCell = (c: El): boolean => /^(?:TD|TH)$/i.test(c.tagName);
  // A colspan reaches at most as many columns as the row with the most cells has: "100%" or 100 on a row that spans
  // the table (a board's "more notices" bar) is one cell, not a hundred copies of it.
  const span = Math.max(1, ...rows.map((row) => Array.from(row.children).filter((c) => isCell(c as El)).length));
  const grid: (El | undefined)[][] = rows.map(() => []);
  /** Cells filled by a colspan, right of the cell it starts at. */
  const beside: boolean[][] = rows.map(() => []);
  const spans = new Map<El, number>();
  rows.forEach((row, r) => {
    let col = 0;
    for (const cell of Array.from(row.children)) {
      if (!/^(?:TD|TH)$/i.test(cell.tagName)) continue;
      while (grid[r]![col]) col++;
      const cs = Math.min(Math.max(parseInt(cell.getAttribute("colspan") ?? "", 10) || 1, 1), MAX_SPAN, span);
      const rs = Math.min(Math.max(parseInt(cell.getAttribute("rowspan") ?? "", 10) || 1, 1), rows.length - r);
      spans.set(cell as El, cs);
      for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) { grid[r + i]![col + j] = cell; beside[r + i]![col + j] = j > 0; }
      col += cs;
    }
  });
  const width = Math.max(...grid.map((g) => g.length));
  const make = (tag: string, from?: El): El => {
    const el = document.createElement(tag);
    if (from) el.innerHTML = from.innerHTML;
    return el;
  };
  const build = (r: number, header: boolean): El => {
    const tr = document.createElement("tr");
    for (let c = 0; c < width; c++) {
      const src = grid[r]![c];
      const th = src?.tagName.toUpperCase() === "TH";
      const repeat = !beside[r]![c] || (th && (spans.get(src!) ?? 1) < width);
      tr.appendChild(make(header || th ? "th" : "td", repeat ? src : undefined));
    }
    return tr;
  };
  const thead = document.createElement("thead");
  thead.appendChild(build(0, true));
  const tbody = document.createElement("tbody");
  for (let r = 1; r < rows.length; r++) tbody.appendChild(build(r, false));
  table.replaceChildren(thead, tbody);
}

/** A link longer than this is a whole passage, not a card: it stays as it is. */
const CARD_LINK_MAX = 2_000;

function newTurndown(): Td {
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  td.use(gfm);
  td.remove(["script", "style", "noscript", "template"]);
  // A cell with blocks in it (a paragraph) broke the row over several lines: a GFM row is one line.
  td.addRule("oneLineCell", {
    filter: ["th", "td"],
    replacement: (content: string, n: { previousSibling: unknown }) => `${n.previousSibling ? " " : "| "}${content.trim().replace(/\s*\n\s*/g, " ")} |`,
  });
  // A link around a card (a picture, a name, a price, each a block of its own) came out as a link broken over a dozen
  // lines, which is no Markdown link at all: its text is put on one line.
  td.addRule("cardLink", {
    filter: (n: { nodeName: string; getAttribute(a: string): string | null }) => n.nodeName === "A" && !!n.getAttribute("href"),
    replacement: (content: string, n: { getAttribute(a: string): string | null }) => {
      const href = (n.getAttribute("href") ?? "").replace(/([()])/g, "\\$1");
      const t = n.getAttribute("title")?.replace(/\s*\n\s*/g, " ").replace(/"/g, '\\"');
      const plainLink = (c: string): string => `[${c}](${href}${t ? ` "${t}"` : ""})`;
      if (!content.includes("\n") || content.length > CARD_LINK_MAX || /^\s*(?:```|\|)/m.test(content)) return plainLink(content);
      const lines = content.split("\n").map((l) => l.replace(/^\s*(?:#{1,6}|-|\*|>)\s+/, "").trim()).filter((l) => l !== "" && l !== "* * *");
      const heading = /^\s*(#{1,6})\s+\S/m.exec(content)?.[1];
      const one = plainLink(lines.join(" "));
      return heading !== undefined ? `\n\n${heading} ${one}\n\n` : /^\s*\n|\n\s*$/.test(content) ? `\n\n${one}\n\n` : one;
    },
  });
  return td;
}

function toMarkdown(td: Td, root: El): string {
  return td.turndown(root.innerHTML).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Readability can leave out a page's own heading and lead paragraph when they sit outside the block it picked
 * (documentation pages keep them in a header above the sections). The smallest <main>, <article> or [role=main] that
 * holds the extracted text and only a little more (at most CONTAINER_EXTRA_CHARS and CONTAINER_EXTRA_SHARE more) is
 * shown instead; a container with more than that (navigation, related links, a whole wiki chrome) is not.
 */
const CONTAINER_EXTRA_CHARS = 1000;
const CONTAINER_EXTRA_SHARE = 0.25;
/** The same when the article came without its first paragraphs. */
const LOST_LEAD_EXTRA_SHARE = 0.6;
const PROBE_CHARS = 60;

// Compared without any whitespace: Readability rebuilds the blocks, so the spaces between them differ.
const dense = (s: string): string => s.replace(/\s+/g, "");

/** A block this long is prose. */
const PROSE_BLOCK_CHARS = 80;
/** Such an extract that holds less than this share of the page is said to be one. */
const LOSSY_SHARE = 0.7;
/** An extract with less than this share of prose is a list, a form or an app's page, not an article. */
const PROSE_SHARE = 0.3;
/** The page's main part is shown in place of such an extract only when it says at least this much. */
const MAIN_MIN_CHARS = 40;

/** The share of `root`'s text in blocks of prose: text of its own, long, and not a link's. */
function proseShare(root: El): number {
  const all = dense(root.textContent ?? "").length;
  if (all === 0) return 0;
  let prose = 0;
  for (const el of queryAll(root, "p, li, blockquote, pre, dd, td, div, section")) {
    if (queryAll(el, "p, li, blockquote, pre, dd, td, div, section, ul, ol, table").length > 0) continue;
    const t = dense(el.textContent ?? "").length;
    if (t < PROSE_BLOCK_CHARS) continue;
    const links = queryAll(el, "a[href]").reduce((n, a) => n + dense(a.textContent ?? "").length, 0);
    if (links < t / 2 && !el.closest?.("a[href]")) prose += t;
  }
  return prose / all;
}

const SKIP_TO_MAIN = /본문|주요\s*내용|main content|skip to (?:the )?(?:main|content)/i;

/** An extract with less of the page's main part than this is dropped for the main part itself. */
const MAIN_SHARE_SHOWN = 0.2;
/** One with less than this is shown, and what it leaves out is said. */
const MAIN_SHARE_SAID = 0.6;
/** The same for all its text: a shop's goods and prices are no prose. */
const MAIN_SHARE_SAID_ALL = 0.5;
const proseChars = (el: El): number => proseShare(el) * dense(el.textContent ?? "").length;

function largestMain(document: Doc): El | undefined {
  const all = queryAll(document, "main, [role=main]").map((el) => ({ el, n: dense(el.textContent ?? "").length })).sort((a, b) => b.n - a.n);
  return all[0]?.el ?? skipTarget(document);
}

const SKIP_LINK = /^(?:[^\n]{0,12}(?:본문|메뉴|콘텐츠|컨텐츠)[^\n]{0,8}(?:바로\s*가기|건너뛰기)|skip (?:to|navigation)\b[^\n]{0,40})$/i;
const COOKIE_BAR = ["cookie-banner", "cookie-consent", "cookie-notice", "cookie-bar", "cookiebanner", "cookieconsent", "onetrust-banner"].flatMap((s) => [`[class*="${s}"]`, `[id*="${s}"]`]).join(", ");
const COOKIE_BAR_MAX = 2_000;
/** The same words at the top of every public site of a country: that this is one. */
const GOV_NOTICE = /^.{0,60}(?:official website(?:s)? (?:of the united states government|use \.gov)|대한민국 공식 전자정부 누리집)/i;
const GOV_NOTICE_MAX = 900;

/** What stands around a page's text for its use and says nothing about it: links that skip to a part, a cookie notice. */
function dropAround(root: El): void {
  for (const a of queryAll(root, 'a[href^="#"]')) if (SKIP_LINK.test(collapseSpace(a.textContent ?? ""))) a.remove();
  for (const e of queryAll(root, "div, section, aside, header")) {
    const t = collapseSpace(e.textContent ?? "");
    if (t.length <= GOV_NOTICE_MAX && GOV_NOTICE.test(t) && queryAll(e, "main, article, h1").length === 0) e.remove();
  }
  for (const e of queryAll(root, COOKIE_BAR)) if (e !== root && dense(e.textContent ?? "").length <= COOKIE_BAR_MAX && queryAll(e, "main, article, h1").length === 0) e.remove();
}

/** The part a page's own "skip to the main content" link leads to (public sites in Korea have one, and often no <main>). */
function skipTarget(document: Doc): El | undefined {
  for (const a of queryAll(document, 'a[href^="#"]').slice(0, 20)) {
    if (!SKIP_TO_MAIN.test(`${a.textContent ?? ""} ${a.getAttribute("title") ?? ""}`)) continue;
    const id = (a.getAttribute("href") ?? "").slice(1);
    const el = id === "" ? null : document.getElementById(id) as El | null;
    if (el === null || el.localName === "body" || el.closest(PAGE_CHROME) !== null) continue;
    if (dense(el.textContent ?? "").length >= MAIN_MIN_CHARS) return el;
  }
  return undefined;
}

const PAGE_CHROME = "nav, [role=navigation], header, [role=banner], footer, [role=contentinfo]";

/**
 * A page that marks its main part, without its menus, header and footer. Not the main part alone: a shop may keep the
 * goods in the cart beside it, in an <aside>. Undefined where the page marks none, or little is left.
 */
function withoutChrome(document: Doc): El | undefined {
  const MAIN = "main, [role=main]";
  if (queryAll(document, MAIN).length === 0) return skipTarget(document)?.cloneNode(true) as El | undefined;
  const body = document.body!.cloneNode(true) as El;
  for (const el of queryAll(body, PAGE_CHROME)) if (!el.closest?.(MAIN) && queryAll(el, MAIN).length === 0) el.remove();
  return dense(body.textContent ?? "").length >= MAIN_MIN_CHARS ? body : undefined;
}

/** Pictures a page of cards may show before they are left out of the text. */
const CARD_PICTURES_MAX = 30;

/**
 * On a page of cards (a shop's list) the addresses of the pictures were most of the text. Past CARD_PICTURES_MAX
 * pictures, those inside a link that says something itself are left out; answers how many.
 */
function dropCardPictures(root: El): number {
  const imgs = queryAll(root, "img[src]");
  if (imgs.length <= CARD_PICTURES_MAX) return 0;
  let n = 0;
  for (const img of imgs) {
    const link = img.closest?.("a[href]") as El | null | undefined;
    if (!link || dense(link.textContent ?? "").length < 2) continue;
    img.remove();
    n++;
  }
  return n;
}

/** `extraShare`: how much more than the article the container may hold. */
function semanticContainer(document: Doc, articleText: string, extraShare?: number): El | undefined {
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

// A shop's or portal's home has no article, and Readability then often takes the block of company details at the
// bottom. Such a pick is dropped when its text lies inside a footer: an element marked as one that holds no main
// content of its own (a wrapper named "...footer..." around the whole page is not one).
const FOOTER = "footer, [role=contentinfo], [id*=footer], [class*=footer], [id*=Footer], [class*=Footer]";
const NOT_IN_FOOTER = "main, article, [role=main], h1";

/** Share of the pick's words that must appear in the footer. Words, not runs of text: Readability rebuilds the blocks. */
const FOOTER_WORD_SHARE = 0.9;

function inFooter(document: Doc, articleText: string): boolean {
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

function textOutsideChrome(document: Doc, hiddenMarks: boolean): string {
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

/** The elements whose text is a block of its own (a line break goes on each side of it in the judged body text). */
const BLOCKS = "address, article, aside, blockquote, br, dd, details, dialog, div, dl, dt, fieldset, figcaption, figure, footer, form, "
  + "h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, td, th, tr, ul";
/** A private-use character, so the page's own line breaks (source formatting) do not count as block boundaries. */
const BLOCK_BREAK = "\uE000";
/** Whitespace collapsed to one space; each run of block boundaries (with the spaces around it) becomes one line break. */
function collapseKeepingBreaks(s: string): string {
  return s.replace(/\s+/g, " ").replace(/ ?\uE000[ \uE000]*/g, "\n").replace(/^\n|\n$/g, "").trim();
}

// A list page (a board, a shop's search results) keeps each item's title in a block that holds only its link, and
// Readability's conditional cleaning removes such blocks for their link density: the items stay, without their titles.
// When at least LIST_TITLES_MIN of them went that way, the page is read again without that cleaning, as Readability
// itself does when its first pass finds too little text.
const LIST_TITLES_MIN = 5;
/** A title link's text: at least this long, and at least LINK_SHARE of its parent's text. */
const TITLE_MIN_CHARS = 4;
const LINK_SHARE = 0.7;
/** How far above a title link its item may be. */
const ITEM_DEPTH = 6;
/** Links looked at, and list titles checked: the check stays cheap on a page of many thousands of links. */
const LINKS_MAX = 3000;
const TITLES_MAX = 200;

// A map page draws its map from tile images, dozens of them (hogangnono.com, Naver and Kakao maps): pictures of streets
// with no text, which crowded out the markers' prices and the page's own text. A tile's address ends in its zoom and
// grid position (".../18/224785/103937@2x.png", Kakao's ".../L3/1234/567.png") or carries them as x, y and z.
const TILE_PATH = /\/(L?)(\d{1,2})\/(\d+)\/(\d+)(?:@\dx)?\.(?:png|jpe?g|webp)$/i;

function isMapTile(src: string): boolean {
  try {
    const u = new URL(src);
    const p = TILE_PATH.exec(u.pathname);
    // At zoom z the grid is 2^z wide: a news photo's ".../2026/12/22/5781524.jpg" is no tile.
    if (p) return p[1] !== "" || (Number(p[3]) < 2 ** Number(p[2]) && Number(p[4]) < 2 ** Number(p[2]));
    const q = u.searchParams;
    return ["x", "y", "z"].every((k) => /^\d+$/.test(q.get(k) ?? ""));
  } catch { return false; }
}

/** A map shows a grid of tiles: fewer such addresses are more likely ordinary images in numbered folders. */
const TILES_MIN = 4;

/** Removes the map tile images under `root`; how many. */
function dropMapTiles(root: El): number {
  const tiles = queryAll(root, "img[src]").filter((img) => isMapTile(img.getAttribute("src") ?? ""));
  if (tiles.length < TILES_MIN) return 0;
  for (const img of tiles) img.remove();
  return tiles.length;
}

// A page with a table of contents says where its sections are: the headings its in-page links lead to. When the
// article extraction holds fewer than half of them, the smallest element holding them all is shown instead. namu.wiki
// needs it: each paragraph sits six divs deep and has few commas, so Readability's score never reaches the body's
// container and the flat footnote block wins.
const TOC_MIN = 3;
/** Links looked at for a table of contents. */
const TOC_LINKS_MAX = 2000;

function tocContainer(document: Doc, picked: string): El | undefined {
  const heads: El[] = [];
  for (const a of queryAll(document, "a[href^='#']").slice(0, TOC_LINKS_MAX)) {
    const raw = (a.getAttribute("href") ?? "").slice(1);
    if (!raw) continue;
    let id = raw;
    try { id = decodeURIComponent(raw); } catch { /* keep it as written */ }
    const target = (document.getElementById(id) ?? document.getElementById(raw)) as El | null;
    const head = target?.closest("h1,h2,h3,h4,h5,h6") as El | null | undefined;
    if (head && !head.contains(a) && !heads.includes(head)) heads.push(head);
  }
  if (heads.length < TOC_MIN) return undefined;
  const held = heads.filter((h) => { const d = dense(h.textContent ?? ""); return d !== "" && picked.includes(d); }).length;
  if (held * 2 >= heads.length) return undefined;
  let box = heads[0]!.parentElement as El | null;
  while (box && !heads.every((h) => box!.contains(h))) box = box.parentElement as El | null;
  if (!box || box.tagName === "BODY" || box.tagName === "HTML") return undefined;
  return dense(box.textContent ?? "").length > picked.length ? box : undefined;
}

type Article = { title?: string | null; byline?: string | null; content?: string | null; textContent?: string | null } | null;
type ReadabilityFlags = { _flags?: number; FLAG_STRIP_UNLIKELYS?: number; FLAG_WEIGHT_CLASSES?: number };

function readArticle(document: Doc, clean: boolean): Article {
  try {
    const reader = new Readability(document.cloneNode(true) as unknown as ConstructorParameters<typeof Readability>[0]);
    if (!clean) {
      const r = reader as unknown as ReadabilityFlags;
      if (typeof r._flags !== "number" || r.FLAG_STRIP_UNLIKELYS === undefined || r.FLAG_WEIGHT_CLASSES === undefined) return null;
      r._flags = r.FLAG_STRIP_UNLIKELYS | r.FLAG_WEIGHT_CLASSES;
    }
    return reader.parse();
  } catch { return null; }
}

/** Rows without their table: the extraction took a table's body for the article, and its cells would run together. */
const ROWS_ALONE = /<(?:div|section|article|p)\b[^>]*>\s*(?:<!--[^>]*-->\s*)*<tr\b/i;

/** The page's own table that holds the text of such an extract. */
function tableHolding(document: Doc, articleText: string): El | undefined {
  const a = dense(articleText), middle = a.slice(Math.floor(a.length / 2), Math.floor(a.length / 2) + PROBE_CHARS);
  const table = queryAll(document, "table").filter((t) => dense(t.textContent ?? "").includes(middle)).at(-1);
  if (table === undefined) return undefined;
  const box = document.createElement("div");   // what is converted is an element's inside
  box.appendChild(table.cloneNode(true));
  return box;
}

/** The longest text inside `item` but outside `skip`, whitespace collapsed. */
function longestOtherText(item: El, skip: El): string {
  let best = "";
  const walk = (n: El): void => {
    for (const c of Array.from(n.childNodes) as El[]) {
      if (c === skip) continue;
      if (c.nodeType === 3) { const t = collapseSpace(c.textContent ?? ""); if (t.length > best.length) best = t; } else if (c.nodeType === 1) walk(c);
    }
  };
  walk(item);
  return best;
}

/** Repeated title links (LIST_TITLES_MIN or more blocks of the same tag and class, each mostly one link). */
function listTitles(document: Doc): { link: El; block: El; text: string }[] {
  const groups = new Map<string, { link: El; block: El; text: string }[]>();
  const blockChars = new Map<El, number>();
  for (const link of queryAll(document, "a[href]").slice(0, LINKS_MAX)) {
    const text = collapseSpace(link.textContent ?? "");
    const block = link.parentElement as El | null;
    if (text.length < TITLE_MIN_CHARS || !block) continue;
    let chars = blockChars.get(block);
    if (chars === undefined) { chars = collapseSpace(block.textContent ?? "").length; blockChars.set(block, chars); }
    if (text.length < LINK_SHARE * chars) continue;
    const key = `${block.tagName}.${(block.getAttribute("class") ?? "").trim()}`;
    const list = groups.get(key) ?? [];
    list.push({ link, block, text });
    groups.set(key, list);
  }
  return [...groups.values()].filter((g) => g.length >= LIST_TITLES_MIN).flat().slice(0, TITLES_MAX);
}

/**
 * How many list titles `base` lost while keeping the rest of their item and `fuller` keeps: a title missing from both
 * was not part of the pick, and one whose item is missing too went with its item.
 */
function strippedTitles(titles: { block: El; text: string }[], base: string, fuller: string): number {
  let n = 0;
  for (const t of titles) {
    const d = dense(t.text);
    if (base.includes(d) || !fuller.includes(d)) continue;
    let item = t.block;
    for (let depth = 0; depth < ITEM_DEPTH; depth++) {
      const up = item.parentElement as El | null;
      if (!up) break;
      item = up;
      const other = longestOtherText(item, t.block);
      if (other.length < TITLE_MIN_CHARS) continue;
      if (base.includes(dense(other))) n++;
      break;
    }
  }
  return n;
}

const plain = (s: string): string => collapseSpace(s.replace(/[#*_`[\]()>|\\]/g, " ")).toLowerCase();
/** Whether the first lines of the Markdown already carry the title or the part's own first <h1>. */
function startsWithHeadline(markdown: string, title: string, root: El): boolean {
  const head = plain(markdown.slice(0, 400));
  const h1 = collapseSpace(root.querySelector("h1")?.textContent ?? "");
  return head.includes(plain(title)) || (h1 !== "" && head.includes(plain(h1)));
}

export function htmlToMarkdown(html: string, o: HtmlOptions): HtmlResult {
  const sel = o.select ?? {};
  const notes: string[] = [];
  const document = parsePage(html);
  framesetBody(document);
  const credits = readCredits(document);
  const toFill = unfilled(document);
  const imageAttrs = sel.imageAttr ?? DEFAULT_IMAGE_ATTRS;
  const ownText = documentText(document); // also removes scripts, styles, noscript and template
  let text = ownText;
  if (o.frames?.length) {
    inlineFrames(document, o.frames, o.baseUrl, imageAttrs);
    text = documentText(document);   // the frames' own scripts and styles go too
  }
  const meaningful = meaningfulImages(document);
  const bodyText = textOutsideChrome(document, o.hiddenMarks === true);
  const bodyChars = bodyText.length;
  // The marks were for the judgment only: the Markdown keeps those elements (a closed accordion stays readable), not the marks.
  if (o.hiddenMarks) for (const el of queryAll(document, HIDDEN_SELECTOR_MARKED)) el.removeAttribute(HIDDEN_ATTR);
  absolutize(document, o.baseUrl, imageAttrs);
  if (sel.drop?.length) removeAll(document, sel.drop);
  normalizeTables(document);
  dropLinkTitles(document);
  plainCode(document);
  oneLineHeadings(document);
  for (const e of queryAll(document, UNSHOWN_MESSAGE)) e.remove();

  let title = readTitle(document, sel.title, undefined);
  const body = (document.body ?? document.documentElement) as El;
  let root = body;
  /** The part shown came from article extraction. */
  let articleRoot = false;
  /** What the extraction took for the byline (and out of the text); set when the part shown is an article's. */
  let byline: string | undefined;
  let head: ReturnType<typeof headMatter> | undefined;
  const main = sel.main ? queryAll(document, sel.main)[0] : undefined;
  if (sel.main && !main) notes.push(`main selector "${sel.main}" matched nothing; whole page shown`);
  if (main) {
    root = main;
  } else if (o.mode === "article") {
    let article = readArticle(document, true);
    const titles = article?.textContent ? listTitles(document) : [];
    const base = dense(article?.textContent ?? "");
    if (titles.filter((t) => !base.includes(dense(t.text))).length >= LIST_TITLES_MIN) {
      const fuller = readArticle(document, false);
      if (fuller?.content && strippedTitles(titles, base, dense(fuller.textContent ?? "")) >= LIST_TITLES_MIN) {
        article = fuller;
        notes.push("article extraction dropped the titles of a list; read again with them");
      }
    }
    const parsed = article?.content ? parsePage(article.content).body as El : null;
    const kept = parsed ? collapseSpace(parsed.textContent ?? "").length : 0;
    const toc = tocContainer(document, dense(parsed?.textContent ?? ""));
    // Article extraction is made for prose. On a cart, a list of goods or an app's page it drops what looks like clutter
    // (the goods in the cart) and says nothing: there the page is shown without its menus.
    const own = toc || (parsed && inFooter(document, collapseSpace(parsed.textContent ?? ""))) || (parsed && proseShare(parsed) >= PROSE_SHARE
      && !(kept < ARTICLE_MIN_SHARE * text.length && kept < ARTICLE_MIN_CHARS)) ? undefined : withoutChrome(document);
    if (own) {
      root = own;
      articleRoot = true;
      notes.push("not an article: the page is shown without its menus, header and footer (mode full keeps them)");
    } else if (toc) {
      root = toc;
      if (!sel.title && article?.title) title = readTitle(document, undefined, collapseSpace(article.title));
      articleRoot = true;
      notes.push("article extraction missed the sections the table of contents lists; the part holding them is shown");
    } else if (parsed && kept > 0) {
      // Only the part shown is converted: the whole page is converted (below) only when it is the one shown.
      if (kept < ARTICLE_MIN_SHARE * text.length && kept < ARTICLE_MIN_CHARS) {
        const mainPart = withoutChrome(document);
        if (mainPart) {
          root = mainPart;
          articleRoot = true;
          notes.push("not an article: the page is shown without its menus, header and footer (mode full keeps them)");
        } else notes.push(`article extraction kept ${kept} of ${text.length} characters; whole page shown`);
      } else if (inFooter(document, collapseSpace(parsed.textContent ?? ""))) {
        notes.push("article extraction picked the page footer; whole page shown");
      } else {
        root = (ROWS_ALONE.test(article!.content ?? "") ? tableHolding(document, parsed.textContent ?? "") : undefined) ?? semanticContainer(document, collapseSpace(parsed.textContent ?? "")) ?? parsed;
        if (root === parsed && kept < LOSSY_SHARE * text.length && proseShare(parsed) < PROSE_SHARE) notes.push(`this page is no article: the extract holds ${kept} of ${text.length} characters and may miss parts (mode full: the whole page)`);
        if (!sel.title) title = readTitle(document, undefined, collapseSpace(article!.title ?? ""));
        articleRoot = true;
        byline = collapseSpace(article!.byline ?? "");
        head = headMatter(document, title ?? "", collapseSpace(root.textContent ?? ""));
        // The text's first paragraphs were dropped: the page's own container has them, and what stands between them.
        const whole = head.paragraphs.length > 0 && root === parsed ? semanticContainer(document, collapseSpace(parsed.textContent ?? ""), LOST_LEAD_EXTRA_SHARE) : undefined;
        if (whole) {
          root = whole;
          head = undefined;
          notes.push("article extraction dropped the first paragraphs; the page's main part is shown");
        }
        // Of a page of many parts (a question with its answers, a shop's page with its FAQ) the extraction takes one and says nothing.
        const part = largestMain(document);
        // Counted in prose: a page's lists (every release of a package) are not what an article lacks.
        const holds = part === undefined ? 1 : proseChars(root) / Math.max(1, proseChars(part));
        if (part !== undefined && holds < MAIN_SHARE_SHOWN) {
          root = part;
          head = undefined;
          byline = undefined;
          notes.push(`article extraction kept ${Math.round(holds * 100)}% of the prose in the page's main part; the main part is shown`);
        }
        const comments = commentsLeftOut(document, root.textContent ?? "");
        if (comments > 0) notes.push(`the page's comments (${comments} characters) are left out; mode full has them`);
        const sections = putBackSections(document, root);
        if (sections > 0) notes.push(`article extraction had dropped ${sections} section${sections === 1 ? "" : "s"}; put back between those beside ${sections === 1 ? "it" : "them"}`);
        const back = putBack(document, root);
        if (back.tables + back.code > 0) notes.push(`article extraction had dropped ${[...(back.tables > 0 ? [`${back.tables} table${back.tables === 1 ? "" : "s"}`] : []), ...(back.code > 0 ? [`${back.code} code block${back.code === 1 ? "" : "s"}`] : [])].join(" and ")}; put back under their headings`);
        if (part !== undefined && root !== part) {
          const prose = proseChars(root) / Math.max(1, proseChars(part)), all = dense(root.textContent ?? "").length / Math.max(1, dense(part.textContent ?? "").length);
          if (prose < MAIN_SHARE_SAID || all < MAIN_SHARE_SAID_ALL) notes.push(`the extract holds ${Math.round(all * 100)}% of the text in the page's main part (mode full: the whole page)`);
        }
      }
    } else {
      notes.push("article extraction found nothing; whole page shown");
    }
  }

  for (const s of sel.last ?? []) for (const el of queryAll(root, s)) root.appendChild(el);
  if (o.mode === "article") dropAround(root);
  const tiles = dropMapTiles(root);
  if (tiles > 0) notes.push(`${tiles} map tile image${tiles === 1 ? "" : "s"} left out`);
  const images: string[] = [];
  const cardPictures = (): void => {
    const n = o.mode === "article" ? dropCardPictures(root) : 0;
    if (n > 0) notes.push(`${n} pictures inside links left out (mode full keeps them)`);
  };
  for (const img of Array.from(root.querySelectorAll("img[src]"))) {
    const src = img.getAttribute("src");
    if (src && !images.includes(src)) images.push(src);
  }
  cardPictures();
  let markdown = toMarkdown(newTurndown(), root);
  // Readability takes the headline out of the article (it becomes the title): put it back on top, unless the text
  // already starts with it or with the part's own <h1>.
  if (articleRoot && title && !startsWithHeadline(markdown, title, root)) markdown = `# ${title}\n\n${markdown}`;
  const under = head === undefined ? "" : [head.line, ...head.paragraphs].filter((s) => s !== "").join("\n\n");
  const credit = byline === undefined ? "" : [under, creditLine(credits, byline || undefined, `${under}\n${markdown}`)].filter((s) => s !== "").join("\n\n");
  if (credit !== "") markdown = /^# .*\n/.test(markdown) ? markdown.replace(/^# .*\n/, (h) => `${h}\n${credit}\n`) : `${credit}\n\n${markdown}`;
  const contentChars = root === body ? text.length : collapseSpace(root.textContent ?? "").length;
  return { markdown, title, images, visibleChars: text.length, meaningfulImages: meaningful, text, ownText, contentChars, bodyChars, bodyText, ...(toFill !== undefined ? { toFill } : {}), mainMissed: !!sel.main && !main, notes };
}
