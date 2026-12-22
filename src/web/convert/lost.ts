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
const NOT_DATA = /navbox|sidebar|ambox|metadata|(?:^|\s|-)toc(?:$|\s|-)|calendar|pagination/i;
const ROWS_MIN = 4;
const TEXT_MIN = 150;
const PRE_MIN = 20;
/** Almost all of it links: a menu made as a table. */
const LINK_SHARE_MAX = 0.95;
const PUT_BACK_MAX = 20;

function isData(t: El): boolean {
  if (t.closest(ASIDE) !== null) return false;
  for (let e: El | null = t; e !== null; e = e.parentElement as El | null) if (e.localName !== "body" && e.localName !== "html" && NOT_DATA.test(`${e.getAttribute("class") ?? ""} ${e.getAttribute("id") ?? ""}`)) return false;
  if (t.localName === "pre") return dense(t.textContent ?? "").length >= PRE_MIN;
  const rows = Array.from(t.querySelectorAll("tr"));
  if (rows.length < ROWS_MIN || rows.filter((r) => r.querySelectorAll("td,th").length >= 2).length < ROWS_MIN) return false;
  const all = dense(t.textContent ?? "").length;
  const linked = Array.from(t.querySelectorAll("a[href]")).reduce((n, a) => n + dense(a.textContent ?? "").length, 0);
  return all >= TEXT_MIN && linked <= LINK_SHARE_MAX * all;
}

/** Whether the extract holds the block: most of a few pieces from all over it. */
function kept(t: El, body: string): boolean {
  const pieces = t.localName === "pre" ? [dense(t.textContent ?? "").slice(0, 60)]
    // By rows: the cells of a table of numbers are too short to say where they are from.
    : Array.from(t.querySelectorAll("tr")).map((r) => dense(r.textContent ?? "")).filter((s) => s.length >= 5).map((s) => s.slice(0, 60));
  if (pieces.length === 0) return true;
  const step = Math.max(1, Math.floor(pieces.length / 12)), some = pieces.filter((_, i) => i % step === 0);
  return some.filter((s) => body.includes(s)).length > some.length * 0.4;
}

const HEADS_MIN = 3;
const NO_SHOW = /display:\s*none|visibility:\s*hidden|(?:^|;)\s*(?:width|height):\s*0/i;

/**
 * What the page's scripts are still to fill in, in the page as the server sent it: a table with its column heads and no
 * row, a shown frame with no address (a statistics site's table). Such a page looks whole and has its data missing.
 */
export function unfilled(document: Doc): string | undefined {
  const shown = (e: El): boolean => { for (let p: El | null = e; p !== null; p = p.parentElement as El | null) if (p.hasAttribute("hidden") || NO_SHOW.test(p.getAttribute("style") ?? "")) return false; return true; };
  for (const t of Array.from(document.querySelectorAll("table")) as El[]) {
    if (t.querySelectorAll("th").length >= HEADS_MIN && t.querySelector("td") === null && Array.from(t.querySelectorAll("tr")).length <= 2 && t.closest(ASIDE) === null && shown(t)) return "a table with no rows";
  }
  for (const f of Array.from(document.querySelectorAll("iframe")) as El[]) {
    if ((f.getAttribute("src") ?? "").trim() !== "" || f.hasAttribute("srcdoc") || /^0/.test(f.getAttribute("width") ?? "") || /^0/.test(f.getAttribute("height") ?? "")) continue;
    // Loaded when scrolled to (data-src): a video or an advertisement, whose address is there.
    if (Array.from(f.attributes).some((a) => /^(?:https?:)?\/\//.test(a.value)) || !shown(f) || f.closest(ASIDE) !== null) continue;
    // A target for a form or a download carries a name only; one that shows something is described or styled.
    if (f.hasAttribute("title") && !/\bad\b|광고|빈\s*프레임|empty|hidden/i.test(`${f.getAttribute("title")} ${f.getAttribute("id") ?? ""} ${f.getAttribute("class") ?? ""}`)) return "a frame with no address";
  }
  return undefined;
}

/** Whether `e` is a section like one beside it: same element, same class, each with its own heading. */
const alike = (a: El, b: El): boolean => a.localName === b.localName && (a.getAttribute("class") ?? "") === (b.getAttribute("class") ?? "");
const SECTIONS_MAX = 30;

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

/** Puts the page's lost tables and code blocks back into the extract `root`; how many of each. */
export function putBack(document: Doc, root: El): { tables: number; code: number } {
  const n = { tables: 0, code: 0 };
  const count = (b: El): void => { if (b.localName === "pre") n.code++; else n.tables++; };
  const full = (): boolean => n.tables + n.code >= PUT_BACK_MAX;
  const body = dense(root.textContent ?? "");
  if (body === "") return n;
  const blocks = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6,table,pre"));
  const heads = Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6"));
  const last = new Map<El, El>();
  const inExtract = (h: El): El | undefined => { const t = dense(h.textContent ?? ""); return t === "" ? undefined : heads.find((x) => dense(x.textContent ?? "") === t); };
  let heading: El | undefined;
  for (const [i, b] of blocks.entries()) {
    if (/^h\d$/.test(b.localName)) { if (dense(b.textContent ?? "") !== "") heading = b; continue; }
    if (b.parentElement?.closest("table,pre") != null || !isData(b) || kept(b, body)) continue;
    let under = heading === undefined ? undefined : inExtract(heading);
    if (under === undefined) {
      // Its heading went too: both go before the next one the extract has, or at its end.
      const following = blocks.slice(i + 1).filter((x) => /^h\d$/.test(x.localName)).map(inExtract).find((x) => x !== undefined);
      const put = (e: El): void => { if (following !== undefined) following.parentNode!.insertBefore(e, following); else root.appendChild(e); };
      if (heading !== undefined && heading.closest(ASIDE) === null) { under = heading.cloneNode(true) as El; put(under); heads.push(under); } else { under = b.cloneNode(true) as El; put(under); count(b); if (full()) break; continue; }
    }
    const at = last.get(under) ?? endOf(under);
    const copy = b.cloneNode(true) as El;
    at.parentNode!.insertBefore(copy, at.nextSibling);
    last.set(under, copy);
    count(b);
    if (full()) break;
  }
  return n;
}

/** The last element of a heading's own part: up to the next heading beside it. */
function endOf(h: El): El {
  let at = h;
  for (let s = h.nextElementSibling as El | null; s !== null && !/^h\d$/.test(s.localName) && s.querySelector("h1,h2,h3,h4,h5,h6") === null; s = s.nextElementSibling as El | null) at = s;
  return at;
}
