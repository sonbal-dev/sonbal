// PC side of request relaying (design 6.5): one shim connection's MCP messages go to the hub's `/node/mcp` as they
// are, and the hub's messages (answers, progress, elicitation, list_changed) come back as they are. The link is the
// SDK's Streamable HTTP client transport used raw (no Client object), with the device token added as a Bearer header.
//
// - The client's `initialize` request and `notifications/initialized` are kept. When the hub answers 404 for the
//   session (it restarted, or closed the session after 30 idle minutes), a new hub session is opened, both are replayed
//   (the replayed initialize's answer is not passed on; the client already has one), and the message is sent again:
//   a 404 means the hub never took it.
// - A connection failure is a network error (refused, unreachable, DNS, no answer within the connect timeout), or an
//   HTTP answer that says the hub itself is not there: 503, 521-523 and 530 (a tunnel or proxy in front of a hub
//   that is down, or the hub stopping), and 502, 504 and 524 (the proxy lost the hub or gave up waiting: the request may
//   have reached the hub). An HTTP error status means the hub did not run the request (the SDK reads no later status once
//   2xx headers came), so all but 502/504/524 count as "never sent"; those three are retried marked resent. The first failure is retried after a short pause; two in a row
//   make the relay "down" and call onDown(cause), at most about 5 s after the first attempt. While down, every message
//   is tried once; the first one that reaches the hub makes the relay "up" again.
// - 401 or 403 means the hub no longer accepts this PC's device token: the relay goes down at once (trying again cannot
//   help) with a cause that says to attach again; the request never ran on the hub.
// - A tools/call that may have reached the hub before the link broke (reset, timeout) is sent again marked resent
//   (RESENT_META): the hub then does not run a write twice.
// - A request that cannot be delivered, or whose response stream ends without its answer (the hub stopped mid-call),
//   is answered so the client never waits on it: a tools/call with an ok:false envelope (cause unreachable, or
//   outcome_unknown when an attempt may have reached the hub), any other request with a JSON-RPC error. onUndelivered
//   sees each such request first with the reason (see Undelivered) and may answer it itself.
// - A relayed notifications/cancelled ends the wait for its request (the hub sends no answer to a cancelled request).
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  isInitializedNotification, isInitializeRequest, isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse,
  type JSONRPCMessage, type JSONRPCRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { BRAND } from "../brand.js";
import type { Envelope } from "../core/types.js";
import { NODE_MCP_PATH, RESENT_META } from "../node-link.js";
import { errorText } from "../core/util.js";

/**
 * How long one attempt may wait for the hub's response headers (two attempts and the pause stay near 10 s). The hub
 * writes its headers at once (it opens each event stream with a comment), and a fresh connection through a tunnel
 * takes under a second, but 2.5 s was passed while this PC was busy (a full test run), and each time the session
 * fell back to answering on its own. A hub that is down answers at once through its tunnel (502), so the wait
 * matters only when the hub cannot be reached at all.
 */
export const CONNECT_TIMEOUT_MS = 5_000;
const RETRY_PAUSE_MS = 250;
/** Extra headers wait per 256 KB of request body (the hub answers once it has the whole body). */
const BODY_ALLOWANCE_MS = 1_000;
/** How long the replayed initialize may take to be answered. */
const REPLAY_TIMEOUT_MS = 10_000;
/** After a response stream ends, the transport gets this long to pass on its last events before an unanswered request is failed. */
const LOST_CHECK_MS = 250;
/** Socket errors after which the request surely never reached the hub (sending it again cannot repeat it). */
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT"]);
/** HTTP answers from a proxy or tunnel in front of a hub that is down (or from the hub while it stops): the hub never ran the request. */
const GATEWAY_DOWN = new Set([503, 521, 522, 523, 530]);
/**
 * HTTP answers from a proxy that gave up waiting for the hub, or lost it: the request may have reached it. 502 is here too:
 * a proxy that loses its upstream after forwarding, before the hub's flushed SSE headers got through, answers 502 for a
 * request the hub already dispatched.
 */
const GATEWAY_TIMEOUT = new Set([502, 504, 524]);
/** The most of an error answer's text a cause shows. */
const BODY_SHOWN_MAX = 200;

export type RelayState = "up" | "down";

/**
 * A shim request the relay could not get answered by the hub.
 * - unreachable: no attempt reached the hub (it surely did not run there; answering it elsewhere is safe);
 * - maybe_ran: an attempt may have reached the hub before the link broke, so it may have run there;
 * - lost: it reached the hub, whose answer never came (the response stream ended);
 * - refused: the hub answered with an HTTP error that is not a connection failure (for example 400 or 500);
 * - closed: the relay was closed first.
 * Only "unreachable" may be run again somewhere else: the others may already have run on the hub. A 401/403 is
 * "unreachable" with `final` set (the hub never ran it).
 */
export interface Undelivered {
  request: JSONRPCRequest;
  reason: "unreachable" | "maybe_ran" | "lost" | "refused" | "closed";
  /** What went wrong, e.g. "ECONNREFUSED 127.0.0.1:8080". */
  cause: string;
  /** The hub refused this PC's device token: trying again cannot help (the cause says to attach again). */
  final?: boolean;
}

export interface RelayOptions {
  /** The hub's base URL (origin form, see hubUrl). */
  hubBase: string;
  /** The device token, read for every request (a re-pair replaces it). */
  token: () => string;
  deliverToShim: (msg: JSONRPCMessage) => void;
  /** Called when the relay goes down (two connection failures in a row), with the cause, e.g. "ECONNREFUSED 127.0.0.1:8080". */
  onDown: (cause: string) => void;
  log?: (message: string) => void;
  fetch?: typeof fetch;
  /** Sees each undelivered request first; returns true when it answered the shim itself (the relay then does not). */
  onUndelivered?: (u: Undelivered) => boolean;
  /** Renders a tools/call failure envelope as the result text (the daemon redacts it); default JSON. */
  render?: (env: Envelope) => string;
  /** Masks key values in causes and JSON-RPC error messages (the daemon's redactor); default none. */
  redact?: (text: string) => string;
  connectTimeoutMs?: number;
  retryPauseMs?: number;
}

export interface Relay {
  /** Forwards one message from the shim; never rejects (failures reach the shim as error answers). */
  send(msg: JSONRPCMessage): Promise<void>;
  /** Ends the hub session (best effort) and the link. */
  close(): Promise<void>;
  /**
   * The client's session comes back to the hub after this PC answered it on its own: the next message opens a new hub
   * session first, with this initialize and initialized replayed (their answers are not passed on).
   */
  rejoin(handshake: { init?: JSONRPCRequest; initialized?: JSONRPCMessage }): void;
  readonly state: RelayState;
  /** Shim requests sent to the hub and not answered yet. */
  readonly inFlight: number;
}

/**
 * A failure to reach the hub at all. `maybeSent`: the request may have arrived before the link broke. `final`: trying
 * again cannot help (the hub refused the device token), so the relay goes down at once.
 */
class Unreachable extends Error {
  constructor(readonly why: string, readonly maybeSent: boolean, readonly final = false) { super(why); }
}

/**
 * The readable part of an HTTP error answer, at most 200 characters: the `error` (or `error_description`) of a JSON body,
 * else the text with HTML tags and the SDK's prefix taken out. A tunnel's whole error page never reaches a cause.
 */
export function bodyText(raw: string): string {
  let t = raw.replace(/^Streamable HTTP error: /, "").replace(/^(Error POSTing to endpoint|Failed to open SSE stream|Failed to terminate session): ?/, "").trim();
  try {
    const v: unknown = JSON.parse(t);
    if (typeof v === "object" && v !== null) {
      const o = v as { error?: unknown; error_description?: unknown };
      const msg = typeof o.error_description === "string" ? o.error_description : typeof o.error === "string" ? o.error : undefined;
      if (msg !== undefined) t = msg;
    }
  } catch { /* not JSON */ }
  t = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  return t.length > BODY_SHOWN_MAX ? `${t.slice(0, BODY_SHOWN_MAX - 3)}...` : t;
}

/** What a PC says when the hub refuses its device token (401/403). */
export const notAcceptedCause = (status: number, hubBase: string): string =>
  `the hub no longer accepts this PC (HTTP ${status}); run \`${BRAND.cli} attach ${hubBase}\` again`;

/** An HTTP error answer from the hub's address that means the hub is not reachable (see the top of this file), else undefined. */
function httpUnreachable(e: StreamableHTTPError, hubBase: string): Unreachable | undefined {
  const status = e.code ?? -1;
  if (status === 401 || status === 403) return new Unreachable(notAcceptedCause(status, hubBase), false, true);
  const sent = GATEWAY_TIMEOUT.has(status);
  if (!sent && !GATEWAY_DOWN.has(status)) return undefined;
  const text = bodyText(e.message);
  return new Unreachable(`HTTP ${status} from ${hubBase}${text ? `: ${text}` : ""}`, sent);
}

type Id = string | number;

/** The cause of a connection failure ("ECONNREFUSED 127.0.0.1:8080", "HTTP 530 from ..."), or undefined for anything else (the hub answered). */
function unreachable(e: unknown, hubBase: string): Unreachable | undefined {
  if (e instanceof Unreachable) return e;
  if (e instanceof StreamableHTTPError) return httpUnreachable(e, hubBase);
  if (!(e instanceof Error)) return undefined;
  // fetch fails with TypeError("fetch failed") whose cause (or its cause) is the socket error with a code.
  let c: unknown = e;
  for (let i = 0; i < 4 && c instanceof Error; i++) {
    const code = (c as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") {
      const at = c.message.indexOf(code);
      const text = at >= 0 ? c.message.slice(at) : `${code} ${c.message}`.trim();
      return new Unreachable(text, !NEVER_SENT.has(code));
    }
    c = (c as { cause?: unknown }).cause;
  }
  if (e instanceof TypeError && /fetch failed|terminated|network/i.test(e.message)) return new Unreachable(e.message, true);
  return undefined;
}

/** The ids of the JSON-RPC requests in a POST body. */
function requestIds(body: unknown): Id[] {
  if (typeof body !== "string") return [];
  try {
    const v: unknown = JSON.parse(body);
    return (Array.isArray(v) ? v : [v]).filter((m) => isJSONRPCRequest(m)).map((m) => (m as JSONRPCRequest).id);
  } catch { return []; }
}

/** The response with its body watched: `ended` runs once when the stream ends or breaks. */
function watched(res: Response, ended: (error?: unknown) => void): Response {
  const reader = res.body!.getReader();
  let done = false;
  const end = (e?: unknown): void => { if (!done) { done = true; ended(e); } };
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) { c.close(); end(); } else c.enqueue(r.value);
      } catch (e) {
        c.error(e);
        end(e);
      }
    },
    cancel(reason) {
      end(reason);
      return reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** A tools/call marked as sent again (RESENT_META), so the hub does not run it twice if it is a write; other requests as they are. */
export function markResent(r: JSONRPCRequest): JSONRPCRequest {
  if (r.method !== "tools/call") return r;
  const params = (r.params ?? {}) as Record<string, unknown> & { _meta?: Record<string, unknown> };
  return { ...r, params: { ...params, _meta: { ...params._meta, [RESENT_META]: true } } };
}

export function startRelay(o: RelayOptions): Relay {
  const log = o.log ?? (() => {});
  const url = new URL(NODE_MCP_PATH, o.hubBase);
  const baseFetch = o.fetch ?? fetch;
  const connectMs = o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  const pauseMs = o.retryPauseMs ?? RETRY_PAUSE_MS;
  const redact = o.redact ?? ((t: string) => t);
  const failureOf = (e: unknown): Unreachable | undefined => unreachable(e, o.hubBase);

  let transport: StreamableHTTPClientTransport | undefined;
  /** The hub forgot the session: the next send opens a new one first. */
  let stale = false;
  let init: JSONRPCRequest | undefined;
  let initialized: JSONRPCMessage | undefined;
  /** The shim's initialize is on its way: its answer tells the protocol version to send with later requests. */
  let initPending = false;
  /** The replayed initialize waiting for its answer (which the shim does not see). */
  let replay: { id: Id; answer: (m: JSONRPCMessage) => void } | undefined;
  /** Shim requests not answered yet, by id. */
  const pending = new Map<Id, JSONRPCRequest>();
  /** Tools the hub's list marks as only reading: a lost answer of theirs is asked for again, once. */
  const readers = new Set<string>();
  const askedAgain = new Set<Id>();
  const onlyReads = (r: JSONRPCRequest): boolean => r.method === "tools/call" && readers.has(String((r.params as { name?: unknown } | undefined)?.name));
  let failures = 0;
  let state: RelayState = "up";
  let closed = false;
  let chain = Promise.resolve();

  /** The failure as the client reads it: an envelope for a tools/call (the project's rule for tool failures). */
  function envelopeOf(u: Undelivered): Envelope {
    switch (u.reason) {
      case "unreachable":
        return {
          ok: false, cause: "unreachable", error: `hub unreachable (${u.cause})`, retry_in_s: 30,
          next_steps: u.final
            ? [`Attach this PC again with a new pairing code from the hub: \`${BRAND.cli} attach ${o.hubBase}\`.`, `Or leave the hub with \`${BRAND.cli} detach\`; this PC then answers on its own.`]
            : [`Call again in a moment; check that the hub at ${o.hubBase} is running and reachable from this PC (\`${BRAND.cli} hub status\`).`],
        };
      case "maybe_ran":
      case "lost":
        return {
          ok: false, cause: "outcome_unknown",
          error: u.reason === "lost"
            ? `The hub's answer did not arrive (${u.cause}); the outcome is unknown: it may have run on the hub.`
            : `The link to the hub broke while the request was on its way (${u.cause}); the outcome is unknown: it may have run on the hub.`,
          next_steps: onlyReads(u.request) ? ["This call only reads: call it again the same way."]
            : ["Check audit_query on the hub for this call and its result before repeating a write.", "Check the current state with a read before sending again."],
        };
      case "refused":
        return {
          ok: false, cause: "unreachable", error: `The hub refused the request: ${u.cause}`,
          next_steps: [`Check \`${BRAND.cli} hub status\` on this PC and the hub's log; the request most likely did not run on the hub.`],
        };
      case "closed":
        return { ok: false, cause: "unreachable", error: `The link to the hub was closed (${u.cause}).` };
    }
  }

  /** Answers a shim request that cannot be delivered (or whose answer was lost), unless onUndelivered did. */
  function undelivered(given: Undelivered): void {
    // Only a tool call can change something; any other request (initialize, tools/list, ping) is safe to repeat, so
    // one that may have reached the hub, or whose answer was lost, counts as unreachable: this PC may answer it.
    const repeatable = given.request.method !== "tools/call" && (given.reason === "maybe_ran" || given.reason === "lost");
    const u: Undelivered = { ...given, ...(repeatable ? { reason: "unreachable" as const } : {}), cause: redact(given.cause) };
    if (u.reason === "lost" && onlyReads(u.request) && !askedAgain.has(u.request.id) && !closed) {
      askedAgain.add(u.request.id);
      log(`relay: the answer of a read was lost (${u.cause}); asking again`);
      relay.send(u.request);
      return;
    }
    askedAgain.delete(u.request.id);
    pending.delete(u.request.id);
    let handled = false;
    try { handled = o.onUndelivered?.(u) === true; } catch (e) { log(`relay: onUndelivered failed: ${errorText(e)}`); }
    if (handled) return;
    const env = envelopeOf(u);
    if (u.request.method === "tools/call") {
      const text = o.render ? o.render(env) : JSON.stringify(env);
      o.deliverToShim({ jsonrpc: "2.0", id: u.request.id, result: { content: [{ type: "text", text }] } });
    } else {
      o.deliverToShim({ jsonrpc: "2.0", id: u.request.id, error: { code: -32000, message: String(env.error) } });
    }
  }
  /** A message that cannot be delivered: a request is answered, anything else is only logged. */
  function fail(request: JSONRPCRequest | undefined, reason: Undelivered["reason"], cause: string, final = false): void {
    if (request === undefined) log(`relay: a message to the hub was dropped (${reason}): ${redact(cause)}`);
    else undelivered({ request, reason, cause, ...(final ? { final } : {}) });
  }

  /** The requests of a response stream that ended: those still unanswered once the transport passed on its events fail. */
  function streamEnded(ids: Id[], error?: unknown): void {
    if (closed) return;
    setTimeout(() => {
      if (closed) return;
      const cause = error === undefined ? "the hub ended the answer stream without the answer" : (failureOf(error)?.why ?? errorText(error));
      for (const id of ids) {
        const request = pending.get(id);
        if (request !== undefined) undelivered({ request, reason: "lost", cause });
      }
    }, LOST_CHECK_MS).unref();
  }

  /** fetch with the device token, the connect timeout, and response streams watched for lost answers. */
  const hubFetch = async (input: string | URL | Request, initArg?: RequestInit): Promise<Response> => {
    const headers = new Headers(initArg?.headers);
    headers.set("authorization", `Bearer ${o.token()}`);
    const size = typeof initArg?.body === "string" ? Buffer.byteLength(initArg.body) : 0;
    const wait = connectMs + Math.floor(size / 262_144) * BODY_ALLOWANCE_MS;
    const timer = new AbortController();
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; timer.abort(); }, wait);
    const signal = initArg?.signal ? AbortSignal.any([initArg.signal, timer.signal]) : timer.signal;
    let res: Response;
    try {
      res = await baseFetch(input, { ...initArg, headers, signal });
    } catch (e) {
      if (timedOut) throw new Unreachable(`ETIMEDOUT no answer from the hub within ${(wait / 1000).toFixed(1)} s`, true);
      throw e;
    } finally {
      clearTimeout(t);
    }
    const ids = initArg?.method === "POST" ? requestIds(initArg.body) : [];
    if (ids.length === 0 || res.body === null || !(res.headers.get("content-type") ?? "").startsWith("text/event-stream")) return res;
    return watched(res, (e) => streamEnded(ids, e));
  };

  function learnVersion(t: StreamableHTTPClientTransport, m: JSONRPCMessage): void {
    if (!isJSONRPCResultResponse(m)) return;
    const v = (m.result as { protocolVersion?: unknown }).protocolVersion;
    if (typeof v === "string") t.setProtocolVersion(v);
  }

  function fromHub(t: StreamableHTTPClientTransport, m: JSONRPCMessage): void {
    if (t !== transport) return;   // a retired link's late message
    const answer = isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m);
    if (answer && replay !== undefined && m.id === replay.id) { replay.answer(m); return; }
    if (answer) {
      if (initPending && init !== undefined && m.id === init.id) { initPending = false; learnVersion(t, m); }
      if (m.id !== undefined) { pending.delete(m.id); askedAgain.delete(m.id); }
      const tools = isJSONRPCResultResponse(m) ? (m.result as { tools?: unknown }).tools : undefined;
      if (Array.isArray(tools)) for (const t of tools as { name?: unknown; annotations?: { readOnlyHint?: unknown } }[]) {
        if (typeof t?.name !== "string") continue;
        if (t.annotations?.readOnlyHint === true) readers.add(t.name); else readers.delete(t.name);
      }
    }
    o.deliverToShim(m);
  }

  function current(): StreamableHTTPClientTransport {
    if (transport !== undefined) return transport;
    const t = new StreamableHTTPClientTransport(url, { fetch: hubFetch });
    t.onmessage = (m) => fromHub(t, m);
    t.onerror = (e) => { if (t === transport && !closed) log(`relay: ${errorText(e)}`); };
    void t.start();
    transport = t;
    return t;
  }

  function retire(): void {
    const old = transport;
    transport = undefined;
    old?.close().catch(() => {});
  }

  /** A new hub session for the same client: the saved initialize and initialized go again. */
  async function reopen(): Promise<void> {
    retire();
    const t = current();
    if (init !== undefined) {
      const first = init;
      let timer: NodeJS.Timeout | undefined;
      const answered = new Promise<JSONRPCMessage>((resolve, reject) => {
        replay = { id: first.id, answer: resolve };
        timer = setTimeout(() => reject(new Error("the hub did not answer the replayed initialize")), REPLAY_TIMEOUT_MS);
      });
      answered.catch(() => {});
      try {
        await t.send(first);
        const r = await answered;
        if (isJSONRPCErrorResponse(r)) throw new Error(`the hub refused the replayed initialize: ${r.error.message}`);
        learnVersion(t, r);
      } finally {
        clearTimeout(timer);
        replay = undefined;
      }
      if (initialized !== undefined) await t.send(initialized);
    }
    stale = false;
  }

  function reached(): void {
    failures = 0;
    if (state === "down") {
      state = "up";
      log("relay: the hub is reachable again");
    }
  }

  function down(cause: string): void {
    if (state === "down") return;
    state = "down";
    log(`relay: the hub is unreachable (${cause})`);
    try { o.onDown(cause); } catch (e) { log(`relay: onDown failed: ${errorText(e)}`); }
  }

  async function forward(msg: JSONRPCMessage): Promise<void> {
    const request = isJSONRPCRequest(msg) ? msg : undefined;
    // Claude Code opens every connection with this question about the newer, session-less protocol, which the hub does
    // not speak. It would refuse the request (no session yet), a round trip later; the client then goes on to initialize.
    if (request?.method === "server/discover") {
      o.deliverToShim({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (isInitializeRequest(msg)) {
      // The client starts its session (again): a fresh hub session for it.
      if (transport?.sessionId !== undefined) retire();
      init = msg as JSONRPCRequest;
      initialized = undefined;
      initPending = true;
      stale = false;
    } else if (isInitializedNotification(msg)) {
      initialized = msg;
    }
    if (request !== undefined) pending.set(request.id, request);
    // The hub sends no answer to a cancelled request: nothing waits for it any more.
    if (isJSONRPCNotification(msg) && msg.method === "notifications/cancelled") {
      const id = (msg.params as { requestId?: unknown } | undefined)?.requestId;
      if (typeof id === "string" || typeof id === "number") pending.delete(id);
    }
    let out: JSONRPCMessage = msg;
    let reopened = false;
    /** An attempt may have reached the hub: a later failure must not read as "it never arrived". */
    let maybeRan = false;
    const lost = (cause: string): void => fail(request, maybeRan ? "maybe_ran" : "closed", cause);
    for (;;) {
      if (closed) return lost("the PC ended the connection");
      try {
        if (stale) await reopen();
        await current().send(out);
        reached();
        return;
      } catch (e) {
        if (closed) return lost("the PC ended the connection");
        if (e instanceof StreamableHTTPError && e.code === 404 && !reopened && init !== undefined && msg !== init && !stale) {
          log("relay: the hub no longer knows this session (it restarted or closed it); opening a new one");
          reopened = true;
          stale = true;
          continue;
        }
        const u = failureOf(e);
        if (u === undefined) {
          reached();
          return fail(request, maybeRan ? "maybe_ran" : "refused", e instanceof StreamableHTTPError ? `HTTP ${e.code}: ${bodyText(e.message)}` : errorText(e));
        }
        failures++;
        if (failures >= 2 || u.final) {
          down(redact(u.why));
          return fail(request, maybeRan || u.maybeSent ? "maybe_ran" : "unreachable", u.why, u.final);
        }
        if (u.maybeSent) {
          maybeRan = true;
          if (request !== undefined) out = markResent(request);
        }
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
  }

  const relay: Relay = {
    send(msg) {
      const run = chain.then(() => forward(msg)).catch((e: unknown) => log(`relay: forwarding failed: ${errorText(e)}`));
      chain = run;
      return run;
    },
    async close() {
      if (closed) return;
      closed = true;
      const t = transport;
      transport = undefined;
      if (t === undefined) return;
      if (t.sessionId !== undefined && !stale) await t.terminateSession().catch(() => {});
      await t.close().catch(() => {});
    },
    rejoin(h) {
      if (h.init === undefined) return;
      init = h.init;
      initialized = h.initialized;
      initPending = false;
      stale = true;
    },
    get state() { return state; },
    get inFlight() { return pending.size; },
  };
  return relay;
}
