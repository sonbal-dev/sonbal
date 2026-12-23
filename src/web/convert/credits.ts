/**
 * Who wrote a page and when, from what the page says about itself. Article extraction takes the byline and often the date
 * out of the text and does not give them back; a reader who cites the page needs both.
 */
import type { parseHTML } from "linkedom";
import { isRecord } from "../../core/util.js";

type Doc = ReturnType<typeof parseHTML>["document"];
type El = NonNullable<ReturnType<Doc["querySelector"]>>;
const queryAll = (root: Doc, css: string): El[] => Array.from(root.querySelectorAll(css));

export interface Credits {
  authors: string[];
  published?: string;
  modified?: string;
  /** A recipe's: "prep 20 min". */
  times?: string[];
  yields?: string;
  /** What goes into a recipe, a line each, and its steps. */
  ingredients?: string[];
  steps?: string[];
}
type Recipe = Pick<Credits, "times" | "yields" | "ingredients" | "steps">;

const AUTHORS_MAX = 12;
const NAME_MAX = 80;
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Read before the page's scripts are taken out (its JSON-LD is one). */
export function readCredits(document: Doc): Credits {
  const metas = queryAll(document, "meta[content]");
  const meta = (...names: string[]): string[] => metas.filter((m) => names.includes((m.getAttribute("name") ?? m.getAttribute("property") ?? m.getAttribute("itemprop") ?? "").toLowerCase()))
    .map((m) => squash(m.getAttribute("content") ?? "")).filter((t) => t !== "");
  let ld: { authors: string[]; published?: string; modified?: string } = { authors: [] };
  let recipe: Recipe = {};
  for (const s of queryAll(document, 'script[type="application/ld+json"]').slice(0, 10)) {
    try {
      const top: unknown = JSON.parse(s.textContent ?? "");
      const items = (Array.isArray(top) ? top : isRecord(top) && Array.isArray(top["@graph"]) ? top["@graph"] : [top]).filter(isRecord);
      if (Object.keys(recipe).length === 0) recipe = recipeOf(items);
      const a = items.find((i) => [i["@type"]].flat().some((t) => typeof t === "string" && /Article|Posting|Report$/.test(t)));
      if (a === undefined) continue;
      const authors = [a.author].flat().map((x) => (typeof x === "string" ? x : isRecord(x) && typeof x.name === "string" ? x.name : "")).map(squash).filter((x) => x !== "");
      ld = { authors, ...(typeof a.datePublished === "string" ? { published: a.datePublished } : {}), ...(typeof a.dateModified === "string" ? { modified: a.dateModified } : {}) };
      break;
    } catch { /* not JSON: the page's own mistake */ }
  }
  const named = [meta("citation_author", "dc.creator"), ld.authors, meta("author", "article:author", "parsely-author")].find((l) => l.some(isName)) ?? [];
  const published = meta("article:published_time", "citation_publication_date", "citation_date", "datepublished", "date", "dc.date", "parsely-pub-date")[0] ?? ld.published;
  const modified = meta("article:modified_time", "datemodified", "og:updated_time")[0] ?? ld.modified;
  return {
    ...recipe,
    authors: [...new Set(named.filter(isName))],
    ...(published !== undefined && dayOf(published) ? { published } : {}), ...(modified !== undefined && dayOf(modified) ? { modified } : {}),
  };
}

/** "PT1H10M" as "1 h 10 min"; undefined for anything else or nothing. */
function spanOf(v: unknown): string | undefined {
  const m = typeof v === "string" ? /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?$/i.exec(v.trim()) : null;
  if (!m) return undefined;
  const all = Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return all === 0 ? undefined : [Math.floor(all / 60) > 0 ? `${Math.floor(all / 60)} h` : "", all % 60 > 0 ? `${all % 60} min` : ""].filter((x) => x !== "").join(" ");
}

const RECIPE_LINES_MAX = 100;
const RECIPE_LINE_MAX = 2_000;
/** Text as a page's data gives it: often with the page's entities and tags still in it. */
const plain = (s: string): string => squash(s.replace(/<[^>]*>/g, " ").replace(/&(amp|lt|gt|quot|nbsp|#0?39|#x27);/gi, (_m, k: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " })[k.toLowerCase()] ?? "'"));
const linesOf = (v: unknown[]): string[] => v.filter((x): x is string => typeof x === "string").map(plain).filter((x) => x !== "" && x.length <= RECIPE_LINE_MAX).slice(0, RECIPE_LINES_MAX);
/** A step is a text, a HowToStep, or a HowToSection holding steps. */
const stepsIn = (v: unknown): unknown[] => [v].flat().flatMap((x) => (isRecord(x) ? (x.itemListElement !== undefined ? [x.itemListElement].flat().flatMap((y) => (isRecord(y) ? [y.text ?? y.name] : [y])) : [x.text ?? x.name]) : [x]));

/** A recipe's times and amount, which stand in a box of figures that article extraction takes for clutter, its ingredients and steps. */
function recipeOf(items: Record<string, unknown>[]): Recipe {
  const r = items.find((i) => [i["@type"]].flat().includes("Recipe"));
  if (r === undefined) return {};
  const times = ([["prep", r.prepTime], ["cook", r.cookTime], ["total", r.totalTime]] as const).flatMap(([k, v]) => { const t = spanOf(v); return t === undefined ? [] : [`${k} ${t}`]; });
  const yields = [...new Set([r.recipeYield].flat().filter((x) => typeof x === "string" || typeof x === "number").map((x) => squash(String(x))).filter((x) => x !== "" && x.length <= NAME_MAX))].join(", ");
  const ingredients = linesOf([r.recipeIngredient].flat()), steps = linesOf(stepsIn(r.recipeInstructions));
  return { ...(times.length > 0 ? { times } : {}), ...(yields !== "" ? { yields } : {}), ...(ingredients.length > 0 ? { ingredients } : {}), ...(steps.length > 0 ? { steps } : {}) };
}

/** Under this share of a recipe's lines in the text, the list was dropped (a page may word a line or two otherwise). */
const LINES_KEPT_MIN = 0.5;
const STEPS_HEADING = /^#{1,6} .*(?:directions|instructions|method|preparation|steps|how to make|만드는|조리|방법).*$/im;

/** The text with a recipe's ingredients and steps put back where extraction dropped them, and what was put back. */
export function withRecipe(c: Credits, markdown: string): { markdown: string; back: string[] } {
  // Letters only: a page writes "1/2" where its data says 0.5.
  const letters = (s: string): string => s.replace(/[^\p{L}]+/gu, "").toLowerCase(), said = letters(markdown);
  const lost = (l: string[] | undefined): l is string[] => l !== undefined && l.filter((x) => said.includes(letters(x))).length < LINES_KEPT_MIN * l.length;
  const back: string[] = [], korean = /[가-힣]/.test((c.ingredients ?? c.steps ?? []).join(""));
  let out = markdown;
  if (lost(c.ingredients)) {
    const part = `## ${korean ? "재료" : "Ingredients"}\n\n${c.ingredients.map((x) => `- ${x}`).join("\n")}`, at = STEPS_HEADING.exec(out)?.index;
    out = at === undefined ? `${out}\n\n${part}` : `${out.slice(0, at)}${part}\n\n${out.slice(at)}`;
    back.push("ingredients");
  }
  if (lost(c.steps)) {
    out = `${out}\n\n## ${korean ? "만드는 방법" : "Directions"}\n\n${c.steps.map((x, i) => `${i + 1}. ${x}`).join("\n")}`;
    back.push("steps");
  }
  return { markdown: out, back };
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
  if (c.times !== undefined && !/(?:prep|cook|total|ready|active)[a-z]*\s*(?:time|in)?\s*:?\s*\d|(?:조리|준비|소요)\s*시간/i.test(text)) parts.push(...c.times);
  if (c.yields !== undefined && !/(?:servings?|serves|yields?|makes)\s*:?\s*\d|\d\s*(?:servings|인분)/i.test(text)) parts.push(`yields ${c.yields}`);
  return parts.join(" · ");
}

const HEAD_MAX = 300;
const HEAD_PARTS_MAX = 12;
const BLOCKS_MAX = 80;
/** A block of at least this many characters is a paragraph of the text, not a line about it. */
const PARAGRAPH_MIN = 80;
/** The same for text that stands in no <p>. */
const BARE_PARAGRAPH_MIN = 200;
const PARAGRAPHS_MAX_CHARS = 2_000;
/** What stands around a headline and is no part of what it says. */
const NOT_SAID = "nav,footer,aside,button,form,select,textarea,script,style,noscript,template,svg,[role=navigation],[role=toolbar],[aria-hidden=true],[hidden],label,summary,[class*=dropdown],[class*=portlet]";
/** A headline here with these beside it is the site's name over every page, not the page's own headline. */
const SITE_HEADER = "header,[role=banner],#header", IN_SITE_HEADER = "nav,input,form,[role=navigation]";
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
  const heads = queryAll(document, "h1,h2").filter((h) => { const t = dense(h.textContent ?? ""); return t.length >= 2 && (name.includes(t) || t.includes(name)) && h.closest("nav,footer,aside") === null && (h.closest(SITE_HEADER)?.querySelector(IN_SITE_HEADER) ?? null) === null; });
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
    // A block that holds others gives the text of its own that this stands in, up to the next of them (a law's opening sentence, links and all).
    const whole = block.querySelector(BLOCK) === null, own = whole ? undefined : ownRun(n, block);
    if (own !== undefined && done.has(own.first)) continue;
    done.add(own?.first ?? block);
    if (done.size > BLOCKS_MAX) break;
    const t = squash(own?.text ?? block.textContent ?? ""), d = dense(t);
    if (d.length >= 12 && body.includes(d)) { met = true; break; }
    if (d.length < 2 || block.closest(NOT_SAID) !== null || body.includes(d) || name.includes(d) || (block.closest("ul,ol")?.children.length ?? 0) > 8 || lines.includes(t)) continue;
    if (t.length >= (block.localName === "p" ? PARAGRAPH_MIN : BARE_PARAGRAPH_MIN) && !/^(?:h[1-6]|t[dh])$/.test(block.localName)) { if ((prose += t.length) <= PARAGRAPHS_MAX_CHARS) paragraphs.push(t); } else { lines.push(t); length += t.length; }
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
/** The run of inline text in `block` that holds `n`: from its first node to the next block. */
function ownRun(n: Node_, block: El): { first: unknown; text: string } {
  let top = n;
  while (top.parentNode !== null && top.parentNode !== (block as unknown)) top = top.parentNode;
  const isBlock = (x: Node_): boolean => x.nodeType === 1 && ((x as unknown as El).matches(BLOCK) || (x as unknown as El).querySelector(BLOCK) !== null);
  if (isBlock(top)) return { first: n, text: n.nodeValue ?? "" };
  let text = "";
  const first = top;
  for (let x: Node_ | null = top; x !== null && !isBlock(x); x = x.nextSibling) text += x.nodeType === 3 ? x.nodeValue ?? "" : x.nodeType === 1 ? (x as unknown as El).textContent ?? "" : "";
  return { first, text };
}
const next = (n: Node_): Node_ | null => n.firstChild ?? after(n);
