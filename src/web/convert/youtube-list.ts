// A YouTube list as its server sends it: search results, a channel's pages, a playlist. Like a video's page it is empty
// until its scripts run, but the first part of the list is in the data they read. Taken from there it costs a second
// instead of ten to twenty in a browser, and a few thousand characters instead of tens of thousands (every card's menu).
import { objectAt, rec, str, type Rec } from "./youtube.js";

/** Whether `url` is a YouTube page that lists videos. */
export function isYoutubeList(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (!/^(www\.|m\.)?youtube\.com$/.test(u.hostname)) return false;
  if (u.pathname === "/results") return u.searchParams.has("search_query");
  if (u.pathname === "/playlist") return u.searchParams.has("list");
  return /^\/(?:@[^/]+|channel\/[\w-]+|c\/[^/]+|user\/[^/]+)(?:\/(?:featured|videos|shorts|streams|playlists|podcasts))?\/?$/.test(u.pathname);
}

/** YouTube's text in its three forms: {simpleText}, {runs: [{text}]}, {content}. */
const words = (v: unknown): string | undefined => {
  const t = rec(v);
  return str(t.simpleText) ?? str(t.content) ?? (Array.isArray(t.runs) ? str(t.runs.map((r) => String(rec(r).text ?? "")).join("")) : undefined);
};
const link = (title: string, path: string): string => `[${title.replace(/\s+/g, " ").replace(/([\\[\]])/g, "\\$1")}](https://www.youtube.com${path})`;
const address = (v: unknown): string | undefined => str(rec(rec(rec(v).commandMetadata).webCommandMetadata).url);
/** The parts of a card's lines; the number beside a play arrow is its views. */
const cardParts = (v: unknown): string[] => (rec(v).metadataRows as unknown[] ?? []).flatMap((row) => (rec(row).metadataParts as unknown[] ?? []).flatMap((p) => {
  const part = rec(p), text = words(part.text);
  return text === undefined ? [] : [rec(part.leadingIcon).name === "PLAY_ARROW_OUTLINED" && /^[\d.,]/.test(text) && !/\s/.test(text) ? `${text} views` : text];
}));

/** The first text badge drawn over a card's picture: the length, "live", "12 videos". */
function badge(v: unknown): string | undefined {
  if (Array.isArray(v)) { for (const x of v) { const b = badge(x); if (b !== undefined) return b; } return undefined; }
  if (typeof v !== "object" || v === null) return undefined;
  for (const [k, x] of Object.entries(v)) { const b = k === "thumbnailBadgeViewModel" ? str(rec(x).text) : badge(x); if (b !== undefined) return b; }
  return undefined;
}

interface Item { line: string; key: string }
const item = (key: string, title: string, path: string, facts: (string | undefined)[], text?: string): Item =>
  ({ key, line: [link(title, path), ...facts.filter((f) => f !== undefined)].join(" · ") + (text !== undefined ? `  \n  ${text.replace(/\s+/g, " ")}` : "") });

/** One card of a list, by the name of what draws it; undefined for anything else. */
function card(kind: string, v: Rec): Item | undefined {
  if (kind === "videoRenderer" || kind === "gridVideoRenderer" || kind === "playlistVideoRenderer") {
    const id = str(v.videoId), title = words(v.title);
    if (id === undefined || title === undefined) return undefined;
    const length = words(v.lengthText) ?? words(rec(rec((v.thumbnailOverlays as unknown[] ?? []).find((o) => "thumbnailOverlayTimeStatusRenderer" in rec(o))).thumbnailOverlayTimeStatusRenderer).text);
    return item(id, title, `/watch?v=${id}`, [words(v.longBylineText) ?? words(v.shortBylineText) ?? words(v.ownerText), words(v.viewCountText), words(v.publishedTimeText), length],
      words(rec((v.detailedMetadataSnippets as unknown[] ?? [])[0]).snippetText));
  }
  if (kind === "lockupViewModel") {
    const meta = rec(rec(v.metadata).lockupMetadataViewModel), title = words(meta.title), id = str(v.contentId);
    const path = address(rec(rec(rec(v.rendererContext).commandContext).onTap).innertubeCommand);
    if (title === undefined || id === undefined) return undefined;
    const video = v.contentType === "LOCKUP_CONTENT_TYPE_VIDEO";
    return item(id, title, video ? `/watch?v=${id}` : /^\/playlist/.test(path ?? "") ? path!.split("&")[0]! : `/playlist?list=${id}`,
      [...(video ? [] : ["playlist"]), ...cardParts(rec(meta.metadata).contentMetadataViewModel).filter((p) => video || p.length < 40), badge(v.contentImage)]);
  }
  if (kind === "shortsLockupViewModel") {
    const o = rec(v.overlayMetadata), title = words(o.primaryText), path = address(rec(v.onTap).innertubeCommand);
    if (title === undefined || path === undefined || !path.startsWith("/shorts/")) return undefined;
    return item(path, title, path.split(/[?&]/)[0]!, ["Shorts", words(o.secondaryText) ?? cardParts({ metadataRows: [o.secondRow] })[0]]);
  }
  if (kind === "channelRenderer" || kind === "gridChannelRenderer") {
    const title = words(v.title), path = address(v.navigationEndpoint);
    return title === undefined || path === undefined ? undefined : item(path, title, path, ["channel", words(v.videoCountText), words(v.subscriberCountText)], words(v.descriptionSnippet));
  }
  return undefined;
}

/** What draws a group of cards, and where its heading stands. */
const GROUPS: Record<string, (v: Rec) => string | undefined> = {
  shelfRenderer: (v) => words(v.title), richShelfRenderer: (v) => words(v.title), reelShelfRenderer: (v) => words(v.title),
  gridShelfViewModel: (v) => words(rec(rec(v.header).sectionHeaderViewModel).headline),
};

export interface YoutubeList { title: string; markdown: string; count: number }

/** The list in a page's HTML; undefined when the page carries none (a consent page, an empty tab, a new layout). */
export function youtubeList(html: string, url: string): YoutubeList | undefined {
  const mark = /ytInitialData\s*=\s*(?=\{)/.exec(html);
  if (!mark) return undefined;
  const data = rec(objectAt(html, mark.index + mark[0].length));
  const lines: string[] = [], seen = new Set<string>();
  let count = 0, heading: string | undefined, grouped = false;
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (typeof v !== "object" || v === null) return;
    for (const [k, x] of Object.entries(v)) {
      if (/^adSlot|^ad[A-Z]|promoted/.test(k)) continue;
      const it = card(k, rec(x));
      if (it) {
        if (seen.has(it.key)) continue;
        seen.add(it.key);
        if (heading !== undefined) { lines.push(`\n## ${heading}\n`); heading = undefined; grouped = true; }
        lines.push(`${++count}. ${it.line}`);
        continue;
      }
      const name = GROUPS[k]?.(rec(x));
      if (name === undefined) { walk(x); continue; }
      heading = name;
      walk(x);
      // What follows a group of a search is the search's own list again.
      if (heading === undefined && grouped && k !== "richShelfRenderer") heading = u.pathname === "/results" ? "More results" : undefined;
      else heading = undefined;
    }
  };
  const u = new URL(url), meta = rec(data.metadata), about = rec(meta.channelMetadataRenderer ?? meta.playlistMetadataRenderer);
  walk(data.contents);
  if (count === 0) return undefined;
  const name = u.pathname === "/results" ? `YouTube search: ${u.searchParams.get("search_query")}` : str(about.title) ?? "YouTube";
  const head: string[] = [];
  const parts = rec(rec(rec(rec(rec(data.header).pageHeaderRenderer).content).pageHeaderViewModel).metadata).contentMetadataViewModel;
  const counts = ((rec(parts).metadataRows as unknown[] ?? []).flatMap((r) => rec(r).metadataParts as unknown[] ?? []).map((p) => rec(rec(p).text)))
    .flatMap((t) => { const s = str(t.content), at = Number(rec((t.attachmentRuns as unknown[] ?? [])[0]).startIndex); return s === undefined ? [] : at > 0 && at < s.length ? [`${s.slice(0, at)} subscribers`, `${s.slice(at)} videos`] : [s]; });
  if (counts.length > 0) head.push(counts.join(" · "));
  const said = str(about.description);
  if (said !== undefined) head.push(said);
  return { title: name, count, markdown: `# ${name}\n\n${head.length > 0 ? `${head.join("\n\n")}\n\n` : ""}${lines.join("\n").trim()}\n` };
}
