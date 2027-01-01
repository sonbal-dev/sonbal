// /node/mcp (design 6.5): an attached PC's relayed client sessions on the hub. Device tokens only (OAuth tokens are for
// /mcp, and /mcp takes no device token), route "attached", the PC as the session's owner, the client named
// "<client> via <PC name>", and the PC's last request time kept for picking the PC a person used last.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, LATEST_PROTOCOL_VERSION, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { nodeHub, type NodeHub } from "../helpers/node-hub.js";

const hubs: NodeHub[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.close();
});
async function hub(): Promise<NodeHub> {
  const h = await nodeHub();
  hubs.push(h);
  return h;
}

async function connect(h: NodeHub, token: string, path = "/node/mcp", name = "Claude Desktop"): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(path, h.base), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name, version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}

const raw = (h: NodeHub, path: string, token: string, body: unknown, sessionId?: string): Promise<Response> => fetch(new URL(path, h.base), {
  method: "POST",
  headers: {
    authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
    ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": LATEST_PROTOCOL_VERSION } : {}),
  },
  body: JSON.stringify(body),
});
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "raw", version: "0" } } };

describe("/node/mcp", () => {
  it("serves an attached PC's client: tools/list, tools/call, audit with route attached and the node id", async () => {
    const h = await hub();
    const pc = h.pair("Desk PC");
    const { client, transport } = await connect(h, pc.device_token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(["get", "find", "send"]));
    const r = (await client.callTool({ name: "get", arguments: { connector: "echo2", path: "/hello" } }, CallToolResultSchema)) as CallToolResult;
    expect(JSON.parse((r.content[0] as { text: string }).text)).toMatchObject({ ok: true });

    const rec = (await h.core.audit.query({ connector: "echo2" }))[0]!;
    expect(rec.session).toEqual({ client: "Claude Desktop via Desk PC", id: transport.sessionId, route: "attached", node: pc.node_id });
    const [s] = [...h.sessions];
    expect(s!.info).toMatchObject({ route: "attached", node: pc.node_id, client: "Claude Desktop via Desk PC" });
    // Each POST is the PC's client at work: the time is kept as an ISO string.
    const last = h.nodes.list()[0]!.last_request;
    expect(last).toBe(new Date(h.core.clock.now()).toISOString());
    await expect.poll(() => h.nodes.list()[0]!.programs?.map((p) => p.name)).toEqual(["Claude Desktop"]);   // shown to the owner: it was never approved on its own
    await client.close();
  });

  it("a slow tools/call gets its response headers and first bytes at once, so the PC does not take the hub for gone and send it again", async () => {
    const slow = async (): Promise<Response> => { await new Promise((r) => setTimeout(r, 1500)); return new Response(JSON.stringify({ hello: 1 }), { status: 200, headers: { "content-type": "application/json" } }); };
    const h = await nodeHub({ core: { fetch: slow } });
    hubs.push(h);
    const pc = h.pair("Desk PC");
    const init = await raw(h, "/node/mcp", pc.device_token, initialize);
    const sid = init.headers.get("mcp-session-id")!;
    await init.text();
    await (await raw(h, "/node/mcp", pc.device_token, { jsonrpc: "2.0", method: "notifications/initialized" }, sid)).text();
    const t0 = Date.now();
    const res = await raw(h, "/node/mcp", pc.device_token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get", arguments: { connector: "echo2", path: "/slow" } } }, sid);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // The first bytes come at once too: a proxy in front of the hub (a tunnel) may hold the headers until the body starts.
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(Date.now() - t0).toBeLessThan(1000);
    let body = new TextDecoder().decode(first.value);
    for (let r = await reader.read(); !r.done; r = await reader.read()) body += new TextDecoder().decode(r.value);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1400);
    expect(body).toContain('\\"ok\\":true');
  });

  it("refuses an OAuth access token, which is valid only on /mcp; /mcp refuses a device token", async () => {
    const h = await hub();
    const pc = h.pair();
    const access = h.oauthToken();
    const onNode = await raw(h, "/node/mcp", access, initialize);
    expect(onNode.status).toBe(401);
    const onMcp = await raw(h, "/mcp", pc.device_token, initialize);
    expect(onMcp.status).toBe(401);
    expect(onMcp.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(h.sessions.size).toBe(0);
    // Each token works where it belongs.
    expect((await raw(h, "/mcp", access, initialize)).status).toBe(200);
    expect((await raw(h, "/node/mcp", pc.device_token, initialize)).status).toBe(200);
    expect([...h.sessions].map((s) => s.info.route).sort()).toEqual(["attached", "remote"]);
  });

  it("a session belongs to the PC that opened it: another PC's token gets 404; a detached PC's session is closed", async () => {
    const h = await hub();
    const a = h.pair("PC A");
    const b = h.pair("PC B");
    const opened = await raw(h, "/node/mcp", a.device_token, initialize);
    const id = opened.headers.get("mcp-session-id")!;
    await opened.body?.cancel();
    const ping = { jsonrpc: "2.0", id: 2, method: "ping" };
    expect((await raw(h, "/node/mcp", b.device_token, ping, id)).status).toBe(404);
    const own = await raw(h, "/node/mcp", a.device_token, ping, id);
    expect(own.status).toBe(200);
    await own.body?.cancel();

    // Detaching PC A: its token stops working, and the next sweep (one runs at every new session) closes its session.
    h.nodes.revoke(a.node_id);
    expect((await raw(h, "/node/mcp", a.device_token, ping, id)).status).toBe(401);
    const other = await raw(h, "/node/mcp", b.device_token, initialize);
    await other.body?.cancel();
    expect([...h.sessions].map((s) => s.info.node)).toEqual([b.node_id]);
  });

  it("takes no Origin rule (a PC sends none) and keeps the 4 MB body limit", async () => {
    const h = await hub();
    const pc = h.pair();
    const withOrigin = await fetch(new URL("/node/mcp", h.base), {
      method: "POST",
      headers: { authorization: `Bearer ${pc.device_token}`, origin: "https://other.example.test", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(initialize),
    });
    expect(withOrigin.status).toBe(200);
    await withOrigin.body?.cancel();
    const big = await raw(h, "/node/mcp", pc.device_token, { ...initialize, pad: "x".repeat(4 * 1024 * 1024) });
    expect(big.status).toBe(413);
  });
});
