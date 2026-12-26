// The daemon's side of the browser extension (design 4, 5.2): the `/extension` WebSocket path on the admin server (local
// mode only), who may connect, pairing, and the requests the daemon sends to a connected extension.
//
// A connection is accepted only from a loopback peer with the extension's own `chrome-extension://<id>` Origin (a web
// page cannot set that header), and only when its handshake is done within 5 s: a hello, the daemon's challenge (its
// proof that it holds this run's secret, which only the user can read from the extension's folder), and the
// extension's prove (its own proof, and its token). A prove with a known token is welcomed; one without a token pairs at
// once while the install window is open, and otherwise waits as pending (the socket stays open) until the user accepts
// or rejects it.
import { randomBytes } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { requestBlockedOrigins } from "../../core/admin-origin.js";
import type { Core } from "../../core/index.js";
import { BRAND } from "../../brand.js";
import { CAUSES, SonbalError, type Cause, type FailureExtra } from "../../core/types.js";
import { startHttp } from "../../daemon/http.js";
import { VERSION } from "../../version.js";
import { ANSWERS, TOO_MANY_ANSWERS, type AnswerBudget } from "../answer-budget.js";
import { asStages } from "../render-types.js";
import { acceptsPeer } from "../peer.js";
import { isBuildId, readBuild } from "./install.js";
import { lastUsedProfile, localStateDir } from "./launch.js";
import { Pairings, type Pairing } from "./pairings.js";
import { EVENT_BATCH_MAX_ITEMS, FILE_ACCESS_FACTS } from "./wire.js";
import { passByUia, UIA_MIN_MS, UIA_TIMEOUT_MS, UIA_WHY, uiaStepNote, type UiaPassResult } from "./uia-pass.js";
import {
  asAssist, asAssistNote, asExtEvent, asFileHeader, asHello, asProve, CHUNK_MAX_BYTES, CLOSE, CONTROL_ANSWER_MAX_BYTES, DANGER, EVENT_ASSEMBLIES_MAX, EVENT_CHUNKS_TOTAL_MAX_BYTES, EVENT_CHUNKS_TTL_MS, EXTENSION_IDS, EXTENSION_PATH, HELLO_TIMEOUT_MS, isControlOp,
  MAX_CHUNKS_PER_JSON, MAX_PAYLOAD_BYTES, NO_DIALOG, parseFrame,
  workWindowTitle,
  proofMatches, proofOf, type Assist, type BrowserInfo, type Challenge, type ExtEvent, type Hello, type RequestOp, type Welcome,
} from "./protocol.js";
import { errorText, isRecord } from "../../core/util.js";

/**
 * An extension's failure whose cause is not one of CAUSES (reported as upstream_error). The extension's own cause is kept
 * here, as a field of the error and not in `extra`: `extra` reaches the agent's answer, this does not.
 */
export class ExtensionFailure extends SonbalError {
  constructor(message: string, extra: FailureExtra, readonly extensionCause: string) { super("upstream_error", message, extra); }
}

/** A connected, paired extension. `pairing` is refreshed from the store whenever connections are listed. */
export interface Connection {
  pairing: Pairing; browser: BrowserInfo; build: string; since: number; lastSignal: number;
  /** The browser's user agent from its hello; absent for an older extension. */
  userAgent?: string;
  /** Chrome lets the extension into file: pages (its hello said so): only the daemon's checks keep the tools from local files. */
  fileAccess?: true;
  /** The port the browser connected from (the peer's port of its loopback socket): it tells which process owns the connection. */
  remotePort?: number;
}

export type ExtensionStatus =
  | { type: "connected"; connection: Connection }
  | { type: "disconnected"; connection: Connection }
  | { type: "pending"; key: string; browser: BrowserInfo }
  | { type: "pending_closed"; key: string };

/** What the hub uses of the core; read when needed (selfOrigins is set once the admin server listens). */
export type ExtensionHubCore = Pick<Core, "kv" | "clock" | "config" | "log" | "redactor" | "selfOrigins" | "paths" | "queue">;

/**
 * The core.queue line warning passes wait in: one pass at a time on this computer (each brings a window to the front
 * and gives the focus back). Anything else that drives the pass window or UI Automation takes the same line.
 */
export const PASS_LINE = "uia-pass";
/**
 * The daemon log's note when Chrome lets a paired extension into file: pages (logged once per pairing and daemon run, as
 * information: it is an unpacked extension's default, F5).
 */
export const FILE_ACCESS_NOTE = (name: string): string =>
  `the browser extension (${name}) has "Allow access to file URLs" on. ${FILE_ACCESS_FACTS}`;

/**
 * The browser profile a newly paired extension runs in: the browser's last used profile, from its Local State file
 * (the extension cannot tell its own profile folder). Undefined when it does not say.
 */
export type ProfileOf = (browser: BrowserInfo) => string | undefined;
export const lastUsedProfileOf: ProfileOf = (b) => lastUsedProfile(localStateDir(b.name));

export { ANSWERS_IN_FLIGHT_MAX } from "../answer-budget.js";

export interface ExtensionHubOptions {
  /** Default: lastUsedProfileOf. */
  profileOf?: ProfileOf;
  /** The budget of answers in assembly (default: the daemon's one, ANSWERS, shared with the dedicated browser's pipe). */
  answers?: AnswerBudget;
  /** The build of the installed extension files (default: `<home>/extension/build.json`); undefined when unknown. */
  installedBuild?: () => string | undefined;
}

/** The last time a read waited for a paired extension that was away: whether its browser was started and it connected. */
export interface WaitOutcome { pairing: string; started: boolean; connected: boolean; at: number }

/** A warning pass leaves the read this much of its time (the page still loads and is read after it). */
export const ASSIST_RESERVE_MS = 5_000;
/** Why an assist was refused. */
export const ASSIST_REFUSED = {
  noRead: "no read of this extension is waiting for a warning pass",
  again: "a warning is passed at most once per read",
  malformed: "the request to pass a warning is malformed or asks for a warning that is never passed",
  otherSite: "the warning is for another site than the one being read",
  skip: "this read leaves warnings to the dedicated window (the daemon asked the extension not to pass them)",
  noProcess: "the window the first ask proved has no known process, so it is not used",
} as const;
/** The pass itself failed (UI Automation threw). */
export const ASSIST_FAILED = (e: unknown): string => `the warning could not be passed (${errorText(e)})`;
/** The pass ends at least this long before the extension stops waiting for its answer. */
export const ASSIST_ANSWER_MS = 1_000;
/** The log line of an HTTPS-First ask that only proved the pass window (its press comes next). */
export const PROVED_LOG = (host: string): string => `proved the browser extension's pass window for Chrome's HTTPS-First warning for ${host}`;
/** After an ask that only proved the work window: the pass's press, and its one retry after NO_DIALOG. */
export const RETRIES_AFTER_PROOF = 2;
/** In the log line of a pass that was not passed: its button was pressed, but its effect was not seen in time. */
export const PRESSED_NOTE = "; its button was pressed (the extension waits for the page a little)";
/** A certificate pass raised its pass window for the walk (B1 Task 17b), said in its log line. */
export const RAISED_NOTE = "; the pass window was raised above the other windows to find the warning";
/** The log line of an assist_note saying the page loaded when its warning was loaded again (nothing was pressed). */
export const LOADED_LOG = (host: string): string => `the page of ${host} loaded without a press when the browser extension loaded its warning again (not passed by ${BRAND.product})`;
/** The log line of an assist_note: the extension put its pass's tab back `n` times during the pass for `host`. */
export const PUT_BACK_LOG = (n: number, host: string): string =>
  `the browser extension put the pass window's active tab back ${n} time${n === 1 ? "" : "s"} during the warning pass for ${host}`;

/** At most this many extensions wait for the user to accept them; a new one closes the oldest. */
export const MAX_PENDING = 8;

interface Inflight {
  op: RequestOp;
  /** When the request times out (Date.now() scale). */
  endsAt: number;
  /** The read asked for its one warning pass; its nonce; the work window its HTTPS-First ask proved when Chrome showed no dialog (the one second ask uses it). */
  assisted?: boolean;
  nonce?: string;
  noDialogHandle?: number;
  /** The process that window belonged to when it was proven. */
  noDialogPid?: number;
  /** The first ask's warning: the later asks of the pass must be for the same kind, host and title. */
  firstAsk?: { kind: string; host: string; title: string };
  /** The asks with a proven window made so far, and whether the first ask only proved the window (it pressed nothing). */
  retries?: number;
  proved?: boolean;
  /** A read's host (lowercase), which an assist's host must be (or one of its server redirects'). */
  host?: string;
  /** The host its warning pass was asked for (the read's or a server redirect's). */
  passHost?: string;
  /** The read said warning_pass "skip": no assist of it is taken (an older extension may still ask). */
  skipPass?: boolean;
  /** Told synchronously when the request's answer (a result or an error) is read (SendOptions.onAnswer). */
  arrived?: () => void;
  chunks: Map<number, Buffer>;
  total: number;
  limit: number;
  /** A control op's answer: its limit is told as "the response is too large", not as a file's. */
  control: boolean;
  /** Ends the request with `error` or `value`; `cancel` also tells the extension to stop. */
  stop(error: Error | undefined, cancel: boolean, value?: unknown): void;
  /** Aborted when the request ends (stop): a warning pass of it still waiting in PASS_LINE leaves the line. */
  ended: AbortController;
}
/** The chunks of one large event so far; dropped when `timer` fires. */
interface EventChunks { chunks: Map<number, Buffer>; total: number; timer: ReturnType<typeof setTimeout> }
interface Live { conn: Connection; ws: WebSocket; requests: Map<string, Inflight>; events: Map<string, EventChunks> }
interface Socket {
  ws: WebSocket;
  stage: "hello" | "prove" | "pending" | "live" | "closed";
  live?: Live;
  pendingKey?: string;
  /** The peer's port of the accepted connection (Connection.remotePort). */
  remotePort?: number;
  /** Between the challenge and the prove: the hello and the daemon's nonce. */
  hello?: Hello;
  nonce?: string;
}
interface PendingEntry { key: string; browser: BrowserInfo; build: string; userAgent?: string; fileAccess?: true; at: number; socket: Socket }

const cancelled = (): SonbalError => new SonbalError("unreachable", "the request was cancelled by the caller");
const duration = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);
/** A size as "256 MB" when it is whole mebibytes, else in bytes. */
const sizeText = (n: number): string => (n >= 1024 * 1024 && n % (1024 * 1024) === 0 ? `${n / (1024 * 1024)} MB` : `${n} bytes`);
/** The text of a request that got no answer in time; the one place it is built (later tasks wrap it, never rebuild it). */
const noAnswer = (op: string, tabId: unknown, ms: number): string =>
  `the browser did not answer ${op} within ${duration(ms)}${typeof tabId === "number" ? ` (tab ${tabId})` : ""}`;

/**
 * A request the extension did not answer in time. The text is the hub's one sentence; the control layer (Task 18) wraps it
 * for the one tab it names and never words it again.
 */
export class NoAnswerError extends SonbalError {
  constructor(readonly op: string, readonly tabId: number | undefined, ms: number) { super("unreachable", noAnswer(op, tabId, ms)); }
}
/** At most this much of a refused Origin reaches the log. */
const ORIGIN_LOG_MAX = 200;

/** Whether `origin` is the extension's own (`chrome-extension://<id>` with an allowed id). */
export function acceptsOrigin(origin: string | undefined): boolean {
  return typeof origin === "string" && EXTENSION_IDS.some((id) => origin === `chrome-extension://${id}`);
}

function refuse(socket: Duplex, code: number): void {
  socket.on("error", () => {});
  socket.end(`HTTP/1.1 ${code} ${STATUS_CODES[code] ?? ""}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** The host (lowercase) an assist of the request may pass for: a read's address's, a pass.start's own `host` (F12). */
function hostOfReq(op: RequestOp, payload: Record<string, unknown>): string | undefined {
  if (op === "pass.start") return typeof payload.host === "string" && payload.host !== "" ? payload.host.toLowerCase() : undefined;
  const u = isRecord(payload.req) ? payload.req.url : undefined;
  try { return typeof u === "string" ? new URL(u).hostname.toLowerCase() : undefined; } catch { return undefined; }
}

/** The requests a warning pass may be asked for: a read, and a control tab's pass.start (B1 Task 17). */
const takesAssists = (op: RequestOp): boolean => op === "read" || op === "pass.start";

/** The read's max_bytes, when the payload has one. */
function maxBytesOf(payload: Record<string, unknown>): number | undefined {
  const n = isRecord(payload.req) ? payload.req.max_bytes : undefined;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Answers every WebSocket request on `server` 404: the admin server has none (its pages would send one to the sign-in). */
export function refuseUpgrades(server: Server): void {
  server.on("upgrade", (_req: IncomingMessage, socket: Duplex) => refuse(socket, 404));
}

/** Serves `/extension` on `server` (loopback only, see serveExtensionPort). */
export function serveExtension(server: Server, hub: ExtensionHub): void {
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => hub.handleUpgrade(req, socket, head));
}

/**
 * The extension's own port: a loopback server that serves `/extension` and nothing else, at a free port the extension
 * reads from its folder before every attempt. It is never the admin port, on a hub or not: a tunnel on the same machine
 * arrives over loopback too, but only at the admin port, so nothing from the internet reaches this one.
 */
export async function serveExtensionPort(hub: ExtensionHub): Promise<{ server: Server; port: number }> {
  const r = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, (_req, res) => { res.statusCode = 404; res.end(); });
  serveExtension(r.server, hub);
  hub.port = r.port;
  return r;
}

/** How many sessions adviseInstallOnce remembers (a long-running daemon sees many; the oldest is forgotten first). */
const MAX_ADVISED_SESSIONS = 1000;

export class ExtensionHub {
  readonly pairings: Pairings;
  /** The port the extension connects to, once serveExtensionPort listens. */
  port?: number;
  /** Keeps the windows the extension opens behind the user's (the daemon sets it; none: they open where Chrome puts them). */
  behind?: { expect(): Promise<void>; back(): void; close(): void };
  /** The answers in assembly, all extension links together (and the dedicated browser's pipe with the default budget). */
  private readonly answers: AnswerBudget;
  /**
   * This run's handshake secret (32 random bytes, base64url): written with the port into the extension's folder
   * (syncExtension), new at every start. Masked in every answer and log.
   */
  readonly secret = randomBytes(32).toString("base64url");
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES, perMessageDeflate: false });
  private readonly sockets = new Set<Socket>();
  /** The live connection of each pairing. */
  private readonly lives = new Map<string, Live>();
  /** The pairings whose file access was warned about in this daemon run. */
  private readonly fileAccessWarned = new Set<string>();
  private readonly waiting = new Map<string, PendingEntry>();
  private readonly waiters = new Set<() => void>();
  private readonly listeners = new Set<(e: ExtensionStatus) => void>();
  private readonly eventListeners = new Set<(conn: Connection, e: ExtEvent) => void>();
  private seq = 0;
  private closed = false;
  /** The MCP sessions already told to install the extension (oldest first; capped). */
  private readonly advised = new Set<string>();
  /** The installed build each pairing was told to reload for: told once per build, so a folder that differs cannot loop. */
  private readonly reloaded = new Map<string, string>();
  /** The connections already told to reload (by reloadOutdated or sendReload): a connection is told once. */
  private readonly reloadSent = new WeakSet<Connection>();
  private lastWaitOutcome: WaitOutcome | undefined;
  /** How a warning is passed: UI Automation (Windows). Tests replace it. */
  passWarning: typeof passByUia = passByUia;

  constructor(private readonly core: ExtensionHubCore, private readonly o: ExtensionHubOptions = {}) {
    this.answers = o.answers ?? ANSWERS;
    core.redactor.register(this.secret);
    this.pairings = new Pairings(core.kv, core.clock, {
      onError: (m) => core.log.warn(m),
      onRemoved: (ids) => {
        for (const id of ids) this.lives.get(id)?.ws.close(CLOSE.badToken, "the pairing was removed");
      },
    });
  }

  /** The admin server's `upgrade` event (local mode only, see serveExtension). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const path = (req.url ?? "").split("?")[0];
    if (path !== EXTENSION_PATH) { refuse(socket, 404); return; }
    if (!acceptsPeer(req.socket.remoteAddress)) {
      this.core.log.warn(`refused a browser extension connection from a peer that is not this computer (${req.socket.remoteAddress ?? "unknown"})`);
      refuse(socket, 403);
      return;
    }
    if (!acceptsOrigin(req.headers.origin)) {
      this.core.log.warn(`refused a browser extension connection with origin ${JSON.stringify((req.headers.origin ?? "").slice(0, ORIGIN_LOG_MAX))}`);
      refuse(socket, 403);
      return;
    }
    if (this.closed) { refuse(socket, 503); return; }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onSocket(ws, req.socket.remotePort));
  }

  paired(): boolean { return this.pairings.list().length > 0; }

  /** True the first time it is asked for `sessionId`: the install advice is given once per MCP session (design 4, 6). */
  adviseInstallOnce(sessionId: string): boolean {
    if (this.advised.has(sessionId)) return false;
    this.advised.add(sessionId);
    if (this.advised.size > MAX_ADVISED_SESSIONS) this.advised.delete(this.advised.values().next().value!);
    return true;
  }

  connected(): Connection[] {
    return [...this.lives.values()].map((l) => {
      l.conn.pairing = this.pairings.get(l.conn.pairing.id) ?? l.conn.pairing;
      return l.conn;
    });
  }

  /** The pinned pairing when it is connected, else the most recently connected one. */
  pick(): Connection | undefined {
    const list = this.connected();
    const pinned = this.pairings.pinned();
    const p = pinned === undefined ? undefined : list.find((c) => c.pairing.id === pinned);
    return p ?? list.reduce<Connection | undefined>((best, c) => (best === undefined || c.since > best.since ? c : best), undefined);
  }

  pending(): { key: string; browser: BrowserInfo; at: number }[] {
    return [...this.waiting.values()].map((p) => ({ key: p.key, browser: { ...p.browser }, at: p.at }));
  }

  /** Pairs the pending extension `key` and welcomes it with its token. Undefined when there is no such one (any more). */
  accept(key: string): Pairing | undefined {
    const p = this.waiting.get(key);
    if (!p) return undefined;
    this.waiting.delete(key);
    this.emit({ type: "pending_closed", key });
    if (p.socket.ws.readyState !== WebSocket.OPEN) return undefined;
    const { pairing, token } = this.pairings.add({ browser: p.browser });
    this.core.log.info(`paired a browser extension the user accepted (${pairing.name})`);
    this.goLive(p.socket, pairing, { build: p.build, browser: p.browser, ...(p.userAgent !== undefined ? { userAgent: p.userAgent } : {}), ...(p.fileAccess ? { fileAccess: true as const } : {}) }, token);
    return this.recordProfile(pairing);
  }

  /** Closes the pending extension `key`. */
  reject(key: string): boolean {
    const p = this.waiting.get(key);
    if (!p) return false;
    this.waiting.delete(key);
    p.socket.ws.close(CLOSE.rejected, "the pairing was rejected");
    this.emit({ type: "pending_closed", key });
    return true;
  }

  /** A connection (see pick) as soon as there is one, or undefined after `ms` or on abort. */
  waitForConnection(ms: number, signal?: AbortSignal): Promise<Connection | undefined> {
    const now = this.pick();
    if (now) return Promise.resolve(now);
    if (signal?.aborted || this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const done = (c: Connection | undefined): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
        resolve(c);
      };
      const waiter = (): void => done(this.closed ? undefined : this.pick());
      const onAbort = (): void => done(undefined);
      const timer = setTimeout(() => done(undefined), ms);
      this.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Sends request `op` with `payload` to `conn` and returns its result. File chunks are put together into
   * `result.file.bytes`; a control answer that came as `json_chunks` is parsed whole. A timeout or an abort tells the
   * extension to cancel. `maxBytes` limits the answer's bytes (default: a control op's CONTROL_ANSWER_MAX_BYTES, a read's
   * max_bytes). Failures are SonbalErrors.
   */
  request(conn: Connection, op: RequestOp, payload: Record<string, unknown>, o: { timeoutMs: number; signal?: AbortSignal; maxBytes?: number; onAnswer?: () => void }): Promise<unknown> {
    // A window the extension opens for this goes behind the user's (window-behind.ts), so its watcher is told first.
    const opens = op === "read" || op === "pass.start" || (op === "tabs.create" && payload.newWindow !== undefined);
    return this.behind !== undefined && opens ? this.behind.expect().then(() => this.ask(conn, op, payload, o)) : this.ask(conn, op, payload, o);
  }

  private ask(conn: Connection, op: RequestOp, payload: Record<string, unknown>, o: { timeoutMs: number; signal?: AbortSignal; maxBytes?: number; onAnswer?: () => void }): Promise<unknown> {
    const live = this.lives.get(conn.pairing.id);
    if (!live || live.conn !== conn || live.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new SonbalError("unreachable", "the browser extension is not connected"));
    }
    if (o.signal?.aborted) return Promise.reject(cancelled());
    const id = `r${++this.seq}`;
    const control = isControlOp(op);
    const limit = o.maxBytes ?? (control ? CONTROL_ANSWER_MAX_BYTES : maxBytesOf(payload) ?? this.core.config.get().web.max_bytes);
    return new Promise((resolve, reject) => {
      const ended = new AbortController();
      const onAbort = (): void => stop(cancelled(), true);
      const timer = setTimeout(() => stop(new NoAnswerError(op, typeof payload.tabId === "number" ? payload.tabId : undefined, o.timeoutMs), true), o.timeoutMs);
      const stop = (error: Error | undefined, cancel: boolean, value?: unknown): void => {
        const r = live.requests.get(id);
        if (!r) return;
        live.requests.delete(id);
        // The chunks it held are put together (or dropped) by now: their room in the budget is given back.
        this.answers.give(r.total);
        clearTimeout(timer);
        ended.abort();
        o.signal?.removeEventListener("abort", onAbort);
        if (cancel) this.send(live.ws, { id: `c${++this.seq}`, op: "cancel", target: id });
        if (error) reject(error); else resolve(value);
      };
      const host = hostOfReq(op, payload);
      const skipPass = isRecord(payload.req) && payload.req.warning_pass === "skip";
      live.requests.set(id, { op, endsAt: Date.now() + o.timeoutMs, ...(host !== undefined ? { host } : {}), ...(skipPass ? { skipPass } : {}), ...(o.onAnswer ? { arrived: o.onAnswer } : {}), chunks: new Map(), total: 0, limit, control, stop, ended });
      o.signal?.addEventListener("abort", onAbort, { once: true });
      this.send(live.ws, { ...payload, id, op });
    });
  }

  /** The build of the installed extension files, when known (a build id from `<home>/extension/build.json`). */
  installedBuild(): string | undefined {
    let b: string | undefined;
    try { b = (this.o.installedBuild ?? (() => readBuild(this.core.paths.extensionDir)))(); } catch { b = undefined; }
    return isBuildId(b) ? b : undefined;
  }

  /**
   * Tells every connected extension whose build differs from the installed one to reload (after newer files were
   * installed while it ran). Nothing when the installed build is unknown. The ids of the pairings told.
   */
  reloadOutdated(): string[] {
    const told: string[] = [];
    for (const live of [...this.lives.values()]) {
      if (this.reloadSent.has(live.conn)) continue;
      if (this.reloadFor(live.conn.pairing.id, live.conn.build)) {
        this.reloadSent.add(live.conn);
        this.core.log.info(`told the browser extension (${live.conn.pairing.name}, build ${live.conn.build}) to load the newer files`);
        this.send(live.ws, { op: "reload" });
        told.push(live.conn.pairing.id);
      }
    }
    return told;
  }

  /**
   * Tells the extension of `conn` to load the newer files because it does not know a control op. At most once per
   * connection, counted together with reloadOutdated's: a connection already told is not told again. Whether it was sent.
   */
  sendReload(conn: Connection): boolean {
    const live = this.lives.get(conn.pairing.id);
    if (!live || live.conn !== conn || live.ws.readyState !== WebSocket.OPEN || this.reloadSent.has(conn)) return false;
    this.reloadSent.add(conn);
    this.core.log.info(`told the browser extension (${conn.pairing.name}, build ${conn.build}) to load the newer files (it does not know a control request)`);
    this.send(live.ws, { op: "reload" });
    return true;
  }

  /**
   * Tells the extension of `conn` to reload itself now (`browser restart --extension`); it connects again by itself. Unlike
   * sendReload it is not once per connection. Whether it was sent.
   */
  reload(conn: Connection): boolean {
    const live = this.lives.get(conn.pairing.id);
    if (!live || live.conn !== conn || live.ws.readyState !== WebSocket.OPEN) return false;
    this.core.log.info(`told the browser extension (${conn.pairing.name}) to reload (browser restart)`);
    this.send(live.ws, { op: "reload" });
    return true;
  }

  /** Records how a read's wait for an away extension ended (shown by `browser status`). */
  noteWait(pairing: string, started: boolean, connected: boolean): void {
    this.lastWaitOutcome = { pairing, started, connected, at: this.core.clock.now() };
  }

  /** How the last wait for an away extension ended, unless that pairing connected since. */
  lastWait(): WaitOutcome | undefined {
    return this.lastWaitOutcome === undefined ? undefined : { ...this.lastWaitOutcome };
  }

  /** Told about the events the extension sends on its own (a chunked one only once whole); returns the unsubscribe. */
  onEvent(listener: (conn: Connection, e: ExtEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  /** Told about connections and pending extensions; returns the unsubscribe. */
  onStatus(listener: (e: ExtensionStatus) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Ends every connection (core shutdown) and writes what only moved in memory. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.behind?.close();
    for (const s of this.sockets) s.ws.close(CLOSE.stopping, "the daemon is stopping");
    for (const w of [...this.waiters]) w();
    this.wss.close();
    await this.pairings.flush();
  }

  private onSocket(ws: WebSocket, remotePort?: number): void {
    const s: Socket = { ws, stage: "hello", ...(remotePort !== undefined ? { remotePort } : {}) };
    this.sockets.add(s);
    const timer = setTimeout(() => {
      if (s.stage !== "hello" && s.stage !== "prove") return;
      // ws still delivers frames while closing: a hello or prove that arrives now must not pair.
      s.stage = "closed";
      ws.close(CLOSE.helloTimeout, "the handshake did not finish within 5 s");
    }, HELLO_TIMEOUT_MS);
    ws.on("error", (e) => this.core.log.warn(`browser extension connection error: ${errorText(e)}`));
    ws.on("message", (data, isBinary) => {
      const m = isBinary ? undefined : parseFrame(String(data));
      if (s.stage === "hello") {
        const h = m === undefined ? undefined : asHello(m);
        if (!h) { clearTimeout(timer); s.stage = "closed"; ws.close(CLOSE.badHello, "the first message must be a hello"); return; }
        this.onHello(s, h);
        return;
      }
      if (s.stage === "prove") {
        clearTimeout(timer);
        this.onProve(s, m);
        return;
      }
      if (m === undefined) return;
      if (s.stage === "pending" && m.op === "ping") this.send(ws, { op: "pong" });
      else if (s.stage === "live" && s.live) this.onLiveMessage(s.live, m);
    });
    ws.on("close", () => {
      clearTimeout(timer);
      this.sockets.delete(s);
      const was = s.stage;
      s.stage = "closed";
      if (was === "pending" && s.pendingKey !== undefined && this.waiting.delete(s.pendingKey)) this.emit({ type: "pending_closed", key: s.pendingKey });
      if (was === "live" && s.live) this.onLiveClosed(s.live);
    });
  }

  /** The hello: the daemon proves first that it holds this run's secret (the extension sends nothing else before). */
  private onHello(s: Socket, h: Hello): void {
    if (s.ws.readyState !== WebSocket.OPEN || this.closed) { s.stage = "closed"; return; }
    const nonce = randomBytes(32).toString("base64url");
    s.stage = "prove";
    s.hello = h;
    s.nonce = nonce;
    const challenge: Challenge = { op: "challenge", nonce, proof: proofOf(this.secret, "daemon", h.nonce, nonce) };
    this.send(s.ws, challenge);
  }

  /** The prove: the extension's proof, then its token (a known pairing), or a new pairing (install window) or pending. */
  private onProve(s: Socket, m: Record<string, unknown> | undefined): void {
    // A socket that is closing (timed out, or the daemon is stopping) gets no pairing and no connection.
    if (s.ws.readyState !== WebSocket.OPEN || this.closed) { s.stage = "closed"; return; }
    const p = m === undefined ? undefined : asProve(m);
    if (!p) { s.stage = "closed"; s.ws.close(CLOSE.badHello, "the second message must be a prove"); return; }
    const h = s.hello!;
    if (!proofMatches(p.proof, this.secret, "extension", h.nonce, s.nonce!)) {
      s.stage = "closed";
      this.core.log.warn("refused a browser extension connection whose proof was wrong (it does not hold this run's secret)");
      s.ws.close(CLOSE.badProof, "wrong proof: read the port file again");
      return;
    }
    if (p.token !== undefined) {
      const pairing = this.pairings.byToken(p.token);
      if (!pairing) { s.stage = "closed"; s.ws.close(CLOSE.badToken, "unknown token: pair again without it"); return; }
      if (this.reloadFor(pairing.id, h.build)) {
        // Older files than the installed ones: the extension reloads them and connects again with the newer build.
        this.core.log.info(`told the browser extension (${pairing.name}, build ${h.build}) to load the newer files`);
        this.send(s.ws, { op: "reload" });
        s.stage = "closed";
        s.ws.close(1000, "reload the newer extension files");
        return;
      }
      this.goLive(s, pairing, h, undefined);
      // A pairing whose profile could not be read when it was made (an older Sonbal, Edge's Local State) gets it now.
      if (pairing.profile === undefined) this.recordProfile(pairing);
      return;
    }
    // Only inside the window `browser extension install` opens, also for the very first pairing (ruling R29).
    if (this.pairings.autoAccepting()) {
      const { pairing, token } = this.pairings.add({ browser: h.browser });
      this.core.log.info(`paired a browser extension (${pairing.name})`);
      this.goLive(s, pairing, h, token);
      this.recordProfile(pairing);
      return;
    }
    while (this.waiting.size >= MAX_PENDING) {
      const oldest = [...this.waiting.values()].reduce((a, b) => (b.at < a.at ? b : a));
      this.waiting.delete(oldest.key);
      this.emit({ type: "pending_closed", key: oldest.key });
      oldest.socket.ws.close(CLOSE.tooManyPending, "too many extensions wait to be accepted");
    }
    const key = randomBytes(8).toString("hex");
    s.stage = "pending";
    s.pendingKey = key;
    this.waiting.set(key, { key, browser: h.browser, build: h.build, ...(h.userAgent !== undefined ? { userAgent: h.userAgent } : {}), ...(h.fileAccess ? { fileAccess: true as const } : {}), at: this.core.clock.now(), socket: s });
    this.send(s.ws, { op: "pending" });
    this.core.log.info(`a browser extension (${h.browser.name} ${h.browser.version}) waits for the user to accept it`);
    this.emit({ type: "pending", key, browser: { ...h.browser } });
  }

  /**
   * Records the profile of a new pairing (after its welcome went out), so its browser can be started in that profile
   * when the extension is away. The pairing as it is then.
   */
  private recordProfile(pairing: Pairing): Pairing {
    let profile: string | undefined;
    try { profile = (this.o.profileOf ?? lastUsedProfileOf)(pairing.browser); } catch (e) {
      this.core.log.warn(`could not read the browser profile of the extension (${pairing.name}): ${errorText(e)}`);
    }
    if (profile === undefined || !this.pairings.setProfile(pairing.id, profile)) return pairing;
    this.core.log.info(`the extension (${pairing.name}) runs in browser profile ${profile}`);
    return this.pairings.get(pairing.id) ?? pairing;
  }

  private goLive(s: Socket, pairing: Pairing, h: Pick<Hello, "build" | "browser" | "userAgent" | "fileAccess">, token: string | undefined): void {
    const old = this.lives.get(pairing.id);
    if (old) {
      this.lives.delete(pairing.id);
      old.ws.close(CLOSE.replaced, "a newer connection of the same pairing took over");
    }
    const now = this.core.clock.now();
    const live: Live = {
      conn: {
        pairing, browser: { ...h.browser }, build: h.build, since: now, lastSignal: now, ...(h.userAgent !== undefined ? { userAgent: h.userAgent } : {}),
        ...(h.fileAccess ? { fileAccess: true as const } : {}), ...(s.remotePort !== undefined ? { remotePort: s.remotePort } : {}),
      },
      ws: s.ws, requests: new Map(), events: new Map(),
    };
    this.lives.set(pairing.id, live);
    s.stage = "live";
    s.live = live;
    this.pairings.touch(pairing.id);
    if (token !== undefined) this.core.redactor.register(token);
    if (this.lastWaitOutcome?.pairing === pairing.id) this.lastWaitOutcome = undefined;
    // The installed build, so the extension can tell whether its files are the installed ones.
    const welcome: Welcome = {
      op: "welcome", ...(token !== undefined ? { token } : {}), admin_origins: [...(requestBlockedOrigins(this.core) ?? [])], build: this.installedBuild() ?? VERSION,
      tabs: this.core.config.get().web.browser.tabs,
    };
    this.send(s.ws, welcome);
    this.core.log.info(`browser extension connected (${pairing.name})`);
    // Once per pairing and daemon run: the setting that keeps extensions out of local files is off for this one.
    if (h.fileAccess && !this.fileAccessWarned.has(pairing.id)) {
      this.fileAccessWarned.add(pairing.id);
      this.core.log.info(FILE_ACCESS_NOTE(pairing.name));
    }
    this.emit({ type: "connected", connection: live.conn });
    for (const w of [...this.waiters]) w();
  }

  private onLiveClosed(live: Live): void {
    if (this.lives.get(live.conn.pairing.id) === live) this.lives.delete(live.conn.pairing.id);
    for (const r of [...live.requests.values()]) r.stop(new SonbalError("unreachable", "the browser extension disconnected during the request"), false);
    for (const e of live.events.values()) clearTimeout(e.timer);
    live.events.clear();
    this.core.log.info(`browser extension disconnected (${live.conn.pairing.name})`);
    this.emit({ type: "disconnected", connection: live.conn });
  }

  private onLiveMessage(live: Live, m: Record<string, unknown>): void {
    live.conn.lastSignal = this.core.clock.now();
    this.pairings.touch(live.conn.pairing.id);
    if (m.op === "ping") { this.send(live.ws, { op: "pong" }); return; }
    if (m.op === "ev" || m.op === "ev_chunk") { this.onEventFrame(live, m); return; }
    if (m.op === "evs") {
      if (!Array.isArray(m.list) || m.list.length > EVENT_BATCH_MAX_ITEMS) { this.core.log.warn(`dropped a malformed event batch from the browser extension (${live.conn.pairing.name})`); return; }
      for (const item of m.list) {
        if (typeof item !== "object" || item === null || Array.isArray(item) || "eid" in item || "json_chunks" in item) { this.core.log.warn(`dropped a malformed event in a batch from the browser extension (${live.conn.pairing.name})`); continue; }
        this.onEventFrame(live, { ...(item as Record<string, unknown>), op: "ev" });
      }
      return;
    }
    if (typeof m.id !== "string") return;
    if (m.op === "assist") { void this.onAssist(live, m); return; }
    const r = live.requests.get(m.id);
    if (!r) return;   // an answer to a request that already ended (cancelled, timed out)
    if (m.op === "assist_note") {
      const note = asAssistNote(m);
      const host = r.passHost ?? r.host;
      if (!note || !takesAssists(r.op) || host === undefined) return;
      if (note.put_back > 0) this.core.log.info(PUT_BACK_LOG(note.put_back, host));
      if (note.loaded) this.core.log.info(LOADED_LOG(host));
      return;
    }
    if (m.op === "chunk") { this.onChunk(r, m); return; }
    // The answer is read: its listener hears it before any later frame's event (the relay keeps a client's order by it).
    if ((m.ok === true || m.ok === false) && r.arrived) { try { r.arrived(); } catch { /* the listener's */ } }
    if (m.ok === true) this.onResult(r, m.result);
    else if (m.ok === false) {
      const e = isRecord(m.error) ? m.error : {};
      const known = (CAUSES as readonly string[]).includes(e.cause as string);
      const cause: Cause = known ? e.cause as Cause : "upstream_error";
      const stages = asStages(e.stages);
      const message = typeof e.message === "string" ? e.message : "the browser extension reported an error";
      const extra = { ...(stages ? { stages } : {}), ...(e.final === true ? { final: true } : {}) };
      r.stop(!known && typeof e.cause === "string" ? new ExtensionFailure(message, extra, e.cause.slice(0, 64)) : new SonbalError(cause, message, extra), false);
    }
  }

  /**
   * The extension asks to pass the warning its work tab shows (W6 Task 20). Only a paired, connected extension's (this
   * is a live socket) and only for one of its reads, or of its pass.start requests (a control tab's, B1 Task 17), that is
   * waiting; once per request. The pass gets the request's time left
   * minus ASSIST_RESERVE_MS, at most UIA_TIMEOUT_MS, and passes run one at a time: they wait in core.queue's PASS_LINE,
   * and a pass is answered before the next one starts. A pass leaves the line when its read ends (nobody is answered)
   * or when less than UIA_MIN_MS would be left for it (answered UIA_WHY.noTime).
   */
  private async onAssist(live: Live, m: Record<string, unknown>): Promise<void> {
    const id = m.id as string;
    const received = Date.now();
    const reply = (ok: boolean, why?: string, pressed?: true): void => this.send(live.ws, { id, op: "assist_done", ok, ...(why !== undefined ? { why } : {}), ...(pressed ? { pressed } : {}) });
    const r = live.requests.get(id);
    if (!r || !takesAssists(r.op)) { reply(false, ASSIST_REFUSED.noRead); return; }
    if (r.skipPass) { reply(false, ASSIST_REFUSED.skip); return; }
    const a = asAssist(m);
    if (!a) { reply(false, ASSIST_REFUSED.malformed); return; }
    // One pass per read. Its one second ask: HTTPS-First's dialog did not come back in the window the first ask proved, and
    // the extension loaded its tab again (same nonce); that window is used again. A first ask that only proved the window
    // pressed nothing: the pass's press and its one retry come after it.
    const retriesMax = r.proved ? RETRIES_AFTER_PROOF : 1;
    const same = r.firstAsk !== undefined && r.firstAsk.kind === a.kind && r.firstAsk.host === a.host && r.firstAsk.title === a.title;
    const retry = a.retry === true && r.assisted === true && r.noDialogHandle !== undefined && (r.retries ?? 0) < retriesMax && a.nonce === r.nonce && a.kind === "https_first" && same;
    if (r.assisted && !retry) { reply(false, ASSIST_REFUSED.again); return; }
    if (retry && !(r.noDialogPid !== undefined && r.noDialogPid > 0)) { reply(false, ASSIST_REFUSED.noProcess); return; }
    if (!r.assisted && a.retry) { reply(false, ASSIST_REFUSED.malformed); return; }
    // Only the site being read, or a host its main navigation reached through server redirects (the extension's list).
    if (a.host !== r.host && !a.redirects.includes(a.host)) { reply(false, ASSIST_REFUSED.otherSite); return; }
    const handle = retry ? r.noDialogHandle : undefined;
    const pid = retry ? r.noDialogPid : undefined;
    if (retry) r.retries = (r.retries ?? 0) + 1;
    if (!r.assisted && a.prove) r.proved = true;
    if (!r.assisted) r.firstAsk = { kind: a.kind, host: a.host, title: a.title };
    r.assisted = true;
    r.nonce = a.nonce;
    r.passHost = a.host;
    r.noDialogHandle = undefined;
    r.noDialogPid = undefined;
    // The pass ends within the read's time and inside the extension's own wait, so the answer still finds it waiting.
    const passEnd = Math.min(r.endsAt - ASSIST_RESERVE_MS, received + a.wait_ms - ASSIST_ANSWER_MS);
    const tooLate = new SonbalError("unreachable", UIA_WHY.noTime);
    try {
      await this.core.queue.run(PASS_LINE, { leaveAt: passEnd - UIA_MIN_MS, onLeave: () => tooLate, signal: r.ended.signal, label: a.host }, async () => {
        // The read may have ended just as its turn came; the time is counted from the turn's start.
        if (live.requests.get(id) !== r) return;
        const timeoutMs = Math.min(UIA_TIMEOUT_MS, passEnd - Date.now());
        let res: UiaPassResult;
        try {
          res = await this.passWarning({ kind: a.kind, windowTitle: a.title, host: a.host, timeoutMs, marker: workWindowTitle(a.nonce), ...(handle !== undefined ? { handle, ...(pid !== undefined ? { pid } : {}) } : {}), ...(a.prove ? { proveOnly: true } : {}) });
        } catch (e) {
          res = { ok: false, why: ASSIST_FAILED(e) };
        }
        this.assisted(live, r, id, a, res, reply);   // answered inside the turn: the next pass starts after it
      });
    } catch (e) {
      // Too little time was left while it waited: answered as a pass with no time would be. A read that ended: nobody waits.
      if (e === tooLate) this.assisted(live, r, id, a, { ok: false, why: UIA_WHY.noTime }, reply);
      else if (!r.ended.signal.aborted) this.core.log.warn(`the pass turn for ${a.host} failed: ${e instanceof Error ? e.message : String(e)}`);   // the queue's cancel is quiet; anything else is not
    }
  }

  /** The end of a pass: its log line and its answer to the extension (none when the read ended meanwhile). */
  private assisted(live: Live, r: Inflight, id: string, a: Assist, res: UiaPassResult, reply: (ok: boolean, why?: string, pressed?: true) => void): void {
    if (live.requests.get(id) !== r) return;   // the read ended meanwhile: nobody waits for the answer
    if (!res.ok && res.why === NO_DIALOG && res.handle !== undefined && (r.retries ?? 0) < (r.proved ? RETRIES_AFTER_PROOF : 1)) {
      r.noDialogHandle = res.handle;
      r.noDialogPid = res.pid;
    }
    const what = a.kind === "https_first" ? "Chrome's HTTPS-First warning" : "Chrome's certificate warning";
    const raised = res.raised ? RAISED_NOTE : "";
    if (res.leftTopmost) this.core.log.warn(`the pass window for ${a.host} could not be taken out of the topmost band; it stays above the other windows until the browser extension closes it`);
    const focus = res.restored === true ? "; the window that was in front was given back" : res.restored === false ? "; the window that was in front could not be given back" : "";
    if (a.prove && !res.ok && res.why === NO_DIALOG && res.handle !== undefined) this.core.log.info(PROVED_LOG(a.host));
    else if (res.ok) this.core.log.info(`passed ${what} for ${a.host} in the browser extension's pass window (${live.conn.pairing.name})${raised}${focus}`);
    else this.core.log.info(`did not pass ${what} for ${a.host}: ${res.why ?? "unknown"}${res.detail !== undefined ? uiaStepNote(res.detail) : ""}${res.pressed ? PRESSED_NOTE : ""}${raised}${res.raised ? focus : ""}`);
    // Safe Browsing's warning goes as its machine code: the extension ends the read there, final.
    reply(res.ok, res.ok ? undefined : res.why === UIA_WHY.danger ? DANGER : res.why, !res.ok && res.pressed ? true : undefined);
  }

  /** An event frame: a whole event, a piece of a large one, or the marker that ends a large one (`json_chunks`). */
  private onEventFrame(live: Live, m: Record<string, unknown>): void {
    const drop = (why: string): void => this.core.log.warn(`dropped a malformed event from the browser extension (${live.conn.pairing.name}): ${why}`);
    const eid = m.eid;
    if (m.op === "ev_chunk") {
      if (typeof eid !== "string" || eid.length > 64 || typeof m.seq !== "number" || !Number.isInteger(m.seq) || m.seq < 0 || typeof m.data !== "string") { drop("a malformed chunk"); return; }
      if (m.seq >= MAX_CHUNKS_PER_JSON) {
        const old = live.events.get(eid);
        if (old) { clearTimeout(old.timer); live.events.delete(eid); }
        drop("too many chunks");
        return;
      }
      let e = live.events.get(eid);
      if (!e) {
        if (live.events.size >= EVENT_ASSEMBLIES_MAX) {
          const [oldest, o] = live.events.entries().next().value!;
          clearTimeout(o.timer);
          live.events.delete(oldest);
          drop("too many events at once, the oldest was dropped");
        }
        const timer = setTimeout(() => { live.events.delete(eid); }, EVENT_CHUNKS_TTL_MS);
        timer.unref?.();
        e = { chunks: new Map(), total: 0, timer };
        live.events.set(eid, e);
      }
      const bytes = Buffer.from(m.data, "base64");
      let held = bytes.length;
      for (const x of live.events.values()) held += x.total;
      if (bytes.length > CHUNK_MAX_BYTES || e.chunks.has(m.seq) || held > EVENT_CHUNKS_TOTAL_MAX_BYTES) {
        clearTimeout(e.timer);
        live.events.delete(eid);
        drop(held > EVENT_CHUNKS_TOTAL_MAX_BYTES ? "the events in assembly are over 256 MB" : "a chunk that is too large or sent twice");
        return;
      }
      e.total += bytes.length;
      e.chunks.set(m.seq, bytes);
      return;
    }
    let body: Record<string, unknown> = m;
    if (m.json_chunks !== undefined) {
      const n = m.json_chunks;
      const e = typeof eid === "string" ? live.events.get(eid) : undefined;
      if (e) { clearTimeout(e.timer); live.events.delete(eid as string); }
      const parts: Buffer[] = [];
      for (let i = 0; typeof n === "number" && i < n; i++) { const p = e?.chunks.get(i); if (!p) break; parts.push(p); }
      if (!e || typeof n !== "number" || !Number.isInteger(n) || n < 1 || parts.length !== n || e.chunks.size !== n) { drop("its chunks are missing"); return; }
      const parsed = parseFrame(Buffer.concat(parts).toString("utf8"));
      if (!parsed) { drop("its chunks are not a JSON object"); return; }
      body = { ...parsed, op: "ev" };
    }
    const ev = asExtEvent(body);
    if (!ev) { drop(`kind ${JSON.stringify(String(body.kind).slice(0, 40))}`); return; }
    for (const l of [...this.eventListeners]) {
      try { l(live.conn, ev); } catch (err) { this.core.log.warn(`an extension event listener failed: ${errorText(err)}`); }
    }
  }

  private onChunk(r: Inflight, m: Record<string, unknown>): void {
    if (typeof m.seq !== "number" || !Number.isInteger(m.seq) || m.seq < 0 || typeof m.data !== "string") {
      r.stop(new SonbalError("upstream_error", "the browser extension sent a malformed file chunk"), true);
      return;
    }
    // A control answer holds at most MAX_CHUNKS_PER_JSON chunks (that is its size limit). A read's limit may be raised (web.max_bytes),
    // and an answer with frames adds partial chunks, so a read gets room for its limit in whole chunks and some more.
    const chunkCap = r.control ? MAX_CHUNKS_PER_JSON : Math.max(MAX_CHUNKS_PER_JSON, Math.ceil(r.limit / CHUNK_MAX_BYTES) + 64);
    if (m.seq >= chunkCap) {
      r.stop(new SonbalError("bad_request", r.control ? `the response is too large (over ${sizeText(r.limit)})` : "the browser extension sent too many chunks for this read (raise web.max_bytes to allow a larger page)"), true);
      return;
    }
    const bytes = Buffer.from(m.data, "base64");
    if (bytes.length > CHUNK_MAX_BYTES) { r.stop(new SonbalError("bad_request", "a file chunk from the browser extension was larger than 1 MiB"), true); return; }
    if (r.chunks.has(m.seq)) { r.stop(new SonbalError("upstream_error", `the browser extension sent file chunk ${m.seq} twice`), true); return; }
    if (r.total + bytes.length > r.limit) {
      r.stop(new SonbalError("bad_request", r.control ? `the response is too large (over ${sizeText(r.limit)})` : `the file is larger than ${r.limit} bytes (the read's max_bytes)`), true);
      return;
    }
    // P5: the daemon-wide total of answers in assembly. An answer with no room fails at once (nothing waits: the extension
    // sends its chunks unasked); the cancel stops the rest, and chunks still on the way find no request and are dropped.
    if (!this.answers.take(bytes.length)) {
      r.stop(new SonbalError("bad_request", TOO_MANY_ANSWERS, { next_steps: ["Send the call again in a moment: other large answers are being received now."] }), true);
      return;
    }
    r.total += bytes.length;
    r.chunks.set(m.seq, bytes);
  }

  private onResult(r: Inflight, result: unknown): void {
    if (isRecord(result) && result.json_chunks !== undefined) { this.onJsonResult(r, result.json_chunks); return; }
    if (isRecord(result) && result.html_chunks !== undefined) { this.onHtmlResult(r, result); return; }
    if (!isRecord(result) || result.file === undefined) { r.stop(undefined, false, result); return; }
    const head = asFileHeader(result.file);
    if (!head) { r.stop(new SonbalError("upstream_error", "the browser extension sent a malformed file description"), false); return; }
    if (head.size > r.limit) { r.stop(new SonbalError("bad_request", `the file is larger than ${r.limit} bytes (the read's max_bytes)`), false); return; }
    const parts: Buffer[] = [];
    for (let seq = 0; seq < head.chunks; seq++) {
      const part = r.chunks.get(seq);
      if (!part) break;
      parts.push(part);
    }
    if (parts.length !== head.chunks || r.chunks.size !== head.chunks || r.total !== head.size) {
      r.stop(new SonbalError("upstream_error", `the browser extension sent ${r.chunks.size} of ${head.chunks} file chunk(s) (${r.total} of ${head.size} bytes)`), false);
      return;
    }
    r.stop(undefined, false, { ...result, file: { name: head.name, mime: head.mime, bytes: Buffer.concat(parts, r.total) } });
  }

  /** A result that came as `json_chunks` chunks of UTF-8 JSON: put together and parsed (their total was held to the limit as they came). */
  private onJsonResult(r: Inflight, count: unknown): void {
    const bad = (why: string): void => r.stop(new SonbalError("upstream_error", `the browser extension sent a malformed large answer (${why})`), false);
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) { bad("no chunk count"); return; }
    const parts: Buffer[] = [];
    for (let seq = 0; seq < count; seq++) {
      const part = r.chunks.get(seq);
      if (!part) break;
      parts.push(part);
    }
    if (parts.length !== count || r.chunks.size !== count) { bad(`${r.chunks.size} of ${count} chunk(s)`); return; }
    try { r.stop(undefined, false, JSON.parse(Buffer.concat(parts, r.total).toString("utf8"))); } catch { bad("not JSON"); }
  }

  /**
   * A read result whose HTML came as chunks (a page too large for one frame): the page's chunks first, then each
   * frame's, put back together into `html` and `frames[].html` (their total was held to max_bytes as they came).
   */
  private onHtmlResult(r: Inflight, result: Record<string, unknown>): void {
    const malformed = (): void => r.stop(new SonbalError("upstream_error", "the browser extension sent a malformed page description"), false);
    const count = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;
    const { html_chunks: htmlChunks, frames: rawFrames, ...rest } = result;
    if (!count(htmlChunks)) { malformed(); return; }
    const frames = rawFrames === undefined ? [] : Array.isArray(rawFrames) ? rawFrames : undefined;
    if (!frames || !frames.every((f) => isRecord(f) && typeof f.url === "string" && count(f.html_chunks))) { malformed(); return; }
    const want = htmlChunks + frames.reduce((n: number, f: { html_chunks: number }) => n + f.html_chunks, 0);
    if (r.chunks.size !== want) {
      r.stop(new SonbalError("upstream_error", `the browser extension sent ${r.chunks.size} of ${want} page chunk(s)`), false);
      return;
    }
    let seq = 0;
    const text = (n: number): string | undefined => {
      const parts: Buffer[] = [];
      for (let i = 0; i < n; i++, seq++) {
        const part = r.chunks.get(seq);
        if (!part) return undefined;
        parts.push(part);
      }
      return Buffer.concat(parts).toString("utf8");
    };
    const html = text(htmlChunks);
    const out: { url: string; html: string }[] = [];
    for (const f of frames as { url: string; html_chunks: number }[]) {
      const h = text(f.html_chunks);
      if (h === undefined) { malformed(); return; }
      out.push({ url: f.url, html: h });
    }
    if (html === undefined) { malformed(); return; }
    r.stop(undefined, false, { ...rest, html, ...(out.length > 0 ? { frames: out } : {}) });
  }

  /**
   * Whether pairing `id`, running `build`, is to reload: only when both builds are known build ids, they differ, and it
   * was not told already for this installed build (marked here). A hello build that is not a build id (a manifest
   * version: files without build.json, such as a source checkout) or an unknown installed build never reloads.
   */
  private reloadFor(id: string, build: string): boolean {
    const installed = this.installedBuild();
    if (installed === undefined || !isBuildId(build) || build === installed || this.reloaded.get(id) === installed) return false;
    this.reloaded.set(id, installed);
    return true;
  }

  private send(ws: WebSocket, m: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  }

  private emit(e: ExtensionStatus): void {
    for (const l of [...this.listeners]) {
      try { l(e); } catch (err) { this.core.log.warn(`an extension status listener failed: ${errorText(err)}`); }
    }
  }
}
