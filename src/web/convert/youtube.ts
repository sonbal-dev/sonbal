// A YouTube video page (watch, shorts, live) as its server sends it: the page is empty until its scripts run, but the
// data those scripts read is in it. The video's facts and its whole description are taken from there, so no browser is
// needed (about a second instead of nine, and none of the player's own words).

const VIDEO_PATH = /^\/(watch|shorts\/[\w-]+|live\/[\w-]+)\/?$/;

/** Whether `url` is a YouTube video's page. */
export function isYoutubeVideo(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (!/^(www\.|m\.)?youtube\.com$/.test(u.hostname)) return false;
  return VIDEO_PATH.test(u.pathname) && (u.pathname !== "/watch" || u.searchParams.has("v"));
}

/** The JSON object that starts at `at`, cut at its closing brace (what follows is script). */
export function objectAt(text: string, at: number): unknown {
  let depth = 0, inString = false;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === "\"") inString = false;
    } else if (c === "\"") inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try { return JSON.parse(text.slice(at, i + 1)); } catch { return undefined; }
    }
  }
  return undefined;
}

export type Rec = Record<string, unknown>;
export const rec = (v: unknown): Rec => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Rec : {});
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const count = (v: unknown): string | undefined => (/^\d+$/.test(String(v ?? "")) ? Number(v).toLocaleString("en-US") : undefined);

function length(seconds: unknown): string | undefined {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return undefined;
  const two = (n: number): string => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

export interface YoutubeVideo { title: string; markdown: string; image?: string }

/** The video of a watch page's HTML; undefined when the page does not carry one (a consent or error page, a new layout). */
export function youtubeVideo(html: string): YoutubeVideo | undefined {
  const mark = /ytInitialPlayerResponse\s*=\s*(?=\{)/.exec(html);
  if (!mark) return undefined;
  const player = rec(objectAt(html, mark.index + mark[0].length));
  const v = rec(player.videoDetails), m = rec(rec(player.microformat).playerMicroformatRenderer);
  const title = str(v.title), id = str(v.videoId);
  if (title === undefined || id === undefined) return undefined;
  const facts: string[] = [];
  const fact = (name: string, value: string | undefined): void => { if (value !== undefined) facts.push(`- ${name}: ${value}`); };
  const channel = str(v.author), owner = str(m.ownerProfileUrl)?.replace(/^http:/, "https:");
  fact("Channel", channel !== undefined && owner !== undefined ? `[${channel}](${owner})` : channel);
  fact("Published", str(m.publishDate) ?? str(m.uploadDate));
  fact("Length", v.isLive === true ? "live now" : length(v.lengthSeconds));
  fact("Views", count(v.viewCount));
  fact("Likes", count(m.likeCount));
  fact("Category", str(m.category));
  const tracks = rec(rec(player.captions).playerCaptionsTracklistRenderer).captionTracks;
  if (Array.isArray(tracks) && tracks.length > 0) {
    fact("Captions", tracks.map((t) => `${str(rec(t).languageCode) ?? "?"}${rec(t).kind === "asr" ? " (automatic)" : ""}`).join(", "));
  }
  const play = rec(player.playabilityStatus);
  if (play.status !== undefined && play.status !== "OK") fact("Playback", str(play.reason) ?? str(play.status));
  if (Array.isArray(v.keywords)) fact("Tags", str(v.keywords.filter((k) => typeof k === "string").join(", ")));
  const thumbs = rec(m.thumbnail).thumbnails;
  const image = Array.isArray(thumbs) ? str(rec(thumbs[thumbs.length - 1]).url) : undefined;
  // The description is plain text whose line breaks count.
  const text = str(v.shortDescription)?.split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").replace(/([^\n])\n(?=[^\n])/g, "$1  \n");
  return {
    title, ...(image !== undefined ? { image } : {}),
    markdown: `# ${title}\n\n${facts.join("\n")}\n\n## Description\n\n${text ?? "(none)"}\n`,
  };
}
