// The hub's side of the encrypted home link (design 2026-12-22-home-link). A PC on the hub's own network connects to the
// hub's port directly with TLS 1.3 and a key it made and handed over sealed (POST /node/push, kind home_link). The keys
// live in memory only: after a hub restart each PC hands over a new one.
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createSecure } from "node:https";
import type { Socket } from "node:net";
import { HOME_KEY_BYTES, HOME_TLS } from "../home-tls.js";
import { NODE_PREFIX } from "../node-link.js";

/** A connection that sends nothing for this long is dropped: its kind (plain or TLS) shows only in its first byte. */
export const FIRST_BYTE_MS = 15_000;
const TLS_HANDSHAKE = 0x16;

export class HomeKeys {
  private readonly keys = new Map<string, Buffer>();
  /** `known`: whether the PC is still attached (a revoked PC's key stops working at once). */
  constructor(private readonly known: (nodeId: string) => boolean) {}
  set(nodeId: string, key: Buffer): void {
    if (key.length !== HOME_KEY_BYTES) throw new Error(`a home key is ${HOME_KEY_BYTES} bytes`);
    for (const id of this.keys.keys()) if (!this.known(id)) this.keys.delete(id);
    this.keys.set(nodeId, key);
  }
  get(nodeId: string): Buffer | null {
    return this.known(nodeId) ? this.keys.get(nodeId) ?? null : null;
  }
}

/**
 * Lets the listening `server` take TLS connections of attached PCs on the same port: the first byte tells them from plain
 * HTTP. Over TLS only `/node/*` is served. A connection without a known key fails its handshake; nothing falls back.
 */
export function serveHomeLink(server: Server, keys: HomeKeys, handler: (req: IncomingMessage, res: ServerResponse) => void): void {
  const secure = createSecure({ ...HOME_TLS, pskCallback: (_s: unknown, id: string) => keys.get(id) } as Parameters<typeof createSecure>[0], (req, res) => {
    if (!(req.url ?? "").startsWith(NODE_PREFIX)) { res.writeHead(404).end(); return; }
    handler(req, res);
  });
  secure.on("tlsClientError", (_e, sock) => { sock.destroy(); });
  const open = new Set<Socket>();
  const plain = server.listeners("connection") as Array<(s: Socket) => void>;
  server.removeAllListeners("connection");
  server.on("connection", (sock: Socket) => {
    const onError = (): void => { sock.destroy(); };
    sock.on("error", onError);
    sock.setTimeout(FIRST_BYTE_MS, onError);
    sock.once("data", (first: Buffer) => {
      sock.pause();
      sock.setTimeout(0);
      sock.removeListener("timeout", onError);
      sock.removeListener("error", onError);
      sock.unshift(first);
      if (first[0] === TLS_HANDSHAKE) {
        open.add(sock);
        sock.once("close", () => { open.delete(sock); });
        secure.emit("connection", sock);
      } else {
        for (const fn of plain) fn.call(server, sock);
        sock.resume();
      }
    });
  });
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => { closeAll(); for (const s of open) s.destroy(); };
}
