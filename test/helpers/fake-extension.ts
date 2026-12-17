// A fake browser extension for tests: a ws client on the daemon's /extension path with the extension's own Origin, and a
// queue of the daemon's messages; it does the handshake with the daemon's secret (hub.secret, as the port file has it).
// Close every one made with closeFakeExtensions() after each test.
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { WebSocket } from "ws";
import { startHttp } from "../../src/daemon/http.js";
import { serveExtension, type ExtensionHub } from "../../src/web/extension/hub.js";
import { EXTENSION_IDS, proofOf } from "../../src/web/extension/protocol.js";

export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_IDS[0]}`;
export const CHROME = { name: "chrome", version: "157.0.7000.12" } as const;
export const EDGE = { name: "edge", version: "140.0.3000.1" } as const;
type Msg = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

export interface FakeExtension {
  ws: WebSocket;
  send(m: unknown): void;
  /** The next message from the daemon (rejects after 3 s). */
  next(): Promise<Msg>;
  /** The close code. */
  closed: Promise<number>;
}

const sockets: WebSocket[] = [];

/** Connects to `url` (ws://127.0.0.1:<port>/extension). */
export function connectExtension(url: string): Promise<FakeExtension> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin: EXTENSION_ORIGIN });
    sockets.push(ws);
    const queue: Msg[] = [];
    const waiting: ((m: Msg) => void)[] = [];
    ws.on("message", (data) => {
      const m = JSON.parse(String(data)) as Msg;
      const w = waiting.shift();
      if (w) w(m); else queue.push(m);
    });
    const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
    ws.on("error", reject);
    ws.on("open", () => resolve({
      ws, closed,
      send: (m) => ws.send(JSON.stringify(m)),
      next: () => {
        const m = queue.shift();
        if (m) return Promise.resolve(m);
        return new Promise((r, j) => {
          const t = setTimeout(() => j(new Error("no message within 3 s")), 3000);
          waiting.push((x) => { clearTimeout(t); r(x); });
        });
      },
    }));
  });
}

/** Where a fake extension connects: the ws address and the daemon's secret (what DAEMON_FILE says). */
export interface DaemonEnd { url: string; secret: string }

/** A new nonce (32 random bytes, base64url). */
export const nonce = (): string => randomBytes(32).toString("base64url");

/**
 * The handshake on `f`: hello, the daemon's challenge (its proof is checked: a wrong one throws), the prove with
 * `token`. The daemon's answer to the prove (welcome, pending, reload).
 */
export async function handshake(f: Pick<FakeExtension, "send" | "next">, secret: string, o: { build: string; browser?: object; token?: string; userAgent?: string }): Promise<Msg> {
  const mine = nonce();
  f.send({ op: "hello", nonce: mine, build: o.build, browser: o.browser ?? CHROME, ...(o.userAgent !== undefined ? { userAgent: o.userAgent } : {}) });
  const c = await f.next();
  if (c.op !== "challenge" || c.proof !== proofOf(secret, "daemon", mine, c.nonce)) throw new Error(`not a valid challenge: ${JSON.stringify(c)}`);
  f.send({ op: "prove", proof: proofOf(secret, "extension", mine, c.nonce), ...(o.token !== undefined ? { token: o.token } : {}) });
  return f.next();
}

/** Connects, does the handshake and returns the fake with the daemon's first answer after it. */
export async function helloExtension(to: DaemonEnd, o: { build: string; browser?: object; token?: string; userAgent?: string }): Promise<FakeExtension & { first: Msg }> {
  const f = await connectExtension(to.url);
  return Object.assign(f, { first: await handshake(f, to.secret, o) });
}

/**
 * helloExtension inside the install window (the way a newly loaded extension pairs at once): the window is opened for it
 * and closed again when it was not open before.
 */
export async function pairExtension(to: DaemonEnd & { hub: ExtensionHub }, o: { build: string; browser?: object; userAgent?: string }): Promise<FakeExtension & { first: Msg }> {
  const open = to.hub.pairings.autoAccepting();
  if (!open) to.hub.pairings.openAutoAccept();
  try {
    return await helloExtension(to, o);
  } finally {
    if (!open) to.hub.pairings.closeAutoAccept();
  }
}

/** Serves `hub`'s /extension on a loopback server of its own; returns its ws address, the secret and a stop. */
export async function serveHub(hub: ExtensionHub): Promise<DaemonEnd & { hub: ExtensionHub; port: number; server: Server; stop(): Promise<void> }> {
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, (_req, res) => { res.statusCode = 404; res.end(); });
  serveExtension(started.server, hub, { hubMode: false });
  return {
    url: `ws://127.0.0.1:${started.port}/extension`, secret: hub.secret, hub, port: started.port, server: started.server,
    stop: async () => {
      started.server.closeAllConnections();
      await new Promise<void>((r) => started.server.close(() => r()));
    },
  };
}

export function closeFakeExtensions(): void {
  for (const s of sockets.splice(0)) s.terminate();
}

// Control answers and events (B1 Task 2). They take anything with a `send`, so the hub tests' own fake works too.
type Sender = { send(m: unknown): void };
const MB = 1024 * 1024;

/** `json`'s UTF-8 bytes in pieces of at most `size` bytes, each base64. */
export function jsonPieces(json: string, size = MB): string[] {
  const bytes = Buffer.from(json);
  const out: string[] = [];
  for (let off = 0; off < bytes.length; off += size) out.push(bytes.subarray(off, off + size).toString("base64"));
  return out;
}

/** The answer `result` to request `id`. */
export function sendAnswer(f: Sender, id: string, result: unknown): void { f.send({ id, ok: true, result }); }

/** The answer to request `id` as the extension sends a large one: its chunks, then the answer with `json_chunks`. The chunk count. */
export function sendChunkedAnswer(f: Sender, id: string, result: unknown, size = MB): number {
  const pieces = jsonPieces(JSON.stringify(result), size);
  pieces.forEach((data, seq) => f.send({ id, op: "chunk", seq, data }));
  f.send({ id, ok: true, result: { json_chunks: pieces.length } });
  return pieces.length;
}

/** An unsolicited event (`e` is the event without its `op`). */
export function sendEvent(f: Sender, e: { kind: string } & Record<string, unknown>): void { f.send({ op: "ev", ...e }); }

/** A large event: its ev_chunk frames keyed by `eid`, then the event with `json_chunks` (the chunks hold the event without op and eid). The chunk count. */
export function sendChunkedEvent(f: Sender, eid: string, e: { kind: string } & Record<string, unknown>, o: { size?: number; only?: number } = {}): number {
  const pieces = jsonPieces(JSON.stringify(e), o.size ?? MB);
  pieces.slice(0, o.only ?? pieces.length).forEach((data, seq) => f.send({ eid, op: "ev_chunk", seq, data }));
  if (o.only === undefined) f.send({ op: "ev", eid, json_chunks: pieces.length });
  return pieces.length;
}
