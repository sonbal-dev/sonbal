// One shim connection: a Hello with the right token first, then a Welcome, then JSON-RPC lines for this
// connection's own Session and MCP server, mixed with control lines (resent, stop, cli).
// On a PC attached to a hub (design 6.5), a client connection's JSON-RPC lines are relayed to the hub's /node/mcp
// instead (src/attach/relay.ts): tools, instructions and answers are the hub's. CLI connections stay local.
// When the hub cannot be reached and hub.fallback is local (src/attach/fallback.ts), the connection is served here:
// a request the hub surely never got ("unreachable") moves the connection to its own local MCP server, which is
// given the client's saved initialize first; a connection opened while standalone is local from the start, and a relayed
// one whose next request comes while standalone (and has nothing waiting at the hub) moves at that request. Either
// stays local until the client reconnects, its session marked standalone (notice, halved limits) and counted open in
// the fallback (its audit records go up when it closes). A request that may have run on the hub is never run here.
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  isInitializedNotification, isInitializeRequest, isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCMessage, type JSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { hubBackNotice, letGoOfTakenTabs, standaloneNotice } from "../attach/fallback.js";
import { readPathOf } from "../attach/handlers.js";
import { markResent, startRelay, type Relay } from "../attach/relay.js";
import { BRAND } from "../brand.js";
import { render } from "../core/envelope.js";
import type { Core } from "../core/index.js";
import type { Envelope } from "../core/types.js";
import { clientKey } from "../mcp/calls/tracker.js";
import { createMcpServer } from "../mcp/server.js";
import { Session } from "../mcp/session.js";
import type { DaemonInfo } from "../mcp/tools/index.js";
import type { Toolset } from "../mcp/toolset.js";
import { LineTransport } from "../mcp/transport.js";
import { ACCEPTED_PROTOCOLS, PROTOCOL, VERSION } from "../version.js";
import type { Lifecycle } from "./lifecycle.js";
import { controlKind, encodeLine, LineSplitter, type CliCall, type CliResult, type Hello, type Welcome, type WireError } from "./wire.js";
import { errorText, isRecord } from "../core/util.js";

/** A connection that has not said hello by then is dropped. */
const HELLO_TIMEOUT_MS = 10_000;
/** A refused connection is destroyed after its error line is written, or after this long if it never flushes. */
const REFUSE_FLUSH_MS = 1000;
/** Longest line (in characters) a connection may buffer; a longer one drops the connection. */
export const MAX_LINE_CHARS = 4 * 1024 * 1024;

/** The client speaks an older protocol than the daemon accepts. */
export const INCOMPATIBLE_MESSAGE = `This client extension is too old for the running ${BRAND.product}; reinstall or update it.`;
/** The client speaks a newer protocol: the daemon still running is the old part. */
export const DAEMON_OLDER_MESSAGE =
  `The running ${BRAND.product} background service is older than this client extension; restart it with \`${BRAND.cli} stop\` (it starts again on the next call).`;
export const STOPPING_MESSAGE = `${BRAND.product} is shutting down (stopping); call again in a moment and it starts afresh.`;

export interface ConnectionDeps {
  token: string; core: Core; toolset: Toolset; lifecycle: Lifecycle; daemon: DaemonInfo;
  onStop(): void;
  cli?: (c: CliCall, s: Session) => Promise<CliResult>;
  /** The daemon's live sessions (DaemonInfo.sessions reads it); each connection adds itself while open. */
  sessions?: Set<Session>;
  /** True once the daemon is stopping: new tool and CLI calls are refused (work already running finishes). */
  stopping?: () => boolean;
  /** Attached mode: the hub that client sessions are relayed to (read for each new connection); undefined answers here. */
  hub?: () => HubLink | undefined;
}

/** Where an attached PC relays its client sessions, and its standalone state. */
export interface HubLink {
  base: string;
  token: () => string;
  /** The standalone state (src/attach/fallback.ts): entered when the relay goes down; while active, new sessions stay here. */
  fallback?: { readonly active: boolean; readonly cause?: string; readonly refused?: boolean; settling?(): Promise<void> | undefined; enter(cause: string): void; openLocal(): () => void };
  /** Called when a relay goes down, after fallback.enter (the daemon checks the job stream at once). */
  onDown?: (cause: string) => void;
  /** Called for each tool call relayed to the hub (the count `hub status` shows). */
  onRelayed?: () => void;
  /** Called with the path of each relayed connector_add(path) call: the hub may have this PC read it (read_file) for a while. */
  onReadPath?: (path: string) => void;
  fetch?: typeof fetch;
}

const isId = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The hello's fields, or an error text. */
function readHello(line: string, token: string): Hello | string {
  let m: unknown;
  try { m = JSON.parse(line); } catch { return "Expected a hello message first."; }
  if (controlKind(m) !== "hello" || !isRecord(m)) return "Expected a hello message first.";
  if (typeof m.token !== "string" || !sameToken(m.token, token)) return "Invalid token.";
  if (m.route !== "local" && m.route !== "cli") return "Unknown route.";
  if (typeof m.protocol !== "number") return "The hello has no protocol number.";
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    [BRAND.formatKey]: "hello", token: m.token, protocol: m.protocol, route: m.route,
    shimVersion: str(m.shimVersion), node: str(m.node), execPath: str(m.execPath),
  } as Hello;
}

/** hub.fallback, read when it is needed (a config edit applies to the next decision). */
const fallbackMode = (d: ConnectionDeps): "local" | "fail" => d.core.config.get().hub.fallback;

/**
 * The toolset as this connection's server sees it: every tool call counts as in-flight work until it ends,
 * and once the daemon is stopping a new call is refused instead of starting against a closing core.
 */
function trackedToolset(d: ConnectionDeps): Toolset {
  const { toolset, lifecycle, core } = d;
  return new Proxy(toolset, {
    get(target, key) {
      if (key === "call") {
        return (...a: Parameters<Toolset["call"]>): ReturnType<Toolset["call"]> => {
          if (d.stopping?.()) {
            const env = { ok: false, error: STOPPING_MESSAGE, cause: "unreachable" };
            return Promise.resolve({ content: [{ type: "text", text: render(env, {}, core.redactor) }] });
          }
          return lifecycle.track(target.call(...a));
        };
      }
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export function handleConnection(sock: Socket, d: ConnectionDeps): void {
  const split = new LineSplitter();
  let phase: "hello" | "connecting" | "open" | "closed" = "hello";
  const queued: string[] = [];
  let hello: Hello | undefined;
  let session: Session | undefined;
  let transport: LineTransport | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;
  let relay: Relay | undefined;
  /**
   * Set while a relayed connection is served by this PC (standalone): later messages go to its local server. Once the
   * hub is back, the next request takes the connection back to the hub (rejoin).
   */
  let local: { deliver(m: JSONRPCMessage): void } | undefined;
  /** The local server's side, kept after a rejoin so a cancellation of a call it is still running reaches it. */
  let localSide: { deliver(m: JSONRPCMessage): void } | undefined;
  /** Requests the local server got and has not answered yet. */
  const localIds = new Set<string | number>();
  /** Ends this connection's count in the fallback's open local sessions (set while it is answered on its own). */
  let releaseLocal: (() => void) | undefined;
  /** Marks the session as answered by this PC on its own (design 6.5) for the rest of its life. */
  const standalone = (link: HubLink, cause: string): void => {
    session!.info.standalone = cause;
    // While standalone the notice gives the latest cause; once the hub is back, the next request rejoins the hub.
    session!.info.hubNotice = () => {
      const f = link.fallback;
      if (f === undefined) return undefined;
      return f.active ? standaloneNotice(f.cause ?? cause) : hubBackNotice(session!.info.client);
    };
    releaseLocal ??= link.fallback?.openLocal();
  };
  /** Relayed tool calls still waiting for the hub's answer, each counted as work in flight until it comes. */
  const waiting = new Map<string | number, () => void>();

  const write = (line: string): void => {
    if (!sock.destroyed && sock.writable) sock.write(line);
  };
  const refuse = (message: string): void => {
    phase = "closed";
    const err: WireError = { [BRAND.formatKey]: "error", message } as WireError;
    const drop = (): void => { sock.destroy(); };
    setTimeout(drop, REFUSE_FLUSH_MS).unref();   // a peer that never reads must not keep the socket open
    if (!sock.destroyed && sock.writable) sock.write(encodeLine(err), drop);
    else drop();
  };

  const helloTimer = setTimeout(() => { if (phase === "hello") refuse("No hello received."); }, HELLO_TIMEOUT_MS);
  helloTimer.unref();

  const cliResult = (id: string, error: string): CliResult => ({ [BRAND.formatKey]: "cli-result", id, ok: false, error }) as CliResult;

  const onCli = (c: CliCall): void => {
    const id = typeof c.id === "string" ? c.id : "";
    if (hello?.route !== "cli") { write(encodeLine(cliResult(id, "CLI commands need a CLI connection."))); return; }
    if (!d.cli) { write(encodeLine(cliResult(id, "This daemon does not take CLI commands."))); return; }
    if (!id || typeof c.command !== "string") { write(encodeLine(cliResult(id, "A CLI call needs a string id and command."))); return; }
    if (d.stopping?.()) { write(encodeLine(cliResult(id, STOPPING_MESSAGE))); return; }
    const run = d.cli;
    d.lifecycle.track(Promise.resolve().then(() => run(c, session!))).then(
      (r) => write(encodeLine(r)),
      (e: unknown) => write(encodeLine(cliResult(id, errorText(e)))),
    );
  };

  const dispatch = (line: string): void => {
    if (!line.trim()) return;
    let m: unknown;
    try { m = JSON.parse(line); } catch { transport!.deliver(line); return; }   // the transport reports it
    const kind = controlKind(m);
    if (kind === undefined) { transport!.deliver(line); return; }
    const msg = m as Record<string, unknown>;
    switch (kind) {
      case "resent": {
        const inner = msg.message;
        if (!isRecord(inner)) { d.core.log.warn("pipe: a resent message without a JSON-RPC object was dropped"); return; }
        // Only a request can be a repeated write; its id is forgotten again once answered. A relayed one carries the mark
        // to the hub, which knows nothing of this connection's resent set.
        if (typeof inner.method === "string" && isId(inner.id)) {
          if (relay !== undefined && local === undefined) { transport!.deliver(JSON.stringify(markResent(inner as unknown as JSONRPCRequest))); return; }
          session!.resent.add(inner.id);
        }
        transport!.deliver(JSON.stringify(inner));
        return;
      }
      case "stop":
        d.onStop();
        return;
      case "cli":
        onCli(msg as unknown as CliCall);
        return;
      default:
        d.core.log.warn(`pipe: unknown control message "${kind}" ignored`);
    }
  };

  const onHello = (line: string): void => {
    const h = readHello(line, d.token);
    if (typeof h === "string") { refuse(h); return; }
    clearTimeout(helloTimer);
    hello = h;
    const compatible = ACCEPTED_PROTOCOLS.includes(h.protocol);
    const incompatible = compatible ? undefined
      : h.protocol > Math.max(...ACCEPTED_PROTOCOLS) ? DAEMON_OLDER_MESSAGE : INCOMPATIBLE_MESSAGE;
    session = new Session({ id: randomUUID(), client: "", route: h.route, capabilities: {} });
    session.info.shim = { version: h.shimVersion, node: h.node, execPath: h.execPath };
    if (incompatible !== undefined) session.incompatible = incompatible;
    const welcome: Welcome = {
      [BRAND.formatKey]: "welcome", daemonVersion: VERSION, protocol: PROTOCOL, compatible,
      ...(incompatible !== undefined ? { message: incompatible } : {}),
    } as Welcome;
    write(encodeLine(welcome));

    const t = new LineTransport(write);
    // A request's id leaves the resent set once it is answered, whatever path the answer took.
    const send = t.send.bind(t);
    t.send = async (message: JSONRPCMessage): Promise<void> => {
      if ("id" in message && ("result" in message || "error" in message) && isId(message.id)) session!.resent.delete(message.id);
      return send(message);
    };
    transport = t;
    const link = h.route === "local" && compatible ? d.hub?.() : undefined;
    // Standalone with hub.fallback local: this connection is served here from the start, until the hub is back.
    // One that has only just gone away is waited for first (hold, in relayTo).
    const startLocal = link?.fallback?.active === true && link.fallback.settling?.() === undefined && fallbackMode(d) === "local";
    d.sessions?.add(session);
    d.lifecycle.opened();
    if (link !== undefined) {
      relayTo(link, t, startLocal);
      phase = "open";
      for (const l of queued.splice(0)) safely(dispatch, l);
      return;
    }
    server = createMcpServer(d.core, trackedToolset(d), session);
    const prevClose = server.onclose;
    server.onclose = () => {
      prevClose?.();
      sock.end();
    };
    phase = "connecting";
    server.connect(t).then(
      () => {
        if (phase !== "connecting") return;
        phase = "open";
        for (const l of queued.splice(0)) safely(dispatch, l);
      },
      (e: unknown) => {
        d.core.log.error(`pipe: starting a session failed: ${errorText(e)}`);
        sock.destroy();
      },
    );
  };

  /**
   * With hub.fallback fail, a hub this PC refused (design 6.10: version, changed key) gets no tool calls: they are
   * answered with the cause instead. (With fallback local the session is answered here instead, see below.)
   */
  function refusedHub(hub: HubLink): Envelope | undefined {
    const f = hub.fallback;
    if (f?.active !== true || f.refused !== true || fallbackMode(d) !== "fail") return undefined;
    return {
      ok: false, cause: "unreachable", error: `hub refused (${f.cause ?? "unknown cause"}); hub.fallback is fail, so nothing was run`,
      next_steps: ["Do what the cause says (update the older side, or attach again), then call again.", `\`${BRAND.cli} hub status\` shows the link.`],
    };
  }

  /** Attached mode: the client's messages go to the hub as they are, the hub's come back as they are. */
  function relayTo(hub: HubLink, t: LineTransport, startLocal = false): void {
    const settleId = (id: string | number): void => {
      waiting.get(id)?.();
      waiting.delete(id);
    };
    const settle = (m: JSONRPCMessage): void => {
      if ((isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m)) && m.id !== undefined) settleId(m.id);
    };
    /** The client's handshake, for a local server taking over: its initialize, whether it was answered, and initialized. */
    const handshake: { init?: JSONRPCRequest; answered: boolean; initialized?: JSONRPCMessage } = { answered: false };
    relay = startRelay({
      hubBase: hub.base, token: hub.token,
      deliverToShim: (m) => {
        settle(m);
        if (handshake.init !== undefined && (isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m)) && m.id === handshake.init.id) handshake.answered = true;
        t.send(m).catch(() => {});   // the connection is gone: nobody waits for it
      },
      onDown: (cause) => {
        d.core.log.warn(`relay: the hub is unreachable (${cause})`);
        hub.fallback?.enter(cause);
        hub.onDown?.(cause);
      },
      // Only a request the hub surely never got may run here; with hub.fallback fail the client gets the relay's
      // "hub unreachable (<cause>)" answer.
      onUndelivered: (u) => {
        if (u.reason !== "unreachable" || fallbackMode(d) !== "local") return false;
        const here = (): void => { standalone(hub, u.cause); goLocal(t, handshake, settle).deliver(u.request); };
        const wait = local === undefined ? hub.fallback?.settling?.() : undefined;
        if (wait === undefined) here();
        // Back within the grace: the hub never got the request, so it goes there now.
        else void wait.then(() => { if (hub.fallback?.active === false && local === undefined) void r.send(u.request); else here(); });
        return true;
      },
      log: (m) => d.core.log.info(m),
      render: (env) => render(env, {}, d.core.redactor),
      redact: (text) => d.core.redactor.redact(text),
      ...(hub.fetch ? { fetch: hub.fetch } : {}),
    });
    const r = relay;
    /** This PC answered a tools/list of this connection while it was on its own. */
    let listedHere = false;
    /** The hub is back: this connection's next request goes to the hub again, as a new hub session for the same client. */
    const rejoin = (): void => {
      r.rejoin(handshake);
      local = undefined;
      session!.info.standalone = undefined;
      session!.info.hubNotice = undefined;
      releaseLocal?.();
      releaseLocal = undefined;
      d.core.log.info("relay: the hub is back; this connection is relayed to it again");
      // A tool list this PC gave meanwhile is not the hub's (which connectors have keys, the tools of other PCs).
      if (listedHere) t.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }).catch(() => {});
      listedHere = false;
      // The user's tabs its browser sessions took here are let go, unless another connection of the same client is still
      // answered here (the browser sessions are per client and name, so they may be that connection's too).
      const ck = clientKey(session!.info);
      const stillHere = [...(d.sessions ?? [])].some((o) => o !== session && o.info.standalone !== undefined && clientKey(o.info) === ck);
      if (!stillHere) {
        void letGoOfTakenTabs(d.core.control, ck, (m) => d.core.log.warn(`relay: ${m}`))
          .then((n) => { if (n > 0) d.core.log.info(`relay: let go of ${n} tab(s) taken while this PC answered on its own`); });
      }
    };
    if (startLocal) {
      standalone(hub, hub.fallback?.cause ?? "the hub is unreachable");
      goLocal(t, handshake, settle);
    }
    t.onerror = (e) => d.core.log.warn(`pipe: ${errorText(e)}`);
    /** Messages waiting, in order, for a hub that has only just gone away (Fallback.settling). */
    let held: JSONRPCMessage[] | undefined;
    t.onmessage = (m) => {
      if (held !== undefined) { held.push(m); return; }
      const wait = local === undefined && isJSONRPCRequest(m) && r.inFlight === 0 && fallbackMode(d) === "local" ? hub.fallback?.settling?.() : undefined;
      if (wait === undefined) { take(m); return; }
      held = [m];
      void wait.then(() => {
        const all = held ?? [];
        held = undefined;
        for (const x of all) try { take(x); } catch (e) { d.core.log.error(`pipe: a waiting message failed: ${errorText(e)}`); }
      });
    };
    const take = (m: JSONRPCMessage): void => {
      if (isJSONRPCRequest(m) && m.method === "tools/call") {
        const refusal = d.stopping?.() ? { ok: false, error: STOPPING_MESSAGE, cause: "unreachable" } : local === undefined ? refusedHub(hub) : undefined;
        if (refusal !== undefined) {
          t.send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: render(refusal, {}, d.core.redactor) }] } }).catch(() => {});
          return;
        }
        settleId(m.id);   // an id used again: the earlier call's wait ends here
        void d.lifecycle.track(new Promise<void>((done) => { waiting.set(m.id, done); }));
      } else if (isJSONRPCNotification(m) && m.method === "notifications/cancelled") {
        // The hub sends no answer to a cancelled request, so its wait ends with the cancellation.
        const id = (m.params as { requestId?: unknown } | undefined)?.requestId;
        if (isId(id)) settleId(id);
      }
      if (isInitializeRequest(m)) Object.assign(handshake, { init: m, answered: false, initialized: undefined });
      else if (isInitializedNotification(m)) handshake.initialized = m;
      if (local !== undefined && isJSONRPCRequest(m) && !isInitializeRequest(m) && hub.fallback?.active !== true && !d.stopping?.()) rejoin();
      if (local !== undefined) {
        if (isJSONRPCRequest(m)) localIds.add(m.id);
        if (isJSONRPCRequest(m) && m.method === "tools/list") listedHere = true;
        local.deliver(m);
        return;
      }
      // A cancellation of a call this PC is still running after the rejoin goes to the local server.
      if (localSide !== undefined && isJSONRPCNotification(m) && m.method === "notifications/cancelled") {
        const id = (m.params as { requestId?: unknown } | undefined)?.requestId;
        if (isId(id) && localIds.has(id)) { localSide.deliver(m); return; }
      }
      // Standalone already (the job stream found the hub gone, or another session's relay did): a request on a relayed
      // session with nothing waiting at the hub is answered here at once instead of waiting on the dead link first.
      if (isJSONRPCRequest(m) && r.inFlight === 0 && hub.fallback?.active === true && fallbackMode(d) === "local") {
        standalone(hub, hub.fallback.cause ?? "the hub is unreachable");
        if (m.method === "tools/list") listedHere = true;
        goLocal(t, handshake, settle).deliver(m);
        return;
      }
      if (isJSONRPCRequest(m) && m.method === "tools/call") {
        hub.onRelayed?.();
        const path = readPathOf(m.params);
        if (path !== undefined) hub.onReadPath?.(path);
      }
      void r.send(m);
    };
  }

  /**
   * Moves a relayed connection to a local MCP server (standalone). The server is given the client's initialize (its
   * answer is not passed on when the client already has the hub's) and initialized first; messages wait until then.
   * The relay stays open until the connection closes, so answers to requests already on the hub still arrive.
   */
  function goLocal(t: LineTransport, handshake: { init?: JSONRPCRequest; answered: boolean; initialized?: JSONRPCMessage }, settle: (m: JSONRPCMessage) => void): { deliver(m: JSONRPCMessage): void } {
    if (local !== undefined) return local;
    // Down again after a rejoin: the same local server takes the connection back (it already has the handshake).
    if (localSide !== undefined) { local = localSide; return localSide; }
    const queue: JSONRPCMessage[] = [];
    let ready = false;
    let replay: { id: string | number; done: () => void } | undefined;
    const inner: Transport = {
      start: async () => {},
      send: async (m) => {
        if (replay !== undefined && (isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m)) && m.id === replay.id) { replay.done(); return; }
        if ((isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m)) && m.id !== undefined) localIds.delete(m.id);
        settle(m);
        await t.send(m);
      },
      close: async () => {},
    };
    const side = { deliver: (m: JSONRPCMessage): void => { if (ready) inner.onmessage?.(m); else queue.push(m); } };
    local = side;
    localSide = side;
    d.core.log.info("relay: this connection is answered by this PC on its own from now on");
    server = createMcpServer(d.core, trackedToolset(d), session!, { keysOnHub: true });
    const s = server;
    void (async () => {
      await s.connect(inner);
      const init = handshake.init;
      if (init !== undefined && handshake.answered) {
        await new Promise<void>((done) => {
          replay = { id: init.id, done };
          inner.onmessage?.(init);
        });
        replay = undefined;
        if (handshake.initialized !== undefined) inner.onmessage?.(handshake.initialized);
      }
      ready = true;
      for (const m of queue.splice(0)) inner.onmessage?.(m);
    })().catch((e: unknown) => {
      d.core.log.error(`pipe: answering on this PC failed to start: ${errorText(e)}`);
      sock.destroy();
    });
    return side;
  }

  /** One bad line is logged and dropped; it never throws out of the socket handler (that would end the daemon). */
  function safely(fn: (line: string) => void, line: string): void {
    try {
      fn(line);
    } catch (e) {
      d.core.log.error(`pipe: a line was dropped: ${errorText(e)}`);
    }
  }

  sock.setEncoding("utf8");
  sock.on("error", (e) => { d.core.log.warn(`pipe: connection error: ${errorText(e)}`); });   // 'close' follows
  sock.on("data", (chunk: string) => {
    for (const line of split.push(chunk)) {
      if (phase === "closed") return;
      if (line.length > MAX_LINE_CHARS) { tooLong(); return; }
      if (phase === "hello") safely(onHello, line);
      else if (phase === "connecting") queued.push(line);
      else safely(dispatch, line);
    }
    if (phase !== "closed" && split.pending().length > MAX_LINE_CHARS) tooLong();
  });
  function tooLong(): void {
    d.core.log.warn(`pipe: a line longer than ${MAX_LINE_CHARS} characters; connection dropped`);
    refuse(`Line too long (more than ${MAX_LINE_CHARS} characters).`);
  }
  sock.on("close", () => {
    clearTimeout(helloTimer);
    phase = "closed";
    if (!session) return;   // never got past the hello: it was not counted as a connection
    d.sessions?.delete(session);
    server?.close().catch((e: unknown) => d.core.log.warn(`pipe: closing a session failed: ${errorText(e)}`));
    for (const done of waiting.values()) done();
    waiting.clear();
    relay?.close().catch((e: unknown) => d.core.log.warn(`relay: closing the hub session failed: ${errorText(e)}`));
    releaseLocal?.();
    d.lifecycle.closed();
  });
}
