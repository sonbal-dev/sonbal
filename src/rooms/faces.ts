// The picture of each AI: the icon of its app's own site, kept beside the rooms. No app's picture is part of Sonbal.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "../core/durable.js";
import { resolvesPrivate } from "../core/netaddr.js";
import type { LookupFn } from "../core/netaddr.js";

export const FACE_MAX = 512 * 1024;
const PAGE_MAX = 2 * 1024 * 1024, TIMEOUT_MS = 8_000, HOPS = 4;

/** Where an app lives, by a word of its name: for those that connect with a token or from a PC, whose site is not known. Third: its app in the App Store, when the site itself does not say it. */
const SITES: ReadonlyArray<readonly [RegExp, string, string?]> = [
  [/\b(claude|duet)\b|클로드|듀엣/i, "claude.ai"],
  [/\b(chatgpt|codex|dots?|openai)\b|챗지피티|닷츠/i, "chatgpt.com"],
  [/\bgemini\b|제미나이|제미니/i, "gemini.google.com"],
  [/\bgrok/i, "grok.com"],
  [/그록/, "grok.com"],
  [/\bmuse\b|\bmeta ai\b|뮤즈/i, "muse.ai"],
  [/\bpickle\b|피클/i, "pickle.com", "id=6795790129&country=kr"],
  [/^bird$|^버드$/i, "bird.naver.com"],
  [/\bhark\b|하크/i, "hark.com"],
  [/\bdeepseek\b|딥시크/i, "www.deepseek.com"],
  [/\bcopilot\b|코파일럿/i, "copilot.microsoft.com"],
  [/\bperplexity\b|퍼플렉시티/i, "www.perplexity.ai"],
  [/\bcursor\b/i, "cursor.com"],
];
/** The sites to ask, best first: the one its name tells, then the one it signed in from. */
export function sitesOf(name: string, from?: string): Array<{ site: string; app?: string }> {
  const named = SITES.find(([word]) => word.test(name));
  return [...(named === undefined ? [] : [{ site: named[1], ...(named[2] !== undefined ? { app: named[2] } : {}) }]), ...(from === undefined || from === named?.[1] ? [] : [{ site: from }])];
}

/** What the bytes are, by themselves and not by what the server says; undefined when no picture. */
export function pictureType(b: Uint8Array): string | undefined {
  const at = (i: number, s: string): boolean => [...s].every((c, k) => b[i + k] === c.charCodeAt(0));
  if (b[0] === 0x89 && at(1, "PNG")) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (at(0, "GIF8")) return "image/gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0) return "image/x-icon";
  return /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(new TextDecoder().decode(b.subarray(0, 2000))) ? "image/svg+xml" : undefined;
}

/** The icons a page names, the largest first; a phone's home screen icon before the others. */
export function iconLinks(html: string, base: string): string[] {
  const found: Array<{ url: string; size: number }> = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const attr = (n: string): string | undefined => { const m = new RegExp(`\\s${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag); return m?.[1] ?? m?.[2] ?? m?.[3]; };
    const rel = attr("rel")?.toLowerCase().split(/\s+/) ?? [], href = attr("href")?.replaceAll("&amp;", "&");
    const touch = rel.some((r) => r.startsWith("apple-touch-icon"));
    if (href === undefined || !(touch || rel.includes("icon")) || /prefers-color-scheme:\s*dark/i.test(attr("media") ?? "")) continue;
    try { found.push({ url: new URL(href, base).href, size: touch ? 1000 : Number(/^\d+/.exec(attr("sizes") ?? "")?.[0] ?? (/\.svg(\?|$)/i.test(href) ? 200 : 16)) }); } catch { /* no address */ }
  }
  return found.sort((a, b) => b.size - a.size).map((f) => f.url);
}

export interface FaceNet { fetch?: typeof fetch; lookup?: LookupFn }
/** One public https address, every hop of it; undefined when it gives nothing usable. */
async function read(url: string, max: number, net: FaceNet): Promise<{ url: string; bytes: Uint8Array } | undefined> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  for (let hop = 0; hop < HOPS; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || await resolvesPrivate(u.hostname.replace(/^\[|\]$/g, ""), net.lookup)) return undefined;
    const r = await (net.fetch ?? fetch)(url, { redirect: "manual", signal, headers: { accept: "text/html,image/*;q=0.9,*/*;q=0.5", "user-agent": "Mozilla/5.0 (compatible; Sonbal)" } });
    const next = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (next !== null) { await r.body?.cancel(); url = new URL(next, url).href; continue; }
    if (!r.ok || r.body === null) { await r.body?.cancel(); return undefined; }
    const parts: Uint8Array[] = []; let size = 0;
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) { size += c.length; if (size > max) return undefined; parts.push(c); }
    return { url, bytes: Buffer.concat(parts) };
  }
  return undefined;
}

/** The store address that tells about the app a page links to, its own or another's. */
export function appLink(html: string): string | undefined {
  const m = /https:\/\/apps\.apple\.com\/(?:([a-z]{2})\/)?app\/(?:[^"'\s<>\\]*\/)?id(\d+)/i.exec(html);
  return m === null ? undefined : `https://itunes.apple.com/lookup?id=${m[2]}${m[1] === undefined ? "" : `&country=${m[1].toLowerCase()}`}`;
}
/** The app's icon in the store's answer, when the app is that site's own. */
export function appIcon(answer: string, site: string): string | undefined {
  try {
    const app = (JSON.parse(answer) as { results?: Array<{ artworkUrl512?: unknown; sellerUrl?: unknown }> }).results?.[0], bare = (h: string): string => h.replace(/^www\./, "");
    const seller = typeof app?.sellerUrl === "string" ? bare(new URL(app.sellerUrl).hostname) : "", own = bare(site);
    return typeof app?.artworkUrl512 === "string" && seller !== "" && (own === seller || own.endsWith(`.${seller}`)) ? app.artworkUrl512 : undefined;
  } catch { return undefined; }
}

/** The icon of a site, or undefined: its app's when it links to it, as that is what the user knows it by. */
export async function siteIcon({ site, app: known }: { site: string; app?: string }, net: FaceNet = {}): Promise<Uint8Array | undefined> {
  const quiet = (url: string, max: number): ReturnType<typeof read> => read(url, max, net).catch(() => undefined);
  const page = await quiet(`https://${site}/`, PAGE_MAX), base = page?.url ?? `https://${site}/`;
  const html = page === undefined ? "" : new TextDecoder().decode(page.bytes), store = known !== undefined ? `https://itunes.apple.com/lookup?${known}` : appLink(html);
  const told = store === undefined ? undefined : await quiet(store, FACE_MAX), app = told === undefined ? undefined : appIcon(new TextDecoder().decode(told.bytes), site);
  for (const url of new Set([...(app === undefined ? [] : [app]), ...iconLinks(html, base).slice(0, 4), ...["/apple-touch-icon.png", "/favicon.svg", "/favicon.ico"].map((p) => new URL(p, base).href)])) {
    const got = await quiet(url, FACE_MAX);
    if (got !== undefined && pictureType(got.bytes) !== undefined) return got.bytes;
  }
  return undefined;
}

/** The pictures as files. */
export class FaceFiles {
  constructor(private readonly dir: string) {}
  private file(id: string): string { if (!/^m_[a-z0-9]+$/.test(id)) throw new Error("no member id"); return join(this.dir, id); }
  read(id: string): { bytes: Buffer; type: string } | undefined {
    try { const bytes = readFileSync(this.file(id)), type = pictureType(bytes); return type === undefined ? undefined : { bytes, type }; } catch { return undefined; }
  }
  write(id: string, bytes: Uint8Array): void { mkdirSync(this.dir, { recursive: true }); writeDurable(this.file(id), Buffer.from(bytes), { mode: 0o600 }); }
  remove(id: string): void { try { rmSync(this.file(id), { force: true }); } catch { /* not there */ } }
}
