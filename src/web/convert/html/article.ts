// The article: the extraction, and what it lost.
import { Readability } from "../../deps.js";
import { collapseSpace } from "../../detect.js";
import { LINKS_MAX, dense, elementsById, plain, queryAll, type Doc, type El } from "./dom.js";
import { PAGE_CHROME, PROBE_CHARS, largestMain } from "./main-part.js";

export function readTitle(document: Doc, spec: string | undefined, fallback: string | undefined): string | undefined {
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

// A list page (a board, a shop's search results) keeps each item's title in a block that holds only its link, and
// Readability's conditional cleaning removes such blocks for their link density: the items stay, without their titles.
// When at least LIST_TITLES_MIN of them went that way, the page is read again without that cleaning, as Readability
// itself does when its first pass finds too little text.
export const LIST_TITLES_MIN = 5;

/** A title link's text: at least this long, and at least LINK_SHARE of its parent's text. */
const TITLE_MIN_CHARS = 4;
const LINK_SHARE = 0.7;
/** How far above a title link its item may be. */
const ITEM_DEPTH = 6;
const TITLES_MAX = 200;

// A page with a table of contents says where its sections are: the headings its in-page links lead to. When the
// article extraction holds fewer than half of them, the smallest element holding them all is shown instead. namu.wiki
// needs it: each paragraph sits six divs deep and has few commas, so Readability's score never reaches the body's
// container and the flat footnote block wins.
const TOC_MIN = 3;

/** Links looked at for a table of contents. */
const TOC_LINKS_MAX = 2000;

/** The heading a link leads to: the target itself, one around it, the first words of a section, or of the one after an empty mark. */
function headingAt(target: El | null): El | undefined {
  if (!target) return undefined;
  const around = target.closest("h1,h2,h3,h4,h5,h6") as El | null;
  if (around) return around;
  const part = dense(target.textContent ?? "") === "" ? target.nextElementSibling as El | null : target;
  if (part && /^H[1-6]$/.test(part.tagName)) return part;
  const first = part?.querySelector("h1,h2,h3,h4,h5,h6") as El | null | undefined;
  const words = dense(first?.textContent ?? "");
  return first && words !== "" && dense(part!.textContent ?? "").startsWith(words) ? first : undefined;
}

export function tocContainer(document: Doc, parsed: El | null, pageUrl: string): El | undefined {
  const picked = dense(parsed?.textContent ?? "");
  const heads: El[] = [];
  // Some sites spell the page's own address out before the "#".
  const page = pageUrl.replace(/[?#].*$/s, "");
  const main = largestMain(document), byId = elementsById(document);
  for (const a of queryAll(document, "a[href*='#']").slice(0, TOC_LINKS_MAX)) {
    const href = a.getAttribute("href") ?? "", at = href.indexOf("#");
    const raw = href.slice(at + 1);
    if (!raw || (at > 0 && href.slice(0, at).replace(/\?.*$/s, "") !== page)) continue;
    let id = raw;
    try { id = decodeURIComponent(raw); } catch { /* keep it as written */ }
    const target = byId(id) ?? byId(raw);
    // The address of the part the link stands in (a comment's date) lists nothing.
    if (target?.contains(a)) continue;
    const head = headingAt(target);
    // A heading of the site's menu or footer is no section of the page.
    if (head && (main ? main.contains(head) : head.closest(PAGE_CHROME) === null) && !head.contains(a) && !heads.includes(head)) heads.push(head);
  }
  if (heads.length < TOC_MIN) return undefined;
  // The list of contents may be in the extract itself: its links are not the sections.
  const listed = new Map<string, number>();
  if (parsed) for (const a of queryAll(parsed, "a[href*='#']").slice(0, TOC_LINKS_MAX)) {
    if (a.closest("h1,h2,h3,h4,h5,h6") === null) { const d = dense(a.textContent ?? ""); listed.set(d, (listed.get(d) ?? 0) + 1); }
  }
  const held = heads.filter((h) => { const d = dense(h.textContent ?? ""); return d !== "" && picked.split(d).length - 1 > (listed.get(d) ?? 0); }).length;
  if (held * 2 >= heads.length) return undefined;
  let box = heads[0]!.parentElement as El | null;
  while (box && !heads.every((h) => box!.contains(h))) box = box.parentElement as El | null;
  if (!box || box.tagName === "BODY" || box.tagName === "HTML") return undefined;
  return dense(box.textContent ?? "").length > picked.length ? box : undefined;
}

type Article = { title?: string | null; byline?: string | null; content?: string | null; textContent?: string | null } | null;
type ReadabilityFlags = { _flags?: number; FLAG_STRIP_UNLIKELYS?: number; FLAG_WEIGHT_CLASSES?: number };

/** The class names that tell a code block's language (language-cpp): the extraction drops every other class. */
function codeLanguages(document: Doc): string[] {
  const names = new Set<string>();
  for (const c of queryAll(document, 'code[class*="language-"]')) for (const n of (c.getAttribute("class") ?? "").split(/\s+/)) if (n.startsWith("language-")) names.add(n);
  return [...names];
}

/** The longest articles (an encyclopedia's, a law's) have some 30,000 elements. */
export const ARTICLE_ELEMENTS_MAX = 60_000;

/** Text from here on is a law, a filing or a book: the extraction takes most of the time on it, and has nothing to choose. */
export const HUGE_CHARS = 600_000;
const HUGE_STEP = 0.97, HUGE_SHARE = 0.9;

/** The box that holds nearly all the text of a page this long (its shown text: a page's scripts can be longer): the extraction would only find it again, in many seconds. */
export function hugeText(document: Doc): El | undefined {
  const body = document.body as El | null, chars = (e: El): number => (e.textContent ?? "").length;
  const all = body === null ? 0 : chars(body);
  if (body === null) return undefined;
  let at = body, held = all;
  for (;;) {
    const next = (Array.from(at.children) as El[]).find((c) => chars(c) >= HUGE_STEP * held);
    if (next === undefined || /^(?:TABLE|UL|OL|DL|PRE|P)$/.test(next.tagName)) break;
    at = next; held = chars(next);
  }
  return at !== body && held >= HUGE_SHARE * all ? at : undefined;
}

export function readArticle(document: Doc, clean: boolean): Article {
  try {
    const reader = new Readability(document.cloneNode(true) as unknown as ConstructorParameters<typeof Readability>[0], { classesToPreserve: codeLanguages(document) });
    if (!clean) {
      const r = reader as unknown as ReadabilityFlags;
      if (typeof r._flags !== "number" || r.FLAG_STRIP_UNLIKELYS === undefined || r.FLAG_WEIGHT_CLASSES === undefined) return null;
      r._flags = r.FLAG_STRIP_UNLIKELYS | r.FLAG_WEIGHT_CLASSES;
    }
    return reader.parse();
  } catch { return null; }
}

/** A pop-up by its class ("popup_slide summary_view19318"); a set of them differs in numbers only. */
const POP_UP_CLASS = /(?:^|[\s_-])(?:pop-?up|modal|layer-?pop)(?=$|[\s_-])/i, POP_UP_SET_MIN = 3;

/** The set of pop-ups one of which the extract came from: a summary opened from a list, not the page's text. */
export function popUpSetHolding(document: Doc, extract: string): El[] {
  const start = dense(extract).slice(0, PROBE_CHARS);
  if (start.length < PROBE_CHARS) return [];
  const all = queryAll(document, "div[class], section[class]").filter((e) => POP_UP_CLASS.test(e.getAttribute("class") ?? ""));
  const from = all.find((e) => dense(e.textContent ?? "").includes(start));
  if (from === undefined || from.querySelector("h1, main") !== null) return [];
  const kind = (e: El): string => (e.getAttribute("class") ?? "").replace(/\d+/g, "#");
  const set = all.filter((e) => kind(e) === kind(from));
  return set.length >= POP_UP_SET_MIN ? set : [];
}

/** Rows without their table: the extraction took a table's body for the article, and its cells would run together. */
export const ROWS_ALONE = /<(?:div|section|article|p)\b[^>]*>\s*(?:<!--[^>]*-->\s*)*<tr\b/i;

/** The page's own table that holds the text of such an extract. */
export function tableHolding(document: Doc, articleText: string): El | undefined {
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
export function listTitles(document: Doc): { link: El; block: El; text: string }[] {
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
export function strippedTitles(titles: { block: El; text: string }[], base: string, fuller: string): number {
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

/** What a page's title adds to its headline: " - PubMed", " | Example News". */
export const SITE_NAME_AFTER = /^\s+[-|–—·:]\s+\S/;

/** Whether the first lines of the Markdown already carry the title or the part's own first <h1>. */
export function startsWithHeadline(markdown: string, title: string, root: El): boolean {
  const head = plain(markdown.slice(0, 400));
  const h1 = collapseSpace(root.querySelector("h1")?.textContent ?? "");
  return head.includes(plain(title)) || (h1 !== "" && head.includes(plain(h1)));
}
