// OAuth sign-in for external MCP servers over HTTP (design 2026-12-18-mcp-oauth): the MCP SDK finds the server's
// authorization server, registers a client, runs PKCE and renews tokens; this file is the storage it does that with,
// the vault. The user signs in through the admin page (/connect/<id> -> provider -> /connect/callback), as for
// connectors that declare oauth2; codes and tokens never reach the agent.
import { askKey } from "../core/ask-key.js";
import { randomBytes } from "node:crypto";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { BRAND } from "../brand.js";
import { REFRESH_FIELD, type OAuthStatus } from "../connectors/oauth.js";
import type { ConnectorDef } from "../connectors/schema.js";
import type { Clock } from "../core/types.js";
import type { Redactor } from "../core/redact.js";
import { SonbalError } from "../core/types.js";
import type { Vault } from "../core/vault.js";

/** The vault field that holds the client a server registered for this Sonbal (JSON, secret). */
export const CLIENT_FIELD = "mcp_oauth_client";
const TOKENS_FIELD = REFRESH_FIELD;           // the whole token answer (refresh token, issuer, scope), secret
const ACCESS_NS = "oauth_access";
const META_NS = "_oauth_meta";
const STATE_NS = "_mcp_oauth_state";
const STATE_TTL_MS = 10 * 60_000;
const RENEW_MARGIN_MS = 60_000;

type FetchFn = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface McpOAuthDeps {
  vault: Vault; redactor: Redactor; clock: Clock;
  def(id: string): ConnectorDef | undefined;
  /** The admin page's /connect/callback address, once the admin page runs. */
  callback(): string | undefined;
  /** After a sign-in: drop the running client, so the next call connects with the token. */
  signedIn(id: string): Promise<void>;
  audit(e: { connector: string; profile: string; action: "connect" | "disconnect" | "register"; ok: boolean; note?: string }): void;
  log(message: string): void;
  fetch?: FetchFn;
}

interface Pending { connector: string; profile: string; redirect: string; verifier?: string }
interface Meta { scopes?: string[]; connected_at: string; access_expires_at?: string; issuer?: string }

const keyOf = (id: string, profile: string): string => `${id}|${profile}`;
const b64url = (b: Buffer): string => b.toString("base64url");

/** True when this connector signs in with OAuth: an http MCP server that does not turn it off or send its own authorization. */
export function mcpUsesOAuth(def: ConnectorDef | undefined): boolean {
  if (def?.kind !== "mcp" || def.transport !== "http" || def.oauth === false) return false;
  return !Object.keys(def.headers ?? {}).some((h) => h.toLowerCase() === "authorization");
}

export class McpOAuth {
  constructor(private readonly d: McpOAuthDeps) {}

  uses(id: string): boolean { return mcpUsesOAuth(this.d.def(id)); }

  /** The SDK's storage for one server and profile; `pending` restores a sign-in that is coming back. */
  provider(id: string, profile: string, redirect: string | undefined, pending?: { state: string; verifier?: string }): OAuthClientProvider {
    const m = this;
    const def = this.d.def(id);
    const decl = def?.oauth === false ? undefined : def?.oauth;
    let state = pending?.state;
    let verifier = pending?.verifier;
    return {
      get redirectUrl() { return redirect; },
      get clientMetadata(): OAuthClientMetadata {
        return {
          client_name: BRAND.product, redirect_uris: redirect !== undefined ? [redirect] : [],
          grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
          ...(decl?.scopes?.length ? { scope: decl.scopes.join(" ") } : {}),
        };
      },
      state() { state = b64url(randomBytes(24)); return state; },
      clientInformation() { return m.client(id, profile, redirect); },
      async saveClientInformation(info: OAuthClientInformationMixed) {
        if (decl?.client_id !== undefined) return;   // a pre-registered app is not stored
        m.d.redactor.register((info as { client_secret?: string }).client_secret);
        await m.d.vault.set(id, profile, CLIENT_FIELD, JSON.stringify({ ...info, sonbal_redirect: redirect }), { source: "oauth", secret: true });
        m.d.audit({ connector: id, profile, action: "register", ok: true, note: `client registered${info.issuer ? ` with ${info.issuer}` : ""}` });
      },
      tokens() { return m.tokens(id, profile); },
      async saveTokens(t: OAuthTokens) { await m.saveTokens(id, profile, t); },
      async redirectToAuthorization(url: URL) {
        // Not opened here: the admin page sends the user's browser to it (begin), or the agent is told to call oauth_connect.
        if (state === undefined) throw new SonbalError("plugin_error", `${id}: the sign-in had no state`);
        const p: Pending = { connector: id, profile, redirect: redirect ?? "", ...(verifier !== undefined ? { verifier } : {}) };
        await m.d.vault.kvSet(STATE_NS, state, JSON.stringify(p), { expiresAt: m.d.clock.now() + STATE_TTL_MS });
        m.lastUrl.set(keyOf(id, profile), url.toString());
      },
      async saveCodeVerifier(v: string) { verifier = v; },
      codeVerifier() {
        if (verifier === undefined) throw new SonbalError("bad_request", `${id}: no sign-in is waiting; start it again with oauth_connect("${id}")`);
        return verifier;
      },
      async invalidateCredentials(scope) {
        if (scope === "all" || scope === "client") await m.dropField(id, profile, CLIENT_FIELD);
        if (scope === "all" || scope === "tokens") await m.forgetTokens(id, profile);
      },
    };
  }

  private readonly lastUrl = new Map<string, string>();

  private client(id: string, profile: string, redirect: string | undefined): OAuthClientInformationMixed | undefined {
    const decl = this.d.def(id)?.oauth;
    if (decl && decl.client_id !== undefined) {
      const client_id = this.render(id, profile, decl.client_id);
      const secret = decl.client_secret !== undefined ? this.render(id, profile, decl.client_secret) : undefined;
      return { client_id, ...(secret !== undefined ? { client_secret: secret } : {}) };
    }
    const raw = this.d.vault.resolveField(id, profile, CLIENT_FIELD);
    if (raw === undefined || raw.id !== `${id}.${profile}.${CLIENT_FIELD}`) return undefined;
    try {
      const info = JSON.parse(raw.value) as OAuthClientInformationMixed & { sonbal_redirect?: string };
      if (redirect !== undefined && info.sonbal_redirect !== redirect) return undefined;   // registered for another callback: register again
      const { sonbal_redirect: _r, ...rest } = info;
      this.d.redactor.register((rest as { client_secret?: string }).client_secret);
      return rest;
    } catch { return undefined; }
  }

  private render(id: string, profile: string, text: string): string {
    return text.replace(/\{\{\s*secret\.([A-Za-z0-9_-]+)\s*\}\}/g, (_all, field: string) => {
      const v = this.d.vault.resolveField(id, profile, field)?.value;
      if (v === undefined) throw new SonbalError("not_configured", `${id} needs its ${field} key before signing in.`, { next_steps: [askKey(id)] });
      this.d.redactor.register(v);
      return v;
    });
  }

  private tokens(id: string, profile: string): OAuthTokens | undefined {
    const raw = this.d.vault.resolveField(id, profile, TOKENS_FIELD);
    const access = this.d.vault.kvGet(ACCESS_NS, keyOf(id, profile))?.value;
    let stored: OAuthTokens | undefined;
    if (raw !== undefined && raw.id === `${id}.${profile}.${TOKENS_FIELD}`) {
      try { stored = JSON.parse(raw.value) as OAuthTokens; } catch { stored = undefined; }
    }
    if (stored === undefined && access === undefined) return undefined;
    this.d.redactor.register(access);
    this.d.redactor.register(stored?.refresh_token);
    // An expired access token is sent empty: the server answers 401 and the SDK renews with the refresh token.
    return { ...(stored ?? { token_type: "Bearer" }), access_token: access ?? "" } as OAuthTokens;
  }

  private async saveTokens(id: string, profile: string, t: OAuthTokens): Promise<void> {
    this.d.redactor.register(t.access_token);
    this.d.redactor.register(t.refresh_token);
    const now = this.d.clock.now();
    const life = Number(t.expires_in);
    const expiresAt = Number.isFinite(life) && life > 0 ? now + life * 1000 : undefined;
    const { access_token: _a, ...rest } = t;
    const old = this.tokens(id, profile);
    // A renewal without a new refresh token keeps the old one.
    const keep = rest.refresh_token === undefined && old?.refresh_token !== undefined ? { refresh_token: old.refresh_token } : {};
    await this.d.vault.set(id, profile, TOKENS_FIELD, JSON.stringify({ ...rest, ...keep }), { source: "oauth", secret: true });
    const reuseUntil = expiresAt === undefined ? undefined : expiresAt - Math.min(RENEW_MARGIN_MS, (life * 1000) / 2);
    await this.d.vault.kvSet(ACCESS_NS, keyOf(id, profile), t.access_token, reuseUntil === undefined ? {} : { expiresAt: reuseUntil });
    const prev = this.meta(id, profile);
    const scopes = t.scope ? t.scope.split(/[\s,]+/).filter(Boolean) : prev?.scopes;
    const issuer = (t as { issuer?: string }).issuer ?? prev?.issuer;
    const m: Meta = {
      connected_at: prev?.connected_at ?? new Date(now).toISOString(),
      ...(scopes?.length ? { scopes } : {}), ...(issuer ? { issuer } : {}),
      ...(expiresAt !== undefined ? { access_expires_at: new Date(expiresAt).toISOString() } : {}),
    };
    await this.d.vault.kvSet(META_NS, keyOf(id, profile), JSON.stringify(m));
    if (prev !== undefined) this.d.log(`${id} (${profile}): access token renewed`);
  }

  private meta(id: string, profile: string): Meta | undefined {
    const raw = this.d.vault.kvGet(META_NS, keyOf(id, profile))?.value;
    if (raw === undefined) return undefined;
    try { return JSON.parse(raw) as Meta; } catch { return undefined; }
  }

  private async dropField(id: string, profile: string, field: string): Promise<void> {
    if (this.d.vault.list(id).some((e) => e.profile === profile && e.field === field)) await this.d.vault.delete(id, profile, field);
  }

  private async forgetTokens(id: string, profile: string): Promise<void> {
    await this.d.vault.kvDelete(ACCESS_NS, keyOf(id, profile));
    await this.d.vault.kvDelete(META_NS, keyOf(id, profile));
    await this.dropField(id, profile, TOKENS_FIELD);
  }

  private redirect(): string {
    const r = this.d.callback();
    if (r === undefined) throw new SonbalError("bad_request", "This daemon has no admin page to sign in on.");
    return r;
  }

  private serverUrl(id: string): string {
    const def = this.d.def(id);
    if (!mcpUsesOAuth(def) || !def?.url) throw new SonbalError("bad_request", `${id} is not an MCP server that signs in with OAuth.`);
    if (def.url.includes("{{")) return this.render(id, "default", def.url);
    return def.url;
  }

  /** The provider's sign-in address for this server (the admin page sends the browser there); undefined when already signed in. */
  async start(id: string, profile: string): Promise<string | undefined> {
    const redirect = this.redirect();
    const r = await auth(this.provider(id, profile, redirect), { serverUrl: this.serverUrl(id), ...(this.d.fetch ? { fetchFn: this.d.fetch } : {}) })
      .catch((e: unknown) => { throw this.upstream(id, e); });
    if (r === "AUTHORIZED") return undefined;
    const url = this.lastUrl.get(keyOf(id, profile));
    this.lastUrl.delete(keyOf(id, profile));
    if (url === undefined) throw new SonbalError("upstream_error", `${id}: the server gave no sign-in address.`);
    return url;
  }

  /** True when `state` belongs to an MCP sign-in (the admin page's callback asks before the connector one). */
  owns(state: string): boolean {
    return state !== "" && this.d.vault.kvGet(STATE_NS, state) !== undefined;
  }

  /** The provider sent the browser back: exchange the code, store the tokens, reconnect the server. */
  async finish(state: string, code: string | undefined, error?: string): Promise<{ connector: string; profile: string; scopes?: string[] }> {
    const raw = this.d.vault.kvGet(STATE_NS, state)?.value;
    if (raw === undefined) throw new SonbalError("bad_request", "This sign-in link is unknown, already used or older than 10 minutes. Start the connection again.");
    await this.d.vault.kvDelete(STATE_NS, state);
    const p = JSON.parse(raw) as Pending;
    if (error !== undefined || !code) {
      this.d.audit({ connector: p.connector, profile: p.profile, action: "connect", ok: false, note: `provider answered ${error ?? "without a code"}` });
      throw new SonbalError("bad_request", `${p.connector}: the sign-in was not completed (${error ?? "no code came back"}).`);
    }
    const provider = this.provider(p.connector, p.profile, p.redirect, { state, ...(p.verifier !== undefined ? { verifier: p.verifier } : {}) });
    try {
      await auth(provider, { serverUrl: this.serverUrl(p.connector), authorizationCode: code, ...(this.d.fetch ? { fetchFn: this.d.fetch } : {}) });
    } catch (e) {
      const err = this.upstream(p.connector, e);
      this.d.audit({ connector: p.connector, profile: p.profile, action: "connect", ok: false, note: err.message });
      throw err;
    }
    const scopes = this.meta(p.connector, p.profile)?.scopes;
    this.d.audit({ connector: p.connector, profile: p.profile, action: "connect", ok: true, ...(scopes?.length ? { note: `scopes: ${scopes.join(" ")}` } : {}) });
    await this.d.signedIn(p.connector).catch(() => undefined);
    return { connector: p.connector, profile: p.profile, ...(scopes?.length ? { scopes } : {}) };
  }

  status(id: string, profile: string): OAuthStatus & { authorization_server?: string } {
    const m = this.meta(id, profile);
    if (!m || this.tokens(id, profile) === undefined) return { connected: false };
    return {
      connected: true, connected_at: m.connected_at, ...(m.scopes ? { scopes: m.scopes } : {}),
      ...(m.access_expires_at ? { access_expires_at: m.access_expires_at } : {}), ...(m.issuer ? { authorization_server: m.issuer } : {}),
    };
  }

  /** Drops the tokens (MCP servers publish no revocation the SDK uses); the registered client is kept for the next sign-in. */
  async disconnect(id: string, profile: string): Promise<{ revoked: boolean; was_connected: boolean }> {
    const was = this.status(id, profile).connected;
    await this.forgetTokens(id, profile);
    this.d.audit({ connector: id, profile, action: "disconnect", ok: true });
    await this.d.signedIn(id).catch(() => undefined);
    return { revoked: false, was_connected: was };
  }

  private upstream(id: string, e: unknown): SonbalError {
    if (e instanceof SonbalError) return e;
    return new SonbalError("upstream_error", this.d.redactor.redact(`${id}: the sign-in failed at the server (${e instanceof Error ? e.message : String(e)})`));
  }

  /** The error a call gets when the server wants a sign-in. */
  static needsSignIn(id: string): SonbalError {
    return new SonbalError("not_configured", `${id} is not signed in: the server needs the user's sign-in (OAuth).`, {
      next_steps: [`oauth_connect("${id}") opens the server's sign-in page for the user; call again after they allow it.`],
    });
  }
}

