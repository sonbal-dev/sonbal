// The web reader's cache entries (core.webCache). Kept apart from read.ts so the core loads no web-reading code.
import type { ReadResult } from "./read.js";

export const WEB_CACHE_TTL_S = 300;
export const WEB_CACHE_MAX_BYTES = 64 * 1048576;

export interface WebCacheEntry {
  /** Never holds `original`. */
  result: ReadResult;
  /**
   * The fetched address, a redirect or the final address was a PC-side one (loopback, LAN, ...): such an entry is
   * never served to an attached PC's session.
   */
  pcSide: boolean;
  /** Host names of the fetched address, its redirects and the final address: checked again on a hit under deny. */
  hosts: string[];
  /**
   * Read in a browser. Its page scripts may have pulled content from that machine's network, and its redirects and
   * subresources are not all in `hosts`.
   */
  rendered?: boolean;
  /**
   * Which browser rendered it: "self" (this daemon's own) or "pc:<node id>" (an attached PC's, through a browser.read
   * job, with that PC's sign-ins and network). An attached PC's session is served only a page its own PC rendered, or
   * the site's sign-in PC (where its read would go first); never one of this daemon's own browser.
   */
  renderedBy?: "self" | `pc:${string}`;
  /** Rendered with every request through the egress filter (deny): only a filtered rendered entry is served under deny. */
  filtered?: boolean;
}

/** An estimate of a cached entry's memory (UTF-16 strings), for the cache's byte budget. */
export function webCacheEntrySize(e: WebCacheEntry): number {
  const r = e.result;
  const chars = r.markdown.length + (r.title?.length ?? 0) + r.final_url.length + JSON.stringify(r.steps).length
    + r.notes.reduce((n, s) => n + s.length, 0) + (r.images?.reduce((n, s) => n + s.length, 0) ?? 0);
  return 2 * chars + 256;
}
