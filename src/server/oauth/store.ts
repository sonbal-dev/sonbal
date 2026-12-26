// Hub mode OAuth state (design 6.3): registered clients, authorization codes, and the grants whose tokens guard /mcp.
//
// Token and code values are 32 random bytes (base64url). Only HMAC-SHA256 hashes of them are kept, keyed by a 32-byte
// random key in the vault (`_internal.server` / `token_key`). Every value handed out is registered with the redactor
// while it can still be used, and unregistered once it cannot (rotated out, revoked, expired, a code used or dropped), so
// the redactor does not grow with every hourly refresh. Codes live in memory only (60 s, single use). Clients and grants are written to state/server/clients.json
// and state/server/grants.json (temp file + rename, mode 0600). grants.json also records an id of the key its hashes
// were made with, so after a vault reset the stale grants are dropped instead of listed as if they still worked.
//
// A grant is one connection the owner approved. It holds the hashes of its current access token and current refresh
// token, and of the last 10 refresh tokens it rotated out: one of those presented again means a copy of the token is in
// someone else's hands, so the whole grant ends (theft detection). One exception keeps a lost token response from
// disconnecting the owner: the immediately previous refresh token, from the same client within 60 s of its rotation,
// refreshes normally (and rotates again).
//
// access() runs on every MCP request, so it does not write: it moves the grant's last_used in memory, and that reaches
// the disk with the next write, at most 60 s later on a later access(), or on flush(). A crash can lose up to a minute
// of last_used, nothing else.
import type { TokenLimits } from "./scope.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../../core/paths.js";
import type { Redactor } from "../../core/redact.js";
import type { Clock } from "../../core/types.js";
import type { Vault } from "../../core/vault.js";
import { writeDurable } from "../../core/durable.js";
import { errorText, isRecord } from "../../core/util.js";

export const CODE_TTL_MS = 60_000;
export const DCR_CLIENT_CAP = 200;
export const CIMD_CACHE_MS = 24 * 3_600_000;
const CIMD_CACHE_CAP = 200;
const MAX_PENDING_CODES = 1000;
const OLD_REFRESH_KEPT = 10;
const LAST_USED_WRITE_MS = 60_000;
export const REFRESH_GRACE_MS = 60_000;
const KEY_NS = "_internal.server";
const KEY_NAME = "token_key";
const KEY_BYTES = 32;
const VALUE_BYTES = 32;
/** What a value from randomBytes(32).toString("base64url") looks like; anything else is refused before hashing. */
const VALUE_RE = /^[A-Za-z0-9_-]{43}$/;

export interface OAuthClient { client_id: string; client_name?: string; redirect_uris: string[]; kind: "dcr" | "cimd"; created: number; last_used?: number }
/**
 * A connection. `personal` marks a personal token: one access token the owner issued by hand for an app that cannot
 * sign in with OAuth (client_id "personal", no refresh token); `expires` is when it stops working.
 */
/** `limits`: what the connection may use (designs 2026-12-20-token-scope, 2026-12-26-app-limits); none means no limit. */
export interface Grant { id: string; client_id: string; client_name?: string; scope: string; created: number; last_used: number; personal?: true; expires?: number; limits?: TokenLimits }
/** The client_id every personal token carries. */
export const PERSONAL_CLIENT = "personal";
/** How long a personal token may be issued for, in days. */
export const PERSONAL_DAYS = { min: 1, max: 3650, default: 365 } as const;
const PERSONAL_NAME_MAX = 60;
/** How a connected app is named in audit records, the admin page and `server tokens`: "<name> (<client_id>)". */
export const clientLabel = (c: { client_id: string; client_name?: string }): string => `${c.client_name ?? "unnamed client"} (${c.client_id})`;
export interface TokenPair { access_token: string; refresh_token: string; token_type: "Bearer"; expires_in: number; scope: string }
export interface CodeRequest { client_id: string; redirect_uri: string; code_challenge: string; scope: string; resource: string; /** What the owner chose on the approval page; none is everything. */ limits?: TokenLimits }

interface HashedToken { hash: string; expires: number }
/** `prev_refresh` is the refresh token rotated out last and when, for the 60 s grace; it is also in `old_refresh`. */
interface StoredGrant extends Grant {
  access: HashedToken;
  refresh: HashedToken;
  old_refresh: string[];
  prev_refresh?: { hash: string; rotated_at: number };
}
/** `fetched` is when a CIMD document was last read; the cache entry ends 24 h after it. */
interface StoredClient extends OAuthClient { fetched?: number }
/** What the owner chose for an app, kept apart from its connection: signing in again makes a new one (design 2026-12-26-app-limits). */
interface AppLimits { client_id: string; client_name?: string; limits: TokenLimits }
const APP_LIMITS_MAX = 100;
type TokenKind = "access" | "refresh" | "old_refresh";

/**
 * Loads the server's token key from the vault (creating it when missing or malformed) and registers it with the
 * redactor. Shared by every hub store that keeps token hashes (OAuth grants, attached PCs).
 */
export async function loadTokenKey(vault: Vault, redactor: Redactor, warn: (message: string) => void = () => {}): Promise<Buffer> {
  let key: Buffer | undefined;
  const stored = vault.kvGet(KEY_NS, KEY_NAME)?.value;
  if (stored !== undefined) {
    key = Buffer.from(stored, "base64");
    if (key.length !== KEY_BYTES) {
      warn(`The OAuth token key in the vault is not ${KEY_BYTES} bytes; a new key replaces it; connected apps must sign in again and attached PCs must pair again`);
      key = undefined;
    }
  }
  if (!key) {
    key = randomBytes(KEY_BYTES);
    await vault.kvSet(KEY_NS, KEY_NAME, key.toString("base64"));
  }
  redactor.register(key.toString("base64"));
  return key;
}

/** HMAC-SHA256 of a token value under the server's token key, as lowercase hex. */
export function hashToken(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value, "utf8").digest("hex");
}

const newValue = (): string => randomBytes(VALUE_BYTES).toString("base64url");
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown): boolean => v === undefined || isStr(v);
const isHash = (v: unknown): v is string => isStr(v) && /^[0-9a-f]{64}$/.test(v);
const isHashed = (v: unknown): v is HashedToken => isRecord(v) && isHash(v.hash) && isNum(v.expires);

function asClient(v: unknown): StoredClient | undefined {
  if (!isRecord(v) || !isStr(v.client_id) || !optStr(v.client_name) || !isNum(v.created)) return undefined;
  if (v.kind !== "dcr" && v.kind !== "cimd") return undefined;
  if (!Array.isArray(v.redirect_uris) || !v.redirect_uris.every(isStr)) return undefined;
  if (v.last_used !== undefined && !isNum(v.last_used)) return undefined;
  if (v.fetched !== undefined && !isNum(v.fetched)) return undefined;
  return v as unknown as StoredClient;
}

const isLimits = (v: unknown): v is TokenLimits => isRecord(v) && Array.isArray(v.allow) && v.allow.every(isStr)
  && (v.deny === undefined || (Array.isArray(v.deny) && v.deny.every(isStr)))
  && (v.per_minute === undefined || (isNum(v.per_minute) && Number.isInteger(v.per_minute) && v.per_minute > 0));

function asGrant(v: unknown): StoredGrant | undefined {
  if (!isRecord(v) || !isStr(v.id) || !isStr(v.client_id) || !optStr(v.client_name) || !isStr(v.scope)) return undefined;
  if (!isNum(v.created) || !isNum(v.last_used) || !isHashed(v.access) || !isHashed(v.refresh)) return undefined;
  if (!Array.isArray(v.old_refresh) || !v.old_refresh.every(isHash)) return undefined;
  if (v.prev_refresh !== undefined && !(isRecord(v.prev_refresh) && isHash(v.prev_refresh.hash) && isNum(v.prev_refresh.rotated_at))) return undefined;
  if (v.personal !== undefined && v.personal !== true) return undefined;
  if (v.expires !== undefined) return undefined;
  if (v.limits !== undefined && !isLimits(v.limits)) return undefined;
  return v as unknown as StoredGrant;
}

const sameApp = (a: { client_id: string; client_name?: string }, b: { client_id: string; client_name?: string }): boolean =>
  a.client_id === b.client_id || (a.client_name !== undefined && a.client_name === b.client_name);

/** A grant without any hash material. */
function publicGrant(g: StoredGrant): Grant {
  return {
    id: g.id,
    client_id: g.client_id,
    ...(g.client_name === undefined ? {} : { client_name: g.client_name }),
    scope: g.scope,
    created: g.created,
    last_used: g.last_used,
    ...(g.personal ? { personal: true as const, expires: g.access.expires } : {}),
    ...(g.limits ? { limits: { allow: [...g.limits.allow], ...(g.limits.deny ? { deny: [...g.limits.deny] } : {}), ...(g.limits.per_minute !== undefined ? { per_minute: g.limits.per_minute } : {}) } } : {}),
  };
}

function publicClient(c: StoredClient): OAuthClient {
  const { fetched: _fetched, ...rest } = c;
  return { ...rest, redirect_uris: [...rest.redirect_uris] };
}

export class OAuthStore {
  private readonly dir: string;
  private readonly clientsFile: string;
  private readonly grantsFile: string;
  private readonly limitsFile: string;
  /** Oldest first. */
  private appLimits: AppLimits[] = [];
  private readonly clients = new Map<string, StoredClient>();
  private readonly grantMap = new Map<string, StoredGrant>();
  /** Token hash -> the grant it belongs to, rebuilt after every change to the grants. */
  private index = new Map<string, { grant: string; kind: TokenKind }>();
  /** Code hash -> request; insertion order is age order. The value is kept only to unregister it from the redactor. */
  private readonly codes = new Map<string, { req: CodeRequest; expires: number; value: string }>();
  /** Hash -> value of live tokens this process registered with the redactor (issued, or presented after a restart). */
  private readonly tokenValues = new Map<string, string>();
  private lastUsedDirty = false;
  private grantsSavedAt: number;

  private constructor(
    p: Paths,
    private readonly key: Buffer,
    private readonly redactor: Redactor,
    private readonly clock: Clock,
    private readonly ttl: { access_s: number; refresh_days: number },
    private readonly warn: (message: string) => void,
  ) {
    this.dir = join(p.state, "server");
    this.clientsFile = join(this.dir, "clients.json");
    this.grantsFile = join(this.dir, "grants.json");
    this.limitsFile = join(this.dir, "app-limits.json");
    this.grantsSavedAt = clock.now();
  }

  /**
   * Opens the store, creating the token key in the vault on first use. A locked vault cannot give or keep the key, so
   * opening then fails with the vault's `vault_locked` error rather than inventing a key that would not survive.
   */
  static async open(
    p: Paths,
    vault: Vault,
    redactor: Redactor,
    clock: Clock,
    ttl: { access_s: number; refresh_days: number },
    warn: (message: string) => void = () => {},
  ): Promise<OAuthStore> {
    const say = (m: string): void => { try { warn(m); } catch { /* a broken log never breaks the store */ } };
    const key = await loadTokenKey(vault, redactor, say);
    const s = new OAuthStore(p, key, redactor, clock, ttl, say);
    s.load();
    return s;
  }

  // ---- clients ----

  /** Registers a DCR client (always kind "dcr"). The 201st one evicts the oldest that has no grant. */
  registerClient(c: Omit<OAuthClient, "client_id" | "created">): OAuthClient {
    const now = this.clock.now();
    let client_id: string;
    do client_id = randomBytes(16).toString("base64url"); while (this.clients.has(client_id));
    const dcr = [...this.clients.values()].filter((x) => x.kind === "dcr");
    let grantsChanged = false;
    if (dcr.length >= DCR_CLIENT_CAP) grantsChanged = this.evict(dcr, dcr.length - DCR_CLIENT_CAP + 1);
    const client: StoredClient = {
      client_id,
      ...(c.client_name === undefined ? {} : { client_name: c.client_name }),
      redirect_uris: [...c.redirect_uris],
      kind: "dcr",
      created: now,
    };
    this.clients.set(client_id, client);
    if (grantsChanged) this.saveGrants();
    this.saveClients();
    return publicClient(client);
  }

  /** A registered client, or a cached CIMD client fetched less than 24 h ago. */
  client(id: string): OAuthClient | undefined {
    const c = this.clients.get(id);
    if (!c || this.cimdStale(c, this.clock.now())) return undefined;
    return publicClient(c);
  }

  /** Caches a client read from its CIMD document (kept 24 h from now; does not count toward the DCR cap). */
  putCimdClient(c: OAuthClient): void {
    const now = this.clock.now();
    for (const x of [...this.clients.values()]) if (this.cimdStale(x, now) && x.client_id !== c.client_id) this.clients.delete(x.client_id);
    const previous = this.clients.get(c.client_id);
    if (previous?.kind === "dcr") throw new Error(`client_id ${c.client_id} is already a registered client`);
    let grantsChanged = false;
    const cached = [...this.clients.values()].filter((x) => x.kind === "cimd" && x.client_id !== c.client_id);
    if (!previous && cached.length >= CIMD_CACHE_CAP) grantsChanged = this.evict(cached, cached.length - CIMD_CACHE_CAP + 1);
    this.clients.set(c.client_id, {
      ...c,
      redirect_uris: [...c.redirect_uris],
      kind: "cimd",
      ...(previous?.last_used === undefined ? {} : { last_used: previous.last_used }),
      fetched: now,
    });
    if (grantsChanged) this.saveGrants();
    this.saveClients();
  }

  private cimdStale(c: StoredClient, now: number): boolean {
    return c.kind === "cimd" && now - (c.fetched ?? c.created) >= CIMD_CACHE_MS;
  }

  /**
   * Removes `count` of `pool`: first the oldest without a grant, then the least recently used (their grants end too).
   * Returns whether any grant ended.
   */
  private evict(pool: StoredClient[], count: number): boolean {
    const granted = new Set([...this.grantMap.values()].map((g) => g.client_id));
    const age = (c: StoredClient): number => c.last_used ?? c.created;
    const order = [
      ...pool.filter((c) => !granted.has(c.client_id)).sort((a, b) => a.created - b.created),
      ...pool.filter((c) => granted.has(c.client_id)).sort((a, b) => age(a) - age(b)),
    ];
    let grantsChanged = false;
    for (const c of order.slice(0, count)) {
      this.clients.delete(c.client_id);
      for (const g of [...this.grantMap.values()]) if (g.client_id === c.client_id) { this.grantMap.delete(g.id); grantsChanged = true; }
    }
    if (grantsChanged) this.reindex();
    return grantsChanged;
  }

  // ---- codes ----

  /** A new authorization code for an approved request: 60 s, single use, memory only. */
  newCode(r: CodeRequest): string {
    const now = this.clock.now();
    this.pruneCodes(now);
    while (this.codes.size >= MAX_PENDING_CODES) this.dropCode(this.codes.keys().next().value!);
    const code = newValue();
    this.redactor.register(code);
    this.codes.set(this.hash(code), { req: { ...r }, expires: now + CODE_TTL_MS, value: code });
    return code;
  }

  /** Takes a code out (it never works again, whatever the outcome); an unknown or expired code gives undefined. */
  takeCode(code: string): (CodeRequest & { expires: number }) | undefined {
    const now = this.clock.now();
    this.pruneCodes(now);
    if (!VALUE_RE.test(code)) return undefined;
    const h = this.hash(code);
    const e = this.codes.get(h);
    if (!e) return undefined;
    this.dropCode(h);
    if (e.expires <= now) return undefined;
    return { ...e.req, expires: e.expires };
  }

  private pruneCodes(now: number): void {
    for (const [h, e] of this.codes) if (e.expires <= now) this.dropCode(h);
  }

  private dropCode(h: string): void {
    const e = this.codes.get(h);
    if (!e) return;
    this.codes.delete(h);
    this.redactor.unregister(e.value);
  }

  // ---- tokens ----

  /**
   * A new token pair. Without `grantId` it starts a new grant; with one it replaces that grant's tokens (the old
   * refresh token joins the rotated-out list, the old access token stops working) and the grant keeps its own client
   * and scope. `limits` is what a new grant may use; a renewed one keeps its own.
   */
  issue(client_id: string, scope: string, grantId?: string, limits?: TokenLimits): TokenPair {
    const now = this.clock.now();
    const access_token = newValue();
    const refresh_token = newValue();
    const access = { hash: this.remember(access_token), expires: now + this.ttl.access_s * 1000 };
    const refresh = { hash: this.remember(refresh_token), expires: now + this.ttl.refresh_days * 86_400_000 };
    let g: StoredGrant;
    if (grantId !== undefined) {
      const old = this.grantMap.get(grantId);
      if (!old) throw new Error(`Unknown grant ${grantId}`);
      g = {
        ...old,
        last_used: now,
        access,
        refresh,
        old_refresh: [...old.old_refresh, old.refresh.hash].slice(-OLD_REFRESH_KEPT),
        prev_refresh: { hash: old.refresh.hash, rotated_at: now },
      };
    } else {
      let id: string;
      do id = randomBytes(12).toString("base64url"); while (this.grantMap.has(id));
      const name = this.clients.get(client_id)?.client_name;
      g = { id, client_id, ...(name === undefined ? {} : { client_name: name }), scope, created: now, last_used: now, access, refresh, old_refresh: [], ...(limits ? { limits } : {}) };
    }
    this.grantMap.set(g.id, g);
    this.reindex();
    this.saveGrants();
    const client = this.clients.get(client_id);
    if (client) { client.last_used = now; this.saveClients(); }
    return { access_token, refresh_token, token_type: "Bearer", expires_in: this.ttl.access_s, scope: g.scope };
  }

  /**
   * Issues a personal token named `name` (trimmed, 1-60 characters) for `days` whole days (1-3650): one access token
   * and no refresh token, for an app that calls /mcp with a fixed bearer token. It is a grant like any other: listed,
   * ended by revokeGrant, refused once it expires. Throws on a bad name or number of days; nothing is stored then.
   */
  issuePersonal(name: string, days: number, limits?: TokenLimits): { token: string; grant: Grant } {
    const label = typeof name === "string" ? name.trim() : "";
    if (label.length === 0 || label.length > PERSONAL_NAME_MAX) throw new Error(`A personal token needs a name of 1-${PERSONAL_NAME_MAX} characters.`);
    if (!Number.isInteger(days) || days < PERSONAL_DAYS.min || days > PERSONAL_DAYS.max) {
      throw new Error(`A personal token lasts ${PERSONAL_DAYS.min}-${PERSONAL_DAYS.max} whole days.`);
    }
    const now = this.clock.now();
    const expires = now + days * 86_400_000;
    const token = newValue();
    let id: string;
    do id = randomBytes(12).toString("base64url"); while (this.grantMap.has(id));
    // The refresh slot holds the hash of a value nobody is given, so the grant has the same shape as an OAuth one.
    const g: StoredGrant = {
      id, client_id: PERSONAL_CLIENT, client_name: label, scope: "sonbal", created: now, last_used: now, personal: true,
      access: { hash: this.remember(token), expires },
      refresh: { hash: this.hash(newValue()), expires },
      old_refresh: [],
      ...(limits ? { limits } : {}),
    };
    this.grantMap.set(id, g);
    this.reindex();
    this.saveGrants();
    return { token, grant: publicGrant(g) };
  }

  /**
   * Changes a personal token: `name` renames it, `days` sets a new expiry counted from now. The token value stays, so
   * the app keeps working. Throws for an unknown id, an OAuth grant, nothing to change, or a bad name or days.
   */
  editPersonal(id: string, change: { name?: string; days?: number; limits?: TokenLimits | null }): Grant {
    const g = this.grantMap.get(id);
    if (!g || !g.personal || this.grantExpired(g, this.clock.now())) throw new Error(`No personal token has the id ${JSON.stringify(String(id).slice(0, 100))}.`);
    if (change.name === undefined && change.days === undefined && change.limits === undefined) throw new Error("Give a new name, days or scope; nothing was changed.");
    const label = change.name === undefined ? undefined : String(change.name).trim();
    if (label !== undefined && (label.length === 0 || label.length > PERSONAL_NAME_MAX)) throw new Error(`A personal token needs a name of 1-${PERSONAL_NAME_MAX} characters.`);
    const d = change.days;
    if (d !== undefined && (!Number.isInteger(d) || d < PERSONAL_DAYS.min || d > PERSONAL_DAYS.max)) {
      throw new Error(`A personal token lasts ${PERSONAL_DAYS.min}-${PERSONAL_DAYS.max} whole days.`);
    }
    const next: StoredGrant = { ...g, ...(label === undefined ? {} : { client_name: label }) };
    // null clears the scope (the token is unrestricted again); a value replaces it.
    if (change.limits === null) delete next.limits;
    else if (change.limits !== undefined) next.limits = change.limits;
    if (d !== undefined) {
      const expires = this.clock.now() + d * 86_400_000;
      next.access = { ...g.access, expires };
      next.refresh = { ...g.refresh, expires };
    }
    this.grantMap.set(id, next);
    try { this.saveGrants(); } catch (e) { this.grantMap.set(id, g); throw e; }
    return publicGrant(next);
  }

  /**
   * Sets what an app that signed in may use (null: everything), from its next call on, and keeps it for when the app
   * signs in again. Throws for an unknown id or a personal token; nothing changes when it cannot be saved.
   */
  setLimits(id: string, limits: TokenLimits | null): Grant {
    const g = this.grantMap.get(id);
    if (!g || g.personal || this.grantExpired(g, this.clock.now())) throw new Error(`No connected app has the id ${JSON.stringify(String(id).slice(0, 100))}.`);
    const next: StoredGrant = { ...g };
    if (limits === null) delete next.limits; else next.limits = limits;
    this.grantMap.set(id, next);
    try { this.saveGrants(); } catch (e) { this.grantMap.set(id, g); throw e; }
    this.keepLimits(g, limits);
    return publicGrant(next);
  }

  /** Remembers the owner's latest choice for an app, by its client_id and its name; null forgets it. */
  keepLimits(app: { client_id: string; client_name?: string }, limits: TokenLimits | null): void {
    const rest = this.appLimits.filter((x) => !sameApp(x, app));
    if (limits === null && rest.length === this.appLimits.length) return;
    this.appLimits = limits === null ? rest
      : [...rest, { client_id: app.client_id, ...(app.client_name === undefined ? {} : { client_name: app.client_name }), limits }].slice(-APP_LIMITS_MAX);
    // The connection itself is saved already: only the next sign-in would miss this.
    try { this.write(this.limitsFile, { version: 1, apps: this.appLimits }); } catch (e) { this.warn(`Could not keep what ${clientLabel(app)} may use for its next sign-in: ${errorText(e)}`); }
  }

  /** What the owner last chose for this app: the same client_id first, else the same name (many apps register anew each time). */
  keptLimits(app: { client_id: string; client_name?: string }): TokenLimits | undefined {
    return (this.appLimits.find((x) => x.client_id === app.client_id) ?? this.appLimits.findLast((x) => sameApp(x, app)))?.limits;
  }

  /**
   * Rotates a refresh token. A rotated-out token presented again ends its whole grant, except the previous one within
   * 60 s of its rotation (grace: it rotates again). A token presented by another client, an expired one, or anything
   * unknown is `invalid_grant`. `onReuse` hears which connection a reuse ended (no hash material), so the caller can
   * record it while the client itself is told only `invalid_grant`.
   */
  refresh(refresh_token: string, client_id: string, onReuse?: (ended: Grant) => void): TokenPair | "invalid_grant" {
    const hit = this.lookup(refresh_token);
    if (!hit || hit.kind === "access" || hit.g.client_id !== client_id) return "invalid_grant";
    if (hit.kind === "old_refresh" && !this.inGrace(hit.g, refresh_token)) {
      this.warn(`A refresh token of ${hit.g.client_name ?? hit.g.client_id} was used twice; that connection is ended (the token may have been copied)`);
      const ended = publicGrant(hit.g);
      this.revokeGrant(hit.g.id);
      onReuse?.(ended);
      return "invalid_grant";
    }
    if (hit.g.refresh.expires <= this.clock.now()) {
      this.revokeGrant(hit.g.id);
      return "invalid_grant";
    }
    return this.issue(hit.g.client_id, hit.g.scope, hit.g.id);
  }

  /** The grant behind a live access token, or undefined. Does not write (see the header). */
  access(token: string): { client_id: string; scope: string; grant: string } | undefined {
    const hit = this.lookup(token);
    const now = this.clock.now();
    if (!hit || hit.kind !== "access" || hit.g.access.expires <= now) return undefined;
    this.seen(token);
    hit.g.last_used = now;
    this.lastUsedDirty = true;
    if (now - this.grantsSavedAt >= LAST_USED_WRITE_MS) {
      try { this.saveGrants(); } catch (e) { this.warn(`Could not record when a connection was last used: ${errorText(e)}`); }
    }
    return { client_id: hit.g.client_id, scope: hit.g.scope, grant: hit.g.id };
  }

  /** The grant a live access or current refresh token belongs to, without using it (for revocation and its record). */
  grantFor(token: string): Grant | undefined {
    const hit = this.lookup(token);
    if (!hit || hit.kind === "old_refresh") return undefined;
    return this.grants().find((g) => g.id === hit.g.id);
  }

  /** Ends the grant an access or refresh token belongs to; unknown values do nothing (RFC 7009). */
  revoke(token: string): void {
    const hit = this.lookup(token);
    if (hit) this.revokeGrant(hit.g.id);
  }

  /** Ends one grant (connection) and returns it; undefined when there is no such grant. */
  revokeGrant(id: string): Grant | undefined {
    const g = this.grantMap.get(id);
    if (!g) return undefined;
    this.grantMap.delete(id);
    this.reindex();
    this.saveGrants();
    return publicGrant(g);
  }

  /**
   * Ends every grant and every pending code (the owner password replaced, or "disconnect all"); returns the live
   * connections that ended, as grants() listed them.
   */
  revokeAll(): Grant[] {
    for (const h of [...this.codes.keys()]) this.dropCode(h);
    const ended = this.grants();
    if (this.grantMap.size === 0) return ended;
    this.grantMap.clear();
    this.reindex();
    this.saveGrants();
    return ended;
  }

  /** Live connections, oldest first, without any hash material. */
  grants(): Grant[] {
    const now = this.clock.now();
    return [...this.grantMap.values()]
      .filter((g) => !this.grantExpired(g, now))
      .sort((a, b) => a.created - b.created)
      .map(publicGrant);
  }

  /** The token lifetimes this store issues with (read from config.yaml when it opened). */
  lifetimes(): { access_s: number; refresh_days: number } {
    return { ...this.ttl };
  }

  /** Writes a pending last_used change now (daemon shutdown). */
  flush(): void {
    if (this.lastUsedDirty) this.saveGrants();
  }

  // ---- internals ----

  private hash(value: string): string {
    return hashToken(this.key, value);
  }

  private lookup(value: string): { g: StoredGrant; kind: TokenKind } | undefined {
    if (typeof value !== "string" || !VALUE_RE.test(value)) return undefined;
    const h = this.hash(value);
    const e = this.index.get(h);
    const g = e && this.grantMap.get(e.grant);
    if (!e || !g) return undefined;
    const stored = e.kind === "access" ? [g.access.hash] : e.kind === "refresh" ? [g.refresh.hash] : g.old_refresh;
    const given = Buffer.from(h, "hex");
    const match = stored.some((s) => {
      const b = Buffer.from(s, "hex");
      return b.length === given.length && timingSafeEqual(b, given);
    });
    return match ? { g, kind: e.kind } : undefined;
  }

  /** Registers a token value with the redactor (once) and returns its hash; reindex() unregisters it when it dies. */
  private remember(value: string): string {
    const h = this.hash(value);
    if (!this.tokenValues.has(h)) {
      this.redactor.register(value);
      this.tokenValues.set(h, value);
    }
    return h;
  }

  /** Tokens issued before a restart are known only by hash; mask them again once they are presented. */
  private seen(value: string): void {
    this.remember(value);
  }

  private inGrace(g: StoredGrant, value: string): boolean {
    const prev = g.prev_refresh;
    if (!prev || this.clock.now() - prev.rotated_at > REFRESH_GRACE_MS) return false;
    const a = Buffer.from(this.hash(value), "hex");
    const b = Buffer.from(prev.hash, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private grantExpired(g: StoredGrant, now: number): boolean {
    return Math.max(g.access.expires, g.refresh.expires) <= now;
  }

  private reindex(): void {
    const index = new Map<string, { grant: string; kind: TokenKind }>();
    for (const g of this.grantMap.values()) {
      for (const h of g.old_refresh) index.set(h, { grant: g.id, kind: "old_refresh" });
      index.set(g.refresh.hash, { grant: g.id, kind: "refresh" });
      index.set(g.access.hash, { grant: g.id, kind: "access" });
    }
    this.index = index;
    for (const [h, value] of this.tokenValues) {
      const kind = index.get(h)?.kind;
      if (kind === "access" || kind === "refresh") continue;
      this.tokenValues.delete(h);
      this.redactor.unregister(value);
    }
  }

  private keyId(): string {
    return this.hash("oauth-store-key-id").slice(0, 16);
  }

  private load(): void {
    const clients = this.read(this.clientsFile, (v) => (isRecord(v) && Array.isArray(v.clients) ? v.clients : undefined));
    for (const raw of clients ?? []) {
      const c = asClient(raw);
      if (c) this.clients.set(c.client_id, { ...c, redirect_uris: [...c.redirect_uris] });
      else this.warn(`Skipped a malformed client in ${this.clientsFile}`);
    }
    for (const raw of this.read(this.limitsFile, (v) => (isRecord(v) && Array.isArray(v.apps) ? v.apps : undefined)) ?? []) {
      if (isRecord(raw) && isStr(raw.client_id) && optStr(raw.client_name) && isLimits(raw.limits)) this.appLimits.push(raw as unknown as AppLimits);
      else this.warn(`Skipped a malformed entry in ${this.limitsFile}`);
    }
    let keyMismatch = false;
    const grants = this.read(this.grantsFile, (v) => {
      if (!isRecord(v) || !Array.isArray(v.grants)) return undefined;
      if (v.key_id !== this.keyId()) { keyMismatch = v.grants.length > 0; return []; }
      return v.grants;
    });
    for (const raw of grants ?? []) {
      const g = asGrant(raw);
      if (g) this.grantMap.set(g.id, { ...g, old_refresh: [...g.old_refresh], ...(g.prev_refresh ? { prev_refresh: { ...g.prev_refresh } } : {}) });
      else this.warn(`Skipped a malformed grant in ${this.grantsFile}`);
    }
    this.reindex();
    if (keyMismatch) {
      this.warn(`${this.grantsFile} was made with another token key (the vault was replaced?); connected apps must sign in again`);
      this.saveGrants();
    }
  }

  /** Reads one state file: missing means empty; unreadable is moved aside to `<file>.corrupt-<ms>` with a warning. */
  private read(file: string, pick: (v: unknown) => unknown[] | undefined): unknown[] | undefined {
    if (!existsSync(file)) return undefined;
    try {
      const out = pick(JSON.parse(readFileSync(file, "utf8")));
      if (!out) throw new Error("unexpected format");
      return out;
    } catch (e) {
      const aside = `${file}.corrupt-${this.clock.now()}`;
      let moved = "";
      try { renameSync(file, aside); moved = `; moved to ${aside}`; } catch (r) { moved = `; could not move it aside (${errorText(r)})`; }
      this.warn(`${file} is unreadable (${errorText(e)}); starting with none${moved}. Apps connected through it must sign in again`);
      return undefined;
    }
  }

  private write(file: string, data: unknown): void {
    mkdirSync(this.dir, { recursive: true });
    writeDurable(file, JSON.stringify(data), { mode: 0o600 });
  }

  private saveClients(): void {
    this.write(this.clientsFile, { version: 1, clients: [...this.clients.values()] });
  }

  /** Writes the grants, dropping those whose tokens have all expired. Throws if the write fails. */
  private saveGrants(): void {
    const now = this.clock.now();
    let pruned = false;
    for (const g of [...this.grantMap.values()]) if (this.grantExpired(g, now)) { this.grantMap.delete(g.id); pruned = true; }
    if (pruned) this.reindex();
    this.write(this.grantsFile, { version: 1, key_id: this.keyId(), grants: [...this.grantMap.values()] });
    this.grantsSavedAt = now;
    this.lastUsedDirty = false;
  }
}
