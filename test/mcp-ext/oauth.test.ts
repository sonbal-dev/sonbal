// OAuth sign-in for http MCP servers (design 2026-12-18-mcp-oauth), against a local server that is both the MCP
// server and its authorization server: discovery, dynamic registration, PKCE, the callback, renewal and refusal.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";
import type { Core } from "../../src/core/index.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const CALLBACK = "http://127.0.0.1:9/connect/callback";

interface Fake {
  base: string; server: Server; registered: number; challenges: Map<string, string>; valid: Set<string>; issued: number;
  refresh: "ok" | "invalid"; seen: string[]; tokenRequests: URLSearchParams[]; authorize?: URL;
}

const read = (req: IncomingMessage): Promise<string> => new Promise((resolve) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => resolve(b)); });
const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body));
};

async function fakeServer(): Promise<Fake> {
  const f = { registered: 0, challenges: new Map(), valid: new Set(), issued: 0, refresh: "ok", seen: [], tokenRequests: [] } as unknown as Fake;
  f.server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", f.base);
    const body = await read(req);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return send(res, 200, { resource: `${f.base}/mcp`, authorization_servers: [f.base], scopes_supported: ["read"] });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return send(res, 200, {
        issuer: f.base, authorization_endpoint: `${f.base}/authorize`, token_endpoint: `${f.base}/token`, registration_endpoint: `${f.base}/register`,
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
        grant_types_supported: ["authorization_code", "refresh_token"],
      });
    }
    if (url.pathname === "/register") {
      f.registered++;
      return send(res, 201, { ...JSON.parse(body), client_id: `client-${f.registered}` });
    }
    if (url.pathname === "/token") {
      const p = new URLSearchParams(body);
      f.tokenRequests.push(p);
      if (p.get("grant_type") === "authorization_code") {
        const challenge = f.challenges.get(p.get("code") ?? "");
        const verifier = p.get("code_verifier") ?? "";
        if (challenge === undefined || createHash("sha256").update(verifier).digest("base64url") !== challenge) return send(res, 400, { error: "invalid_grant" });
        f.challenges.delete(p.get("code") ?? "");
      } else if (p.get("grant_type") === "refresh_token") {
        if (f.refresh === "invalid" || p.get("refresh_token") !== "refresh-token-abcdefghij") return send(res, 400, { error: "invalid_grant", error_description: "refresh token revoked" });
      } else return send(res, 400, { error: "unsupported_grant_type" });
      f.issued++;
      const access = `access-${f.issued}-abcdefghij`;
      f.valid.add(access);
      return send(res, 200, { access_token: access, token_type: "Bearer", expires_in: 3600, scope: "read", ...(p.get("grant_type") === "authorization_code" ? { refresh_token: "refresh-token-abcdefghij" } : {}) });
    }
    if (url.pathname === "/mcp") {
      const bearer = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      f.seen.push(bearer);
      if (!f.valid.has(bearer)) {
        return send(res, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${f.base}/.well-known/oauth-protected-resource/mcp"` });
      }
      if (req.method !== "POST") { res.writeHead(405); return res.end(); }
      const msg = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      if (msg.method === "initialize") return send(res, 200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
      if (msg.method === "tools/list") return send(res, 200, { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "whoami", description: "who", inputSchema: { type: "object" } }] } });
      if (msg.method === "tools/call") return send(res, 200, { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `you are signed in (${bearer})` }] } });
      return send(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } });
    }
    res.writeHead(404); res.end();
  });
  await new Promise<void>((r) => f.server.listen(0, "127.0.0.1", r));
  f.base = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  return f;
}

/** The provider's page: the user allows, and it hands out a code bound to the PKCE challenge. */
function allow(f: Fake, signIn: string): { state: string; code: string } {
  const u = new URL(signIn);
  f.authorize = u;
  const code = `code-${f.challenges.size + 1}`;
  f.challenges.set(code, u.searchParams.get("code_challenge") ?? "");
  return { state: u.searchParams.get("state") ?? "", code };
}

const open: Array<{ core: Core; f: Fake }> = [];
afterEach(async () => { for (const o of open.splice(0)) { await o.core.close(); o.f.server.close(); } });

async function setup(extra = "") {
  const f = await fakeServer();
  const core = await testCore({ secrets: {} });
  expect(core.registry.add("trip", `sonbal: 1\nid: trip\nkind: mcp\ntitle: Trip\ntransport: http\nurl: ${f.base}/mcp\n${extra}`)).toMatchObject({ ok: true });
  core.oauth.callback = () => CALLBACK;
  open.push({ core, f });
  return { core, f };
}
const call = (core: Core) => core.mcp.call("trip", "whoami", {}, { timeoutMs: 15_000, session: TEST_SESSION });
const text = (r: { result: { content: unknown } }): string => ((r.result.content as Array<{ text?: string }>)[0]?.text ?? "");

describe("MCP OAuth sign-in", () => {
  it("asks for a sign-in, registers a client, exchanges the code with PKCE and calls with the token", async () => {
    const { core, f } = await setup();
    await expect(call(core)).rejects.toMatchObject({ cause: "not_configured", message: expect.stringMatching(/sign-in/), extra: { next_steps: [expect.stringMatching(/oauth_connect\("trip"\)/)] } });
    expect(core.oauth.signsIn("trip")).toBe(true);
    expect(core.oauth.status("trip", "default")).toEqual({ connected: false });

    const signIn = await core.oauth.start("trip", "default", CALLBACK);
    const u = new URL(signIn!);
    expect(u.origin + u.pathname).toBe(`${f.base}/authorize`);
    expect(u.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("client_id")).toMatch(/^client-\d$/);
    expect(u.searchParams.get("resource")).toBe(`${f.base}/mcp`);

    const { state, code } = allow(f, signIn!);
    const done = await core.oauth.finish(state, code);
    expect(done).toMatchObject({ connector: "trip", profile: "default", scopes: ["read"] });
    expect(core.oauth.status("trip", "default")).toMatchObject({ connected: true, scopes: ["read"], authorization_server: expect.stringContaining("127.0.0.1") });
    // the state is used once
    await expect(core.oauth.finish(state, code)).rejects.toMatchObject({ cause: "bad_request" });

    const r = await call(core);
    expect(text(r)).toMatch(/you are signed in/);
    expect(f.seen).toContain("access-1-abcdefghij");
    // tokens are masked wherever Sonbal prints them
    expect(core.redactor.redact("x access-1-abcdefghij y refresh-token-abcdefghij")).not.toMatch(/access-1-abcdefghij|refresh-token-abcdefghij/);
    expect(JSON.stringify(core.oauth.status("trip", "default"))).not.toMatch(/abcdefghij/);
  }, 30_000);

  it("a server that needs a sign-in is not contacted before it, and has its tools right after it", async () => {
    const { core, f } = await setup("oauth: { required: true }\n");
    await new Promise((r) => setTimeout(r, 300));
    expect(f.seen).toEqual([]);
    expect(core.mcpCatalog.get("trip")).toBeUndefined();
    core.mcpCatalog.retryFailed();
    const { state, code } = allow(f, (await core.oauth.start("trip", "default", CALLBACK))!);
    await core.oauth.finish(state, code);
    for (let i = 0; i < 100 && (core.mcpCatalog.get("trip")?.tools.length ?? 0) === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(core.mcpCatalog.get("trip")?.tools.map((t) => t.name)).toEqual(["whoami"]);
  }, 30_000);

  it("renews an expired token with the refresh token, and asks for a new sign-in when the renewal is refused", async () => {
    const { core, f } = await setup();
    const { state, code } = allow(f, (await core.oauth.start("trip", "default", CALLBACK))!);
    await core.oauth.finish(state, code);
    await call(core);

    f.valid.delete("access-1-abcdefghij");   // the server let it expire
    expect(text(await call(core))).toMatch(/access-2-abcdefghij/);
    expect(f.tokenRequests.at(-1)?.get("grant_type")).toBe("refresh_token");

    f.valid.delete("access-2-abcdefghij"); f.refresh = "invalid";
    await expect(call(core)).rejects.toMatchObject({ cause: "not_configured" });
    expect(core.oauth.status("trip", "default").connected).toBe(false);
  }, 30_000);

  it("start answers undefined when the sign-in is still good, and disconnect drops the tokens", async () => {
    const { core, f } = await setup();
    const { state, code } = allow(f, (await core.oauth.start("trip", "default", CALLBACK))!);
    await core.oauth.finish(state, code);
    expect(await core.oauth.start("trip", "default", CALLBACK)).toBeUndefined();
    const r = await core.oauth.disconnect("trip", "default");
    expect(r).toMatchObject({ was_connected: true });
    expect(core.oauth.status("trip", "default").connected).toBe(false);
    expect(f.registered).toBe(1);   // the registered client is kept for the next sign-in
    await core.oauth.start("trip", "default", CALLBACK);
    expect(f.registered).toBe(1);
  }, 30_000);

  it("registers again when the callback address changes", async () => {
    const { core, f } = await setup();
    await core.oauth.start("trip", "default", CALLBACK);
    core.oauth.callback = () => "http://127.0.0.1:10/connect/callback";
    const u = new URL((await core.oauth.start("trip", "default", CALLBACK))!);
    expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:10/connect/callback");
    expect(f.registered).toBe(2);
  }, 30_000);

  it("a provider error on the callback fails the sign-in", async () => {
    const { core } = await setup();
    const u = new URL((await core.oauth.start("trip", "default", CALLBACK))!);
    await expect(core.oauth.finish(u.searchParams.get("state")!, undefined, "access_denied")).rejects.toMatchObject({ cause: "bad_request", message: expect.stringMatching(/access_denied/) });
  }, 30_000);

  it("oauth: false or a fixed authorization header turns the sign-in off", async () => {
    const off = await setup("oauth: false\n");
    expect(off.core.oauth.signsIn("trip")).toBe(false);
    await expect(call(off.core)).rejects.not.toMatchObject({ cause: "not_configured" });
    const fixed = await setup("headers:\n  Authorization: Bearer fixed\n");
    expect(fixed.core.oauth.signsIn("trip")).toBe(false);
  }, 30_000);

  it("the definition checks oauth", () => {
    const base = "sonbal: 1\nid: x\nkind: mcp\ntitle: X\n";
    expect(parseConnector(`${base}transport: stdio\ncommand: node\noauth: false\n`, "x").errors.length).toBeGreaterThan(0);
    expect(parseConnector(`${base}transport: http\nurl: https://a.example/mcp\noauth:\n  client_secret: s\n`, "x").errors.length).toBeGreaterThan(0);
    expect(parseConnector(`${base}transport: http\nurl: https://a.example/mcp\noauth:\n  scopes: [read]\n  client_id: "{{secret.client_id}}"\ncredentials:\n  client_id: { label: Client ID }\n`, "x").errors).toEqual([]);
  });
});
