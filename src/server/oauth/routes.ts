// Hub mode OAuth endpoints (design 6.3): discovery documents, dynamic client registration, the consent page and its
// decision, the token endpoint and revocation. Sonbal is its own authorization server, on the same origin as /mcp.
//
// Every URL these routes print is built from server.public_url (the `base`), never from the request's Host header, so
// a request arriving through a tunnel, from the LAN or on loopback sees the same documents. Without public_url every
// route answers 404 "Set server.public_url first".
//
// Who may call what:
// - Discovery, /oauth/register, /oauth/token and /oauth/revoke are called by apps and their servers, with no Origin or
//   a foreign one; they need no session and answer browser preflights with `Access-Control-Allow-Origin: *` (they take
//   no cookies, so that exposes nothing).
// - /oauth/authorize is opened in the owner's browser: it needs the owner's sign-in (redirecting to /login and back),
//   and before any owner password exists it shows the setup-needed page. The validated request stays on the server
//   under a random id (10 minutes, single use); the consent page holds only that id and refuses to render in a frame.
// - /oauth/authorize/decision needs the owner's session, the hub's own Origin (checked by the admin server, like every
//   admin write) and a JSON body: the CSRF protection of design 6.4.
//
// Unauthenticated work is bounded in memory: registrations 30 per minute, CIMD document fetches 30 per minute (both a
// global token bucket answering 429 with Retry-After), and a CIMD URL that failed is not fetched again for 60 s.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { authorizeErrorPage, consentPage, setupNeededPage } from "../../admin/ui/doors.js";
import { langOf, type Lang } from "../../admin/pages.js";
import type { AuditInput, AuditLog } from "../../core/audit.js";
import type { Logger } from "../../core/log.js";
import type { LookupFn } from "../../core/netaddr.js";
import { SonbalError, type Clock, type FetchLike } from "../../core/types.js";
import { serverText, unencryptedBanner } from "../login-pages.js";
import { isHttps, loginPath, safeNext, type OwnerAccount } from "../owner.js";
import { OAuthError, fetchCimd, loopbackCallback, newCimdCache, redirectAllowed, validateRegistration } from "./clients.js";
import { scopeNote } from "./personal.js";
import { limitsFromBody, type ScopeKnown } from "./scope.js";
import { CIMD_CACHE_MS, clientLabel, type CodeRequest, type Grant, type OAuthClient, type OAuthStore } from "./store.js";
import { errorText, isRecord } from "../../core/util.js";

export const DECISION_PATH = "/oauth/authorize/decision";
/** Dynamic client registrations accepted per minute, for all callers together. */
export const REGISTER_PER_MIN = 30;
/** CIMD documents fetched per minute (cache hits do not count). */
export const CIMD_FETCHES_PER_MIN = 30;
/** How long a CIMD URL that failed is answered from memory with the same refusal. */
export const CIMD_FAIL_CACHE_MS = 60_000;
export const PUBLIC_URL_MISSING = "Set server.public_url first: OAuth names itself by that address (for example https://sonbal.example.com).";
const PENDING_TTL_MS = 10 * 60_000;
const PENDING_MAX = 100;
const CIMD_FAIL_MAX = 500;
const BODY_MAX = 16 * 1024;
const SCOPE_MAIN = "sonbal";
const SCOPES = new Set([SCOPE_MAIN, "offline_access"]);
/** An S256 challenge is 43 base64url characters; up to 128 is accepted as RFC 7636 allows for the verifier. */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** A client_id that names a client ID metadata document. */
const CIMD_ID = /^https:\/\//i;
const UNKNOWN_CLIENT = "Unknown client_id: the app is not registered here (connecting it again registers it).";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const PROTECTED_PATHS = new Set(["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]);
const AS_PATH = "/.well-known/oauth-authorization-server";
const CORS_PATHS = new Set([...PROTECTED_PATHS, AS_PATH, "/oauth/register", "/oauth/token", "/oauth/revoke"]);
const OWNER_SESSION = { client: "admin", id: "admin", route: "admin" } as const;
const APP_SESSION = { client: "oauth", id: "oauth", route: "remote" } as const;

export interface OAuthRouteOptions {
  /**
   * Undefined when the token store could not open (a locked vault): /oauth/* then answers 503 with `unavailable`, which
   * the public sees, so it must be a classified reason (unavailableReason), never a raw error message.
   */
  store?: OAuthStore;
  unavailable?: string;
  owner: OwnerAccount;
  /** The public base (origin form, see publicBase); undefined when server.public_url is not set. */
  base: () => string | undefined;
  /** server.oauth.extra_redirects, read on every use. */
  extraRedirects: () => string[];
  /** Told of the return addresses refused, for the owner to allow. */
  refused?: { note(uris: readonly string[], name?: unknown): void };
  /** The trade setting chat_approval at this moment; undefined when it cannot be read. Shown on the consent page. */
  chatApproval?: () => "any_session" | "local_only" | undefined;
  /** The hub's tools and connectors, which the rules of an app's limits are read against. */
  scopeKnown(): ScopeKnown;
  isOwner(req: IncomingMessage): boolean;
  /** For CIMD documents; it should keep the body stream so the 64 KB cap stops the read (globalFetch does). */
  fetch: FetchLike;
  lookup?: LookupFn;
  clock: Clock;
  audit: AuditLog;
  log?: Pick<Logger, "error" | "warn">;
}

/** Handles `/.well-known/*` and `/oauth/*` (true), or leaves the request alone (false). */
export type OAuthRoutes = (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>;

/**
 * What the OAuth endpoints may say in public about a token store that did not open: a class of cause, never the error's
 * own text (a file system error carries absolute paths, and with them the OS user name). The raw error goes to the log.
 */
export function unavailableReason(e: unknown): string {
  if (e instanceof SonbalError && e.cause === "vault_locked") return "the hub's vault is locked; the owner must unlock it on the hub";
  return "the token store failed to open; the owner can find the cause in the hub log";
}

export const isOAuthPath = (path: string): boolean => path.startsWith("/.well-known/") || path.startsWith("/oauth/");

interface Pending extends CodeRequest { state?: string; client_name?: string; expires: number }

class Refused extends Error {
  constructor(readonly status: number, readonly error: string, message: string, readonly headers: Record<string, string> = {}) { super(message); }
}

/** A global token bucket: `perMin` requests a minute, refilled continuously. */
export class Bucket {
  private tokens: number;
  private at: number;
  constructor(private readonly perMin: number, private readonly clock: Clock) {
    this.tokens = perMin;
    this.at = clock.now();
  }

  /** Takes one; the seconds to wait when none is left. */
  take(): number | undefined {
    const now = this.clock.now();
    this.tokens = Math.min(this.perMin, this.tokens + ((now - this.at) * this.perMin) / 60_000);
    this.at = now;
    if (this.tokens >= 1) { this.tokens -= 1; return undefined; }
    return Math.max(1, Math.ceil(((1 - this.tokens) * 60_000) / this.perMin / 1000));
  }
}

const s256 = (verifier: string): string => createHash("sha256").update(verifier, "ascii").digest("base64url");

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A loopback redirect reduced to what must match when the port is ignored; undefined for anything else. */
function loopbackKey(uri: string): string | undefined {
  if (!loopbackCallback(uri)) return undefined;
  const u = new URL(uri);
  return `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
}

/**
 * Whether `uri` is one of the client's registered redirect URIs: the same string, or for the loopback callback the same
 * scheme, host, path and query on any port (compared after parsing).
 */
export function registeredRedirect(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  const key = loopbackKey(uri);
  return key !== undefined && registered.some((r) => loopbackKey(r) === key);
}

/** The redirect URI with answer parameters added after its own query (redirect URIs carry no fragment). */
function withParams(uri: string, params: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.append(k, v);
  const sep = new URL(uri).search !== "" ? "&" : uri.endsWith("?") ? "" : "?";
  return `${uri}${sep}${q}`;
}

/** Every parameter at most once (RFC 6749 3.1, 3.2); the name of the first repeated one otherwise. */
function repeated(p: URLSearchParams): string | undefined {
  return [...new Set(p.keys())].find((k) => p.getAll(k).length > 1);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      if (tooBig) return;   // keep draining so the client can read the 413
      size += c.length;
      if (size > BODY_MAX) { tooBig = true; chunks.length = 0; reject(new Refused(413, "invalid_request", "The request body is too large.")); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (!tooBig) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

const contentType = (req: IncomingMessage): string => (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();

export function createOAuthRoutes(o: OAuthRouteOptions): OAuthRoutes {
  const store = o.store;
  const cimdCache = newCimdCache();
  const cimdFailed = new Map<string, { until: number; message: string }>();
  const registerBucket = new Bucket(REGISTER_PER_MIN, o.clock);
  const cimdBucket = new Bucket(CIMD_FETCHES_PER_MIN, o.clock);
  const pending = new Map<string, Pending>();
  const unavailable = `Sign-in for apps is unavailable: ${o.unavailable ?? "the token store did not open"}. `
    + "It works again once the vault opens and the daemon restarts.";

  async function record(tool: "oauth_grant" | "oauth_revoke", session: AuditInput["session"], ok: boolean, note: string): Promise<void> {
    try {
      await o.audit.write({ session, tool, effect: "admin", result: ok ? { ok: true } : { ok: false, error: note }, note });
    } catch (e) {
      o.log?.error(`audit write for ${tool} failed: ${errorText(e)}`);
    }
  }

  // A new owner password ends every connection: whoever had the old one may have connected an app.
  o.owner.onPasswordChange(() => {
    pending.clear();
    if (!store) return;
    const ended = store.revokeAll();
    void record("oauth_revoke", OWNER_SESSION, true,
      `every connected app must sign in again: the owner password was replaced (${ended.length} connection(s) ended${ended.length ? `: ${ended.map(clientLabel).join(", ")}` : ""})`);
  });

  // ---- responses ----

  function send(res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}): void {
    res.writeHead(status, {
      "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
      ...headers,
    });
    res.end(body);
  }
  const json = (res: ServerResponse, status: number, v: unknown, headers: Record<string, string> = {}): void =>
    send(res, status, "application/json", JSON.stringify(v), headers);
  const oauthError = (res: ServerResponse, status: number, error: string, description: string, headers: Record<string, string> = {}): void =>
    json(res, status, { error, error_description: description }, headers);
  /** HTML that refuses to render in a frame. */
  function page(res: ServerResponse, status: number, make: (nonce: string) => string, headers: Record<string, string> = {}): void {
    const nonce = randomBytes(16).toString("base64");
    send(res, status, "text/html", make(nonce), {
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      "x-frame-options": "DENY",
      ...headers,
    });
  }
  const redirect = (res: ServerResponse, location: string): void => send(res, 302, "text/plain", "", { location });

  // ---- discovery ----

  const protectedResource = (base: string) => ({
    resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: [SCOPE_MAIN], bearer_methods_supported: ["header"],
  });
  const authorizationServer = (base: string) => ({
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    client_id_metadata_document_supported: true,
    scopes_supported: [...SCOPES],
  });

  // ---- registration ----

  async function register(req: IncomingMessage, res: ServerResponse, s: OAuthStore): Promise<void> {
    const wait = registerBucket.take();
    if (wait !== undefined) {
      throw new Refused(429, "temporarily_unavailable", `Too many client registrations (at most ${REGISTER_PER_MIN} a minute); try again in ${wait} s.`,
        { "retry-after": String(wait) });
    }
    if (contentType(req) !== "application/json") throw new Refused(400, "invalid_client_metadata", "Send the registration as application/json.");
    let body: unknown;
    try { body = JSON.parse(await readBody(req)); } catch (e) {
      if (e instanceof Refused) throw e;
      throw new Refused(400, "invalid_client_metadata", "The registration body is not valid JSON.");
    }
    let v: { client_name?: string; redirect_uris: string[] };
    try { v = validateRegistration(body, o.extraRedirects()); } catch (e) {
      if (e instanceof OAuthError) { if (e.returns) o.refused?.note(e.returns.uris, e.returns.name); throw new Refused(400, e.code, e.message); }
      throw e;
    }
    const c = s.registerClient({ ...v, kind: "dcr" });
    json(res, 201, {
      client_id: c.client_id,
      client_id_issued_at: Math.floor(c.created / 1000),
      ...(c.client_name === undefined ? {} : { client_name: c.client_name }),
      redirect_uris: c.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  }

  // ---- authorization ----

  /** A CIMD client, from the 24 h cache or fetched (within the per-minute budget); refusals are kept for 60 s. */
  async function cimdClient(s: OAuthStore, id: string): Promise<OAuthClient> {
    const now = o.clock.now();
    for (const [k, v] of cimdFailed) if (v.until <= now) cimdFailed.delete(k);
    const failed = cimdFailed.get(id);
    if (failed) throw new OAuthError("invalid_client", failed.message);
    const hit = cimdCache.get(id);
    const cached = hit !== undefined && now - hit.fetched < CIMD_CACHE_MS;
    if (!cached) {
      const wait = cimdBucket.take();
      if (wait !== undefined) {
        throw new Refused(429, "temporarily_unavailable", `Too many client metadata documents fetched (at most ${CIMD_FETCHES_PER_MIN} a minute); try again in ${wait} s.`,
          { "retry-after": String(wait) });
      }
    }
    try {
      const c = await fetchCimd(id, { fetch: o.fetch, lookup: o.lookup, clock: o.clock, cache: cimdCache, extra: o.extraRedirects() });
      s.putCimdClient(c);
      return c;
    } catch (e) {
      // A refused return address is not kept as a failure: once the owner allows it, the next try works.
      if (e instanceof OAuthError && e.returns) o.refused?.note(e.returns.uris, e.returns.name);
      else if (e instanceof OAuthError && !cached) {
        while (cimdFailed.size >= CIMD_FAIL_MAX) cimdFailed.delete(cimdFailed.keys().next().value!);
        cimdFailed.set(id, { until: now + CIMD_FAIL_CACHE_MS, message: e.message });
      }
      throw e;
    }
  }

  async function authorize(req: IncomingMessage, res: ServerResponse, url: URL, base: string, lang: Lang): Promise<void> {
    const banner = isHttps(req, base) ? "" : unencryptedBanner(lang);
    const here = `${url.pathname}${url.search}`;
    const fail = (status: number, detail: string, headers: Record<string, string> = {}): void =>
      page(res, status, (n) => authorizeErrorPage(lang, n, detail, banner), headers);
    if (!o.owner.hasPassword()) {
      return page(res, 200, (n) => setupNeededPage(lang, n, { setupUrl: `/setup?next=${encodeURIComponent(safeNext(here))}` }));
    }
    // Nothing is checked or fetched before the owner signs in.
    if (!o.isOwner(req)) return redirect(res, loginPath(here));
    if (!store) return fail(503, unavailable);

    const p = url.searchParams;
    const dup = repeated(p);
    if (dup !== undefined) return fail(400, `The parameter ${dup} appears more than once.`);
    const client_id = p.get("client_id") ?? "";
    if (client_id === "") return fail(400, "The request has no client_id.");
    let client: OAuthClient | undefined;
    if (CIMD_ID.test(client_id)) {
      try { client = await cimdClient(store, client_id); } catch (e) {
        if (e instanceof Refused) return fail(e.status, e.message, e.headers);
        if (e instanceof OAuthError) return fail(400, e.message);
        throw e;
      }
    } else {
      client = store.client(client_id);
      if (!client) return fail(400, `Unknown client_id ${JSON.stringify(client_id.slice(0, 100))}: the app is not registered here (connecting it again registers it).`);
    }
    const redirect_uri = p.get("redirect_uri") ?? "";
    if (redirect_uri === "") return fail(400, "The request has no redirect_uri.");
    if (!redirectAllowed(redirect_uri, o.extraRedirects()) || !registeredRedirect(client.redirect_uris, redirect_uri)) {
      if (registeredRedirect(client.redirect_uris, redirect_uri)) o.refused?.note([redirect_uri], client.client_name);
      return fail(400, `The redirect URI ${JSON.stringify(redirect_uri.slice(0, 200))} is not one this client registered, or this hub does not allow it.`);
    }

    // From here on the app can be told: errors go back to its redirect URI with the state (RFC 6749 4.1.2.1).
    const state = p.get("state") ?? undefined;
    const back = (error: string, description: string): void => redirect(res, withParams(redirect_uri, { error, error_description: description, state }));
    if (p.get("response_type") !== "code") return back("unsupported_response_type", 'Only response_type "code" is supported.');
    if (p.get("code_challenge_method") !== "S256") return back("invalid_request", "PKCE is required: code_challenge_method must be S256.");
    const code_challenge = p.get("code_challenge") ?? "";
    if (!CHALLENGE_RE.test(code_challenge)) return back("invalid_request", "code_challenge must be 43 to 128 base64url characters.");
    const asked = (p.get("scope") ?? "").split(" ").filter(Boolean);
    const unknown = asked.find((x) => !SCOPES.has(x));
    if (unknown !== undefined) return back("invalid_scope", `Unknown scope ${JSON.stringify(unknown.slice(0, 50))}; this hub offers ${[...SCOPES].join(", ")}.`);
    // Every grant carries "sonbal" (the scope /mcp needs); "offline_access" is kept when asked for.
    const scope = [...new Set([SCOPE_MAIN, ...asked])].join(" ");
    const resource = `${base}/mcp`;
    const askedResource = p.get("resource");
    if (askedResource !== null && askedResource !== resource) return back("invalid_target", `The only resource here is ${resource}.`);

    const now = o.clock.now();
    for (const [k, v] of pending) if (v.expires <= now) pending.delete(k);
    while (pending.size >= PENDING_MAX) pending.delete(pending.keys().next().value!);
    const request = randomBytes(32).toString("base64url");
    pending.set(request, {
      client_id, redirect_uri, code_challenge, scope, resource, expires: now + PENDING_TTL_MS,
      ...(state === undefined ? {} : { state }), ...(client.client_name === undefined ? {} : { client_name: client.client_name }),
    });
    const target = new URL(redirect_uri);
    const chatApproval = o.chatApproval?.();
    const kept = store.keptLimits(client);
    page(res, 200, (n) => consentPage(lang, n, {
      request, client_id, scope, redirect_host: target.host, loopback: LOOPBACK_HOSTS.has(target.hostname), banner,
      ...(chatApproval === undefined ? {} : { chat_approval: chatApproval }), ...(kept === undefined ? {} : { limits: kept }),
      ...(client!.client_name === undefined ? {} : { client_name: client!.client_name }),
    }));
  }

  async function decision(req: IncomingMessage, res: ServerResponse, lang: Lang): Promise<void> {
    if (req.method !== "POST") throw new Refused(405, "invalid_request", "Use POST.", { allow: "POST" });
    if (!o.isOwner(req)) throw new Refused(401, "access_denied", serverText(lang).notSignedIn);
    if (contentType(req) !== "application/json") throw new Refused(415, "invalid_request", "Send application/json.");
    let body: unknown;
    try { body = JSON.parse(await readBody(req)); } catch (e) {
      if (e instanceof Refused) throw e;
      throw new Refused(400, "invalid_request", "The request body is not valid JSON.");
    }
    const id = isRecord(body) ? body.request : undefined;
    const choice = isRecord(body) ? body.decision : undefined;
    if (typeof id !== "string" || (choice !== "approve" && choice !== "deny")) {
      throw new Refused(400, "invalid_request", 'The body must be {"request": "<id>", "decision": "approve" | "deny"}.');
    }
    const r = pending.get(id);
    // A rule that cannot be read is said on the page, and the request stays to be answered.
    const read = choice === "approve" ? limitsFromBody(body as Record<string, unknown>, o.scopeKnown()) : undefined;
    if (r && r.expires > o.clock.now() && read && !read.ok) throw new Refused(400, "invalid_request", `${read.message} Nothing was approved yet.`);
    pending.delete(id);
    if (!r || r.expires <= o.clock.now()) {
      throw new Refused(400, "invalid_request", "This connection request expired or was already answered. Start the connection again from the app.");
    }
    if (!store) throw new Refused(503, "temporarily_unavailable", unavailable);
    const who = clientLabel(r);
    const host = new URL(r.redirect_uri).host;
    if (choice === "deny") {
      await record("oauth_grant", OWNER_SESSION, false, `owner denied ${who} (answer to ${host})`);
      return json(res, 200, { ok: true, next: withParams(r.redirect_uri, { error: "access_denied", error_description: "The owner denied the request.", state: r.state }) });
    }
    // A page that says nothing of limits does not widen what the owner chose before.
    const limits = read?.ok && read.limits !== undefined ? read.limits : store.keptLimits(r) ?? null;
    store.keepLimits(r, limits);
    const code = store.newCode({ ...(limits === null ? {} : { limits }), client_id: r.client_id, redirect_uri: r.redirect_uri, code_challenge: r.code_challenge, scope: r.scope, resource: r.resource });
    await record("oauth_grant", OWNER_SESSION, true, `owner approved ${who} (answer to ${host}, scope ${r.scope}${limits === null ? "" : scopeNote(limits)})`);
    json(res, 200, { ok: true, next: withParams(r.redirect_uri, { code, state: r.state }) });
  }

  // ---- token and revocation ----

  /** The form body of a token or revocation request, every parameter at most once. */
  async function form(req: IncomingMessage): Promise<URLSearchParams> {
    if (req.method !== "POST") throw new Refused(405, "invalid_request", "Use POST.", { allow: "POST" });
    if (contentType(req) !== "application/x-www-form-urlencoded") throw new Refused(415, "invalid_request", "Send application/x-www-form-urlencoded.");
    const p = new URLSearchParams(await readBody(req));
    const dup = repeated(p);
    if (dup !== undefined) throw new Refused(400, "invalid_request", `The parameter ${dup} appears more than once.`);
    return p;
  }

  /**
   * The client_id from HTTP Basic (client_secret_basic) or the body; a secret, sent either way, is ignored (every client
   * here is public). Both present and different, or a malformed Basic header, is invalid_client.
   */
  function clientIdOf(req: IncomingMessage, p: URLSearchParams): string | undefined {
    const fromBody = p.get("client_id") ?? undefined;
    const auth = req.headers.authorization;
    if (auth === undefined) return fromBody;
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(auth);
    const decoded = m ? Buffer.from(m[1]!, "base64").toString("utf8") : "";
    const i = decoded.indexOf(":");
    let id: string;
    try { id = decodeURIComponent((i < 0 ? decoded : decoded.slice(0, i)).replace(/\+/g, " ")); } catch { id = ""; }
    if (id === "") throw new Refused(401, "invalid_client", "The Authorization header is not a valid Basic client authentication.", { "www-authenticate": 'Basic realm="oauth"' });
    if (fromBody !== undefined && fromBody !== id) {
      throw new Refused(401, "invalid_client", "The client_id in the body differs from the one in the Authorization header.", { "www-authenticate": 'Basic realm="oauth"' });
    }
    return id;
  }

  async function token(req: IncomingMessage, res: ServerResponse, base: string, s: OAuthStore): Promise<void> {
    const p = await form(req);
    const client_id = clientIdOf(req, p);
    if (client_id === undefined) throw new Refused(401, "invalid_client", "The request names no client_id.");
    const grantType = p.get("grant_type");
    const sendTokens = (pair: object): void => json(res, 200, pair, { pragma: "no-cache" });

    if (grantType === "authorization_code") {
      // A CIMD client is in the store from its authorization (the copy is renewed there; a code lives 60 s).
      const client = s.client(client_id);
      if (!client) throw new Refused(401, "invalid_client", UNKNOWN_CLIENT);
      const code = p.get("code");
      const redirect_uri = p.get("redirect_uri");
      const verifier = p.get("code_verifier");
      if (!code || !redirect_uri || !verifier) throw new Refused(400, "invalid_request", "code, redirect_uri and code_verifier are required.");
      if (!VERIFIER_RE.test(verifier)) throw new Refused(400, "invalid_request", "code_verifier must be 43 to 128 characters of A-Z a-z 0-9 - . _ ~.");
      const resource = p.get("resource");
      if (resource !== null && resource !== `${base}/mcp`) throw new Refused(400, "invalid_target", `The only resource here is ${base}/mcp.`);
      const c = s.takeCode(code);   // used up whatever happens next
      const invalid = (why: string): Refused => new Refused(400, "invalid_grant", why);
      if (!c) throw invalid("The authorization code is unknown, expired or already used.");
      if (c.client_id !== client_id) throw invalid("The authorization code was issued to another client.");
      if (c.redirect_uri !== redirect_uri || !registeredRedirect(client.redirect_uris, redirect_uri)) {
        throw invalid("redirect_uri differs from the one in the authorization request.");
      }
      if (!sameString(s256(verifier), c.code_challenge)) throw invalid("The PKCE code_verifier does not match the code_challenge.");
      const pair = s.issue(client_id, c.scope, undefined, c.limits);
      await record("oauth_grant", APP_SESSION, true, `connected ${clientLabel(client)}: tokens issued (scope ${pair.scope})`);
      return sendTokens(pair);
    }
    // A refresh needs no client record: the grant is bound to its client_id, and a CIMD client's cached document may be
    // days old (the connection must not end with the 24 h document cache).
    if (grantType === "refresh_token") {
      const refresh = p.get("refresh_token");
      if (!refresh) throw new Refused(400, "invalid_request", "refresh_token is required.");
      const asked = (p.get("scope") ?? "").split(" ").filter(Boolean);
      if (asked.some((x) => !SCOPES.has(x))) throw new Refused(400, "invalid_scope", `This hub offers ${[...SCOPES].join(", ")}.`);
      let reused: Grant | undefined;
      const pair = s.refresh(refresh, client_id, (g) => { reused = g; });
      // The store logged the reuse; it is recorded here too. The app hears only invalid_grant.
      if (reused) await record("oauth_revoke", APP_SESSION, true, `refresh token reuse detected: connection ended for ${clientLabel(reused)}`);
      if (pair === "invalid_grant") throw new Refused(400, "invalid_grant", "The refresh token is unknown, expired, already used or issued to another client.");
      return sendTokens(pair);
    }
    if (grantType === null) throw new Refused(400, "invalid_request", "grant_type is required.");
    throw new Refused(400, "unsupported_grant_type", "Supported grant types: authorization_code, refresh_token.");
  }

  /** RFC 7009: 200 whether or not the token was known; a token another client holds is left alone. */
  async function revoke(req: IncomingMessage, res: ServerResponse, s: OAuthStore): Promise<void> {
    const p = await form(req);
    const value = p.get("token");
    if (!value) throw new Refused(400, "invalid_request", "token is required.");
    const client_id = clientIdOf(req, p);
    const g = s.grantFor(value);
    if (g && (client_id === undefined || g.client_id === client_id)) {
      s.revokeGrant(g.id);
      await record("oauth_revoke", APP_SESSION, true, `disconnected ${clientLabel(g)}: the app revoked its tokens`);
    }
    json(res, 200, {});
  }

  // ---- dispatch ----

  return async (req, res, path) => {
    if (!isOAuthPath(path)) return false;
    const method = req.method ?? "GET";
    const cors = CORS_PATHS.has(path);
    const corsHeaders: Record<string, string> = cors ? { "access-control-allow-origin": "*" } : {};
    if (method === "OPTIONS" && cors) {
      res.writeHead(204, {
        ...corsHeaders, "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-max-age": "86400",
      });
      res.end();
      return true;
    }
    const base = o.base();
    if (base === undefined) {
      oauthError(res, 404, "not_found", PUBLIC_URL_MISSING, corsHeaders);
      return true;
    }
    const lang = langOf(req.headers["accept-language"]);
    const url = new URL(req.url ?? "/", base);
    try {
      if (PROTECTED_PATHS.has(path) || path === AS_PATH) {
        if (method !== "GET" && method !== "HEAD") throw new Refused(405, "invalid_request", "Use GET.", { allow: "GET" });
        json(res, 200, path === AS_PATH ? authorizationServer(base) : protectedResource(base), { ...corsHeaders, "cache-control": "max-age=300" });
        return true;
      }
      if (path === "/oauth/authorize") {
        if (method !== "GET") throw new Refused(405, "invalid_request", "Use GET.", { allow: "GET" });
        await authorize(req, res, url, base, lang);
        return true;
      }
      if (path === DECISION_PATH) {
        await decision(req, res, lang);
        return true;
      }
      const handlers: Record<string, (s: OAuthStore) => Promise<void>> = {
        "/oauth/register": (s) => { if (method !== "POST") throw new Refused(405, "invalid_request", "Use POST.", { allow: "POST" }); return register(req, res, s); },
        "/oauth/token": (s) => token(req, res, base, s),
        "/oauth/revoke": (s) => revoke(req, res, s),
      };
      const h = handlers[path];
      if (!h) throw new Refused(404, "not_found", "Not found.");
      if (!store) throw new Refused(503, "temporarily_unavailable", unavailable);
      await h(store);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return true; }
      if (e instanceof Refused) {
        oauthError(res, e.status, e.error, e.message, { ...corsHeaders, ...e.headers });
      } else {
        o.log?.error(`OAuth request ${path} failed: ${errorText(e)}`);
        oauthError(res, 500, "server_error", "Internal error.", corsHeaders);
      }
    }
    return true;
  };
}
