// A search page (Naver, DuckDuckGo) as an agent needs it: each result once, with its address, date and text. As
// converted, a result is up to eight links to one address, of which a picture's and a tracking one are hundreds of
// characters long, and the first screen of a search with buyers ("보험료") is advertisements only. Works on the Markdown,
// so it holds while the sites rename their classes; what is no list of links (a table of waiting times) stays as it is.

/** Whether `url` is a search page this knows. */
export function isSearchPage(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.hostname === "search.naver.com" || u.hostname === "m.search.naver.com") return u.searchParams.has("query");
  return /^(?:html\.|lite\.|www\.)?duckduckgo\.com$/.test(u.hostname) && u.searchParams.has("q");
}

/** Advertisements, and the page's own buttons and help. */
const AWAY = /^https?:\/\/(?:ader|adcr|ads|ad\.search|saedu|keep|help|mkt|m\.help)\.naver\.com\/|^https?:\/\/map\.naver\.com\/p\/directions\/|^https?:\/\/(?:html\.|www\.)?duckduckgo\.com\/(?:y\.js|feedback|html\/?$|$)|[?&]ad_domain=|^https?:\/\/(?:www\.)?naver\.com\/?$/;
const CHROME = /^(?:(?:_|\*\*)*이 광고(?:는 |가 표시된)|'[^']+' 영역은 |광고$|정보확인 레이어|네이버가 AI를 활용해 제공하는|Keep에 (?:저장|바로가기)|(?:\*\*|_)*출처 정보|7일 내 다시보지 않기|(?:_|\*\*)*(?:한글 입력기|입력도구|검색|도움말|닫기|더보기|접기|펼치기|옵션|이전|다음|자세히 보기|문서 저장하기|All Regions|Any Time)(?:_|\*\*)*$|내 일상에 날개를|\\?\[(?:All Regions|Any Time))/;
const DATE = /^(?:\d+(?:초|분|시간|일|주|개월|달|년) 전|어제|오늘|\d{4}\. ?\d{1,2}\. ?\d{1,2}\.?|\d{4}-\d{2}-\d{2}T[\d:.]+Z?)$/;
/** A result's address drawn as its path ("www.airport.kr›ap_ko", "air.example.com/en/guides"). */
const PATH = /^(?:https?:\/\/)?(?:www\.)?[\w-]+(?:\.[\w-]+)+(?:\s?[›/].*)?$/;

const IMAGE = /!\[(?:[^\]\\]|\\.)*\]\((?:<[^>]*>|[^)]*)\)/g;
const LINK = /\[((?:[^[\]\\]|\\.|\[[^\]]*\])*)\]\((<[^>]*>|[^()\s]*(?:\([^()\s]*\)[^()\s]*)*)\)/g;

/** The address a result leads to, without what only counts the click. */
function target(href: string): string {
  const url = href.replace(/^<|>$/g, "");
  const to = /[?&]uddg=([^&]+)/.exec(url);
  if (to) { try { return decodeURIComponent(to[1]!); } catch { return url; } }
  if (/^https?:\/\/map\.naver\.com\/p\/entry\//.test(url)) return url.replace(/\?.*$/, "");
  return /^https?:\/\/(?:cafe|m\.cafe)\.naver\.com\//.test(url) ? url.replace(/\?art=.*$/, "") : url;
}

/** A link that only opens more of the same. */
const BUTTON = /^(?:.{0,20}더보기|길찾기|거리뷰|지도|펼쳐보기|접기|공유|저장|동영상|이미지)$/;

interface Result { url: string; site?: string; dates: string[]; texts: string[] }

const plain = (s: string): string => s.replace(/\*\*|(?<![\w가-힣])_|_(?![\w가-힣])|_(?=[가-힣])|(?<=[가-힣])_/g, "").replace(/\s+/g, " ").trim();
const root = (url: string): string => url.replace(/[?#].*$/, "").replace(/\/+$/, "");

function drawn(r: Result): string {
  const seen: string[] = [];
  for (const t of r.texts) if (!seen.some((s) => s.includes(t))) seen.push(t);
  const [title, ...more] = seen;
  const head = [title === undefined ? `<${r.url}>` : `[${title}](${/[()\s]/.test(r.url) ? `<${r.url}>` : r.url})`, ...(r.site !== undefined && r.site !== title ? [r.site] : []), ...r.dates.slice(0, 1).map((d) => d.replace(/T.*$/, ""))].join(" · ");
  return [`- ${head}`, ...more.map((t) => `  ${t}`)].join("\n");
}

/** Whether `name` leads to the place (a blog, a site's front) that holds the page `url`. */
const holds = (name: string, url: string): boolean => {
  const a = root(name), b = root(url);
  return a !== b && (b.startsWith(`${a}/`) || (new URL(a).hostname === new URL(b).hostname && new URL(a).pathname.length <= 1));
};

/**
 * The page's Markdown with every result once; undefined when it finds none (a new layout: the page is shown as it is).
 * A line with no link stays where it is: the boxes above the results (opening hours, a table) are made of those.
 */
export function tidySearch(markdown: string): string | undefined {
  const start = markdown.search(/^# .*검색 ?결과/m);
  const out: string[] = [], told = new Set<string>();
  let open: Result | undefined, count = 0, skip = false;
  const close = (): void => {
    const said = open !== undefined && open.texts.length > 0 ? drawn(open) : undefined;
    if (said !== undefined && !told.has(said)) { told.add(said); out.push(said); count++; }
    open = undefined;
  };
  for (const raw of (start > 0 ? markdown.slice(start) : markdown).split("\n")) {
    const line = raw.replace(IMAGE, "").replace(/^\s*(?:[-*]|\d+\.)\s+/, "").replace(/^#+\s+(?=\[.*\)$)/, "").trim();   // a heading that is a link is a result's title
    if (line === "") continue;
    const links = [...line.matchAll(LINK)].map((m) => ({ text: plain(m[1]!), url: target(m[2]!) })).filter((l) => /^https?:\/\/[^/]/.test(l.url));
    const rest = plain(line.replace(LINK, "")).replace(/^[*_|·\s\\-]+$/, "");
    if (links.length === 0) {
      if (skip) { skip = false; continue; }
      // After "about this source" stands what an AI says of the site, not of the page.
      if (/출처 정보/.test(line) && line.length < 80) { skip = true; continue; }
      if ((rest === "" && !line.startsWith("|")) || CHROME.test(line) || CHROME.test(rest)) continue;
      close();
      out.push(/^(?:#|\|)/.test(line) ? line : rest);
      continue;
    }
    skip = false;
    const kept = links.filter((l) => !AWAY.test(l.url) && !BUTTON.test(l.text));
    if (kept.length === 0) continue;
    // A sentence or a table's row with a link in it.
    if (rest.length > 40 || line.startsWith("|") || line.startsWith("#")) { close(); out.push(line.replace(LINK, (_a, t: string, u: string) => `[${plain(t)}](${target(u)})`)); continue; }
    for (const l of kept) {
      if (open === undefined || open.url.replace(/#.*$/, "") !== l.url.replace(/#.*$/, "")) {
        // The name of a blog or a site, then its page: "/82_yoon", then "/82_yoon/224530492844".
        const name = open !== undefined && open.texts.length === 1 && open.dates.length === 0 && open.site === undefined && holds(open.url, l.url) ? open.texts[0] : undefined;
        if (name === undefined) close();
        open = { url: l.url, ...(name !== undefined ? { site: name } : {}), dates: [], texts: [] };
      }
      if (l.text === "" || PATH.test(l.text)) continue;
      if (DATE.test(l.text)) open.dates.push(l.text); else open.texts.push(l.text);
    }
  }
  close();
  if (count < 3) return undefined;
  // A heading with nothing under it (its part was advertisements).
  const lines = out.filter((l, i) => !/^#{2,} /.test(l) || (out[i + 1] !== undefined && !/^#{1,2} /.test(out[i + 1]!)));
  return `${lines.join("\n").replace(/\n(?=#)/g, "\n\n").replace(/^(#.*)\n/gm, "$1\n\n").replace(/([^|\n])\n(?=\|)/g, "$1\n\n").replace(/^(\|.*)\n(?=[^|\n])/gm, "$1\n\n")}\n`;
}
