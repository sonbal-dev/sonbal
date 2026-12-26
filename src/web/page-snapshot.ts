// The page-side snapshot both browser renderers run in a page: the extension injects it with
// chrome.scripting.executeScript, the dedicated window with Playwright's page.evaluate. Chrome and Playwright serialize
// the function's source and run it in the page, so it uses nothing from outside its own body: no imports, no helper
// functions, no constants of this module (the constants here are for its callers, which pass them as arguments).
import { BRAND } from "../brand.js";

/**
 * The attribute `snapshot` sets, in the HTML it returns, on each element the browser did not render (a hidden login
 * modal, a mobile-only menu, a closed accordion): the converter leaves those out of its judgment of the page (sign-in,
 * members-only), not out of the Markdown. The callers pass it to `snapshot`.
 */
export const HIDDEN_ATTR = `data-${BRAND.cli}-hidden`;
const HIDDEN_MARK = new RegExp(` ${HIDDEN_ATTR}=""`, "g");
/** A snapshot's HTML without its hidden-element marks (as the browser serializes them), for the saved original. */
export function withoutHiddenMarks(html: string): string { return html.replace(HIDDEN_MARK, ""); }

/** What `snapshot` reports of one frame. */
export interface Snapshot {
  /** The frame's address (location.href). */
  url: string;
  /** document.documentElement.outerHTML (open shadow roots serialized in place, see `snapshot`). */
  html: string;
  /** How many open shadow roots the frame has (its `html` serializes them when this is over 0 and the browser has getHTML). */
  shadowRoots: number;
  title: string;
  /** document.contentType: text/html for a page; another type for a file the browser shows in a viewer (a PDF, an image, text). */
  contentType: string;
  /** The text a reader would see (scripts, styles, noscript and template removed; spaces collapsed), for the bot-check test. */
  text: string;
  /** The HTTP status of the frame's document (Navigation Timing's responseStatus), 0 when the browser does not say. */
  status: number;
  /** <img>s of this frame that are content: loaded size over 100 px both ways (the page's own IMAGE_MIN_PX), or a non-empty alt. */
  images: number;
  /** Milliseconds since the last resource of the frame finished loading (Resource Timing), for the thin-page wait. */
  quietMs?: number;
  /** A text of its own that is seen says the page is loading ("Loading..", "불러오는 중"), or its main part shows its title alone. */
  loading?: boolean;
  /** Characters that the large, finished frames of the same site show: a document viewer has its text there. */
  framed?: number;
  /** A password field is seen: with little text beside it, this is a sign-in page. */
  signIn?: boolean;
  /** How many different files (addresses without their query) the frame got so far. */
  fetched?: number;
}

/**
 * The frame's address, HTML, title, content type, visible text, HTTP status and time since a resource finished. The
 * visible text walks open shadow roots too; when the frame has any and the browser has Element.getHTML, the HTML
 * serializes them (each root's content in a `<div data-shadow-root>` in place of its declarative template, which a
 * converter would drop as a template), else it is outerHTML.
 *
 * With `hiddenAttr` (HIDDEN_ATTR), each element the browser does not render (no layout box, or visibility hidden; an
 * element of display: contents is walked through) carries that attribute in the HTML. The elements are found first and
 * marked together (style reads and attribute writes do not alternate), on the live page only while the HTML is
 * serialized: one try/finally sets the marks, serializes and always removes them. Not inside <head>, scripts, styles,
 * templates and noscript, nor inside option, optgroup and datalist, nor below an element already found; at most 5000
 * marks among the first 50000 elements, so a huge page stays cheap. The HTML starts with the document's doctype.
 *
 * `null` only looks: `html` is "", nothing is marked and no style is read, `images` is 0. For the many looks at a page that
 * is still filling in, whose HTML nobody reads (a feed's is 4 MB, twice a second, and the marks wake the page's own observers).
 */
export function snapshot(hiddenAttr?: string | null): Snapshot {
  const doc = document.documentElement;
  const root = document.body || doc;
  const roots: ShadowRoot[] = [];
  let text = "";
  if (root) {
    // Iterative, in document order (a deeply nested page would overflow a recursive walk): a string on the stack is
    // text to add, a node is walked; an element's own shadow root comes before its children, spaced off.
    const stack: Array<Node | string> = [root];
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (typeof item === "string") { text += item; continue; }
      if (item.nodeType === 3) { text += item.nodeValue || ""; continue; }
      if (item.nodeType !== 1 && item.nodeType !== 11) continue;
      let shadow: ShadowRoot | null = null;
      if (item.nodeType === 1) {
        const el = item as Element;
        const name = el.localName;
        if (name === "script" || name === "style" || name === "noscript" || name === "template") continue;
        shadow = el.shadowRoot;
      }
      const kids = item.childNodes;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
      if (shadow) { roots.push(shadow); stack.push(" ", shadow, " "); }
    }
    text = text.replace(/\s+/g, " ").trim();
  }
  const dt = document.doctype;
  const doctype = dt
    ? "<!DOCTYPE " + dt.name + (dt.publicId ? ' PUBLIC "' + dt.publicId + '"' : "") + (dt.systemId ? (dt.publicId ? "" : " SYSTEM") + ' "' + dt.systemId + '"' : "") + ">"
    : "";
  let html = "";
  const marked: Element[] = [];
  if (hiddenAttr !== null) try {
    if (hiddenAttr && root && typeof getComputedStyle === "function") {
      const MARKS_MAX = 5000;
      const LOOKS_MAX = 50000;
      try {
        const walk: Element[] = [];
        const pushKids = (parent: Element | ShadowRoot): void => {
          const kids = parent.children;
          for (let i = kids.length - 1; i >= 0; i--) walk.push(kids[i]!);
        };
        pushKids(root);
        let looked = 0;
        while (walk.length > 0 && marked.length < MARKS_MAX && looked < LOOKS_MAX) {
          const el = walk.pop()!;
          looked++;
          const name = el.localName;
          if (name === "head" || name === "script" || name === "style" || name === "template" || name === "noscript"
            || name === "option" || name === "optgroup" || name === "datalist") continue;
          if (typeof el.getClientRects !== "function") continue;
          const style = getComputedStyle(el);
          if (style.visibility === "hidden" || (el.getClientRects().length === 0 && style.display !== "contents")) {
            marked.push(el);
            continue;
          }
          if (el.shadowRoot) pushKids(el.shadowRoot);
          pushKids(el);
        }
      } catch { /* the elements found so far are marked */ }
      for (const el of marked) el.setAttribute(hiddenAttr, "");
    }
    html = doc ? doctype + doc.outerHTML : "";
    const getHTML = doc ? (doc as unknown as { getHTML?: (o: object) => string }).getHTML : undefined;
    if (doc && roots.length > 0 && typeof getHTML === "function") {
      try {
        const inner = getHTML.call(doc, { serializableShadowRoots: true, shadowRoots: roots });
        const parsed = new DOMParser().parseFromString("<!DOCTYPE html><html>" + inner + "</html>", "text/html");
        for (const a of Array.from(doc.attributes)) parsed.documentElement.setAttribute(a.name, a.value);
        // Each pass unwraps every template found; templates nested in their content surface in the next pass.
        for (let depth = 0; depth < 100; depth++) {
          const found = Array.from(parsed.querySelectorAll("template[shadowrootmode]")) as HTMLTemplateElement[];
          if (found.length === 0) break;
          for (const t of found) {
            const div = parsed.createElement("div");
            div.setAttribute("data-shadow-root", "");
            div.appendChild(t.content);
            t.replaceWith(div);
          }
        }
        html = doctype + parsed.documentElement.outerHTML;
      } catch { /* outerHTML stays */ }
    }
  } finally {
    for (const el of marked) { try { el.removeAttribute(hiddenAttr!); } catch { /* gone from the page */ } }
  }
  let images = 0;
  if (hiddenAttr !== null) for (const img of Array.from(document.querySelectorAll("img"))) {
    if ((img.getAttribute("alt") || "").trim() !== "" || (img.naturalWidth > 100 && img.naturalHeight > 100)) images++;
  }
  const nav = (typeof performance !== "undefined" && performance.getEntriesByType
    ? performance.getEntriesByType("navigation")[0]
    : undefined) as { responseStatus?: number } | undefined;
  let lastEnd = 0;
  const files = new Set<string>();
  if (typeof performance !== "undefined" && performance.getEntriesByType) {
    for (const r of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
      if (r.responseEnd > lastEnd) lastEnd = r.responseEnd;
      files.add((r.name || "").split("?")[0]!);
    }
  }
  const quietMs = typeof performance !== "undefined" && typeof performance.now === "function"
    ? Math.max(0, Math.round(performance.now() - lastEnd))
    : undefined;
  // Looked for among the drawn elements only when the words are there at all: many pages keep a hidden one ready.
  let loading = false;
  if (/loading\s?(?:\.\.|…)|불러오는 중|로딩\s?중/i.test(text) && document.createTreeWalker) {
    const walker = document.createTreeWalker(root, 4);
    for (let n = walker.nextNode(); n !== null && !loading; n = walker.nextNode()) {
      const t = (n.nodeValue || "").trim();
      if (t.length > 40 || !/^(?:loading\s?(?:\.{2,}|…)|(?:\S+\s){0,2}(?:불러오는 중|로딩\s?중)\S*)$/i.test(t)) continue;
      const e = n.parentElement;
      loading = e !== null && !/^(?:SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(e.tagName) && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
    }
  }
  // Before the words: the main part shows its title and nothing else (its list is being put together out of sight).
  const main = document.querySelector("main, [role=main]") as HTMLElement | null;
  if (!loading && main && typeof main.innerText === "string") {
    const seen = main.innerText.trim(), title = (main.querySelector("h1")?.innerText || "").trim();
    loading = title !== "" && seen === title && document.scripts.length > 0;
  }
  let signIn = false;
  for (const f of Array.from(document.querySelectorAll("input[type=password]"))) if (f.getClientRects().length > 0) signIn = true;
  let framed = 0;
  for (const f of Array.from(document.querySelectorAll("iframe"))) {
    try {
      const inside = f.contentDocument, box = f.getBoundingClientRect();
      if (!inside || !inside.body || inside.readyState !== "complete" || box.width < 480 || box.height < 380) continue;
      framed += (inside.body.innerText || "").replace(/\s+/g, " ").trim().length;
    } catch { /* another site's frame: its text is not readable from here */ }
  }
  return {
    url: location.href,
    html,
    shadowRoots: roots.length,
    title: document.title || "",
    contentType: document.contentType || "text/html",
    text,
    images,
    status: nav && typeof nav.responseStatus === "number" ? nav.responseStatus : 0,
    quietMs,
    loading,
    signIn,
    framed,
    fetched: files.size,
  };
}

