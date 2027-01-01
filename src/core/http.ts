// HTTP sender: one request (plus redirects: none, same-origin only, or any http(s) target for web reading), body read
// as bytes (optionally capped) and classified as text or binary. Transport failures become `unreachable`.
import { adminPageRefusal } from "./admin-origin.js";
import { AIA_MAX_BYTES, AIA_TIMEOUT_MS, aiaIntermediates, caFetch, noDheCiphers } from "./aia.js";
import { originOf } from "./effects.js";
import { resolvesPrivate, unbracket } from "./netaddr.js";
import { CERT_TEXT, certKindOf, type CertKind } from "../web/render-types.js";
import { SonbalError, type FetchLike, type FetchResponse } from "./types.js";

export type Body = { kind: "text"; text: string } | { kind: "binary"; bytes: Uint8Array; contentType: string; filename?: string };
export interface SendResult {
  status: number; headers: { get(name: string): string | null }; body: Body; elapsedMs: number; finalUrl: string;
  /** The raw body bytes, always (`body` is the same data classified as text or binary). */
  bytes: Uint8Array;
  /** The URLs of the redirects followed, in order (the requested URL is not included; the last one is `finalUrl`). */
  redirects: string[];
}

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
/** Redirects followed with `redirects: "any"` (the web reader). */
export const MAX_WEB_REDIRECTS = 10;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Redirects an AIA fetch follows, at most. */
const AIA_MAX_REDIRECTS = 3;
const TEXTUAL = /json|^text\/|xml|javascript|csv|x-www-form-urlencoded/;
const SNIFF_BYTES = 1024;

/**
 * Keeps a connection open for 30 idle seconds, for GET and HEAD. The built-in fetch closes it after 4 when the server
 * does not say, and an AI's next call comes 5 to 10 seconds later: each one paid for a new connection (0.9 of 1.2 s with
 * Open-Meteo). Anything that writes keeps the short time, as a request lost with a stale connection has an unknown outcome.
 * The class is taken from the running Node, whose fetch refuses another version's; without it the built-in one is used.
 */
const IDLE_MS = 30_000;
let reading: object | undefined;
function readingDispatcher(): object | undefined {
  if (reading !== undefined) return reading;
  const g = globalThis as Record<symbol, unknown>;
  for (const n of [2, 1]) {
    const Agent = (g[Symbol.for(`undici.globalDispatcher.${n}`)] as object | undefined)?.constructor as (new (o: object) => object) | undefined;
    if (Agent?.name === "Agent") { try { return (reading = new Agent({ keepAliveTimeout: IDLE_MS })); } catch { return undefined; } }
  }
  return undefined;   // set by Node with its first fetch
}

/** Node's built-in fetch, never following redirects itself. The body stream is kept for readers that cap the size. */
export const globalFetch: FetchLike = async (url, init) => {
  const dispatcher = /^(?:GET|HEAD)$/i.test(init.method) ? readingDispatcher() : undefined;
  const r = await fetch(url, { method: init.method, headers: init.headers, body: init.body, redirect: "manual", signal: init.signal, ...(dispatcher ? { dispatcher } : {}) } as RequestInit);
  return { status: r.status, headers: r.headers, arrayBuffer: () => r.arrayBuffer(), body: r.body };
};

function decodeText(bytes: Uint8Array, contentType: string | null): string {
  const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "")?.[1];
  if (charset) {
    try { return new TextDecoder(charset).decode(bytes); } catch { /* unknown label: fall back to UTF-8 */ }
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function percentBytes(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "%" && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(...new TextEncoder().encode(s[i]!));
  }
  return new Uint8Array(out);
}

/**
 * A name put into the header as it is, without saying its encoding (korea.kr sends UTF-8, older offices EUC-KR), comes one
 * character a byte. Names of Western letters stay: their bytes are no UTF-8, and no Korean pairs.
 */
function rawName(s: string): string {
  if (!/[\x80-\xff]/.test(s) || /[^\x00-\xff]/.test(s)) return s;
  const bytes = Uint8Array.from(s, (c) => c.charCodeAt(0));
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
  if (!/^(?:[\x00-\x7f]|[\xb0-\xc8][\xa1-\xfe]|[\xa1-\xaf][\xa1-\xfe])+$/.test(s)) return s;
  try { return new TextDecoder("euc-kr", { fatal: true }).decode(bytes); } catch { return s; }
}

/** `filename*` (RFC 5987) first, then `filename`. */
export function dispositionFilename(header: string | null): string | undefined {
  if (!header) return undefined;
  const ext = /(?:^|;)\s*filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (ext) {
    try {
      return new TextDecoder(ext[1]!.trim() || "utf-8").decode(percentBytes(ext[2]!.trim()));
    } catch { /* unknown charset: try the plain parameter */ }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(header);
  if (!plain) return undefined;
  const name = plain[1] !== undefined ? plain[1].replace(/\\(.)/g, "$1") : plain[2]!.trim();
  return name ? rawName(name) : undefined;
}

export function readBody(bytes: Uint8Array, headers: { get(name: string): string | null }): Body {
  const contentType = headers.get("content-type");
  const mime = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  const textual = !contentType || TEXTUAL.test(mime);
  if (textual && !bytes.subarray(0, SNIFF_BYTES).includes(0)) return { kind: "text", text: decodeText(bytes, contentType) };
  const filename = dispositionFilename(headers.get("content-disposition"));
  return { kind: "binary", bytes, contentType: mime || "application/octet-stream", ...(filename !== undefined ? { filename } : {}) };
}

/** The refusal of a body over the cap; extra.body says what was refused (its type, and its size when the server declared it). */
function tooLarge(maxBytes: number, res: FetchResponse, size?: number): SonbalError {
  const mb = +(maxBytes / 1048576).toFixed(2);
  const declared = Number(res.headers.get("content-length"));
  const bytes = size ?? (Number.isFinite(declared) && declared > 0 ? declared : undefined);
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  return new SonbalError("bad_request", `the answer is larger than the limit (${mb} MB); set web.max_bytes to read it`, {
    setting: "web.max_bytes", body: { ...(type ? { content_type: type } : {}), ...(bytes !== undefined ? { bytes } : {}) },
  });
}

/** Reads the body while counting bytes; past the cap the request is aborted and the read fails. */
async function readCapped(res: FetchResponse, maxBytes: number, abort: () => void): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) { abort(); throw tooLarge(maxBytes, res); }
  if (!res.body) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.length > maxBytes) throw tooLarge(maxBytes, res, all.length);
    return all;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      abort();
      void reader.cancel().catch(() => undefined);
      throw tooLarge(maxBytes, res);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export type NetKind = "dns" | "reset" | "connect_timeout" | "refused" | "timeout" | "cert" | "other";
export interface NetFailure { kind: NetKind; code: string; cert?: CertKind; message: string }

export const DNS_TEXT = "the name did not resolve on this machine (a DNS filter here can cause this)";
export const RESET_TEXT = "the connection was reset (by the server or a network filter)";
export const connectTimeoutText = (s: number): string => `could not connect within ${s} s`;
/** ETIMEDOUT is the operating system's TCP timeout (it can come after connecting): no number to state. */
export const TCP_TIMEOUT_TEXT = "the connection timed out";
/** ECONNREFUSED, after the host: nothing listens on that port (or a firewall answers for it). */
export const REFUSED_TEXT = "the connection was refused";
export const hostNotFound = (host: string): string => `Host not found (${host})`;
export { CERT_TEXT, type CertKind };

/** undici's default connect timeout, used when the sender is not told another. */
const DEFAULT_CONNECT_TIMEOUT_S = 10;
const DNS_CODES = new Set(["ENOTFOUND", "EAI_NONAME", "ENOENT", "EAI_AGAIN"]);
const RESET_CODES = new Set(["ECONNRESET", "UND_ERR_SOCKET", "EPIPE"]);

/** Error codes along the cause chain (the error itself, then up to two causes, and the first of an AggregateError's). */
function codesOf(e: unknown): string[] {
  const out: string[] = [];
  let cur: unknown = e;
  for (let depth = 0; depth < 3 && cur && typeof cur === "object"; depth++) {
    const x = cur as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof x.code === "string") out.push(x.code);
    if (Array.isArray(x.errors)) for (const sub of x.errors.slice(0, 2)) if (sub && typeof (sub as { code?: unknown }).code === "string") out.push((sub as { code: string }).code);
    cur = x.cause;
  }
  return out;
}

/** Classifies a transport error and words it: what happened, and for a certificate which kind. The original code is kept. */
export function describe(e: unknown, o: { host: string; connectTimeoutS: number }): NetFailure {
  const codes = codesOf(e);
  const err = e as { name?: unknown; message?: unknown; cause?: { message?: unknown } } | null;
  const name = typeof err?.name === "string" ? err.name : "Error";
  const message = typeof err?.message === "string" ? err.message : String(e);
  const cause = err?.cause && typeof err.cause === "object" && typeof err.cause.message === "string" ? err.cause.message : "";
  const first = codes[0] ?? "";
  for (const code of codes) {
    const cert = certKindOf(code);
    if (cert) return { kind: "cert", code, cert, message: CERT_TEXT[cert] };
  }
  const pick = (set: Set<string>): string | undefined => codes.find((c) => set.has(c));
  const dns = pick(DNS_CODES);
  if (dns) return { kind: "dns", code: dns, message: `${o.host}: ${DNS_TEXT}` };
  const reset = pick(RESET_CODES) ?? (/socket hang up/i.test(`${message} ${cause}`) ? "ECONNRESET" : undefined);
  if (reset) return { kind: "reset", code: reset, message: RESET_TEXT };
  if (codes.includes("UND_ERR_CONNECT_TIMEOUT")) return { kind: "connect_timeout", code: "UND_ERR_CONNECT_TIMEOUT", message: connectTimeoutText(o.connectTimeoutS) };
  if (codes.includes("ETIMEDOUT")) return { kind: "connect_timeout", code: "ETIMEDOUT", message: TCP_TIMEOUT_TEXT };
  if (codes.includes("ECONNREFUSED")) return { kind: "refused", code: "ECONNREFUSED", message: `${o.host}: ${REFUSED_TEXT}` };
  const detail = cause || first;
  return { kind: "other", code: first, message: detail && !message.includes(detail) ? `${name}: ${message} (${detail})` : `${name}: ${message}` };
}

/** The refusal for a request to a private or local address while network.private_addresses is deny. */
export function privateBlocked(host: string, suffix = ""): SonbalError {
  return new SonbalError("blocked_by_policy", `${host} is a private or local address and network.private_addresses is deny.${suffix ? " " + suffix : ""}`, {
    setting: "network.private_addresses",
    next_steps: [
      "Use a connector host that resolves to a public address.",
      "To reach private addresses, set network.private_addresses: allow in config.yaml, unless the owner locked it on the admin page (Settings, Locks).",
    ],
  });
}

export class HttpSender {
  private readonly fetch: FetchLike;
  private readonly timeoutMs: number;
  private readonly privateGuard: ((host: string) => Promise<boolean>) | undefined;
  private readonly connectTimeoutS: number;
  private readonly now: () => number;
  private readonly selfOrigins: (() => Set<string> | undefined) | undefined;

  /**
   * `privateGuard(host)` is asked before every hop; true means the host is private and the hop is refused unsent.
   * `connectTimeoutS` is the connect timeout of the injected fetch (10 s for the built-in one); it is only worded.
   * `now` dates the AIA cache; `selfOrigins` (read when needed) is this daemon's admin page, never an AIA address.
   */
  constructor(fetch?: FetchLike, opts: {
    timeoutMs?: number; privateGuard?: (host: string) => Promise<boolean>; connectTimeoutS?: number;
    now?: () => number; selfOrigins?: () => Set<string> | undefined;
  } = {}) {
    this.connectTimeoutS = opts.connectTimeoutS ?? DEFAULT_CONNECT_TIMEOUT_S;
    this.now = opts.now ?? Date.now;
    this.selfOrigins = opts.selfOrigins;
    this.fetch = fetch ?? globalFetch;
    this.privateGuard = opts.privateGuard;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * `follow` is asked before each redirect that is allowed by `redirects` (same-origin only for "same_host", any
   * http(s) target for "any") with the next URL and method; when it says no, the redirect response itself is returned
   * (the caller reports it as not followed). With "any" the timeout is one deadline for the whole chain.
   */
  async send(
    url: string, init: { method: string; headers: Record<string, string>; body?: string }, redirects: "none" | "same_host" | "any",
    follow: (next: string, method: string) => boolean = () => true,
    signal?: AbortSignal,
    opts: { maxBytes?: number; timeoutMs?: number; denyPrivate?: boolean; /** false: no AIA retry (the AIA fetch itself). */ aia?: boolean } = {},
  ): Promise<SendResult> {
    const started = performance.now();
    const origin = originOf(url);
    let current = url;
    let method = init.method;
    let headers = init.headers;
    let body = init.body;
    const followed: string[] = [];
    const totalMs = opts.timeoutMs ?? this.timeoutMs;
    const limit = redirects === "any" ? MAX_WEB_REDIRECTS : MAX_REDIRECTS;
    for (let hop = 0; ; hop++) {
      if (this.privateGuard || opts.denyPrivate) {
        const host = unbracket(new URL(current).hostname);
        // `denyPrivate` is a stricter policy asked for this one request (a hub's), on top of the configured guard.
        if ((this.privateGuard && await this.privateGuard(host)) || (opts.denyPrivate && await resolvesPrivate(host, undefined, { onLookupFailure: "public" }))) {
          throw privateBlocked(host);
        }
      }
      const remaining = redirects === "any" ? totalMs - (performance.now() - started) : totalMs;
      if (remaining <= 0) throw new SonbalError("unreachable", `TimeoutError: no complete response from ${originOf(current)} within ${totalMs / 1000} s`, { net: { kind: "timeout", code: "TIMEOUT" } });
      // The body of a redirect we are going to follow is not read.
      const skipBody = (r: FetchResponse): boolean => redirects === "any" && REDIRECTS.has(r.status) && !!r.headers.get("location");
      const { res, bytes } = await this.once(current, { method, headers, body }, signal, opts.maxBytes, remaining, totalMs, skipBody,
        { aia: opts.aia !== false, denyPrivate: opts.denyPrivate === true });
      const location = res.headers.get("location");
      if (redirects !== "none" && REDIRECTS.has(res.status) && location) {
        if (redirects === "any" && hop >= limit) {
          throw new SonbalError("unreachable", `Stopped after ${limit} redirects (the last one went to ${originOf(current)}).`, { redirect_loop: true });
        }
        let next: string | undefined;
        try { next = new URL(location, current).toString(); } catch { next = undefined; }
        if (redirects === "any" && next !== undefined && !/^https?:$/.test(new URL(next).protocol)) {
          throw new SonbalError("bad_request", `redirected to a non-web address (${new URL(next).protocol.replace(/:$/, "")})`);
        }
        if (hop < limit && next !== undefined && (redirects === "any" || originOf(next) === origin)) {
          const asGet = res.status === 303 || ((res.status === 301 || res.status === 302) && method.toUpperCase() === "POST");
          const nextMethod = asGet && method.toUpperCase() !== "HEAD" ? "GET" : method;
          if (follow(next, nextMethod)) {
            if (asGet) {
              method = nextMethod;
              body = undefined;
              headers = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== "content-type"));
            }
            // Credentials never travel to another origin.
            if (originOf(next) !== originOf(current)) {
              headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(authorization|cookie|proxy-authorization)$/i.test(k)));
            }
            current = next;
            followed.push(next);
            continue;
          }
        }
      }
      return { status: res.status, headers: res.headers, body: readBody(bytes, res.headers), elapsedMs: Math.round(performance.now() - started), finalUrl: current, bytes, redirects: followed };
    }
  }

  private async once(
    url: string, init: { method: string; headers: Record<string, string>; body?: string }, outer: AbortSignal | undefined, maxBytes: number | undefined, timeoutMs: number, totalMs: number,
    skipBody: (r: FetchResponse) => boolean, ctx: { aia: boolean; denyPrivate: boolean },
  ): Promise<{ res: FetchResponse; bytes: Uint8Array }> {
    const ctrl = new AbortController();
    let timedOut = false, answered = false;
    const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
    timer.unref?.();
    // The caller may abort too (a tool that stops waiting); that is not this sender's own timeout.
    const onOuter = (): void => ctrl.abort();
    if (outer?.aborted) ctrl.abort();
    else outer?.addEventListener("abort", onOuter, { once: true });
    const read = async (fetch: FetchLike): Promise<{ res: FetchResponse; bytes: Uint8Array }> => {
      const res = await fetch(url, { ...init, redirect: "manual", signal: ctrl.signal });
      answered = true;
      if (skipBody(res)) {
        void res.body?.cancel().catch(() => undefined);
        return { res, bytes: new Uint8Array() };
      }
      if (maxBytes === undefined) return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
      return { res, bytes: await readCapped(res, maxBytes, () => ctrl.abort()) };
    };
    try {
      return await read(this.fetch);
    } catch (e) {
      if (e instanceof SonbalError) throw e;
      if (outer?.aborted && !timedOut) throw new SonbalError("unreachable", `Request to ${originOf(url)} was aborted by the caller.`);
      // NO_ANSWER: not even its status line came (a server that lets programs wait); TIMEOUT: an answer that took too long.
      if (timedOut) throw new SonbalError("unreachable", `TimeoutError: no ${answered ? "complete response" : "answer"} from ${originOf(url)} within ${totalMs / 1000} s`, { net: { kind: "timeout", code: answered ? "TIMEOUT" : "NO_ANSWER" } });
      const nf = describe(e, { host: new URL(url).hostname, connectTimeoutS: this.connectTimeoutS });
      const original = new SonbalError("unreachable", nf.message, { net: { kind: nf.kind, code: nf.code, ...(nf.cert ? { cert: nf.cert } : {}) } });
      // The server did not send its intermediate: fetch it over AIA and check once more (as Chrome does). Any other
      // certificate error (expired, name, self-signed) is not retried here.
      if (nf.cert === "missing_intermediate" && ctx.aia && new URL(url).protocol === "https:") {
        const retried = await this.withAia(url, ctrl.signal, ctx.denyPrivate, read, { code: nf.code });
        if (retried) return retried;
        if (outer?.aborted && !timedOut) throw new SonbalError("unreachable", `Request to ${originOf(url)} was aborted by the caller.`);
      }
      // The connection was refused before the request went out, so any method may be sent again.
      if (nf.code === "ERR_SSL_DH_KEY_TOO_SMALL" || /dh key too small/i.test(nf.message)) {
        try { return await read(caFetch([], { ciphers: noDheCiphers() })); }
        catch (again) { if (again instanceof SonbalError) throw again; }
        if (outer?.aborted && !timedOut) throw new SonbalError("unreachable", `Request to ${originOf(url)} was aborted by the caller.`);
      }
      throw original;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuter);
    }
  }

  /**
   * The one re-check after AIA: undefined when no intermediate could be had or the re-check failed too (the caller then
   * throws the original error). A refusal of the answer itself (over the size cap) is kept, and so is another certificate
   * problem the completed chain showed (that one is the answer; the first kind stays in extra.aia_first).
   */
  private async withAia(
    url: string, signal: AbortSignal, denyPrivate: boolean, read: (fetch: FetchLike) => Promise<{ res: FetchResponse; bytes: Uint8Array }>, first: { code: string },
  ): Promise<{ res: FetchResponse; bytes: Uint8Array } | undefined> {
    const u = new URL(url);
    const extra = await aiaIntermediates(unbracket(u.hostname), Number(u.port) || 443, {
      now: this.now, signal, get: (aiaUrl, s, allowed) => this.aiaGet(aiaUrl, s, denyPrivate, allowed),
    });
    if (extra.length === 0) return undefined;
    try {
      return await read(caFetch(extra));
    } catch (e) {
      if (e instanceof SonbalError) throw e;
      // With the intermediate the chain was built, and another certificate problem showed (the name, an expired CA):
      // that one is the answer. The first kind stays in extra.aia_first for diagnosis.
      const nf = describe(e, { host: u.hostname, connectTimeoutS: this.connectTimeoutS });
      // UNABLE_TO_GET_ISSUER_CERT: an issuer above the fetched ones is still missing, the same reason as before.
      if (nf.kind === "cert" && nf.cert && nf.cert !== "missing_intermediate" && nf.code !== "UNABLE_TO_GET_ISSUER_CERT") {
        throw new SonbalError("unreachable", nf.message, {
          net: { kind: "cert", code: nf.code, cert: nf.cert }, aia_first: { code: first.code, cert: "missing_intermediate" },
        });
      }
      return undefined;
    }
  }

  /**
   * One AIA address, fetched as any other request of this sender (the private-address guard on every hop, a request's
   * denyPrivate too), never to the admin page, with no credentials, at most AIA_MAX_BYTES, and with no AIA of its own.
   */
  private async aiaGet(url: string, signal: AbortSignal, denyPrivate: boolean, allowed: (url: string) => Promise<boolean>): Promise<Uint8Array> {
    // Redirects are followed here, hop by hop, so that every target is asked the same (async) questions first.
    let current = url;
    for (let hop = 0; hop <= AIA_MAX_REDIRECTS; hop++) {
      const admin = adminPageRefusal(this.selfOrigins?.(), current, "a certificate (AIA) fetch");
      if (admin) throw new SonbalError("blocked_by_policy", admin.error, { setting: "admin_page" });
      if (!await allowed(current)) throw new SonbalError("blocked_by_policy", `${originOf(current)}: an AIA address inside the network of a public site is not fetched`);
      const r = await this.send(current, { method: "GET", headers: {} }, "none", () => false, signal,
        { maxBytes: AIA_MAX_BYTES, timeoutMs: AIA_TIMEOUT_MS, denyPrivate, aia: false });
      const location = r.headers.get("location");
      if (REDIRECTS.has(r.status) && location) {
        const next = new URL(location, current);
        if (!/^https?:$/.test(next.protocol)) break;
        current = next.toString();
        continue;
      }
      if (r.status !== 200) throw new SonbalError("unreachable", `HTTP ${r.status} from ${originOf(current)}`);
      return r.bytes;
    }
    throw new SonbalError("unreachable", `the AIA address ${originOf(url)} did not give a certificate`);
  }
}
