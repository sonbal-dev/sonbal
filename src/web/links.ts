// read_url's links option: how the link addresses of a read come back. A page's links can be most of its Markdown
// (a Korean Wikipedia article: 70% of the characters, much of it percent-encoded), which pushes the text into later
// parts and costs tokens. short (default) keeps every link absolute and followable but decodes it and drops tracking
// parameters; none keeps only the link text; full leaves them as converted.

export type LinksMode = "short" | "none" | "full";
export const LINKS_MODES: readonly LinksMode[] = ["short", "none", "full"];
export const LINKS_DESCRIPTION = "short (default): link addresses decoded (still absolute), tracking parameters dropped; none: link text only; full: as converted.";

/** Query parameters that only track a visit. */
const TRACKING = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|igshid|spm|ref_src)$/i;

/** A link or image target: `](<url>)`, `](url)` or either with a "title". */
const TARGET = /\]\((<[^>\n]*>|[^)\s]+)(?:\s+"[^"\n]*")?\)/g;
/** A linked image `[![alt](src)](href)`: the outer link. */
const LINKED_IMAGE = /\[(!\[[^\]\n]*\]\((?:<[^>\n]*>|[^)\s]+)(?:\s+"[^"\n]*")?\))\]\((?:<[^>\n]*>|[^)\s]+)(?:\s+"[^"\n]*")?\)/g;
/** A plain link (not an image): `[text](url)`. */
const LINK = /(?<!!)\[([^\]\n]*)\]\((?:<[^>\n]*>|[^)\s]+)(?:\s+"[^"\n]*")?\)/g;

/** The parts of `md` outside code fences and code spans, which are left as written. */
function outsideCode(md: string, f: (text: string) => string): string {
  return md.split(/(```[\s\S]*?```|`[^`\n]*`)/g).map((part, i) => (i % 2 === 1 ? part : f(part))).join("");
}

function shortUrl(raw: string): string {
  const url = raw.startsWith("<") ? raw.slice(1, -1) : raw;
  let u: URL;
  try { u = new URL(url); } catch { return raw; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  const kept = u.searchParams.toString();
  let out = `${u.origin}${u.pathname}${kept ? `?${kept}` : ""}${u.hash}`;
  try { out = decodeURI(out); } catch { return raw; }   // a malformed escape: the address as it was
  return /[\s()<>]/.test(out) ? `<${out}>` : out;
}

/** The Markdown with its link addresses as `mode` says, and whether anything changed. */
export function shortenLinks(md: string, mode: LinksMode): { markdown: string; changed: boolean } {
  if (mode === "full") return { markdown: md, changed: false };
  const out = outsideCode(md, (text) => {
    if (mode === "none") return text.replace(LINKED_IMAGE, "$1").replace(LINK, "$1");
    return text.replace(TARGET, (_m, target: string) => `](${shortUrl(target)})`);
  });
  return { markdown: out, changed: out !== md };
}
