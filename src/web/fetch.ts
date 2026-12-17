// Raw web fetch: one GET through core.http (private-address check on every hop, cross-origin redirects, size cap), in
// its turn on the same-site line (host-line.ts).
import type { Core } from "../core/index.js";
import { dispositionFilename } from "../core/http.js";
import { backoffSeconds } from "../core/limiter.js";
import { BlockRests, retryAfterOf, siteWaitGiven } from "./block-rest.js";
import { isPcSideUrl } from "./pc-address.js";

export const WEB_TIMEOUT_MS = 30_000;

/** A current desktop Chrome User-Agent: a bot-style one invites bot checks. Update the version now and then. */
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const WEB_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8",
};

export interface RawResponse {
  finalUrl: string; status: number;
  /** The media type alone, lowercase ("text/html"); application/octet-stream when the server sent none. */
  contentType: string;
  /** The whole Content-Type header, parameters included ("text/html; charset=euc-kr"), for charset decoding. */
  contentTypeHeader: string;
  filename?: string;
  bytes: Uint8Array; redirects: string[]; elapsedMs: number;
  /**
   * When the site asked to wait: a 429, or a 503 with Retry-After. Seconds from Retry-After (seconds or a date), else a
   * rate-limit reset header, else 60.
   */
  retryInS?: number;
  /** The seconds the site's own Retry-After header gave, when it gave one (a rest after a block follows it). */
  retryAfterS?: number;
  /** The site said how long to wait (Retry-After or a rate-limit reset header): a 429 then never starts a block rest. */
  siteWait?: true;
  /** BlockRests' send mark of this request (taken when it was sent), to tell a burst's 429s apart. */
  sentMark?: number;
}

export interface FetchRawOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** Asked before each redirect is followed, with the next address; a throw refuses the hop and fails the fetch. */
  hop?: (next: string) => void;
  /**
   * A smaller body cap than config web.max_bytes (images: 1.2 MB). Past it the fetch fails with a SonbalError whose
   * extra.setting is "web.max_bytes", as for the configured cap.
   */
  maxBytes?: number;
  /** Refuse private and local addresses on every hop, whatever network.private_addresses says (a hub's stricter policy). */
  denyPrivate?: boolean;
  /** The time (core.clock ms) by which the request must have left the same-site line; a waiter still in line then fails. */
  deadline?: number;
}

/**
 * `o.headers` override the defaults case-insensitively and go to every hop's origin (Authorization, Cookie and
 * Proxy-Authorization are dropped on a cross-origin hop), so pass no secret headers.
 */
export async function fetchRaw(core: Core, url: string, o: FetchRawOptions): Promise<RawResponse> {
  let sentMark = 0;
  const send = () => {
    sentMark = BlockRests.of(core).sendMark();
    return core.http.send(
      url, { method: "GET", headers: mergeHeaders(WEB_HEADERS, o.headers) }, "any", (next) => { o.hop?.(next); return true; }, o.signal,
      { maxBytes: Math.min(core.config.get().web.max_bytes, o.maxBytes ?? Infinity), timeoutMs: WEB_TIMEOUT_MS, ...(o.denyPrivate ? { denyPrivate: true } : {}) },
    );
  };
  // One request per host at a time, held for this request and its redirects only (ruling R1). An address on this
  // machine or its own network (loopback, a private IP, a PC-side name) skips the line: no site edge blocks it, and a
  // local server must not slow down.
  const r = isPcSideUrl(url) ? await send() : await core.webLine.run(new URL(url).hostname.replace(/^\[(.*)\]$/, "$1"), send,
    { ...(o.signal ? { signal: o.signal } : {}), ...(o.deadline !== undefined ? { deadline: o.deadline } : {}) });
  const contentTypeHeader = r.headers.get("content-type") ?? "";
  const contentType = contentTypeHeader.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
  const filename = dispositionFilename(r.headers.get("content-disposition"));
  const wait = r.status === 429 || (r.status === 503 && r.headers.get("retry-after") !== null);
  const retryAfterS = retryAfterOf(r.headers, core.clock.now());
  return {
    finalUrl: r.finalUrl, status: r.status, contentType, contentTypeHeader, ...(filename !== undefined ? { filename } : {}),
    bytes: r.bytes, redirects: r.redirects, elapsedMs: r.elapsedMs,
    ...(wait ? { retryInS: Math.ceil(backoffSeconds(r.status, r.headers, undefined, core.clock.now())) } : {}),
    ...(retryAfterS !== undefined ? { retryAfterS } : {}),
    ...(siteWaitGiven(r.headers) ? { siteWait: true as const } : {}),
    sentMark,
  };
}

function mergeHeaders(base: Record<string, string>, extra: Record<string, string> = {}): Record<string, string> {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    for (const have of Object.keys(out)) if (have.toLowerCase() === k.toLowerCase()) delete out[have];
    out[k] = v;
  }
  return out;
}
