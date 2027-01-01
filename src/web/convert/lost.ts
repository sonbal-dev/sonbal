/**
 * Data that article extraction threw away. It counts the links in a block, and a table of links (the presidents of a
 * country, each with a page) looks like a menu to it: gone, and nothing says so. A table or a code block of the page's own
 * content that is missing from the extract is put back under the heading it stood under.
 */
import type { parseHTML } from "linkedom";

type Doc = ReturnType<typeof parseHTML>["document"];
type El = NonNullable<ReturnType<Doc["querySelector"]>>;

const dense = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
/** Where a page keeps what is not its content. */
const ASIDE = "nav,footer,aside,header,form,[role=navigation],[role=contentinfo],[role=banner],[role=dialog],[hidden],[aria-hidden=true]";
/** Of these, the ones that are never the page's frame. */
const MENU = "nav,footer,aside,[role=navigation],[role=contentinfo],[role=dialog],[hidden],[aria-hidden=true]";
const NOT_DATA = /navbox|sidebar|ambox|metadata|(?:^|\s|-)toc(?:$|\s|-)|calendar|pagination/i;
const ROWS_MIN = 4;
const TEXT_MIN = 150;
const PRE_MIN = 20;
/** Almost all of it links: a menu made as a table. */
const LINK_SHARE_MAX = 0.95;
/** Only against a page that is nothing but lost blocks: a lower limit left the twenty-first table out in silence. */
const PUT_BACK_MAX = 500;

const RECORDS_MIN = 5, CELLS_MIN = 3, CELL_CHARS = 40;
/**
 * The rows of a list drawn as a table: item after item with the same cells (python.org's releases: version, date, download),
 * two of the columns with a figure in them. A list of related articles has a date at most, and is none.
 */
function records(list: El): El[][] | undefined {
  const items = Array.from(list.children) as El[];
  if (items.length < RECORDS_MIN || items.some((x) => x.localName !== "li") || list.querySelector("ul,ol,table,h1,h2,h3,h4,h5,h6,p,img,input,select") !== null) return undefined;
  const rows = items.map((x) => Array.from(x.children) as El[]), wide = rows[0]!.length;
  if (wide < CELLS_MIN || rows.some((r) => r.length !== wide)) return undefined;
  if (rows.some((r) => r.some((c) => dense(c.textContent ?? "").length > CELL_CHARS))) return undefined;
  const figures = rows[0]!.filter((_, i) => rows.filter((r) => /\d/.test(r[i]!.textContent ?? "")).length > rows.length * 0.6).length;
  return figures >= 2 ? rows : undefined;
}

/** What goes back for a lost block: its copy, a list of records as the table it is. */
function copyOf(document: Doc, b: El): El {
  const rows = b.localName === "ol" || b.localName === "ul" ? records(b) : undefined;
  if (rows === undefined) return b.cloneNode(true) as El;
  const table = document.createElement("table");
  // Its column names stand in a box of their own right above it, one for each cell.
  const above = b.previousElementSibling as El | null, names = above === null ? [] : Array.from(above.children) as El[];
  const line = (cells: El[], tag: string): void => {
    const tr = document.createElement("tr");
    for (const c of cells) { const td = document.createElement(tag); td.innerHTML = c.innerHTML; tr.appendChild(td); }
    table.appendChild(tr);
  };
  if (names.length === rows[0]!.length && names.every((c) => dense(c.textContent ?? "").length <= CELL_CHARS)) line(names, "th");
  for (const r of rows) line(r, "td");
  return table as unknown as El;
}

function isData(t: El): boolean {
  if (t.closest(ASIDE) !== null) return false;
  for (let e: El | null = t; e !== null; e = e.parentElement as El | null) if (e.localName !== "body" && e.localName !== "html" && NOT_DATA.test(`${e.getAttribute("class") ?? ""} ${e.getAttribute("id") ?? ""}`)) return false;
  if (t.localName === "pre") return dense(t.textContent ?? "").length >= PRE_MIN;
  const list = t.localName === "ol" || t.localName === "ul";
  if (list && records(t) === undefined) return false;
  const rows = Array.from(t.querySelectorAll("tr"));
  if (list) { /* its rows were looked at */ } else if (rows.length < ROWS_MIN || rows.filter((r) => r.querySelectorAll("td,th").length >= 2).length < ROWS_MIN) return false;
  const all = dense(t.textContent ?? "").length;
  const linked = Array.from(t.querySelectorAll("a[href]")).reduce((n, a) => n + dense(a.textContent ?? "").length, 0);
  return all >= TEXT_MIN && linked <= LINK_SHARE_MAX * all;
}

/** Whether the extract holds the block: most of a few pieces from all over it. */
function kept(t: El, body: string): boolean {
  const pieces = t.localName === "pre" ? [dense(t.textContent ?? "").slice(0, 60)]
    // By rows: the cells of a table of numbers are too short to say where they are from.
    : Array.from(t.querySelectorAll("tr,li")).map((r) => dense(r.textContent ?? "")).filter((s) => s.length >= 5).map((s) => s.slice(0, 60));
  if (pieces.length === 0) return true;
  const step = Math.max(1, Math.floor(pieces.length / 12)), some = pieces.filter((_, i) => i % step === 0);
  return some.filter((s) => body.includes(s)).length > some.length * 0.4;
}

const HEADS_MIN = 3;
const DASHED = /(?<![-\w])-+\.-{2,}(?!-)|(?<![-\w])--:--(?![-\w])|(?<![-\w])-{4,6}(?=\s*(?:%|bps?\b))/g, DASHED_MIN = 3;
/** What `unfilled` says of a page whose parts are not all put together yet. */
export const PARTS_TO_COME = "parts that are put together in the browser";
const NO_DATA_YET = /^(?:data is (?:currently )?(?:not available|unavailable)|no data available|loading data)\.?$/i;
const FIGURE_PLACE = /(?:^|\s)js-[\w-]*(?:price|last|change|close|quote)(?![a-z])/i, PLACES_MIN = 3;
const LOADING = /^(?:loading\b|불러오는 중|로딩|読み込み中)/i;
const PATTERN_ROWS = 4, PATTERN = /(?:19[79]\d|0000)[.\/-]\d{2}[.\/-]\d{2}|\{\{|\$\{|#\{/;
const MOUNT = /(?<![a-z])mount(?:[-_]?(?:node|point|here))?(?![a-z])|(?<![a-z])(?:react|vue|app)[-_]?root(?![a-z])/i, LISTS = /search|list|results?(?![a-z])|table|grid/i, LIST_PLACE = /(?<![a-z])(?:list(?:[-_]?(?:view|items?|area|wrap(?:per)?|container))?|results?(?:[-_]?list)?|grid(?:[-_]?view)?)(?![a-z])/i;
const KINDS_MIN = 4;
const COUNTS_NONE = /^(?:(?:showing\s+)?(?:0|\{\w+\})\s+(?:results?|items?|publications?|articles?)(?:\s+found)?|(?:총|전체|검색\s?결과)\s*:?\s*0\s*건)\.?$/i, RESULTS_ID = /(?:^|[-_])results?$|(?:search|list)results?$/i, SEARCH_TEXT_MAX = 1_500;
const NO_SHOW = /display:\s*none|visibility:\s*hidden|(?:^|;)\s*(?:width|height):\s*0/i;

/** The one row of a table that found nothing. True of a search; of a page opened without any condition, often only what stands there until its script asks. */
const NO_ROWS_FOUND = /^(?:(?:검색|조회|등록)(?:된|할)?\s*)?(?:데이터|자료|결과|내역|내용|정보)(?:이|가|은|는)?\s*(?:존재하지\s*않|없)[가-힣]*[.!]?$/;
const ASKS_FOR_DATA = /\$\.(?:ajax|get|post|getJSON)\s*\(|\bfetch\s*\(|\.submit\s*\(\s*\)|XMLHttpRequest|\baxios\b/;
const BLANK_ROWS = 4;
const SETTINGS_MIN = 3, SETTINGS_TEXT_MAX = 300;
/** Rows that are drawn and numbered but say nothing yet: beside the rank, every cell is empty or a dash. */
function blankRows(t: El): boolean {
  const rows = (Array.from(t.querySelectorAll("tr")) as El[]).map((r) => Array.from(r.querySelectorAll("td")) as El[]).filter((c) => c.length > 0);
  return rows.length >= BLANK_ROWS && rows.every((cells) => cells.length >= 3 && cells.filter((c) => /^[-–]?$/.test((c.textContent ?? "").trim()) && c.querySelector("img, input, select, svg, canvas") === null).length >= cells.length - 1);
}

/** A dash or nothing in every cell of a table with this many: its figures come from a script (an airport's waiting times). A row's own name may be a cell. */
const DASH_CELLS = 8;
function dashesOnly(t: El): boolean {
  const said = (Array.from(t.querySelectorAll("tr")) as El[]).flatMap((r) => { const c = (Array.from(r.querySelectorAll("td")) as El[]).map((x) => (x.querySelector("img, input, select, button, svg, canvas") === null ? (x.textContent ?? "").trim() : "drawn")); return r.querySelector("th") === null ? c.slice(1) : c; });
  return said.length >= DASH_CELLS && said.every((x) => /^[-–]?$/.test(x));
}

/** Whether a heading's own box says nothing but the heading, over an empty element that has an id. */
function emptyPart(h: El, shown: (e: El) => boolean): boolean {
  const name = dense(h.textContent ?? "");
  if (name.length < 2 || h.closest(ASIDE) !== null || !shown(h)) return false;
  let box = h.parentElement as El | null;
  for (let i = 0; box !== null && i < 3; i++, box = box.parentElement as El | null) {
    if (box.localName === "body" || box.localName === "main" || dense(box.textContent ?? "") !== name || box.querySelector("img, picture, video, svg, canvas, iframe, input, object, embed") !== null) return false;
    if ((Array.from(box.querySelectorAll("div[id], ul[id], section[id]")) as El[]).some((e) => e.children.length === 0 && dense(e.textContent ?? "") === "" && shown(e))) return true;
  }
  return false;
}

/**
 * What the page's scripts are still to fill in, in the page as the server sent it: a table with its column heads and no
 * row, a shown frame with no address (a statistics site's table). Such a page looks whole and has its data missing.
 */
export function unfilled(document: Doc, url = ""): string | undefined {
  const shown = (e: El): boolean => { for (let p: El | null = e; p !== null; p = p.parentElement as El | null) if (p.hasAttribute("hidden") || NO_SHOW.test(p.getAttribute("style") ?? "")) return false; return true; };
  const scripts = (): boolean => (Array.from(document.querySelectorAll("script")) as El[]).some((s) => ASKS_FOR_DATA.test(s.textContent ?? ""));
  let asks: boolean | undefined;
  for (const t of Array.from(document.querySelectorAll("table")) as El[]) {
    const cells = t.querySelectorAll("td");
    if (t.querySelectorAll("th").length >= HEADS_MIN && t.closest(ASIDE) === null && shown(t)) {
      if (cells.length === 1 && !url.includes("?") && NO_ROWS_FOUND.test((cells[0]!.textContent ?? "").replace(/\s+/g, " ").trim()) && (asks ??= scripts())) return "a table that says it has no data before anything was asked";
      if (blankRows(t) && (asks ??= scripts())) return "a table whose rows are empty";
      if (dashesOnly(t) && document.querySelector("script") !== null) return "a table with no value in it";
    }
    if (t.querySelectorAll("th").length >= HEADS_MIN && t.querySelector("td") === null && Array.from(t.querySelectorAll("tr")).length <= 2 && t.closest(ASIDE) === null && shown(t)) return "a table with no rows";
    // A body with a name of its own and nothing in it, under column heads: the script's place to put the rows.
    const bodies = Array.from(t.querySelectorAll("tbody")) as El[];
    if (bodies.length > 0 && bodies.every((b) => b.hasAttribute("id") && b.children.length === 0) && t.querySelector("th") !== null && t.querySelector("td") === null && t.closest(ASIDE) === null && shown(t)) return "a table with no rows";
  }
  // Neither heads nor rows in a table (often hidden until it has them), on a page that says it is loading.
  if ((Array.from(document.querySelectorAll("[role=status], [aria-busy=true]")) as El[]).some((e) => LOADING.test((e.textContent ?? "").trim()) && shown(e))
    && (Array.from(document.querySelectorAll("table")) as El[]).some((t) => t.querySelector("th, td") === null && t.closest("nav, footer, aside") === null)) return "a table that is loading";
  // Elements the scripts know by a "js-" name for a price or a change, all empty (a quote page): the figures come later.
  const places = (Array.from(document.querySelectorAll("[class*='js-']")) as El[]).filter((e) => e.children.length === 0 && FIGURE_PLACE.test(e.getAttribute("class") ?? "") && e.closest(ASIDE) === null && shown(e));
  if (places.length >= PLACES_MIN && places.every((e) => (e.textContent ?? "").trim() === "")) return "places for figures with none in them";
  for (const f of Array.from(document.querySelectorAll("iframe")) as El[]) {
    if ((f.getAttribute("src") ?? "").trim() !== "" || f.hasAttribute("srcdoc") || /^0/.test(f.getAttribute("width") ?? "") || /^0/.test(f.getAttribute("height") ?? "")) continue;
    // Loaded when scrolled to (data-src): a video or an advertisement, whose address is there.
    if (Array.from(f.attributes).some((a) => /^(?:https?:)?\/\//.test(a.value)) || !shown(f) || f.closest(ASIDE) !== null) continue;
    // A target for a form or a download carries a name only; one that shows something is described or styled.
    if (f.hasAttribute("title") && !/\bad\b|광고|빈\s*프레임|empty|hidden/i.test(`${f.getAttribute("title")} ${f.getAttribute("id") ?? ""} ${f.getAttribute("class") ?? ""}`)) return "a frame with no address";
  }
  // A box with settings for a script and nothing in it, all there is under the page's title (the ECB's lists).
  const main = document.querySelector("main, [role=main]") as El | null;
  if (main !== null && dense(main.textContent ?? "").length < SETTINGS_TEXT_MAX && document.querySelector("script[src]") !== null
    && (Array.from(main.querySelectorAll("div, section")) as El[]).some((e) => e.children.length === 0 && (e.textContent ?? "").trim() === "" && Array.from(e.attributes).filter((x) => x.name.startsWith("data-")).length >= SETTINGS_MIN && shown(e))) return "an empty box its scripts fill";
  // A heading over a box with a name of its own and nothing in it (a fund page's "Holdings"): the script's place for that part.
  if (document.querySelector("script") !== null && (Array.from(document.querySelectorAll("h1, h2, h3, h4")) as El[]).some((h) => emptyPart(h, shown))) return "a heading with an empty place under it";
  // An empty place a script mounts a list in, by its name ("js-search-mountnode"): the page around it reads whole (NBER's papers).
  if (document.querySelector("script[src]") !== null && (Array.from(document.querySelectorAll("div, section")) as El[]).some((e) => {
    const name = `${e.getAttribute("class") ?? ""} ${e.getAttribute("id") ?? ""}`;
    return MOUNT.test(name) && LISTS.test(name) && e.children.length === 0 && (e.textContent ?? "").trim() === "" && e.closest(ASIDE) === null && e.closest("header") === null && shown(e);
  })) return "an empty place for a list";
  // The same kind of place, beside the pattern its rows are drawn from (WHO's news, whose hidden "no results" was all there was to read).
  if (document.querySelector('script[type*="tmpl"], script[type*="template"]') !== null && (Array.from(document.querySelectorAll("div, section, ul, ol")) as El[]).some((e) =>
    LIST_PLACE.test(`${e.getAttribute("class") ?? ""} ${e.getAttribute("id") ?? ""}`) && e.children.length === 0 && (e.textContent ?? "").trim() === "" && e.closest(ASIDE) === null && shown(e))) return "a list its scripts draw from a pattern";
  // A search page opened without a question that counts nothing, or has its place for the results empty, on a page with
  // little else: its script asks for the whole list once it runs. Said as it is, that reads as "there are none".
  if (!url.includes("?") && document.querySelector("script[src]") !== null) {
    const place = (e: El): boolean => e.closest(ASIDE) === null && e.closest("header") === null && shown(e);
    const counts = (Array.from(document.querySelectorAll("p, div, span, h2, h3, strong")) as El[]).some((e) => e.children.length === 0 && COUNTS_NONE.test((e.textContent ?? "").replace(/\s+/g, " ").trim()) && (e.getAttribute("aria-hidden") === "true" ? place(e.parentElement as El) : place(e)));   // read out elsewhere, but seen
    const empty = (): boolean => dense((main ?? document.body)?.textContent ?? "").length < SEARCH_TEXT_MAX
      && (Array.from(document.querySelectorAll("div[id], ul[id], ol[id], section[id]")) as El[]).some((e) => RESULTS_ID.test(e.getAttribute("id") ?? "") && e.querySelector("img, input, iframe, canvas, svg") === null && (e.textContent ?? "").trim() === "" && place(e));
    if (counts || empty()) return "a list that counts nothing before anything was asked";
  }
  // The answer to a search whose every kind is counted as none: counted before the script asked. The kinds have names of
  // their own ("공지사항 (0)", "민원서비스 (0)"), unlike the "리뷰 (0)" of every goods in a list.
  if (url.includes("?") && document.querySelector("script[src]") !== null) {
    const kinds = new Map((Array.from(document.querySelectorAll("label, a, li, span, button, em")) as El[]).filter((e) => e.children.length === 0 && shown(e)).flatMap((e): [string, string][] => {
      const m = /^([^()]{2,20})\(\s*([\d,]+)\s*(?:건|개)?\)$/.exec((e.textContent ?? "").replace(/\s+/g, " ").trim());
      return m === null ? [] : [[m[1]!.trim(), m[2]!]];
    }));
    if (kinds.size >= KINDS_MIN && [...kinds.values()].every((n) => n === "0")) return "a search that counts nothing of any kind yet";
  }
  // A page put together by scripts from its parts (Adobe's Edge Delivery): as sent, their settings stand between the texts.
  if (document.querySelector('script[src*="/scripts/aem.js"], script[src*="/scripts/lib-franklin.js"]') !== null
    && (document.querySelector("[data-section-status]") === null || document.querySelector('[data-section-status]:not([data-section-status="loaded"]), [data-block-status]:not([data-block-status="loaded"])') !== null)) return PARTS_TO_COME;
  // Where the data will stand, a notice that there is none yet (Nasdaq's tables): true of the page as sent, not of the data.
  for (const e of Array.from(document.querySelectorAll("span, p, div, td")) as El[]) {
    if (e.children.length === 0 && NO_DATA_YET.test((e.textContent ?? "").trim()) && document.querySelector("script[src]") !== null) return "a notice that data is not available";
  }
  // Figures drawn as dashes until they come ("-.---%", "--:--"). A real empty value is one dash or two.
  let dashes = 0;
  for (const m of (document.body?.textContent ?? "").matchAll(DASHED)) if (m[0] !== "" && ++dashes >= DASHED_MIN && document.querySelector("script") !== null) return "figures drawn as dashes";
  // A list drawn as a pattern: every row the same, with a date or a count no real row has ("조회수0 등록일1999.01.01" ten times), often in a hidden box the scripts copy from.
  for (const list of Array.from(document.querySelectorAll("ul, ol, tbody")) as El[]) {
    const items = Array.from(list.children).map((x) => (x.textContent ?? "").replace(/\s+/g, " ").trim()).filter((s) => s !== "");
    if (items.length >= PATTERN_ROWS && new Set(items).size === 1 && PATTERN.test(items[0]!) && list.closest("nav, footer, aside") === null) return "a list whose rows are all the same pattern";
  }
  return undefined;
}

/** A figure's name is this short, and this many of them gone make the figures left unreadable. */
const LABEL_CHARS = 40, FIGURE_CHARS = 24, LEAVES_MAX = 6000;
export const LABELS_LOST_MIN = 5;

/**
 * How many names and figures the extract parted, keeping one and not the other (a fund page's "Net assets" with no
 * number after it is as useless as a number alone): of "Market capitalization | 4.97 T" a cleaner that takes the
 * name's box for clutter leaves "4.97 T", which nobody can read. `text`: the extract's text.
 */
export function labelsLost(document: Doc, text: string): number {
  const kept = dense(text);
  const leaves: string[] = [];
  const walk = (n: El): void => {
    for (const c of Array.from(n.childNodes) as El[]) {
      if (leaves.length >= LEAVES_MAX) return;
      if (c.nodeType === 3) { const t = (c.textContent ?? "").replace(/\s+/g, " ").trim(); if (t !== "") leaves.push(t); }
      else if (c.nodeType === 1 && !/^(script|style|template|noscript|nav|footer|header|svg|select)$/.test(c.localName)) walk(c);
    }
  };
  const main = document.querySelector("main, [role=main]") ?? document.body;
  if (main) walk(main as El);
  const lost = new Set<string>();
  for (let i = 1; i < leaves.length; i++) {
    const name = leaves[i - 1]!, figure = leaves[i]!;
    if (figure.length > FIGURE_CHARS || !/\d/.test(figure) || name.length > LABEL_CHARS || /\d/.test(name) || !/\p{L}{2}/u.test(name)) continue;
    // A short figure ("5") is found in any text by chance.
    if (dense(figure).length >= 3 && kept.includes(dense(figure)) !== kept.includes(dense(name))) lost.add(name);
  }
  return lost.size;
}

/** Whether `e` is a section like one beside it: same element, same class, each with its own heading. */
const alike = (a: El, b: El): boolean => a.localName === b.localName && (a.getAttribute("class") ?? "") === (b.getAttribute("class") ?? "");
const SECTIONS_MAX = 500;

/**
 * Puts back a section that was dropped from among its like: the extract has the sections beside it (the same element and
 * class, each under a heading) and not this one, a chapter of a manual whose code made it look like clutter. How many.
 */
export function putBackSections(document: Doc, root: El): number {
  const heads = new Map<string, El>();
  for (const h of Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6"))) { const t = dense(h.textContent ?? ""); if (t !== "" && !heads.has(t)) heads.set(t, h); }
  const own = (s: El): El | null => { const f = s.querySelector("h1,h2,h3,h4,h5,h6"); return f !== null && dense(f.textContent ?? "") !== "" ? f : null; };
  let n = 0;
  for (const h of Array.from(document.querySelectorAll("h2,h3,h4,h5"))) {
    const name = dense(h.textContent ?? "");
    if (name === "" || heads.has(name) || h.closest(ASIDE) !== null) continue;
    const s = h.parentElement as El | null;
    if (s === null || s.parentElement === null || own(s) !== h || NOT_DATA.test(`${s.getAttribute("class") ?? ""} ${s.getAttribute("id") ?? ""}`)) continue;
    const beside = Array.from(s.parentElement.children).filter((x) => x !== s && alike(x as El, s)) as El[];
    const has = (x: El): El | undefined => { const f = own(x); return f === null ? undefined : heads.get(dense(f.textContent ?? "")); };
    // Two such neighbours at least, and prose of its own: not one more box of links.
    if (beside.filter((x) => has(x) !== undefined).length < 2) continue;
    const all = dense(s.textContent ?? "").length, linked = Array.from(s.querySelectorAll("a[href]")).reduce((k, a) => k + dense(a.textContent ?? "").length, 0);
    if (all < TEXT_MIN || linked > all / 2) continue;
    const after = beside.filter((x) => (x.compareDocumentPosition(s) & 4) === 0).map(has).find((x) => x !== undefined);
    const copy = s.cloneNode(true) as El;
    if (after !== undefined) after.parentNode!.insertBefore(copy, after);
    else {
      const before = beside.map(has).filter((x) => x !== undefined).at(-1)!;
      const at = endOf(before);
      at.parentNode!.insertBefore(copy, at.nextSibling);
    }
    for (const x of Array.from(copy.querySelectorAll("h1,h2,h3,h4,h5,h6"))) heads.set(dense(x.textContent ?? ""), x);
    if (++n >= SECTIONS_MAX) break;
  }
  return n;
}

/** Whether the extract has a box but for a line or two of it: its passages, not its whole text, are looked for. */
function mostlyIn(e: El, body: string): boolean {
  const parts = (Array.from(e.querySelectorAll(PASSAGES)) as El[]).filter((x) => x.querySelector(PASSAGES) === null).map((x) => dense(x.textContent ?? "")).filter((t) => t.length >= PASSAGE_CHARS);
  return parts.length > 1 && parts.filter((t) => body.includes(t)).length * 2 >= parts.length;
}

/** A run of boxes that look alike: this many at least, and this share of them in the extract, make the missing ones a loss. */
const SERIES_MIN = 8, SERIES_KEPT = 0.6, SERIES_CHARS = 20, SERIES_MAX = 3000;

/**
 * Puts back boxes that were dropped from a run of their like without headings: the articles of a law, a box each, where
 * the ones that name many other laws (links) looked like clutter. How many; each goes after the one before it.
 */
export function putBackSeries(document: Doc, root: El): number {
  const body = dense(root.textContent ?? "");
  let n = 0, where: Map<string, El> | undefined;
  const runs = new Map<El, Map<string, El[]>>();
  for (const e of Array.from(document.querySelectorAll("div[class], section[class], article[class], dl[class]")) as El[]) {
    const parent = e.parentElement as El | null;
    if (parent === null) continue;
    const kinds = runs.get(parent) ?? new Map<string, El[]>(), kind = `${e.localName}.${e.getAttribute("class") ?? ""}`;
    runs.set(parent, kinds.set(kind, [...(kinds.get(kind) ?? []), e]));
  }
  for (const [parent, kinds] of runs) for (const all of kinds.values()) {
    if (all.length < SERIES_MIN || parent.closest(ASIDE) !== null) continue;
    const run = all.map((e) => ({ e, text: dense(e.textContent ?? "") })).filter((x) => x.text.length >= SERIES_CHARS).map((x) => ({ ...x, kept: body.includes(x.text) }));
    const held = run.filter((x) => x.kept).length;
    if (run.length < SERIES_MIN || held === run.length || held < SERIES_KEPT * run.length) continue;
    if (where === undefined) {
      where = new Map();
      for (const e of Array.from(root.querySelectorAll("div, section, article, dl, p")) as El[]) { const t = dense(e.textContent ?? ""); if (t.length >= SERIES_CHARS && !where.has(t)) where.set(t, e); }
    }
    let before: El | undefined;
    for (const [i, x] of run.entries()) {
      if (x.kept || mostlyIn(x.e, body)) { before = where.get(x.text) ?? before; continue; }
      if (Array.from(x.e.querySelectorAll("a[href]")).reduce((k, a) => k + dense(a.textContent ?? "").length, 0) > 0.9 * x.text.length || n >= SERIES_MAX) continue;
      const copy = x.e.cloneNode(true) as El, next = before === undefined ? run.slice(i + 1).map((y) => (y.kept ? where!.get(y.text) : undefined)).find((y) => y !== undefined) : undefined;
      if (before !== undefined) before.parentNode!.insertBefore(copy, before.nextSibling);
      else if (next !== undefined) next.parentNode!.insertBefore(copy, next);
      else continue;
      before = copy;
      n++;
    }
  }
  return n;
}

/** Puts the page's lost tables and code blocks back into the extract `root`; how many of each. */
export function putBack(document: Doc, root: El): { tables: number; code: number } {
  const n = { tables: 0, code: 0 };
  const count = (b: El): void => { if (b.localName === "pre") n.code++; else n.tables++; };
  const full = (): boolean => n.tables + n.code >= PUT_BACK_MAX;
  const body = dense(root.textContent ?? "");
  if (body === "") return n;
  const blocks = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6,table,pre,ol,ul"));
  const heads = Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6"));
  const last = new Map<El, El>();
  const inExtract = (h: El): El | undefined => { const t = dense(h.textContent ?? ""); return t === "" ? undefined : heads.find((x) => dense(x.textContent ?? "") === t); };
  let heading: El | undefined;
  for (const [i, b] of blocks.entries()) {
    if (/^h\d$/.test(b.localName)) { if (dense(b.textContent ?? "") !== "") heading = b; continue; }
    if (b.parentElement?.closest("table,pre,li") != null || !isData(b) || kept(b, body)) continue;
    let under = heading === undefined ? undefined : inExtract(heading);
    if (under === undefined) {
      // Its heading went too: both go before the next one the extract has, or at its end.
      const following = blocks.slice(i + 1).filter((x) => /^h\d$/.test(x.localName)).map(inExtract).find((x) => x !== undefined);
      const put = (e: El): void => { if (following !== undefined) following.parentNode!.insertBefore(e, following); else root.appendChild(e); };
      if (heading !== undefined && heading.closest(ASIDE) === null) { under = heading.cloneNode(true) as El; put(under); heads.push(under); } else { under = copyOf(document, b); put(under); count(b); if (full()) break; continue; }
    }
    const at = last.get(under) ?? endOf(under);
    const copy = copyOf(document, b);
    at.parentNode!.insertBefore(copy, at.nextSibling);
    last.set(under, copy);
    count(b);
    if (full()) break;
  }
  return n;
}

/** A heading may stand in its section's own header. */
const OUTSIDE_TEXT = "nav,footer,aside,[role=navigation],[role=contentinfo],[role=banner],[role=dialog],[hidden],[aria-hidden=true]";
const HEADING_MAX = 200, OWN_TEXT_MIN = 40, OWN_TEXTS = 3;
/**
 * Puts back headings that were dropped while the text under them was kept: the extraction judges a heading by its id and
 * class ("Related_taxes" reads as a box of related articles), and its text then seems to belong to the part before.
 */
export function putBackHeadings(document: Doc, root: El, title: string): number {
  const HEAD = /^h[1-6]$/, own = dense(title);
  const there = new Map<string, El>(), heads = new Map<string, El>();
  for (const e of Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,dd,dt,td,blockquote,pre")) as El[]) {
    const t = dense(e.textContent ?? ""), into = HEAD.test(e.localName) ? heads : there;
    if (t !== "" && !into.has(t)) into.set(t, e);
  }
  const blocks = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,dd,dt,td,blockquote,pre")) as El[];
  let n = 0;
  for (const [i, h] of blocks.entries()) {
    const t = HEAD.test(h.localName) ? dense(h.textContent ?? "") : "";
    if (t === "" || t.length > HEADING_MAX || (own !== "" && (own.startsWith(t) || t.startsWith(own))) || heads.has(t) || there.has(t) || h.closest(OUTSIDE_TEXT) !== null) continue;
    let at: El | undefined;
    for (let k = i + 1, looked = 0; k < blocks.length && looked < OWN_TEXTS && at === undefined; k++) {
      const b = blocks[k]!, said = dense(b.textContent ?? "");
      if (HEAD.test(b.localName)) { if (b.localName <= h.localName) break; at = heads.get(said); continue; }
      if (said.length < OWN_TEXT_MIN) continue;
      looked++;
      at = there.get(said);
    }
    if (at === undefined) continue;
    const whole = (at.closest("table") ?? at.closest("ul,ol,dl") ?? at) as El;
    const copy = h.cloneNode(true) as El;
    whole.parentNode!.insertBefore(copy, whole);
    heads.set(t, copy);
    n++;
  }
  return n;
}

/** The last element of a heading's own part: up to the next heading beside it. */
function endOf(h: El): El {
  let at = h;
  for (let s = h.nextElementSibling as El | null; s !== null && !/^h\d$/.test(s.localName) && s.querySelector("h1,h2,h3,h4,h5,h6") === null; s = s.nextElementSibling as El | null) at = s;
  return at;
}

const FILE_NAME = /\.(?:hwpx?|pdf|docx?|odt|xlsx?|pptx?|csv|zip)(?=$|[\s\u00a0\])(&?#])/i, FILES_MAX = 20;
/** A link that says only what it does; the file's name is in its title or beside it (the boards of many ministries). */
const DOWNLOAD = /^(?:(?:파일|첨부 ?파일)\s*)?(?:다운로드|내려 ?받기|받기|저장|download)(?:\s*(?:file|파일))?$/i;
function fileName(a: El, text: string): string | undefined {
  if (FILE_NAME.test(text)) return text;
  if (!DOWNLOAD.test(text)) return undefined;
  const beside = a.closest("li, tr, dd, p");
  for (const s of [a.getAttribute("title"), a.getAttribute("download"), a.getAttribute("aria-label"), beside?.textContent]) {
    const said = (s ?? "").replace(/\s+/g, " ").trim(), at = FILE_NAME.exec(said);
    // One name only: beside a link to all the files there are several.
    if (at !== null && !FILE_NAME.test(said.slice(at.index + at[0].length))) return said.slice(0, at.index + at[0].length);
  }
  return undefined;
}
/** The files a page offers beside its text (a press release's .hwpx and .pdf), which extraction takes for a list of links: put at the end. How many; below 0: so many that they are not listed. */
export function putBackFiles(document: Doc, root: El): number {
  const has = new Set((Array.from(root.querySelectorAll("a[href]")) as El[]).map((a) => a.getAttribute("href")));
  const lost = new Map<string, string>();
  for (const a of Array.from(document.querySelectorAll("a[href]")) as El[]) {
    const href = (a.getAttribute("href") ?? "").trim(), text = fileName(a, (a.textContent ?? "").replace(/\s+/g, " ").trim());
    if (href === "" || /^(?:javascript:|#|mailto:)/i.test(href) || text === undefined || has.has(href) || lost.has(href)) continue;
    if (a.closest("nav,footer,aside,header,[role=navigation],[role=contentinfo],[role=banner],[hidden]") !== null) continue;
    lost.set(href, text);
  }
  if (lost.size === 0) return 0;
  if (lost.size > FILES_MAX) return -lost.size;
  const list = document.createElement("ul");
  for (const [href, text] of lost) {
    const li = document.createElement("li"), a = document.createElement("a");
    a.setAttribute("href", href);
    a.textContent = text;
    li.appendChild(a);
    list.appendChild(li);
  }
  // Under the words that announce them, when those were kept.
  let head = (Array.from(root.querySelectorAll("strong, b, span, dt, p, div, h2, h3, h4, h5")) as El[]).find((e) => /^(?:첨부 ?파일|첨부|attachments?|attached files?)$/i.test((e.textContent ?? "").trim()));
  while (head !== undefined && head.parentElement !== null && (head.parentElement as El) !== root && dense(head.parentElement.textContent ?? "") === dense(head.textContent ?? "")) head = head.parentElement as El;
  if (head !== undefined) head.parentNode!.insertBefore(list as never, head.nextSibling); else root.appendChild(list as never);
  return lost.size;
}

const HEADLINE_MIN = 8, HEADLINE_GAP = 200, SITE_NAME_CHARS = 8;
/**
 * The headline over the text, on a page whose title is only the site's name ("국세청") and whose extract starts below it.
 * Undefined when the title says more, or no heading stands just above the text.
 */
export function headlineLost(document: Doc, root: El, title: string): string | undefined {
  if (dense(title).length > SITE_NAME_CHARS || !document.body) return undefined;
  const start = dense(root.textContent ?? "").slice(0, 40);
  if (start.length < 40) return undefined;
  let all = "";
  const heads: Array<{ text: string; end: number }> = [];
  const walk = (n: El): void => {
    for (const c of Array.from(n.childNodes) as El[]) {
      if (c.nodeType === 3) all += dense(c.textContent ?? "");
      else if (c.nodeType === 1 && !/^(script|style|template|noscript|nav|header|footer)$/.test(c.localName)) {
        walk(c);
        if (/^h[1-4]$/.test(c.localName)) heads.push({ text: (c.textContent ?? "").replace(/\s+/g, " ").trim(), end: all.length });
      }
    }
  };
  walk(document.body as El);
  const at = all.indexOf(start);
  const last = at < 0 ? undefined : heads.filter((h) => h.end <= at).pop();
  return last !== undefined && at - last.end <= HEADLINE_GAP && dense(last.text).length >= HEADLINE_MIN ? last.text : undefined;
}

const PASSAGE_CHARS = 15, KEPT_CHARS = 25, PASSAGES_READ = 20_000, SAID_CHARS = 60;
/** A heading says what stands under it, however short ("fn len(&self)"). */
const HEADING_CHARS = 6;
const PASSAGES = "p, li, dd, dt, h1, h2, h3, h4, h5, h6, blockquote, figcaption, td, div";
/** Other people's words, the site's, or a pointer to another page: not a loss of the text. */
const NOT_TEXT = /hatnote|comment|reply|related|recommend|advert|(?:^|[\s_-])ads?(?:$|[\s_-])|sponsor|promo|share|sns|social|cookie|banner|copyright|breadcrumb|댓글|추천|광고/i;

/**
 * Puts back the passages the extract is without although it has what stands before and after them. The extraction judges
 * each box by itself and says nothing of the ones it drops: a rule's supplementary provisions went that way, each with its
 * date of effect. A block of links, or what stands around the text, is left. How many went back, and how many found no
 * place, with the first of those.
 */
export function putBackPassages(document: Doc, root: El): { back: number; left: number; first: string } {
  const said = { back: 0, left: 0, first: "" };
  const body = dense(root.textContent ?? "");
  const leaves = (from: Doc | El): El[] => (Array.from(from.querySelectorAll(PASSAGES)) as El[]).filter((e) => e.querySelector(PASSAGES) === null);
  const all = leaves(document).map((e) => ({ e, text: dense(e.textContent ?? "") })).filter((x) => x.text.length >= (/^h[1-6]$/.test(x.e.localName) ? HEADING_CHARS : PASSAGE_CHARS));
  if (body === "" || all.length > PASSAGES_READ) return said;
  // A menu's entry with the words of a heading of the text is no place in the text.
  const kept = all.filter((x) => x.text.length >= KEPT_CHARS && body.includes(x.text) && x.e.closest(MENU) === null);
  const marks = inOrder(kept, leaves(root).map((e) => ({ e, text: dense(e.textContent ?? "") })).filter((x) => x.text.length >= KEPT_CHARS));
  const same = new Set(kept.map((x) => x.e));
  let waiting: El[] = [], last: El | undefined, beside: El | undefined, looseBefore = false, looseAfter = false;
  const leave = (e: El): void => {
    said.left++;
    if (said.first === "") said.first = (e.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, SAID_CHARS);
  };
  const put = (next: El | undefined): void => {
    // Behind the last mark; or before the next one, when something the extract has at no known place stood in between.
    let at = looseBefore ? undefined : last;
    const before = at === undefined && looseBefore && !looseAfter ? next : undefined;
    const lists = new Set<El>();
    for (const e of waiting) {
      const list = e.localName === "li" ? e.parentElement as El | null : null, mark = at ?? before;
      if (list !== null && lists.has(list)) continue;
      if (mark === undefined || /^t[dh]$/.test(e.localName) || mark.closest("table, pre") !== null) {
        leave(e);
        continue;
      }
      let copy: El;
      if (list !== null && Array.from(list.children).every((x) => !body.includes(dense(x.textContent ?? "")) || dense(x.textContent ?? "").length < PASSAGE_CHARS)) {
        // Of a list the whole of it: its short lines are no passages by themselves ("Chest pain.").
        lists.add(list);
        copy = list.cloneNode(true) as El;
        said.back += list.children.length;
      } else if (/^(?:p|blockquote|h[1-6]|li)$/.test(e.localName) && (e.localName !== "li" || mark.localName === "li")) { copy = e.cloneNode(true) as El; said.back++; } else {
        copy = document.createElement("p") as El;
        for (const c of Array.from(e.childNodes)) copy.appendChild(c.cloneNode(true));
        said.back++;
      }
      // Beside the whole list where the mark stands in one and this is no line of it.
      const spot = copy.localName === "li" ? mark : (mark.closest("ul, ol, dl") as El | null) ?? mark;
      spot.parentNode!.insertBefore(copy, at === undefined ? spot : spot.nextSibling);
      if (at !== undefined) at = copy;
    }
  };
  for (const { e, text } of all) {
    const place = marks.get(e);
    if (place !== undefined) {
      if (beside !== undefined && waiting.length > 0) put(place);
      beside = e; waiting = []; last = place; looseBefore = false; looseAfter = false;
    } else if (same.has(e)) { if (waiting.length > 0) looseAfter = true; else looseBefore = true; } else if (!body.includes(text) && beside !== undefined && isText(e, text.length, beside)) waiting.push(e);
  }
  // Behind the last one kept the page's own words end somewhere, and sign-up lines begin: told, not put back.
  const end = beside?.closest("article, main, [role=main]");
  for (const e of waiting) if (end?.contains(e)) leave(e);
  return said;
}

/** How much of the running text in `part` the extract has, by its letters: links, menus and what stands around a text are no loss (a news page's lists of other articles). */
export function heldShare(part: El, root: El): number {
  const body = dense(root.textContent ?? ""), all = (Array.from(part.querySelectorAll(PASSAGES)) as El[]);
  if (all.length > PASSAGES_READ) return 1;
  let held = 0, whole = 0;
  for (const e of all) {
    if (e.querySelector(PASSAGES) !== null) continue;
    const t = dense(e.textContent ?? "");
    if (t.length < PASSAGE_CHARS) continue;
    if (body.includes(t)) { held += t.length; whole += t.length; } else if (isText(e, t.length, part)) whole += t.length;
  }
  return whole === 0 ? 1 : held / whole;
}

/** A text that stands this often is no mark. */
const MARK_REPEATS = 20;
/** Which passage of the page is which of the extract: the longest run of same texts in the same order (Hunt and Szymanski), so one text that stands elsewhere too does not lead astray. */
function inOrder(page: Array<{ e: El; text: string }>, extract: Array<{ e: El; text: string }>): Map<El, El> {
  const at = new Map<string, number[]>();
  extract.forEach((x, i) => { const l = at.get(x.text); if (l === undefined) at.set(x.text, [i]); else l.push(i); });
  interface Link { e: El; to: number; before: Link | undefined }
  const ends: Link[] = [];
  for (const { e, text } of page) {
    const places = at.get(text);
    if (places === undefined || places.length > MARK_REPEATS) continue;
    for (const to of [...places].reverse()) {
      let lo = 0, hi = ends.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (ends[mid]!.to < to) lo = mid + 1; else hi = mid; }
      ends[lo] = { e, to, before: ends[lo - 1] };
    }
  }
  const out = new Map<El, El>();
  for (let l = ends.at(-1); l !== undefined; l = l.before) out.set(l.e, extract[l.to]!.e);
  return out;
}

/** `beside`: a passage of the extract. A box that holds both is the page's frame, whatever its name (a <form> around the whole page, "grid-cols-sidebar-content"). */
function isText(e: El, chars: number, beside: El): boolean {
  const linked = (Array.from(e.querySelectorAll("a[href]")) as El[]).reduce((n, a) => n + dense(a.textContent ?? "").length, 0);
  // A heading of code links most of its words (a function with its types); one that is a link as a whole leads to another text.
  if (linked > chars * (/^h[1-6]$/.test(e.localName) ? 0.9 : 0.5) || e.closest("a[href]") !== null || e.closest(MENU) !== null) return false;
  for (let p: El | null = e; p !== null && p.localName !== "body" && !p.contains(beside); p = p.parentElement as El | null) {
    const name = `${p.getAttribute("class") ?? ""} ${p.getAttribute("id") ?? ""}`;
    if (p.matches(ASIDE) || NOT_TEXT.test(name) || NOT_DATA.test(name) || NO_SHOW.test(p.getAttribute("style") ?? "")) return false;
  }
  return true;
}
