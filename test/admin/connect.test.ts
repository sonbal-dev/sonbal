import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { testCore } from "../helpers/test-core.js";

const SIGNIN = `sonbal: 1
id: acme
kind: http
hosts: { default: https://api.acme.example }
credentials:
  client_id: { label: Client ID, required: true }
  client_secret: { label: Client secret, required: true }
oauth2:
  authorize_url: https://login.acme.example/authorize
  token_url: https://login.acme.example/token
  client_id: "{{secret.client_id}}"
  client_secret: "{{secret.client_secret}}"
  scopes: [read, write]
  pkce: true
`;

let core: Awaited<ReturnType<typeof testCore>>;
let admin: ReturnType<typeof createAdmin>;
let server: Server;
let port: number;
let host: string;
let cookie: string;

function get(path: string, withCookie = true): Promise<{ status: number; body: string; location?: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: "GET", path, headers: { host, ...(withCookie ? { cookie } : {}) } }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, body: out, ...(res.headers.location ? { location: res.headers.location } : {}) }));
    });
    req.on("error", reject);
    req.end();
  });
}

beforeEach(async () => {
  core = await testCore({
    user: { "acme.yaml": SIGNIN }, secrets: { "acme.default.client_id": "cid-123", "acme.default.client_secret": "csecret-456" },
    respond: (r) => (r.url.host === "login.acme.example"
      ? { status: 200, json: { access_token: "acme-access-abcdefghij", refresh_token: "acme-refresh-abcdefghij", expires_in: 3600, scope: "read write" } }
      : undefined),
  });
  admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true });
  ({ server, port } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler));
  host = `127.0.0.1:${port}`;
  const r = await fetch(admin.links.adminUrl(), { redirect: "manual" });
  cookie = String(r.headers.get("set-cookie")).split(";")[0]!;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await core.close();
});

describe("connector sign-in pages", () => {
  it("the key page shows the sign-in section with the callback address to register", async () => {
    const r = await get("/secrets/acme");
    expect(r.status).toBe(200);
    expect(r.body).toContain('href="/connect/acme?profile=default"');
    expect(r.body).toContain(`http://127.0.0.1:${port}/connect/callback`);
  });

  it("start redirects to the provider with PKCE; the callback (without a Sonbal session) finishes once", async () => {
    const start = await get("/connect/acme");
    expect(start.status).toBe(302);
    const to = new URL(start.location!);
    expect(to.origin + to.pathname).toBe("https://login.acme.example/authorize");
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(to.searchParams.get("scope")).toBe("read write");
    expect(to.searchParams.get("redirect_uri")).toBe(`http://127.0.0.1:${port}/connect/callback`);
    const state = to.searchParams.get("state")!;
    const back = await get(`/connect/callback?state=${state}&code=abc`, false);
    expect(back.status).toBe(200);
    expect(back.body).not.toContain("acme-access-abcdefghij");
    const tok = core.requests.find((r) => r.url.host === "login.acme.example")!;
    const form = new URLSearchParams(tok.body);
    expect(form.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(form.get("client_secret")).toBe("csecret-456");
    expect(core.oauth.status("acme", "default")).toMatchObject({ connected: true, scopes: ["read", "write"] });
    expect((await get(`/connect/callback?state=${state}&code=abc`, false)).status).toBe(400);
  });

  it("a callback with an unknown state or a provider error is refused and stores nothing", async () => {
    expect((await get("/connect/callback?state=nope&code=abc", false)).status).toBe(400);
    const start = await get("/connect/acme");
    const state = new URL(start.location!).searchParams.get("state")!;
    expect((await get(`/connect/callback?state=${state}&error=access_denied`, false)).status).toBe(400);
    expect(core.oauth.status("acme", "default").connected).toBe(false);
  });

  it("starting needs a Sonbal session", async () => {
    expect((await get("/connect/acme", false)).status).toBe(401);
  });
});
