// The context filter on link addresses (filters.cover.links, off unless the user turns it on): an address that spells
// words out ("/news/총선-결과", "/2026/election-results-seoul") is judged by them; one that fits a rule is cut to its site.
// An address with only numbers or short codes tells nothing and is not asked about.
import type { RunPieces } from "./value.js";

const ADDRESS = /https?:\/\/[^\s"'<>()\[\]{}|\\^`]+/g;
/** Attributes and fields whose value may be an address without its site. */
const PATH_ONLY = /^\/(?!\/)[^\s"'<>]+$/;
const PATH_IN_HTML = /(\s(?:href|src|data-href|data-url|action)=)(["'])(\/(?!\/)[^"'<>\s]+)\2/gi;
/** The answer's own copy of what was asked, and what a tool needs to go on. */
const NOT_LOOKED_AT = new Set(["cmd", "origin", "endpoint", "source"]);

/** The words an address spells out: letters beyond ASCII, or three words in a row; "" when it tells nothing. */
export function spelled(address: string): string {
  let path = address.replace(/^https?:\/\/[^/?#]*/i, "");
  try { path = decodeURIComponent(path.replace(/\+/g, " ")); } catch { /* as it is */ }
  const words = (s: string): string[] => s.match(/[\p{L}\p{N}]+/gu) ?? [];
  const parts = path.split(/[/?#&=]/).map(words).filter((w) => w.some((x) => /[^\x00-\x7f]{2}/.test(x)) || w.filter((x) => /^[a-z]{3,}$/i.test(x)).length >= 3);
  return parts.map((w) => w.join(" ")).join(" / ");
}

const siteOf = (a: string): string => /^https?:\/\/[^/?#]*/i.exec(a)?.[0] ?? "";

function walk(v: unknown, left: (a: string) => string, key = ""): unknown {
  if (typeof v === "string") {
    if (NOT_LOOKED_AT.has(key)) return v;
    if (PATH_ONLY.test(v)) return left(v);
    return v.replace(ADDRESS, (a) => left(a)).replace(PATH_IN_HTML, (_, at: string, q: string, a: string) => `${at}${q}${left(a)}${q}`);
  }
  if (Array.isArray(v)) return v.map((x) => walk(x, left, key));
  if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, left, k)]));
  return v;
}

/** The value with every address that spells out what a rule takes out cut to its site. */
export async function hideLinks(value: unknown, run: RunPieces): Promise<{ value: unknown; failed?: string }> {
  const says = new Map<string, string>();
  walk(value, (a) => { if (!says.has(a)) says.set(a, spelled(a)); return a; });
  const texts = [...new Set([...says.values()].filter((t) => t !== ""))];
  if (texts.length === 0) return { value };
  const r = await run(texts);
  const gone = new Set(texts.filter((_, i) => (r.cuts[i] ?? []).length > 0));
  return { value: gone.size === 0 ? value : walk(value, (a) => (gone.has(says.get(a) ?? "") ? `${siteOf(a)}/` : a)), ...(r.failed !== undefined ? { failed: r.failed } : {}) };
}
