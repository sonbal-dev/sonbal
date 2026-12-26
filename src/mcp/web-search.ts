// How an agent finds the address of a page it does not know. Small models guess one, read what comes back and give up:
// a page that never existed at that address is answered with the site's front page.

/** Search pages that read_url reads well: Naver for Korean words, DuckDuckGo for others (Bing's gave pages about something else). */
const NAVER = "https://search.naver.com/search.naver?query=", DUCK = "https://html.duckduckgo.com/html/?q=";

/** The search page for these words. */
export const webSearch = (query: string): string => (/[가-힣]/.test(query) ? NAVER : DUCK) + query.trim().replace(/[%&#+?"\\]/g, encodeURIComponent).replace(/\s+/g, "+");

export const SEARCH_FIRST = `Not sure of the address: do not guess it, read a search page first: ${NAVER}<Korean words> or ${DUCK}<words>`;

const parts = (path: string): string[] => path.split("/").map((p) => { try { return decodeURIComponent(p); } catch { return p; } }).map((p) => p.toLowerCase().replace(/\.\w{2,5}$/, "")).filter((p) => p !== "");

/**
 * Whether a site answered an address deep in it with a page that has nothing of that address in its own (its front page,
 * a notice): what a site does with an address it does not know. An address moved to a new name keeps a word of the old one.
 */
export function sentElsewhere(asked: string, final: string): boolean {
  let a: URL, f: URL;
  try { a = new URL(asked); f = new URL(final); } catch { return false; }
  if (a.hostname.replace(/^www\./, "") !== f.hostname.replace(/^www\./, "") || a.pathname === f.pathname) return false;
  const from = parts(a.pathname), to = parts(f.pathname);
  return from.length >= 2 && !from.some((p) => p.length >= 3 && (to.includes(p) || to.some((q) => q.includes(p)) || f.search.toLowerCase().includes(p)));
}

/** Said when a page has none of the words looked for: the source known for that topic, else a web search (not from a search's own page). */
export function answeredAt(asked: string, url: string, known: string[]): string[] {
  if (known.length > 0) return known.slice(0, 2);
  return url.startsWith(NAVER.split("?")[0]!) || url.startsWith(DUCK.split("?")[0]!) ? [] : [`Another page may have it: read_url({url: "${webSearch(asked)}", max_chars: 8000}) searches the web.`];
}
