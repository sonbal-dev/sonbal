// Text from an API that comes as markup: named and numbered character references, and tags around words it matched.
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", middot: "·", hellip: "…", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", copy: "©", reg: "®", deg: "°", times: "×", rarr: "→", larr: "←" };

/** `s` with its character references as characters; one that names nothing known is left as it is. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, e: string) => {
    if (e[0] !== "#") return NAMED[e.toLowerCase()] ?? all;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n < 0xe000) ? String.fromCodePoint(n) : all;
  });
}

/** A search result's title or excerpt without the tags its provider marks matches with (<b>, <span class=...>). */
export const plainText = (s: string): string => decodeEntities(s.replace(/<\/?[a-z][^<>]*>/gi, ""));
