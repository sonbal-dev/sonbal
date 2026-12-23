// The pictures of a page: their real addresses, which of them say something, and which are left out.
import { collapseSpace } from "../../detect.js";
import { IMAGE_MIN_PX } from "../../render-types.js";
import { absolute, dense, queryAll, type Doc, type El } from "./dom.js";

// The usual places lazy-loading pages keep the real image address.
export const DEFAULT_IMAGE_ATTRS = ["data-src", "data-lazy-src", "data-original"];
const SKIP_HREF = /^(?:#|javascript:|mailto:|tel:|data:)/i;

// Article extraction looks like a lost fragment only when its visible text is both under this share of the page's
// visible text and shorter than ARTICLE_MIN_CHARS. Visible text, not Markdown: menus and sidebars of links inflate a
// whole page's Markdown with their URLs, and a real article on a link-heavy page (documentation, news portals) is often
// a fifth of the page's text. 1500 characters is a short news story; a fragment that long is still worth reading.
export const ARTICLE_MIN_SHARE = 0.25;

export const ARTICLE_MIN_CHARS = 1500;
export const MAX_SPAN = 100;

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

/** The grey box a page shows until its picture has loaded. */
const PLACEHOLDER_PICTURE = /(?:^|[/_-])placeholder[\w-]*\.(?:png|gif|svg|jpe?g|webp)(?:$|\?)/i;

function imageSource(img: El, imageAttrs: string[]): string | undefined {
  for (const a of [...imageAttrs, "src"]) {
    const v = img.getAttribute(a)?.trim();
    if (v && !v.startsWith("data:") && !PLACEHOLDER_PICTURE.test(v)) return v; // placeholders never count, inline or not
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

export function absolutize(root: El | Doc, base: string, imageAttrs: string[]): void {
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
export function wholeDocument(html: string): string {
  if (/<html[\s>]/i.test(html)) return html;
  return `<html>${/<body[\s>]/i.test(html) ? html : `<body>${html}</body>`}</html>`;
}

/** How many <img> under `root` are content, not icons: width and height attributes both over IMAGE_MIN_PX, or a non-empty alt. */
export function meaningfulImages(root: Doc | El): number {
  let n = 0;
  for (const img of Array.from(root.querySelectorAll("img"))) {
    const big = (a: string): boolean => Number.parseFloat(img.getAttribute(a) ?? "") > IMAGE_MIN_PX;
    if ((img.getAttribute("alt") ?? "").trim() !== "" || (big("width") && big("height"))) n++;
  }
  return n;
}

export const ZERO_SIZE = /^0+(?:\.0*)?(?:px|%)?$/i;
/** The same picture this many times is an icon (a rating's stars, "new", an empty avatar), not something to look at. */
const ICON_REPEATS = 6;

/** Leaves a picture shown ICON_REPEATS times or more once; the others give way to their words. Answers how many went. */
export function dropRepeatedIcons(root: El): number {
  const bySrc = new Map<string, El[]>();
  for (const img of queryAll(root, "img[src]")) {
    const src = img.getAttribute("src") ?? "";
    bySrc.set(src, [...(bySrc.get(src) ?? []), img]);
  }
  let n = 0;
  for (const imgs of bySrc.values()) {
    if (imgs.length < ICON_REPEATS) continue;
    for (const img of imgs.slice(1)) {
      const alt = collapseSpace(img.getAttribute("alt") ?? "");
      if (alt !== "" && alt.length <= 20) img.replaceWith(img.ownerDocument.createTextNode(` ${alt} `)); else img.remove();
      n++;
    }
  }
  return n;
}

/** Pictures a page of cards may show before they are left out of the text. */
const CARD_PICTURES_MAX = 30;

/**
 * On a page of cards (a shop's list) the addresses of the pictures were most of the text. Past CARD_PICTURES_MAX
 * pictures, those inside a link that says something itself are left out, and those without a description whose link is
 * given in words elsewhere (the photos under each post of a blog search); answers how many.
 */
export function dropCardPictures(root: El): number {
  const imgs = queryAll(root, "img[src]");
  if (imgs.length <= CARD_PICTURES_MAX) return 0;
  const says = (link: El): boolean => dense(link.textContent ?? "").length >= 2;
  const inWords = new Set(queryAll(root, "a[href]").filter(says).map((a) => a.getAttribute("href")));
  let n = 0;
  for (const img of imgs) {
    const link = img.closest?.("a[href]") as El | null | undefined;
    if (!link || (!says(link) && (dense(img.getAttribute("alt") ?? "").length > 0 || !inWords.has(link.getAttribute("href"))))) continue;
    img.remove();
    n++;
  }
  return n;
}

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
export function dropMapTiles(root: El): number {
  const tiles = queryAll(root, "img[src]").filter((img) => isMapTile(img.getAttribute("src") ?? ""));
  if (tiles.length < TILES_MIN) return 0;
  for (const img of tiles) img.remove();
  return tiles.length;
}
