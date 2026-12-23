// The shim an AI client launches over stdio. It holds no keys and no logic: it relays newline-delimited JSON-RPC
// between the client and the daemon's pipe, starts the daemon when none answers, and survives a daemon restart
// (initialize is replayed, and requests still waiting are sent again marked as resent, so the daemon reports a
// write as outcome_unknown instead of sending it twice, while a read simply runs again).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAND } from "../brand.js";
import { homeDir, paths } from "../core/paths.js";
import { controlKind, LineSplitter, type Resent } from "../daemon/wire.js";
import { ensureDaemon, type DaemonLink } from "./client.js";
import { errorText } from "../core/util.js";

/** After stdin closes, requests still waiting get this long to be answered. */
const STDIN_DRAIN_MS = 10_000;
/** JSON-RPC error code for a request the daemon could not be reached for. */
const UNREACHABLE = -32003;

type Id = string | number;
type Message = Record<string, unknown>;
/** A client line on its way to the daemon. */
interface Out { line: string; kind: "initialize" | "initialized" | "request" | "other"; key?: string }
/** A client request not answered yet. `sent`: written to a link (so a reconnect sends it again, marked resent). */
interface Pending { message: Message; sent: boolean }

const p = paths(homeDir());
const daemonPath = join(dirname(fileURLToPath(import.meta.url)), "daemon.mjs");

const pending = new Map<string, Pending>();   // by JSON of the request id
let outbox: Out[] = [];                        // lines no link has taken yet
let link: DaemonLink | undefined;
let connecting = false;
let stdinClosed = false;
/** The client's initialize request and initialized notification, and whether a daemon has seen them. */
let initMessage: Message | undefined;
let initKey: string | undefined;
let initWritten = false;
let initializedLine: string | undefined;
let initializedWritten = false;
/** Ids of the shim's own replayed initialize requests: their answers are not for the client. */
const swallow = new Set<string>();
let reinits = 0;
/** The version of the daemon the last link greeted with; a reconnect to another version may bring other tools. */
let daemonVersion: string | undefined;
const LIST_CHANGED = JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });

const isPlain = (v: unknown): v is Message => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is Id => typeof v === "string" || typeof v === "number";
const keyOf = (id: Id): string => JSON.stringify(id);

function log(text: string): void {
  try { process.stderr.write(`[${BRAND.cli} shim] ${text}\n`); } catch { /* no stderr */ }
}

function toClient(line: string): void {
  process.stdout.write(`${line}\n`);
}

// ---- client -> daemon -----------------------------------------------------------------------------------------

function fromClient(line: string): void {
  if (!line.trim()) return;
  let m: unknown;
  try { m = JSON.parse(line); } catch { /* relayed as is; the daemon answers with a parse error */ }
  if (isPlain(m) && Object.hasOwn(m, BRAND.formatKey)) {
    log(`a client line with a "${BRAND.formatKey}" key was dropped (that control channel belongs to the shim)`);
    return;
  }
  const out: Out = { line, kind: "other" };
  if (isPlain(m) && typeof m.method === "string") {
    if (m.method === "notifications/cancelled") {
      // The server never answers a cancelled request: stop waiting for it (and never resend it).
      const target = isPlain(m.params) ? m.params.requestId : undefined;
      if (isId(target)) pending.delete(keyOf(target));
    } else if (isId(m.id)) {
      out.key = keyOf(m.id);
      out.kind = m.method === "initialize" ? "initialize" : "request";
      pending.set(out.key, { message: m, sent: false });
      if (out.kind === "initialize") { initMessage = m; initKey = out.key; initWritten = false; }
    } else if (m.method === "notifications/initialized") {
      out.kind = "initialized";
      initializedLine = line;
      initializedWritten = false;
    }
  }
  if (link) write(link, out);
  else {
    outbox.push(out);
    connect();
  }
  maybeExit();   // a cancel may have been the last thing waited for
}

/** Writes a line to the link; a pipe that can no longer take it puts the line back in the outbox for the next link. */
function write(l: DaemonLink, o: Out): void {
  if (l.socket.destroyed || !l.socket.writable) {
    outbox.push(o);
    return;
  }
  l.socket.write(`${o.line}\n`);
  // A line written to a pipe that breaks afterwards is caught by the replay: initialize and pending requests go again.
  if (o.kind === "initialize") initWritten = true;
  else if (o.kind === "initialized") initializedWritten = true;
  if (o.key !== undefined) {
    const e = pending.get(o.key);
    if (e) e.sent = true;
  }
}

function resent(message: Message): Resent {
  return { [BRAND.formatKey]: "resent", message } as Resent;
}

/** On a new daemon after the old one went away: initialize again, then every request still waiting, marked resent. */
function replay(l: DaemonLink): void {
  const init = initKey !== undefined ? pending.get(initKey) : undefined;
  if (initWritten && initMessage) {
    if (init?.sent) l.write(resent(init.message));
    else {
      const id = `${BRAND.cli}-reinit-${++reinits}`;
      swallow.add(keyOf(id));
      l.write({ ...initMessage, id });
    }
    if (initializedWritten && initializedLine !== undefined) l.socket.write(`${initializedLine}\n`);
  }
  for (const e of pending.values()) if (e.sent && e !== init) l.write(resent(e.message));
}

function connect(): void {
  if (connecting || link) return;
  connecting = true;
  ensureDaemon(p, "local", daemonPath).then(
    (l) => {
      connecting = false;
      if (!l.welcome.compatible && l.welcome.message) log(l.welcome.message);
      const before = daemonVersion;
      daemonVersion = l.welcome.daemonVersion;
      listen(l);
      replay(l);
      const queued = outbox;
      outbox = [];
      for (const o of queued) write(l, o);
      link = l;
      // A client initialized against the daemon before still holds its tools: another version's or build's schemas (new
      // arguments would be dropped), or a list that daemon gave while its hub was away ("keys not registered" on every
      // connector). Tell it to list again; the same list costs it nothing. Before initialized it lists on its own anyway.
      if (before !== undefined && initializedLine !== undefined) {
        log(`connected again (${before === daemonVersion ? daemonVersion : `${before} -> ${daemonVersion}`}); asking the client to list tools again`);
        toClient(LIST_CHANGED);
      }
      maybeExit();
    },
    (e: unknown) => {
      connecting = false;
      unreachable(errorText(e));
    },
  );
}

/** Every request still waiting gets a JSON-RPC error with the cause; queued notifications are dropped. */
function unreachable(cause: string): void {
  log(`daemon unreachable: ${cause}`);
  for (const e of pending.values()) {
    toClient(JSON.stringify({ jsonrpc: "2.0", id: e.message.id, error: { code: UNREACHABLE, message: `daemon unreachable: ${cause}` } }));
  }
  pending.clear();
  outbox = [];
  maybeExit();
}

// ---- daemon -> client -----------------------------------------------------------------------------------------

function fromDaemon(line: string): void {
  if (!line.trim()) return;
  let m: unknown;
  try { m = JSON.parse(line); } catch {
    log(`a non-JSON line from the daemon was dropped: ${line.slice(0, 200)}`);   // stdout carries JSON-RPC only
    return;
  }
  const kind = controlKind(m);
  if (kind !== undefined) {
    if (kind === "error" && isPlain(m)) log(`daemon: ${String(m.message)}`);
    return;   // control lines are for the shim only
  }
  if (isPlain(m) && isId(m.id) && m.method === undefined && ("result" in m || "error" in m)) {
    const key = keyOf(m.id);
    if (swallow.delete(key)) return;
    pending.delete(key);
  }
  toClient(line);
  maybeExit();
}

function listen(l: DaemonLink): void {
  void (async () => {
    try {
      for await (const line of l.lines) {
        try { fromDaemon(line); } catch (e) { log(`a daemon line was dropped: ${errorText(e)}`); }
      }
    } catch (e) {
      log(`reading the daemon pipe failed: ${errorText(e)}`);
    }
    if (link !== l) return;
    link = undefined;
    // Reconnect now only for work in flight; otherwise on the next client line (so a stopped daemon stays stopped).
    if (pending.size > 0 || outbox.length > 0) {
      log("daemon connection lost; reconnecting");
      connect();
    } else maybeExit();
  })();
}

// ---- lifetime -------------------------------------------------------------------------------------------------

function exit(): void {
  link?.close();
  process.stdout.write("", () => process.exit(0));
}

function maybeExit(): void {
  if (stdinClosed && pending.size === 0 && outbox.length === 0) exit();
}

process.stdout.on("error", () => process.exit(0));   // the client went away
process.stdin.setEncoding("utf8");
const split = new LineSplitter();
process.stdin.on("data", (chunk: string) => {
  for (const line of split.push(chunk)) fromClient(line);
});
process.stdin.on("end", () => {
  const rest = split.pending();
  if (rest.trim()) fromClient(rest);
  stdinClosed = true;
  setTimeout(exit, STDIN_DRAIN_MS).unref();
  maybeExit();
});

connect();   // start the daemon early: the client's initialize is usually the next thing to arrive
