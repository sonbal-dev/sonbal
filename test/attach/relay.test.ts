// The PC relay (design 6.5): a shim's MCP messages go to the hub's /node/mcp untouched and back, the hub's restart is
// healed by a replayed initialize, two connection failures make the relay down, elicitation travels both ways, and an
// attached PC daemon's shim connection is relayed (resent requests keep their mark). Loopback only.
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolResultSchema, ElicitRequestSchema, LATEST_PROTOCOL_VERSION, type CallToolResult, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { startRelay, type Relay, type RelayOptions, type Undelivered } from "../../src/attach/relay.js";
import { RESENT_META } from "../../src/node-link.js";
import { BRAND } from "../../src/brand.js";
import type { Core } from "../../src/core/index.js";
import { handleConnection } from "../../src/daemon/connection.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { pipeAddress } from "../../src/daemon/pipe.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { PROTOCOL, VERSION } from "../../src/version.js";
import { nodeHub, ORDER, TRADING, type NodeHub } from "../helpers/node-hub.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import { testCore } from "../helpers/test-core.js";
import { waitFor } from "../helpers/wait.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function hub(o: Parameters<typeof nodeHub>[0] = {}): Promise<NodeHub> {
  const h = await nodeHub(o);
  cleanup.push(() => h.close());
  return h;
}

interface Shim { client: Client; relay: Relay; downs: string[]; errors: string[]; logs: string[]; undelivered: Undelivered[] }

/** A fake shim: an SDK Client whose transport is the relay (what the PC daemon does for a shim connection). */
/** Every undelivered request of every shim, also of one whose connect failed (so no Shim came back). */
const undeliveredSeen: Undelivered[] = [];
async function shim(h: NodeHub, token: string, o: { elicitation?: boolean; relay?: Partial<RelayOptions> } = {}): Promise<Shim> {
  const downs: string[] = [];
  const errors: string[] = [];
  const logs: string[] = [];
  const undelivered: Undelivered[] = [];
  const t: Transport = {
    start: async () => {},
    send: async (m) => { await relay.send(m); },
    close: async () => { await relay.close(); t.onclose?.(); },
  };
  const relay = startRelay({
    hubBase: h.base, token: () => token, deliverToShim: (m) => t.onmessage?.(m), onDown: (c) => downs.push(c), log: (m) => logs.push(m),
    onUndelivered: (u) => { undelivered.push(u); undeliveredSeen.push(u); return false; }, ...o.relay,
  });
  const client = new Client({ name: "Claude Desktop", version: "1.0.0" }, { capabilities: o.elicitation ? { elicitation: { form: {} } } : {} });
  client.onerror = (e) => errors.push(e.message);
  await client.connect(t);
  cleanup.push(() => client.close());
  return { client, relay, downs, errors, logs, undelivered };
}

const text = (r: unknown): Record<string, unknown> => JSON.parse(((r as CallToolResult).content[0] as { text: string }).text) as Record<string, unknown>;
const get = (s: Shim, path: string): Promise<unknown> => s.client.callTool({ name: "get", arguments: { connector: "echo2", path } }, CallToolResultSchema);

describe("relay", () => {
  it("tools/list and tools/call go through to the hub; its audit shows route attached with the node id", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const s = await shim(h, pc.device_token);
    expect((await s.client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["get", "find", "send"]));
    expect(s.client.getInstructions()).toBeTruthy();   // the hub's instructions, passed through
    expect(text(await get(s, "/hello"))).toMatchObject({ ok: true });
    expect(h.core.requests.map((r) => r.url.href)).toEqual(["https://echo2.test/hello"]);
    const rec = (await h.core.audit.query({ connector: "echo2" }))[0]!;
    expect(rec.session).toMatchObject({ client: "Claude Desktop via Desk PC", route: "attached", node: pc.node_id });
    expect(s.relay.state).toBe("up");

    // Closing the relay ends the hub session.
    await s.relay.close();
    await waitFor(() => h.sessions.size === 0);
  });

  it("a client's question whether the server speaks the newer protocol (server/discover) is answered here, without a request to the hub", async () => {
    const h = await hub();
    const got: JSONRPCMessage[] = [], logs: string[] = [];
    let sent = 0;
    const relay = startRelay({
      hubBase: h.base, token: () => h.pair().device_token, deliverToShim: (m) => got.push(m), onDown: () => {}, log: (m) => logs.push(m),
      fetch: (...a: Parameters<typeof fetch>) => { sent++; return fetch(...a); },
    });
    cleanup.push(() => relay.close());
    await relay.send({ jsonrpc: "2.0", id: "probe-1", method: "server/discover", params: {} });
    expect(got).toEqual([{ jsonrpc: "2.0", id: "probe-1", error: { code: -32601, message: "Method not found" } }]);
    expect(sent).toBe(0);
    expect(logs).toEqual([]);
    await relay.send({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "claude-code", version: "1" } } });
    await waitFor(() => got.length === 2);
    expect(got[1]).toMatchObject({ id: 0, result: { serverInfo: expect.anything() } });
  });

  it("a relayed session carries the hub address its PC gave at pairing (links for it are built on that)", async () => {
    const h = await hub();
    const pc = h.nodes.pair(h.pairCode(), { name: "Laptop", version: VERSION, capabilities: ["notify"], hub_url: "http://hub.example.test:7662" });
    const s = await shim(h, pc.device_token);
    expect(text(await get(s, "/hello"))).toMatchObject({ ok: true });
    expect([...h.sessions][0]!.info).toMatchObject({ route: "attached", node: pc.node_id, hubBase: "http://hub.example.test:7662" });
  });

  it("after the hub restarts, the next call works: a new hub session, initialize replayed out of the client's sight", async () => {
    const h = await hub();
    const pc = h.pair();
    const s = await shim(h, pc.device_token);
    expect(text(await get(s, "/one"))).toMatchObject({ ok: true });
    const before = [...h.sessions][0]!.info.id;

    await h.restartMcp();
    expect(h.sessions.size).toBe(0);
    expect(text(await get(s, "/two"))).toMatchObject({ ok: true });
    expect(h.sessions.size).toBe(1);
    const after = [...h.sessions][0]!;
    expect(after.info.id).not.toBe(before);
    expect(after.info.client).toBe("Claude Desktop via Desk PC");   // the replayed initialize named the client again
    expect(s.logs.some((l) => l.includes("no longer knows this session"))).toBe(true);
    expect(s.downs).toEqual([]);
    expect(s.errors).toEqual([]);   // no stray initialize answer reached the client
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/one", "/two"]);
  });

  it("with the hub listener gone, two connection failures call onDown with the cause; the call fails with an unreachable envelope", async () => {
    const h = await hub();
    const pc = h.pair();
    const s = await shim(h, pc.device_token);
    expect(text(await get(s, "/one"))).toMatchObject({ ok: true });

    await h.kill();
    // A request written to a pooled socket the hub closed a moment ago fails with a reset, which counts as "may have
    // reached the hub" (outcome_unknown, tested below). Here the PC has noticed the close first, as it does when the
    // hub went away earlier than the very instant of the call.
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    const env = text(await get(s, "/two"));
    expect(env).toMatchObject({ ok: false, cause: "unreachable", retry_in_s: 30 });
    expect(env.error).toMatch(/^hub unreachable \(ECONNREFUSED /);
    expect(Date.now() - started).toBeLessThan(5_000);
    // Never reached the hub: the one case another answerer (standalone mode) may run it again.
    expect(s.undelivered.map((u) => u.reason)).toEqual(["unreachable"]);
    expect(s.downs).toHaveLength(1);
    expect(s.downs[0]).toMatch(/^ECONNREFUSED /);
    expect(s.relay.state).toBe("down");
  });

  it("an elicitation from the hub reaches the client, and its answer goes back", async () => {
    const h = await hub({ core: TRADING });
    const pc = h.pair();
    const s = await shim(h, pc.device_token, { elicitation: true });
    const asked: string[] = [];
    s.client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req.params.message);
      return { action: "accept", content: { decision: "approve" } };
    });
    const r = await s.client.callTool({ name: "send", arguments: ORDER }, CallToolResultSchema);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Approve this trade? BUY 1 BTCUSDT");
    expect(text(r)).toMatchObject({ ok: true, effect: "trade" });
    expect(h.core.approvals.recent(1)[0]).toMatchObject({ status: "executed", decided: { by: "chat", decision: "approve" }, session: { route: "attached" } });
  });

  it("a call whose answer is lost when the hub stops mid-call is answered with outcome_unknown, not left waiting", async () => {
    const h = await hub({ core: TRADING });
    const pc = h.pair();
    const s = await shim(h, pc.device_token, { elicitation: true });
    let restarted!: Promise<void>;
    s.client.setRequestHandler(ElicitRequestSchema, async () => {
      restarted = h.restartMcp();   // the hub goes away while it waits for this answer
      await restarted;
      return { action: "accept", content: { decision: "approve" } };
    });
    const env = text(await s.client.callTool({ name: "send", arguments: ORDER }, CallToolResultSchema));
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(env.error).toContain("the outcome is unknown");
    expect(s.undelivered.map((u) => u.reason)).toEqual(["lost"]);
    await restarted;
    expect(h.core.requests.filter((r) => r.url.hostname === "live.broker.test")).toHaveLength(0);
  });
});

describe("relay: a read whose answer was lost", () => {
  /** The answer streams of the first `cut` tool calls end without the answer, as when another program takes the link. */
  function cutting(cut: number, calls: string[]): typeof fetch {
    return async (input, init) => {
      const res = await fetch(input, init);
      if (init?.method !== "POST" || typeof init.body !== "string" || !init.body.includes('"tools/call"')) return res;
      calls.push(init.body);
      if (calls.length > cut) return res;
      await res.text();   // it ran; its answer goes no further
      return new Response(new ReadableStream({ start: (c) => c.error(Object.assign(new Error("aborted"), { code: "ECONNRESET" })) }), { status: res.status, headers: res.headers });
    };
  }

  it("is asked for again once, when the hub's list says that the tool only reads", async () => {
    const h = await hub(), calls: string[] = [];
    const s = await shim(h, h.pair().device_token, { relay: { fetch: cutting(1, calls) } });
    await s.client.listTools();
    expect(text(await get(s, "/hello"))).toMatchObject({ ok: true });
    expect([calls.length, s.undelivered.length]).toEqual([2, 0]);
  });

  it("lost twice is told, with the way to call again", async () => {
    const h = await hub(), calls: string[] = [];
    const s = await shim(h, h.pair().device_token, { relay: { fetch: cutting(9, calls) } });
    await s.client.listTools();
    const env = text(await get(s, "/hello"));
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown", next_steps: ["This call only reads: call it again the same way."] });
    expect(calls).toHaveLength(2);
  });

  it("a call that may change something is never sent again", async () => {
    const h = await hub(), calls: string[] = [];
    const s = await shim(h, h.pair().device_token, { relay: { fetch: cutting(1, calls) } });
    await s.client.listTools();
    const env = text(await s.client.callTool({ name: "send", arguments: { connector: "echo2", path: "/hello", method: "POST" } }, CallToolResultSchema));
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(calls).toHaveLength(1);
  });
});

describe("relay: what a failed attempt may have done", () => {
  /** A link reset on every tools/call POST (the request may have reached the hub); other requests pass. */
  function resetting(bodies: string[]): typeof fetch {
    return async (input, init) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"tools/call"')) {
        bodies.push(init.body);
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
      }
      return fetch(input, init);
    };
  }

  it("an attempt that may have reached the hub, then down: outcome_unknown (maybe_ran), never 'unreachable'; the retry carried the resent mark", async () => {
    const h = await hub();
    const pc = h.pair();
    const bodies: string[] = [];
    const s = await shim(h, pc.device_token, { relay: { fetch: resetting(bodies), retryPauseMs: 10 } });
    const env = text(await s.client.callTool({ name: "send", arguments: { connector: "echo2", method: "POST", path: "/x" } }, CallToolResultSchema));
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(env.error).toContain("it may have run on the hub");
    expect(env.next_steps).toEqual(expect.arrayContaining([expect.stringContaining("audit_query")]));
    expect(s.undelivered).toHaveLength(1);
    expect(s.undelivered[0]).toMatchObject({ reason: "maybe_ran", cause: expect.stringMatching(/^ECONNRESET/) });
    expect(s.downs).toHaveLength(1);
    expect(s.relay.state).toBe("down");
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0]!).params._meta?.[RESENT_META]).toBeUndefined();
    expect(JSON.parse(bodies[1]!).params._meta[RESENT_META]).toBe(true);
  });

  it("a request that is not a tool call (initialize, tools/list) and may have reached the hub is safe to repeat: undelivered as unreachable, so this PC may answer it", async () => {
    const h = await hub();
    const pc = h.pair();
    // The hub never answers the initialize (a daemon just started, its hub slow to answer): the wait times out.
    const hanging: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"initialize"')) {
        return new Promise<Response>((_r, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      }
      return fetch(input, init);
    };
    await expect(shim(h, pc.device_token, { relay: { fetch: hanging, connectTimeoutMs: 50, retryPauseMs: 10 } })).rejects.toThrow();
    const u = undeliveredSeen.at(-1)!;
    expect(u.request.method).toBe("initialize");
    expect(u.reason).toBe("unreachable");
  });

  it("onUndelivered may answer the request itself; the relay then does not", async () => {
    const h = await hub();
    const pc = h.pair();
    await h.kill();
    const delivered: JSONRPCMessage[] = [];
    const seen: Undelivered[] = [];
    const relay = startRelay({
      hubBase: h.base, token: () => pc.device_token, deliverToShim: (m) => delivered.push(m), onDown: () => {}, retryPauseMs: 10,
      onUndelivered: (u) => { seen.push(u); return true; },
    });
    cleanup.push(() => relay.close());
    await relay.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "x", version: "0" } } });
    expect(seen).toMatchObject([{ reason: "unreachable", request: { id: 1, method: "initialize" } }]);
    expect(delivered).toEqual([]);
  });

  it("a non-tools/call request that cannot be delivered gets a JSON-RPC error", async () => {
    const h = await hub();
    const pc = h.pair();
    await h.kill();
    const delivered: JSONRPCMessage[] = [];
    const relay = startRelay({ hubBase: h.base, token: () => pc.device_token, deliverToShim: (m) => delivered.push(m), onDown: () => {}, retryPauseMs: 10 });
    cleanup.push(() => relay.close());
    await relay.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(delivered).toMatchObject([{ id: 1, error: { code: -32000, message: expect.stringMatching(/^hub unreachable \(ECONNREFUSED/) } }]);
  });

  it("a hub tool that takes longer than the connect timeout does not count as a failure (headers go out first)", async () => {
    const slow = fakeFetch();
    const h = await hub({ core: { fetch: async (url, init) => { await new Promise((r) => setTimeout(r, 300)); return slow.fetch(url, init); } } });
    const pc = h.pair();
    const s = await shim(h, pc.device_token, { relay: { connectTimeoutMs: 200 } });
    expect(text(await get(s, "/slow"))).toMatchObject({ ok: true });
    expect(slow.requests.map((r) => r.url.pathname)).toEqual(["/slow"]);
    expect(s.relay.state).toBe("up");
    expect(s.downs).toEqual([]);
    expect(s.undelivered).toEqual([]);
  });
});

describe("relay: behind a tunnel or proxy (HTTP answers from a gateway)", () => {
  const PAGE = `<!DOCTYPE html><html><head><title>Origin down</title><style>body{color:red}</style></head><body><h1>Error 1033</h1><p>${"Argo Tunnel error. ".repeat(40)}</p></body></html>`;
  /** A gateway in front of the hub: it passes requests on, or answers `status` itself while the hub is "down". */
  function gateway(): { fetch: typeof fetch; status?: number; body?: string; posts: string[] } {
    const g: { fetch: typeof fetch; status?: number; body?: string; posts: string[] } = {
      posts: [],
      fetch: async (input, init) => {
        if (g.status !== undefined) {
          if (init?.method === "POST" && typeof init.body === "string") g.posts.push(init.body);
          return new Response(g.body ?? PAGE, { status: g.status, headers: { "content-type": g.body?.startsWith("{") ? "application/json" : "text/html" } });
        }
        return fetch(input, init);
      },
    };
    return g;
  }

  for (const status of [503, 521, 523, 530]) {
    it(`HTTP ${status} from the gateway counts as a connection failure: down after two, unreachable (safe to answer elsewhere), a short cause`, async () => {
      const h = await hub();
      const pc = h.pair();
      const g = gateway();
      const s = await shim(h, pc.device_token, { relay: { fetch: g.fetch, retryPauseMs: 10 } });
      expect(text(await get(s, "/one"))).toMatchObject({ ok: true });
      g.status = status;
      const env = text(await get(s, "/two"));
      expect(env).toMatchObject({ ok: false, cause: "unreachable", retry_in_s: 30 });
      expect(s.undelivered.map((u) => u.reason)).toEqual(["unreachable"]);
      expect(s.downs).toHaveLength(1);
      expect(s.relay.state).toBe("down");
      const cause = s.undelivered[0]!.cause;
      expect(cause).toMatch(new RegExp(`^HTTP ${status} from ${h.base.replace(/\./g, "\\.")}: Origin down Error 1033 Argo Tunnel error`));
      expect(cause).not.toMatch(/[<>]|color:red|Streamable HTTP error/);
      expect(cause.length).toBeLessThanOrEqual(260);
      expect(g.posts).toHaveLength(2);   // tried twice, never marked resent: it never reached the hub
      expect(JSON.parse(g.posts[1]!).params._meta?.[RESENT_META]).toBeUndefined();
      expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/one"]);
    });
  }

  it("HTTP 502 may have been sent (the proxy lost the hub after forwarding): the retry is marked resent, then outcome_unknown", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = gateway();
    const s = await shim(h, pc.device_token, { relay: { fetch: g.fetch, retryPauseMs: 10 } });
    expect(text(await get(s, "/one"))).toMatchObject({ ok: true });
    g.status = 502;
    const env = text(await s.client.callTool({ name: "send", arguments: { connector: "echo2", method: "POST", path: "/x" } }, CallToolResultSchema));
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(s.undelivered.map((u) => u.reason)).toEqual(["maybe_ran"]);
    expect(g.posts).toHaveLength(2);
    expect(JSON.parse(g.posts[0]!).params._meta?.[RESENT_META]).toBeUndefined();
    expect(JSON.parse(g.posts[1]!).params._meta[RESENT_META]).toBe(true);
  });

  it("HTTP 502 then success: the retry carries the resent mark", async () => {
    const h = await hub();
    const pc = h.pair();
    const seen: string[] = [];
    let n = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (init?.method === "POST" && typeof init.body === "string" && init.body.includes('"tools/call"')) {
        seen.push(init.body);
        if (n++ === 0) return new Response("bad gateway", { status: 502 });
      }
      return fetch(input, init);
    };
    const s = await shim(h, pc.device_token, { relay: { fetch: flaky, retryPauseMs: 10 } });
    expect(text(await get(s, "/one"))).toMatchObject({ ok: true });
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[0]!).params._meta?.[RESENT_META]).toBeUndefined();
    expect(JSON.parse(seen[1]!).params._meta[RESENT_META]).toBe(true);
  });

  it("the hub's own 503 (stopping) shows its error text", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = gateway();
    const s = await shim(h, pc.device_token, { relay: { fetch: g.fetch, retryPauseMs: 10 } });
    g.status = 503;
    g.body = JSON.stringify({ ok: false, error: `${BRAND.product} is stopping; try again in a moment.` });
    expect(text(await get(s, "/x"))).toMatchObject({ ok: false, cause: "unreachable" });
    expect(s.undelivered[0]!.cause).toBe(`HTTP 503 from ${h.base}: ${BRAND.product} is stopping; try again in a moment.`);
  });

  it("HTTP 504 from the gateway may have reached the hub: the retry is marked resent, then outcome_unknown (never run elsewhere)", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = gateway();
    const s = await shim(h, pc.device_token, { relay: { fetch: g.fetch, retryPauseMs: 10 } });
    expect(text(await get(s, "/one"))).toMatchObject({ ok: true });
    g.status = 504;
    const env = text(await s.client.callTool({ name: "send", arguments: { connector: "echo2", method: "POST", path: "/x" } }, CallToolResultSchema));
    expect(env).toMatchObject({ ok: false, cause: "outcome_unknown" });
    expect(s.undelivered.map((u) => u.reason)).toEqual(["maybe_ran"]);
    expect(s.downs).toHaveLength(1);
    expect(JSON.parse(g.posts[1]!).params._meta[RESENT_META]).toBe(true);
  });

  it("HTTP 401 (the hub revoked this PC): down at once, one attempt, a cause that says to attach again", async () => {
    const h = await hub();
    const pc = h.pair();
    const s = await shim(h, pc.device_token, { relay: { retryPauseMs: 10 } });
    expect(text(await get(s, "/one"))).toMatchObject({ ok: true });
    h.nodes.revoke(pc.node_id);
    const env = text(await get(s, "/two"));
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    expect(env.error).toBe(`hub unreachable (the hub no longer accepts this PC (HTTP 401); run \`${BRAND.cli} attach ${h.base}\` again)`);
    expect(env.next_steps).toEqual(expect.arrayContaining([expect.stringContaining(`${BRAND.cli} attach ${h.base}`)]));
    expect(s.undelivered).toMatchObject([{ reason: "unreachable", final: true }]);
    expect(s.downs).toEqual([`the hub no longer accepts this PC (HTTP 401); run \`${BRAND.cli} attach ${h.base}\` again`]);
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/one"]);
  });

  it("another HTTP error (400) is a refusal by the hub: not a connection failure, a short cause, a next step", async () => {
    const h = await hub();
    const pc = h.pair();
    const g = gateway();
    const s = await shim(h, pc.device_token, { relay: { fetch: g.fetch, retryPauseMs: 10 } });
    g.status = 400;
    const env = text(await get(s, "/x"));
    expect(env).toMatchObject({ ok: false, cause: "unreachable" });
    expect(env.error).toMatch(/^The hub refused the request: HTTP 400: Origin down/);
    expect(String(env.error).length).toBeLessThan(300);
    expect(env.next_steps).toEqual([expect.stringContaining("hub status")]);
    expect(s.relay.state).toBe("up");
    expect(s.undelivered.map((u) => u.reason)).toEqual(["refused"]);
  });
});

describe("attached PC daemon", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Line = any;

  interface LineClient { send(o: unknown): void; next(): Promise<Line>; until(pred: (l: Line) => boolean): Promise<Line> }

  async function pcDaemon(h: NodeHub, token: string, readPaths: string[] = []): Promise<{ core: Core; lifecycle: Lifecycle; open(): Promise<LineClient> }> {
    const core = await testCore();
    cleanup.push(() => core.close());
    const lifecycle = new Lifecycle({ idleMs: () => 60_000, alwaysOn: () => true, onIdle: () => {} });
    const sockets = new Set<Socket>();
    const server: Server = createServer((sock) => {
      sockets.add(sock);
      handleConnection(sock, {
        token: "good", core, toolset: new Toolset(core), lifecycle, onStop: () => {},
        daemon: { pid: 1, version: VERSION, started: 0, sessions: () => [] },
        hub: () => ({ base: h.base, token: () => token, onReadPath: (p) => readPaths.push(p) }),
      });
    });
    const addr = pipeAddress(core.paths);
    await new Promise<void>((r) => server.listen(addr, () => r()));
    cleanup.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>((r) => server.close(() => r())); });
    return {
      core, lifecycle,
      open: () => new Promise((resolve, reject) => {
        const sock = createConnection(addr);
        const lines: Line[] = [];
        const waiters: Array<(l: Line) => void> = [];
        let buf = "";
        sock.setEncoding("utf8");
        sock.on("data", (c: string) => {
          buf += c;
          let i: number;
          while ((i = buf.indexOf("\n")) >= 0) {
            const l = JSON.parse(buf.slice(0, i));
            buf = buf.slice(i + 1);
            const w = waiters.shift();
            if (w) w(l); else lines.push(l);
          }
        });
        sock.on("error", () => {});
        sock.once("error", reject);
        const next = (): Promise<Line> => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiters.push(r)));
        sock.once("connect", () => resolve({
          send: (o) => sock.write(`${JSON.stringify(o)}\n`),
          next,
          async until(pred) { for (;;) { const l = await next(); if (pred(l)) return l; } },
        }));
      }),
    };
  }

  it("relays a shim connection to the hub; a resent write keeps its mark there and is not run again", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const d = await pcDaemon(h, pc.device_token);
    const c = await d.open();
    c.send({ [BRAND.formatKey]: "hello", token: "good", shimVersion: VERSION, protocol: PROTOCOL, route: "local", node: process.version, execPath: process.execPath });
    expect(await c.next()).toMatchObject({ [BRAND.formatKey]: "welcome", compatible: true });
    c.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "Claude Code", version: "1" } } });
    const init: JSONRPCMessage & Line = await c.next();
    expect(init.result.serverInfo.name).toBe(BRAND.serverName);
    c.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { connector: "echo2", path: "/hello" } } });
    const read: Line = await c.next();
    expect(read.id).toBe(2);
    expect(JSON.parse(read.result.content[0].text)).toMatchObject({ ok: true });
    expect(h.core.requests.map((r) => r.url.pathname)).toEqual(["/hello"]);   // answered by the hub, not this PC
    expect(await d.core.audit.query({})).toEqual([]);
    expect([...h.sessions][0]!.info.client).toBe("Claude Code via Desk PC");

    c.send({ [BRAND.formatKey]: "resent", message: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "send", arguments: { connector: "echo2", method: "POST", path: "/x" } } } });
    const again: Line = await c.next();
    expect(again.id).toBe(3);
    expect(JSON.stringify(again)).toContain("outcome_unknown");
    expect(h.core.requests).toHaveLength(1);
  });

  it("a relayed connector_add(path) names that path for read_file (the only paths the PC reads for the hub)", async () => {
    const h = await hub();
    const pc = h.pair();
    const paths: string[] = [];
    const d = await pcDaemon(h, pc.device_token, paths);
    const c = await d.open();
    c.send({ [BRAND.formatKey]: "hello", token: "good", shimVersion: VERSION, protocol: PROTOCOL, route: "local", node: process.version, execPath: process.execPath });
    await c.next();
    c.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "Claude Code", version: "1" } } });
    await c.until((l) => l.id === 1);
    c.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    c.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { connector: "echo2", path: "/hello" } } });
    await c.until((l) => l.id === 2);
    c.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "connector_add", arguments: { id: "mine", path: "/defs/mine.yaml" } } });
    await c.until((l) => l.id === 3);
    expect(paths).toEqual(["/defs/mine.yaml"]);
  });

  it("a cancelled relayed call stops counting as work in flight, and so does an earlier call whose id is used again", async () => {
    const h = await hub({ core: TRADING });
    const pc = h.pair();
    const d = await pcDaemon(h, pc.device_token);
    const c = await d.open();
    c.send({ [BRAND.formatKey]: "hello", token: "good", shimVersion: VERSION, protocol: PROTOCOL, route: "local", node: process.version, execPath: process.execPath });
    await c.next();
    c.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { elicitation: { form: {} } }, clientInfo: { name: "Claude Code", version: "1" } } });
    await c.until((l) => l.id === 1);
    c.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    // The trade waits for the in-chat answer, which never comes: the call is cancelled instead.
    c.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "send", arguments: ORDER } });
    await c.until((l) => l.method === "elicitation/create");
    expect(d.lifecycle.inflight()).toBe(1);
    c.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 5, reason: "the user stopped it" } });
    await waitFor(() => d.lifecycle.inflight() === 0);
    // The relay forgot it too: when its answer stream ends (the hub restarts), no "lost" answer is made up for it.
    await h.restartMcp();
    await new Promise((r) => setTimeout(r, 400));
    c.send({ jsonrpc: "2.0", id: 9, method: "tools/list" });
    expect((await c.until((l) => l.id === 9 || l.id === 5)).id).toBe(9);

    // Id 8 waits the same way; a new call with id 8 ends the earlier wait, and its own answer ends its wait.
    c.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "send", arguments: ORDER } });
    await c.until((l) => l.method === "elicitation/create");
    c.send({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "get", arguments: { connector: "echo2", path: "/quick" } } });
    await waitFor(() => d.lifecycle.inflight() === 0);

    // On the hub both trades still wait for an answer; end the second wait too and let the hub write both records,
    // so no audit write lands after the test's home folder is removed.
    await h.restartMcp();
    await waitFor(async () => (await h.core.audit.query({ limit: 10 })).filter((r) => r.connector === "broker").length >= 2);
  });
});
