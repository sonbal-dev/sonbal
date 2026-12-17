// The daemon's HTTP server (health, the admin pages). Loopback only in local mode; the configured address in server mode.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error): void => { server.off("listening", onListening); reject(e); };
    const onListening = (): void => { server.off("error", onError); resolve((server.address() as AddressInfo).port); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/**
 * Listens on host:port. With `fallbackToFreePort` a port that cannot be used is replaced by a free one (local mode);
 * without it the start fails (server mode: a tunnel points at one fixed port).
 */
export async function startHttp(
  o: { host: string; port: number; fallbackToFreePort: boolean }, handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  try {
    return { server, port: await listen(server, o.host, o.port) };
  } catch (e) {
    if (!o.fallbackToFreePort || o.port === 0) throw e;
    return { server, port: await listen(server, o.host, 0) };
  }
}
