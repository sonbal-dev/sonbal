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
// Server mode adds the Apps and PCs page (/remote, GET /api/remote, POST /api/remote/revoke): the address to paste, the
// connected apps with "disconnect", and the server.* settings, which it shows but does not change (config.yaml does).
// It also has POST /logout (the nav's Sign out): ends this browser's owner session. Local mode has none (its sessions
// come from links the daemon opens on this computer).
// Each screen has its own file in ./screens; what they share is in ./context.ts. Here a request is let in, signed in and
// handed to the screen its address belongs to.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalUi, Core } from "../core/index.js";
import type { AdminLinks } from "../mcp/tools/common.js";
import type { Toolset } from "../mcp/toolset.js";
import { serverText, unencryptedBanner } from "../server/login-pages.js";
import { MCP_PATH, MCP_PUBLIC_URL_MISSING } from "../server/mcp-http.js";
import { NODE_PREFIX } from "../server/node-routes.js";
import { createOAuthRoutes, DECISION_PATH, isOAuthPath } from "../server/oauth/routes.js";
import { isHttps, loginPath } from "../server/owner.js";
import { BUILD, VERSION } from "../version.js";
import { COOKIE_NAME } from "./auth.js";
import { FAVICON_ICO, FAVICON_SVG, TOUCH_ICON_PNG } from "./icons.js";
import { createLinks } from "./links.js";
import { langOf, standaloneBanner, text, type Lang } from "./pages.js";
import { allowScreen } from "./screens/allow.js";
import { approvalsScreen } from "./screens/approvals.js";
import { backupScreen } from "./screens/backup.js";
import { browserScreen } from "./screens/browser.js";
import { filterScreen } from "./screens/filter.js";
import { homeScreen } from "./screens/home.js";
import { locksScreen } from "./screens/locks.js";
import { nodesScreen } from "./screens/nodes.js";
import { ownerScreen } from "./screens/owner.js";
import { remoteScreen } from "./screens/remote.js";
import { RefusedReturns } from "../server/oauth/refused.js";
import { roomFileRoute, roomsScreen, roomWatchRoute } from "./screens/rooms.js";
import { FILE_LINK_PATH } from "../rooms/links.js";
import { WATCH_PATH } from "../rooms/wake.js";
import { stepScreen } from "./screens/step.js";
import { secretsScreen, CONNECT_CALLBACK } from "./screens/secrets.js";
import { createContext, HttpError, readBody, needJson, cookieOf, PASS, type Screen, type Visit, type AdminOptions } from "./context.js";
import { messagePage, unauthorizedPage } from "./ui/message.js";
import { menuScreen } from "./ui/screen.js";
import { errorText } from "../core/util.js";

const PAGE_ICONS: Record<string, { type: string; body: Buffer } | undefined> = {
  "/favicon.svg": { type: "image/svg+xml", body: Buffer.from(FAVICON_SVG) },
  "/favicon.ico": { type: "image/x-icon", body: Buffer.from(FAVICON_ICO, "base64") },
  "/apple-touch-icon.png": { type: "image/png", body: Buffer.from(TOUCH_ICON_PNG, "base64") },
};

/** The pages a hub has too: an attached PC sends a browser there instead of showing its own copy. */
const HUB_PAGES = ["/", "/services", "/settings/trades", "/locks", "/backup"];

/**
 * `toolset` checks a personal token's scope rules against this hub's tools (design 2026-12-20-token-scope); the vault's
 * "changed" event already refreshes every session's tool list.
 */
export function createAdmin(
  core: Core, toolset: Toolset, o: AdminOptions,
): {
  handler(req: IncomingMessage, res: ServerResponse): void; links: AdminLinks; approvalUi: ApprovalUi;
  /** Server mode: the request carries a live owner session cookie (always false in local mode). */
  isOwner(req: IncomingMessage): boolean;
} {
  const cx = createContext(core, toolset, o);
  const { auth, isOwner, banners, base, send, json, html, redirect } = cx;
  const { ownerPages, signOut } = ownerScreen(cx);
  const secrets = secretsScreen(cx);
  const refused = new RefusedReturns(core.clock);
  // Each address belongs to one screen, so their order says nothing.
  const screens: Screen[] = [
    menuScreen(cx), homeScreen(cx), secrets.route, approvalsScreen(cx), locksScreen(cx), backupScreen(cx), browserScreen(cx), allowScreen(cx), filterScreen(cx), remoteScreen(cx, refused), nodesScreen(cx), stepScreen(cx), roomsScreen(cx),
  ];
  const roomFile = roomFileRoute(cx), roomWatch = roomWatchRoute(cx);
  core.rooms.links.base = base;
  // A new owner password (setup code or `server set-password`) signs every browser out, sessions from local mode too.
  o.server?.owner.onPasswordChange(() => auth.clear());
  const srv = o.server;
  const oauth = srv?.oauth === undefined ? undefined : createOAuthRoutes({
    ...srv.oauth, scopeKnown: () => toolset.scopeKnown(), owner: srv.owner, base: () => srv.publicBase, isOwner, clock: core.clock, audit: core.audit, log: core.log,
    extraRedirects: () => core.config.get().server.oauth.extra_redirects, refused,
    // A locked or unreadable store gives no answer: the consent page then words it so that it is true either way.
    chatApproval: () => { try { return core.tradeSettings.get().chat_approval; } catch { return undefined; } },
  });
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

  core.oauth.callback = secrets.callbackUrl;
  const { links, approvalUi } = createLinks(cx);

  function route(req: IncomingMessage, res: ServerResponse, lang: Lang): Promise<void> | void {
    const url = new URL(req.url ?? "/", base());
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (path === "/health" && method === "GET") return json(res, 200, o.server ? { ok: true, version: VERSION, build: BUILD } : { ok: true, pid: process.pid });
    // The tab's icon: also on the sign-in page, and for an app that shows the icon of the address it is connected to.
    if (method === "GET" || method === "HEAD") {
      const icon = PAGE_ICONS[path];
      if (icon !== undefined) {
        res.writeHead(200, { "content-type": icon.type, "content-length": icon.body.length, "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" });
        return void res.end(method === "HEAD" ? undefined : icon.body);
      }
    }
    // Before the sign-in check: the provider's redirect carries no Sonbal session (a cross-site navigation); the one-time state is its proof.
    if (path === CONNECT_CALLBACK && method === "GET") return secrets.connectCallback(req, res, url, lang);

    if (o.server) {
      if (path === "/login" || path === "/setup") return ownerPages(req, res, o.server.owner, url, lang);
      if (!isOwner(req)) {
        // A one-time link is not consumed here: it comes back through next once the owner has signed in.
        if (method === "GET" && !path.startsWith("/api/")) return redirect(res, loginPath(`${url.pathname}${url.search}`));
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
    if (pcLink !== undefined && pcLink.up && pcLink.standalone === undefined && method === "GET" && HUB_PAGES.includes(path)) return redirect(res, `${pcLink.hub}${path}`);
    // The rooms are on the hub alone: a copy here would be another, empty one.
    if (pcLink !== undefined && path === "/rooms" && method === "GET") return redirect(res, `${pcLink.hub}${url.pathname}`);
    if (pcLink?.standalone !== undefined) banners.set(res, standaloneBanner(lang, pcLink.standalone, pcLink.fallback));

    const visit: Visit = { req, res, url, path, method, lang, full, needFull };
    for (const screen of screens) {
      const done = screen(visit);
      if (done !== PASS) return done;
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
      // A watcher waits for a minute with nothing under way: it is not work that a stop waits for.
      if (path.startsWith(WATCH_PATH)) { void Promise.resolve(roomWatch(req, res, new URL(req.url ?? "/", "http://admin.invalid"))).catch(fail); return; }
      // Counted as work until the response is done, so the daemon neither idles out nor drains past it.
      o.track?.(new Promise<void>((done) => { res.once("close", done); })).catch(() => {});
      if (o.server && !isHttps(req, o.server.publicBase)) banners.set(res, unencryptedBanner(lang));
      // The token in the address is the permission; the caller is a program without an Origin.
      if (path.startsWith(FILE_LINK_PATH)) { void Promise.resolve().then(() => roomFile(req, res, path)).catch(fail); return; }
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
