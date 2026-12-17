// Where the daemon listens: a named pipe with a fresh random name on Windows (announced only through
// daemon.json, so nobody can claim the name in advance), the owner-only socket file elsewhere.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { createConnection, type Server } from "node:net";
import { BRAND } from "../brand.js";
import type { Paths } from "../core/paths.js";

const PIPE_NAMESPACE = "\\\\.\\pipe\\";
const SOCKET_CHECK_MS = 1000;

export function pipeAddress(p: Paths, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? `${PIPE_NAMESPACE}${BRAND.pipePrefix}-${randomBytes(8).toString("hex")}` : p.socket;
}

/** True when something accepts a connection on the socket file within a second. */
function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path);
    const done = (v: boolean): void => { clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(false), SOCKET_CHECK_MS);
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

/**
 * Listens on `address`. On Unix a socket file nobody answers on (left by a dead daemon) is removed first,
 * and the new socket is made owner-only. Rejects on listen errors (e.g. a live daemon still holds the socket).
 */
export async function listenPipe(server: Server, address: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const unix = platform !== "win32";
  if (unix && existsSync(address) && !(await answers(address))) rmSync(address, { force: true });
  await new Promise<void>((resolve, reject) => {
    const onError = (e: Error): void => { server.off("listening", onListening); reject(e); };
    const onListening = (): void => { server.off("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(address);
  });
  if (unix) chmodSync(address, 0o600);
}
