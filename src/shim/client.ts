// The client side of the daemon pipe, shared by the shim and the CLI: connect through the one handshake
// (probe.ts), or start the daemon and wait for it to answer. Shim import set only.
import { existsSync, readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { join } from "node:path";
import { BRAND } from "../brand.js";
import type { Paths } from "../core/paths.js";
import { handshake, HANDSHAKE_TIMEOUT_MS } from "../daemon/probe.js";
import { spawnDaemon } from "../daemon/spawn.js";
import { encodeLine, LineSplitter, type Stop, type Welcome } from "../daemon/wire.js";
import { PROTOCOL } from "../version.js";

/** How long ensureDaemon waits for a started daemon to answer, and how often it asks. */
export const START_TIMEOUT_MS = 10_000;
const POLL_MS = 100;
/** How long an older daemon that was told to stop gets to close its pipe. */
const STOP_WAIT_MS = 5_000;

export interface DaemonLink {
  socket: Socket;
  welcome: Welcome;
  /** The daemon's lines (without line ends), starting with any text read during the handshake; ends when the pipe closes. */
  lines: AsyncIterable<string>;
  write(obj: unknown): void;
  close(): void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Whether a process we started is still there (undefined pid: unknown, counted as running). */
function running(pid: number | undefined): boolean {
  if (pid === undefined) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * True when the daemon that answered is older than this client: it speaks a lower protocol, or it said so itself
 * (connection.ts DAEMON_OLDER_MESSAGE, matched by its wording because the shim cannot import the daemon side).
 */
export function daemonIsOlder(w: Welcome): boolean {
  return w.protocol < PROTOCOL || (!w.compatible && /older than this client/i.test(w.message ?? ""));
}

/** An async line reader over the socket; the queue buffers lines until the consumer pulls them. */
function lineReader(socket: Socket, rest: string): AsyncIterable<string> {
  const split = new LineSplitter();
  const queue: string[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const signal = (): void => { const w = wake; wake = undefined; w?.(); };
  queue.push(...split.push(rest));
  socket.on("data", (chunk: string) => { queue.push(...split.push(chunk)); signal(); });
  socket.on("close", () => { ended = true; signal(); });
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length > 0) { yield queue.shift()!; continue; }
        if (ended) return;
        await new Promise<void>((r) => { wake = r; });
      }
    },
  };
}

/** One handshake with the daemon named in daemon.json; undefined when none answers in time. */
export async function connectDaemon(p: Paths, route: "local" | "cli", timeoutMs: number = HANDSHAKE_TIMEOUT_MS): Promise<DaemonLink | undefined> {
  const h = await handshake(p, route, timeoutMs);
  if (!h) return undefined;
  const { socket, welcome, rest } = h;
  const lines = lineReader(socket, rest);
  socket.resume();
  return {
    socket, welcome, lines,
    write(obj) { if (!socket.destroyed && socket.writable) socket.write(encodeLine(obj)); },
    close() {
      socket.end();
      setTimeout(() => socket.destroy(), 1000).unref();
    },
  };
}

/** Tells an older daemon to stop and waits until it no longer answers; returns a link if one should be used instead. */
async function replaceOlder(p: Paths, route: "local" | "cli", old: DaemonLink): Promise<DaemonLink | undefined> {
  old.write({ [BRAND.formatKey]: "stop" } as Stop);
  old.close();
  const until = Date.now() + STOP_WAIT_MS;
  while (Date.now() < until) {
    await sleep(POLL_MS);
    const again = await connectDaemon(p, route, Math.min(HANDSHAKE_TIMEOUT_MS, Math.max(1, until - Date.now())));
    if (!again) return undefined;                          // gone: start ours
    if (!daemonIsOlder(again.welcome)) return again;        // another client already replaced it
    again.close();
  }
  return connectDaemon(p, route);                          // it would not stop: keep using it rather than fail
}

/**
 * A link to a running daemon: connects, or starts `daemonPath` and polls every 100 ms for up to 10 s. A daemon
 * older than this client is stopped and replaced once. Rejects with the real cause when none answers.
 */
export async function ensureDaemon(p: Paths, route: "local" | "cli", daemonPath: string): Promise<DaemonLink> {
  let link = await connectDaemon(p, route);
  if (link && daemonIsOlder(link.welcome)) link = await replaceOlder(p, route, link);
  if (link) return link;

  if (!existsSync(daemonPath)) throw new Error(`daemon program not found: ${daemonPath}`);
  const env = { ...process.env, [`${BRAND.envPrefix}_HOME`]: p.home };
  const start = async (): Promise<number | undefined> => {
    const outcome = await spawnDaemon(daemonPath, env);
    if (!outcome.ok) throw new Error(`could not start the ${BRAND.product} daemon (${outcome.mode}): ${outcome.error ?? "unknown error"}`);
    return outcome.pid;
  };
  const first = await start();
  let second: number | undefined;
  let restarted = false;
  const log = join(p.logs, "daemon.log");
  const exited = (pid: number | undefined): Error => new Error(`the ${BRAND.product} daemon (pid ${pid}) exited without answering; see ${log}`);

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    link = await connectDaemon(p, route, Math.min(HANDSHAKE_TIMEOUT_MS, Math.max(1, deadline - Date.now())));
    if (link) return link;   // even if older again: replacing it once is enough, never loop
    if (!restarted) {
      // Ours stepped aside for a lock holder (e.g. a daemon still finishing work after a stop, or a crashed one's
      // stale lock) that is gone now without a successor: start once more.
      if (!running(first) && lockHolderGone(p)) {
        restarted = true;
        second = await start();
      }
    } else if (!running(first) && !running(second) && lockHolderGone(p)) {
      throw exited(second);   // both starts died and nobody else is starting one: waiting longer cannot help
    }
  }
  const last = restarted ? second : first;
  throw last !== undefined && !running(last)
    ? exited(last)
    : new Error(`no ${BRAND.product} daemon answered within ${START_TIMEOUT_MS / 1000} s${last !== undefined ? ` (started pid ${last})` : ""}; see ${log}`);
}

/**
 * True when nobody holds daemon.lock: the file is missing, or the pid in it ({"pid":…} or a bare pid) is not
 * running. An unreadable lock counts as held (its holder may be writing it right now).
 */
function lockHolderGone(p: Paths): boolean {
  let raw: string;
  try { raw = readFileSync(p.daemonLock, "utf8").trim(); } catch { return !existsSync(p.daemonLock); }
  let pid: unknown;
  if (/^\d+$/.test(raw)) pid = Number(raw);
  else {
    try { pid = (JSON.parse(raw) as { pid?: unknown }).pid; } catch { return false; }
  }
  return Number.isInteger(pid) && (pid as number) > 0 ? !running(pid as number) : false;
}
