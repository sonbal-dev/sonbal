// An RSS or Atom feed as a list a person would read: each entry's title (linked), date, author and text. As it is sent,
// most of a feed is markup: a central bank's was 390,000 characters, its texts HTML escaped twice over.

import { decodeEntities } from "../../core/plain-text.js";

/** An entry's text longer than this is cut, and says so. */
export const ENTRY_CHARS = 1500;

/** What stands in an element: a CDATA part as it is, the rest unescaped once. */
function content(raw: string): string {
  let out = "", at = 0;
  for (;;) {
    const open = raw.indexOf("<![CDATA[", at);
    if (open < 0) return out + decodeEntities(raw.slice(at));
    const close = raw.indexOf("]]>", open);
    out += decodeEntities(raw.slice(at, open)) + raw.slice(open + 9, close < 0 ? raw.length : close);
    if (close < 0) return out;
    at = close + 3;
  }
}

/** The inside of the first `<name ...>` of `xml` at or after `from`, its attributes and where it ends. */
function element(xml: string, name: string, from = 0): { attrs: string; inner: string; end: number } | undefined {
  for (let at = xml.indexOf(`<${name}`, from); at >= 0; at = xml.indexOf(`<${name}`, at + 1)) {
    if (!/[\s/>]/.test(xml[at + name.length + 1] ?? "")) continue;
    const gt = xml.indexOf(">", at);
    if (gt < 0) return undefined;
    const attrs = xml.slice(at + name.length + 1, gt);
    if (attrs.endsWith("/")) return { attrs, inner: "", end: gt + 1 };
    const close = xml.indexOf(`</${name}`, gt);
    if (close < 0) return undefined;
    return { attrs, inner: xml.slice(gt + 1, close), end: close + name.length + 3 };
  }
  return undefined;
}

/** HTML (or plain text) as text: a line per block, no markup. Escaped markup inside is markup too. */
function text(html: string): string {
  let s = html;
  if (/&lt;\/?[a-z]/i.test(s)) s = decodeEntities(s);
  s = s.replace(/<!--[\s\S]*?-->/g, "").replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/ul|\/ol|\/table)\b[^>]*>/gi, "\n").replace(/<li\b[^>]*>/gi, "- ").replace(/<\/t[dh]>/gi, " ").replace(/<\/?[a-z][^<>]*>/gi, "");
  return decodeEntities(s).split("\n").map((l) => l.replace(/[\s\u00a0]+/g, " ").trim()).filter((l) => l !== "" && l !== "-").join("\n");
}
const line = (s: string | undefined): string => (s === undefined ? "" : text(content(s)).replace(/\s+/g, " ").trim());

const attr = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : undefined;
};

/** Atom's link to the entry itself (not to its feed or a file), or RSS's. */
function linkOf(entry: string): string {
  let first: string | undefined;
  for (let l = element(entry, "link"); l !== undefined; l = element(entry, "link", l.end)) {
    const href = attr(l.attrs, "href");
    if (href === undefined) { const own = content(l.inner).trim(); if (own !== "") return own; continue; }
    if ((attr(l.attrs, "rel") ?? "alternate") === "alternate") return href;
    first ??= href;
  }
  const guid = element(entry, "guid");
  const id = guid === undefined ? "" : content(guid.inner).trim();
  return first ?? (/^https?:\/\//.test(id) ? id : "");
}

function dateOf(entry: string): string {
  for (const name of ["pubDate", "published", "dc:date", "updated"]) {
    const said = line(element(entry, name)?.inner);
    if (said !== "") return said;
  }
  return "";
}

/** The feed `xml` as Markdown with its number of entries; undefined when it is no RSS or Atom feed, or has no entry. */
export function feedMarkdown(xml: string): { markdown: string; title?: string; entries: number; cut: number } | undefined {
  if (!/^\s*(?:<\?xml[^>]*>\s*)?(?:<\?[^>]*>\s*|<!--[\s\S]{0,2000}?-->\s*)*<(?:rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 5000))) return undefined;
  const kind = element(xml, "item") !== undefined ? "item" : "entry";
  const parts: string[] = [];
  let first: number | undefined, cut = 0;
  for (let e = element(xml, kind); e !== undefined; e = element(xml, kind, e.end)) {
    first ??= xml.indexOf(`<${kind}`);
    // The entry's own title and author, not those of a source or a picture in it.
    const own = e.inner;
    const title = line(element(own, "title")?.inner), link = linkOf(own);
    const author = line(element(own, "dc:creator")?.inner) || line(element(element(own, "author")?.inner ?? "", "name")?.inner) || line(element(own, "author")?.inner);
    const enclosure = element(own, "enclosure"), file = enclosure === undefined ? undefined : attr(enclosure.attrs, "url");
    const texts = ["content:encoded", "description", "summary", "content"].map((n) => element(own, n)?.inner).filter((t) => t !== undefined).map((t) => text(content(t)));
    let body = texts.reduce((a, b) => (b.length > a.length ? b : a), "");
    if (body.replace(/\s+/g, " ") === title) body = "";
    if (body.length > ENTRY_CHARS) { body = `${body.slice(0, ENTRY_CHARS)}… (${body.length - ENTRY_CHARS} more characters)`; cut++; }
    const head = (title || link || "(no title)").replace(/[[\]]/g, "\\$&");
    parts.push([
      `## ${link === "" ? head : `[${head}](${link.replace(/[()\s]/g, (c) => encodeURIComponent(c).replace("(", "%28").replace(")", "%29"))})`}`,
      [dateOf(own), author, ...(file ? [`file: ${file}`] : [])].filter((x) => x !== "").join(" · "), body,
    ].filter((x) => x !== "").join("\n\n"));
  }
  if (parts.length === 0) return undefined;
  const title = line(element(xml.slice(0, first), "title")?.inner);
  const about = line(element(xml.slice(0, first), "description")?.inner ?? element(xml.slice(0, first), "subtitle")?.inner);
  return { markdown: [...(title ? [`# ${title}`] : []), ...(about && about !== title ? [about] : []), ...parts].join("\n\n"), ...(title ? { title } : {}), entries: parts.length, cut };
}
