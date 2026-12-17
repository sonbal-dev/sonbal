// The CDP gate (B1, design 5 6.1): the one door an unmodified CDP client (Playwright's connectOverCDP, a raw WebSocket
// client) uses to drive the user's browser through Sonbal. It listens on a loopback port of its own (never the admin
// port, and never on a hub) and accepts a request only when all four hold: the peer is loopback, the path carries a live
// session's secret, there is no Origin header, and Host is 127.0.0.1:<port> or localhost:<port>. A wrong or unknown secret
// gets the same 404 as an unknown path.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import type { Core } from "../../core/index.js";
import type { Redactor } from "../../core/redact.js";
import { SonbalError } from "../../core/types.js";
import { acceptsPeer } from "../extension/hub.js";
import type { TabInfo } from "../extension/protocol.js";
import type { EngineStatus, EngineStatusFn } from "./diagnose.js";
import type { ControlSession } from "./session.js";
import type { ControlSessions } from "./sessions.js";
import type { BackendVersion } from "./types.js";

export const CDP_PREFIX = "/cdp";
/** The DevTools protocol version /json/version and Browser.getVersion report. */
export const PROTOCOL_VERSION = "1.3";
/** The browser revision the gate reports (no real one exists behind the extension). */
export const GATE_REVISION = "@0";
/** One minute: refusals are logged at most this often, as a count. */
export const REFUSAL_LOG_MS = 60_000;
/**
 * The largest WebSocket message a client may send the gate. Commands are small, but a client may send a large one (a file
 * for DOM.setFileInputFiles, an Input.insertText of a big text); 64 MiB keeps one message bounded in memory without
 * refusing real work. The extension's own frame is 4 MiB: Task 9's relay caps or chunks a command to that size on its way.
 */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
const NOT_FOUND = "Not Found";

/** The engines Sonbal runs against a session through an engine alias (S4): their connections are tagged with the name. */
export type EngineAliasName = "agent-browser" | "browser_run";

/** What the gate needs of a control session (Task 10) or of the internal reader scope (Task 20). */
export interface GateTarget {
  secret: string;
  version(): { product: string; userAgent: string; revision: string };
  /** The owner's own tabs; the gate lists only the attachable ones. */
  targets(): TabInfo[];
  /** Takes over an accepted `/devtools/browser` WebSocket; `o.engine` names the engine when it came on an engine alias. */
  connect(ws: WebSocket, o?: { engine?: string }): void;
  /** Aborted when the target starts to end (a session's end, or the daemon letting it go): its engine aliases drop then. */
  readonly endSignal?: AbortSignal;
}

/**
 * The control layer of a PC's daemon: the gate and the browser sessions behind it (sessions.ts starts both), what status
 * reads of the core, and the registry of the engine layer's status (B2 registers there; diagnose.ts `makeControl`).
 */
export interface Control {
  gate: CdpGate;
  sessions: ControlSessions;
  core: Pick<Core, "queue" | "extension">;
  /** Adds a function that says how a session's engine processes are; answers the function that removes it. */
  registerEngineStatus(fn: EngineStatusFn): () => void;
  /** Every registered function's answer for the session. */
  engineStatus(s: ControlSession): EngineStatus[];
}

/** A new session secret: 32 random bytes, base64url (43 characters), masked in every answer and log while it lives. */
export function newGateSecret(redactor: Pick<Redactor, "register">): string {
  const s = randomBytes(32).toString("base64url");
  redactor.register(s);
  return s;
}

/** Stops masking a secret that was dropped with its session. */
export function dropGateSecret(redactor: Pick<Redactor, "unregister">, secret: string): void {
  redactor.unregister(secret);
}

/** Constant-time equality: the length is compared first (a length is not secret: every secret has the same one). */
export function secretEquals(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The gate's values for a backend's browser identity, shared by /json/version and Browser.getVersion. An older extension
 * sends no user agent: one is made from the version.
 */
export function gateVersion(v: BackendVersion): { product: string; userAgent: string; revision: string } {
  const userAgent = v.userAgent !== "" ? v.userAgent
    : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v.version} Safari/537.36`;
  return { product: v.product, userAgent, revision: GATE_REVISION };
}

type Check = { ok: true; secret: string; rest: string } | { ok: false; status: 403 | 404; reason: string };

function check(r: { remoteAddress?: string | undefined; headers: IncomingHttpHeaders; url?: string | undefined }, port: number): Check {
  if (!acceptsPeer(r.remoteAddress)) return { ok: false, status: 403, reason: "bad peer" };
  if (r.headers.origin !== undefined) return { ok: false, status: 403, reason: "bad Origin" };
  const host = r.headers.host?.toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return { ok: false, status: 403, reason: "bad Host" };
  const path = (r.url ?? "").split(/[?#]/, 1)[0]!;
  if (!path.startsWith(`${CDP_PREFIX}/`)) return { ok: false, status: 404, reason: "unknown path" };
  const tail = path.slice(CDP_PREFIX.length + 1);
  const slash = tail.indexOf("/");
  const secret = slash < 0 ? tail : tail.slice(0, slash);
  if (secret === "") return { ok: false, status: 404, reason: "unknown path" };
  return { ok: true, secret, rest: slash < 0 ? "" : tail.slice(slash) };
}

/** The four conditions of design 5 6.1 that need no state; the live-secret check follows in the gate (a 404 either way). */
export function acceptRequest(
  r: { remoteAddress?: string | undefined; headers: IncomingHttpHeaders; url?: string | undefined }, port: number,
): { ok: true; secret: string; rest: string } | { ok: false; status: 403 | 404 } {
  const c = check(r, port);
  return c.ok ? c : { ok: false, status: c.status };
}

const SECRET_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export class CdpGate {
  private server: Server | undefined;
  private listening: number | undefined;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false });
  /** Refusals since the last log line, by reason. */
  private readonly refused = new Map<string, number>();
  private lastLogAt = Number.NEGATIVE_INFINITY;
  private flushTimer: NodeJS.Timeout | undefined;
  /** Upgrade sockets the gate owns (Node stops tracking a socket after `upgrade`): destroyed on close. */
  private readonly upgrades = new Set<Duplex>();
  /** The daemon's own scopes (the reader's, Task 20) by their secret. */
  private readonly internals = new Map<string, GateTarget>();
  /** Engine aliases (S4) by their secret: a second door to a session, tagged with the engine, dropped with the session. */
  private readonly aliases = new Map<string, { secret: string; target: GateTarget; engine: EngineAliasName; drop(): void }>();

  constructor(
    private readonly core: Pick<Core, "log" | "redactor">,
    private readonly lookup: (secret: string) => GateTarget | undefined,
  ) {}

  get port(): number | undefined { return this.listening; }

  endpoint(secret: string): { ws: string; http: string } {
    return { ws: `ws://127.0.0.1:${this.listening}${CDP_PREFIX}/${secret}/devtools/browser`, http: `http://127.0.0.1:${this.listening}${CDP_PREFIX}/${secret}` };
  }

  /**
   * A scope of the daemon's own behind the gate (Task 20): `reader`, where the reads' Playwright reaches the dedicated
   * browser. It gets a secret of its own (masked while it lives) and the same four checks as a session; `drop` closes the
   * door again (the browser it led to is gone). The gate must be listening.
   */
  internal(name: "reader", target: Omit<GateTarget, "secret">): { ws: string; drop(): void } {
    if (this.listening === undefined) throw new Error(`the CDP gate is not listening (internal scope ${name})`);
    const secret = newGateSecret(this.core.redactor);
    this.internals.set(secret, { secret, version: () => target.version(), targets: () => target.targets(), connect: (ws) => target.connect(ws) });
    let dropped = false;
    return {
      ws: this.endpoint(secret).ws,
      drop: () => {
        if (dropped) return;
        dropped = true;
        this.internals.delete(secret);
        dropGateSecret(this.core.redactor, secret);
      },
    };
  }

  /**
   * An engine alias (S4, P7): a second 32-byte secret for the live session `session`, for an engine Sonbal runs (agent-
   * browser, the browser_run child). A connection on it reaches `session.connect` with `{ engine }`, so the session can
   * tell its own engines from the user's scripts (an engine never keeps a session from idling). The alias is masked while
   * it lives and is dropped with the session: at its end signal, or at a request once the lookup no longer knows the
   * session. `drop` (the tool session's, at its close) is idempotent. The gate must be listening.
   */
  alias(session: GateTarget, engine: EngineAliasName): { ws: string; http: string; drop(): void } {
    if (this.listening === undefined) throw new Error(`the CDP gate is not listening (engine alias ${engine})`);
    if (session.endSignal?.aborted || !this.isLive(session)) throw new SonbalError("bad_request", "the browser session has ended: no engine alias is given for it");
    const secret = newGateSecret(this.core.redactor);
    let dropped = false;
    const drop = (): void => {
      if (dropped) return;
      dropped = true;
      this.aliases.delete(secret);
      dropGateSecret(this.core.redactor, secret);
      session.endSignal?.removeEventListener("abort", drop);
    };
    this.aliases.set(secret, { secret, target: session, engine, drop });
    session.endSignal?.addEventListener("abort", drop, { once: true });
    return { ...this.endpoint(secret), drop };
  }

  /** Whether the lookup still gives `target` for its own secret (a session that ended is gone from it). */
  private isLive(target: GateTarget): boolean {
    const now = this.lookup(target.secret);
    return now === target;
  }

  /** Binds `127.0.0.1:0` and resolves with the port. `unref`: the gate never keeps the process alive (a private one). */
  async listen(o: { unref?: boolean } = {}): Promise<number> {
    if (this.server) return this.listening!;
    const server = createServer((req, res) => this.onRequest(req, res));
    server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    server.on("clientError", (_e, socket) => { if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"); else socket.destroy(); });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    if (o.unref) server.unref();
    this.server = server;
    this.listening = (server.address() as { port: number }).port;
    return this.listening;
  }

  async close(): Promise<void> {
    this.flushRefusals();
    const server = this.server;
    this.server = undefined;
    this.listening = undefined;
    for (const c of this.wss.clients) c.terminate();
    for (const u of this.upgrades) u.destroy();
    for (const a of [...this.aliases.values()]) a.drop();
    this.upgrades.clear();
    if (!server) return;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  }

  /** Counts a refusal; a line goes to the log at most once a minute (the first one at once), never with the path. */
  private refuse(reason: string): void {
    this.refused.set(reason, (this.refused.get(reason) ?? 0) + 1);
    const wait = this.lastLogAt + REFUSAL_LOG_MS - Date.now();
    if (wait <= 0) this.flushRefusals();
    else if (!this.flushTimer) {
      // The count is written on time even when no further refusal comes; the timer never keeps the daemon alive.
      this.flushTimer = setTimeout(() => this.flushRefusals(), wait);
      this.flushTimer.unref();
    }
  }

  private flushRefusals(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    if (this.refused.size === 0) return;
    const n = [...this.refused.values()].reduce((a, b) => a + b, 0);
    this.core.log.warn(`refused ${n} CDP request${n === 1 ? "" : "s"} (${[...this.refused.keys()].join(", ")})`);
    this.refused.clear();
    this.lastLogAt = Date.now();
  }

  /**
   * The target an accepted request addresses, the secret it came on (a session's own, or an engine alias), and the alias's
   * engine; or the status to refuse with (every 404 looks the same).
   */
  private resolve(req: IncomingMessage): { target: GateTarget; rest: string; secret: string; engine?: EngineAliasName } | { status: 403 | 404 } {
    const port = this.listening;
    const c = port === undefined ? ({ ok: false, status: 404, reason: "closed" } as const)
      : check({ remoteAddress: req.socket.remoteAddress, headers: req.headers, url: req.url }, port);
    if (!c.ok) { this.refuse(c.reason); return { status: c.status }; }
    const shaped = SECRET_SHAPE.test(c.secret);
    const alias = shaped ? this.aliases.get(c.secret) : undefined;
    if (alias) {
      // P7: an alias of a session that is not live any more is dropped here, and refused like any unknown secret.
      if (!this.isLive(alias.target)) { alias.drop(); this.refuse("unknown path"); return { status: 404 }; }
      // As for a session's secret, the match is confirmed in constant time before anything is served.
      if (!secretEquals(alias.secret, c.secret)) { this.refuse("unknown path"); return { status: 404 }; }
      return { target: alias.target, rest: c.rest, secret: c.secret, engine: alias.engine };
    }
    const target = shaped ? (this.internals.get(c.secret) ?? this.lookup(c.secret)) : undefined;
    // The lookup may be a hash lookup: the match is confirmed in constant time before anything is served.
    if (!target || !secretEquals(target.secret, c.secret)) { this.refuse("unknown path"); return { status: 404 }; }
    return { target, rest: c.rest, secret: c.secret };
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    try { this.handle(req, res); } catch (e) {
      // A failing target must not stop the daemon; the answer names neither the URL nor the error.
      this.core.log.warn(`a CDP request failed: ${e instanceof Error ? e.constructor.name : "error"}`);
      if (!res.headersSent) plain(res, 500); else res.destroy();
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const r = this.resolve(req);
    if ("status" in r) { plain(res, r.status); return; }
    const rest = r.rest.length > 1 && r.rest.endsWith("/") ? r.rest.slice(0, -1) : r.rest;
    if (req.method !== "GET") { plain(res, 404); return; }
    if (rest === "/json/version") {
      const v = r.target.version();
      json(res, {
        Browser: v.product, "Protocol-Version": PROTOCOL_VERSION, "User-Agent": v.userAgent, "V8-Version": "", "WebKit-Version": "",
        // The address of the door the request came through: an engine alias names itself, not the session's secret.
        webSocketDebuggerUrl: this.endpoint(r.secret).ws,
      });
      return;
    }
    if (rest === "/json/list" || rest === "/json") {
      json(res, r.target.targets().filter((t) => t.attachable && t.targetId !== undefined)
        .map((t) => ({ id: t.targetId, type: "page", title: t.title, url: t.url })));
      return;
    }
    plain(res, 404);
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => {});
    this.upgrades.add(socket);
    socket.once("close", () => this.upgrades.delete(socket));
    try {
      const r = this.resolve(req);
      if ("status" in r) { end(socket, r.status); return; }
      if (r.rest !== "/devtools/browser") { end(socket, 404); return; }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        try { if (r.engine !== undefined) r.target.connect(ws, { engine: r.engine }); else r.target.connect(ws); } catch (e) {
          this.core.log.warn(`a CDP connection failed: ${e instanceof Error ? e.constructor.name : "error"}`);
          ws.terminate();
        }
      });
    } catch (e) {
      this.core.log.warn(`a CDP upgrade failed: ${e instanceof Error ? e.constructor.name : "error"}`);
      socket.destroy();
    }
  }
}

function body(status: number): string { return status === 404 ? NOT_FOUND : (STATUS_CODES[status] ?? ""); }

function plain(res: ServerResponse, status: number): void {
  const text = body(status);
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(text), Connection: "close" });
  res.end(text);
}

function json(res: ServerResponse, value: unknown): void {
  const text = JSON.stringify(value);
  res.writeHead(200, { "Content-Type": "application/json; charset=UTF-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function end(socket: Duplex, status: number): void {
  const text = body(status);
  // The socket is the gate's after `upgrade`: a client that keeps its side open must not keep it alive (as ws's abortHandshake).
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
}
