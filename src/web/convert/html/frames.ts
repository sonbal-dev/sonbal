// Framesets and the frames inside a page.
import { collapseSpace, documentText, parsePage } from "../../detect.js";
import { CONTENT_FRAME, FRAME_HEIGHT_MIN, SIDE_FRAME, type HtmlFrame } from "../html-types.js";
import { absolute, dense, queryAll, type Doc, type El } from "./dom.js";
import { ZERO_SIZE, absolutize, wholeDocument } from "./images.js";

/**
 * A frameset document has no body: its frames are its content. Builds a body of one <iframe src> per <frame src>, in
 * document order with the zero-size frames (a header frame of `rows="0,*"`) last, and removes the framesets; the
 * iframes are filled by inlineFrames. A child's size token is the parent's `rows` (else `cols`) entry at its index; a
 * missing entry counts as non-zero. A zero-size frameset makes its whole subtree zero-size. <noframes> is ignored.
 */
export function framesetBody(document: Doc): void {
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

/** A frame no iframe names is shown when it has this much text. */
const FRAME_TEXT_MIN = 100;

/**
 * Puts each child frame's body where its <iframe> is (design 4, 5.3 step 5), so a page whose content is in a frame (a
 * blog's post frame) reads without a site rule. Only a frame whose address equals an <iframe src>, resolved against the
 * page that holds the iframe, is put in; of the frames no iframe points to, see below. Each frame is put in once, so frames
 * that point at each other cannot loop. A frame's links, images and inner iframes are made absolute against the frame's
 * own address first (the page's address would resolve them wrongly).
 */
export function inlineFrames(document: Doc, frames: HtmlFrame[], base: string, imageAttrs: string[]): void {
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
  // A frame a script gave its address (a form sent into it, its location set) stands in an iframe with none: the
  // exchange's disclosure viewer shows its whole document so. One of the page's own site with text in it is shown, in
  // that iframe's place when it is the only one, else at the page's end; dropped without a word, the page looked whole.
  const own = left.filter((f) => f.origin === origin(base) && dense(documentText(parsePage(f.html))).length >= FRAME_TEXT_MIN);
  const blank = queryAll(document, "iframe").find((el) => /^(?:|about:blank)$/i.test((el.getAttribute("src") ?? "").trim()));
  for (const f of own) {
    const el = own.length === 1 && blank !== undefined ? blank : document.createElement("div");
    if (el !== blank) (document.body as El | null)?.appendChild(el);
    inline({ el }, f.url, f.html);
  }
}

const SIGNS: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", amp: "&" };
/** A text box's value: the parser leaves its character references as they are written. */
const boxed = (s: string): string => (/^\s*&lt;/.test(s) ? s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (_m, n: string) => SIGNS[n]!) : s);
const WHOLE_PAGE = /^\s*(?:<\?xml[^>]*>\s*)?(?:<!doctype html|<html[\s>])/i;
/**
 * A hidden text box with a whole HTML page in it, which a script writes into the frame beside it (Q-net's exam guides):
 * the page's own text, put where it is shown. Read as the box's value it is source code, and the frame is empty.
 */
export function unboxPages(document: Doc, base: string, imageAttrs: string[], frames: readonly HtmlFrame[]): void {
  let read: string[] | undefined;
  for (const box of queryAll(document, "textarea")) {
    const html = boxed(box.textContent ?? "");
    if (!WHOLE_PAGE.test(html) || !(box.hasAttribute("hidden") || /display:\s*none/i.test(box.getAttribute("style") ?? ""))) continue;
    const page = parsePage(wholeDocument(html)), holder = document.createElement("div");
    const words = dense(documentText(page)).slice(0, 200);   // its scripts and styles go with this
    // A browser that ran the script gave the frame itself: the box is its double.
    if (words !== "" && (read ??= frames.map((f) => dense(documentText(parsePage(f.html))))).some((t) => t.includes(words))) { box.remove(); continue; }
    absolutize(page, base, imageAttrs);
    holder.innerHTML = ((page.body ?? page.documentElement) as El).innerHTML;
    const beside = [box.previousElementSibling, box.nextElementSibling].find((e) => (e as El | null)?.localName === "iframe" && /^(?:|about:blank)$/i.test(((e as El).getAttribute("src") ?? "").trim()));
    (beside as El | undefined)?.remove();
    box.replaceWith(holder);
  }
}

/** An embedded video: a frame whose content is not text, named by its address. */
const VIDEO_FRAME = /^https?:\/\/(?:www\.)?(?:youtube(?:-nocookie)?\.com\/embed\/|player\.vimeo\.com\/|tv\.naver\.com\/embed\/|play-tv\.kakao\.com\/|dailymotion\.com\/embed\/)/i;
const AD_FRAME = /\bads?\b|advert|광고|doubleclick|googlesyndication|recaptcha|googletagmanager/i;

/** A frame that holds something and could not be put in place (it did not load, or the page was read without a browser) leaves its address: gone without a word, the page looked whole. */
export function linkFrames(document: Doc, base: string): void {
  for (const f of queryAll(document, "iframe[src]")) {
    const url = absolute((f.getAttribute("src") ?? "").trim(), base);
    if (url === undefined || !/^https?:/i.test(url) || f.closest("[hidden], nav, footer, aside") !== null) continue;
    const title = collapseSpace(f.getAttribute("title") ?? ""), style = f.getAttribute("style") ?? "";
    const height = Number.parseInt(f.getAttribute("height") ?? /(?:^|;)\s*height:\s*(\d+)px/.exec(style)?.[1] ?? "", 10);
    if (/display:\s*none|visibility:\s*hidden/i.test(style) || AD_FRAME.test(`${title} ${url} ${f.getAttribute("id") ?? ""}`)) continue;
    const video = VIDEO_FRAME.test(url);
    if (video && /[?&](?:autoplay=1.*&mute=1|mute=1.*&autoplay=1)/.test(url)) continue;   // a moving background
    const named = `${title} ${f.getAttribute("id") ?? ""} ${f.getAttribute("name") ?? ""} ${f.getAttribute("class") ?? ""}`;
    if (!video && !(height >= FRAME_HEIGHT_MIN) && (!CONTENT_FRAME.test(named) || SIDE_FRAME.test(`${named} ${url}`))) continue;
    const p = document.createElement("p"), a = document.createElement("a");
    a.setAttribute("href", url);
    a.textContent = `${video ? "Video" : "Embedded page"}${title ? `: ${title}` : ""}`;
    p.appendChild(a);
    f.replaceWith(p);
  }
}
