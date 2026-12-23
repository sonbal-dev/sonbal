// The minimal local admin page: where the user types keys (so they never pass through chat), reads notices, approves
// or rejects trades and sets how trades are approved (design 6.6, 6.7, 6.12).
// Served on 127.0.0.1 only; refuses foreign Host and Origin headers; every page but /health needs the session cookie.
// In server (hub) mode it is also served on the public and LAN hosts, and every page but /health, /login and /setup
// needs the owner's sign-in (design 6.4): one-time links work only after it, and only owner sessions exist.
// In server mode `/.well-known/*` and `/oauth/*` go to the OAuth routes (src/server/oauth/routes.ts) before the owner
// gate; of those only the consent decision is held to the same-Origin rule (apps and their servers call the others).
// `/mcp` goes to the remote MCP endpoint (src/server/mcp-http.ts) before the owner gate and the Origin rule for writes:
// it checks its own bearer token and Origin, and is not counted as admin work here (it tracks its own requests).
// `/node/*` (attached PCs, src/server/node-routes.ts) is handled the same way, right after `/mcp`: device-token requests
// carry no Origin and no cookie, so they are checked there and never reach the owner gate or the Origin rule.
// Key values (design 6.11): in server mode a request through the public host (the tunnel, which ends TLS at its
// provider) must carry values sealed in the browser to the hub's transport key (src/server/transport-key.ts); plain
// ones are refused. A LAN host is plain HTTP, where browsers have no WebCrypto (crypto.subtle needs HTTPS or localhost),
// and its requests never cross the tunnel, so plain values are accepted there and on 127.0.0.1/localhost (sealed ones
// too). A request with a remote https Origin counts as the public host too (viaPublic: a tunnel may rewrite Host).
// `server.secret_entry: lan_only` refuses key entry through the public host altogether. Local mode is unchanged.
// Deciding a trade and changing trade settings happen only here: no MCP tool reaches these routes, and a request from
// a connector (it may target 127.0.0.1) has no session cookie.
// Server mode adds the Remote page (/remote, GET /api/remote, POST /api/remote/revoke): the address to paste, the
// connected apps with "disconnect", and the server.* settings, which it shows but does not change (config.yaml does).
// It also has POST /logout (the nav's Sign out): ends this browser's owner session. Local mode has none (its sessions
// come from links the daemon opens on this computer).
import { AllowError, allowPage, allowView, saveAllow } from "./allow.js";
import { keyIdOf, PLUGIN_ID_PATTERN } from "../plugins/manifest.js";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { APPROVAL_ID_PATTERN, type Approval } from "../core/approvals.js";
import type { ApprovalUi, Core } from "../core/index.js";
import { stamp } from "../core/time.js";
import { DEFAULT_TRADE_SETTINGS, parseTradeSettings, type TradeSettings } from "../core/trade-settings.js";
import type { LookupFn } from "../core/netaddr.js";
import { LOCKABLE } from "../core/locks.js";
import { SonbalError, type Envelope, type FetchLike } from "../core/types.js";
import { GRANT_NS } from "../core/secrets.js";
import { BRAND } from "../brand.js";
import { hasScreen } from "../core/screen.js";
import { listenAddress } from "../server/mode.js";
import { checkPassphrase, makeBackup, openBackup, restoreBackup, vaultEntries } from "../core/vault-backup.js";
import type { Toolset } from "../mcp/toolset.js";
import { DEFAULT_PROFILE, PROFILE_PATTERN, type AdminLinks } from "../mcp/tools/common.js";
import { EXPIRY_FORMAT_ERROR, KEY_EXPIRES, keyExpiries, validExpiryDate } from "../core/key-expiry.js";
import { credentialsOf, PAGE_ENTRY_NS, SITE_NS } from "../core/site.js";
import { BUILD, VERSION } from "../version.js";
import { extensionsPage, extensionView, installGuide } from "../web/extension/install.js";
import { isProfileName } from "../web/extension/launch.js";
import { isHttps, loginPath, OwnerError, safeNext, type OwnerAccount } from "../server/owner.js";
import { loginPage, serverText, setupPage, unencryptedBanner } from "../server/login-pages.js";
import { MCP_PATH, MCP_PUBLIC_URL_MISSING, type RemoteMcp } from "../server/mcp-http.js";
import { publicBase } from "../server/mode.js";
import { AttachError, keysOnHub, storeKeysOnHub } from "../attach/attach.js";
import { fillAfterStore } from "../core/key-expiry-fill.js";
import { validExtraRedirect } from "../server/oauth/clients.js";
import { disconnect as endConnections } from "../server/oauth/disconnect.js";
import { editPersonalToken, issuePersonalToken } from "../server/oauth/personal.js";
import { readDeny, readScope, type TokenLimits } from "../server/oauth/scope.js";
import { NODE_PREFIX, type NodeRoutes } from "../server/node-routes.js";
import type { JobHub } from "../server/jobs.js";
import { PAIR_TTL_MS, type NodeStore } from "../server/nodes.js";
import { createOAuthRoutes, DECISION_PATH, isOAuthPath } from "../server/oauth/routes.js";

/** Connector sign-in (design 2026-12-15-connector-oauth): /connect/<id> starts it, the provider returns to /connect/callback. */
const CONNECT_PREFIX = "/connect/";
const CONNECT_CALLBACK = "/connect/callback";
import { clientLabel, type OAuthStore } from "../server/oauth/store.js";
import { SealError, sealContext, TransportKey } from "../server/transport-key.js";
import { AdminAuth, COOKIE_NAME, SERVER_SESSION_TTL_MS } from "./auth.js";
import { FilterError, filterPage, filterView, saveFilter, type KnownApp } from "./filter.js";
import { BROWSER_CONTROL_SCRIPT, BrowserControlError, browserControlPage, browserControlSection, browserControlView, changeBrowserControl } from "./browser-control.js";
import { openUrl } from "./open.js";
import {
  approvalsPage, backupPage, extensionPage, indexPage, langOf, locksPage, messagePage, nodesPage, remotePage, secretPage, standaloneBanner, text, tradeSettingsPage,
  unauthorizedPage, type ApprovalRow, type ConnectorRow, type ExtensionPageView, type FieldRow, type Lang, type NodesView, type RemoteView,
} from "./pages.js";

const BODY_MAX = 64 * 1024;
/** Past approvals the page lists. */
const HISTORY_MAX = 50;
/**
 * The approvals page opens at most once a minute while other approvals still wait: the page already open lists every
 * waiting trade (it reloads when that list changes). With nothing else waiting it opens at once (the page may have been
 * closed after the last decision). An open that did not start does not count. The desktop notice goes out every time.
 */
const OPEN_EVERY_MS = 60_000;
/** J16: a hub never takes site sign-ins; they are kept on the PC whose browser uses them. */
const SITE_HUB = "site sign-ins are kept on the PC whose browser uses them (J16); enter them on that PC's own admin page";
const ERROR_SHOWN_MAX = 300;
const ADMIN_SESSION = { client: "admin", id: "admin", route: "admin" } as const;
/** The pages a hub has too: an attached PC sends a browser there instead of showing its own copy. */
const HUB_PAGES = ["/", "/settings/trades", "/locks", "/backup"];
/** Host names (as URL.hostname gives them) of this machine: an https Origin with one of them did not cross a tunnel. */
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];

class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      if (tooBig) return;   // keep draining so the client can read the 413
      size += c.length;
      if (size > BODY_MAX) { tooBig = true; chunks.length = 0; reject(new HttpError(413, "Request body too large.")); return; }
      chunks.push(c);
    });
    req.on("end", () => { if (!tooBig) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", reject);
  });
}

function cookieOf(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === COOKIE_NAME) return part.slice(i + 1).trim();
  }
  return undefined;
}

/**
 * `toolset` checks a personal token's scope rules against this hub's tools (design 2026-12-20-token-scope); the vault's
 * "changed" event already refreshes every session's tool list.
 */
export function createAdmin(
  core: Core, toolset: Toolset,
  o: {
    port: () => number;
    /**
     * Server (hub) mode: links use `publicBase`; its host and `lanHosts` (host[:port]) are accepted besides the local
     * ones; pages need the `owner`'s sign-in. `oauth` serves the OAuth endpoints: `store` is undefined when it could not
     * open (a locked vault; `unavailable` says why), `fetch` reads CIMD documents. `mcp` serves `/mcp` (absent while
     * the token store is unavailable: `/mcp` then answers 503 with the same reason).
     */
    server?: {
      publicBase?: string; lanHosts: string[]; owner: OwnerAccount;
      oauth?: { store?: OAuthStore; unavailable?: string; fetch: FetchLike; lookup?: LookupFn };
      mcp?: RemoteMcp;
      /** Serves `/node/*` (it answers 503 itself while its store is unavailable). */
      node?: NodeRoutes;
      /** The Attached PCs page (/nodes): the store (undefined while unavailable: `unavailable` says why) and the job streams to close on a disconnect. */
      nodes?: { store?: NodeStore; unavailable?: string; jobs?: JobHub };
      /** The daemon's one transport-key opener (shared with /node/* and the CLI); absent: the admin server opens its own. */
      transportKey?: () => Promise<TransportKey>;
    };
    /**
     * A PC attached to a hub (never set on a hub): its address, whether the job stream is up, and the cause (with
     * hub.fallback) while the hub cannot be reached. While the stream is up, the HTML pages that the hub also has answer
     * 302 to the hub (ruling R19); while standalone they are served here with a one-line banner. APIs, key entry and
     * approvals always stay local.
     */
    attached?: () => { hub: string; up: boolean; standalone?: string; fallback?: "local" | "fail" } | undefined;
    open?: (url: string) => Promise<boolean>; track?: <T>(p: Promise<T>) => Promise<T>; stopping?: () => boolean;
  },
): {
  handler(req: IncomingMessage, res: ServerResponse): void; links: AdminLinks; approvalUi: ApprovalUi;
  /** Server mode: the request carries a live owner session cookie (always false in local mode). */
  isOwner(req: IncomingMessage): boolean;
} {
  const auth = new AdminAuth(core.paths, core.clock, core.repairs.report, core.log);
  const isOwner = (req: IncomingMessage): boolean => o.server !== undefined && auth.scopeOf(cookieOf(req)) === "full";
  // A new owner password (setup code or `server set-password`) signs every browser out, sessions from local mode too.
  o.server?.owner.onPasswordChange(() => auth.clear());
  const srv = o.server;
  const oauth = srv?.oauth === undefined ? undefined : createOAuthRoutes({
    ...srv.oauth, owner: srv.owner, base: () => srv.publicBase, isOwner, clock: core.clock, audit: core.audit, log: core.log,
    extraRedirects: () => core.config.get().server.oauth.extra_redirects,
    // A locked or unreadable store gives no answer: the consent page then words it so that it is true either way.
    chatApproval: () => { try { return core.tradeSettings.get().chat_approval; } catch { return undefined; } },
  });
  /** Responses that get the "not encrypted" banner on their HTML (server mode over plain HTTP). */
  const banners = new WeakMap<ServerResponse, string>();
  const base = (): string => {
    if (o.server?.publicBase !== undefined) return o.server.publicBase;
    if (!o.port()) throw new Error("The admin page is not ready yet (its port is not known).");
    return `http://127.0.0.1:${o.port()}`;
  };
  const hosts = (): string[] => [`127.0.0.1:${o.port()}`, `localhost:${o.port()}`];
  // Host header values accepted (lower case) and the Origins accepted for writes.
  const allowedHosts = (): string[] => {
    const out = hosts();
    if (o.server?.publicBase !== undefined) out.push(new URL(o.server.publicBase).host.toLowerCase());
    for (const h of o.server?.lanHosts ?? []) out.push(h.toLowerCase());
    return out;
  };
  // Server mode also accepts the https form of the local and LAN origins (a TLS front on the LAN that keeps host:port).
  const allowedOrigins = (): string[] => {
    const schemes = o.server ? ["http", "https"] : ["http"];
    const out = schemes.flatMap((s) => hosts().map((h) => `${s}://${h}`));
    if (o.server?.publicBase !== undefined) out.push(new URL(o.server.publicBase).origin.toLowerCase());
    for (const h of o.server?.lanHosts ?? []) for (const s of schemes) out.push(`${s}://${h.toLowerCase()}`);
    return out;
  };

  /**
   * Server mode: the request may have crossed the tunnel, so key values must come sealed. True when its Host is the
   * public host, or when its Origin is an https one outside localhost: a tunnel set to rewrite Host to a local name
   * (cloudflared httpHostHeader, ngrok --host-header=rewrite) still shows its page's https Origin. Such a page always
   * has WebCrypto, so this never blocks a real user; plain-HTTP LAN and localhost origins stay plain.
   */
  const viaPublic = (req: IncomingMessage): boolean => {
    if (!o.server) return false;
    const b = o.server.publicBase;
    if (b !== undefined && (req.headers.host ?? "").toLowerCase() === new URL(b).host.toLowerCase()) return true;
    const origin = req.headers.origin;
    if (typeof origin !== "string") return false;
    let u: URL;
    try { u = new URL(origin); } catch { return false; }
    return u.protocol === "https:" && !LOOPBACK_NAMES.includes(u.hostname.toLowerCase());
  };
  /** server.secret_entry lan_only, and this request may have come through the tunnel (viaPublic). */
  const entryBlocked = (req: IncomingMessage): boolean =>
    o.server !== undefined && core.config.get().server.secret_entry === "lan_only" && viaPublic(req);
  // The hub's transport key, opened (made, the first time) on first use; a failure (a locked vault) is retried next time.
  // The daemon passes its own opener so the key is opened once for the admin page, /node/* and the CLI alike.
  let transport: Promise<TransportKey> | undefined;
  const openTransport = o.server?.transportKey ?? ((): Promise<TransportKey> => {
    transport ??= TransportKey.open(core.vault, core.redactor, (m) => core.log.warn(m)).catch((e: unknown) => {
      transport = undefined;
      throw e;
    });
    return transport;
  });
  const transportKey = (lang: Lang): Promise<TransportKey> => {
    return openTransport().catch((e: unknown) => {
      if (e instanceof SonbalError && e.cause === "vault_locked") {
        const why = core.vault.lockedReason;
        throw new HttpError(503, why ? `${text(lang).keysLocked} (${why})` : text(lang).keysLocked);
      }
      throw e;
    });
  };

  // The provider sends the browser back here; on a hub always the public address (the one registered with the provider).
  const callbackUrl = (): string => `${o.server?.publicBase ?? base()}${CONNECT_CALLBACK}`;
  core.oauth.callback = callbackUrl;
  const connectCallback = async (req: IncomingMessage, res: ServerResponse, url: URL, lang: Lang): Promise<void> => {
    const t = text(lang);
    if (entryBlocked(req)) return html(res, 403, (n) => messagePage(lang, t.lanOnly, n));
    const err = url.searchParams.get("error") ?? undefined;
    try {
      const done = await core.oauth.finish(url.searchParams.get("state") ?? "", url.searchParams.get("code") ?? undefined, err === undefined ? undefined : `${err}${url.searchParams.get("error_description") ? `: ${url.searchParams.get("error_description")}` : ""}`);
      return html(res, 200, (n) => messagePage(lang, t.signInDone, n, `${done.connector} (${done.profile})${done.scopes?.length ? ` · ${done.scopes.join(" ")}` : ""}`));
    } catch (e) {
      return html(res, 400, (n) => messagePage(lang, t.signInFailed, n, core.redactor.redact(e instanceof Error ? e.message : String(e))));
    }
  };

  // A link opened on this machine (every full one is) does not go out and back through the tunnel when a person sees this
  // screen: the page opens while the tunnel is down too.
  const ownBase = (): string => {
    if (!o.server || !hasScreen()) return base();
    const { host } = listenAddress(core.config.get());
    return ["127.0.0.1", "localhost", "0.0.0.0", "::"].includes(host) ? `http://127.0.0.1:${o.port()}` : base();
  };
  const approvalsPath = (id?: string): string => (id === undefined ? "/approvals" : `/approvals#${encodeURIComponent(id)}`);
  const links: AdminLinks = {
    secretUrl(connector, profile, fields, opts) {
      const q = new URLSearchParams();
      if (profile !== undefined) q.set("profile", profile);
      if (fields?.length) q.set("fields", fields.join(","));
      for (const [f, v] of Object.entries(opts?.prefill ?? {})) q.set(`prefill_${f}`, v);
      const target = `/secrets/${encodeURIComponent(connector)}${q.size ? `?${q}` : ""}`;
      return `${opts?.base ?? (opts?.full ? ownBase() : base())}/?t=${auth.oneTime(target, opts?.full ? "full" : "keys")}`;
    },
    connectUrl(connector, profile, opts) {
      const q = new URLSearchParams();
      if (profile !== undefined) q.set("profile", profile);
      const target = `${CONNECT_PREFIX}${encodeURIComponent(connector)}${q.size ? `?${q}` : ""}`;
      return `${opts?.base ?? (opts?.full ? ownBase() : base())}/?t=${auth.oneTime(target, opts?.full ? "full" : "keys")}`;
    },
    open: o.open ?? openUrl,
    adminUrl: () => `${ownBase()}/?t=${auth.oneTime("/", "full")}`,
    allowUrl: () => `${ownBase()}/?t=${auth.oneTime("/allow", "full")}`,
    approvalUrl: (id) => `${ownBase()}/?t=${auth.oneTime(approvalsPath(id), "full")}`,
  };

  // What the core uses for a waiting trade. The answer's url is the bare page address (no token: a client must never
  // hold a link that can approve); the daemon opens its own full link on this computer, coalesced.
  let openedAt: number | undefined;
  const approvalUi: ApprovalUi = {
    url: (id, at) => `${at ?? base()}${approvalsPath(id)}`,
    publicUrl: (id) => (o.server?.publicBase === undefined ? undefined : `${o.server.publicBase}${approvalsPath(id)}`),
    async open(id) {
      const now = core.clock.now();
      const othersWait = core.approvals.pending().some((a) => a.id !== id);
      if (openedAt !== undefined && now - openedAt < OPEN_EVERY_MS && othersWait) {
        core.log.info(`approval ${id}: the approvals page opened ${Math.round((now - openedAt) / 1000)} s ago lists it; not opened again`);
        return true;
      }
      openedAt = now;   // set before the open starts, so approvals made meanwhile do not open a tab each
      let started = false;
      try {
        started = await links.open(links.approvalUrl(id));
        return started;
      } finally {
        if (!started) openedAt = undefined;
      }
    },
  };

  function send(res: ServerResponse, status: number, type: string, body: string, nonce?: string, headers: Record<string, string | string[]> = {}): void {
    res.writeHead(status, {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...(nonce ? {
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      } : {}),
      ...headers,
    });
    res.end(body);
  }
  const json = (res: ServerResponse, status: number, v: unknown): void => send(res, status, "application/json", JSON.stringify(v));
  const html = (res: ServerResponse, status: number, make: (nonce: string) => string): void => {
    const nonce = randomBytes(16).toString("base64");
    const banner = banners.get(res);
    const page = make(nonce);
    send(res, status, "text/html", banner === undefined ? page : page.replace("<main>", `<main>${banner}`), nonce);
  };
  const redirect = (res: ServerResponse, location: string): void => send(res, 302, "text/plain", "", undefined, { location });
  // Approval and trade-settings output goes through the redactor once more before it leaves (the store already
  // redacted the summaries; a key registered since then is masked too).
  const safeJson = (res: ServerResponse, status: number, v: unknown): void =>
    send(res, status, "application/json", core.redactor.redact(JSON.stringify(v)));
  const safeHtml = (res: ServerResponse, status: number, make: (nonce: string) => string): void =>
    html(res, status, (n) => core.redactor.redact(make(n)));

  const zone = (): string => core.config.get().timezone;
  const local = (ms: number): string => stamp(ms, zone()).local;

  /** What the page and GET /api/approvals show of an approval: no request, no hash, the result's outcome only. */
  function row(a: Approval): ApprovalRow {
    const d = a.description;
    const r = a.result;
    return {
      id: a.id, summary: String(d.summary), kind: String(d.kind),
      ...(Array.isArray(d.details) && d.details.length > 0 ? { details: d.details.map((x) => ({ name: String(x.name), value: String(x.value) })) } : {}),
      ...(d.amount ? { amount: { currency: d.amount.currency, value: d.amount.value, ...(d.amount.estimated ? { estimated: true } : {}) } } : {}),
      connector: a.connector, tool: a.tool, session: { client: a.session.client, route: a.session.route }, status: a.status,
      created: local(a.created), expires: local(a.expires),
      ...(a.status === "pending" ? { left_s: Math.max(0, Math.ceil((a.expires - core.clock.now()) / 1000)) } : {}),
      ...(a.decided ? { decided: { by: a.decided.by, decision: a.decided.decision, at: local(a.decided.at), ...(a.decided.note !== undefined ? { note: a.decided.note } : {}) } } : {}),
      ...(a.note !== undefined ? { note: a.note } : {}),
      ...(r ? { result: outcome(r, true) } : {}),
    };
  }

  /** A result's outcome: ok, cause and where the full answer is audited (the error text too, for the page). */
  function outcome(r: Envelope, withError: boolean): NonNullable<ApprovalRow["result"]> {
    return {
      ok: r.ok === true,
      ...(typeof r.cause === "string" ? { cause: r.cause } : {}),
      ...(withError && typeof r.error === "string" ? { error: r.error.slice(0, ERROR_SHOWN_MAX) } : {}),
      ...(typeof r.audit_id === "string" ? { audit_id: r.audit_id } : {}),
    };
  }

  function queue(): { pending: ApprovalRow[]; history: ApprovalRow[] } {
    const pending = core.approvals.pending();
    const history = core.approvals.recent(HISTORY_MAX + pending.length).filter((a) => a.status !== "pending").slice(0, HISTORY_MAX);
    // A trade asked for twice (e.g. a client that timed out and retried) shows as two waiting cards: both are marked.
    const twin = (a: Approval, b: Approval): boolean => a.id !== b.id && a.connector === b.connector
      && (a.description.summary === b.description.summary || a.hash === b.hash);
    const rows = pending.map((a) => ({ ...row(a), ...(pending.some((b) => twin(a, b)) ? { possible_duplicate: true as const } : {}) }));
    return { pending: rows, history: history.map(row) };
  }

  /** An external MCP server's row on the keys page: its process state, tool count, last error, confirmation. */
  function mcpRow(id: string): NonNullable<ConnectorRow["mcp"]> {
    const entry = core.mcpCatalog.get(id), st = core.mcp.state(id);
    const error = entry?.error ?? st.last_error;
    return { state: st.status, tools: entry?.tools.length ?? 0, ...(error !== undefined ? { error } : {}), waits: core.mcpCatalog.needsConfirm(id) };
  }

  function parseJson(body: string): unknown {
    try { return JSON.parse(body); } catch { throw new HttpError(400, "The request body is not valid JSON."); }
  }

  const needJson = (req: IncomingMessage): void => {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Send application/json.");
  };

  /** POST /api/approvals/<id>: the one way a person decides a trade outside the chat. */
  async function decide(id: string, body: string): Promise<{ id: string; status: string; result?: NonNullable<ApprovalRow["result"]> }> {
    const parsed = parseJson(body);
    const decision = isPlain(parsed) && Object.keys(parsed).length === 1 ? parsed.decision : undefined;
    if (decision !== "approve" && decision !== "reject") {
      throw new HttpError(400, `The body must be {"decision": "approve"} or {"decision": "reject"}; nothing was decided.`);
    }
    const before = core.approvals.get(id);
    if (!before) throw new HttpError(404, `Unknown approval "${id}"; nothing was decided.`);
    let after: Approval | undefined;
    let refused: SonbalError | undefined;
    let broke: unknown;
    try {
      after = await core.approvals.decide(id, decision, "admin", "decided in the admin page");
    } catch (e) {
      if (!(e instanceof SonbalError) || e.cause !== "bad_request") { broke = e; throw e; }
      refused = e;
    } finally {
      const now = after ?? core.approvals.get(id);
      const failed = refused !== undefined || after === undefined;
      const why = refused ? refused.message : broke !== undefined ? errorText(broke) : "the decision did not complete";
      try {
        // A decision that was refused or broke records no method or decision: only an accepted one does.
        await core.audit.write({
          session: ADMIN_SESSION, tool: "admin_approvals", connector: before.connector, effect: "admin",
          result: failed ? { ok: false, ...(refused ? { cause: "bad_request" as const } : {}), error: why } : { ok: true },
          note: failed ? `${decision} ${id} ${refused ? "refused" : "failed"}: ${why}` : `${decision} ${id}: ${now?.status ?? "unknown"}`,
          approval: failed
            ? { id, ...(now ? { status: now.status } : {}) }
            : { id, method: "admin", decision, ...(now ? { status: now.status } : {}), ...(now?.decided ? { decided_at: new Date(now.decided.at).toISOString() } : {}) },
        });
      } catch (e) {
        core.log.error(`audit write for an admin approval decision failed: ${errorText(e)}`);
      }
    }
    if (refused) throw new HttpError(409, refused.message, { status: core.approvals.get(id)?.status });
    const a = after!;
    return { id: a.id, status: a.status, ...(a.result ? { result: outcome(a.result, false) } : {}) };
  }

  /** POST /api/settings/trades: validated as a whole; nothing is saved when any field is wrong. */
  async function saveTradeSettings(body: string, lang: Lang): Promise<{ ok: true; settings: TradeSettings }> {
    let parsed = parseJson(body);
    // A stale page (opened before chat_approval existed) sends no such field: the stored value stays, it is never loosened.
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("chat_approval" in parsed)) {
      let current: TradeSettings["chat_approval"] | undefined;
      try { current = core.tradeSettings.get().chat_approval; } catch { current = undefined; }
      if (current !== undefined) parsed = { ...parsed, chat_approval: current };
    }
    let clean: TradeSettings;
    try { clean = parseTradeSettings(parsed); } catch (e) {
      if (e instanceof SonbalError) throw new HttpError(400, e.message);
      throw e;
    }
    let failure: string | undefined;
    try {
      await core.tradeSettings.set(clean);
    } catch (e) {
      failure = errorText(e);
      if (e instanceof SonbalError && e.cause === "vault_locked") throw new HttpError(503, lockedText(lang));
      throw e;
    } finally {
      // The values are settings, not keys, so the record carries them as they were saved.
      try {
        await core.audit.write({
          session: ADMIN_SESSION, tool: "admin_trade_settings", effect: "admin",
          result: failure ? { ok: false, error: failure } : { ok: true },
          note: `trade approval settings ${failure ? `not saved (${failure})` : "saved"}: ${JSON.stringify(clean)}`,
        });
      } catch (e) {
        core.log.error(`audit write for admin trade settings failed: ${errorText(e)}`);
      }
    }
    core.log.info(`trade approval settings saved in the admin page: approval ${clean.approval}`);
    return { ok: true, settings: clean };
  }

  /** POST /api/locks {key, locked}: locks or unlocks one setting; every change is audited. */
  async function changeLock(body: string, lang: Lang): Promise<{ ok: true; locks: Record<string, string> }> {
    const parsed = parseJson(body);
    const b = (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}) as Record<string, unknown>;
    if (typeof b.key !== "string" || typeof b.locked !== "boolean") throw new HttpError(400, 'Send {"key": "<setting>", "locked": true|false}.');
    const key = b.key, locked = b.locked;
    let failure: string | undefined;
    try {
      await core.locks.set(key, locked);
    } catch (e) {
      failure = errorText(e);
      if (e instanceof SonbalError && e.cause === "vault_locked") throw new HttpError(503, lockedText(lang));
      if (e instanceof SonbalError && e.cause === "bad_request") throw new HttpError(400, e.message);
      throw e;
    } finally {
      try {
        await core.audit.write({
          session: ADMIN_SESSION, tool: "lock", effect: "admin",
          result: failure ? { ok: false, error: failure } : { ok: true },
          note: `${JSON.stringify({ key, locked })} ${locked ? "locked" : "unlocked"}${failure ? ` (not saved: ${failure})` : ""}`,
        });
      } catch (e) {
        core.log.error(`audit write for admin lock failed: ${errorText(e)}`);
      }
    }
    core.log.info(`setting ${key} ${locked ? "locked" : "unlocked"} in the admin page`);
    return { ok: true, locks: core.locks.get() };
  }

  /** GET /locks: every lockable setting with the config.yaml value, the strict value and the lock state. */
  function locksView(): Array<{ key: string; file: string; strict: string; locked: boolean }> {
    const locks = core.locks.get();
    const file = core.config.fileConfig() as unknown as Record<string, unknown>;
    return Object.entries(LOCKABLE).map(([key, strict]) => {
      let v: unknown = file;
      for (const p of key.split(".")) v = v && typeof v === "object" ? (v as Record<string, unknown>)[p] : undefined;
      return { key, file: v === undefined ? "-" : String(v), strict, locked: Object.hasOwn(locks, key) };
    });
  }

  /** GET /settings/trades: the stored values, or the defaults with a warning when the stored ones are unreadable. */
  function settingsPage(res: ServerResponse, lang: Lang, full: boolean): void {
    const t = text(lang);
    let s: TradeSettings;
    let warning: string | undefined;
    try {
      s = core.tradeSettings.get();
    } catch (e) {
      if (e instanceof SonbalError && e.cause === "vault_locked") return safeHtml(res, 503, (n) => messagePage(lang, t.tradeSettings, n, lockedText(lang)));
      if (!(e instanceof SonbalError)) throw e;
      s = structuredClone(DEFAULT_TRADE_SETTINGS);
      warning = t.unreadable;
    }
    return safeHtml(res, 200, (n) => tradeSettingsPage(lang, s, n, { warning, pending: core.approvals.pending().length, full, hub: o.server !== undefined }));
  }

  /** One localized sentence for a locked vault, with the vault's own reason (not a second "the vault is locked"). */
  function lockedText(lang: Lang): string {
    const why = core.vault.lockedReason;
    return why ? `${text(lang).locked} (${why})` : text(lang).locked;
  }

  /**
   * POST /api/secrets {connector, profile?, values?: {field: string}, sealed?: {field: Sealed}}. Sealed values are opened
   * here (each bound to its "<connector>\n<field>" slot) before anything is stored; through the public host only sealed
   * values are accepted (see the top of this file).
   */
  async function store(req: IncomingMessage, body: string, lang: Lang, full: boolean): Promise<{ stored: string[] }> {
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new HttpError(400, "The request body is not valid JSON."); }
    if (!isPlain(parsed)) throw new HttpError(400, "The request body must be a JSON object.");
    const connector = parsed.connector;
    const ids = core.registry.list().map((c) => c.def.id);
    const def = typeof connector === "string" ? credentialsOf(core, connector) : undefined;
    if (typeof connector !== "string" || !def) throw new HttpError(400, `Unknown connector. Connectors: ${ids.join(", ") || "none"}.`, { connectors: ids });
    if (connector === SITE_NS && o.server && !hasScreen()) throw new HttpError(400, SITE_HUB);
    const profile = parsed.profile === undefined || parsed.profile === "" ? DEFAULT_PROFILE : parsed.profile;
    if (typeof profile !== "string" || !PROFILE_PATTERN.test(profile)) throw new HttpError(400, `Invalid profile name: use letters, digits, "_" and "-".`);
    const plain = parsed.values ?? {};
    const sealed = parsed.sealed ?? {};
    if (!isPlain(plain) || (parsed.values === undefined && parsed.sealed === undefined)) {
      throw new HttpError(400, "values must be an object of field name to value.");
    }
    if (!isPlain(sealed)) throw new HttpError(400, "sealed must be an object of field name to sealed value.");
    // Local mode has no transport key (and needs none: it is served on 127.0.0.1 only).
    if (!o.server && Object.keys(sealed).length > 0) throw new HttpError(400, "Sealed values are accepted in server mode only; send values.");
    // Through the tunnel a plain value would have crossed the tunnel provider in the clear: refused, whatever it holds.
    if (viaPublic(req) && Object.keys(plain).length > 0) throw new HttpError(400, text(lang).plainRefused);
    let pageEntry = parsed.page_entry;
    if (pageEntry !== undefined && typeof pageEntry !== "boolean") throw new HttpError(400, "page_entry must be true or false.");
    if (pageEntry !== undefined && connector === SITE_NS) throw new HttpError(400, "Page entry is a setting of connector keys, not of site sign-ins.");
    // Whether browser tools may type a connector's keys into a page is the user's decision: a keys-only session (the link an assistant holds) cannot take it.
    if (pageEntry !== undefined && !full) throw new HttpError(403, text(lang).keysOnly);
    // Only a change is recorded.
    if (typeof pageEntry === "boolean" && (core.vault.kvGet(PAGE_ENTRY_NS, connector)?.value === "on") === pageEntry) pageEntry = undefined;
    const declared = Object.keys(def.credentials);
    const undeclared = [...Object.keys(plain), ...Object.keys(sealed)].filter((f) => !declared.includes(f));
    if (undeclared.length) throw new HttpError(400, `${connector} has no credential field ${undeclared.join(", ")}. Fields: ${declared.join(", ") || "none"}.`, { fields: declared });
    const twice = Object.keys(plain).filter((f) => Object.hasOwn(sealed, f));
    if (twice.length) throw new HttpError(400, `${twice.join(", ")} came both plain and sealed; send each field once.`);
    const given: Array<[string, unknown]> = Object.entries(plain);
    for (const [f, v] of Object.entries(plain)) if (typeof v !== "string") throw new HttpError(400, `The value of ${f} must be a string.`);
    if (Object.keys(sealed).length > 0) {
      const key = await transportKey(lang);
      for (const [f, s] of Object.entries(sealed)) {
        let opened: string;
        try {
          opened = key.open(s, sealContext(connector, f));
        } catch (e) {
          if (!(e instanceof SealError)) throw e;
          core.log.warn(`admin key entry: the sealed value for ${connector}.${f} was refused (${e.message})`);
          throw new HttpError(400, text(lang).sealedBad.replace("{f}", f).replace("{why}", e.message));
        }
        // Masked from here on (a non-secret field, such as an account alias, is shown like any setting).
        if (def.credentials[f]!.secret ?? true) core.redactor.register(opened.trim());
        given.push([f, opened]);
      }
    }
    const entries: Array<[string, string]> = [];
    for (const [f, v] of given as Array<[string, string]>) {
      // A pasted key often carries a space or line break at either end, which upstream rejects as a wrong key.
      const value = v.trim();
      if (value !== "") entries.push([f, value]);
    }
    // Where a sign-in may be typed is the user's decision too (I2): a keys-only session cannot change a site's origins
    // (the same lines again change nothing and pass).
    if (connector === SITE_NS && !full) {
      const lines = (v: string | undefined): string => (v ?? "").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).join("\n");
      const given = entries.find(([f]) => f === "origins")?.[1];
      if (given !== undefined && lines(given) !== lines(core.vault.resolveField(SITE_NS, profile, "origins")?.value)) throw new HttpError(403, text(lang).originsKeysOnly);
    }
    if (entries.length === 0 && pageEntry === undefined && parsed.page_entry === undefined) throw new HttpError(400, "No values to store: every field was empty.");
    const expiry = entries.find(([f]) => f === KEY_EXPIRES)?.[1];
    if (expiry !== undefined && !validExpiryDate(expiry)) throw new HttpError(400, EXPIRY_FORMAT_ERROR);
    // New keys without a date: the old date belonged to the old keys (design 8 section 7), so it goes.
    const dropExpiry = expiry === undefined && Object.hasOwn(def.credentials, KEY_EXPIRES)
      && entries.some(([f]) => f !== KEY_EXPIRES && (def.credentials[f]!.secret ?? true))
      && core.vault.list(connector).some((e) => e.profile === profile && e.field === KEY_EXPIRES);
    const stored: string[] = [];
    let failure: string | undefined;
    // An attached PC keeps no connector keys of its own: they go to the hub's vault, sealed, or nowhere (site sign-ins
    // stay here: the browser on this PC types them).
    const onHub = !o.server && connector !== SITE_NS && entries.length > 0 && keysOnHub(core);
    if (onHub) {
      try {
        const clear = dropExpiry ? [KEY_EXPIRES] : [];
        stored.push(...(await storeKeysOnHub(core, connector, profile, entries, clear)).map((x) => `${x} (on the hub)`));
      } catch (e) {
        failure = errorText(e);
        await core.audit.write({
          session: { client: "admin", id: "admin", route: "admin" }, tool: "admin_secrets", connector, effect: "admin",
          note: `stored nothing on the hub; failed: ${failure}`,
        }).catch(() => {});
        throw new HttpError(e instanceof AttachError && e.unreachable ? 503 : 502,
          `The keys were not stored: this PC keeps its keys on the hub, and the hub said: ${failure.replace(/\.+$/, "")}. Nothing was stored on this PC either; try again once the hub answers`);
      }
      entries.length = 0;
    }
    try {
      for (const [f, v] of entries) {
        // vault.set registers a secret value with the redactor before anything else can print it.
        await core.vault.set(connector, profile, f, v, { source: "admin", secret: def.credentials[f]!.secret ?? true });
        stored.push(`${connector}.${profile}.${f}`);
      }
      if (dropExpiry && !onHub) { await core.vault.delete(connector, profile, KEY_EXPIRES); stored.push(`${connector}.${profile}.${KEY_EXPIRES} cleared (new keys without a date)`); }
      if (!onHub && connector !== SITE_NS) fillAfterStore(core, connector, profile, entries.map(([f]) => f));
      // Whether browser tools may type this connector's keys into a page: the user's decision, taken here only.
      if (pageEntry === true) { await core.vault.kvSet(PAGE_ENTRY_NS, connector, "on"); stored.push(`page entry on for ${connector}`); }
      else if (pageEntry === false) { await core.vault.kvDelete(PAGE_ENTRY_NS, connector); stored.push(`page entry off for ${connector}`); }
    } catch (e) {
      failure = errorText(e);
    } finally {
      try {
        await core.audit.write({
          session: { client: "admin", id: "admin", route: "admin" }, tool: "admin_secrets", connector, effect: "admin",
          note: `stored ${stored.join(", ") || "nothing"}${Object.keys(sealed).length ? " (sealed in the browser)" : ""}${failure ? `; failed: ${failure}` : ""}`,
        });
      } catch (e) {
        core.log.error(`audit write for admin key entry failed: ${errorText(e)}`);
      }
    }
    if (failure) throw new HttpError(503, `Could not store the key: ${failure}`, { stored });
    return { stored };
  }

  // ---- server mode: remote access (design 6.4) ---------------------------------------------------------------------

  /**
   * The Remote page's data. public_url, lan_hosts and the token lifetimes are the ones the hub runs with (read at
   * start); when config.yaml now says otherwise, restart_to_apply names them. Grants carry no token or hash material.
   */
  function remoteView(srv: NonNullable<typeof o.server>): RemoteView {
    const cfg = core.config.get().server;
    const store = srv.oauth?.store;
    const configured = { access_s: cfg.oauth.access_ttl_s, refresh_days: cfg.oauth.refresh_ttl_days };
    const lifetimes = store?.lifetimes() ?? configured;
    const restart = [
      ...(publicBase(core.config.get()) !== srv.publicBase ? ["server.public_url"] : []),
      ...(cfg.lan_hosts.join("\n") !== srv.lanHosts.join("\n") ? ["server.lan_hosts"] : []),
      ...(lifetimes.access_s !== configured.access_s ? ["server.oauth.access_ttl_s"] : []),
      ...(lifetimes.refresh_days !== configured.refresh_days ? ["server.oauth.refresh_ttl_days"] : []),
    ];
    return {
      ...(srv.publicBase === undefined ? {} : { public_url: srv.publicBase, mcp_url: `${srv.publicBase}${MCP_PATH}` }),
      secret_entry: cfg.secret_entry, lan_hosts: [...srv.lanHosts], token_lifetimes: lifetimes,
      extra_redirects: cfg.oauth.extra_redirects.map((uri) => ({ uri, usable: validExtraRedirect(uri) })),
      store: store ? { available: true } : { available: false, reason: storeDownReason(srv) },
      apps: (store?.grants() ?? []).map((g) => ({
        id: g.id, client: clientLabel(g), client_id: g.client_id, scope: g.scope, created: local(g.created), last_used: local(g.last_used),
        ...(g.personal ? { personal: true as const, expires: local(g.expires!) } : {}),
        ...(g.limits ? { limits: g.limits } : {}),
      })),
      ...(restart.length ? { restart_to_apply: restart } : {}),
    };
  }

  /** Why the token store is missing: the classified reason the daemon gave (never a raw error text). */
  const storeDownReason = (srv: NonNullable<typeof o.server>): string => srv.oauth?.unavailable ?? "the token store did not open";

  /** POST /api/remote/revoke {grant} or {all: true}: ends connections; one oauth_revoke audit record either way. */
  async function disconnect(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; ended: Array<{ id: string; client: string }> }> {
    const parsed = parseJson(body);
    const one = isPlain(parsed) && Object.keys(parsed).length === 1 ? parsed : undefined;
    const all = one?.all === true;
    const grant = typeof one?.grant === "string" ? one.grant : undefined;
    if (!all && grant === undefined) throw new HttpError(400, `The body must be {"grant": "<id>"} or {"all": true}; nothing was disconnected.`);
    const store = srv.oauth?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", storeDownReason(srv)));
    const r = await endConnections(store, all ? { all: true } : { grant: grant! }, {
      where: "on the admin page", session: ADMIN_SESSION, audit: core.audit, log: core.log,
    });
    if (!r.ok) throw new HttpError(r.cause === "unknown_grant" ? 404 : 503, r.message);
    return r;
  }

  /**
   * POST /api/remote/token {name, days?}: issues a personal token for an app that cannot sign in with OAuth. The
   * answer carries the token once; nothing else ever shows it again. One oauth_token_issue audit record.
   */
  async function issueToken(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; token: string; id: string; client: string; expires: string; mcp_url?: string }> {
    const parsed = parseJson(body);
    const keys = isPlain(parsed) ? Object.keys(parsed) : [];
    if (!isPlain(parsed) || typeof parsed.name !== "string" || (parsed.days !== undefined && typeof parsed.days !== "number")
      || keys.some((k) => !["name", "days", "allow", "deny", "per_minute"].includes(k))) {
      throw new HttpError(400, `The body must be {"name": "<app>", "days": <1-3650>, "allow": "<rules, one a line>" or "deny": "<rules>", "per_minute": <n>} (all but name optional); nothing was issued.`);
    }
    const limits = scopeFromBody(parsed, "issued");
    const store = srv.oauth?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", storeDownReason(srv)));
    const r = await issuePersonalToken(store, parsed.name, parsed.days as number | undefined, {
      where: "on the admin page", session: ADMIN_SESSION, audit: core.audit, log: core.log,
    }, limits ?? undefined);
    if (!r.ok) throw new HttpError(r.cause === "bad_request" ? 400 : 503, r.message);
    return {
      ok: true, token: r.token, id: r.id, client: r.client, expires: local(r.expires),
      ...(srv.publicBase === undefined ? {} : { mcp_url: `${srv.publicBase}${MCP_PATH}` }),
    };
  }

  /**
   * The scope a token body asks for (design 2026-12-20-token-scope): undefined when it names none, null when `allow` is
   * empty (the scope is removed: no limit), else the rules read against this hub. A bad rule is a 400 naming it. `deny`
   * is the other kind of list (design 2026-12-23-token-deny); empty, it holds only the calls a minute.
   */
  function scopeFromBody(b: Record<string, unknown>, done: string): TokenLimits | null | undefined {
    if (b.allow === undefined && b.deny === undefined && b.per_minute === undefined) return undefined;
    if (b.allow !== undefined && b.deny !== undefined) throw new HttpError(400, `Give allow or deny, not both; nothing was ${done}.`);
    if (b.deny !== undefined && typeof b.deny !== "string") throw new HttpError(400, `deny is the rules as text, one a line; nothing was ${done}.`);
    const allow = b.allow === undefined ? undefined : Array.isArray(b.allow) && b.allow.every((x) => typeof x === "string") ? b.allow.join("\n") : b.allow;
    if (allow !== undefined && typeof allow !== "string") throw new HttpError(400, `allow is the rules as text, one a line; nothing was ${done}.`);
    const per = b.per_minute === null || b.per_minute === "" ? undefined : b.per_minute;
    if (per !== undefined && typeof per !== "number") throw new HttpError(400, `per_minute is a number of calls, or empty for no limit; nothing was ${done}.`);
    if (b.deny !== undefined) {
      if (b.deny.trim() === "" && per === undefined) return null;
      const r = readDeny(b.deny, per, toolset.scopeKnown());
      if (!r.ok) throw new HttpError(400, `${r.message} Nothing was ${done}.`);
      return r.limits;
    }
    if (allow === undefined || allow.trim() === "") {
      if (per !== undefined) throw new HttpError(400, `Calls a minute go with a scope: give the allowed tools too; nothing was ${done}.`);
      return null;
    }
    const r = readScope(allow, per, toolset.scopeKnown());
    if (!r.ok) throw new HttpError(400, `${r.message} Nothing was ${done}.`);
    return r.limits;
  }

  /** POST /api/remote/token/edit {grant, name?, days?, allow?, per_minute?}: renames a personal token, gives it a new expiry from now, or changes its scope. */
  async function editToken(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; id: string; client: string; expires: string }> {
    const p = parseJson(body);
    const keys = isPlain(p) ? Object.keys(p) : [];
    if (!isPlain(p) || typeof p.grant !== "string" || (p.name !== undefined && typeof p.name !== "string") || (p.days !== undefined && typeof p.days !== "number")
      || keys.some((k) => !["grant", "name", "days", "allow", "deny", "per_minute"].includes(k))) {
      throw new HttpError(400, `The body must be {"grant": "<id>", "name": "<app>", "days": <1-3650>, "allow": "<rules>" ("" removes the scope) or "deny": "<rules>", "per_minute": <n> or null}; nothing was changed.`);
    }
    const limits = scopeFromBody(p, "changed");
    const store = srv.oauth?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", storeDownReason(srv)));
    const r = await editPersonalToken(store, p.grant, {
      ...(p.name === undefined ? {} : { name: p.name as string }), ...(p.days === undefined ? {} : { days: p.days as number }),
      ...(limits === undefined ? {} : { limits }),
    }, { where: "on the admin page", session: ADMIN_SESSION, audit: core.audit, log: core.log });
    if (!r.ok) throw new HttpError(r.cause === "bad_request" ? 400 : r.cause === "unknown_token" ? 404 : 503, r.message);
    return { ok: true, id: r.id, client: r.client, expires: local(r.expires) };
  }

  // ---- server mode: attached PCs (design 6.5) ---------------------------------------------------------------------

  const nodesDown = (srv: NonNullable<typeof o.server>): string => srv.nodes?.unavailable ?? "the node store did not open";
  const needNodes = (srv: NonNullable<typeof o.server>, lang: Lang): NodeStore => {
    const store = srv.nodes?.store;
    if (!store) throw new HttpError(503, text(lang).storeDown.replace("{why}", nodesDown(srv)));
    return store;
  };

  /** The Attached PCs page's data: no token and no hash. */
  function nodesView(srv: NonNullable<typeof o.server>): NodesView {
    const store = srv.nodes?.store;
    return {
      store: store ? { available: true } : { available: false, reason: nodesDown(srv) },
      nodes: (store?.list() ?? []).map((n) => ({
        id: n.id, name: n.name, version: n.version, paired: local(n.paired_at),
        ...(n.last_seen === undefined ? {} : { last_signal: local(n.last_seen) }), connected: srv.nodes?.jobs?.connected(n.id) ?? false,
      })),
    };
  }

  async function auditNodes(tool: "admin_nodes_pair_code" | "admin_nodes_revoke", note: string): Promise<void> {
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool, effect: "admin", note });
    } catch (e) {
      core.log.error(`audit write for ${tool} failed: ${errorText(e)}`);
    }
  }

  /** POST /api/nodes/pair-code: a single-use code for a PC to attach with (shown once; never on the page itself). */
  async function newPairCode(srv: NonNullable<typeof o.server>, lang: Lang): Promise<{ ok: true; code: string; expires_in_s: number }> {
    const { code } = needNodes(srv, lang).pairCode();
    core.log.info("a PC pairing code was issued (admin page)");
    await auditNodes("admin_nodes_pair_code", `issued a PC pairing code on the admin page (single use, valid ${PAIR_TTL_MS / 60_000} minutes)`);
    return { ok: true, code, expires_in_s: PAIR_TTL_MS / 1000 };
  }

  /** POST /api/nodes/revoke {id}: the node's token stops working and its job stream closes (as `server nodes --revoke`). */
  async function disconnectNode(srv: NonNullable<typeof o.server>, body: string, lang: Lang): Promise<{ ok: true; revoked: { id: string; name: string } }> {
    const parsed = parseJson(body);
    const id = isPlain(parsed) && Object.keys(parsed).length === 1 && typeof parsed.id === "string" ? parsed.id : undefined;
    if (id === undefined) throw new HttpError(400, `The body must be {"id": "<node id>"}; nothing was disconnected.`);
    const store = needNodes(srv, lang);
    const n = store.list().find((x) => x.id === id);
    if (!n || !store.revoke(id)) throw new HttpError(404, "No attached PC has that id; nothing was disconnected.");
    srv.nodes?.jobs?.drop(id);
    core.log.info(`PC "${n.name}" (node ${id}) was disconnected on the admin page`);
    await auditNodes("admin_nodes_revoke", `disconnected attached PC "${n.name}" (node ${id}) on the admin page; its token no longer works`);
    return { ok: true, revoked: { id, name: n.name } };
  }

  // ---- the browser extension (design 4, 7) -------------------------------------------------------------

  /** The user's own browser may be on this machine: a PC, or a hub with a screen. */
  const ownBrowser = !o.server || hasScreen();

  /** The Browser extension page's data: pairings, waiting extensions and the install steps; no token, no hash. */
  function extensionPageView(lang: Lang): ExtensionPageView {
    const v = extensionView(core.extension, { dir: core.paths.extensionDir, port: core.extension.port ?? 0 });
    return {
      ...v,
      pairings: v.pairings.map((p) => ({ ...p, last_seen: local(p.last_seen) })),
      pending: v.pending.map((p) => ({ ...p, at: local(p.at) })),
      guide: installGuide(lang, core.paths.extensionDir, `${extensionsPage("chrome")} (Edge: ${extensionsPage("edge")})`),
    };
  }

  /**
   * POST /api/extension {action, key | id, profile?}: accept or reject a waiting extension (key), or pin, unpin, set the
   * profile of or remove a pairing (id). Every change is audited.
   */
  async function changeExtension(body: string): Promise<{ ok: true; done: string }> {
    const parsed = parseJson(body);
    const b = isPlain(parsed) ? parsed : {};
    const action = b.action, key = b.key, id = b.id;
    const hub = core.extension;
    const pairing = typeof id === "string" ? hub.pairings.get(id) : undefined;
    const needPairing = (): NonNullable<typeof pairing> => {
      if (!pairing) throw new HttpError(404, "No pairing has that id; nothing was changed.");
      return pairing;
    };
    let done: string;
    switch (action) {
      case "accept": {
        if (typeof key !== "string") throw new HttpError(400, 'Send {"action": "accept", "key": "<pending key>"}.');
        const p = hub.accept(key);
        if (!p) throw new HttpError(404, "That extension is no longer waiting (its browser closed or it disconnected); nothing was paired.");
        done = `accepted the browser extension ${p.name}`;
        break;
      }
      case "reject": {
        if (typeof key !== "string") throw new HttpError(400, 'Send {"action": "reject", "key": "<pending key>"}.');
        if (!hub.reject(key)) throw new HttpError(404, "That extension is no longer waiting; nothing was rejected.");
        done = "rejected a waiting browser extension";
        break;
      }
      case "pin": { const p = needPairing(); hub.pairings.pin(p.id); done = `made ${p.name} the default browser extension`; break; }
      case "unpin": {
        const p = needPairing();
        if (hub.pairings.pinned() === p.id) hub.pairings.pin(undefined);
        done = `${p.name} is no longer the default browser extension`;
        break;
      }
      case "profile": {
        const p = needPairing();
        if (!isProfileName(b.profile)) throw new HttpError(400, 'The profile must be a browser profile folder name such as "Default" or "Profile 1"; nothing was changed.');
        hub.pairings.setProfile(p.id, b.profile);
        done = `set the browser profile of ${p.name} to ${b.profile}`;
        break;
      }
      case "remove": { const p = needPairing(); hub.pairings.remove(p.id); done = `removed the browser extension pairing ${p.name}`; break; }
      default: throw new HttpError(400, 'action must be one of "accept", "reject", "pin", "unpin", "profile", "remove".');
    }
    core.log.info(`admin page: ${done}`);
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool: "admin_extension", effect: "admin", note: done });
    } catch (e) {
      core.log.error(`audit write for admin_extension failed: ${errorText(e)}`);
    }
    return { ok: true, done };
  }

  /** The apps connected to this hub, as the context filter names them: attached PCs, then the apps with a grant. */
  function connectedApps(): KnownApp[] {
    const pcs = (o.server?.nodes?.store?.list() ?? []).map((n): KnownApp => ({ name: n.name, pc: true }));
    const store = o.server?.oauth?.store;
    const apps = (store?.grants() ?? []).flatMap((g): KnownApp[] => { const name = g.client_name ?? store?.client(g.client_id)?.client_name; return name === undefined ? [] : [{ name }]; });
    return [...pcs, ...apps];
  }

  /** POST /api/filter: the context filter's settings, audited as admin_filter (without what the rules say). */
  async function changeFilter(body: string): Promise<{ ok: true; done: string }> {
    let done: string;
    try { done = saveFilter(core, parseJson(body)); } catch (e) {
      if (e instanceof FilterError) throw new HttpError(e.status, e.message);
      throw e;
    }
    core.log.info(`admin page: ${done}`);
    await core.audit.write({ session: ADMIN_SESSION, tool: "admin_filter", effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_filter failed: ${errorText(e)}`));
    return { ok: true, done };
  }

  /** POST /api/allow: what the user allows, audited as admin_allow. */
  async function changeAllow(body: string): Promise<{ ok: true; done: string }> {
    let done: string;
    try { done = saveAllow(core, o.server !== undefined, parseJson(body)); } catch (e) {
      if (e instanceof AllowError) throw new HttpError(e.status, e.message);
      throw e;
    }
    core.log.info(`admin page: ${done}`);
    await core.audit.write({ session: ADMIN_SESSION, tool: "admin_allow", effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_allow failed: ${errorText(e)}`));
    return { ok: true, done };
  }

  /** POST /api/browser-control: one change of the Browser control panel, audited as admin_browser_control. */
  async function changeControl(body: string): Promise<{ ok: true; done: string }> {
    let done: string;
    try {
      done = await changeBrowserControl(core, o.server !== undefined, parseJson(body));
    } catch (e) {
      if (e instanceof BrowserControlError) throw new HttpError(e.status, e.message);
      throw e;
    }
    core.log.info(`admin page: ${done}`);
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool: "admin_browser_control", effect: "admin", note: done });
    } catch (e) {
      core.log.error(`audit write for admin_browser_control failed: ${errorText(e)}`);
    }
    return { ok: true, done };
  }

  // ---- server mode: owner sign-in and setup (design 6.4) ----------------------------------------------------------

  /** The owner's session cookie: 30 days, Lax so links from other sites (OAuth) arrive signed in, Secure over HTTPS. */
  const ownerCookie = (req: IncomingMessage, value: string): string =>
    `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SERVER_SESSION_TTL_MS / 1000}`
    + (isHttps(req, o.server?.publicBase) ? "; Secure" : "");

  async function auditOwner(tool: "admin_login" | "admin_setup" | "admin_logout", ok: boolean, note: string): Promise<void> {
    try {
      await core.audit.write({ session: ADMIN_SESSION, tool, effect: "admin", result: ok ? { ok: true } : { ok: false, error: note }, note });
    } catch (e) {
      core.log.error(`audit write for ${tool} failed: ${errorText(e)}`);
    }
  }

  const lockedJson = (res: ServerResponse, lang: Lang, wait: number): void =>
    send(res, 429, "application/json", JSON.stringify({ ok: false, error: serverText(lang).locked.replace("{s}", String(wait)), wait_s: wait }),
      undefined, { "retry-after": String(wait) });

  /** POST /login {password, next?}: a full owner session for 30 days. */
  async function signIn(req: IncomingMessage, res: ServerResponse, owner: OwnerAccount, body: string, lang: Lang): Promise<void> {
    const t = serverText(lang);
    const parsed = parseJson(body);
    if (!isPlain(parsed) || typeof parsed.password !== "string") throw new HttpError(400, `The body must be {"password": "...", "next": "/..."}.`);
    if (!owner.hasPassword()) throw new HttpError(409, t.setupFirst, { setup: "/setup" });
    // A try while locked is refused before the check and not recorded, so a flood of them writes nothing.
    const locked = owner.lockedFor();
    if (locked !== undefined) return lockedJson(res, lang, locked);
    const r = await owner.verify(parsed.password);
    if (r.ok) {
      const cookie = auth.newSession("full", SERVER_SESSION_TTL_MS);
      await auditOwner("admin_login", true, "owner signed in");
      return send(res, 200, "application/json", JSON.stringify({ ok: true, next: safeNext(parsed.next) }), undefined, { "set-cookie": ownerCookie(req, cookie) });
    }
    await auditOwner("admin_login", false, `owner sign-in failed: wrong password${r.wait_s !== undefined ? `; sign-in locked for ${r.wait_s} s` : ""}`);
    if (r.wait_s !== undefined) return lockedJson(res, lang, r.wait_s);
    return json(res, 401, { ok: false, error: t.wrongPassword });
  }

  /**
   * POST /logout (owner session, JSON, the hub's Origin): ends this browser's session on the server and expires its
   * cookie. Other browsers and connected apps stay signed in (a new owner password ends those).
   */
  async function signOut(req: IncomingMessage, res: ServerResponse): Promise<void> {
    auth.end(cookieOf(req));
    await auditOwner("admin_logout", true, "owner signed out in one browser");
    const expired = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` + (isHttps(req, o.server?.publicBase) ? "; Secure" : "");
    return send(res, 200, "application/json", JSON.stringify({ ok: true, next: "/login" }), undefined, { "set-cookie": expired });
  }

  /** POST /setup {code, password, next?}: sets (or replaces) the owner password and signs this browser in. */
  async function setUp(req: IncomingMessage, res: ServerResponse, owner: OwnerAccount, body: string, lang: Lang): Promise<void> {
    const t = serverText(lang);
    const parsed = parseJson(body);
    if (!isPlain(parsed) || typeof parsed.code !== "string" || typeof parsed.password !== "string") {
      throw new HttpError(400, `The body must be {"code": "...", "password": "...", "next": "/..."}.`);
    }
    // Not refused while sign-in is locked: a setup code is one of the owner's ways back in (it has its own limit).
    const replacing = owner.hasPassword();
    try {
      await owner.setPassword(parsed.code, parsed.password);
    } catch (e) {
      if (!(e instanceof OwnerError)) throw e;
      // Only a try against a live code is recorded (at most 5 per code), so a flood writes nothing.
      if (e.code === "bad_code") await auditOwner("admin_setup", false, "owner setup refused: wrong setup code");
      const message = { bad_code: t.badCode, no_code: t.badCode, expired: t.expired, short: t.short, long: t.long }[e.code];
      return json(res, 400, { ok: false, error: message, cause: e.code });
    }
    // The new password ended every session (onPasswordChange below); this browser gets a fresh one.
    const cookie = auth.newSession("full", SERVER_SESSION_TTL_MS);
    await auditOwner("admin_setup", true, `owner password ${replacing ? "replaced; every session ended" : "set"} with a setup code`);
    return send(res, 200, "application/json", JSON.stringify({ ok: true, next: safeNext(parsed.next) }), undefined, { "set-cookie": ownerCookie(req, cookie) });
  }

  /** /login and /setup; GET shows the page (the setup page while no password exists), POST takes JSON. */
  function ownerPages(req: IncomingMessage, res: ServerResponse, owner: OwnerAccount, url: URL, lang: Lang): Promise<void> | void {
    const method = req.method ?? "GET";
    if (method === "GET") {
      const next = safeNext(url.searchParams.get("next"));
      if (url.pathname === "/login" && owner.hasPassword() && isOwner(req)) return redirect(res, next);
      if (url.pathname === "/setup" || !owner.hasPassword()) return html(res, 200, (n) => setupPage(lang, n, { next, replacing: owner.hasPassword() }));
      return html(res, 200, (n) => loginPage(lang, n, { next }));
    }
    if (method === "POST") {
      needJson(req);
      return readBody(req).then((b) => (url.pathname === "/login" ? signIn(req, res, owner, b, lang) : setUp(req, res, owner, b, lang)));
    }
    return json(res, 405, { ok: false, error: "Use GET or POST." });
  }

  /** POST /api/backup and /api/restore: the passphrase comes plain (a PC's loopback page) or sealed (always accepted). */
  async function backupOrRestore(making: boolean, raw: string, lang: Lang): Promise<Record<string, unknown>> {
    let b: unknown;
    try { b = JSON.parse(raw); } catch { throw new HttpError(400, "The body is not JSON."); }
    if (!isPlain(b)) throw new HttpError(400, "The body must be a JSON object.");
    let pass: unknown = b.passphrase;
    if (b.sealed !== undefined) {
      try { pass = (await transportKey(lang)).open(b.sealed, sealContext("_backup", "passphrase")); } catch (e) {
        if (!(e instanceof SealError)) throw e;
        throw new HttpError(400, `The sealed passphrase was refused (${e.message}).`);
      }
    } else if (o.server !== undefined) {
      throw new HttpError(400, "Send the passphrase sealed (the page does this): the hub's address may pass through a tunnel.");
    }
    try {
      const passphrase = checkPassphrase(pass);
      if (making) {
        const entries = vaultEntries(core.vault);
        const at = new Date(core.clock.now()).toISOString();
        const file = makeBackup(entries, passphrase, at);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_key_backup", effect: "admin", note: `made a key backup of ${entries.length} entries` });
        return { ok: true, count: entries.length, file, name: `${BRAND.cli}-keys-${at.slice(0, 10)}.json` };
      }
      if (typeof b.file_text !== "string") throw new HttpError(400, "file_text must be the backup file's text.");
      const opened = openBackup(b.file_text, passphrase);
      const r = await restoreBackup(core.vault, opened.entries, b.replace === true, "admin");
      await core.audit.write({ session: ADMIN_SESSION, tool: "admin_key_restore", effect: "admin", note: `restored a key backup made ${opened.created_at || "(no date)"}: ${r.added} added, ${r.replaced} replaced, ${r.kept} kept` });
      return { ok: true, ...r, created_at: opened.created_at };
    } catch (e) {
      if (e instanceof SonbalError) throw new HttpError(e.cause === "vault_locked" ? 423 : 400, e.message);
      throw e;
    }
  }

  function route(req: IncomingMessage, res: ServerResponse, lang: Lang): Promise<void> | void {
    const url = new URL(req.url ?? "/", base());
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/health" && method === "GET") return json(res, 200, o.server ? { ok: true, version: VERSION, build: BUILD } : { ok: true, pid: process.pid });
    // Before the sign-in check: the provider's redirect carries no Sonbal session (a cross-site navigation); the one-time state is its proof.
    if (path === CONNECT_CALLBACK && method === "GET") return connectCallback(req, res, url, lang);

    if (o.server) {
      if (path === "/login" || path === "/setup") return ownerPages(req, res, o.server.owner, url, lang);
      if (!isOwner(req)) {
        // A one-time link is not consumed here: it comes back through next once the owner has signed in.
        if (method === "GET" && !path.startsWith("/api/")) return redirect(res, loginPath(`${path}${url.search}`));
        return json(res, 401, { ok: false, error: serverText(lang).notSignedIn });
      }
      if (method === "POST" && path === "/logout") {
        needJson(req);
        return readBody(req).then(() => signOut(req, res));
      }
      if (method === "GET" && path === "/" && url.searchParams.has("t")) {
        const link = auth.consume(url.searchParams.get("t")!);
        if (!link || !link.target.startsWith("/")) return html(res, 410, (n) => messagePage(lang, serverText(lang).linkUsed, n));
        return redirect(res, link.target);
      }
    } else if (method === "GET" && path === "/" && url.searchParams.has("t")) {
      const link = auth.consume(url.searchParams.get("t")!);
      if (!link || !link.target.startsWith("/")) return html(res, 401, (n) => unauthorizedPage(lang, n));
      const current = cookieOf(req);
      if (auth.valid(current)) {
        // Already signed in: a full link makes the session full; a keys link never narrows it.
        if (link.scope === "full") auth.upgrade(current);
        return send(res, 302, "text/plain", "", undefined, { location: link.target });
      }
      return send(res, 302, "text/plain", "", undefined, {
        "set-cookie": `${COOKIE_NAME}=${auth.newSession(link.scope)}; HttpOnly; SameSite=Strict; Path=/`,
        location: link.target,
      });
    }

    const scope = auth.scopeOf(cookieOf(req));
    if (scope === undefined) {
      if (method === "GET" && !path.startsWith("/api/")) return html(res, 401, (n) => unauthorizedPage(lang, n));
      return json(res, 401, { ok: false, error: text(lang).notSignedIn });
    }
    // Deciding trades and changing trade settings need a full session: a link handed to a client makes a keys session.
    const full = scope === "full";
    const needFull = (): void => {
      if (!full) throw new HttpError(403, text(lang).keysOnly);
    };

    // An attached PC's pages that the hub has too lead there while the job stream is up; while standalone the redirect would
    // lead nowhere, so the page is served here with a banner. APIs, key entry (/secrets) and approvals stay local.
    const pcLink = o.server === undefined ? o.attached?.() : undefined;
    if (pcLink !== undefined && pcLink.up && pcLink.standalone === undefined && method === "GET" && HUB_PAGES.includes(path)) return redirect(res, `${pcLink.hub}/`);
    if (pcLink?.standalone !== undefined) banners.set(res, standaloneBanner(lang, pcLink.standalone, pcLink.fallback));

    if (method === "GET" && path === "/") {
      // A bundle has no keys of its own (its members do), so it has no row on the key page.
      const rows = core.registry.list().filter((c) => c.def.kind !== "bundle").map((c) => ({
        id: c.def.id, title: c.def.title ?? c.def.id, usable: core.registry.usable(c.def.id), hasKeys: core.vault.has(c.def.id),
        needsKeys: Object.keys(c.def.credentials ?? {}).length > 0,
        ...(keyExpiries(core, c.def.id).length ? { expiry: keyExpiries(core, c.def.id) } : {}),
        ...(c.def.kind === "mcp" ? { mcp: mcpRow(c.def.id) } : {}),
      }));
      const warning = o.server && o.server.publicBase === undefined ? serverText(lang).publicUrlMissing : undefined;
      const sites = new Map<string, string[]>();
      for (const e of core.vault.list(SITE_NS)) sites.set(e.profile, [...(sites.get(e.profile) ?? []), e.field]);
      const siteRows = [...sites].map(([name, fields]) => ({ name, fields }));
      const confirm = core.config.get().policy.extensions === "confirm";
      const pluginRows = core.plugins.store.scan().plugins.map((p) => ({
        id: p.manifest.id, label: p.manifest.label, waits: confirm && p.confirmed_at === undefined,
        ...(Object.keys(p.manifest.keys).length ? { keyId: keyIdOf(p.manifest.id) } : {}),
      }));
      const grants = core.vault.state === "locked" ? [] : core.vault.kvEntries(GRANT_NS).filter(([, v]) => v === "waiting").map(([key]) => {
        const [id, connector, origin] = key.split("|");
        return { key, text: origin === "raw" ? `${id} read in raw form by ${connector}` : `${id} used by ${connector} for ${origin}` };
      });
      return html(res, 200, (n) => indexPage(lang, rows, core.notices.list(20), n, core.approvals.pending().length, warning, o.server !== undefined, siteRows, pluginRows, grants));
    }

    if (method === "GET" && path.startsWith(CONNECT_PREFIX)) {
      let id: string;
      try { id = decodeURIComponent(path.slice(CONNECT_PREFIX.length)); } catch { id = ""; }
      const profile = url.searchParams.get("profile") || DEFAULT_PROFILE;
      if (!PROFILE_PATTERN.test(profile)) return html(res, 400, (n) => messagePage(lang, text(lang).invalidProfile, n));
      if (!core.oauth.signsIn(id)) return html(res, 404, (n) => messagePage(lang, text(lang).unknown, n));
      if (entryBlocked(req)) return html(res, 403, (n) => messagePage(lang, text(lang).lanOnly, n));
      return core.oauth.start(id, profile, callbackUrl()).then(
        (to) => (to === undefined ? html(res, 200, (n) => messagePage(lang, text(lang).signInDone, n, `${id} (${profile})`)) : redirect(res, to)),
        (e: unknown) => html(res, 400, (n) => messagePage(lang, text(lang).signInFailed, n, core.redactor.redact(e instanceof Error ? e.message : String(e)))),
      );
    }

    if (method === "GET" && path.startsWith("/secrets/")) {
      let id: string;
      try { id = decodeURIComponent(path.slice("/secrets/".length)); } catch { id = ""; }
      const def = credentialsOf(core, id);
      if (id === SITE_NS && o.server && !hasScreen()) return html(res, 400, (n) => messagePage(lang, SITE_HUB, n));
      if (!def) return html(res, 404, (n) => messagePage(lang, text(lang).unknown, n));
      const shown = url.searchParams.get("profile") || DEFAULT_PROFILE;
      if (!PROFILE_PATTERN.test(shown)) return html(res, 400, (n) => messagePage(lang, text(lang).invalidProfile, n));
      const only = url.searchParams.get("fields")?.split(",").filter(Boolean);
      const have = core.vault.list(id);
      const fields: FieldRow[] = Object.entries(def.credentials)
        .filter(([f]) => only === undefined || only.includes(f))
        .map(([name, c]) => {
          const secret = c.secret ?? true;
          // A non-secret field starts from a link's prefill_<field>; a site's origins also from what is stored (the user
          // sees and may change both; a stored line is never dropped by a prefill).
          let prefill: string | undefined;
          // A keys-only session sees a site's origins but cannot change them (I2): only what is stored, read-only.
          const readOnly = id === SITE_NS && name === "origins" && !full;
          if (!secret) {
            const given = readOnly ? undefined : url.searchParams.get(`prefill_${name}`) ?? undefined;
            const stored = id === SITE_NS && name === "origins" ? core.vault.resolveField(SITE_NS, shown, name)?.value : undefined;
            const lines = [...(stored?.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean) ?? [])];
            if (given !== undefined && given.trim() !== "" && !lines.includes(given.trim())) lines.push(given.trim());
            if (lines.length) prefill = lines.join("\n");
          }
          return {
            name, label: c.label, secret, ...(readOnly ? { help: text(lang).originsKeysOnly, readOnly: true } : c.help ? { help: c.help } : {}),
            registered: have.some((e) => e.profile === shown && e.field === name),
            ...(prefill !== undefined ? { prefill } : {}), ...(id === SITE_NS && name === "origins" ? { multiline: true } : {}),
          };
        });
      const declared = Object.keys(def.credentials);
      const pageEntry = id === SITE_NS || !full ? undefined : core.vault.kvGet(PAGE_ENTRY_NS, id)?.value === "on";
      if (only?.length && fields.length === 0) {
        return html(res, 400, (n) => messagePage(lang, text(lang).noSuchFields, n, `${only.join(", ")} / ${declared.join(", ") || "-"}`));
      }
      if (entryBlocked(req)) return html(res, 200, (n) => secretPage(lang, { connector: id, title: def.title, profile: shown, fields, blocked: text(lang).lanOnly }, n));
      const seal = o.server ? (viaPublic(req) ? "required" as const : "optional" as const) : undefined;
      const lanOnly = o.server !== undefined && core.config.get().server.secret_entry === "lan_only";
      const oauthDecl = core.oauth.signsIn(id);
      let signIn: { connected: boolean; href: string; callback: string; detail?: string } | undefined;
      if (oauthDecl) {
        const st = core.oauth.status(id, shown);
        signIn = {
          connected: st.connected, href: `${CONNECT_PREFIX}${encodeURIComponent(id)}?profile=${encodeURIComponent(shown)}`, callback: callbackUrl(),
          ...(st.connected && st.connected_at ? { detail: `${st.connected_at.slice(0, 10)}${st.scopes?.length ? ` · ${st.scopes.join(" ")}` : ""}` } : {}),
        };
      }
      // The connector's profiles, each with its non-secret fields (an account number, masked but for its last four).
      const profiles = id === SITE_NS ? undefined : [...new Set([DEFAULT_PROFILE, ...have.map((e) => e.profile)])].sort((x, y) => (x === DEFAULT_PROFILE ? -1 : y === DEFAULT_PROFILE ? 1 : x.localeCompare(y)))
        .map((name) => {
          const shownFields = Object.entries(def.credentials).filter(([f, c]) => c.secret === false && f !== "key_expires")
            .map(([f]) => have.find((e) => e.profile === name && e.field === f)).filter((e): e is NonNullable<typeof e> => e !== undefined)
            .map((e) => { const v = core.vault.resolveField(id, name, e.field)?.value ?? ""; return `${e.field} ${v.length > 4 ? `…${v.slice(-4)}` : v}`; });
          return { name, ...(shownFields.length ? { detail: shownFields.join(", ") } : {}) };
        });
      return html(res, 200, (n) => secretPage(lang, { connector: id, title: def.title, profile: shown, fields, ...(seal ? { seal } : {}), lanOnly, ...(pageEntry !== undefined ? { pageEntry } : {}), ...(signIn ? { signIn } : {}), ...(profiles ? { profiles } : {}) }, n));
    }

    if (method === "GET" && path === "/approvals") return safeHtml(res, 200, (n) => approvalsPage(lang, queue(), n, full, o.server !== undefined));

    if (method === "GET" && path === "/api/approvals") {
      const q = queue();
      return safeJson(res, 200, { pending: q.pending, recent: q.history });
    }

    if (method === "GET" && path === "/settings/trades") return settingsPage(res, lang, full);

    if (method === "GET" && path === "/locks") {
      return safeHtml(res, 200, (n) => locksPage(lang, locksView(), n, { pending: core.approvals.pending().length, full, hub: o.server !== undefined, blockAdmin: o.server !== undefined || core.config.get().browser.block_admin, ...(core.vault.state === "locked" ? { vaultLocked: lockedText(lang) } : {}) }));
    }

    if (method === "GET" && path === "/backup") {
      return safeHtml(res, 200, (n) => backupPage(lang, n, {
        pending: core.approvals.pending().length, full, hub: o.server !== undefined, onHub: o.server === undefined && keysOnHub(core),
        ...(core.vault.state === "locked" ? { vaultLocked: lockedText(lang) } : {}),
      }));
    }
    if (method === "POST" && (path === "/api/backup" || path === "/api/restore")) {
      needFull();
      needJson(req);
      if (o.server === undefined && keysOnHub(core)) throw new HttpError(409, text(lang).backupOnHub);
      return readBody(req).then((b) => backupOrRestore(path === "/api/backup", b, lang)).then((r) => json(res, 200, r));
    }

    if (method === "GET" && path === "/api/notices") return json(res, 200, { notices: core.notices.list(50) });

    // The browser extension is the user's own browser on this machine: one without a screen has none.
    if (ownBrowser && method === "GET" && path === "/browser") {
      const control = { html: browserControlSection(lang, browserControlView(core, o.server !== undefined), full), script: BROWSER_CONTROL_SCRIPT };
      return safeHtml(res, 200, (n) => extensionPage(lang, extensionPageView(lang), n, { pending: core.approvals.pending().length, full, control, hub: o.server !== undefined }));
    }
    // There /browser is the browser control page alone; elsewhere the same panel is under the extension.
    if (!ownBrowser && method === "GET" && path === "/browser") {
      return safeHtml(res, 200, (n) => browserControlPage(lang, browserControlView(core, true), n, { pending: core.approvals.pending().length, full }));
    }
    if (method === "GET" && path === "/allow") {
      return safeHtml(res, 200, (n) => allowPage(lang, allowView(core, o.server !== undefined), n, { pending: core.approvals.pending().length, full }));
    }
    if (method === "POST" && path === "/api/allow") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeAllow(b)).then((r) => safeJson(res, 200, r));
    }
    if (method === "GET" && path === "/filter") {
      return safeHtml(res, 200, (n) => filterPage(lang, filterView(core, connectedApps()), n, { pending: core.approvals.pending().length, full, hub: o.server !== undefined }));
    }
    // The decision models there are, with their prices, for the page's lists.
    if (method === "GET" && path === "/api/filter/models") return core.filter.judge.choices({ ...ADMIN_SESSION, capabilities: {} }).then((models) => safeJson(res, 200, { models }));
    if (method === "POST" && path === "/api/filter") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeFilter(b)).then((r) => safeJson(res, 200, r));
    }
    if (method === "GET" && path === "/api/browser-control") return safeJson(res, 200, browserControlView(core, o.server !== undefined));
    if (method === "POST" && path === "/api/browser-control") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeControl(b)).then((r) => safeJson(res, 200, r));
    }
    if (ownBrowser && method === "GET" && path === "/api/extension") return safeJson(res, 200, extensionPageView(lang));
    if (ownBrowser && method === "POST" && path === "/api/extension") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeExtension(b)).then((r) => safeJson(res, 200, r));
    }

    if (method === "GET" && path === "/api/transport-key" && o.server) {
      return transportKey(lang).then((k) => json(res, 200, { jwk: k.publicJwk() }));
    }

    if (o.server && method === "GET" && path === "/remote") {
      const srv = o.server;
      return safeHtml(res, 200, (n) => remotePage(lang, remoteView(srv), n, core.approvals.pending().length));
    }

    if (o.server && method === "GET" && path === "/api/remote") return safeJson(res, 200, remoteView(o.server));

    if (o.server && method === "POST" && path === "/api/remote/token") {
      const srv = o.server;
      needFull();
      needJson(req);
      // Not through the redactor: the store registered the new token with it, and this answer is the one place the
      // owner gets to see it. Every other field is the owner's own input or the hub's address.
      return readBody(req).then((b) => issueToken(srv, b, lang)).then((r) => json(res, 200, r));
    }

    if (o.server && method === "POST" && path === "/api/remote/token/edit") {
      const srv = o.server;
      needFull();
      needJson(req);
      return readBody(req).then((b) => editToken(srv, b, lang)).then((r) => safeJson(res, 200, r));
    }

    if (o.server && method === "POST" && path === "/api/remote/revoke") {
      const srv = o.server;
      needJson(req);
      return readBody(req).then((b) => disconnect(srv, b, lang)).then((r) => safeJson(res, 200, r));
    }

    if (o.server && method === "GET" && path === "/nodes") {
      const srv = o.server;
      needFull();   // the owner gate above already asks for a full session; said here too, like the POSTs
      return safeHtml(res, 200, (n) => nodesPage(lang, nodesView(srv), n, core.approvals.pending().length));
    }

    if (o.server && method === "GET" && path === "/api/nodes") {
      needFull();
      return safeJson(res, 200, nodesView(o.server));
    }

    if (o.server && method === "POST" && path === "/api/nodes/pair-code") {
      const srv = o.server;
      needFull();
      needJson(req);
      return readBody(req).then(() => newPairCode(srv, lang)).then((r) => safeJson(res, 200, r));
    }

    if (o.server && method === "POST" && path === "/api/nodes/revoke") {
      const srv = o.server;
      needFull();
      needJson(req);
      return readBody(req).then((b) => disconnectNode(srv, b, lang)).then((r) => safeJson(res, 200, r));
    }

    if (method === "POST" && path === "/api/secrets") {
      if (entryBlocked(req)) throw new HttpError(403, text(lang).lanOnly);
      needJson(req);
      return readBody(req).then((b) => store(req, b, lang, full)).then((r) => json(res, 200, r));
    }

    if (method === "POST" && path.startsWith("/api/approvals/")) {
      needFull();
      needJson(req);
      // While the daemon stops, a decision would start a send the drain may cut off: none is taken.
      if (o.stopping?.() === true) throw new HttpError(409, text(lang).stoppingNow);
      let id: string;
      try { id = decodeURIComponent(path.slice("/api/approvals/".length)); } catch { id = ""; }
      if (!APPROVAL_ID_PATTERN.test(id)) throw new HttpError(404, "Unknown approval; nothing was decided.");
      return readBody(req).then((b) => decide(id, b)).then((r) => safeJson(res, 200, r));
    }

    if (method === "POST" && path === "/api/settings/trades") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => saveTradeSettings(b, lang)).then((r) => safeJson(res, 200, r));
    }

    if (method === "POST" && path === "/api/secret-grants") {
      needFull();
      needJson(req);
      return readBody(req).then(async (b) => {
        const body = parseJson(b) as { key?: unknown; allow?: unknown } | undefined;
        const key = body?.key;
        if (typeof key !== "string" || core.vault.kvGet(GRANT_NS, key) === undefined) throw new HttpError(404, "No such key use is waiting.");
        const allow = body?.allow === true;
        if (allow) await core.vault.kvSet(GRANT_NS, key, "allowed"); else await core.vault.kvDelete(GRANT_NS, key);
        const done = `${allow ? "allowed" : "dismissed"} key use ${key.replace(/\|/g, " / ")}`;
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_secret_grant", effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_secret_grant failed: ${errorText(e)}`));
        return { ok: true as const, done };
      }).then((r) => safeJson(res, 200, r));
    }
    if (method === "POST" && path === "/api/plugins/confirm") {
      needFull();
      needJson(req);
      return readBody(req).then(async (b) => {
        const id = (parseJson(b) as { id?: unknown } | undefined)?.id;
        if (typeof id !== "string" || !PLUGIN_ID_PATTERN.test(id)) throw new HttpError(400, "id must be an installed plugin's id");
        try { core.plugins.store.confirm(id); } catch (e) { throw new HttpError(404, e instanceof Error ? e.message : String(e)); }
        const done = `confirmed renderer plugin ${id}`;
        core.log.info(`admin page: ${done}`);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_plugin_confirm", connector: keyIdOf(id), effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_plugin_confirm failed: ${errorText(e)}`));
        return { ok: true as const, done };
      }).then((r) => safeJson(res, 200, r));
    }
    if (method === "POST" && path === "/api/mcp/confirm") {
      needFull();
      needJson(req);
      return readBody(req).then(async (b) => {
        const id = (parseJson(b) as { id?: unknown } | undefined)?.id;
        if (typeof id !== "string" || core.registry.get(id)?.def.kind !== "mcp") throw new HttpError(404, "id must be an external MCP server's connector id");
        core.mcpCatalog.confirm(id);
        const done = `confirmed MCP server ${id}`;
        core.log.info(`admin page: ${done}`);
        await core.audit.write({ session: ADMIN_SESSION, tool: "admin_mcp_confirm", connector: id, effect: "admin", note: done }).catch((e: unknown) => core.log.error(`audit write for admin_mcp_confirm failed: ${errorText(e)}`));
        return { ok: true as const, done };
      }).then((r) => safeJson(res, 200, r));
    }
    if (method === "POST" && path === "/api/locks") {
      needFull();
      needJson(req);
      return readBody(req).then((b) => changeLock(b, lang)).then((r) => safeJson(res, 200, r));
    }

    json(res, 404, { ok: false, error: "Not found." });
  }

  /** `/mcp` in server mode: the remote endpoint, or why there is none (no public_url, the token store unavailable). */
  function remoteMcp(req: IncomingMessage, res: ServerResponse, srv: NonNullable<typeof o.server>): void {
    if (srv.mcp) { void srv.mcp.handle(req, res); return; }
    if (srv.publicBase === undefined) return json(res, 404, { error: "not_found", error_description: MCP_PUBLIC_URL_MISSING });
    // The reason is a classified one (unavailableReason), never a raw error text.
    const why = srv.oauth?.unavailable ?? "the token store did not open";
    json(res, 503, {
      error: "temporarily_unavailable",
      error_description: `Remote MCP is unavailable: ${why}. It works again once the vault opens and the daemon restarts.`,
    });
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const lang = langOf(req.headers["accept-language"]);
    const fail = (e: unknown): void => {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof HttpError) json(res, e.status, { ok: false, error: e.message, ...e.extra });
      else {
        core.log.error(`admin request failed: ${errorText(e)}`);
        json(res, 500, { ok: false, error: "Internal error." });
      }
    };
    try {
      if (!allowedHosts().includes((req.headers.host ?? "").toLowerCase())) return json(res, 403, { ok: false, error: "Foreign Host header refused." });
      let path: string;
      try { path = new URL(req.url ?? "/", "http://admin.invalid").pathname; } catch { path = "/"; }
      if (o.server && path === MCP_PATH) return remoteMcp(req, res, o.server);
      if (o.server?.node && path.startsWith(NODE_PREFIX)) { void o.server.node(req, res, path); return; }
      // Counted as work until the response is done, so the daemon neither idles out nor drains past it.
      o.track?.(new Promise<void>((done) => { res.once("close", done); })).catch(() => {});
      if (o.server && !isHttps(req, o.server.publicBase)) banners.set(res, unencryptedBanner(lang));
      const toOAuth = oauth !== undefined && isOAuthPath(path);
      if (req.method === "POST" && !(toOAuth && path !== DECISION_PATH)) {
        const origin = req.headers.origin;
        if (typeof origin !== "string" || !allowedOrigins().includes(origin.toLowerCase())) {
          return json(res, 403, { ok: false, error: "Foreign or missing Origin refused." });
        }
      }
      if (toOAuth) {
        void oauth(req, res, path).then((done) => (done ? undefined : route(req, res, lang))).catch(fail);
        return;
      }
      void Promise.resolve(route(req, res, lang)).catch(fail);
    } catch (e) {
      fail(e);
    }
  };

  return { handler, links, approvalUi, isOwner };
}
