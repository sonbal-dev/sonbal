// HTML to Markdown: Readability for articles, a whole-page conversion otherwise, with site selectors.
import { Readability, TurndownService, gfm, parseHTML } from "../deps.js";
import { isChromeName } from "../chrome-name.js";
import { collapseSpace, documentText, parsePage } from "../detect.js";
import { IMAGE_MIN_PX } from "../render-types.js";
import { HIDDEN_ATTR } from "../page-snapshot.js";

/** The elements a browser snapshot marked as not rendered (see HIDDEN_ATTR). */
const HIDDEN_SELECTOR_MARKED = `[${HIDDEN_ATTR}]`;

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
function removeAll(root: El | Doc, selectors: string[]): void { for (const s of selectors) for (const el of queryAll(root, s)) el.remove(); }

/**
 * Make every table plain enough for GFM: a table nested in a cell becomes its text, colspan/rowspan are expanded so
 * each row has the same column count, and the first row becomes the header. A rowspan's text is repeated down its rows
 * and a header cell's across its columns (a group heading over its columns); a data cell's colspan, and any cell that
 * spans the whole table, leave the cells beside it empty (an infobox's "Area | Area | 605 km² | 605 km²").
 */
function normalizeTables(document: Doc): void {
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

function newTurndown(): Td {
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  td.use(gfm);
  td.remove(["script", "style", "noscript", "template"]);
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
const PROBE_CHARS = 60;

// Compared without any whitespace: Readability rebuilds the blocks, so the spaces between them differ.
const dense = (s: string): string => s.replace(/\s+/g, "");

function semanticContainer(document: Doc, articleText: string): El | undefined {
  const a = dense(articleText);
  const n = a.length;
  if (n < PROBE_CHARS * 2) return undefined;
  const probes = [a.slice(0, PROBE_CHARS), a.slice(Math.floor(n / 2), Math.floor(n / 2) + PROBE_CHARS)];
  let best: { el: El; chars: number } | undefined;
  for (const el of queryAll(document, "main, article, [role=main]")) {
    const t = dense(el.textContent ?? "");
    const extra = t.length - n;
    if (extra < 0 || extra > CONTAINER_EXTRA_CHARS || extra > CONTAINER_EXTRA_SHARE * n) continue;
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
const TILE_PATH = /\/(?:L?\d{1,2})\/\d+\/\d+(?:@\dx)?\.(?:png|jpe?g|webp)$/i;

function isMapTile(src: string): boolean {
  try {
    const u = new URL(src);
    if (TILE_PATH.test(u.pathname)) return true;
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

type Article = { title?: string | null; content?: string | null; textContent?: string | null } | null;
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

  let title = readTitle(document, sel.title, undefined);
  const body = (document.body ?? document.documentElement) as El;
  let root = body;
  /** The part shown came from article extraction. */
  let articleRoot = false;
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
    if (toc) {
      root = toc;
      if (!sel.title && article?.title) title = readTitle(document, undefined, collapseSpace(article.title));
      articleRoot = true;
      notes.push("article extraction missed the sections the table of contents lists; the part holding them is shown");
    } else if (parsed && kept > 0) {
      // Only the part shown is converted: the whole page is converted (below) only when it is the one shown.
      if (kept < ARTICLE_MIN_SHARE * text.length && kept < ARTICLE_MIN_CHARS) {
        notes.push(`article extraction kept ${kept} of ${text.length} characters; whole page shown`);
      } else if (inFooter(document, collapseSpace(parsed.textContent ?? ""))) {
        notes.push("article extraction picked the page footer; whole page shown");
      } else {
        root = semanticContainer(document, collapseSpace(parsed.textContent ?? "")) ?? parsed;
        if (!sel.title) title = readTitle(document, undefined, collapseSpace(article!.title ?? ""));
        articleRoot = true;
      }
    } else {
      notes.push("article extraction found nothing; whole page shown");
    }
  }

  for (const s of sel.last ?? []) for (const el of queryAll(root, s)) root.appendChild(el);
  const tiles = dropMapTiles(root);
  if (tiles > 0) notes.push(`${tiles} map tile image${tiles === 1 ? "" : "s"} left out`);
  const images: string[] = [];
  for (const img of Array.from(root.querySelectorAll("img[src]"))) {
    const src = img.getAttribute("src");
    if (src && !images.includes(src)) images.push(src);
  }
  let markdown = toMarkdown(newTurndown(), root);
  // Readability takes the headline out of the article (it becomes the title): put it back on top, unless the text
  // already starts with it or with the part's own <h1>.
  if (articleRoot && title && !startsWithHeadline(markdown, title, root)) markdown = `# ${title}\n\n${markdown}`;
  const contentChars = root === body ? text.length : collapseSpace(root.textContent ?? "").length;
  return { markdown, title, images, visibleChars: text.length, meaningfulImages: meaningful, text, ownText, contentChars, bodyChars, bodyText, mainMissed: !!sel.main && !main, notes };
}
