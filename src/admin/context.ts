// The parts that the admin page's screens share (src/admin/screens): options, request and answer helpers, sessions.
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Core } from "../core/index.js";
import type { LookupFn } from "../core/netaddr.js";
import { stamp } from "../core/time.js";
import { SonbalError, type FetchLike } from "../core/types.js";
import type { Toolset } from "../mcp/toolset.js";
import type { JobHub } from "../server/jobs.js";
import type { RemoteMcp } from "../server/mcp-http.js";
import type { NodeRoutes } from "../server/node-routes.js";
import type { NodeStore } from "../server/nodes.js";
import type { OAuthStore } from "../server/oauth/store.js";
import type { OwnerAccount } from "../server/owner.js";
import { TransportKey } from "../server/transport-key.js";
import { AdminAuth, COOKIE_NAME } from "./auth.js";
import { OWNER } from "../rooms/store.js";
import { waiting } from "./ui/waiting.js";
import type { Frame } from "./ui/frame.js";
import { text, type Lang } from "./pages.js";

export const ADMIN_SESSION = { client: "admin", id: "admin", route: "admin" } as const;

/** Host names (as URL.hostname gives them) of this machine: an https Origin with one of them did not cross a tunnel. */
const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];

const BODY_MAX = 64 * 1024;

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) { super(message); }
}

export function readBody(req: IncomingMessage): Promise<string> {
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

export function cookieOf(req: IncomingMessage, name: string = COOKIE_NAME): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function parseJson(body: string): unknown {
  try { return JSON.parse(body); } catch { throw new HttpError(400, "The request body is not valid JSON."); }
}

export const needJson = (req: IncomingMessage): void => {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Send application/json.");
};

export interface AdminOptions {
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
    /** The attached PCs on the Apps and PCs page (/remote): the store (undefined while unavailable: `unavailable` says why) and the job streams to close on a disconnect. */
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
}

/** One request on its way to the screen it is for: signed in, its address read. */
export interface Visit {
  req: IncomingMessage; res: ServerResponse; url: URL; path: string; method: string; lang: Lang;
  /** A full session (the owner's, or a link opened on this computer); a link handed to a client makes a keys session. */
  full: boolean;
  /** Refuses a keys session (403). */
  needFull(): void;
}

/** What a screen answers for an address that is not its own. */
export const PASS = Symbol("pass");
/** One screen of the admin page with its addresses. */
export type Screen = (v: Visit) => Promise<void> | void | typeof PASS;

export type AdminContext = ReturnType<typeof createContext>;

/** What every screen uses: who is signed in, how a value may come in, and how an answer goes out. */
export function createContext(core: Core, toolset: Toolset, o: AdminOptions) {
  const auth = new AdminAuth(core.paths, core.clock, core.repairs.report, core.log);
  const isOwner = (req: IncomingMessage): boolean => o.server !== undefined && auth.scopeOf(cookieOf(req)) === "full";
  /** Responses that get the "not encrypted" banner on their HTML (server mode over plain HTTP). */
  const banners = new WeakMap<ServerResponse, string>();
  const base = (): string => {
    if (o.server?.publicBase !== undefined) return o.server.publicBase;
    if (!o.port()) throw new Error("The admin page is not ready yet (its port is not known).");
    return `http://127.0.0.1:${o.port()}`;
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

  function send(res: ServerResponse, status: number, type: string, body: string, nonce?: string, headers: Record<string, string | string[]> = {}): void {
    res.writeHead(status, {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      ...(nonce ? {
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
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
  /** One localized sentence for a locked vault, with the vault's own reason (not a second "the vault is locked"). */
  function lockedText(lang: Lang): string {
    const why = core.vault.lockedReason;
    return why ? `${text(lang).locked} (${why})` : text(lang).locked;
  }

  /** What a page's frame says around it. */
  const frame = (v: Visit, nonce: string, at: Frame["at"]): Frame => ({
    lang: v.lang, nonce, at, hub: o.server !== undefined, full: v.full, waiting: waiting(core),
    unread: core.rooms.enabled() ? core.rooms.store.unread(OWNER).length : 0,
  });

  return { core, toolset, o, auth, isOwner, banners, frame, base, viaPublic, entryBlocked, transportKey, send, json, html, redirect, safeJson, safeHtml, local, lockedText };
}
