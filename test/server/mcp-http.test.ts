// The remote MCP endpoint /mcp (design 6.2): OAuth bearer tokens issued by the hub's own store, one Streamable HTTP
// transport per MCP session, sessions bound to the grant that opened them, the body, session and idle limits, and the
// in-chat trade question for remote clients that declare form elicitation (design 2 decision 20).
// Loopback HTTP and a fake fetch only: nothing here reaches a real host.
import { Agent, request, type IncomingHttpHeaders, type Server } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ElicitRequestSchema, LATEST_PROTOCOL_VERSION, type CallToolResult, type ElicitRequest } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import type { ConnectorModule } from "../../src/connectors/api.js";
import { startHttp } from "../../src/daemon/http.js";
import type { Session } from "../../src/mcp/session.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { createRemoteMcp, MCP_BODY_MAX, MCP_IDLE_MS, MCP_SESSION_MAX } from "../../src/server/mcp-http.js";
import { OAuthStore } from "../../src/server/oauth/store.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { ECHO2, testCore, type TestCoreOptions } from "../helpers/test-core.js";

const PUBLIC = "https://sonbal.example.com";
const METADATA = `${PUBLIC}/.well-known/oauth-protected-resource/mcp`;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const BROKER_DEF = `sonbal: 1
id: broker
kind: http
title: Broker
hosts: { live: https://live.broker.test }
money: true
`;
const broker: ConnectorModule = {
  prepare: async (req) => ({
    method: req.method, host: "live", path: req.path, query: [], headers: { "content-type": "application/json" },
    body: JSON.stringify(req.body ?? {}), shown: { symbol: "BTCUSDT" }, meta: {},
  }),
  describeTrade: async () => ({ kind: "order", summary: "BUY 1 BTCUSDT", amount: { currency: "USDT", value: 100 } }),
};
const ORDER = { connector: "broker", method: "POST", path: "/v1/order", body: { symbol: "BTCUSDT", side: "BUY", qty: 1 } };

type Res = { status: number; headers: IncomingHttpHeaders; body: string };
type Core = Awaited<ReturnType<typeof testCore>>;

interface Hub {
  core: Core; clock: ReturnType<typeof fakeClock>; store: OAuthStore; sessions: Set<Session>; url: string; port: number;
  opened: string[]; tracked: number;
  /** Runs the idle sweep the endpoint scheduled (the test drives time). */
  sweep(): void;
  /** A new token pair for a newly registered client (a new grant). */
  token(name?: string, scope?: string): { access: string; client_id: string };
  raw(method: string, o?: { headers?: Record<string, string>; body?: string | Buffer; chunks?: Buffer[] }): Promise<Res>;
  /** A raw initialize; the session id and the answer. */
  init(token: string, headers?: Record<string, string>): Promise<{ id: string; res: Res }>;
  restart(): Promise<void>;
  close(): Promise<void>;
}

const hubs: Hub[] = [];
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.close();
});

async function hub(o: { core?: TestCoreOptions; publicUrl?: string; store?: false } = {}): Promise<Hub> {
  const clock = fakeClock();
  const core = await testCore({ clock, user: { "echo2.yaml": ECHO2 }, ...o.core });
  const toolset = new Toolset(core);
  registerCoreTools(toolset, core,
    { secretUrl: () => `${PUBLIC}/?t=keys`, open: async () => true, adminUrl: () => `${PUBLIC}/?t=admin`, approvalUrl: () => `${PUBLIC}/?t=approvals` },
    { pid: 1, version: VERSION, started: 0, sessions: () => [] });
  const opened: string[] = [];
  core.approvalUi = { url: (id) => `${PUBLIC}/approvals#${id}`, open: vi.fn(async (id: string) => { opened.push(id); return true; }) };
  const store = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 3600, refresh_days: 30 });
  const owner = new OwnerAccount(core.paths, clock, core.log);
  const sessions = new Set<Session>();
  const base = o.publicUrl === "" ? undefined : PUBLIC;
  let sweeps: Array<() => void> = [];
  let tracked = 0;
  let remote: ReturnType<typeof createRemoteMcp> | undefined;
  let server: Server | undefined;
  let port = 0;
  const start = async (): Promise<void> => {
    sweeps = [];
    remote = o.store === false ? undefined : createRemoteMcp({
      core, toolset, store, base: () => base, sessions,
      track: (p) => { tracked++; return p; },
      every: (fn) => { sweeps.push(fn); return () => { sweeps = sweeps.filter((f) => f !== fn); }; },
    });
    const admin = createAdmin(core, toolset, {
      port: () => port,
      server: {
        publicBase: base, lanHosts: [], owner,
        oauth: o.store === false ? { unavailable: "the hub's vault is locked; the owner must unlock it on the hub", fetch: async () => { throw new Error("no fetch"); } }
          : { store, fetch: async () => { throw new Error("no fetch"); } },
        ...(remote ? { mcp: remote } : {}),
      },
    });
    const started = await startHttp({ host: "127.0.0.1", port, fallbackToFreePort: false }, admin.handler);
    server = started.server;
    port = started.port;
  };
  const stop = async (): Promise<void> => {
    await remote?.closeAll();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((r) => server!.close(() => r()));
    }
  };
  await start();

  // Each request on its own keep-alive connection (as real clients send): a 413 then arrives while the body is still
  // being written, and the server reads the rest away instead of closing under it.
  const raw: Hub["raw"] = (method, r = {}) => new Promise((resolve, reject) => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const q = request({ host: "127.0.0.1", port, method, path: "/mcp", agent, headers: { host: `127.0.0.1:${port}`, ...r.headers } }, (res) => {
      let out = ""; res.setEncoding("utf8"); res.on("data", (c) => { out += c; });
      res.on("end", () => { agent.destroy(); resolve({ status: res.statusCode!, headers: res.headers, body: out }); });
    });
    q.on("error", (e) => { agent.destroy(); reject(e); });
    if (r.chunks) {
      const write = (i: number): void => {
        if (i >= r.chunks!.length) { q.end(); return; }
        if (q.destroyed) return;
        q.write(r.chunks![i], () => write(i + 1));
      };
      write(0);
    } else q.end(r.body);
  });
  const init: Hub["init"] = async (token, headers = {}) => {
    const res = await raw("POST", {
      headers: {
        authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "raw", version: "0" } },
      }),
    });
    return { id: String(res.headers["mcp-session-id"] ?? ""), res };
  };
  const h: Hub = {
    core, clock, store, sessions, opened,
    get url() { return `http://127.0.0.1:${port}/mcp`; },
    get port() { return port; },
    get tracked() { return tracked; },
    sweep: () => { for (const f of [...sweeps]) f(); },
    token(name = "Claude", scope = "sonbal") {
      const c = store.registerClient({ client_name: name, redirect_uris: [CALLBACK], kind: "dcr" });
      return { access: store.issue(c.client_id, scope).access_token, client_id: c.client_id };
    },
    raw, init,
    restart: async () => { await stop(); await start(); },
    close: async () => { await stop(); await core.close(); },
  };
  hubs.push(h);
  return h;
}

/** A raw request on an open session. */
function onSession(h: Hub, token: string, id: string, body: unknown, method = "POST"): Promise<Res> {
  return h.raw(method, {
    headers: {
      authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-session-id": id, "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}
const ping = (h: Hub, token: string, id: string): Promise<Res> => onSession(h, token, id, { jsonrpc: "2.0", id: 7, method: "ping" });

async function sdkClient(h: Hub, token: string, o: { elicitation?: boolean; name?: string } = {}): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(h.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: o.name ?? "test-client", version: "0.0.0" }, { capabilities: o.elicitation ? { elicitation: { form: {} } } : {} });
  await client.connect(transport);
  return { client, transport };
}
const callText = async (client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const r = (await client.callTool({ name, arguments: args }, CallToolResultSchema)) as CallToolResult;
  const first = r.content[0];
  if (!first || first.type !== "text") throw new Error("no text");
  return JSON.parse(first.text) as Record<string, unknown>;
};

describe("remote MCP endpoint: bearer tokens", () => {
  it("no token -> 401 with the resource_metadata header; a wrong token adds error=invalid_token", async () => {
    const h = await hub();
    const none = await h.raw("POST", { headers: { "content-type": "application/json" }, body: "{}" });
    expect(none.status).toBe(401);
    expect(none.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${METADATA}"`);

    const wrong = await h.init("x".repeat(43));
    expect(wrong.res.status).toBe(401);
    expect(wrong.res.headers["www-authenticate"]).toMatch(new RegExp(`^Bearer resource_metadata="${METADATA}", error="invalid_token"`));
    expect(JSON.parse(wrong.res.body)).toMatchObject({ error: "invalid_token" });

    // Not a bearer token at all (another scheme) counts as no token.
    const basic = await h.raw("GET", { headers: { authorization: "Basic YTpi" } });
    expect(basic.status).toBe(401);
    expect(basic.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${METADATA}"`);

    // An expired token is invalid_token too; nothing reached the MCP layer.
    const t = h.token();
    h.clock.advance(3601_000);
    const expired = await h.init(t.access);
    expect(expired.res.status).toBe(401);
    expect(expired.res.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect(h.sessions.size).toBe(0);
  });

  it("a token without the sonbal scope -> 403 insufficient_scope", async () => {
    const h = await hub();
    const t = h.token("Claude", "offline_access");
    const r = await h.init(t.access);
    expect(r.res.status).toBe(403);
    expect(r.res.headers["www-authenticate"]).toBe(`Bearer resource_metadata="${METADATA}", error="insufficient_scope", scope="sonbal"`);
    expect(h.sessions.size).toBe(0);
  });

  it("with a token: initialize, tools/list, a read tool call; the audit record names the OAuth client", async () => {
    const h = await hub();
    const t = h.token("Claude");
    const { client, transport } = await sdkClient(h, t.access);
    expect(transport.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    const tools = await client.listTools();
    expect(tools.tools.map((x) => x.name)).toEqual(expect.arrayContaining(["get", "find", "send"]));
    const env = await callText(client, "get", { connector: "echo2", path: "/hello" });
    expect(env).toMatchObject({ ok: true });
    expect(h.core.requests.map((r) => r.url.href)).toEqual(["https://echo2.test/hello"]);

    const rec = (await h.core.audit.query({ connector: "echo2" }))[0]!;
    // The name the owner approved, not the name the MCP client announces in initialize.
    expect(rec.session).toEqual({ client: `Claude (${t.client_id})`, id: transport.sessionId, route: "remote" });
    const [s] = [...h.sessions];
    expect(s!.info).toMatchObject({ id: transport.sessionId, client: `Claude (${t.client_id})`, route: "remote" });
    expect(h.tracked).toBeGreaterThan(0);

    // DELETE ends the session (SDK behaviour) and the bookkeeping drops it.
    const id = transport.sessionId!;
    await transport.terminateSession();
    expect(h.sessions.size).toBe(0);
    expect((await ping(h, t.access, id)).status).toBe(404);
    await client.close();
  });

  it("a personal token opens a session like an OAuth token, labelled by its name; disconnecting it gets 401", async () => {
    const h = await hub();
    const { token, grant } = h.store.issuePersonal("Pickle", 30);
    const { client, transport } = await sdkClient(h, token);
    expect(await callText(client, "get", { connector: "echo2", path: "/hello" })).toMatchObject({ ok: true });
    expect([...h.sessions][0]!.info.client).toBe("Pickle (personal)");
    h.store.revokeGrant(grant.id);
    expect((await ping(h, token, transport.sessionId!)).status).toBe(401);
    await client.close();
  });

  it("a scoped personal token over /mcp: allowed get runs, a path outside its scope is token_scope, tools/list is filtered, an edit applies at once", async () => {
    const h = await hub();
    const { token, grant } = h.store.issuePersonal("my-web-app", 30, { allow: ["get echo2 /quotes/", "describe"], per_minute: 100 });
    const { client } = await sdkClient(h, token);
    expect(await callText(client, "get", { connector: "echo2", path: "/quotes/daily" })).toMatchObject({ ok: true });
    expect(await callText(client, "get", { connector: "echo2", path: "/account/balance" })).toMatchObject({ ok: false, cause: "token_scope" });
    expect(await callText(client, "send", { connector: "echo2", path: "/quotes/x", method: "POST" })).toMatchObject({ ok: false, cause: "token_scope" });
    expect((await client.listTools()).tools.map((x) => x.name).sort()).toEqual(["align", "batch", "describe", "get", "sequence", "use"]);
    // A tool that runs others holds each of them to the same scope.
    expect(JSON.stringify(await callText(client, "align", { series: [{ name: "a", tool: "get", args: { connector: "echo2", path: "/account/balance" } }, { name: "b", tool: "get", args: { connector: "echo2", path: "/account/x" } }] }))).toContain("token_scope");
    expect(client.getInstructions()).toContain("get echo2 /quotes/");
    expect(client.getInstructions()).toContain("100 calls a minute");
    h.store.editPersonal(grant.id, { limits: null });
    expect(await callText(client, "get", { connector: "echo2", path: "/account/balance" })).toMatchObject({ ok: true });
    await client.close();
  });

  it("a personal token with a deny list over /mcp: the rest works, a blocked path is refused under a tool too, an edit applies at once", async () => {
    const h = await hub();
    const { token, grant } = h.store.issuePersonal("Pickle", 30, { allow: [], deny: ["get echo2 /account/"] });
    const { client } = await sdkClient(h, token);
    expect(await callText(client, "get", { connector: "echo2", path: "/quotes/daily" })).toMatchObject({ ok: true });
    expect(await callText(client, "get", { connector: "echo2", path: "/x/../account/balance" })).toMatchObject({ ok: false });
    expect(await callText(client, "get", { connector: "echo2", path: "/account/balance" })).toMatchObject({ ok: false, cause: "token_scope" });
    expect(client.getInstructions()).toContain("may not use: get echo2 /account/");
    h.store.editPersonal(grant.id, { limits: { allow: [], deny: ["connector echo2"] } });
    expect(await callText(client, "get", { connector: "echo2", path: "/quotes/daily" })).toMatchObject({ ok: false, cause: "token_scope" });
    h.store.editPersonal(grant.id, { limits: null });
    expect(await callText(client, "get", { connector: "echo2", path: "/account/balance" })).toMatchObject({ ok: true });
    await client.close();
  });

  it("an app that signed in is held to what the owner chose for it, from its next call on", async () => {
    const h = await hub();
    const c = h.store.registerClient({ client_name: "Claude", redirect_uris: [CALLBACK], kind: "dcr" });
    const { client } = await sdkClient(h, h.store.issue(c.client_id, "sonbal", undefined, { allow: [], deny: ["get echo2 /account/"] }).access_token);
    const balance = () => callText(client, "get", { connector: "echo2", path: "/account/balance" });
    expect(await callText(client, "get", { connector: "echo2", path: "/quotes/daily" })).toMatchObject({ ok: true });
    expect(await balance()).toMatchObject({ ok: false, cause: "token_scope", next_steps: [expect.stringContaining("Connections, Edit beside this app")] });
    const id = h.store.grants()[0]!.id;
    h.store.setLimits(id, null);
    expect(await balance()).toMatchObject({ ok: true });
    h.store.setLimits(id, { allow: ["get echo2 /quotes/"] });
    expect(await balance()).toMatchObject({ ok: false, cause: "token_scope" });
    expect((await client.listTools()).tools.map((x) => x.name)).not.toContain("send");
    await client.close();
  });

  it("an unnamed client is labelled by its client_id", async () => {
    const h = await hub();
    const c = h.store.registerClient({ redirect_uris: [CALLBACK], kind: "dcr" });
    const access = h.store.issue(c.client_id, "sonbal").access_token;
    const r = await h.init(access);
    expect(r.res.status).toBe(200);
    expect([...h.sessions][0]!.info.client).toBe(c.client_id);
  });

  it("two clients with the same name are told apart by their client_id; a very long CIMD id is shortened in the middle", async () => {
    const h = await hub();
    const a = h.token("Claude");
    const b = h.token("Claude");
    await h.init(a.access);
    await h.init(b.access);
    expect([...h.sessions].map((s) => s.info.client).sort()).toEqual([`Claude (${a.client_id})`, `Claude (${b.client_id})`].sort());

    const long = `https://app.example.com/${"x".repeat(300)}/client-tail.json`;
    h.store.putCimdClient({ client_id: long, client_name: "Example App", redirect_uris: [CALLBACK], kind: "cimd", created: h.clock.now() });
    await h.init(h.store.issue(long, "sonbal").access_token);
    const label = [...h.sessions].find((s) => s.info.client.startsWith("Example App"))!.info.client;
    const shown = label.slice("Example App (".length, -1);
    expect(shown).toHaveLength(200);
    expect(shown.startsWith("https://app.example.com/xxx")).toBe(true);
    expect(shown.endsWith("/client-tail.json")).toBe(true);
    expect(shown).toContain(String.fromCharCode(0x2026));   // an ellipsis marks the cut
  });

  it("after the endpoint restarts (new createRemoteMcp, same store), the old session id gets 404 and a new initialize with the same token works", async () => {
    const h = await hub();
    const t = h.token();
    const first = await h.init(t.access);
    expect(first.res.status).toBe(200);
    expect(first.res.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(first.res.headers["x-accel-buffering"]).toBe("no");
    expect(String(first.res.headers["cache-control"])).toMatch(/no-cache/);
    expect((await ping(h, t.access, first.id)).status).toBe(200);

    await h.restart();
    expect(h.sessions.size).toBe(0);
    const old = await ping(h, t.access, first.id);
    expect(old.status).toBe(404);
    expect(JSON.parse(old.body)).toMatchObject({ jsonrpc: "2.0", error: { code: -32001 } });

    const { client, transport } = await sdkClient(h, t.access);
    expect(transport.sessionId).not.toBe(first.id);
    expect(await callText(client, "get", { connector: "echo2", path: "/again" })).toMatchObject({ ok: true });
    await client.close();
  });

  it("a session belongs to the grant that opened it: another grant's token gets 404; a revoked grant gets 401 and the session closes", async () => {
    const h = await hub();
    const a = h.token("Claude");
    const b = h.token("Other");
    const s = await h.init(a.access);
    expect((await ping(h, b.access, s.id)).status).toBe(404);
    expect((await ping(h, a.access, s.id)).status).toBe(200);
    expect(h.sessions.size).toBe(1);

    h.store.revoke(a.access);
    const r = await ping(h, a.access, s.id);
    expect(r.status).toBe(401);
    expect(r.headers["www-authenticate"]).toContain('error="invalid_token"');
    expect(h.sessions.size).toBe(0);
  });

  it("a session whose grant was revoked is closed by the sweep even with no further request", async () => {
    const h = await hub();
    const a = h.token();
    await h.init(a.access);
    h.store.revoke(a.access);
    h.sweep();
    await vi.waitFor(() => expect(h.sessions.size).toBe(0));
  });

  it("a refreshed token keeps working on the session it opened (same grant)", async () => {
    const h = await hub();
    const c = h.store.registerClient({ client_name: "Claude", redirect_uris: [CALLBACK], kind: "dcr" });
    const pair = h.store.issue(c.client_id, "sonbal");
    const s = await h.init(pair.access_token);
    const next = h.store.refresh(pair.refresh_token, c.client_id);
    if (next === "invalid_grant") throw new Error("refresh failed");
    expect((await ping(h, next.access_token, s.id)).status).toBe(200);
  });
});

describe("remote MCP endpoint: limits", () => {
  it("413 over 4 MB; 403 for a foreign Origin; the 65th session closes the longest idle", async () => {
    const h = await hub();
    const t = h.token();
    const headers = { authorization: `Bearer ${t.access}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
    expect(MCP_BODY_MAX).toBe(4 * 1024 * 1024);

    // Declared too large: refused before reading.
    const declared = await h.raw("POST", { headers: { ...headers, "content-length": String(MCP_BODY_MAX + 1) }, body: Buffer.alloc(MCP_BODY_MAX + 1, 0x20) });
    expect(declared.status).toBe(413);
    // Streamed (chunked, no length): refused once the cap is passed.
    const chunk = Buffer.alloc(512 * 1024, 0x20);
    const streamed = await h.raw("POST", { headers, chunks: Array.from({ length: 10 }, () => chunk) });
    expect(streamed.status).toBe(413);
    expect(h.sessions.size).toBe(0);

    // A browser page from another site may not talk to /mcp; the hub's own origin, claude.ai and no Origin at all may.
    const foreign = await h.init(t.access, { origin: "https://evil.example.com" });
    expect(foreign.res.status).toBe(403);
    expect((await h.init(t.access, { origin: "null" })).res.status).toBe(403);
    expect((await h.init(t.access, { origin: "http://claude.ai" })).res.status).toBe(403);
    expect((await h.init(t.access, { origin: "https://claude.ai.example.com" })).res.status).toBe(403);
    expect((await h.init(t.access, { origin: PUBLIC })).res.status).toBe(200);
    // claude.ai's backend may send its own Origin (ruling R10).
    expect((await h.init(t.access, { origin: "https://claude.ai" })).res.status).toBe(200);
    expect(h.sessions.size).toBe(2);
    await h.restart();

    expect(MCP_SESSION_MAX).toBe(64);
    const ids: string[] = [];
    for (let i = 0; i < MCP_SESSION_MAX; i++) {
      const r = await h.init(t.access);
      expect(r.res.status).toBe(200);
      ids.push(r.id);
      h.clock.advance(1000);
    }
    // The first session was used just now: the second one is the longest idle.
    expect((await ping(h, t.access, ids[0]!)).status).toBe(200);
    h.clock.advance(1000);
    const extra = await h.init(t.access);
    expect(extra.res.status).toBe(200);
    expect(h.sessions.size).toBe(MCP_SESSION_MAX);
    expect((await ping(h, t.access, ids[1]!)).status).toBe(404);
    expect((await ping(h, t.access, ids[0]!)).status).toBe(200);
    expect((await ping(h, t.access, ids[2]!)).status).toBe(200);
    expect((await ping(h, t.access, extra.id)).status).toBe(200);
  });

  it("at the limit an app that opens many sessions loses its own, not another app's (Pickle opened one every few seconds)", async () => {
    const h = await hub();
    const quiet = h.token();
    const busy = h.token();
    const kept = await h.init(quiet.access);   // the longest idle of all
    h.clock.advance(1000);
    for (let i = 0; i < MCP_SESSION_MAX + 5; i++) {
      expect((await h.init(busy.access)).res.status).toBe(200);
      h.clock.advance(1000);
    }
    expect(h.sessions.size).toBe(MCP_SESSION_MAX);
    expect((await ping(h, quiet.access, kept.id)).status).toBe(200);
  });

  it("a session idle for 30 minutes is closed by the sweep; one used meanwhile stays", async () => {
    const h = await hub();
    const t = h.token();
    const idle = await h.init(t.access);
    const used = await h.init(t.access);
    expect(MCP_IDLE_MS).toBe(30 * 60_000);
    h.clock.advance(MCP_IDLE_MS - 60_000);
    expect((await ping(h, t.access, used.id)).status).toBe(200);
    h.clock.advance(60_001);
    h.sweep();
    await vi.waitFor(() => expect(h.sessions.size).toBe(1));
    expect((await ping(h, t.access, idle.id)).status).toBe(404);
    expect((await ping(h, t.access, used.id)).status).toBe(200);
  });

  it("requests without a session id must be an initialize; unknown methods are refused", async () => {
    const h = await hub();
    const t = h.token();
    const r = await h.raw("POST", {
      headers: { authorization: `Bearer ${t.access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(r.status).toBe(400);
    expect((await h.raw("GET", { headers: { authorization: `Bearer ${t.access}`, accept: "text/event-stream" } })).status).toBe(400);
    expect((await h.raw("PUT", { headers: { authorization: `Bearer ${t.access}` } })).status).toBe(405);
    const bad = await h.raw("POST", { headers: { authorization: `Bearer ${t.access}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{nope" });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body)).toMatchObject({ error: { code: -32700 } });
    expect(h.sessions.size).toBe(0);
  });

  it("closeAll ends every session", async () => {
    const h = await hub();
    const t = h.token();
    await h.init(t.access);
    await h.init(t.access);
    expect(h.sessions.size).toBe(2);
    await h.restart();
    expect(h.sessions.size).toBe(0);
  });

  it("without public_url: 404 asking for it; with the token store unavailable: 503 with the classified reason", async () => {
    const noUrl = await hub({ publicUrl: "" });
    const r = await noUrl.raw("POST", { headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(404);
    expect(r.body).toContain("Set server.public_url first");

    const locked = await hub({ store: false });
    const l = await locked.raw("POST", { headers: { "content-type": "application/json" }, body: "{}" });
    expect(l.status).toBe(503);
    expect(JSON.parse(l.body).error_description).toContain("the hub's vault is locked; the owner must unlock it on the hub");
  });
});

describe("remote MCP endpoint: trade approvals (decision 20)", () => {
  const trading = { builtin: { "broker.yaml": BROKER_DEF }, builtinModules: { broker }, approvalWaitMs: 90_000, config: "timezone: Asia/Seoul\n" };

  it("a remote client that declares form elicitation gets the in-chat trade question; one that does not goes to the admin page", async () => {
    const h = await hub({ core: trading });
    const t = h.token("Claude Code");

    const asking = await sdkClient(h, t.access, { elicitation: true });
    const asked: ElicitRequest[] = [];
    asking.client.setRequestHandler(ElicitRequestSchema, async (req) => {
      asked.push(req);
      return { action: "accept", content: { decision: "approve" } };
    });
    const sent = await callText(asking.client, "send", ORDER);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.params.message).toContain("Approve this trade? BUY 1 BTCUSDT");
    expect(sent).toMatchObject({ ok: true, effect: "trade" });
    expect(h.core.approvals.recent(1)[0]).toMatchObject({ status: "executed", decided: { by: "chat", decision: "approve" }, session: { client: `Claude Code (${t.client_id})`, route: "remote" } });
    expect(h.opened).toEqual([]);
    await asking.client.close();

    const plain = await sdkClient(h, t.access);
    const waiting = await callText(plain.client, "send", ORDER);
    expect(waiting).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
    expect((waiting.approval as { url?: string }).url).toMatch(new RegExp(`^${PUBLIC}/approvals#`));
    expect(h.core.notices.list().filter((n) => n.kind === "approval_pending")).toHaveLength(1);
    // The approval page opens by itself only on the owner's own computer (local sessions).
    expect(h.opened).toEqual([]);
    expect(h.core.requests.filter((r) => r.url.href.startsWith("https://live.broker.test"))).toHaveLength(1);
    await plain.client.close();
  });

  // Through a tunnel that holds the headers until the body starts, an attached PC's standalone stream never opened: it
  // gave up after 5 s, and no tools/list_changed reached it (2026-12-22).
  it("the standalone GET stream starts with a comment at once", async () => {
    const h = await hub();
    const t = h.token("PC");
    const s = await h.raw("POST", {
      headers: { authorization: `Bearer ${t.access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "raw", version: "0" } } }),
    });
    const id = String(s.headers["mcp-session-id"]);
    await onSession(h, t.access, id, { jsonrpc: "2.0", method: "notifications/initialized" });
    const first = await new Promise<string>((resolve, reject) => {
      const q = request({
        host: "127.0.0.1", port: h.port, method: "GET", path: "/mcp",
        headers: { host: `127.0.0.1:${h.port}`, authorization: `Bearer ${t.access}`, accept: "text/event-stream", "mcp-session-id": id, "mcp-protocol-version": LATEST_PROTOCOL_VERSION },
      }, (res) => { res.once("data", (c: Buffer) => { resolve(c.toString("utf8")); q.destroy(); }); });
      q.on("error", reject);
      q.setTimeout(3000, () => reject(new Error("nothing came within 3 s")));
      q.end();
    });
    expect(first).toBe(": open\n\n");
  });

  it("the in-chat question travels on the tool call's own response stream, so a client without a GET stream hears it", async () => {
    const h = await hub({ core: trading });
    const t = h.token("Claude Code");
    const s = await h.raw("POST", {
      headers: { authorization: `Bearer ${t.access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { elicitation: { form: {} } }, clientInfo: { name: "raw", version: "0" } },
      }),
    });
    const id = String(s.headers["mcp-session-id"]);
    expect((await onSession(h, t.access, id, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

    // The tools/call stream: read events as they come; answer the question with a separate POST.
    const events: Array<Record<string, any>> = [];
    const done = new Promise<void>((resolve, reject) => {
      const q = request({
        host: "127.0.0.1", port: h.port, method: "POST", path: "/mcp",
        headers: {
          host: `127.0.0.1:${h.port}`, authorization: `Bearer ${t.access}`, "content-type": "application/json",
          accept: "application/json, text/event-stream", "mcp-session-id": id, "mcp-protocol-version": LATEST_PROTOCOL_VERSION,
        },
      }, (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          buf += c;
          for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
            const data = buf.slice(0, i).split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("");
            buf = buf.slice(i + 2);
            if (!data) continue;
            const m = JSON.parse(data) as Record<string, any>;
            events.push(m);
            if (m.method === "elicitation/create") {
              void onSession(h, t.access, id, { jsonrpc: "2.0", id: m.id, result: { action: "accept", content: { decision: "approve" } } });
            }
          }
        });
        res.on("end", () => resolve());
      });
      q.on("error", reject);
      q.end(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send", arguments: ORDER } }));
    });
    await done;
    expect(events.map((m) => m.method ?? `result ${m.id}`)).toEqual(["elicitation/create", "result 2"]);
    expect(JSON.parse(events[1]!.result.content[0].text)).toMatchObject({ ok: true, effect: "trade" });
  });
});
