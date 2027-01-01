// The hub's MCP endpoints over Streamable HTTP: `/mcp` (design 6.2), where claude.ai, the Claude apps and Claude Code
// reach the hub through a public tunnel with OAuth access tokens issued by the hub's own store (src/server/oauth), and
// `/node/mcp` (design 6.5), where an attached PC relays its own Claude clients' sessions with its device token.
//
// `/mcp` checks every request before the SDK sees it, in this order:
// - an `Origin` header other than the public base (or https://claude.ai, whose backend may send it) is refused (403):
//   a browser page from another site never talks to /mcp, while servers (Claude Code) send no Origin;
// - the bearer token must be live (401 with `WWW-Authenticate: Bearer resource_metadata=...`, plus
//   `error="invalid_token"` when a token was presented) and carry the `sonbal` scope (403 insufficient_scope).
// `/node/mcp` is reached through the node routes (src/server/node-routes.ts), which check the device token first; a PC
// is a program and sends no Origin. Device tokens are not OAuth tokens and the reverse: each endpoint knows only its own.
//
// Both share one pool of sessions (McpSessions): a body is read up to 4 MB (413 beyond, checked against Content-Length
// first, and while reading); one Streamable HTTP transport (SSE allowed) and one MCP server per MCP session, exactly as
// the pipe gives a local client. A session belongs to the owner that opened it (an OAuth grant, or an attached PC):
// another owner's token on its id is answered as an unknown session (404), and once its owner ends (grant revoked or
// expired, PC detached) the sweep closes it. Sessions live in memory only, so after a restart the old id gets 404 and
// the client initializes again (spec behaviour). At most 64 sessions: the 65th initialize closes the one idle longest of the owner holding the most.
// A session with no request for 30 minutes is closed by the sweep.
import { denyBlocksRequest, scopeOf, type ParsedScope, type TokenLimits } from "./oauth/scope.js";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Core } from "../core/index.js";
import type { SessionInfo } from "../core/types.js";
import { createMcpServer } from "../mcp/server.js";
import { Session } from "../mcp/session.js";
import type { Toolset } from "../mcp/toolset.js";
import type { OAuthStore } from "./oauth/store.js";
import { errorText, isRecord } from "../core/util.js";

export const MCP_PATH = "/mcp";
export const MCP_BODY_MAX = 4 * 1024 * 1024;
export const MCP_SESSION_MAX = 64;
export const MCP_IDLE_MS = 30 * 60_000;
/** How often idle sessions and sessions of ended owners are looked for. */
const SWEEP_EVERY_MS = 60_000;
const SCOPE = "sonbal";
/** Longest client id shown whole in a session label. */
const ID_SHOWN_MAX = 200;
/**
 * Origins accepted besides the public base: claude.ai's backend may send its own (ruling R10; to be confirmed in the
 * field test). Any other Origin, `null` included, is a browser page of another site.
 */
const EXTRA_ORIGINS = new Set(["https://claude.ai"]);
export const MCP_PUBLIC_URL_MISSING = "Set server.public_url first: the MCP endpoint and its sign-in are named by that address (for example https://sonbal.example.com).";

/** Who a session belongs to, as the endpoint that authenticated the request says. */
export interface SessionOwner {
  /** `grant:<id>` or `node:<id>`: a request from any other owner on the session's id gets 404. */
  key: string;
  route: "remote" | "attached";
  /** What the audit and the approval rows call a new session (an attached one adds the client's name once it is known). */
  label(): string;
  /** The connection behind a remote session, for the rooms. */
  app?(): SessionInfo["app"];
  /** The attached PC (route attached), with the hub's address as it uses it. */
  node?: { id: string; name: string; hub_url?: string };
  /** Told which program of the PC sent a request, once it has named itself; `called`: it was a tool call. */
  used?(program: string, called: boolean): void;
  /** False once the owner ended (grant revoked or expired, PC detached): its sessions close. */
  live(): boolean;
  /** A scoped personal token's limits, read at each call (undefined: no limit). */
  scope?(): TokenLimits | undefined;
}

export interface McpSessionsOptions {
  core: Core;
  toolset: Toolset;
  /** The daemon's live sessions; each session of the pool is in it while open. */
  sessions: Set<Session>;
  /** Counts a request as work in flight until its response ends (the daemon drains these before it stops). */
  track: <T>(p: Promise<T>) => Promise<T>;
  /** Runs `fn` about every `ms`; returns the function that stops it. Default: an unref'd interval. */
  every?: (fn: () => void, ms: number) => () => void;
}

export interface McpSessions {
  /** Serves one authenticated request for `owner`: an initialize opens a session, other requests need its id. */
  serve(req: IncomingMessage, res: ServerResponse, owner: SessionOwner): Promise<void>;
  /** Closes the session with this id if its owner ended (a request whose token no longer works names it). */
  closeIfEnded(sessionId: unknown): void;
  /** Closes every session; later requests get 503. */
  closeAll(): Promise<void>;
  readonly closed: boolean;
}

export interface RemoteMcpOptions extends McpSessionsOptions {
  store: OAuthStore;
  /** The public base (origin form, see publicBase); undefined when server.public_url is not set. */
  base: () => string | undefined;
  /** True once the daemon is stopping: new requests get 503. */
  stopping?: () => boolean;
  /** The session pool shared with `/node/mcp`; a pool of its own when absent. */
  pool?: McpSessions;
}

export interface RemoteMcp {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Closes every session of the pool (daemon shutdown); later requests get 503. */
  closeAll(): Promise<void>;
}

interface Entry {
  id: string;
  owner: SessionOwner;
  session: Session;
  transport: StreamableHTTPServerTransport;
  server: ReturnType<typeof createMcpServer>;
  /** When a request on it last started or ended. */
  lastUsed: number;
  /** Requests (not counting the standalone GET stream) whose responses are still open. */
  active: number;
  registered: boolean;
  closing?: Promise<void>;
}

const defaultEvery = (fn: () => void, ms: number): (() => void) => {
  const t = setInterval(fn, ms);
  t.unref();
  return () => clearInterval(t);
};
const kindOf = (owner: SessionOwner): string => (owner.route === "attached" ? "attached PC" : "remote");

/** The value of an `Authorization: Bearer <token>` header, or undefined for none or another scheme. */
function bearerOf(req: IncomingMessage): string | undefined {
  const m = /^Bearer[ \t]+([^\s,]+)[ \t]*$/i.exec(req.headers.authorization ?? "");
  return m?.[1];
}

/** A client id as shown in labels: whole up to 200 characters; a longer one (a CIMD URL) keeps its start and end. */
function shortId(id: string): string {
  if (id.length <= ID_SHOWN_MAX) return id;
  const tail = 79;
  return `${id.slice(0, ID_SHOWN_MAX - tail - 1)}…${id.slice(-tail)}`;
}

class TooLarge extends Error {}

/** The body, refused with TooLarge as soon as more than `max` bytes arrived (nothing more is kept). */
function readCapped(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer): void => {
      size += c.length;
      if (size > max) {
        chunks.length = 0;
        req.off("data", onData);
        reject(new TooLarge());
        return;
      }
      chunks.push(c);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, v: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
  res.end(JSON.stringify(v));
}
/** A JSON-RPC error with no id, as the SDK answers transport-level failures. */
const rpcError = (res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void =>
  send(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
const shuttingDown = (res: ServerResponse): void =>
  send(res, 503, { error: "temporarily_unavailable", error_description: "The hub is shutting down; connect again in a moment." }, { "retry-after": "5" });

/** The MCP sessions of both endpoints: limits, owner binding, the idle sweep. */
export function createMcpSessions(o: McpSessionsOptions): McpSessions {
  const { core } = o;
  const log = core.log;
  const entries = new Map<string, Entry>();
  let closed = false;

  /** Takes the entry out of the bookkeeping (idempotent). */
  function drop(e: Entry): void {
    if (entries.get(e.id) === e) entries.delete(e.id);
    o.sessions.delete(e.session);
  }

  /** Closes the session's server and transport (open streams end); idempotent. */
  function close(e: Entry, why: string): Promise<void> {
    drop(e);
    if (e.closing === undefined) {
      if (e.registered) log.info(`${kindOf(e.owner)} MCP session ${e.id} (${e.session.info.client}) closed: ${why}`);
      e.closing = e.server.close().catch((err: unknown) => log.warn(`closing ${kindOf(e.owner)} MCP session ${e.id} failed: ${errorText(err)}`));
    }
    return e.closing;
  }
  const ended = (e: Entry): string => (e.owner.route === "attached" ? "its PC was detached" : "its connection was revoked or expired");

  /** Closes sessions idle for 30 minutes and sessions whose owner ended. */
  function sweep(): void {
    const now = core.clock.now();
    for (const e of [...entries.values()]) {
      if (!e.owner.live()) void close(e, ended(e));
      else if (e.active === 0 && now - e.lastUsed >= MCP_IDLE_MS) void close(e, `idle for ${Math.round(MCP_IDLE_MS / 60_000)} minutes`);
    }
  }
  const stopSweep = (o.every ?? defaultEvery)(() => {
    try { sweep(); } catch (e) { log.warn(`MCP session sweep failed: ${errorText(e)}`); }
  }, SWEEP_EVERY_MS);

  /**
   * Room for one more session: the owner holding the most sessions gives one up, the one idle longest (preferring one
   * with no request running). An app that opens a session for every message (Pickle, 2026-12-21) so loses its own,
   * not another app's.
   */
  function makeRoom(): void {
    while (entries.size >= MCP_SESSION_MAX) {
      const held = new Map<string, number>();
      for (const e of entries.values()) held.set(e.owner.key, (held.get(e.owner.key) ?? 0) + 1);
      const most = Math.max(...held.values());
      let victim: Entry | undefined;
      for (const e of entries.values()) {
        if (held.get(e.owner.key) !== most) continue;
        if (victim === undefined || (e.active === 0 && victim.active > 0)
          || ((e.active === 0) === (victim.active === 0) && e.lastUsed < victim.lastUsed)) victim = e;
      }
      void close(victim!, `the session limit (${MCP_SESSION_MAX}) was reached and it was idle longest`);
    }
  }

  function open(owner: SessionOwner): Entry {
    makeRoom();
    const session: Session = new Session({
      id: "", client: owner.label(), route: owner.route, capabilities: {}, ...(owner.app ? { app: owner.app() } : {}),
      ...(owner.scope ? { denies: (r) => { const d = session.scope?.get()?.deny; return d === undefined ? undefined : denyBlocksRequest(d, r); } } : {}),
      ...(owner.node ? { node: owner.node.id, pc: owner.node.name, ...(owner.node.hub_url ? { hubBase: owner.node.hub_url } : {}) } : {}),
    });
    if (owner.scope) {
      const read = owner.scope.bind(owner);
      let last: { text: string; parsed: ParsedScope } | undefined;
      session.scope = {
        key: owner.key,
        get: () => {
          const l = read();
          if (l === undefined) return undefined;
          const text = JSON.stringify(l);
          if (last?.text !== text) last = { text, parsed: scopeOf(l) };
          return last.parsed;
        },
      };
    }
    const e = {} as Entry;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      // Called before the initialize request reaches the server: the session is known from its first message on.
      onsessioninitialized: (id) => {
        e.id = id;
        e.registered = true;
        session.info.id = id;
        session.info.since = core.clock.now();
        entries.set(id, e);
        o.sessions.add(session);
        log.info(`${kindOf(owner)} MCP session ${id} opened for ${session.info.client}`);
      },
    });
    const server = createMcpServer(core, o.toolset, session);
    const prevClose = server.onclose;
    // A DELETE from the client, close() here, or a transport failure all end up here.
    server.onclose = () => {
      prevClose?.();
      drop(e);
    };
    Object.assign(e, { id: "", owner, session, transport, server, lastUsed: core.clock.now(), active: 0, registered: false });
    return e;
  }

  /** Hands the request to the session's transport; the response counts as activity (and as work for a POST). */
  async function run(e: Entry, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const counted = req.method === "POST";
    e.lastUsed = core.clock.now();
    if (counted) e.active++;
    const done = new Promise<void>((resolve) => {
      res.once("close", () => {
        if (counted) e.active--;
        e.lastUsed = core.clock.now();
        const end = ` via ${e.session.info.pc ?? ""}`;
        if (counted && e.owner.used && e.session.info.client.endsWith(end)) e.owner.used(e.session.info.client.slice(0, -end.length), isRecord(body) && body.method === "tools/call");
        resolve();
      });
    });
    if (counted) void o.track(done).catch(() => {});
    openStreamAtOnce(res);   // the standalone GET stream too: it may have nothing to say for minutes
    await e.transport.handleRequest(req, res, body);
  }

  /**
   * An event stream starts with a comment line as soon as its headers are written. A proxy in front of the hub (a
   * tunnel) may hold the headers until the body starts, so without it a slow call looked like a hub that does not
   * answer: an attached PC gave up after its connect timeout and sent the call again. SSE readers skip comments.
   */
  function openStreamAtOnce(res: ServerResponse): void {
    const writeHead = res.writeHead.bind(res) as (...a: unknown[]) => ServerResponse;
    (res as { writeHead: (...a: unknown[]) => ServerResponse }).writeHead = (...args: unknown[]): ServerResponse => {
      const out = writeHead(...args);
      // The headers come as an object or as name/value pairs (the SDK's adapter); either way they name the type.
      const head = JSON.stringify(args.slice(1)).toLowerCase();
      const stream = String(res.getHeader("content-type") ?? "").startsWith("text/event-stream") || head.includes("text/event-stream");
      // An answer that was ready at once is sent with its length (the adapter does so): nothing may be added to it.
      const sized = res.getHeader("content-length") !== undefined || head.includes("content-length");
      if (stream && !sized && !res.writableEnded) {
        res.flushHeaders();
        res.write(": open\n\n");
      }
      return out;
    };
  }

  async function serve(req: IncomingMessage, res: ServerResponse, owner: SessionOwner): Promise<void> {
    if (closed) return shuttingDown(res);
    const method = req.method ?? "GET";
    if (method !== "POST" && method !== "GET" && method !== "DELETE") {
      return rpcError(res, 405, -32000, "Method not allowed.", { allow: "GET, POST, DELETE" });
    }

    let body: unknown;
    if (method === "POST") {
      const declared = Number(req.headers["content-length"]);
      const tooLarge = (): void => {
        // The rest of the body is read and thrown away (never kept), so the client can finish sending and read the 413;
        // a connection closed under an unread body would reach the client as a reset instead.
        req.resume();
        rpcError(res, 413, -32000, `Payload Too Large: the request body must not exceed ${MCP_BODY_MAX} bytes.`);
      };
      if (declared > MCP_BODY_MAX) return tooLarge();
      let raw: Buffer;
      try { raw = await readCapped(req, MCP_BODY_MAX); } catch (e) {
        if (e instanceof TooLarge) return tooLarge();
        throw e;
      }
      try { body = JSON.parse(raw.toString("utf8")); } catch {
        return rpcError(res, 400, -32700, "Parse error: Invalid JSON");
      }
    }

    const sessionId = req.headers["mcp-session-id"];
    if (typeof sessionId === "string") {
      const known = entries.get(sessionId);
      // Another owner's session is not this token's to see: answered as unknown.
      if (known === undefined || known.owner.key !== owner.key || known.closing !== undefined) return rpcError(res, 404, -32001, "Session not found");
      return run(known, req, res, body);
    }
    const initialize = method === "POST" && (Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body));
    if (!initialize) return rpcError(res, 400, -32000, "Bad Request: Mcp-Session-Id header is required");

    sweep();
    const e = open(owner);
    try {
      await e.server.connect(e.transport);
      await run(e, req, res, body);
    } finally {
      // Refused before it began (a bad Accept header, a batch with two initializes): nothing to keep.
      if (!e.registered) void close(e, "not initialized");
    }
  }

  return {
    serve: (req, res, owner) => serve(req, res, owner).catch((e: unknown) => {
      log.error(`${kindOf(owner)} MCP request failed: ${errorText(e)}`);
      if (res.headersSent) res.destroy();
      else rpcError(res, 500, -32603, "Internal error.");
    }),
    closeIfEnded(sessionId) {
      const known = typeof sessionId === "string" ? entries.get(sessionId) : undefined;
      if (known !== undefined && !known.owner.live()) void close(known, ended(known));
    },
    async closeAll() {
      closed = true;
      stopSweep();
      await Promise.all([...entries.values()].map((e) => close(e, "the hub is stopping")));
    },
    get closed() { return closed; },
  };
}

/** `/mcp`: OAuth access tokens of the hub's own store, the Origin rule, sessions bound to the grant. */
export function createRemoteMcp(o: RemoteMcpOptions): RemoteMcp {
  const { store } = o;
  const pool = o.pool ?? createMcpSessions(o);
  const challenge = (base: string, extra = ""): string => `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${MCP_PATH}"${extra}`;
  const grantLive = (grant: string): boolean => store.grants().some((g) => g.id === grant);

  /**
   * What the audit, the approval rows and the status tool call the session: "<name> (<client_id>)", or the client id
   * alone for an unnamed client. A name is chosen by the client itself, so the id is what tells two "Claude" apart.
   */
  function labelOf(grantId: string, clientId: string): string {
    const g = store.grants().find((x) => x.id === grantId);
    const name = g?.client_name ?? store.client(clientId)?.client_name;
    const id = shortId(clientId);
    return name === undefined ? id : `${name} (${id})`;
  }

  function appOf(grantId: string, clientId: string): NonNullable<SessionInfo["app"]> {
    const g = store.grants().find((x) => x.id === grantId), name = g?.client_name ?? store.client(clientId)?.client_name;
    const site = store.client(clientId)?.redirect_uris.flatMap((r) => { try { const u = new URL(r); return u.protocol === "https:" ? [u.hostname] : []; } catch { return []; } })[0];
    return { grant: grantId, client_id: clientId, ...(name !== undefined ? { name } : {}), ...(g?.personal ? { personal: true as const } : {}), ...(site !== undefined ? { site } : {}) };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const base = o.base();
    if (base === undefined) return send(res, 404, { error: "not_found", error_description: MCP_PUBLIC_URL_MISSING });
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== base.toLowerCase() && !EXTRA_ORIGINS.has(origin.toLowerCase())) {
      return send(res, 403, { error: "forbidden", error_description: "Requests from a web page of another site are refused." });
    }
    if (pool.closed || o.stopping?.() === true) return shuttingDown(res);

    const token = bearerOf(req);
    if (token === undefined) {
      return send(res, 401, { error: "unauthorized", error_description: "This endpoint needs an OAuth access token (Authorization: Bearer)." },
        { "www-authenticate": challenge(base) });
    }
    const access = store.access(token);
    if (access === undefined) {
      // A session whose connection ended goes with it; an expired access token of a live connection only needs a refresh.
      pool.closeIfEnded(req.headers["mcp-session-id"]);
      return send(res, 401, { error: "invalid_token", error_description: "The access token is unknown or expired." },
        { "www-authenticate": challenge(base, ', error="invalid_token", error_description="The access token is unknown or expired"') });
    }
    if (!access.scope.split(" ").includes(SCOPE)) {
      return send(res, 403, { error: "insufficient_scope", error_description: `The access token lacks the ${SCOPE} scope.` },
        { "www-authenticate": challenge(base, `, error="insufficient_scope", scope="${SCOPE}"`) });
    }
    const { grant, client_id } = access;
    return pool.serve(req, res, {
      key: `grant:${grant}`, route: "remote", label: () => labelOf(grant, client_id), live: () => grantLive(grant), app: () => appOf(grant, client_id),
      scope: () => store.grants().find((g) => g.id === grant)?.limits,
    });
  }

  return {
    handle: (req, res) => handle(req, res).catch((e: unknown) => {
      o.core.log.error(`remote MCP request failed: ${errorText(e)}`);
      if (res.headersSent) res.destroy();
      else rpcError(res, 500, -32603, "Internal error.");
    }),
    closeAll: () => pool.closeAll(),
  };
}

/**
 * `/node/mcp`, called by the node routes once the device token named `node`: the PC's relayed client sessions, with
 * `route: "attached"` and the PC as their owner. `paired` says whether the PC is still attached (the sweep asks).
 */
export function nodeMcp(pool: McpSessions, paired: (id: string) => boolean, used?: (id: string, program: string, called: boolean) => void): (req: IncomingMessage, res: ServerResponse, node: { id: string; name: string; hub_url?: string }) => Promise<void> {
  return (req, res, node) => {
    const pc = { id: node.id, name: node.name, ...(node.hub_url ? { hub_url: node.hub_url } : {}) };
    return pool.serve(req, res, { key: `node:${pc.id}`, route: "attached", label: () => pc.name, node: pc, live: () => paired(pc.id), ...(used ? { used: (program: string, called: boolean) => used(pc.id, program, called) } : {}) });
  };
}
