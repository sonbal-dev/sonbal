/**
 * Who wrote a page and when, from what the page says about itself. Article extraction takes the byline and often the date
 * out of the text and does not give them back; a reader who cites the page needs both.
 */
import type { parseHTML } from "linkedom";

type Doc = ReturnType<typeof parseHTML>["document"];
type El = NonNullable<ReturnType<Doc["querySelector"]>>;
const queryAll = (root: Doc, css: string): El[] => Array.from(root.querySelectorAll(css));

export interface Credits { authors: string[]; published?: string; modified?: string }

const AUTHORS_MAX = 12;
const NAME_MAX = 80;
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read before the page's scripts are taken out (its JSON-LD is one). */
export function readCredits(document: Doc): Credits {
  const metas = queryAll(document, "meta[content]");
  const meta = (...names: string[]): string[] => metas.filter((m) => names.includes((m.getAttribute("name") ?? m.getAttribute("property") ?? m.getAttribute("itemprop") ?? "").toLowerCase()))
    .map((m) => squash(m.getAttribute("content") ?? "")).filter((t) => t !== "");
  let ld: { authors: string[]; published?: string; modified?: string } = { authors: [] };
  for (const s of queryAll(document, 'script[type="application/ld+json"]').slice(0, 10)) {
    try {
      const top: unknown = JSON.parse(s.textContent ?? "");
      const items = (Array.isArray(top) ? top : isObj(top) && Array.isArray(top["@graph"]) ? top["@graph"] : [top]).filter(isObj);
      const a = items.find((i) => [i["@type"]].flat().some((t) => typeof t === "string" && /Article|Posting|Report$/.test(t)));
      if (a === undefined) continue;
      const authors = [a.author].flat().map((x) => (typeof x === "string" ? x : isObj(x) && typeof x.name === "string" ? x.name : "")).map(squash).filter((x) => x !== "");
      ld = { authors, ...(typeof a.datePublished === "string" ? { published: a.datePublished } : {}), ...(typeof a.dateModified === "string" ? { modified: a.dateModified } : {}) };
      break;
    } catch { /* not JSON: the page's own mistake */ }
  }
  const named = [meta("citation_author", "dc.creator"), ld.authors, meta("author", "article:author", "parsely-author")].find((l) => l.some(isName)) ?? [];
  const published = meta("article:published_time", "citation_publication_date", "citation_date", "datepublished", "date", "dc.date", "parsely-pub-date")[0] ?? ld.published;
  const modified = meta("article:modified_time", "datemodified", "og:updated_time")[0] ?? ld.modified;
  return {
    authors: [...new Set(named.filter(isName))],
    ...(published !== undefined && dayOf(published) ? { published } : {}), ...(modified !== undefined && dayOf(modified) ? { modified } : {}),
  };
}

const isName = (s: string): boolean => s.length <= NAME_MAX && !/^https?:|^@|[<>{}]/.test(s);

/** Year, month and day of a date as pages write it in their metadata; undefined for anything else. */
export function dayOf(s: string): [number, number, number] | undefined {
  const m = /(?:^|\D)((?:19|20)\d\d)[-./]?(\d{1,2})[-./]?(\d{1,2})(?!\d{2,}[-./])/.exec(s);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? [y, mo, d] : undefined;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Whether the text gives this day in one of the usual ways. */
export function saysDay(text: string, [y, m, d]: [number, number, number]): boolean {
  const num = new RegExp(`${y}\\s*(?:[-./]|년)\\s*0?${m}\\s*(?:[-./]|월)\\s*0?${d}(?!\\d)`);
  const mon = MONTHS[m - 1]!;
  const words = new RegExp(`${mon}[a-z]*\\.?\\s+0?${d}(?:st|nd|rd|th)?,?\\s+${y}|(?<!\\d)0?${d}(?:st|nd|rd|th)?\\s+${mon}[a-z]*\\.?,?\\s+${y}`, "i");
  return num.test(text) || words.test(text);
}

/** The line that gives back what the text does not say, or "". */
export function creditLine(c: Credits, byline: string | undefined, text: string): string {
  const dense = (s: string): string => s.replace(/[\s,.]+/g, "").toLowerCase();
  const said = dense(text);
  const parts: string[] = [];
  const own = byline === undefined ? "" : squash(byline);
  const authors = c.authors.length > 0 ? c.authors : own !== "" && own.length <= NAME_MAX * 2 ? [own.replace(/^by\s+/i, "")] : [];
  const missing = authors.filter((a) => !said.includes(dense(a)) && !said.includes(dense(a.split(",").reverse().join(" "))));
  if (authors.length > 0 && missing.length === authors.length) parts.push(`By ${authors.slice(0, AUTHORS_MAX).join("; ")}${authors.length > AUTHORS_MAX ? ` and ${authors.length - AUTHORS_MAX} more` : ""}`);
  const day = c.published !== undefined ? dayOf(c.published) : undefined;
  if (day !== undefined && !saysDay(text, day)) parts.push(`published ${c.published}`);
  const changed = c.modified !== undefined ? dayOf(c.modified) : undefined;
  if (parts.some((p) => p.startsWith("published")) && changed !== undefined && changed.join() !== day?.join()) parts.push(`modified ${c.modified}`);
  return parts.join(" · ");
}

const HEAD_MAX = 300;
const HEAD_PARTS_MAX = 12;
const BLOCKS_MAX = 80;
/** A block of at least this many characters is a paragraph of the text, not a line about it. */
const PARAGRAPH_MIN = 80;
const PARAGRAPHS_MAX_CHARS = 2_000;
/** What stands around a headline and is no part of what it says. */
const NOT_SAID = "nav,footer,aside,button,form,select,textarea,script,style,noscript,template,svg,[role=navigation],[role=toolbar],[aria-hidden=true],[hidden]";
const BLOCK = "p,li,dt,dd,td,th,h1,h2,h3,h4,h5,h6,div,section,article,header,blockquote,pre,figcaption";

/**
 * What stands between a page's headline and the text article extraction gave: its short lines (a law's date of force, a
 * package's version and release, a paper's authors), which it takes for clutter, and first paragraphs it dropped. Empty when
 * the headline or the text's start is not found, or when it is a menu or a list that stands there.
 */
export function headMatter(document: Doc, title: string, article: string): { line: string; paragraphs: string[] } {
  const none = { line: "", paragraphs: [] };
  const dense = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
  const body = dense(article), name = dense(title);
  if (body === "" || name === "") return none;
  const heads = queryAll(document, "h1,h2").filter((h) => { const t = dense(h.textContent ?? ""); return t.length >= 2 && (name.includes(t) || t.includes(name)) && h.closest("nav,footer,aside") === null; });
  const head = heads.find((h) => h.localName === "h1") ?? heads[0];
  if (head === undefined) return none;
  // A headline that says more than the title given (a version).
  const own = squash(head.textContent ?? "");
  const more = !name.includes(dense(own)) && (own.match(/\d+/g) ?? []).some((d) => !title.includes(d)) ? own : "";
  const lines: string[] = [], paragraphs: string[] = [], done = new Set<unknown>();
  let length = 0, prose = 0, met = false;
  for (let n = after(head); n !== null; n = next(n)) {
    if (n.nodeType !== 3 || !/[\p{L}\p{N}]/u.test(n.nodeValue ?? "")) continue;
    const block = (n.parentNode as unknown as El).closest(BLOCK) as El | null;
    if (block === null || done.has(block)) continue;
    done.add(block);
    if (done.size > BLOCKS_MAX) break;
    // A block that holds others gives only this text of its own.
    const t = squash(block.querySelector(BLOCK) === null ? block.textContent ?? "" : n.nodeValue ?? ""), d = dense(t);
    if (d.length >= 12 && body.includes(d)) { met = true; break; }
    if (d.length < 2 || block.closest(NOT_SAID) !== null || body.includes(d) || (block.closest("ul,ol")?.children.length ?? 0) > 8 || lines.includes(t)) continue;
    if (t.length >= PARAGRAPH_MIN && block.localName === "p") { if ((prose += t.length) <= PARAGRAPHS_MAX_CHARS) paragraphs.push(t); } else { lines.push(t); length += t.length; }
  }
  if (!met) return { line: more, paragraphs: [] };
  const menu = lines.length > HEAD_PARTS_MAX || length > HEAD_MAX * 2;
  const line = [...(more !== "" ? [more] : []), ...(menu ? [] : lines)].join(" · ");
  return { line: line.length > HEAD_MAX ? `${line.slice(0, HEAD_MAX)}...` : line, paragraphs };
}

interface Node_ { nodeType: number; nodeValue: string | null; firstChild: Node_ | null; nextSibling: Node_ | null; parentNode: Node_ | null }
/** The node after `e` and all in it, in the page's order. */
function after(e: unknown): Node_ | null {
  for (let n = e as Node_ | null; n !== null; n = n.parentNode) if (n.nextSibling !== null) return n.nextSibling;
  return null;
}
const next = (n: Node_): Node_ | null => n.firstChild ?? after(n);
