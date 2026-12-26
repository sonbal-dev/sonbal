// What the HTML steps share: the page's types and small ways to ask it.
import { TurndownService, parseHTML } from "../../deps.js";
import { collapseSpace } from "../../detect.js";
import { HIDDEN_ATTR } from "../../page-snapshot.js";

/** The elements a browser snapshot marked as not rendered (see HIDDEN_ATTR). */
export const HIDDEN_SELECTOR_MARKED = `[${HIDDEN_ATTR}]`;
export type Doc = ReturnType<typeof parseHTML>["document"];
export type El = NonNullable<ReturnType<Doc["querySelector"]>>;
export type Td = InstanceType<typeof TurndownService>;

export function absolute(value: string, base: string): string | undefined {
  try { return new URL(value, base).href; } catch { return undefined; }
}

export function queryAll(root: El | Doc, css: string): El[] { try { return Array.from(root.querySelectorAll(css)); } catch { return []; } }
export function removeAll(root: El | Doc, selectors: string[]): void { for (const s of selectors) for (const el of queryAll(root, s)) el.remove(); }
// Compared without any whitespace: Readability rebuilds the blocks, so the spaces between them differ.
/**
 * The page's elements by id, the first of each, as getElementById gives them. The library's own walks the whole page for
 * every one it is asked: a third of the time of a long encyclopedia article went into its links to its own sections.
 */
export function elementsById(document: Doc): (id: string) => El | null {
  const all = new Map<string, El>();
  for (const e of queryAll(document, "[id]")) { const id = e.getAttribute("id") ?? ""; if (!all.has(id)) all.set(id, e); }
  return (id) => all.get(id) ?? null;
}

export const dense = (s: string): string => s.replace(/\s+/g, "");
export const linkChars = (el: El): number => queryAll(el, "a[href]").reduce((n, a) => n + dense(a.textContent ?? "").length, 0);

// A shop's or portal's home has no article, and Readability then often takes the block of company details at the
// bottom. Such a pick is dropped when its text lies inside a footer: an element marked as one that holds no main
// content of its own (a wrapper named "...footer..." around the whole page is not one).
export const FOOTER = "footer, [role=contentinfo], [id*=footer], [class*=footer], [id*=Footer], [class*=Footer], [data-test*=footer i], [data-testid*=footer i]";

/** The elements whose text is a block of its own (a line break goes on each side of it in the judged body text). */
export const BLOCKS = "address, article, aside, blockquote, br, dd, details, dialog, div, dl, dt, fieldset, figcaption, figure, footer, form, "
  + "h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, summary, table, td, th, tr, ul";

/** Links looked at, and list titles checked: the check stays cheap on a page of many thousands of links. */
export const LINKS_MAX = 3000;
export const plain = (s: string): string => collapseSpace(s.replace(/[#*_`[\]()>|\\]/g, " ")).toLowerCase();
