import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateRepair } from "../../src/core/durable.js";
import { stuck } from "../helpers/stuck-state.js";
import { AdminAuth } from "../../src/admin/auth.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { serverCommands } from "../../src/daemon/cli-commands.js";
import { openCommand } from "../../src/admin/open.js";
import { esc } from "../../src/admin/pages.js";
import { createAdmin } from "../../src/admin/server.js";
import { seal, sealContext } from "../../src/server/transport-key.js";
import { Lifecycle } from "../../src/daemon/lifecycle.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { waitFor } from "../helpers/wait.js";
import { fakeClock } from "../helpers/clock.js";
import { LOCKABLE } from "../../src/core/locks.js";
import { ECHO, testCore } from "../helpers/test-core.js";
import { fixtureDef } from "../helpers/mcp-fixture.js";

const FAKE = "fakeEchoToken123456";
const EVIL = `${ECHO.split("\n")[0]}
id: evil
kind: http
title: "<b>Evil</b>"
hosts: { default: "https://evil.test" }
credentials:
  key: { label: "<i>Lbl</i>", help: "<u>h</u>" }
  other: { label: Other }
`;
let clock: ReturnType<typeof fakeClock>;
let core: Awaited<ReturnType<typeof testCore>>;
let admin: ReturnType<typeof createAdmin>;
let server: Server;
let port: number;
let host: string;
let opened: string[];

function raw(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Record<string, any>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: out }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function login(): Promise<string> {
  const r = await fetch(admin.links.adminUrl(), { redirect: "manual" });
  return String(r.headers.get("set-cookie")).split(";")[0]!;
}

const post = (cookie: string, body: unknown, extra: Record<string, string> = {}) =>
  raw("POST", "/api/secrets", { host, origin: `http://${host}`, cookie, "content-type": "application/json", ...extra }, JSON.stringify(body));

beforeEach(async () => {
  clock = fakeClock();
  core = await testCore({ clock, user: { "echo.yaml": ECHO, "evil.yaml": EVIL } });
  opened = [];
  admin = createAdmin(core, new Toolset(core), { port: () => port, open: async (u) => { opened.push(u); return true; } });
  ({ server, port } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler));
  host = `127.0.0.1:${port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await core.close();
});

const PUBLIC = "https://sonbal.example.com";
const LAN = "nas.local:7662";
const OWNER_PASSWORD = "correct horse battery";
const BANNER = "This connection is not encrypted. The tunnel address (HTTPS) is recommended.";

interface Hub {
  srv: ReturnType<typeof createAdmin>; owner: OwnerAccount; port: () => number;
  req(method: string, path: string, headers?: Record<string, string>, body?: unknown): Promise<{ status: number; headers: Record<string, any>; body: string }>;
  login(password?: string, headers?: Record<string, string>): Promise<{ status: number; headers: Record<string, any>; body: string }>;
}
const hubs: Server[] = [];

/** A server-mode admin on its own port; `withPassword` sets the owner password first. */
async function hub(withPassword: boolean): Promise<Hub> {
  const owner = new OwnerAccount(core.paths, clock, core.log);
  if (withPassword) await owner.setPassword(owner.newSetupCode(), OWNER_PASSWORD);
  let bound = 0;
  const srv = createAdmin(core, new Toolset(core), { port: () => bound, server: { publicBase: PUBLIC, lanHosts: [LAN], owner } });
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, srv.handler);
  bound = started.port;
  hubs.push(started.server);
  const req: Hub["req"] = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const h: Record<string, string> = { host: "sonbal.example.com", ...headers };
    if (body !== undefined) Object.assign(h, { "content-type": "application/json", origin: h.origin ?? PUBLIC, ...headers });
    const q = request({ host: "127.0.0.1", port: bound, method, path, headers: h }, (res) => {
      let out = ""; res.setEncoding("utf8"); res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: out }));
    });
    q.on("error", reject);
    q.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
  const login: Hub["login"] = (password = OWNER_PASSWORD, headers = {}) => req("POST", "/login", headers, { password, next: "/inbox" });
  return { srv, owner, port: () => bound, req, login };
}
const cookieOf = (r: { headers: Record<string, any> }): string => String(r.headers["set-cookie"]).split(";")[0]!;

vi.mock("node:fs", async (l) => (await import("../helpers/stuck-state.js")).stuckFs(await l()));
vi.mock("../../src/core/durable.js", async (l) => (await import("../helpers/stuck-state.js")).stuckDurable(await l()));

describe("server mode", () => {
  afterEach(async () => {
    for (const s of hubs.splice(0)) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
  });

  it("serves the tab's icon without a sign-in, and the pages point to it", async () => {
    const h = await hub(false);
    for (const [path, type] of [["/favicon.ico", "image/x-icon"], ["/favicon.svg", "image/svg+xml"], ["/apple-touch-icon.png", "image/png"]] as const) {
      const r = await h.req("GET", path);
      expect(r.status).toBe(200); expect(r.headers["content-type"]).toBe(type); expect(r.body.length).toBeGreaterThan(300);
    }
    expect((await h.req("GET", "/login")).body + (await h.req("GET", "/setup")).body).toMatch(/href="\/favicon\.svg\?v=[0-9a-f]{8}"/);
    expect((await h.req("GET", "/favicon.svg?v=12345678")).status).toBe(200);
  });
  it("in server mode the admin page accepts the public host and listed LAN hosts, links use the public base", async () => {
    const h = await hub(false);
    const ok = await h.req("GET", "/health");
    expect(ok.status).toBe(200);
    const body = JSON.parse(ok.body);
    expect(body.ok).toBe(true);
    expect(typeof body.version).toBe("string");
    expect(body.pid).toBeUndefined();
    expect((await h.req("GET", "/health", { host: "NAS.local:7662" })).status).toBe(200);
    expect((await h.req("GET", "/health", { host: `127.0.0.1:${h.port()}` })).status).toBe(200);
    expect((await h.req("GET", "/health", { host: "evil.example.net" })).status).toBe(403);
    // A link opened on this machine stays on it where a person sees the screen; one handed to an app is the public address.
    expect(h.srv.links.adminUrl().startsWith(`http://127.0.0.1:${h.port()}/?t=`)).toBe(true);
    expect(h.srv.links.secretUrl("echo").startsWith(`${PUBLIC}/?t=`)).toBe(true);
    vi.stubEnv("SONBAL_SCREEN", "none");
    try { expect(h.srv.links.adminUrl().startsWith(`${PUBLIC}/?t=`)).toBe(true); } finally { vi.unstubAllEnvs(); }
  });

  it("server mode: writes need the public or a LAN origin", async () => {
    const h = await hub(true);
    const cookie = cookieOf(await h.login());
    const body = { connector: "echo", values: { token: FAKE } };
    const evil = await h.req("POST", "/api/secrets", { cookie, origin: "https://evil.example.net" }, body);
    expect(evil.status).toBe(403);
    expect(evil.body).toMatch(/Origin/);
    expect(core.vault.resolveField("echo", "default", "token")).toBeUndefined();
    const { jwk } = JSON.parse((await h.req("GET", "/api/transport-key", { cookie })).body);
    const sealed = { connector: "echo", sealed: { token: await seal(jwk, FAKE, sealContext("echo", "token")) } };
    expect((await h.req("POST", "/api/secrets", { cookie, origin: "https://evil.example.net" }, sealed)).status).toBe(403);
    expect((await h.req("POST", "/api/secrets", { cookie, origin: PUBLIC }, sealed)).status).toBe(200);
    expect((await h.req("POST", "/api/secrets", { cookie, host: LAN, origin: `http://${LAN}` }, { connector: "echo", profile: "lan", values: { token: FAKE } })).status).toBe(200);
    expect((await h.req("POST", "/login", { origin: "https://evil.example.net" }, { password: OWNER_PASSWORD })).status).toBe(403);
  });

  it("server mode: pages need the owner; a one-time link without login goes to /login and keeps its target", async () => {
    const keysCookie = new AdminAuth(core.paths, clock).newSession("keys");   // a keys session is never the owner here
    const h = await hub(true);
    const page = await h.req("GET", "/settings/trades");
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe(`/login?next=${encodeURIComponent("/settings/trades")}`);
    expect((await h.req("GET", "/api/notices")).status).toBe(401);
    expect((await h.req("GET", "/services", { cookie: `sb_admin=${keysCookie}` })).status).toBe(302);
    expect(h.srv.isOwner({ headers: { cookie: `sb_admin=${keysCookie}` } } as never)).toBe(false);

    const url = new URL(h.srv.links.secretUrl("echo"));
    expect(url.origin).toBe(PUBLIC);
    const linkPath = `${url.pathname}${url.search}`;
    const before = await h.req("GET", linkPath);
    expect(before.status).toBe(302);
    expect(before.headers.location).toBe(`/login?next=${encodeURIComponent(linkPath)}`);
    expect(before.headers["set-cookie"]).toBeUndefined();

    const form = await h.req("GET", before.headers.location);
    expect(form.status).toBe(200);
    expect(form.body).toContain('type="password"');
    expect(form.body).toContain('autocomplete="current-password"');

    expect((await h.login("wrong password!")).status).toBe(401);
    const ok = await h.req("POST", "/login", {}, { password: OWNER_PASSWORD, next: linkPath });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true, next: linkPath });
    const cookie = cookieOf(ok);
    expect(h.srv.isOwner({ headers: { cookie } } as never)).toBe(true);
    // the link was kept for after the login: it is consumed now, once
    const after = await h.req("GET", linkPath, { cookie });
    expect(after.status).toBe(302);
    expect(after.headers.location).toBe("/secrets/echo");
    expect((await h.req("GET", linkPath, { cookie })).status).toBe(410);
    expect((await h.req("GET", "/settings/trades", { cookie })).status).toBe(200);
    // signed in, /login goes on to next
    expect((await h.req("GET", "/login?next=%2Finbox", { cookie })).headers.location).toBe("/inbox");
    // next never leaves the site
    expect(JSON.parse((await h.req("POST", "/login", {}, { password: OWNER_PASSWORD, next: "//evil.example.net" })).body).next).toBe("/");
    // sessions written for the owner are full and last 30 days
    clock.advance(29 * 86_400_000);
    expect((await h.req("GET", "/services", { cookie })).status).toBe(200);
    clock.advance(2 * 86_400_000);
    expect((await h.req("GET", "/services", { cookie })).status).toBe(302);
  });

  it("server mode: five wrong passwords lock sign-in with a wait", async () => {
    const h = await hub(true);
    for (let i = 0; i < 4; i++) expect((await h.login("wrong password!")).status).toBe(401);
    const fifth = await h.login("wrong password!");
    expect(fifth.status).toBe(429);
    expect(fifth.headers["retry-after"]).toBe("60");
    expect(JSON.parse(fifth.body).wait_s).toBe(60);
    const locked = await h.login();
    expect(locked.status).toBe(429);
    expect(locked.headers["set-cookie"]).toBeUndefined();
    expect(locked.body).toContain("sonbal server set-password");
    expect(locked.body).not.toMatch(/restart/i);
    expect((await h.login("wrong password!", { "accept-language": "ko" })).body).toContain("초");
    clock.advance(60_000);
    expect((await h.login()).status).toBe(200);
    const records = await core.audit.query({ effect: "admin" });
    expect(records.filter((r) => r.tool === "admin_login").length).toBe(6);   // 5 failures and the sign-in; refused tries are not recorded
    expect(JSON.stringify(records)).not.toContain(OWNER_PASSWORD);
  });

  it("server mode: while sign-in is locked, a setup code still works over HTTP and server-set-password works over the pipe; both end every session", async () => {
    const h = await hub(true);
    const old = cookieOf(await h.login());
    const code = h.owner.newSetupCode();
    for (let i = 0; i < 5; i++) await h.login("wrong password!");
    expect((await h.login()).status).toBe(429);
    // wrong codes are refused without adding to the lock; the right one gets the owner back in
    expect((await h.req("POST", "/setup", {}, { code: "AAAAAAAA", password: "a code chosen password" })).status).toBe(400);
    const viaCode = await h.req("POST", "/setup", {}, { code, password: "a code chosen password" });
    expect(viaCode.status).toBe(200);
    expect((await h.req("GET", "/services", { cookie: old })).status).toBe(302);
    const fromCode = cookieOf(viaCode);
    expect((await h.req("GET", "/services", { cookie: fromCode })).status).toBe(200);

    for (let i = 0; i < 5; i++) await h.login("wrong password!");
    expect((await h.login("a code chosen password")).status).toBe(429);
    const ctx = { core, links: {} as never, session: { info: { id: "cli-1" } } as never };
    await serverCommands(h.owner)["server-set-password"]!({ password: "set over the daemon pipe" }, ctx);
    expect((await h.req("GET", "/services", { cookie: fromCode })).status).toBe(302);   // every session ended
    expect((await h.login("set over the daemon pipe")).status).toBe(200);   // and the lock is gone
  });

  it("server mode: Sign out ends this browser's session only; it needs the hub's Origin and JSON", async () => {
    const h = await hub(true);
    const mine = cookieOf(await h.login());
    const other = cookieOf(await h.login());
    // Every settings page carries the control.
    for (const path of ["/settings", "/allow", "/settings/trades", "/remote"]) {
      const page = await h.req("GET", path, { cookie: mine });
      expect(page.status, path).toBe(200);
      expect(page.body, path).toMatch(/<button type="button"[^>]* id="signout"[^>]*>Sign out<\/button>/);
    }
    expect((await h.req("GET", "/settings", { cookie: mine, "accept-language": "ko" })).body).toContain(">로그아웃</button>");

    // Refused without the hub's Origin, or without JSON: the session still works.
    const foreign = await h.req("POST", "/logout", { cookie: mine, origin: "https://evil.example.net" }, {});
    expect(foreign.status).toBe(403);
    expect(foreign.headers["set-cookie"]).toBeUndefined();
    expect((await h.req("POST", "/logout", { cookie: mine, origin: PUBLIC, "content-type": "text/plain" }, "{}")).status).toBe(415);
    expect((await h.req("GET", "/services", { cookie: mine })).status).toBe(200);
    // Not signed in: nothing to end.
    expect((await h.req("POST", "/logout", {}, {})).status).toBe(401);

    const out = await h.req("POST", "/logout", { cookie: mine, "x-forwarded-proto": "https" }, {});
    expect(out.status).toBe(200);
    expect(JSON.parse(out.body)).toEqual({ ok: true, next: "/login" });
    const expired = String(out.headers["set-cookie"]);
    expect(expired).toMatch(/^sb_admin=;/);
    expect(expired).toMatch(/Max-Age=0/);
    expect(expired).toMatch(/HttpOnly/);
    expect(expired).toMatch(/; Secure/);
    // The old cookie no longer opens pages (the server forgot it, not only the browser); the other browser stays in.
    expect((await h.req("GET", "/services", { cookie: mine })).status).toBe(302);
    expect((await h.req("GET", "/api/notices", { cookie: mine })).status).toBe(401);
    expect(h.srv.isOwner({ headers: { cookie: mine } } as never)).toBe(false);
    expect((await h.req("GET", "/services", { cookie: other })).status).toBe(200);
    // A new AdminAuth reading the file agrees (the session is gone on disk too).
    const reread = new AdminAuth(core.paths, clock);
    expect(reread.valid(mine.slice("sb_admin=".length))).toBe(false);
    expect(reread.valid(other.slice("sb_admin=".length))).toBe(true);
    const records = await core.audit.query({ effect: "admin" });
    expect(records.some((r) => r.tool === "admin_logout" && r.result?.ok === true)).toBe(true);
  });

  it("local mode has no Sign out: no control in the settings, and POST /logout is not a route", async () => {
    const cookie = await login();
    const page = await raw("GET", "/settings", { host, cookie });
    expect(page.status).toBe(200);
    expect(page.body).not.toContain('id="signout"');
    expect((await raw("POST", "/logout", { host, origin: `http://${host}`, cookie, "content-type": "application/json" }, "{}")).status).toBe(404);
    expect((await raw("GET", "/services", { host, cookie })).status).toBe(200);
  });

  it("server mode: the login cookie is Secure only over HTTPS (public host with x-forwarded-proto https)", async () => {
    const h = await hub(true);
    const tunnel = await h.login(OWNER_PASSWORD, { "x-forwarded-proto": "https" });
    const c = String(tunnel.headers["set-cookie"]);
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Lax/);
    expect(c).toMatch(/Max-Age=2592000/);
    expect(c).toMatch(/; Secure/);
    const lan = String((await h.login(OWNER_PASSWORD, { host: LAN, origin: `http://${LAN}` })).headers["set-cookie"]);
    expect(lan).toMatch(/SameSite=Lax/);
    expect(lan).not.toMatch(/Secure/);
  });

  it("server mode: /api/secrets refuses plain values, accepts sealed ones; the stored value equals the plaintext", async () => {
    const h = await hub(true);
    const cookie = cookieOf(await h.login());
    expect((await h.req("GET", "/api/transport-key")).status).toBe(401);
    const k = await h.req("GET", "/api/transport-key", { cookie });
    expect(k.status).toBe(200);
    const { jwk } = JSON.parse(k.body);
    expect(jwk).toEqual({ kty: "EC", crv: "P-256", x: expect.any(String), y: expect.any(String), mlkem: expect.any(String) });
    expect(JSON.parse((await h.req("GET", "/api/transport-key", { cookie })).body).jwk).toEqual(jwk);

    // through the public host (the tunnel) a plain value is refused and nothing is stored
    const plain = await h.req("POST", "/api/secrets", { cookie }, { connector: "echo", values: { token: FAKE } });
    expect(plain.status).toBe(400);
    expect(JSON.parse(plain.body).error).toMatch(/Reload the page/);
    expect(plain.body).not.toContain(FAKE);
    expect(core.vault.resolveField("echo", "default", "token")).toBeUndefined();

    // a sealed value is opened on the hub and stored as typed (ends trimmed as for plain values)
    const s = await seal(jwk, ` ${FAKE}\r\n`, sealContext("echo", "token"));
    const ok = await h.req("POST", "/api/secrets", { cookie }, { connector: "echo", sealed: { token: s } });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ stored: ["echo.default.token"] });
    expect(core.vault.resolveField("echo", "default", "token")!.value).toBe(FAKE);
    expect(core.redactor.redact(`x ${FAKE} y`)).not.toContain(FAKE);

    // the same envelope cannot be replayed into another key slot, and an altered one does not open
    const replay = await h.req("POST", "/api/secrets", { cookie }, { connector: "evil", sealed: { key: s } });
    expect(replay.status).toBe(400);
    expect(JSON.parse(replay.body).error).toMatch(/could not be opened/);
    const ct = Buffer.from(s.ct, "base64url"); ct[0] = ct[0]! ^ 1;
    const altered = await h.req("POST", "/api/secrets", { cookie }, { connector: "echo", profile: "alt", sealed: { token: { ...s, ct: ct.toString("base64url") } } });
    expect(altered.status).toBe(400);
    expect(core.vault.resolveField("evil", "default", "key")).toBeUndefined();
    expect(core.vault.list("echo").map((e) => e.profile)).toEqual(["default"]);
    for (const r of [replay, altered]) expect(r.body).not.toContain(s.ct.slice(0, 16));
    const records = JSON.stringify(await core.audit.query({ effect: "admin" }));
    expect(records).toContain("echo.default.token");
    expect(records).not.toContain(FAKE);
    expect(records).not.toContain(s.ct.slice(0, 16));

    // a LAN host over plain HTTP has no WebCrypto in the browser, and its requests never cross the tunnel: plain works
    const lan = await h.req("POST", "/api/secrets", { cookie, host: LAN, origin: `http://${LAN}` }, { connector: "echo", profile: "lan", values: { token: FAKE } });
    expect(lan.status).toBe(200);
    // the page seals before sending: required on the public host, whenever it can on a LAN host
    const page = (await h.req("GET", "/secrets/echo", { cookie })).body;
    expect(page).toContain('data-seal="required"');
    expect(page).toContain("const sealValue = ");
    expect(page).toContain("/api/transport-key");
    expect(() => new Function(page.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1]!)).not.toThrow();   // parses
    expect((await h.req("GET", "/secrets/echo", { cookie, host: LAN })).body).toContain('data-seal="optional"');
  });

  it("secret_entry lan_only: key entry from the public host is refused with the reason; from a LAN host it works", async () => {
    writeFileSync(core.paths.config, "server:\n  secret_entry: lan_only\n");
    core.config.reload();
    expect(core.config.get().server.secret_entry).toBe("lan_only");
    const h = await hub(true);
    const cookie = cookieOf(await h.login());
    const { jwk } = JSON.parse((await h.req("GET", "/api/transport-key", { cookie })).body);
    const body = { connector: "echo", sealed: { token: await seal(jwk, FAKE, sealContext("echo", "token")) } };
    const refused = await h.req("POST", "/api/secrets", { cookie }, body);
    expect(refused.status).toBe(403);
    const why = JSON.parse(refused.body).error;
    expect(why).toContain("server.secret_entry: lan_only");
    expect(why).toMatch(/LAN address/);
    expect(core.vault.resolveField("echo", "default", "token")).toBeUndefined();
    // the form is not offered on the public host; the page says why
    const page = await h.req("GET", "/secrets/echo", { cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("server.secret_entry: lan_only");
    expect(page.body).not.toContain("data-field=");
    expect((await h.req("GET", "/secrets/echo", { cookie, "accept-language": "ko" })).body).toContain("내부망 주소");
    // from a LAN host the form is there and saving works
    expect((await h.req("GET", "/secrets/echo", { cookie, host: LAN })).body).toContain('data-field="token"');
    const lan = await h.req("POST", "/api/secrets", { cookie, host: LAN, origin: `http://${LAN}` }, body);
    expect(lan.status).toBe(200);
    expect(core.vault.resolveField("echo", "default", "token")!.value).toBe(FAKE);
  });

  it("a tunnel that rewrites Host to a local name is still treated as the tunnel when the Origin is a remote https one", async () => {
    const h = await hub(true);
    const cookie = cookieOf(await h.login());
    const local = `127.0.0.1:${h.port()}`;
    // Host rewritten to the loopback name, Origin still the public page: plain values are refused, nothing is stored
    const plain = await h.req("POST", "/api/secrets", { cookie, host: local, origin: PUBLIC }, { connector: "echo", values: { token: FAKE } });
    expect(plain.status).toBe(400);
    expect(JSON.parse(plain.body).error).toMatch(/Reload the page/);
    expect(core.vault.resolveField("echo", "default", "token")).toBeUndefined();
    // a sealed value still works that way
    const { jwk } = JSON.parse((await h.req("GET", "/api/transport-key", { cookie })).body);
    const sealed = { connector: "echo", sealed: { token: await seal(jwk, FAKE, sealContext("echo", "token")) } };
    expect((await h.req("POST", "/api/secrets", { cookie, host: local, origin: PUBLIC }, sealed)).status).toBe(200);
    // plain-HTTP LAN origin and https://localhost stay plain
    const lan = await h.req("POST", "/api/secrets", { cookie, host: LAN, origin: `http://${LAN}` }, { connector: "echo", profile: "lan", values: { token: FAKE } });
    expect(lan.status).toBe(200);
    const tls = await h.req("POST", "/api/secrets", { cookie, host: local, origin: `https://localhost:${h.port()}` }, { connector: "echo", profile: "tls", values: { token: FAKE } });
    expect(tls.status).toBe(200);
    // under lan_only the same rewritten request is refused before anything is read
    writeFileSync(core.paths.config, "server:\n  secret_entry: lan_only\n");
    core.config.reload();
    const blocked = await h.req("POST", "/api/secrets", { cookie, host: local, origin: PUBLIC }, sealed);
    expect(blocked.status).toBe(403);
    expect(JSON.parse(blocked.body).error).toContain("server.secret_entry: lan_only");
    // the page (no Origin on a navigation) carries the lan_only flag, so an https page outside localhost refuses itself
    const page = (await h.req("GET", "/secrets/echo", { cookie, host: local })).body;
    expect(page).toContain("data-lanonly=");
    expect(page).toContain('location.protocol === "https:"');
  });

  it("a fresh hub shows the setup page with the CLI command to print a new code", async () => {
    const h = await hub(false);
    const root = await h.req("GET", "/");
    expect(root.status).toBe(302);
    const setup = await h.req("GET", root.headers.location);
    expect(setup.status).toBe(200);
    expect(setup.body).toContain("sonbal server setup-code");
    expect(setup.body).toContain('autocomplete="new-password"');
    expect((await h.req("GET", "/setup")).body).toContain("sonbal server setup-code");
    expect((await h.req("POST", "/login", {}, { password: OWNER_PASSWORD })).status).toBe(409);

    const code = h.owner.newSetupCode();
    const short = await h.req("POST", "/setup", {}, { code, password: "short" });
    expect(short.status).toBe(400);
    expect(short.body).toMatch(/8 characters/);
    const wrong = await h.req("POST", "/setup", {}, { code: "AAAAAAAA", password: OWNER_PASSWORD });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toContain("sonbal server setup-code");
    const done = await h.req("POST", "/setup", {}, { code, password: OWNER_PASSWORD, next: "/inbox" });
    expect(done.status).toBe(200);
    expect(JSON.parse(done.body)).toEqual({ ok: true, next: "/inbox" });
    const cookie = cookieOf(done);
    expect((await h.req("GET", "/inbox", { cookie })).status).toBe(200);
    expect((await h.req("GET", "/login")).body).toContain('autocomplete="current-password"');

    // a new code replaces the password and signs every browser out
    const reset = await h.req("POST", "/setup", {}, { code: h.owner.newSetupCode(), password: "another long password" });
    expect(reset.status).toBe(200);
    expect((await h.req("GET", "/inbox", { cookie })).status).toBe(302);
    expect((await h.req("GET", "/inbox", { cookie: cookieOf(reset) })).status).toBe(200);
    const records = JSON.stringify(await core.audit.query({ effect: "admin" }));
    expect(records).toContain("admin_setup");
    expect(records).not.toContain(OWNER_PASSWORD);
  });

  it("server mode over plain HTTP (a LAN host) shows the banner 'This connection is not encrypted. The tunnel address (HTTPS) is recommended.'; over HTTPS it does not", async () => {
    const h = await hub(true);
    expect((await h.req("GET", "/login", { host: LAN })).body).toContain(BANNER);
    expect((await h.req("GET", "/login")).body).not.toContain(BANNER);
    const cookie = cookieOf(await h.login());
    expect((await h.req("GET", "/services", { host: LAN, cookie })).body).toContain(BANNER);
    expect((await h.req("GET", "/services", { cookie })).body).not.toContain(BANNER);
    expect((await h.req("GET", "/login", { host: LAN, "accept-language": "ko" })).body).toContain("암호화되지 않은 연결입니다");
  });
});

describe("admin page", () => {
  it("a one-time link sets a session cookie and cannot be reused", async () => {
    const url = admin.links.secretUrl("echo");
    const r1 = await fetch(url, { redirect: "manual" });
    expect(r1.status).toBe(302);
    expect(r1.headers.get("set-cookie")).toMatch(/sb_admin=/);
    expect(r1.headers.get("set-cookie")).toMatch(/HttpOnly/);
    expect(r1.headers.get("set-cookie")).toMatch(/SameSite=Strict/);
    expect(r1.headers.get("location")).toBe("/secrets/echo");
    expect((await fetch(url, { redirect: "manual" })).status).toBe(401);
  });

  it("approval links are one-time links to the To do page, with the approval id as the fragment", async () => {
    const url = admin.links.approvalUrl("abc_1-2");
    const r1 = await fetch(url, { redirect: "manual" });
    expect(r1.status).toBe(302);
    expect(r1.headers.get("location")).toBe("/inbox#abc_1-2");
    expect((await fetch(url, { redirect: "manual" })).status).toBe(401);
    const r2 = await fetch(admin.links.approvalUrl(), { redirect: "manual" });
    expect(r2.headers.get("location")).toBe("/inbox");
    // the page needs the session cookie like every other page
    expect((await raw("GET", "/inbox", { host })).status).toBe(401);
    const page = await raw("GET", "/inbox", { host, cookie: String(r2.headers.get("set-cookie")).split(";")[0]! });
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
  });

  it("expired links are refused", async () => {
    const url = admin.links.secretUrl("echo");
    clock.advance(11 * 60_000);
    expect((await fetch(url, { redirect: "manual" })).status).toBe(401);
  });

  it("pages need the cookie and say what to do", async () => {
    const r = await raw("GET", "/services", { host });
    expect(r.status).toBe(401);
    expect(r.body).toContain("sonbal open");
    expect((await raw("GET", "/api/notices", { host })).status).toBe(401);
    expect((await raw("GET", "/services", { host, cookie: "sb_admin=nope" })).status).toBe(401);
  });

  it("wrong Host and cross-origin POST are refused", async () => {
    expect((await raw("GET", "/services", { host: "evil.example" })).status).toBe(403);
    expect((await raw("GET", "/health", { host: `evil.example:${port}` })).status).toBe(403);
    const cookie = await login();
    const body = { connector: "echo", profile: "default", values: { token: FAKE } };
    expect((await post(cookie, body, { origin: "https://evil.example" })).status).toBe(403);
    const noOrigin = await raw("POST", "/api/secrets", { host, cookie, "content-type": "application/json" }, JSON.stringify(body));
    expect(noOrigin.status).toBe(403);
    expect(core.vault.resolveField("echo", "default", "token")).toBeUndefined();
  });

  it("accepts localhost as Host and Origin", async () => {
    const cookie = await login();
    const h = `localhost:${port}`;
    expect((await raw("GET", "/health", { host: h })).status).toBe(200);
    const r = await raw("POST", "/api/secrets", { host: h, origin: `http://${h}`, cookie, "content-type": "application/json" },
      JSON.stringify({ connector: "echo", values: { token: FAKE } }));
    expect(r.status).toBe(200);
  });

  it("storing a key updates the vault, audit and tool list without echoing", async () => {
    const cookie = await login();
    let changed = 0;
    core.vault.on("changed", () => changed++);
    const r = await post(cookie, { connector: "echo", profile: "default", values: { token: FAKE } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ stored: ["echo.default.token"] });
    expect(r.body).not.toContain(FAKE);
    expect(core.vault.resolveField("echo", "default", "token")!.value).toBe(FAKE);
    expect(core.vault.list("echo")[0]!.source).toBe("admin");
    expect(changed).toBe(1);
    const page = await raw("GET", "/secrets/echo", { host, cookie });
    expect(page.body).not.toContain(FAKE);
    expect(page.body).toContain("Stored (type only to change it)");
    const records = await core.audit.query({ effect: "admin" });
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain(FAKE);
    expect(core.redactor.redact(`x ${FAKE} y`)).not.toContain(FAKE);
    expect(readFileSync(join(core.paths.state, "admin-sessions.json"), "utf8")).not.toContain(cookie.split("=")[1]!);
  });

  it("empty values are skipped and a profile name is validated", async () => {
    const cookie = await login();
    expect((await post(cookie, { connector: "echo", values: { token: "" } })).status).toBe(400);
    const bad = await post(cookie, { connector: "echo", profile: "a.b", values: { token: FAKE } });
    expect(bad.status).toBe(400);
    expect(core.vault.list("echo")).toEqual([]);
    const ok = await post(cookie, { connector: "echo", profile: "work", values: { token: FAKE } });
    expect(JSON.parse(ok.body).stored).toEqual(["echo.work.token"]);
  });

  it("pasted keys lose spaces and line breaks at either end; a value of only spaces counts as empty", async () => {
    const cookie = await login();
    const r = await post(cookie, { connector: "echo", values: { token: ` ${FAKE}\r\n` } });
    expect(r.status).toBe(200);
    expect(core.vault.resolveField("echo", "default", "token")!.value).toBe(FAKE);
    expect((await post(cookie, { connector: "echo", profile: "work", values: { token: " \n " } })).status).toBe(400);
  });

  it("each secret field has a show/hide button and a character count; the submit button stays the form's submit", async () => {
    const cookie = await login();
    const form = (await raw("GET", "/secrets/echo", { host, cookie })).body;
    expect(form).toContain('data-eye="f_token"');
    expect(form).toContain('aria-pressed="false"');
    expect(form).toContain('data-count="f_token"');
    expect(form).toContain('data-chars="{n} characters entered"');
    expect(form).toContain("button[type=\"submit\"]");
    const ko = (await raw("GET", "/secrets/echo", { host, cookie, "accept-language": "ko" })).body;
    expect(ko).toContain(">보기</button>");
  });

  it("unknown connector or undeclared field is a 400 with the list", async () => {
    const cookie = await login();
    const a = await post(cookie, { connector: "nope", values: { token: FAKE } });
    expect(a.status).toBe(400);
    expect(JSON.parse(a.body).connectors).toContain("echo");
    const b = await post(cookie, { connector: "echo", values: { password: FAKE } });
    expect(b.status).toBe(400);
    expect(JSON.parse(b.body).fields).toEqual(["token", "key_expires"]);
    expect(b.body).not.toContain(FAKE);
    expect((await raw("POST", "/api/secrets", { host, origin: `http://${host}`, cookie, "content-type": "text/plain" }, "x")).status).toBe(415);
    // local mode has no transport key: sealed values are refused, and the key route does not exist
    expect((await post(cookie, { connector: "echo", sealed: { token: {} } })).status).toBe(400);
    expect((await raw("GET", "/api/transport-key", { host, cookie })).status).toBe(404);
  });

  it("the key form uses a password field, escapes values and the list shows state", async () => {
    const cookie = await login();
    const form = (await raw("GET", "/secrets/echo?profile=work", { host, cookie })).body;
    expect(form).toContain('type="password"');
    expect(form).toContain('value="work"');
    const list = (await raw("GET", "/services", { host, cookie })).body;
    expect(list).toContain("echo");
    expect((await raw("GET", "/secrets/missing", { host, cookie })).status).toBe(404);
    expect((await raw("GET", "/services", { host, cookie, "accept-language": "ko-KR,ko" })).body).toContain("<h1>서비스</h1>");
  });

  it("the key list leaves out bundles: their keys belong to their members", async () => {
    const cookie = await login();
    expect(core.registry.add("pack", "sonbal: 1\nid: pack\nkind: bundle\ntitle: Pack of echoes\nmembers: [echo]\n")).toMatchObject({ ok: true });
    const list = (await raw("GET", "/services", { host, cookie })).body;
    expect(list).toContain("echo");
    expect(list).not.toContain("Pack of echoes");
  });

  it("escapes notices, connector titles, labels and help in every page", async () => {
    const cookie = await login();
    await core.notices.add({ kind: "secret_raw", message: "<img src=x onerror=1>" });
    const index = (await raw("GET", "/inbox", { host, cookie })).body + (await raw("GET", "/services", { host, cookie })).body;
    expect(index).toContain("&lt;img src=x onerror=1&gt;");
    expect(index).not.toContain("<img src=x");
    expect(index).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(index).not.toContain("<b>Evil");
    const form = (await raw("GET", "/secrets/evil", { host, cookie })).body;
    expect(form).toContain("&lt;i&gt;Lbl&lt;/i&gt;");
    expect(form).toContain("&lt;u&gt;h&lt;/u&gt;");
    expect(form).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(form).not.toMatch(/<(i|u|b)>(Lbl|h|Evil)/);
  });

  it("esc escapes the five HTML characters", () => {
    expect(esc(`<a href="x">&'`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
  });

  it("an invalid profile on the form is an error, not a silent default", async () => {
    const r = await raw("GET", "/secrets/echo?profile=a.b", { host, cookie: await login() });
    expect(r.status).toBe(400);
    expect(r.body).toContain("Invalid profile");
    expect(r.body).not.toContain('type="password"');
  });

  it("a fields filter that matches nothing says so and lists the names", async () => {
    const r = await raw("GET", "/secrets/echo?fields=nope,zip", { host, cookie: await login() });
    expect(r.status).toBe(400);
    expect(r.body).toContain("nope, zip");
    expect(r.body).toContain("token");
    expect(r.body).not.toContain("needs no keys");
  });

  it("a later failing store keeps the audit and reports what was already saved", async () => {
    const cookie = await login();
    const orig = core.vault.set.bind(core.vault);
    let n = 0;
    core.vault.set = async (...a: Parameters<typeof orig>) => {
      if (++n === 2) throw new Error("disk full");
      return orig(...a);
    };
    const r = await post(cookie, { connector: "evil", values: { key: FAKE, other: "otherValue123" } });
    expect(r.status).toBe(503);
    expect(JSON.parse(r.body).stored).toEqual(["evil.default.key"]);
    const records = await core.audit.query({ effect: "admin" });
    expect(JSON.stringify(records)).toContain("evil.default.key");
    expect(JSON.stringify(records)).toContain("disk full");
  });

  it("a body over the limit gets 413", async () => {
    const r = await raw("POST", "/api/secrets", { host, origin: `http://${host}`, cookie: await login(), "content-type": "application/json" }, "x".repeat(200_000));
    expect(r.status).toBe(413);
  });

  it("refuses to build links before the port is known", () => {
    port = 0;
    expect(() => admin.links.secretUrl("echo")).toThrow(/not ready/i);
  });

  it("lists notices", async () => {
    await core.notices.add({ kind: "secret_raw", message: "hello notice" });
    expect((await raw("GET", "/api/notices", { host, cookie: await login() })).body).toContain("hello notice");
    expect((await raw("GET", "/inbox", { host, cookie: await login() })).body).toContain("hello notice");
  });

  it("builds links with the current port and opens through the injected opener", async () => {
    const url = admin.links.secretUrl("echo", "work", ["token"]);
    expect(url.startsWith(`http://127.0.0.1:${port}/?t=`)).toBe(true);
    const r = await fetch(url, { redirect: "manual" });
    expect(r.headers.get("location")).toBe("/secrets/echo?profile=work&fields=token");
    expect(await admin.links.open(url)).toBe(true);
    expect(opened).toEqual([url]);
  });

  it("health answers without a session", async () => {
    expect(JSON.parse((await raw("GET", "/health", { host })).body).ok).toBe(true);
  });
});

describe("AdminAuth and open", () => {
  it("sessions survive a restart as hashes, with their scope", () => {
    const a = new AdminAuth(core.paths, clock);
    const cookie = a.newSession("full");
    const keys = a.newSession("keys");
    expect(new AdminAuth(core.paths, clock).valid(cookie)).toBe(true);
    expect(new AdminAuth(core.paths, clock).scopeOf(cookie)).toBe("full");
    expect(new AdminAuth(core.paths, clock).scopeOf(keys)).toBe("keys");
    expect(new AdminAuth(core.paths, clock).valid(`${cookie}x`)).toBe(false);
    expect(new AdminAuth(core.paths, clock).valid(undefined)).toBe(false);
  });

  it("a damaged admin-sessions.json is repaired and reported, not silently empty", () => {
    const repairs: StateRepair[] = [];
    const file = join(core.paths.state, "admin-sessions.json");
    const a = new AdminAuth(core.paths, clock);
    const first = a.newSession("full");
    const second = a.newSession("keys");   // the first save becomes .bak
    expect(stuck.writes).toContain(file);
    writeFileSync(file, "{ torn");
    const again = new AdminAuth(core.paths, clock, (r) => repairs.push(r));
    expect(again.valid(first)).toBe(true);   // restored from .bak (which has the first session only)
    expect(again.valid(second)).toBe(false);
    expect(repairs).toHaveLength(1); expect(repairs[0]).toMatchObject({ file, kind: "restored" });
    expect(readdirSync(core.paths.state).some((n) => n.startsWith("admin-sessions.json.corrupt-"))).toBe(true);
    // Without a previous version it starts empty, and says so.
    writeFileSync(file, Buffer.alloc(40));
    for (const n of readdirSync(core.paths.state)) if (n === "admin-sessions.json.bak") writeFileSync(join(core.paths.state, n), "x");
    const reps2: StateRepair[] = [];
    expect(new AdminAuth(core.paths, clock, (r) => reps2.push(r)).valid(first)).toBe(false);
    expect(reps2).toHaveLength(1); expect(reps2[0]).toMatchObject({ kind: "reset" });
  });

  it("a damaged admin-sessions.json that cannot be set aside is kept: sessions work in memory, nothing is written over it", () => {
    const file = join(core.paths.state, "admin-sessions.json");
    writeFileSync(file, "garbage");
    stuck.on = true;
    const a = new AdminAuth(core.paths, clock);
    stuck.writes.length = 0;
    const cookie = a.newSession("full");
    expect(a.valid(cookie)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("garbage");
    expect(stuck.writes).not.toContain(file);
    stuck.copyFails = false;   // set aside works again: the next save goes on
    const second = a.newSession("keys");
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(2);
    expect(a.valid(second)).toBe(true);
    stuck.on = false; stuck.copyFails = true;
  });

  it("clear and sign-out leave no .bak that could bring revoked sessions back", () => {
    const file = join(core.paths.state, "admin-sessions.json");
    const a = new AdminAuth(core.paths, clock);
    const full = a.newSession("full"); const other = a.newSession("full");   // the second save keeps the first as .bak
    a.end(other);
    expect(readdirSync(core.paths.state)).not.toContain("admin-sessions.json.bak");
    a.clear();
    expect(readdirSync(core.paths.state)).not.toContain("admin-sessions.json.bak");
    writeFileSync(file, "{ torn");   // damaged later: nothing to restore the revoked sessions from
    expect(new AdminAuth(core.paths, clock).valid(full)).toBe(false);
  });

  it("a revoke while the damaged file is held still deletes the .bak, so the revoked sessions do not come back", () => {
    const file = join(core.paths.state, "admin-sessions.json");
    const a = new AdminAuth(core.paths, clock);
    const old = a.newSession("full"); a.newSession("full");   // the second save keeps the first as .bak
    expect(readdirSync(core.paths.state)).toContain("admin-sessions.json.bak");
    writeFileSync(file, "garbage");
    stuck.on = true;
    const held = new AdminAuth(core.paths, clock);   // damaged and cannot be set aside: writes are held
    held.clear();
    stuck.on = false;
    expect(readFileSync(file, "utf8")).toBe("garbage");
    expect(readdirSync(core.paths.state)).not.toContain("admin-sessions.json.bak");
    expect(new AdminAuth(core.paths, clock).valid(old)).toBe(false);   // restart: nothing to restore them from
  });

  it("a .bak that cannot be deleted on revoke is logged, and the revoke does not throw", () => {
    const warns: string[] = [];
    const a = new AdminAuth(core.paths, clock, undefined, { warn: (m) => warns.push(m) });
    a.newSession("full"); a.newSession("full");
    stuck.rmFails = true;
    try { expect(() => a.clear()).not.toThrow(); } finally { stuck.rmFails = false; }
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("admin-sessions.json.bak could not be deleted (EBUSY)");
  });

  it("a stored session without a scope (written before scopes) counts as keys", () => {
    const a = new AdminAuth(core.paths, clock);
    const cookie = a.newSession("full");
    const file = join(core.paths.state, "admin-sessions.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
    writeFileSync(file, JSON.stringify(stored.map(({ scope: _s, ...rest }) => rest)));
    expect(new AdminAuth(core.paths, clock).scopeOf(cookie)).toBe("keys");
  });

  it("sessions expire after seven days", () => {
    const a = new AdminAuth(core.paths, clock);
    const cookie = a.newSession("full");
    clock.advance(6 * 86_400_000);
    expect(a.valid(cookie)).toBe(true);
    clock.advance(2 * 86_400_000);
    expect(a.valid(cookie)).toBe(false);
  });

  it("picks the opener per platform", () => {
    expect(openCommand("http://x", "win32").file).toBe("rundll32");
    expect(openCommand("http://x", "darwin").file).toBe("open");
    expect(openCommand("http://x", "linux").file).toBe("xdg-open");
  });
});

describe("admin traffic and the lifecycle", () => {
  it("an admin request in flight counts as work and releases it when done", async () => {
    const idle: string[] = [];
    const lc = new Lifecycle({ idleMs: () => 1000, alwaysOn: () => false, onIdle: () => { idle.push("x"); } });
    const tracked = createAdmin(core, new Toolset(core), { port: () => port, track: (p) => lc.track(p) });
    server.removeAllListeners("request");
    server.on("request", tracked.handler);
    const cookie = await (async () => {
      const r = await fetch(tracked.links.adminUrl(), { redirect: "manual" });
      return String(r.headers.get("set-cookie")).split(";")[0]!;
    })();
    expect(lc.inflight()).toBe(0);
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/api/secrets",
        headers: { host, origin: `http://${host}`, cookie, "content-type": "application/json" } }, (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", reject);
      req.write("{");
      waitFor(() => lc.inflight() === 1).then(() => req.end("}"), reject);
    });
    await waitFor(() => lc.inflight() === 0);
  });
});

describe("admin: locks page", () => {
  const jsonPost = (cookie: string, body: unknown, extra: Record<string, string> = {}) =>
    raw("POST", "/api/locks", { host, origin: `http://${host}`, cookie, "content-type": "application/json", ...extra }, JSON.stringify(body));

  it("lists every lockable key with its config.yaml value, strict value and lock state; english and korean", async () => {
    const cookie = await login();
    const page = await raw("GET", "/locks", { host, cookie });
    expect(page.status).toBe(200);
    for (const k of Object.keys(LOCKABLE)) expect(page.body).toContain(`data-key="${k}"`);
    expect(page.body).toContain("only here");
    expect(page.body).toContain('href="/locks"');
    expect(page.body).toMatch(/<input type="checkbox" class="sw" data-lock="files\.save"[^>]*>/);
    expect(page.body).not.toMatch(/<input type="checkbox" class="sw" data-lock="[^"]*"[^>]*\bdisabled\b/);
    const ko = await raw("GET", "/locks", { host, cookie, "accept-language": "ko" });
    expect(ko.body).toContain("이 화면에서만 풀 수 있습니다");
    for (const strict of new Set(Object.values(LOCKABLE))) expect(ko.body, `a word for ${strict}`).not.toContain(`잠그면: ${strict}<`);
  });

  it("marks no lock as not enforced (secret_scope and plugin_sandbox are read now), and notes the policy.writes caveat; english and korean", async () => {
    const cookie = await login();
    const en = (await raw("GET", "/locks", { host, cookie })).body;
    expect(en).not.toContain("not enforced yet");
    expect(en).toContain("itself declares a sending request to be a read");
    const ko = (await raw("GET", "/locks", { host, cookie, "accept-language": "ko" })).body;
    expect(ko).not.toContain("아직 적용되지 않음");
    expect(ko).toContain("스스로 조회라고 적어 둔 요청");
  });

  it("renderer plugins: listed under Services; under a locked policy.extensions confirm one waits until a full session confirms it", async () => {
    const src = mkdtempSync(join(tmpdir(), "admin-plugin-"));
    writeFileSync(join(src, "plugin.yaml"), "id: demo-r\nkind: web_renderer\nlabel: Demo R\nentry: index.mjs\nkeys:\n  token: { label: Token }\n");
    writeFileSync(join(src, "index.mjs"), "export async function render() { return null; }");
    core.plugins.store.install(src);
    const cookie = await login();
    try {
      expect((await jsonPost(cookie, { key: "policy.extensions", locked: true })).status).toBe(200);
      const page = (await raw("GET", "/services", { host, cookie })).body;
      expect(page).toContain("Page reading plugins");
      expect((await raw("GET", "/inbox", { host, cookie })).body).toContain('data-plugin="demo-r"');
      const post = (body: unknown) => raw("POST", "/api/plugins/confirm", { host, origin: `http://${host}`, cookie, "content-type": "application/json" }, JSON.stringify(body));
      expect((await post({ id: "nope" })).status).toBe(404);
      expect((await post({ id: "demo-r" })).status).toBe(200);
      expect(core.plugins.store.get("demo-r")?.confirmed_at).toBeDefined();
      expect((await raw("GET", "/inbox", { host, cookie })).body).not.toContain('data-plugin="demo-r"');
      expect((await raw("GET", "/services", { host, cookie })).body).toContain('href="/secrets/plugin-demo-r"');
      expect((await raw("GET", "/secrets/plugin-demo-r", { host, cookie })).status).toBe(200);
    } finally {
      await jsonPost(cookie, { key: "policy.extensions", locked: false });
      core.plugins.store.remove("demo-r");
    }
  });

  it("external MCP servers: listed with their state; under policy.extensions confirm one waits until a full session confirms it", async () => {
    const cookie = await login();
    expect((await jsonPost(cookie, { key: "policy.extensions", locked: true })).status).toBe(200);
    expect(core.registry.add("fxm", fixtureDef("fxm")).ok).toBe(true);
    try {
      await waitFor(() => core.mcpCatalog.get("fxm") !== undefined);
      const page = (await raw("GET", "/services", { host, cookie })).body;
      expect(page).toContain("MCP server, ");
      expect((await raw("GET", "/inbox", { host, cookie })).body).toContain('data-mcp="fxm"');
      const post = (body: unknown) => raw("POST", "/api/mcp/confirm", { host, origin: `http://${host}`, cookie, "content-type": "application/json" }, JSON.stringify(body));
      expect((await post({ id: "nope" })).status).toBe(404);
      expect((await post({ id: "echo" })).status).toBe(404);
      expect((await post({ id: "fxm" })).status).toBe(200);
      await waitFor(() => (core.mcpCatalog.get("fxm")?.tools.length ?? 0) > 0, 20_000);
      expect((await raw("GET", "/inbox", { host, cookie })).body).not.toContain('data-mcp="fxm"');
      expect((await core.audit.query({})).some((r) => r.tool === "admin_mcp_confirm" && r.connector === "fxm")).toBe(true);
    } finally {
      await jsonPost(cookie, { key: "policy.extensions", locked: false });
      core.registry.remove("fxm");
    }
  }, 40_000);

  it("a locked vault: the locks page warns and disables every toggle, and a lock change answers 503", async () => {
    const locked = await testCore({ clock, lockedVault: true, user: { "echo.yaml": ECHO }, secrets: { "echo.default.key": "fakeKey1234567890" } });
      expect(locked.vault.state).toBe("locked");
    try {
      const other = createAdmin(locked, new Toolset(locked), { port: () => port, open: async () => true });
      server.removeAllListeners("request");
      server.on("request", other.handler);
      const cookie = String((await fetch(other.links.adminUrl(), { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
      const page = await raw("GET", "/locks", { host, cookie });
      expect(page.status).toBe(200);
      expect(page.body).toContain("The vault is locked");
      expect(page.body.match(/<input type="checkbox" class="sw" data-lock="[^"]*"[^>]*disabled/g)).toHaveLength(Object.keys(LOCKABLE).length);
      const ko = await raw("GET", "/locks", { host, cookie, "accept-language": "ko" });
      expect(ko.body).toContain("금고가 잠겨 있어");
      const post = await jsonPost(cookie, { key: "files.save", locked: true });
      expect(post.status).toBe(503);
      expect(JSON.parse(post.body).error).toContain("vault is locked");
    } finally {
      await locked.close();
    }
  });

  it("a keys session gets 403 and sees the page without toggles", async () => {
    const r = await fetch(admin.links.secretUrl("echo"), { redirect: "manual" });
    const keys = String(r.headers.get("set-cookie")).split(";")[0]!;
    const p = await jsonPost(keys, { key: "files.save", locked: true });
    expect(p.status).toBe(403);
    expect(core.locks.get()).toEqual({});
    expect((await raw("GET", "/locks", { host, cookie: keys })).body).toMatch(/<input type="checkbox" class="sw" data-lock="files\.save"[^>]*\bdisabled\b/);
  });

  it("a full session locks files.save: the effective config changes, the page shows it, the change is audited", async () => {
    const cookie = await login();
    expect(core.config.get().files.save).not.toBe("listed");
    const r = await jsonPost(cookie, { key: "files.save", locked: true });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true, locks: { "files.save": "listed" } });
    expect(core.config.get().files.save).toBe("listed");
    const page = await raw("GET", "/locks", { host, cookie });
    expect(page.body).toMatch(/data-key="files\.save"[^>]*data-locked="true"/);
    const rec = (await core.audit.query({ effect: "admin" })).filter((x) => x.tool === "lock");
    expect(rec.length).toBe(1);
    expect(JSON.stringify(rec[0])).toContain("files.save");
    // unlock again
    expect(JSON.parse((await jsonPost(cookie, { key: "files.save", locked: false })).body).locks).toEqual({});
    expect(core.config.get().files.save).not.toBe("listed");
  });

  it("refuses an unknown key, a non-boolean, foreign origin and non-JSON", async () => {
    const cookie = await login();
    expect((await jsonPost(cookie, { key: "server.public_url", locked: true })).status).toBe(400);
    expect((await jsonPost(cookie, { key: "files.save", locked: "yes" })).status).toBe(400);
    expect((await jsonPost(cookie, { key: "files.save", locked: true }, { origin: "https://evil.example" })).status).toBe(403);
    expect((await jsonPost(cookie, { key: "files.save", locked: true }, { "content-type": "text/plain" })).status).toBe(415);
    expect(core.locks.get()).toEqual({});
  });
});

describe("key expiry on the key entry page (design 8 section 7)", () => {
  it("takes a date with the keys, refuses a bad one, shows it on the main page, and drops it when new keys come without one", async () => {
    const cookie = await login();
    const page = await raw("GET", "/secrets/echo", { host, cookie });
    expect(page.body).toMatch(/data-field="key_expires"[^>]* type="date"/);
    // A four-digit year: Chrome moves on to the month after four digits only when max limits the year.
    expect(page.body).toMatch(/data-field="key_expires"[^>]* type="date" min="2000-01-01" max="9999-12-31"/);
    expect((await post(cookie, { connector: "echo", values: { token: FAKE, key_expires: "2026-13-40" } })).status).toBe(400);
    expect(core.vault.has("echo")).toBe(false);
    expect((await post(cookie, { connector: "echo", values: { token: FAKE, key_expires: "2000-01-31" } })).status).toBe(200);
    expect(core.vault.resolveField("echo", "default", "key_expires")?.value).toBe("2000-01-31");
    const main = await raw("GET", "/services", { host, cookie });
    expect(main.body).toMatch(/key expired on 2000-01-31/);
    // A date alone changes the date and keeps the keys.
    expect((await post(cookie, { connector: "echo", values: { key_expires: "2000-02-01" } })).status).toBe(200);
    expect(core.vault.resolveField("echo", "default", "token")?.value).toBe(FAKE);
    // New keys without a date: the old date belonged to the old keys.
    expect((await post(cookie, { connector: "echo", values: { token: "fakeEchoToken654321" } })).status).toBe(200);
    expect(core.vault.resolveField("echo", "default", "key_expires")).toBeUndefined();
  });
});

describe("admin: key backup page", () => {
  const send = (cookie: string, path: string, body: unknown) =>
    raw("POST", path, { host, origin: `http://${host}`, cookie, "content-type": "application/json" }, JSON.stringify(body));
  const PASS = "correct horse battery";

  it("makes a passphrase backup of every key and restores it (kept, then replaced); the passphrase may come sealed", async () => {
    await core.vault.set("echo", "default", "token", FAKE, { source: "cli", secret: true });
    const cookie = await login();
    const page = await raw("GET", "/backup", { host, cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('href="/backup"');
    expect(page.body).toContain('data-seal="0"');

    const made = await send(cookie, "/api/backup", { passphrase: PASS });
    expect(made.status).toBe(200);
    const m = JSON.parse(made.body) as { count: number; file: string; name: string };
    expect(m.count).toBe(1);
    expect(m.name).toMatch(/-keys-\d{4}-\d{2}-\d{2}\.json$/);
    expect(m.file).not.toContain(FAKE);
    expect(made.body).not.toContain(FAKE);

    await core.vault.set("echo", "default", "token", "changedEchoToken00", { source: "cli", secret: true });
    const kept = JSON.parse((await send(cookie, "/api/restore", { file_text: m.file, passphrase: PASS })).body);
    expect(kept).toMatchObject({ ok: true, added: 0, replaced: 0, kept: 1 });
    const { TransportKey } = await import("../../src/server/transport-key.js");
    const tk = await TransportKey.open(core.vault);
    const { seal, sealContext } = await import("../../src/server/transport-key.js");
    const sealed = await seal(tk.publicJwk(), PASS, sealContext("_backup", "passphrase"));
    const replaced = JSON.parse((await send(cookie, "/api/restore", { file_text: m.file, sealed, replace: true })).body);
    expect(replaced).toMatchObject({ ok: true, added: 0, replaced: 1, kept: 0 });
    expect(core.vault.resolveField("echo", "default", "token")?.value).toBe(FAKE);
    const notes = (await core.audit.query({ limit: 20 })).map((r) => r.note ?? "");
    expect(notes.some((n) => n.startsWith("made a key backup of 1 entries"))).toBe(true);
    expect(notes.some((n) => n.includes("1 replaced"))).toBe(true);
  });

  it("refuses a short or wrong passphrase", async () => {
    await core.vault.set("echo", "default", "token", FAKE, { source: "cli", secret: true });
    const cookie = await login();
    expect((await send(cookie, "/api/backup", { passphrase: "short" })).status).toBe(400);
    const m = JSON.parse((await send(cookie, "/api/backup", { passphrase: PASS })).body) as { file: string };
    const wrong = await send(cookie, "/api/restore", { file_text: m.file, passphrase: "not the passphrase" });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toContain("passphrase is wrong");
  });
});
