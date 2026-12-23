// User sign-in for connectors (OAuth 2 authorization code, design 2026-12-15-connector-oauth): a connector declares
// oauth2 in its definition; the user signs in once on the provider's page and Sonbal keeps and renews the tokens.
// The refresh token is a vault field (oauth_refresh_token), the access token a vault kv entry with its expiry; neither
// leaves this process (the hub, when a PC is attached). Values are registered with the redactor when stored.
import { askKey } from "../core/ask-key.js";
import { createHash, randomBytes } from "node:crypto";
import type { ConnectorDef } from "./schema.js";
import type { HttpSender } from "../core/http.js";
import type { Vault } from "../core/vault.js";
import type { Clock } from "../core/types.js";
import { SonbalError } from "../core/types.js";

export type OAuthDecl = NonNullable<ConnectorDef["oauth2"]>;

export const REFRESH_FIELD = "oauth_refresh_token";
const ACCESS_NS = "oauth_access";       // not internal: values are redacted
const META_NS = "_oauth_meta";
const STATE_NS = "_oauth_state";
const STATE_TTL_MS = 10 * 60_000;
/** An access token is renewed this long before it expires. */
export const RENEW_MARGIN_S = 600;

export interface OAuthStatus { connected: boolean; scopes?: string[]; connected_at?: string; access_expires_at?: string }
interface Meta { scopes?: string[]; connected_at: string; access_expires_at?: string }
interface PendingState { connector: string; profile: string; redirect: string; verifier?: string }
interface TokenAnswer { access_token?: string; refresh_token?: string; expires_in?: number | string; scope?: string; error?: string; error_description?: string }

export interface OAuthDeps {
  vault: Vault; http: HttpSender; clock: Clock;
  def(connector: string): ConnectorDef | undefined;
  log(message: string): void;
  audit(entry: { connector: string; profile: string; action: "connect" | "disconnect" | "refresh_failed"; ok: boolean; note?: string }): void;
}

const keyOf = (connector: string, profile: string): string => `${connector}|${profile}`;
const b64url = (b: Buffer): string => b.toString("base64url");

/** True when the definition sends its access token on this path (oauth2.paths, or every path when none are listed). */
export function oauthApplies(decl: OAuthDecl | undefined, path: string): boolean {
  if (!decl) return false;
  if (!decl.paths?.length) return true;
  return decl.paths.some((p) => (p.endsWith("*") ? path.startsWith(p.slice(0, -1)) : path === p));
}

/** The MCP side of sign-ins (src/mcp-ext/oauth.ts), which this manager hands MCP servers to. */
export interface McpSignIn {
  uses(connector: string): boolean;
  start(connector: string, profile: string): Promise<string | undefined>;
  owns(state: string): boolean;
  finish(state: string, code: string | undefined, error?: string): Promise<{ connector: string; profile: string; scopes?: string[] }>;
  status(connector: string, profile: string): OAuthStatus;
  disconnect(connector: string, profile: string): Promise<{ revoked: boolean; was_connected: boolean; note?: string }>;
}

export class OAuthManager {
  private readonly inflight = new Map<string, Promise<string>>();
  /** Set by the core: MCP servers that sign in with OAuth. */
  mcp?: McpSignIn;
  /** The callback address the admin page serves (set when it starts); shown so the user can register it with the provider. */
  callback?: () => string;

  constructor(private readonly d: OAuthDeps) {}

  /** True when this connector has a sign-in: oauth2 declared, or an MCP server that uses OAuth. */
  signsIn(connector: string): boolean {
    return this.d.def(connector)?.oauth2 !== undefined || this.mcp?.uses(connector) === true;
  }

  private decl(connector: string): OAuthDecl {
    const decl = this.d.def(connector)?.oauth2;
    if (!decl) throw new SonbalError("bad_request", `${connector} does not declare oauth2, so it has no sign-in to connect.`);
    return decl;
  }

  /** {{secret.<field>}} from the vault and {{name}} from vars; an unknown or missing value fails the whole string. */
  private render(text: string, connector: string, profile: string, vars: Record<string, string> = {}): string {
    return text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_all, name: string) => {
      if (name.startsWith("secret.")) {
        const field = name.slice("secret.".length);
        const v = this.d.vault.resolveField(connector, profile, field)?.value;
        if (v === undefined) {
          throw new SonbalError("not_configured", `${connector} needs its ${field} key before signing in.`, { next_steps: [askKey(connector)] });
        }
        return v;
      }
      if (!Object.hasOwn(vars, name)) throw new SonbalError("plugin_error", `${connector}: oauth2 refers to {{${name}}}, which is not known here.`);
      return vars[name]!;
    });
  }

  private renderMap(m: Record<string, string> | undefined, connector: string, profile: string, vars: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m ?? {})) out[k] = this.render(v, connector, profile, vars);
    return out;
  }

  /** The provider's sign-in address for this connector and profile; the answer comes back to `redirect`. */
  async start(connector: string, profile: string, redirect: string): Promise<string | undefined> {
    if (this.mcp?.uses(connector)) return this.mcp.start(connector, profile);
    const decl = this.decl(connector);
    const state = b64url(randomBytes(24));
    const pending: PendingState = { connector, profile, redirect };
    const q = new URLSearchParams({ response_type: "code", client_id: this.render(decl.client_id, connector, profile), redirect_uri: redirect, state });
    if (decl.scopes?.length) q.set("scope", decl.scopes.join(" "));
    if (decl.pkce) {
      pending.verifier = b64url(randomBytes(32));
      q.set("code_challenge", b64url(createHash("sha256").update(pending.verifier).digest()));
      q.set("code_challenge_method", "S256");
    }
    for (const [k, v] of Object.entries(this.renderMap(decl.authorize_params, connector, profile, { state }))) q.set(k, v);
    await this.d.vault.kvSet(STATE_NS, state, JSON.stringify(pending), { expiresAt: this.d.clock.now() + STATE_TTL_MS });
    return `${decl.authorize_url}${decl.authorize_url.includes("?") ? "&" : "?"}${q}`;
  }

  /** The provider sent the browser back: check the state (once), exchange the code, store the tokens. */
  async finish(state: string, code: string | undefined, error?: string): Promise<{ connector: string; profile: string; scopes?: string[] }> {
    if (this.mcp?.owns(state)) return this.mcp.finish(state, code, error);
    const raw = state ? this.d.vault.kvGet(STATE_NS, state)?.value : undefined;
    if (raw === undefined) throw new SonbalError("bad_request", "This sign-in link is unknown, already used or older than 10 minutes. Start the connection again.");
    await this.d.vault.kvDelete(STATE_NS, state);
    const p = JSON.parse(raw) as PendingState;
    if (error !== undefined || !code) {
      this.d.audit({ connector: p.connector, profile: p.profile, action: "connect", ok: false, note: `provider answered ${error ?? "without a code"}` });
      throw new SonbalError("bad_request", `${p.connector}: the sign-in was not completed (${error ?? "no code came back"}).`);
    }
    const decl = this.decl(p.connector);
    const params: Record<string, string> = { grant_type: "authorization_code", code, redirect_uri: p.redirect };
    if (p.verifier) params.code_verifier = p.verifier;
    const t = await this.tokenRequest(decl, p.connector, p.profile, params, { state });
    if (t.error !== undefined || !t.access_token) {
      this.d.audit({ connector: p.connector, profile: p.profile, action: "connect", ok: false, note: t.error ?? "no access_token" });
      throw new SonbalError("upstream_error", `${p.connector}: the provider did not issue a token (${t.error ?? "no access_token"}${t.error_description ? `: ${t.error_description}` : ""}).`);
    }
    const scopes = t.scope ? t.scope.split(/[\s,]+/).filter(Boolean) : decl.scopes;
    await this.store(p.connector, p.profile, t, { connected_at: new Date(this.d.clock.now()).toISOString(), ...(scopes?.length ? { scopes } : {}) });
    this.d.audit({ connector: p.connector, profile: p.profile, action: "connect", ok: true, ...(scopes?.length ? { note: `scopes: ${scopes.join(" ")}` } : {}) });
    return { connector: p.connector, profile: p.profile, ...(scopes?.length ? { scopes } : {}) };
  }

  private async store(connector: string, profile: string, t: TokenAnswer, meta: Meta): Promise<void> {
    const life = Number(t.expires_in);
    const expiresAt = Number.isFinite(life) && life > 0 ? this.d.clock.now() + life * 1000 : undefined;
    if (t.refresh_token) await this.d.vault.set(connector, profile, REFRESH_FIELD, t.refresh_token, { source: "oauth", secret: true });
    const reuseUntil = expiresAt === undefined ? undefined : expiresAt - Math.min(RENEW_MARGIN_S * 1000, (life * 1000) / 2);
    await this.d.vault.kvSet(ACCESS_NS, keyOf(connector, profile), t.access_token!, reuseUntil === undefined ? {} : { expiresAt: reuseUntil });
    const m: Meta = { ...meta, ...(expiresAt !== undefined ? { access_expires_at: new Date(expiresAt).toISOString() } : {}) };
    await this.d.vault.kvSet(META_NS, keyOf(connector, profile), JSON.stringify(m));
  }

  private meta(connector: string, profile: string): Meta | undefined {
    const raw = this.d.vault.kvGet(META_NS, keyOf(connector, profile))?.value;
    if (raw === undefined) return undefined;
    try { return JSON.parse(raw) as Meta; } catch { return undefined; }
  }

  private async tokenRequest(decl: OAuthDecl, connector: string, profile: string, params: Record<string, string>, vars: Record<string, string> = {}): Promise<TokenAnswer> {
    // A token_params value naming a variable this request does not have (state, on a renewal) is left out.
    const extra: Record<string, string> = {};
    for (const [k, v] of Object.entries(decl.token_params ?? {})) {
      const names = [...v.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]!);
      if (names.every((n) => n.startsWith("secret.") || Object.hasOwn(vars, n))) extra[k] = this.render(v, connector, profile, vars);
    }
    const all: Record<string, string> = { ...params, ...extra };
    return this.post(decl, decl.token_url, connector, profile, all);
  }

  /** One request to the provider's token (or revoke) address, with the client credentials where oauth2.client_auth says. */
  private async post(decl: OAuthDecl, url: string, connector: string, profile: string, params: Record<string, string>, method?: string): Promise<TokenAnswer> {
    const id = this.render(decl.client_id, connector, profile);
    const secret = decl.client_secret === undefined ? undefined : this.render(decl.client_secret, connector, profile);
    const headers: Record<string, string> = { accept: "application/json" };
    const auth = decl.client_auth ?? "body";
    const p = { ...params };
    if (auth === "basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret ?? "")}`).toString("base64")}`;
    } else {
      p.client_id = id;
      if (secret !== undefined) p.client_secret = secret;
    }
    const verb = (method ?? decl.token_method ?? "POST").toUpperCase();
    let target = url;
    let body: string | undefined;
    if (verb === "GET" || auth === "query") {
      target = `${url}${url.includes("?") ? "&" : "?"}${new URLSearchParams(p)}`;
    } else {
      body = new URLSearchParams(p).toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
    }
    const sent = await this.d.http.send(target, { method: verb, headers, ...(body !== undefined ? { body } : {}) }, "none");
    const text = sent.body.kind === "text" ? sent.body.text : "";
    let data: TokenAnswer;
    try { data = JSON.parse(text) as TokenAnswer; } catch { data = {}; }
    if (sent.status >= 400 && data.error === undefined) data.error = `HTTP ${sent.status}`;
    return data;
  }

  /** The access token to send, renewed with the refresh token when it is near its end (one renewal per key at a time). */
  async token(connector: string, profile: string): Promise<string> {
    const key = keyOf(connector, profile);
    const stored = this.d.vault.kvGet(ACCESS_NS, key)?.value;
    if (stored !== undefined) return stored;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.renew(connector, profile).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private notConnected(connector: string, why: string): SonbalError {
    return new SonbalError("not_configured", `${connector} is not signed in: ${why}`, {
      next_steps: [`oauth_connect("${connector}") opens the provider's sign-in page for the user; call again after they allow it.`],
    });
  }

  private async renew(connector: string, profile: string): Promise<string> {
    const decl = this.decl(connector);
    const refresh = this.d.vault.resolveField(connector, profile, REFRESH_FIELD);
    if (refresh === undefined || refresh.id !== `${connector}.${profile}.${REFRESH_FIELD}`) {
      throw this.notConnected(connector, this.meta(connector, profile) ? "the access token expired and the provider gave no refresh token" : "no sign-in yet");
    }
    const t = await this.tokenRequest(decl, connector, profile, { grant_type: "refresh_token", refresh_token: refresh.value });
    if (t.error !== undefined || !t.access_token) {
      this.d.audit({ connector, profile, action: "refresh_failed", ok: false, note: t.error ?? "no access_token" });
      await this.forget(connector, profile);
      throw this.notConnected(connector, `the provider refused the stored sign-in (${t.error ?? "no access_token"}); the user signs in again`);
    }
    const old = this.meta(connector, profile);
    await this.store(connector, profile, t, { connected_at: old?.connected_at ?? new Date(this.d.clock.now()).toISOString(), ...(old?.scopes ? { scopes: old.scopes } : {}) });
    this.d.log(`${connector} (${profile}): access token renewed`);
    return t.access_token;
  }

  /** The provider refused `carried` as expired: drop it (only if it is still the stored one), so the next call renews. */
  async expired(connector: string, profile: string, carried: string | undefined): Promise<void> {
    const key = keyOf(connector, profile);
    const stored = this.d.vault.kvGet(ACCESS_NS, key)?.value;
    if (stored !== undefined && stored === carried) await this.d.vault.kvDelete(ACCESS_NS, key);
  }

  private async forget(connector: string, profile: string): Promise<void> {
    const key = keyOf(connector, profile);
    await this.d.vault.kvDelete(ACCESS_NS, key);
    await this.d.vault.kvDelete(META_NS, key);
    if (this.d.vault.list(connector).some((e) => e.profile === profile && e.field === REFRESH_FIELD)) {
      await this.d.vault.delete(connector, profile, REFRESH_FIELD);
    }
  }

  /** Revokes at the provider when oauth2.revoke is declared (a failure there is reported, the tokens are dropped anyway). */
  async disconnect(connector: string, profile: string): Promise<{ revoked: boolean; was_connected: boolean; note?: string }> {
    if (this.mcp?.uses(connector)) return this.mcp.disconnect(connector, profile);
    const decl = this.decl(connector);
    const key = keyOf(connector, profile);
    const access = this.d.vault.kvGet(ACCESS_NS, key)?.value;
    const refresh = this.d.vault.resolveField(connector, profile, REFRESH_FIELD)?.value;
    const was = access !== undefined || refresh !== undefined || this.meta(connector, profile) !== undefined;
    let revoked = false;
    let note: string | undefined;
    if (decl.revoke && (access !== undefined || refresh !== undefined)) {
      try {
        const vars = { access_token: access ?? "", refresh_token: refresh ?? "", token: refresh ?? access ?? "" };
        const r = await this.post(decl, decl.revoke.url, connector, profile, this.renderMap(decl.revoke.params, connector, profile, vars), decl.revoke.method);
        revoked = r.error === undefined;
        if (!revoked) note = `the provider answered ${r.error}`;
      } catch (e) {
        note = `revoking failed: ${(e as Error).message}`;
      }
    }
    await this.forget(connector, profile);
    this.d.audit({ connector, profile, action: "disconnect", ok: true, ...(note ? { note } : {}) });
    return { revoked, was_connected: was, ...(note ? { note } : {}) };
  }

  status(connector: string, profile: string): OAuthStatus {
    if (this.mcp?.uses(connector)) return this.mcp.status(connector, profile);
    const m = this.meta(connector, profile);
    const refresh = this.d.vault.list(connector).some((e) => e.profile === profile && e.field === REFRESH_FIELD);
    const access = this.d.vault.kvGet(ACCESS_NS, keyOf(connector, profile)) !== undefined;
    if (!m || (!refresh && !access)) return { connected: false };
    return { connected: true, ...(m.scopes ? { scopes: m.scopes } : {}), connected_at: m.connected_at, ...(m.access_expires_at ? { access_expires_at: m.access_expires_at } : {}) };
  }
}
