// A frameset page has no text of its own: its frames are its content. The direct read fetches the same-origin frames
// (W1) so the converter can put them in place; frames of other sites are left for the browser routes.
import type { Core } from "../core/index.js";
import { SonbalError, type ReadStep } from "../core/types.js";
import { decodeText } from "./charset.js";
import { CONTENT_FRAME, FRAME_HEIGHT_MIN, SIDE_FRAME, isFrameset, type HtmlFrame } from "./convert/html-types.js";
import { stepCode } from "./direct-failure.js";
import type { RawResponse } from "./fetch.js";
import { sniff } from "./sniff.js";

/** Frames fetched in all, nested framesets included. */
export const FRAMESET_MAX_FRAMES = 8;
/** The frames' share of a read's time, counted from the read's start. */
export const FRAMES_BUDGET_MS = 30_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeAttr = (s: string): string => s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (_m, d: string, h: string, n: string) =>
  n ? ENTITIES[n.toLowerCase()]! : String.fromCodePoint(Number.parseInt(d ?? h, d ? 10 : 16)));

/** The `src` of each <frame> and <iframe> tag outside comments, in document order. */
function frameSrcs(html: string): string[] {
  const text = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const out: string[] = [];
  for (const m of text.matchAll(/<i?frame\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const a = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[1]!);
    const src = a ? (a[1] ?? a[2] ?? a[3] ?? "").trim() : "";
    if (src) out.push(unescapeAttr(src));
  }
  return out;
}

/**
 * Frame src addresses of a frameset page, absolute (resolved against `base`), same origin as `originOfPage` (default
 * `base`), in document order, without the DOM.
 */
export function framesetSources(html: string, base: string, originOfPage: string = base): { same: string[]; other: number } {
  const origin = new URL(originOfPage).origin;
  const same: string[] = [];
  const others = new Set<string>();
  const seen = new Set<string>();
  for (const src of frameSrcs(html)) {
    let u: URL;
    try { u = new URL(src, base); } catch { continue; }
    // about:blank, javascript: and data: hold no page to fetch.
    if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    u.hash = "";
    const abs = u.toString();
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (u.origin === origin) same.push(abs); else others.add(abs);
  }
  return { same, other: others.size };
}

/** Frames of an ordinary page read with it: more are more likely a page of widgets. */
const CONTENT_FRAMES_MAX = 3;

/**
 * The frames of an ordinary page (no frameset) that seem to hold its own text: of the page's own site, not hidden, and
 * either named so (title, id, name or class: "본문", "content") or as tall as a document. A law guide's or a notice's
 * text stands in one, and the page around it reads as if whole.
 */
export function contentFrames(html: string, base: string): string[] {
  const text = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, "");
  const out: string[] = [];
  for (const m of text.matchAll(/<iframe\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
    const attr = (name: string): string => { const a = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(m[1]!); return a ? unescapeAttr(a[1] ?? a[2] ?? a[3] ?? "") : ""; };
    const style = attr("style"), named = ["title", "id", "name", "class"].map(attr).join(" ");
    const height = Number.parseInt(/(?:^|;)\s*height:\s*(\d+)px/i.exec(style)?.[1] ?? attr("height"), 10);
    if (/display:\s*none|visibility:\s*hidden/i.test(style) || /(?:^|\s)hidden(?:\s|=|$)/i.test(m[1]!.replace(/"[^"]*"|'[^']*'/g, "")) || /^[01](?:px)?$/.test(attr("width")) || height <= 1) continue;
    let u: URL;
    try { u = new URL(attr("src").trim(), base); } catch { continue; }
    if (attr("src").trim() === "" || u.origin !== new URL(base).origin) continue;
    if (SIDE_FRAME.test(`${named} ${u.pathname}`) || !(CONTENT_FRAME.test(named) || height >= FRAME_HEIGHT_MIN)) continue;
    u.hash = "";
    if (u.toString() !== base.replace(/#.*$/s, "") && !out.includes(u.toString())) out.push(u.toString());
  }
  return out.slice(0, CONTENT_FRAMES_MAX);
}

/** Why frames are missing from a step's detail: named so tests and docs share the wording. */
export const FRAMES_REFUSED = "refused";
export const FRAMES_FAILED = "failed";
export const FRAMES_NOT_HTML = "not HTML";
/** The code of a frames step that got no frame and has no failure to name (every frame not HTML, or none fetched in time). */
export const FRAMES_NONE = "FRAMES_NONE";

/**
 * Fetches the same-origin frames of the frameset `html` (at `base`), breadth first: a fetched frame that is itself a
 * frameset adds its own sources, resolved against the frame's final address. At most FRAMESET_MAX_FRAMES fetches (a
 * refused frame counts), none after `deadline` (a clock time). Each address passes `hop` first and is fetched by
 * `fetch`, which carries the redirect and address guards and gets a signal that aborts at the deadline or with `signal`.
 * A frame that is refused, fails, is not 2xx or is not HTML is left out; the read goes on. `visited` lists every
 * address the fetches touched (the frames, their redirects and final addresses) for the cache guards.
 * A frame's `url` is the address asked for (the converter matches it against the frame's `src`).
 */
export async function fetchFrames(core: Core, base: string, html: string, o: {
  hop: (next: string) => void; signal?: AbortSignal; deadline: number; fetch: (url: string, signal: AbortSignal) => Promise<RawResponse>; via?: string;
  /** The frames to fetch, when `html` is no frameset (contentFrames). */ sources?: string[];
}): Promise<{ frames: HtmlFrame[]; visited: string[]; step: ReadStep }> {
  const origin = new URL(base).origin;
  const first = o.sources !== undefined ? { same: o.sources, other: 0 } : framesetSources(html, base);
  let other = first.other;
  const known = new Set<string>(first.same);
  const queue = [...first.same];
  const frames: HtmlFrame[] = [];
  const visited: string[] = [];
  const missing = { [FRAMES_REFUSED]: 0, [FRAMES_FAILED]: 0, [FRAMES_NOT_HTML]: 0 };
  let fetched = 0;
  let expired = false;
  /** The first failure's step code, for a frames step that got no frame. */
  let firstCode: string | undefined;
  for (let i = 0; i < queue.length && fetched < FRAMESET_MAX_FRAMES; i++) {
    const url = queue[i]!;
    const left = o.deadline - core.clock.now();
    if (expired || left <= 0 || o.signal?.aborted) break;
    fetched++;
    const own = new AbortController();
    const signal = o.signal ? AbortSignal.any([o.signal, own.signal]) : own.signal;
    const timer = setTimeout(() => { expired = true; own.abort(new Error("frames deadline")); }, Math.min(left, 2 ** 31 - 1));
    try {
      try { o.hop(url); } catch (e) {   // the read's own checks (the admin page, a PC-side address for an attached session)
        missing[FRAMES_REFUSED]++;
        firstCode ??= e instanceof SonbalError ? stepCode(e) : undefined;
        continue;
      }
      const answer = await Promise.race([
        o.fetch(url, signal),
        new Promise<never>((_, rej) => { signal.addEventListener("abort", () => rej(new Error("frame fetch aborted")), { once: true }); }),
      ]);
      const raw = { ...answer, finalUrl: answer.finalUrl || url };
      visited.push(url, ...raw.redirects, raw.finalUrl);
      if (raw.status < 200 || raw.status > 299) { missing[FRAMES_FAILED]++; firstCode ??= String(raw.status); continue; }
      if (sniff({ bytes: raw.bytes, contentType: raw.contentType, ...(raw.filename !== undefined ? { filename: raw.filename } : {}), url: raw.finalUrl }).format !== "html") { missing[FRAMES_NOT_HTML]++; continue; }
      const text = decodeText(raw.bytes, raw.contentTypeHeader, true);
      frames.push({ url, html: text });
      if (isFrameset(text)) {
        const inner = framesetSources(text, raw.finalUrl, origin);
        other += inner.other;
        for (const s of inner.same) if (!known.has(s)) { known.add(s); queue.push(s); }
      }
    } catch (e) {
      missing[e instanceof SonbalError && e.cause === "blocked_by_policy" ? FRAMES_REFUSED : FRAMES_FAILED]++;
      firstCode ??= e instanceof SonbalError ? stepCode(e) : undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  const why = Object.entries(missing).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`);
  const detail = `${frames.length} of ${known.size} same-origin frames fetched${why.length ? `; ${why.join(", ")}` : ""}${other ? `; ${other} from other sites left for the browser` : ""}`;
  const ok = frames.length > 0;
  return { frames, visited, step: { step: "frames", via: o.via ?? "direct", ok, detail, ...(ok ? {} : { code: firstCode ?? FRAMES_NONE }) } };
}
