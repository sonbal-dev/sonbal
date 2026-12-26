// AIA: a server that does not send its intermediate certificate fails verification (UNABLE_TO_VERIFY_LEAF_SIGNATURE,
// UNABLE_TO_GET_ISSUER_CERT_LOCALLY). Chrome then fetches the missing intermediate from the leaf's "CA Issuers" address
// (Authority Information Access) and checks again; so does the sender, once. The addresses come from the server's own
// certificate and are untrusted: http(s) only, a small size cap, the sender's private-address and admin-page rules, no
// credentials. Only CA certificates that sign the previous certificate are kept, and they are added as intermediates:
// a chain must still end at a trusted root (no partial chains), so nothing fetched here becomes a trust anchor.
import { X509Certificate } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import * as tls from "node:tls";
import * as zlib from "node:zlib";
import { lookup as dnsLookup } from "node:dns/promises";
import { isPrivateIp, resolvesPrivate, unbracket, type LookupFn } from "./netaddr.js";
import type { FetchLike } from "./types.js";

/** Certificates fetched over AIA, at most: the leaf's issuer, then that one's issuer. */
export const AIA_MAX_DEPTH = 2;
/** The whole AIA lookup (reading the server's certificate and every fetch) within this. */
export const AIA_TIMEOUT_MS = 5_000;
/** A fetched certificate is kept in memory this long, by its address. */
export const AIA_CACHE_MS = 60 * 60_000;
/** One AIA answer at most (a certificate is 1 to 3 KB; the cap keeps an untrusted address from sending more). */
export const AIA_MAX_BYTES = 64 * 1024;
/** The connect timeout of `caFetch` (the same as Node's built-in fetch); the sender words it (Task 7 sentence). */
export const CA_CONNECT_TIMEOUT_S = 10;
/** Roots trusted on top of the bundled ones, for a loopback chain in tests. Honoured only under the test runner (VITEST). */
export const AIA_TEST_ROOTS: string[] = [];
const testRoots = (): string[] => (process.env.VITEST ? AIA_TEST_ROOTS : []);

/** "CA Issuers" addresses tried per certificate, at most. */
const MAX_URIS = 3;
const CACHE_ENTRIES = 256;

/**
 * Fetches one AIA address within `signal` and returns its bytes (at most AIA_MAX_BYTES); throws on any failure.
 * `allowed(url)` is asked for every redirect target; false means that hop is not sent.
 */
export type AiaGet = (url: string, signal: AbortSignal, allowed: (url: string) => Promise<boolean>) => Promise<Uint8Array>;

const cache = new Map<string, { cert: X509Certificate; at: number }>();
export function clearAiaCache(): void { cache.clear(); }

/** The CA list Node's own fetch trusts (bundled roots, plus NODE_EXTRA_CA_CERTS and the system store when Node is told). */
function baseCa(): string[] {
  const get = (tls as { getCACertificates?: (type?: string) => string[] }).getCACertificates;
  return get ? get("default") : [...tls.rootCertificates];
}
let parsedBase: X509Certificate[] | undefined;
function trustedRoots(): X509Certificate[] {
  parsedBase ??= baseCa().flatMap((p) => { try { return [new X509Certificate(p)]; } catch { return []; } });
  return [...parsedBase, ...testRoots().map((p) => new X509Certificate(p))];
}

/** `issuer` is a CA certificate that signed `cert`. */
const issues = (issuer: X509Certificate, cert: X509Certificate): boolean => {
  try { return issuer.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey); } catch { return false; }
};

/** The http(s) "CA Issuers" addresses of a certificate. */
function caIssuers(cert: X509Certificate): string[] {
  const out: string[] = [];
  for (const line of (cert.infoAccess ?? "").split("\n")) {
    const m = /^CA Issuers - URI:(.+)$/.exec(line.trim());
    if (!m) continue;
    try { if (/^https?:$/.test(new URL(m[1]!).protocol)) out.push(m[1]!); } catch { /* not an address */ }
  }
  return out.slice(0, MAX_URIS);
}

/** A certificate from an AIA answer: DER, or the first PEM block. */
function parseCert(bytes: Uint8Array): X509Certificate {
  if (bytes.length > AIA_MAX_BYTES) throw new Error("AIA answer too large");
  const asText = Buffer.from(bytes).toString("latin1");
  const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(asText);
  return new X509Certificate(pem ? pem[0] : Buffer.from(bytes));
}

/** The server's leaf certificate, read without verifying it, and the address it was read from. */
function peerLeaf(host: string, port: number, signal: AbortSignal): Promise<{ leaf: X509Certificate; remote: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("aborted")); return; }
    const sock = tls.connect({ host, port, rejectUnauthorized: false, ...(isIP(host) ? {} : { servername: host }) });
    const onAbort = (): void => { sock.destroy(); reject(new Error("aborted")); };
    signal.addEventListener("abort", onAbort, { once: true });
    const done = (): void => { signal.removeEventListener("abort", onAbort); sock.destroy(); };
    sock.once("secureConnect", () => {
      const raw = sock.getPeerCertificate().raw;
      const remote = sock.remoteAddress ?? "";
      done();
      try { resolve({ leaf: new X509Certificate(raw), remote }); } catch (e) { reject(e); }
    });
    sock.once("error", (e) => { done(); reject(e); });
  });
}

/** Without a getter from the sender: plain GET, no redirects, private and local addresses refused, capped. */
const defaultGet: AiaGet = async (url, signal) => {
  if (await resolvesPrivate(unbracket(new URL(url).hostname), undefined, { onLookupFailure: "public" })) throw new Error("private address");
  const r = await fetch(url, { redirect: "error", signal, credentials: "omit" });
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  if (!r.body) throw new Error("no body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
    total += c.length;
    if (total > AIA_MAX_BYTES) throw new Error("AIA answer too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
};

/** The issuer of `cert` from its AIA addresses (cache first), or undefined. */
async function issuerOf(
  cert: X509Certificate, now: () => number, get: AiaGet, signal: AbortSignal, allowed: (url: string) => Promise<boolean>,
): Promise<X509Certificate | undefined> {
  for (const url of caIssuers(cert)) {
    if (signal.aborted) return undefined;
    let got = cache.get(url);
    if (!got || now() - got.at >= AIA_CACHE_MS) {
      try {
        if (!await allowed(url)) continue;
        got = { cert: parseCert(await get(url, signal, allowed)), at: now() };
      } catch { continue; }
      cache.delete(url);
      cache.set(url, got);
      if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    }
    if (issues(got.cert, cert)) return got.cert;
  }
  return undefined;
}

/**
 * Intermediates for host:port from the leaf's AIA caIssuers (and the next one's), PEM; [] when none could be had. Cached in memory 1 h by issuer URL.
 *
 * A site read from a public address never has its AIA fetched from a private or local one, whatever
 * network.private_addresses says (a public certificate is not let point inward); loopback to loopback stays allowed.
 * `lookup` resolves AIA hosts and `isPrivate` judges addresses; tests replace them, the defaults are the system's.
 */
export async function aiaIntermediates(host: string, port: number, o: {
  now?: () => number; signal?: AbortSignal; get?: AiaGet; lookup?: LookupFn; isPrivate?: (ip: string) => boolean;
} = {}): Promise<string[]> {
  const now = o.now ?? Date.now;
  const isPrivate = o.isPrivate ?? isPrivateIp;
  const lookup: LookupFn = o.lookup ?? ((h, opts) => dnsLookup(h, opts));
  const signal = AbortSignal.any([AbortSignal.timeout(AIA_TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
  let prev: X509Certificate;
  let sitePublic: boolean;
  try {
    const peer = await peerLeaf(host, port, signal);
    prev = peer.leaf;
    sitePublic = peer.remote !== "" && !isPrivate(peer.remote);
  } catch { return []; }
  const allowed = async (url: string): Promise<boolean> => {
    if (!sitePublic) return true;
    let h: string;
    try { h = unbracket(new URL(url).hostname); } catch { return false; }
    if (isIP(h)) return !isPrivate(h);
    try {
      const addrs = await lookup(h, { all: true, verbatim: true });
      return addrs.length > 0 && !addrs.some((a) => isPrivate(a.address));
    } catch { return false; }   // fail closed: a name that does not resolve here is not fetched
  };
  const out: string[] = [];
  let roots: X509Certificate[] | undefined;
  for (let level = 0; level < AIA_MAX_DEPTH; level++) {
    const next = await issuerOf(prev, now, o.get ?? defaultGet, signal, allowed);
    // A self-issued certificate is a root: it is never added to the trust from here.
    if (!next || issues(next, next)) break;
    out.push(next.toString());
    roots ??= trustedRoots();
    if (roots.some((r) => issues(r, next))) break;   // the chain reaches a trusted root: nothing more to fetch
    prev = next;
  }
  return out;
}

/** What Node's fetch (undici) adds to a request that does not set them (checked against a loopback server in the tests). */
const FETCH_DEFAULTS: Record<string, string> = { accept: "*/*", "accept-language": "*", "sec-fetch-mode": "cors", "user-agent": "node", "accept-encoding": "gzip, deflate" };
function decoded(res: IncomingMessage): Readable {
  const codings = String(res.headers["content-encoding"] ?? "").toLowerCase().split(",").map((s) => s.trim()).filter((s) => s && s !== "identity").reverse();
  let stream: Readable = res;
  for (const c of codings) {
    const z = c === "gzip" || c === "x-gzip" ? zlib.createGunzip() : c === "deflate" ? zlib.createInflate() : c === "br" ? zlib.createBrotliDecompress()
      : c === "zstd" && "createZstdDecompress" in zlib ? (zlib as unknown as { createZstdDecompress: () => zlib.Gunzip }).createZstdDecompress() : undefined;
    if (!z) return stream;   // an unknown coding is passed through as it is (as fetch does)
    const from = stream;
    from.on("error", (e) => z.destroy(e));
    stream = from.pipe(z);
  }
  return stream;
}

/**
 * Node's own cipher list without the finite-field Diffie-Hellman exchange. Some old servers prefer it with a key of 1024
 * bits, which OpenSSL refuses; Chrome never offers it, so such a server then takes another exchange, and the page opens.
 */
export const noDheCiphers = (): string => `${tls.DEFAULT_CIPHERS}:!kDHE`;

/** A FetchLike over node:https whose trust store is the bundled roots plus `extraCa` (P1). http: goes over node:http. */
export function caFetch(extraCa: string[], o: { ciphers?: string } = {}): FetchLike {
  return (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === "https:";
    if (!secure && u.protocol !== "http:") { reject(new TypeError(`fetch failed: unsupported protocol ${u.protocol}`)); return; }
    // The same request as Node's fetch puts on the wire: its default headers when absent, a string body as
    // text/plain;charset=UTF-8 when no type is given, and with its length (not chunked).
    const headers: Record<string, string> = { ...init.headers };
    const has = (name: string): boolean => Object.keys(headers).some((k) => k.toLowerCase() === name);
    for (const [k, v] of Object.entries(FETCH_DEFAULTS)) if (!has(k)) headers[k] = v;
    if (init.body !== undefined) {
      if (!has("content-type")) headers["content-type"] = "text/plain;charset=UTF-8";
      if (!has("content-length") && !has("transfer-encoding")) headers["content-length"] = String(Buffer.byteLength(init.body));
    }
    const opts = { method: init.method, headers, agent: false as const, ...(init.signal ? { signal: init.signal } : {}), ...(secure ? { ca: [...baseCa(), ...testRoots(), ...extraCa], ...(o.ciphers !== undefined ? { ciphers: o.ciphers } : {}) } : {}) };
    const req = (secure ? httpsRequest : httpRequest)(u, opts, (res) => {
      clearTimeout(connectTimer);
      const body = Readable.toWeb(decoded(res)) as ReadableStream<Uint8Array>;
      const get = (name: string): string | null => {
        const v = res.headers[name.toLowerCase()];
        return v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v);
      };
      resolve({ status: res.statusCode ?? 0, headers: { get }, body, arrayBuffer: () => new Response(body).arrayBuffer() });
    });
    // Named as undici names its own, so the sender words it with CA_CONNECT_TIMEOUT_S.
    const connectTimer = setTimeout(() => req.destroy(Object.assign(new Error(`connect timeout (${CA_CONNECT_TIMEOUT_S} s)`), { code: "UND_ERR_CONNECT_TIMEOUT" })), CA_CONNECT_TIMEOUT_S * 1000);
    connectTimer.unref?.();
    req.on("socket", (s) => s.once(secure ? "secureConnect" : "connect", () => clearTimeout(connectTimer)));
    req.on("error", (err) => { clearTimeout(connectTimer); reject(new TypeError("fetch failed", { cause: err })); });
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
