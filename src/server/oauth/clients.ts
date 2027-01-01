// Hub mode OAuth client identity (design 6.3): which redirect URIs a client may use, what a dynamic client
// registration (RFC 7591) may contain, and how a client ID metadata document (CIMD) is fetched and read.
//
// Both kinds of input come from the internet without authentication: a registration body anyone can POST, and a
// client_id URL anyone can put in an authorization request, which makes the hub fetch a URL of the caller's choosing.
// So every field is capped, client names lose control characters, redirect URIs follow one fixed rule, and a metadata
// document is fetched only over https from a public address, without following redirects, within 5 s and 64 KB.
import type { LookupFn } from "../../core/netaddr.js";
import { resolvesPrivate, unbracket } from "../../core/netaddr.js";
import type { Clock, FetchLike, FetchResponse } from "../../core/types.js";
import { CIMD_CACHE_MS, type OAuthClient } from "./store.js";
import { isRecord } from "../../core/util.js";

/** The redirect URI of claude.ai, Claude Desktop, mobile and Cowork. */
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const CIMD_TIMEOUT_MS = 5_000;
export const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_CACHE_CAP = 200;
export const MAX_REDIRECT_URIS = 10;
export const MAX_URI_CHARS = 2_000;
export const MAX_CLIENT_NAME_CHARS = 100;
const AUTH_METHODS = new Set(["none", "client_secret_post", "client_secret_basic"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Whitespace, C0/C1 controls and backslashes: the URL parser drops or rewrites these, so a raw URI with any is refused. */
const UNSAFE_URI_CHARS = /[\s\u0000-\u001f\u007f-\u009f\\]/;
/** Control characters, and the bidirectional formatting marks that can make a name on the consent page read differently. */
const NAME_STRIP = /[\p{Cc}؜‎‏‪-‮⁦-⁩]/gu;

/** An OAuth error with its RFC 6749 / RFC 7591 code (`invalid_redirect_uri`, `invalid_client_metadata`, `invalid_client`). */
export class OAuthError extends Error {
  /** `returns`: the return addresses this was refused for, which the owner may allow. */
  constructor(readonly code: string, message: string, readonly returns?: { uris: string[]; name?: unknown }) {
    super(message);
    this.name = "OAuthError";
  }
}

/** A caller's value quoted in a message, short enough not to flood a log line. */
const quote = (v: string): string => JSON.stringify(v.length > 120 ? `${v.slice(0, 120)}...` : v);

function parseUri(uri: unknown): URL | undefined {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > MAX_URI_CHARS || UNSAFE_URI_CHARS.test(uri)) return undefined;
  try { return new URL(uri); } catch { return undefined; }
}

/**
 * The loopback redirect of a program on the owner's computer: `http` to `localhost`, `127.0.0.1` or `[::1]`, any port or none
 * (RFC 8252 7.3), any plain path (`/callback` of Claude Code, `/callback/<id>` of Codex, `/mcp/oauth/callback/<id>` of others) and a
 * query. The answer never leaves the computer the sign-in is opened on, so the path says nothing about safety. No fragment, no
 * userinfo, no percent-encoding or dot parts in the path: it is compared as written. Compared part by part after parsing, never as a pattern.
 */
export function loopbackCallback(uri: string): boolean {
  const u = parseUri(uri);
  if (!u || uri.includes("#")) return false;
  return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname) && /^http:\/\/[^/?\\]+(\/[\w.~/-]*)?(\?.*)?$/i.test(uri) && !/\/\.{1,2}(\/|\?|$)/.test(uri) && u.username === "" && u.password === "";
}

/**
 * Whether an entry of `server.oauth.extra_redirects` can ever be used: an absolute https URL with a host, or an http URL
 * on a loopback host (localhost, 127.0.0.1, [::1]); no userinfo, no fragment, at most 2000 characters, no whitespace.
 */
export function validExtraRedirect(uri: string): boolean {
  const u = parseUri(uri);
  if (!u || uri.includes("#") || u.username !== "" || u.password !== "" || u.hostname === "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
}

/**
 * The redirect rule: the claude.ai callback exactly; a loopback address on any port and path (a program on the owner's computer); otherwise only an
 * entry of `extra` (from `server.oauth.extra_redirects`) matched exactly, and only when that entry is a valid one.
 */
export function redirectAllowed(uri: string, extra: string[]): boolean {
  if (typeof uri !== "string") return false;
  if (uri === CLAUDE_CALLBACK) return true;
  if (loopbackCallback(uri)) return true;
  return extra.some((e) => e === uri && validExtraRedirect(e));
}

/**
 * A client name as shown on the consent page: control characters and bidi marks removed (not refused), trimmed,
 * undefined when empty. Longer than 100 characters after that is refused with `code`.
 */
function cleanName(v: unknown, code: string, where: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new OAuthError(code, `${where}client_name must be a string.`);
  const name = v.replace(NAME_STRIP, "").trim();
  if ([...name].length > MAX_CLIENT_NAME_CHARS) throw new OAuthError(code, `${where}client_name is longer than ${MAX_CLIENT_NAME_CHARS} characters.`);
  return name === "" ? undefined : name;
}

/** A non-empty list of at most 10 distinct strings of at most 2000 characters each (duplicates dropped). */
function uriList(v: unknown, code: string, where: string): string[] {
  if (!Array.isArray(v) || v.length === 0) throw new OAuthError(code, `${where}redirect_uris must be a non-empty array of URLs.`);
  if (v.length > MAX_REDIRECT_URIS) throw new OAuthError(code, `${where}redirect_uris may list at most ${MAX_REDIRECT_URIS} URLs.`);
  for (const u of v) {
    if (typeof u !== "string") throw new OAuthError(code, `${where}redirect_uris must contain only strings.`);
    if (u.length > MAX_URI_CHARS) throw new OAuthError(code, `${where}a redirect URI is longer than ${MAX_URI_CHARS} characters.`);
  }
  return [...new Set(v as string[])];
}

function listIncludes(body: Record<string, unknown>, field: string, required: string): void {
  const v = body[field];
  if (v === undefined) return;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new OAuthError("invalid_client_metadata", `${field} must be an array of strings.`);
  if (!v.includes(required)) throw new OAuthError("invalid_client_metadata", `${field} must include "${required}".`);
}

/**
 * Checks a dynamic client registration body (RFC 7591). The client is registered as a public client whatever auth
 * method it declares; every redirect URI must pass the redirect rule, or the whole registration is refused. Unknown
 * fields are ignored. Throws `OAuthError("invalid_redirect_uri" | "invalid_client_metadata", message)`.
 */
export function validateRegistration(body: unknown, extra: string[]): { client_name?: string; redirect_uris: string[] } {
  if (!isRecord(body)) throw new OAuthError("invalid_client_metadata", "The registration body must be a JSON object.");
  const redirect_uris = uriList(body.redirect_uris, "invalid_redirect_uri", "");
  const refused = redirect_uris.find((u) => !redirectAllowed(u, extra));
  if (refused !== undefined) {
    throw new OAuthError("invalid_redirect_uri",
      `Redirect URI ${quote(refused)} is not allowed. Allowed: ${CLAUDE_CALLBACK}, an http address on localhost, 127.0.0.1 or [::1] (any port and path), ` +
      "and the addresses the owner allowed. The owner can allow this one now: on the admin page, Settings, Apps and PCs (/remote), then connect again.",
      { uris: redirect_uris.filter((u) => !redirectAllowed(u, extra)), name: body.client_name });
  }
  const method = body.token_endpoint_auth_method;
  if (method !== undefined && (typeof method !== "string" || !AUTH_METHODS.has(method))) {
    throw new OAuthError("invalid_client_metadata", `token_endpoint_auth_method must be one of: ${[...AUTH_METHODS].join(", ")}.`);
  }
  listIncludes(body, "grant_types", "authorization_code");
  listIncludes(body, "response_types", "code");
  const client_name = cleanName(body.client_name, "invalid_client_metadata", "");
  return client_name === undefined ? { redirect_uris } : { client_name, redirect_uris };
}

// ---------------------------------------------------------------------------------------------------------------
// Client ID metadata documents (draft-ietf-oauth-client-id-metadata-document)

export type CimdCache = Map<string, { client: OAuthClient; fetched: number }>;
/** A fresh cache, for a daemon instance (and for tests). */
export const newCimdCache = (): CimdCache => new Map();
const sharedCache: CimdCache = newCimdCache();

export interface CimdOptions {
  fetch: FetchLike;
  lookup?: LookupFn;
  clock: Clock;
  /** Where documents read stay for 24 h; a module-wide cache when omitted. */
  cache?: CimdCache;
  /**
   * `server.oauth.extra_redirects` (default: none). The redirect rule always applies: redirect URIs the document lists
   * outside it are dropped, and a document left with none is refused. Only the owner's extras need passing.
   */
  extra?: string[];
}

const refuse = (clientId: string, reason: string): OAuthError =>
  new OAuthError("invalid_client", `Client metadata document ${quote(clientId)} ${reason}`);

/** The draft's rules for a client_id URL: https, a path, no dot segments, no fragment, no userinfo. */
function cimdUrl(clientId: string): URL {
  const u = parseUri(clientId);
  if (!u) throw refuse(clientId, "is not a valid URL of at most 2000 characters.");
  if (u.protocol !== "https:") throw refuse(clientId, "must be an https URL.");
  if (u.username !== "" || u.password !== "" || clientId.includes("#")) throw refuse(clientId, "must not contain userinfo or a fragment.");
  if (u.pathname === "/" || u.pathname === "") throw refuse(clientId, "must have a path.");
  const rawPath = clientId.slice(clientId.indexOf("//") + 2).replace(/^[^/?]*/, "").split("?")[0]!;
  if (rawPath.split("/").some((seg) => /^(\.|%2e){1,2}$/i.test(seg))) throw refuse(clientId, "must not contain . or .. path segments.");
  return u;
}

/** Reads at most CIMD_MAX_BYTES; a longer body stops the read (the stream is cancelled) and refuses. */
async function readCapped(res: FetchResponse, clientId: string): Promise<Uint8Array> {
  const tooBig = (): OAuthError => refuse(clientId, `is larger than ${CIMD_MAX_BYTES / 1024} KB.`);
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > CIMD_MAX_BYTES) throw tooBig();
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > CIMD_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw tooBig();
      }
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.byteLength; }
    return out;
  }
  // No stream to read from: the whole body arrives at once, bounded by the timeout.
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > CIMD_MAX_BYTES) throw tooBig();
  return bytes;
}

function readDocument(clientId: string, bytes: Uint8Array, created: number): OAuthClient {
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw refuse(clientId, "is not valid JSON.");
  }
  if (!isRecord(doc)) throw refuse(clientId, "is not a JSON object.");
  if (doc.client_id !== clientId) throw refuse(clientId, "names a different client_id; it must equal the URL it is served from.");
  // The draft forbids shared secrets in a metadata document: such a client is not a public one.
  if (doc.client_secret !== undefined) throw refuse(clientId, "must not contain a client_secret.");
  if (typeof doc.token_endpoint_auth_method === "string" && doc.token_endpoint_auth_method.startsWith("client_secret")) {
    throw refuse(clientId, "must not use a client_secret auth method.");
  }
  const where = `Client metadata document ${quote(clientId)}: `;
  const redirect_uris = uriList(doc.redirect_uris, "invalid_client", where);
  const client_name = cleanName(doc.client_name, "invalid_client", where);
  const client: OAuthClient = { client_id: clientId, redirect_uris, kind: "cimd", created };
  if (client_name !== undefined) client.client_name = client_name;
  return client;
}

/**
 * Fetches and checks the metadata document a URL client_id points to, or returns it from a 24 h cache. Refused with
 * `OAuthError("invalid_client", reason)`: a client_id that is not an https URL with a path, a host that is or resolves
 * to a private address (checked before the request; see resolvesPrivate for the DNS rebinding caveat), any redirect,
 * a status other than 200, no full answer within 5 s, a body over 64 KB, a body that is not a JSON object, a document
 * whose client_id is not exactly this URL, bad redirect_uris / client_name (same caps as registration), or no listed
 * redirect URI that passes the redirect rule. The returned client lists only the redirect URIs that pass it (the cache
 * keeps the document's full list, so a change to the extras applies at once). Failures are not cached.
 */
export async function fetchCimd(clientId: string, o: CimdOptions): Promise<OAuthClient> {
  const cache = o.cache ?? sharedCache;
  const now = o.clock.now();
  let client: OAuthClient;
  const hit = cache.get(clientId);
  if (hit && now - hit.fetched < CIMD_CACHE_MS) {
    client = hit.client;
  } else {
    cache.delete(clientId);
    client = await fetchFresh(clientId, o, now);
    while (cache.size >= CIMD_CACHE_CAP) cache.delete(cache.keys().next().value!);
    cache.set(clientId, { client, fetched: now });
  }
  const extra = o.extra ?? [];
  const allowed = client.redirect_uris.filter((u) => redirectAllowed(u, extra));
  if (allowed.length === 0) {
    throw new OAuthError("invalid_client", refuse(clientId, "lists no redirect URI this hub allows. The owner can allow it now: on the admin page, Settings, Apps and PCs (/remote), then connect again.").message, { uris: client.redirect_uris, name: client.client_name });
  }
  return { ...client, redirect_uris: allowed };
}

async function fetchFresh(clientId: string, o: CimdOptions, now: number): Promise<OAuthClient> {
  const url = cimdUrl(clientId);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CIMD_TIMEOUT_MS);
  timer.unref?.();
  const timedOut = (): OAuthError => refuse(clientId, `gave no complete answer within ${CIMD_TIMEOUT_MS / 1000} s.`);
  const aborted = new Promise<never>((_, reject) => ctrl.signal.addEventListener("abort", () => reject(timedOut()), { once: true }));
  aborted.catch(() => undefined);
  try {
    // The deadline covers the name lookup, the request and the body.
    if (await Promise.race([resolvesPrivate(unbracket(url.hostname), o.lookup), aborted])) {
      throw refuse(clientId, "is on a private or unresolvable address; only public hosts are fetched.");
    }
    let res: FetchResponse;
    try {
      res = await Promise.race([
        o.fetch(url.href, { method: "GET", headers: { accept: "application/json" }, redirect: "manual", signal: ctrl.signal }),
        aborted,
      ]);
    } catch (e) {
      if (e instanceof OAuthError) throw e;
      throw refuse(clientId, `could not be fetched (${e instanceof Error ? e.name : "error"}).`);
    }
    if (res.status >= 300 && res.status < 400) throw refuse(clientId, `answered with a redirect (HTTP ${res.status}); redirects are not followed.`);
    if (res.status !== 200) throw refuse(clientId, `answered HTTP ${res.status}.`);
    let bytes: Uint8Array;
    try {
      bytes = await Promise.race([readCapped(res, clientId), aborted]);
    } catch (e) {
      if (e instanceof OAuthError) throw e;
      throw ctrl.signal.aborted ? timedOut() : refuse(clientId, `could not be read (${e instanceof Error ? e.name : "error"}).`);
    }
    return readDocument(clientId, bytes, now);
  } finally {
    clearTimeout(timer);
    ctrl.abort(); // drops a body left unread (a redirect or an error answer) with its connection; no-op after a full read
  }
}
