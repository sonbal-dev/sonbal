// The one handshake implementation: find the daemon through daemon.json and greet it on its pipe. Whether a
// daemon is running is decided here, by an answered handshake, never by its pid (a pid can be reused).
// Shim import set: node builtins, brand, version, and the other shim-set files only.
import { createConnection, type Socket } from "node:net";
import type { Paths } from "../core/paths.js";
import { PROTOCOL, VERSION } from "../version.js";
import { BRAND } from "../brand.js";
import { readState } from "./state.js";
import { controlKind, encodeLine, type Hello, type Welcome } from "./wire.js";

export const HANDSHAKE_TIMEOUT_MS = 1500;

/**
 * Reads daemon.json, connects to its pipe, sends a Hello with its token and resolves on the Welcome line;
 * undefined when there is no state file, nothing listens, the daemon refuses, or no Welcome comes in time.
 * On success the socket is paused with utf8 encoding and keeps a no-op error listener: attach your own
 * 'data'/'close'/'error' handlers, then call socket.resume(). `rest` is text already read after the Welcome line.
 */
export function handshake(
  p: Paths, route: "local" | "cli", timeoutMs: number = HANDSHAKE_TIMEOUT_MS,
): Promise<{ socket: Socket; welcome: Welcome; rest: string } | undefined> {
  const state = readState(p);
  if (!state) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    let buf = "";
    const socket = createConnection(state.pipe);
    const finish = (v: { socket: Socket; welcome: Welcome; rest: string } | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onFail);
      if (v) socket.pause();
      else socket.destroy();
      resolve(v);
    };
    const onFail = (): void => finish(undefined);
    const onData = (chunk: string): void => {
      buf += chunk;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      let m: unknown;
      try { m = JSON.parse(buf.slice(0, i)); } catch { finish(undefined); return; }
      if (controlKind(m) !== "welcome") { finish(undefined); return; }
      finish({ socket, welcome: m as Welcome, rest: buf.slice(i + 1) });
    };
    const timer = setTimeout(onFail, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("error", () => { finish(undefined); });   // stays as a no-op once settled
    socket.on("close", onFail);
    socket.on("data", onData);
    socket.once("connect", () => {
      const hello: Hello = {
        [BRAND.formatKey]: "hello", token: state.token, shimVersion: VERSION, protocol: PROTOCOL, route,
        node: process.version, execPath: process.execPath,
      };
      socket.write(encodeLine(hello));
    });
  });
}

/** True when a daemon answers the handshake at daemon.json's pipe. */
export async function probeDaemon(p: Paths, timeoutMs: number = HANDSHAKE_TIMEOUT_MS): Promise<boolean> {
  const h = await handshake(p, "local", timeoutMs);
  if (!h) return false;
  h.socket.destroy();
  return true;
}
