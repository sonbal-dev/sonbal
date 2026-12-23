// The service worker's link to the daemon (design 4, 5.2): a WebSocket to the admin server's `/extension` path on this
// computer, opened with a handshake in which the daemon first proves that it holds this run's secret, kept alive by a
// ping every 20 s, and opened again by an alarm every 30 s and at browser start whenever it is not open.
//
// The daemon's port and this run's secret are in DAEMON_FILE next to the extension's files (the daemon writes it there
// at every start; only the user can read that folder). It is read again on every attempt, because both change between
// daemon runs. Until the daemon's proof checked out, nothing but the hello is sent: no token, and no request is taken,
// so a program that only listens on the port while the daemon is down learns nothing.
import {
  BUILD_FILE, CHUNK_MAX_BYTES, CLOSE, DAEMON_FILE, EVENT_BATCH_MAX_BYTES, EVENT_BATCH_MAX_ITEMS, EXTENSION_PATH, isNonce, isProof, isSecret, PING_INTERVAL_MS, proofInput, USER_AGENT_MAX,
  type Answer, type BrowserInfo, type Chunk, type ChunkedEvent, type EventChunk, type ExtEvent, type Hello, type Ping, type ProofRole, type Prove, type Welcome,
} from "../../src/web/extension/wire.js";

/**
 * What the popup shows: connected, the daemon cannot be reached, the user has to accept this browser, they refused it,
 * the daemon's welcome was not one this extension understands, or what answered on the port could not prove it is this
 * computer's daemon (in the last two the link is closed and tried again by the alarm).
 */
export type LinkState = "connected" | "no daemon" | "pending" | "refused" | "incompatible" | "unverified";

/** The alarm that wakes the service worker to connect again (also when the browser had stopped it). */
export const RECONNECT_ALARM = "reconnect";
/** Its period: 30 s, the shortest Chrome allows. */
export const RECONNECT_PERIOD_MINUTES = 0.5;
/** After an open link was lost it is tried again this soon, ms each: a daemon that restarts is back within seconds. The alarm goes on after that. */
export const QUICK_RETRY_MS = [1_000, 1_000, 2_000, 2_000, 3_000, 5_000, 5_000] as const;
/** `chrome.storage.local`: the pairing token a welcome gave. */
export const TOKEN_KEY = "token";
/** `chrome.storage.session`: set when the user refused this browser; cleared when the browser starts again. */
export const REFUSED_KEY = "refused";

/** A request from the daemon (`read`, `open`, `cancel`, ...): its answer goes back with link.answer(). */
export type DaemonRequest = { id: string; op: string } & Record<string, unknown>;

export interface DaemonLinkOptions {
  /** Called for each request while connected. */
  onRequest(req: DaemonRequest): void;
  /** Called when the link closes: no answer can reach the daemon any more. */
  onDisconnect?(): void;
  /** Called when a welcome arrives: the daemon accepts this extension and requests may come. */
  onOnline?(): void;
  /** Called when a link that had a welcome closes (a link that never got one was never online). */
  onOffline?(): void;
  /** Called before the extension loads its newer files; the reload waits for it, RELOAD_WAIT_MS at most. */
  onReload?(): Promise<void>;
}

const RELOAD_WAIT_MS = 1_500;

/** The welcome as the link keeps it: without the token (that lives in chrome.storage.local only). */
export type LinkWelcome = Omit<Welcome, "token">;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A frame as an object, or undefined. */
function parse(data: unknown): Record<string, unknown> | undefined {
  try {
    const m: unknown = typeof data === "string" ? JSON.parse(data) : undefined;
    return isObj(m) ? m : undefined;
  } catch { return undefined; }
}

/** `m` as a welcome (admin origins a string array, the tab pool an integer of at least 1), or undefined when malformed. */
export function asWelcome(m: Record<string, unknown>): (LinkWelcome & { token?: string }) | undefined {
  const { admin_origins: origins, build, tabs, token } = m;
  if (!Array.isArray(origins) || !origins.every((o) => typeof o === "string")) return undefined;
  if (typeof tabs !== "number" || !Number.isInteger(tabs) || tabs < 1) return undefined;
  if (typeof build !== "string" || (token !== undefined && typeof token !== "string")) return undefined;
  return { op: "welcome", admin_origins: [...origins], build, tabs, ...(token !== undefined ? { token } : {}) };
}

/** The daemon's admin port and this run's secret from DAEMON_FILE, or undefined when the file is missing or malformed. */
async function daemonFile(): Promise<{ port: number; secret: string } | undefined> {
  const v = await readJson(DAEMON_FILE);
  const port = isObj(v) ? v.port : undefined;
  const secret = isObj(v) ? v.secret : undefined;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port >= 65536 || !isSecret(secret)) return undefined;
  return { port, secret };
}

const utf8 = new TextEncoder();

/** `bytes` as base64 (in slices, so a megabyte does not overflow fromCharCode's arguments). */
function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 32 random bytes, base64url: the extension's nonce of one handshake. */
export function newNonce(): string { return base64url(crypto.getRandomValues(new Uint8Array(32))); }

/** The HMAC-SHA256 key of the secret's text. */
function proofKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/** The proof of `role` for one handshake, as the daemon makes it (base64url). */
export async function proofOf(secret: string, role: ProofRole, extensionNonce: string, daemonNonce: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await proofKey(secret), utf8.encode(proofInput(role, extensionNonce, daemonNonce)));
  return base64url(new Uint8Array(sig));
}

/** Whether `proof` is the daemon's proof for this handshake (crypto.subtle.verify compares in constant time). */
async function daemonProved(proof: unknown, secret: string, extensionNonce: string, daemonNonce: string): Promise<boolean> {
  if (!isProof(proof)) return false;
  try {
    return await crypto.subtle.verify("HMAC", await proofKey(secret), fromBase64url(proof), utf8.encode(proofInput("daemon", extensionNonce, daemonNonce)));
  } catch { return false; }
}

async function readJson(file: string): Promise<unknown> {
  try {
    const res = await fetch(chrome.runtime.getURL(file));
    return res.ok ? await res.json() : undefined;
  } catch { return undefined; }
}

/** Set by the build (build.mjs) to the id of the files this code came with; absent when the source runs unbundled. */
declare const __EXTENSION_BUILD__: string | undefined;

/**
 * The build this running code belongs to: the id the build wrote into it. Without one (tests, a source checkout),
 * BUILD_FILE, or the manifest version. Never BUILD_FILE when the id is there: the daemon replaces the files on disk
 * under a running extension, and the file would name the new build while the old code still runs, so it would never
 * be told to reload.
 */
async function buildId(): Promise<string> {
  if (typeof __EXTENSION_BUILD__ === "string" && __EXTENSION_BUILD__ !== "") return __EXTENSION_BUILD__;
  const v = await readJson(BUILD_FILE);
  return isObj(v) && typeof v.build === "string" ? v.build : chrome.runtime.getManifest().version;
}

interface UaBrand { brand: string; version: string }
interface UaData { brands?: UaBrand[]; getHighEntropyValues?(hints: string[]): Promise<{ fullVersionList?: UaBrand[] }> }

/** Which browser this is (Chrome, Edge, or another Chromium) and its version. */
export async function browserInfo(): Promise<BrowserInfo> {
  const ua = (navigator as Navigator & { userAgentData?: UaData }).userAgentData;
  let brands = ua?.brands ?? [];
  try {
    const full = await ua?.getHighEntropyValues?.(["fullVersionList"]);
    if (full?.fullVersionList?.length) brands = full.fullVersionList;
  } catch { /* the major versions in `brands` do */ }
  const find = (name: string): UaBrand | undefined => brands.find((b) => b.brand === name);
  const edge = find("Microsoft Edge"), chrome = find("Google Chrome"), chromium = find("Chromium");
  if (edge) return { name: "edge", version: edge.version };
  if (chrome) return { name: "chrome", version: chrome.version };
  if (chromium) return { name: "chromium", version: chromium.version };
  const text = navigator.userAgent;
  const m = /\bEdg\/([\d.]+)/.exec(text);
  if (m) return { name: "edge", version: m[1]! };
  return { name: "chromium", version: /\bChrome\/([\d.]+)/.exec(text)?.[1] ?? "unknown" };
}

export class DaemonLink {
  private current: LinkState = "no daemon";
  private ws: WebSocket | undefined;
  private attempt: Promise<void> | undefined;
  private pinger: ReturnType<typeof setInterval> | undefined;
  /** The open socket sent a malformed welcome and is being closed. */
  private malformed = false;
  /** The open socket's peer did not prove it is the daemon and is being closed. */
  private unverified = false;
  /** The open socket's handshake: the daemon proved itself (only then is the token sent and a message taken). */
  private proved = false;
  /** The open socket got its welcome and has not closed since. */
  private online = false;
  /** The next event id for a chunked event. */
  private eventSeq = 0;
  /** Page (cdp) events not sent yet (their JSON without `op`), and their size: they go together as one `evs` frame (FC-08). */
  private queued: string[] = [];
  private queuedBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  /** The next of the quick retries; past the last while none is due. */
  private quick: number = QUICK_RETRY_MS.length;
  /** The last welcome: admin origins, the daemon's build and the tab pool size. */
  welcome: LinkWelcome | undefined;

  /** Registers its wake-up listeners (the alarm, browser start): make it at the service worker's top level. */
  constructor(private readonly o: DaemonLinkOptions) {
    chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === RECONNECT_ALARM) void this.connect(); });
    chrome.runtime.onStartup.addListener(() => { void this.startup(); });
  }

  get state(): LinkState { return this.current; }

  /**
   * Keeps the reconnect alarm and connects. The alarm stays registered even while connected: if the browser stops the
   * service worker anyway, the alarm wakes it and the link is opened again (it does nothing while the link is open).
   */
  async start(): Promise<void> {
    if (!(await chrome.alarms.get(RECONNECT_ALARM))) {
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_PERIOD_MINUTES });
    }
    await this.connect();
  }

  /** At browser start: ask again even if the user refused this browser in the last browser session. */
  async startup(): Promise<void> {
    await chrome.storage.session.remove(REFUSED_KEY);
    await this.start();
  }

  /** Opens the link unless it is open or opening, or the user refused this browser. */
  connect(): Promise<void> {
    if (this.attempt) return this.attempt;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return Promise.resolve();
    this.attempt = this.open().finally(() => { this.attempt = undefined; });
    return this.attempt;
  }

  /** Sends the answer to a request; false when the link is not open. */
  answer(a: Answer): boolean { return this.send(a); }

  /**
   * Sends an answer or an event that may be large: JSON over CHUNK_MAX_BYTES (an answer's `result`, an event's body
   * without its `op`) goes as chunk frames of at most CHUNK_MAX_BYTES raw bytes, then the answer with `json_chunks` in
   * place of its result, or the event as `{op: "ev", eid, json_chunks}`. False when the link is not open.
   */
  sendLarge(m: Answer | ExtEvent): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const isEvent = "op" in m && m.op === "ev";
    let body: unknown;
    if (isEvent) { const { op: _op, ...rest } = m as ExtEvent; body = rest; }
    else if ((m as Answer).ok === true) body = (m as Extract<Answer, { ok: true }>).result;
    else return this.send(m);
    const json = JSON.stringify(body);
    if (json === undefined) return this.send(m);
    // A UTF-8 byte is at most 3 per UTF-16 unit: most events are measured without encoding them.
    const small = json.length * 3 <= CHUNK_MAX_BYTES;
    const bytes = small ? undefined : utf8.encode(json);
    if (isEvent && (m as ExtEvent).kind === "cdp" && (small || bytes!.length <= EVENT_BATCH_MAX_BYTES)) { this.queue(json, bytes?.length ?? json.length); return true; }
    if (small || bytes!.length <= CHUNK_MAX_BYTES) return this.send(m);
    this.flushEvents();
    const count = Math.ceil(bytes!.length / CHUNK_MAX_BYTES);
    const eid = isEvent ? `e${++this.eventSeq}` : undefined;
    for (let seq = 0; seq < count; seq++) {
      const data = base64(bytes!.subarray(seq * CHUNK_MAX_BYTES, (seq + 1) * CHUNK_MAX_BYTES));
      const chunk: Chunk | EventChunk = eid !== undefined ? { eid, op: "ev_chunk", seq, data } : { id: (m as Answer).id, op: "chunk", seq, data };
      ws.send(JSON.stringify(chunk));
    }
    const last: Answer | ChunkedEvent = eid !== undefined ? { op: "ev", eid, json_chunks: count } : { id: (m as Answer).id, ok: true, result: { json_chunks: count } };
    ws.send(JSON.stringify(last));
    return true;
  }

  /** Sends `m` as a JSON frame; false when the link is not open. */
  send(m: unknown): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    // What came before this frame goes before it: an answer never overtakes an event.
    this.flushEvents();
    this.ws.send(JSON.stringify(m));
    return true;
  }

  /**
   * Queues an event's JSON (`size`: its length, a UTF-8 frame is at most three times it: under MAX_PAYLOAD_BYTES with
   * EVENT_BATCH_MAX_BYTES); the queue goes out at the next turn, or once it is full.
   */
  private queue(json: string, size: number): void {
    if (this.queued.length > 0 && (this.queuedBytes + size > EVENT_BATCH_MAX_BYTES || this.queued.length >= EVENT_BATCH_MAX_ITEMS)) this.flushEvents();
    this.queued.push(json);
    this.queuedBytes += size;
    if (this.flushTimer === undefined) this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flushEvents(); }, 0);
  }

  /** Sends the queued events as one `evs` frame (dropped when the link is not open: the daemon starts over then anyway). */
  private flushEvents(): void {
    if (this.queued.length === 0) return;
    const list = this.queued;
    this.queued = [];
    this.queuedBytes = 0;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(`{"op":"evs","list":[${list.join(",")}]}`);
  }

  private async open(): Promise<void> {
    const refused = await chrome.storage.session.get(REFUSED_KEY);
    if (refused[REFUSED_KEY] === true) { this.setState("refused"); return; }
    const daemon = await daemonFile();
    if (daemon === undefined) { this.setState("no daemon"); return; }
    const nonce = newNonce();
    // Chrome's "Allow access to file URLs" (on for an unpacked extension, B2 F5): the daemon notes it; its gate's local-file rule applies either way.
    const fileAccess = await Promise.resolve().then(() => chrome.extension.isAllowedFileSchemeAccess()).catch(() => false);
    const hello: Hello = {
      op: "hello", nonce, build: await buildId(), browser: await browserInfo(), userAgent: navigator.userAgent.slice(0, USER_AGENT_MAX),
      ...(fileAccess ? { fileAccess: true as const } : {}),
    };
    let ws: WebSocket;
    try { ws = new WebSocket(`ws://127.0.0.1:${daemon.port}${EXTENSION_PATH}`); } catch { this.setState("no daemon"); return; }
    this.ws = ws;
    this.proved = false;
    /** Whether the prove carried the token (a 4401 then means the pairing is gone). */
    let sentToken = false;
    let challenged = false;
    ws.onopen = () => { ws.send(JSON.stringify(hello)); };
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws !== ws) return;
      if (this.proved) { this.onMessage(e.data); return; }
      // Before the daemon's proof checked out only one challenge is taken; anything else ends the link.
      const m = parse(e.data);
      if (challenged || m?.op !== "challenge" || !isNonce(m.nonce)) { this.distrust(ws); return; }
      challenged = true;
      const daemonNonce = m.nonce;
      void (async () => {
        if (!(await daemonProved(m.proof, daemon.secret, nonce, daemonNonce))) { this.distrust(ws); return; }
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        const stored = await chrome.storage.local.get(TOKEN_KEY);
        const token = typeof stored[TOKEN_KEY] === "string" ? stored[TOKEN_KEY] : undefined;
        const prove: Prove = { op: "prove", proof: await proofOf(daemon.secret, "extension", nonce, daemonNonce), ...(token !== undefined ? { token } : {}) };
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        this.proved = true;
        sentToken = token !== undefined;
        ws.send(JSON.stringify(prove));
        const ping: Ping = { op: "ping" };
        this.pinger = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(ping)); }, PING_INTERVAL_MS);
      })();
    };
    ws.onclose = (e: CloseEvent) => { if (this.ws === ws) void this.onClose(e.code, sentToken, this.proved); };
  }

  /** What answered on the port did not prove it is the daemon: close, say so, and try again with the alarm. */
  private distrust(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.unverified = true;
    ws.close(1000, "the daemon's proof did not check out");
  }

  private onMessage(data: unknown): void {
    const m = parse(data);
    if (!m) return;
    if (m.op === "welcome") {
      const w = asWelcome(m);
      if (!w) {
        // Not a daemon this extension can work with: no requests are taken on this link.
        this.malformed = true;
        this.ws?.close(1000, "malformed welcome");
        return;
      }
      const { token, ...kept } = w;
      // Connected at once, so a request right behind the welcome is taken; the token is stored meanwhile.
      this.welcome = kept;
      this.setState("connected");
      if (!this.online) { this.online = true; this.o.onOnline?.(); }
      if (token !== undefined) void chrome.storage.local.set({ [TOKEN_KEY]: token });
    } else if (m.op === "pending") {
      this.setState("pending");
    } else if (m.op === "reload") {
      const reload = (): void => chrome.runtime.reload();
      const ready = this.o.onReload?.();
      if (ready === undefined) reload();
      else void Promise.race([ready.catch(() => {}), new Promise<void>((r) => setTimeout(r, RELOAD_WAIT_MS))]).then(reload);
    } else if (typeof m.id === "string" && typeof m.op === "string" && this.current === "connected") {
      this.o.onRequest(m as DaemonRequest);
    }
  }

  /** `proved`: the daemon had proved itself on this socket; only then do its close codes count. */
  private async onClose(code: number, sentToken: boolean, proved: boolean): Promise<void> {
    clearInterval(this.pinger);
    this.pinger = undefined;
    this.ws = undefined;
    this.queued = [];
    this.queuedBytes = 0;
    this.welcome = undefined;
    this.proved = false;
    const wasOnline = this.online;
    this.online = false;
    // A callback that throws must not skip the other (nobody can handle it here).
    try { this.o.onDisconnect?.(); } catch { /* ignored */ }
    if (wasOnline) { try { this.o.onOffline?.(); } catch { /* ignored */ } }
    if (this.malformed || this.unverified) {
      const state: LinkState = this.malformed ? "incompatible" : "unverified";
      this.malformed = false;
      this.unverified = false;
      this.setState(state);
      return;
    }
    if (code === CLOSE.badToken && sentToken) {
      // The pairing is gone (reset, removed): pair again without the token, now. Only a daemon that proved itself got the
      // token, so only it can end the pairing this way.
      await chrome.storage.local.remove(TOKEN_KEY);
      this.setState("no daemon");
      await this.connect();
      return;
    }
    if (code === CLOSE.rejected && proved) {
      // Do not ask the user again in this browser session: the alarm would put a new pending entry up every 30 s.
      await chrome.storage.session.set({ [REFUSED_KEY]: true });
      this.setState("refused");
      return;
    }
    this.setState("no daemon");
    if (wasOnline) this.quick = 0;
    const ms = QUICK_RETRY_MS[this.quick++];
    if (ms !== undefined) setTimeout(() => { void this.connect(); }, ms);
  }

  private setState(s: LinkState): void { this.current = s; }
}
