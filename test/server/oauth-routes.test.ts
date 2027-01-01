import { createHash, randomBytes } from "node:crypto";
import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { esc } from "../../src/admin/pages.js";
import { createAdmin } from "../../src/admin/server.js";
import { DEFAULT_CONFIG } from "../../src/core/config.js";
import { DEFAULT_TRADE_SETTINGS } from "../../src/core/trade-settings.js";
import type { LookupFn } from "../../src/core/netaddr.js";
import type { FetchLike } from "../../src/core/types.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { publicBase } from "../../src/server/mode.js";
import { SonbalError } from "../../src/core/types.js";
import { CIMD_FAIL_CACHE_MS, CIMD_FETCHES_PER_MIN, REGISTER_PER_MIN, unavailableReason } from "../../src/server/oauth/routes.js";
import { OAuthStore } from "../../src/server/oauth/store.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { fakeClock } from "../helpers/clock.js";
import { readAll, testCore } from "../helpers/test-core.js";

const PUBLIC = "https://sonbal.example.com";
const RESOURCE = `${PUBLIC}/mcp`;
const LAN = "nas.example.test:7662";
const PASSWORD = "correct horse battery";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const DOC_URL = "https://app.example.com/oauth/client.json";
const ALL = "With everything allowed, this app can use keys, write and request trades. ";
const SENTENCE = ALL + "A trade request is asked in the app's chat when it can ask there, otherwise under To do. Whoever answers approves the trade.";
/** The line that warns against consent phishing (final review I1). */
const OWN_ONLY = "Approve only a connection you started yourself just now.";
const LOCAL_ONLY_SENTENCE = ALL + "A trade request can be approved under To do only.";
const NEUTRAL_SENTENCE = ALL + "A trade request is approved under To do, and in the app's chat too when the trade setting allows it. Whoever answers approves the trade.";
const LOOPBACK_SENTENCE = "Only programs on the computer that started this can receive the answer.";

/** `ms`: the round trip's wall time; `cpuMs`: the CPU time this process (the hub and the client) spent meanwhile. */
type Res = { status: number; headers: Record<string, any>; body: string; ms: number; cpuMs: number };

let clock: ReturnType<typeof fakeClock>;
let core: Awaited<ReturnType<typeof testCore>>;
const servers: Server[] = [];

beforeEach(async () => {
  clock = fakeClock();
  core = await testCore({ clock });
});

afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  await core.close();
});

const lookup: LookupFn = async () => [{ address: "93.184.215.14", family: 4 }];

/** A CIMD fetch that serves `doc()` (or what `reply` says) and counts the calls. */
function cimdFetch(reply?: () => { status: number; body: string }): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchLike = async (url) => {
    calls.push(url);
    const r = reply?.() ?? { status: 200, body: JSON.stringify({ client_id: DOC_URL, client_name: "Example App", redirect_uris: [CALLBACK] }) };
    const bytes = new TextEncoder().encode(r.body);
    return {
      status: r.status,
      headers: { get: (n: string) => (n.toLowerCase() === "content-type" ? "application/json" : null) },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    };
  };
  return { fetch, calls };
}

interface Hub {
  owner: OwnerAccount; store: OAuthStore; port: number; calls: string[];
  req(method: string, path: string, o?: { headers?: Record<string, string>; body?: string; json?: unknown; form?: Record<string, string> }): Promise<Res>;
  cookie(): Promise<string>;
}

async function hub(o: { password?: boolean; publicUrl?: string; fetch?: ReturnType<typeof cimdFetch>; store?: false; unavailable?: string } = {}): Promise<Hub> {
  const owner = new OwnerAccount(core.paths, clock, core.log);
  if (o.password !== false) await owner.setPassword(owner.newSetupCode(), PASSWORD);
  const store = await OAuthStore.open(core.paths, core.vault, core.redactor, clock, { access_s: 3600, refresh_days: 30 });
  const f = o.fetch ?? cimdFetch();
  const base = publicBase({ ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, public_url: o.publicUrl ?? `${PUBLIC}/` } });
  let bound = 0;
  const admin = createAdmin(core, new Toolset(core), {
    port: () => bound,
    server: {
      publicBase: base, lanHosts: [LAN], owner,
      oauth: o.store === false ? { unavailable: o.unavailable ?? "the vault is locked", fetch: f.fetch, lookup } : { store, fetch: f.fetch, lookup },
    },
  });
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, admin.handler);
  bound = started.port;
  servers.push(started.server);
  const req: Hub["req"] = (method, path, r = {}) => new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: "sonbal.example.com", ...r.headers };
    let body = r.body;
    if (r.json !== undefined) { body = JSON.stringify(r.json); headers["content-type"] ??= "application/json"; }
    if (r.form !== undefined) { body = new URLSearchParams(r.form).toString(); headers["content-type"] ??= "application/x-www-form-urlencoded"; }
    const t0 = performance.now();
    const cpu0 = process.cpuUsage();
    const q = request({ host: "127.0.0.1", port: bound, method, path, headers }, (res) => {
      let out = ""; res.setEncoding("utf8"); res.on("data", (c) => { out += c; });
      res.on("end", () => {
        const cpu = process.cpuUsage(cpu0);
        resolve({ status: res.statusCode!, headers: res.headers, body: out, ms: performance.now() - t0, cpuMs: (cpu.user + cpu.system) / 1000 });
      });
    });
    q.on("error", reject);
    q.end(body);
  });
  const cookie = async (): Promise<string> => {
    const r = await req("POST", "/login", { headers: { origin: PUBLIC }, json: { password: PASSWORD } });
    expect(r.status).toBe(200);
    return String(r.headers["set-cookie"]).split(";")[0]!;
  };
  return { owner, store, port: bound, calls: f.calls, req, cookie };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

const authorizePath = (p: Record<string, string>): string => `/oauth/authorize?${new URLSearchParams(p)}`;

async function register(h: Hub, body: unknown = { client_name: "Claude", redirect_uris: [CALLBACK] }): Promise<string> {
  const r = await h.req("POST", "/oauth/register", { json: body });
  expect(r.status).toBe(201);
  return JSON.parse(r.body).client_id;
}

/** Authorize as the signed-in owner and approve; returns the code and the redirect it came back on. */
async function approve(h: Hub, cookie: string, o: { client_id: string; redirect_uri?: string; challenge: string; state?: string; extra?: Record<string, string> }): Promise<{ code: string; back: URL }> {
  const page = await h.req("GET", authorizePath({
    response_type: "code", client_id: o.client_id, redirect_uri: o.redirect_uri ?? CALLBACK, code_challenge: o.challenge,
    code_challenge_method: "S256", state: o.state ?? "st-1", scope: "sonbal", ...o.extra,
  }), { headers: { cookie } });
  expect(page.status).toBe(200);
  const id = /data-request="([^"]+)"/.exec(page.body)![1]!;
  const d = await h.req("POST", "/oauth/authorize/decision", { headers: { cookie, origin: PUBLIC }, json: { request: id, decision: "approve" } });
  expect(d.status).toBe(200);
  const back = new URL(JSON.parse(d.body).next);
  return { code: back.searchParams.get("code")!, back };
}

const tokenReq = (h: Hub, form: Record<string, string>, headers: Record<string, string> = {}) => h.req("POST", "/oauth/token", { form, headers });

describe("OAuth discovery", () => {
  it("discovery documents use public_url, not the request host, and resource is base + /mcp even with a trailing slash in the setting", async () => {
    const h = await hub({ publicUrl: "https://sonbal.example.com/" });
    const asDoc = {
      issuer: PUBLIC,
      authorization_endpoint: `${PUBLIC}/oauth/authorize`,
      token_endpoint: `${PUBLIC}/oauth/token`,
      registration_endpoint: `${PUBLIC}/oauth/register`,
      revocation_endpoint: `${PUBLIC}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      client_id_metadata_document_supported: true,
      scopes_supported: ["sonbal", "offline_access"],
    };
    const prDoc = { resource: RESOURCE, authorization_servers: [PUBLIC], scopes_supported: ["sonbal"], bearer_methods_supported: ["header"] };
    // Through a tunnel to a plain-HTTP listener, from the LAN, and on loopback: always the public_url.
    const via: Array<Record<string, string>> = [{ host: "sonbal.example.com", "x-forwarded-proto": "https" }, { host: LAN }, { host: `127.0.0.1:${h.port}` }];
    for (const headers of via) {
      for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
        const r = await h.req("GET", path, { headers });
        expect(r.status).toBe(200);
        expect(JSON.parse(r.body)).toEqual(prDoc);
        expect(r.headers["access-control-allow-origin"]).toBe("*");
      }
      const r = await h.req("GET", "/.well-known/oauth-authorization-server", { headers });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual(asDoc);
    }
    // An unknown well-known path is a plain 404, not the login page.
    const other = await h.req("GET", "/.well-known/openid-configuration");
    expect(other.status).toBe(404);
    expect(other.headers.location).toBeUndefined();
  });

  it("without public_url every OAuth route answers 404 'Set server.public_url first', and the admin page says so", async () => {
    const h = await hub({ publicUrl: "" });
    for (const [method, path] of [["GET", "/.well-known/oauth-protected-resource/mcp"], ["GET", "/.well-known/oauth-authorization-server"],
      ["GET", "/oauth/authorize?client_id=x"], ["POST", "/oauth/token"], ["POST", "/oauth/register"], ["POST", "/oauth/revoke"]] as const) {
      const r = await h.req(method, path, { headers: { host: `127.0.0.1:${h.port}` } });
      expect(r.status, path).toBe(404);
      expect(r.body).toContain("Set server.public_url first");
    }
    const r = await h.req("POST", "/login", { headers: { host: `127.0.0.1:${h.port}`, origin: `http://127.0.0.1:${h.port}` }, json: { password: PASSWORD } });
    const cookie = String(r.headers["set-cookie"]).split(";")[0]!;
    const index = await h.req("GET", "/remote", { headers: { host: `127.0.0.1:${h.port}`, cookie } });
    expect(index.status).toBe(200);
    expect(index.body).toContain("Set server.public_url first");
  });

  it("CORS: discovery, register and token answer a browser preflight; the decision endpoint does not", async () => {
    const h = await hub();
    for (const path of ["/oauth/token", "/oauth/register", "/oauth/revoke", "/.well-known/oauth-authorization-server"]) {
      const r = await h.req("OPTIONS", path, { headers: { origin: "https://claude.ai", "access-control-request-method": "POST" } });
      expect(r.status, path).toBe(204);
      expect(r.headers["access-control-allow-origin"]).toBe("*");
    }
    const d = await h.req("OPTIONS", "/oauth/authorize/decision", { headers: { origin: "https://claude.ai", "access-control-request-method": "POST" } });
    expect(d.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("OAuth code flow", () => {
  it("full code flow: register -> authorize (owner signed in) -> approve -> token -> refresh rotates", async () => {
    const h = await hub();
    const reg = await h.req("POST", "/oauth/register", { json: { client_name: "Claude\u0007 Web", redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_basic" } });
    expect(reg.status).toBe(201);
    const client = JSON.parse(reg.body);
    expect(client).toMatchObject({
      client_name: "Claude Web", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    });
    expect(typeof client.client_id).toBe("string");
    expect(client.client_id_issued_at).toBe(Math.floor(clock.now() / 1000));
    expect(client.client_secret).toBeUndefined();

    const cookie = await h.cookie();
    const { verifier, challenge } = pkce();
    const page = await h.req("GET", authorizePath({
      response_type: "code", client_id: client.client_id, redirect_uri: CALLBACK, code_challenge: challenge,
      code_challenge_method: "S256", state: "abc 123", scope: "sonbal offline_access", resource: RESOURCE,
    }), { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(page.headers["x-frame-options"]).toBe("DENY");
    expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(page.body).toContain("Claude Web");
    expect(page.body).toMatch(/<strong>claude\.ai</);
    expect(page.body).toContain(esc(SENTENCE));
    expect(page.body).not.toContain("Trades still need your approval");
    expect(page.body).toMatch(new RegExp(`<p class="warn" role="alert"><b>${OWN_ONLY}`));
    // The warning comes before the details and the buttons.
    expect(page.body.indexOf(OWN_ONLY)).toBeLessThan(page.body.indexOf('<strong>claude.ai'));
    expect(page.body).not.toContain(LOOPBACK_SENTENCE);
    expect(page.body).not.toContain(challenge);   // the request stays on the server; the page holds only its id
    const id = /data-request="([^"]+)"/.exec(page.body)![1]!;

    const d = await h.req("POST", "/oauth/authorize/decision", { headers: { cookie, origin: PUBLIC }, json: { request: id, decision: "approve" } });
    expect(d.status).toBe(200);
    const back = new URL(JSON.parse(d.body).next);
    expect(`${back.origin}${back.pathname}`).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("abc 123");
    const code = back.searchParams.get("code")!;
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The request id is single use.
    expect((await h.req("POST", "/oauth/authorize/decision", { headers: { cookie, origin: PUBLIC }, json: { request: id, decision: "approve" } })).status).toBe(400);

    const t = await tokenReq(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE });
    expect(t.status).toBe(200);
    expect(t.headers["cache-control"]).toBe("no-store");
    const tok = JSON.parse(t.body);
    expect(tok).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "sonbal offline_access" });
    expect(h.store.access(tok.access_token)?.client_id).toBe(client.client_id);

    const r = await tokenReq(h, { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id });
    expect(r.status).toBe(200);
    const next = JSON.parse(r.body);
    expect(next.refresh_token).not.toBe(tok.refresh_token);
    expect(next.access_token).not.toBe(tok.access_token);
    expect(h.store.access(tok.access_token)).toBeUndefined();
    expect(h.store.access(next.access_token)).toBeDefined();
    // Past the 60 s grace the rotated-out refresh token is refused (and ends the connection: theft detection).
    clock.advance(61_000);
    const reused = await tokenReq(h, { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: client.client_id });
    expect(reused.status).toBe(400);
    expect(JSON.parse(reused.body).error).toBe("invalid_grant");
    expect(h.store.access(next.access_token)).toBeUndefined();
    // The reuse ended the connection: that is recorded (without the token), while the app only hears invalid_grant.
    expect(JSON.parse(reused.body).error_description).not.toMatch(/reuse|twice|stolen|copied/i);
    expect(readAll(core.paths.audit)).toMatch(/oauth_revoke[^\n]*refresh token reuse detected: connection ended[^\n]*Claude Web/);

    // Audit: the approval and the grant are recorded with the client's name, never a token or code value.
    const audit = readAll(core.paths.audit);
    expect(audit).toContain("oauth_grant");
    expect(audit).toContain("Claude Web");
    for (const v of [code, tok.access_token, tok.refresh_token, next.access_token, next.refresh_token]) expect(audit).not.toContain(v);
  });

  it("token refuses a wrong PKCE verifier, a reused code, a different redirect_uri, and a JSON body (415)", async () => {
    const h = await hub();
    const client_id = await register(h, { client_name: "Claude", redirect_uris: [CALLBACK, "http://localhost:3118/callback"] });
    const cookie = await h.cookie();
    const base = { grant_type: "authorization_code", redirect_uri: CALLBACK, client_id };

    let p = pkce();
    let { code } = await approve(h, cookie, { client_id, challenge: p.challenge });
    const wrong = await tokenReq(h, { ...base, code, code_verifier: pkce().verifier });
    expect(wrong.status).toBe(400);
    expect(JSON.parse(wrong.body).error).toBe("invalid_grant");
    // The code was used up by the failed try.
    expect(JSON.parse((await tokenReq(h, { ...base, code, code_verifier: p.verifier })).body).error).toBe("invalid_grant");

    p = pkce();
    ({ code } = await approve(h, cookie, { client_id, challenge: p.challenge }));
    expect((await tokenReq(h, { ...base, code, code_verifier: p.verifier })).status).toBe(200);
    const reused = await tokenReq(h, { ...base, code, code_verifier: p.verifier });
    expect(reused.status).toBe(400);
    expect(JSON.parse(reused.body).error).toBe("invalid_grant");

    p = pkce();
    ({ code } = await approve(h, cookie, { client_id, challenge: p.challenge }));
    const other = await tokenReq(h, { ...base, code, code_verifier: p.verifier, redirect_uri: "http://localhost:3118/callback" });
    expect(other.status).toBe(400);
    expect(JSON.parse(other.body).error).toBe("invalid_grant");

    p = pkce();
    ({ code } = await approve(h, cookie, { client_id, challenge: p.challenge }));
    const asJson = await h.req("POST", "/oauth/token", { json: { ...base, code, code_verifier: p.verifier } });
    expect(asJson.status).toBe(415);
    expect(JSON.parse(asJson.body).error).toBe("invalid_request");
    // A resource other than this hub's /mcp is invalid_target; a client_id that is not the code's is refused.
    expect(JSON.parse((await tokenReq(h, { ...base, code, code_verifier: p.verifier, resource: "https://other.example.com/mcp" })).body).error).toBe("invalid_target");
    p = pkce();
    ({ code } = await approve(h, cookie, { client_id, challenge: p.challenge }));
    const otherClient = await register(h);
    expect(JSON.parse((await tokenReq(h, { ...base, code, code_verifier: p.verifier, client_id: otherClient })).body).error).toBe("invalid_grant");
    // Unknown client: 401 invalid_client; Basic auth with a different client_id than the body: 401; unknown grant type.
    expect((await tokenReq(h, { ...base, code: "x", code_verifier: p.verifier, client_id: "nobody" })).status).toBe(401);
    const basic = `Basic ${Buffer.from(`${encodeURIComponent(otherClient)}:ignored`).toString("base64")}`;
    const mismatch = await tokenReq(h, { ...base, code: "x", code_verifier: p.verifier }, { authorization: basic });
    expect(mismatch.status).toBe(401);
    expect(JSON.parse(mismatch.body).error).toBe("invalid_client");
    const grantType = await tokenReq(h, { grant_type: "password", client_id });
    expect(JSON.parse(grantType.body).error).toBe("unsupported_grant_type");
    // client_secret_basic is accepted and the secret ignored (public clients).
    p = pkce();
    ({ code } = await approve(h, cookie, { client_id, challenge: p.challenge }));
    const viaBasic = `Basic ${Buffer.from(`${encodeURIComponent(client_id)}:whatever`).toString("base64")}`;
    const { client_id: _drop, ...noId } = base;
    expect((await tokenReq(h, { ...noId, code, code_verifier: p.verifier }, { authorization: viaBasic })).status).toBe(200);
  });

  it("authorize without an owner session redirects to /login and comes back to the same request", async () => {
    const h = await hub();
    const client_id = await register(h);
    const path = authorizePath({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256", state: "s" });
    const r = await h.req("GET", path);
    expect(r.status).toBe(302);
    const login = new URL(r.headers.location, PUBLIC);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("next")).toBe(path);
    const signed = await h.req("POST", "/login", { headers: { origin: PUBLIC }, json: { password: PASSWORD, next: login.searchParams.get("next") } });
    expect(JSON.parse(signed.body).next).toBe(path);
    const cookie = String(signed.headers["set-cookie"]).split(";")[0]!;
    const page = await h.req("GET", JSON.parse(signed.body).next, { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(page.body).toContain("data-request=");
  });

  it("a fresh hub (no owner password) answers authorize with the setup-needed page", async () => {
    const h = await hub({ password: false });
    const path = authorizePath({ response_type: "code", client_id: "x", redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256" });
    const r = await h.req("GET", path);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toMatch(/text\/html/);
    expect(r.body).toContain("Setup needed");
    expect(r.body).toContain("sonbal server setup-code");
    expect(r.body).toContain(`/setup?next=${encodeURIComponent(path).replace(/&/g, "&amp;")}`);
  });

  it("authorize: a bad client or redirect URI shows an error page (no redirect); other errors go back with error and state", async () => {
    const h = await hub();
    const client_id = await register(h, { client_name: "CLI", redirect_uris: ["http://127.0.0.1:3118/callback"] });
    const cookie = await h.cookie();
    const { challenge } = pkce();
    const ok = { response_type: "code", client_id, redirect_uri: "http://127.0.0.1:3118/callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1" };
    const get = (p: Record<string, string>) => h.req("GET", authorizePath(p), { headers: { cookie } });

    for (const bad of [{ client_id: "unknown" }, { redirect_uri: "http://127.0.0.1:3118/callback?x=1" }, { redirect_uri: CALLBACK },
      { redirect_uri: "http://127.0.0.1:3118/other" }, { redirect_uri: "" }]) {
      const r = await get({ ...ok, ...bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
      expect(r.headers.location).toBeUndefined();
      expect(r.headers["content-type"]).toMatch(/text\/html/);
    }
    // A repeated parameter is refused too (no redirect: the redirect URI itself may be the repeated one).
    expect((await h.req("GET", `${authorizePath(ok)}&redirect_uri=${encodeURIComponent(CALLBACK)}`, { headers: { cookie } })).status).toBe(400);

    // Loopback: the port is ignored, the rest is compared part by part.
    const otherPort = await get({ ...ok, redirect_uri: "http://127.0.0.1:50999/callback" });
    expect(otherPort.status).toBe(200);
    expect(otherPort.body).toContain(LOOPBACK_SENTENCE);
    expect(otherPort.body).toContain(esc(SENTENCE));
    // Codex: a path part of its own, registered without a port. Another part is another address.
    const codex = await register(h, { client_name: "Codex", redirect_uris: ["http://127.0.0.1/callback/88ccMTMRaS_K"] });
    const part = await get({ ...ok, client_id: codex, redirect_uri: "http://127.0.0.1:64236/callback/88ccMTMRaS_K" });
    expect(part.status).toBe(200);
    expect(part.body).toContain(LOOPBACK_SENTENCE);
    expect((await get({ ...ok, client_id: codex, redirect_uri: "http://127.0.0.1:64236/callback/other" })).status).toBe(400);
    // A program with a path of its own reaches the consent page too, on another port than it registered.
    const own = `/mcp/oauth/callback/${"0f".repeat(32)}`, agent = await register(h, { client_name: "Agent", redirect_uris: [`http://127.0.0.1:18748${own}`] });
    const page = await get({ ...ok, client_id: agent, redirect_uri: `http://127.0.0.1:18750${own}` }); expect(page.status).toBe(200); expect(page.body).toContain(LOOPBACK_SENTENCE);
    expect((await get({ ...ok, client_id: agent, redirect_uri: "http://127.0.0.1:18748/other" })).status).toBe(400);
    // Korean: the same rule for trades and the same warning.
    const ko = await h.req("GET", authorizePath(ok), { headers: { cookie, "accept-language": "ko" } });
    expect(ko.status).toBe(200);
    expect(ko.body).toMatch(/<p class="warn" role="alert"><b>방금 직접 시작한 연결만 승인하세요\./);
    expect(ko.body).toContain("답하는 사람이 거래를 승인합니다.");
    expect(ko.body).not.toContain("거래는 여전히 승인을 거칩니다");

    const cases: Array<[Record<string, string>, string]> = [
      [{ code_challenge_method: "" }, "invalid_request"], [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"], [{ code_challenge: "" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"], [{ scope: "sonbal admin" }, "invalid_scope"],
      [{ resource: "https://other.example.com/mcp" }, "invalid_target"],
    ];
    for (const [over, error] of cases) {
      const p = { ...ok, ...over };
      for (const [k, v] of Object.entries(over)) if (v === "") delete (p as Record<string, string>)[k];
      const r = await get(p);
      expect(r.status, JSON.stringify(over)).toBe(302);
      const back = new URL(r.headers.location);
      expect(`${back.origin}${back.pathname}`).toBe("http://127.0.0.1:3118/callback");
      expect(back.searchParams.get("error")).toBe(error);
      expect(back.searchParams.get("state")).toBe("s1");
    }
  });

  it("consent page wording follows the chat_approval trade setting", async () => {
    const h = await hub();
    const client_id = await register(h);
    const cookie = await h.cookie();
    const consent = async () => (await h.req("GET", authorizePath({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256" }), { headers: { cookie } })).body;
    await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "local_only" });
    const body = await consent();
    expect(body).toContain(esc(LOCAL_ONLY_SENTENCE));
    expect(body).not.toContain(esc(SENTENCE));
    // unreadable settings (locked vault or damaged): wording that is true under either setting
    const spy = vi.spyOn(core.tradeSettings, "get").mockImplementation(() => { throw new SonbalError("vault_locked", "locked"); });
    const neutral = await consent();
    spy.mockRestore();
    expect(neutral).toContain(esc(NEUTRAL_SENTENCE));
    expect(neutral).not.toContain(esc(SENTENCE));
    await core.tradeSettings.set({ ...DEFAULT_TRADE_SETTINGS, chat_approval: "any_session" });
    expect(await consent()).toContain(esc(SENTENCE));
  });

  it("the decision needs the owner, the hub's own Origin and JSON; deny goes back with access_denied", async () => {
    const h = await hub();
    const client_id = await register(h);
    const cookie = await h.cookie();
    const page = await h.req("GET", authorizePath({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256", state: "z" }), { headers: { cookie } });
    const id = /data-request="([^"]+)"/.exec(page.body)![1]!;
    const decide = (headers: Record<string, string>, body: unknown = { request: id, decision: "deny" }) =>
      h.req("POST", "/oauth/authorize/decision", { headers, json: body });
    expect((await decide({ cookie, origin: "https://evil.example.net" })).status).toBe(403);
    expect((await decide({ cookie })).status).toBe(403);
    expect((await decide({ origin: PUBLIC })).status).toBe(401);
    expect((await h.req("POST", "/oauth/authorize/decision", { headers: { cookie, origin: PUBLIC, "content-type": "text/plain" }, body: JSON.stringify({ request: id, decision: "deny" }) })).status).toBe(415);
    expect((await decide({ cookie, origin: PUBLIC }, { request: id, decision: "maybe" })).status).toBe(400);
    const d = await decide({ cookie, origin: PUBLIC });
    expect(d.status).toBe(200);
    const back = new URL(JSON.parse(d.body).next);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("z");
    expect(back.searchParams.get("code")).toBeNull();

    // A request id expires after 10 minutes.
    const page2 = await h.req("GET", authorizePath({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256" }), { headers: { cookie } });
    const id2 = /data-request="([^"]+)"/.exec(page2.body)![1]!;
    clock.advance(10 * 60_000 + 1);
    expect((await decide({ cookie, origin: PUBLIC }, { request: id2, decision: "approve" })).status).toBe(400);
  });
});

describe("what an app that signs in may use (design 2026-12-26-app-limits)", () => {
  const start = async (h: Hub, cookie: string, client_id: string, challenge: string) => {
    const page = await h.req("GET", authorizePath({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: challenge, code_challenge_method: "S256", state: "s", scope: "sonbal" }), { headers: { cookie } });
    return { body: page.body, id: /data-request="([^"]+)"/.exec(page.body)![1]! };
  };
  const decide = (h: Hub, cookie: string, json: unknown) => h.req("POST", "/oauth/authorize/decision", { headers: { cookie, origin: PUBLIC }, json });
  const redeem = async (h: Hub, client_id: string, verifier: string, d: Res) => {
    const code = new URL(JSON.parse(d.body).next).searchParams.get("code")!;
    const t = await tokenReq(h, { grant_type: "authorization_code", client_id, code, redirect_uri: CALLBACK, code_verifier: verifier });
    expect(t.status, t.body).toBe(200);
    return JSON.parse(t.body) as { refresh_token: string };
  };
  const LIMITS = { allow: [], deny: ["trades"], per_minute: 90 };

  it("chosen on the approval page, it holds through a refresh, and a bad rule keeps the request open", async () => {
    const h = await hub(), cookie = await h.cookie(), client_id = await register(h), { verifier, challenge } = pkce();
    const { body, id } = await start(h, cookie, client_id, challenge);
    expect(body).toMatch(/name="mode" value="all" checked/);
    expect(body).not.toContain("you chose for this app before");
    const bad = await decide(h, cookie, { request: id, decision: "approve", deny: "connector nosuch" });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain("nosuch");
    const ok = await decide(h, cookie, { request: id, decision: "approve", deny: "trades", per_minute: 90 });
    expect(ok.status, ok.body).toBe(200);
    const t = await redeem(h, client_id, verifier, ok);
    expect(h.store.grants()[0]!.limits).toEqual(LIMITS);
    expect((await tokenReq(h, { grant_type: "refresh_token", client_id, refresh_token: t.refresh_token })).status).toBe(200);
    expect(h.store.grants()[0]!.limits).toEqual(LIMITS);
    expect((await core.audit.query({ effect: "admin" })).some((r) => r.tool === "oauth_grant" && String(r.note).includes("1 deny rule, 90 calls a minute"))).toBe(true);
  });

  it("an app that signs in again starts with what was chosen, under a new client_id and after a disconnect; everything chosen forgets it", async () => {
    const h = await hub(), cookie = await h.cookie(), first = await register(h), p1 = pkce();
    await redeem(h, first, p1.verifier, await decide(h, cookie, { request: (await start(h, cookie, first, p1.challenge)).id, decision: "approve", deny: "trades", per_minute: 90 }));
    h.store.revokeAll();
    const second = await register(h), p2 = pkce(), page = await start(h, cookie, second, p2.challenge);
    expect(page.body).toMatch(/name="mode" value="deny" checked/);
    expect(page.body).toContain("you chose for this app before");
    // An answer that says nothing of limits does not widen it.
    await redeem(h, second, p2.verifier, await decide(h, cookie, { request: page.id, decision: "approve" }));
    expect(h.store.grants().at(-1)!.limits).toEqual(LIMITS);
    const other = await register(h, { client_name: "Another app", redirect_uris: [CALLBACK] });
    expect((await start(h, cookie, other, pkce().challenge)).body).toMatch(/value="all" checked/);
    const p3 = pkce();
    await redeem(h, second, p3.verifier, await decide(h, cookie, { request: (await start(h, cookie, second, p3.challenge)).id, decision: "approve", deny: "", per_minute: null }));
    expect(h.store.grants().at(-1)!.limits).toBeUndefined();
    expect((await start(h, cookie, second, pkce().challenge)).body).toMatch(/value="all" checked/);
  });
});

describe("OAuth clients and limits", () => {
  it("a CIMD client_id URL is fetched once and its redirect_uris are enforced", async () => {
    const f = cimdFetch();
    const h = await hub({ fetch: f });
    const cookie = await h.cookie();
    const p = pkce();
    const { code } = await approve(h, cookie, { client_id: DOC_URL, challenge: p.challenge });
    await approve(h, cookie, { client_id: DOC_URL, challenge: pkce().challenge });
    expect(f.calls).toEqual([DOC_URL]);
    // Allowed by the general rule, but not listed in the document: refused without a redirect.
    const r = await h.req("GET", authorizePath({ response_type: "code", client_id: DOC_URL, redirect_uri: "http://localhost:5555/callback", code_challenge: p.challenge, code_challenge_method: "S256" }), { headers: { cookie } });
    expect(r.status).toBe(400);
    expect(r.headers.location).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    const t = await tokenReq(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: DOC_URL, code_verifier: p.verifier });
    expect(t.status).toBe(200);
    // Days later (past the 24 h document cache) the connection still refreshes, without fetching the document again.
    clock.advance(3 * 86_400_000);
    const later = await tokenReq(h, { grant_type: "refresh_token", refresh_token: JSON.parse(t.body).refresh_token, client_id: DOC_URL });
    expect(later.status).toBe(200);
    expect(f.calls).toHaveLength(1);
  });

  it("a failed CIMD document is not fetched again for 60 s; CIMD fetches and registrations are rate limited with Retry-After", async () => {
    const f = cimdFetch(() => ({ status: 500, body: "" }));
    const h = await hub({ fetch: f });
    const cookie = await h.cookie();
    const path = authorizePath({ response_type: "code", client_id: DOC_URL, redirect_uri: CALLBACK, code_challenge: pkce().challenge, code_challenge_method: "S256" });
    expect((await h.req("GET", path, { headers: { cookie } })).status).toBe(400);
    const again = await h.req("GET", path, { headers: { cookie } });
    expect(again.status).toBe(400);
    expect(again.body).toContain("HTTP 500");
    expect(f.calls).toHaveLength(1);
    clock.advance(CIMD_FAIL_CACHE_MS);
    expect((await h.req("GET", path, { headers: { cookie } })).status).toBe(400);
    expect(f.calls).toHaveLength(2);

    // CIMD fetch budget: the minute above refilled it, and the fetch just made took one. Different URLs, so the failure
    // cache does not answer.
    for (let i = 1; i < CIMD_FETCHES_PER_MIN; i++) {
      await h.req("GET", path.replace("client.json", `c${i}.json`), { headers: { cookie } });
    }
    expect(f.calls).toHaveLength(CIMD_FETCHES_PER_MIN + 1);
    const limited = await h.req("GET", path.replace("client.json", "over.json"), { headers: { cookie } });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(f.calls).toHaveLength(CIMD_FETCHES_PER_MIN + 1);

    for (let i = 0; i < REGISTER_PER_MIN; i++) await register(h);
    const over = await h.req("POST", "/oauth/register", { json: { redirect_uris: [CALLBACK] } });
    expect(over.status).toBe(429);
    expect(Number(over.headers["retry-after"])).toBeGreaterThan(0);
    clock.advance(60_000);
    await register(h);
  });

  it("register refuses a bad redirect URI or a non-JSON body with RFC 7591 errors", async () => {
    const h = await hub();
    const bad = await h.req("POST", "/oauth/register", { json: { redirect_uris: ["http://10.0.0.5:5555/callback"] } });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.body).error).toBe("invalid_redirect_uri");
    const form = await h.req("POST", "/oauth/register", { form: { redirect_uris: CALLBACK } });
    expect(form.status).toBe(400);
    expect(JSON.parse(form.body).error).toBe("invalid_client_metadata");
    // Registration needs no Origin (servers call it) and a foreign one does not matter.
    expect((await h.req("POST", "/oauth/register", { headers: { origin: "https://claude.ai" }, json: { redirect_uris: [CALLBACK] } })).status).toBe(201);
  });

  it("revoke answers 200 and ends the connection; a new owner password ends every connection; both are audited", async () => {
    const h = await hub();
    const client_id = await register(h, { client_name: "Claude", redirect_uris: [CALLBACK] });
    const cookie = await h.cookie();
    const tokens = async () => {
      const p = pkce();
      const { code } = await approve(h, cookie, { client_id, challenge: p.challenge });
      return JSON.parse((await tokenReq(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id, code_verifier: p.verifier })).body);
    };
    const a = await tokens();
    expect((await h.req("POST", "/oauth/revoke", { form: { token: a.refresh_token, client_id } })).status).toBe(200);
    expect(h.store.access(a.access_token)).toBeUndefined();
    expect((await h.req("POST", "/oauth/revoke", { form: { token: "unknown-token", client_id } })).status).toBe(200);
    expect(readAll(core.paths.audit)).toMatch(/oauth_revoke[^\n]*Claude/);

    const b = await tokens();
    const c = await tokens();
    expect(h.store.grants()).toHaveLength(2);
    await h.owner.replacePassword("another long password");
    expect(h.store.access(b.access_token)).toBeUndefined();
    expect(h.store.access(c.access_token)).toBeUndefined();
    expect(h.store.grants()).toHaveLength(0);
    await vi.waitFor(() => expect(readAll(core.paths.audit)).toMatch(/oauth_revoke[^\n]*owner password[^\n]*2 connection/));
    const audit = readAll(core.paths.audit);
    for (const v of [a.access_token, a.refresh_token, b.refresh_token, c.refresh_token]) expect(audit).not.toContain(v);
  });

  it("without the token store (vault locked) the OAuth endpoints answer 503 with the reason; discovery still works", async () => {
    const h = await hub({ store: false });
    expect((await h.req("GET", "/.well-known/oauth-authorization-server")).status).toBe(200);
    const r = await h.req("POST", "/oauth/token", { form: { grant_type: "refresh_token", refresh_token: "x", client_id: "y" } });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body).error_description).toContain("the vault is locked");
  });

  it("the public 503 carries a classified reason, never the store's own error text (paths, user names)", async () => {
    const raw = new Error("EACCES: permission denied, open 'C:\\Users\\someone\\.sonbal\\state\\server\\grants.json'");
    const reason = unavailableReason(raw);
    expect(reason).not.toMatch(/someone|Users|grants\.json|EACCES/);
    expect(reason).toMatch(/hub log/);
    expect(unavailableReason(new SonbalError("vault_locked", "The vault is locked: wrong key at /home/someone/.sonbal/vault"))).toMatch(/vault is locked/);
    expect(unavailableReason(new SonbalError("vault_locked", "x at /home/someone"))).not.toContain("someone");
    const h = await hub({ store: false, unavailable: reason });
    for (const [method, path, form] of [["POST", "/oauth/token", { grant_type: "refresh_token", refresh_token: "x", client_id: "y" }],
      ["POST", "/oauth/revoke", { token: "x" }]] as const) {
      const r = await h.req(method, path, { form: { ...form } });
      expect(r.status).toBe(503);
      expect(r.body).not.toMatch(/someone|Users|EACCES/);
      expect(JSON.parse(r.body).error_description).toContain("hub log");
    }
    const reg = await h.req("POST", "/oauth/register", { json: { redirect_uris: [CALLBACK] } });
    expect(reg.status).toBe(503);
    expect(reg.body).not.toMatch(/someone|Users|EACCES/);
  });

  // The design's 100 ms answer: the endpoints wait on nothing outside (no fetch, no sleep) and do little work. Their wall
  // time also counts the audit record's fsync before the answer and the machine's load (a full suite on every core),
  // which the hub does not control; so the work is measured as CPU time, which a busy machine does not stretch.
  it("every endpoint answers within 100 ms of work with no outside call or wait (except the CIMD fetch)", async () => {
    const f = cimdFetch();
    const h = await hub({ fetch: f });
    const times: Array<[string, Res]> = [];
    const timed = async (name: string, p: Promise<Res>): Promise<Res> => { const r = await p; times.push([name, r]); return r; };
    await timed("protected-resource", h.req("GET", "/.well-known/oauth-protected-resource/mcp"));
    await timed("authorization-server", h.req("GET", "/.well-known/oauth-authorization-server"));
    const reg = await timed("register", h.req("POST", "/oauth/register", { json: { redirect_uris: [CALLBACK] } }));
    const client_id = JSON.parse(reg.body).client_id;
    const cookie = await h.cookie();
    const p = pkce();
    const page = await timed("authorize", h.req("GET", authorizePath({ response_type: "code", client_id, redirect_uri: CALLBACK, code_challenge: p.challenge, code_challenge_method: "S256" }), { headers: { cookie } }));
    const id = /data-request="([^"]+)"/.exec(page.body)![1]!;
    const d = await timed("decision", h.req("POST", "/oauth/authorize/decision", { headers: { cookie, origin: PUBLIC }, json: { request: id, decision: "approve" } }));
    const code = new URL(JSON.parse(d.body).next).searchParams.get("code")!;
    const t = await timed("token", tokenReq(h, { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id, code_verifier: p.verifier }));
    const tok = JSON.parse(t.body);
    await timed("refresh", tokenReq(h, { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id }));
    await timed("revoke", h.req("POST", "/oauth/revoke", { form: { token: tok.access_token } }));
    expect(f.calls).toEqual([]);
    expect(clock.slept).toEqual([]);
    for (const [name, r] of times) expect(r.cpuMs, `${name} (wall ${r.ms.toFixed(0)} ms)`).toBeLessThan(100);
  });
});
