// The admin page's Browser control panel (design 5: 6.5 the pop-up list, 6.8 reloading the extension, 9.3 quiet sites,
// 9.4 the limits, 10.1 the hub's bindings): local mode adds a section to /browser, a hub gets a /browser page of its own.
import { readFileSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminAuth, COOKIE_NAME } from "../../src/admin/auth.js";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { HubBrowsers } from "../../src/server/browser-route.js";
import type { SessionInfo } from "../../src/core/types.js";
import type { Control } from "../../src/web/control/gate.js";
import { fakeClock } from "../helpers/clock.js";
import { nodeHub, type NodeHub } from "../helpers/node-hub.js";
import { testCore } from "../helpers/test-core.js";
import { browserControlSection } from "../../src/admin/browser-control.js";

afterEach(() => { vi.unstubAllEnvs(); });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

interface Local {
  core: Awaited<ReturnType<typeof testCore>>;
  host: string;
  cookie: string;
  get(path: string, cookie?: string): Promise<{ status: number; body: string }>;
  post(body: unknown, o?: { cookie?: string; origin?: string }): Promise<{ status: number; body: string }>;
  calls: string[];
  keysCookie(): Promise<string>;
}

async function local(o: { control?: boolean } = {}): Promise<Local> {
  const core = await testCore({ clock: fakeClock() });
  let port = 0;
  const admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true });
  const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler);
  const server: Server = started.server;
  port = started.port;
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await core.close(); });
  const host = `127.0.0.1:${port}`;
  const calls: string[] = [];
  if (o.control !== false) {
    const session = {
      id: "s0a1b2c3d4e5", key: { client: "claude-code", name: "default" }, backend: { label: "Chrome 157 (your browser)" },
      ownedTabs: () => [1, 2], idleSince: () => core.clock.now() - 90_000,
      end: async () => { calls.push("end"); },
    };
    core.control = {
      sessions: {
        list: () => [session],
        popupSites: () => ({ b1: ["shop.example"] }),
        resetPopups: async () => { calls.push("popups"); return { sites: 1, now: 1, pending: 0 }; },
        restart: async (r: unknown) => { calls.push(`restart ${JSON.stringify(r)}`); return { extension: { told: 1, reconnected: 1 } }; },
      },
    } as unknown as Control;
  }
  const raw = (method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { out += c; });
        res.on("end", () => resolve({ status: res.statusCode!, body: out }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const r = await fetch(admin.links.adminUrl(), { redirect: "manual" });
  const cookie = String(r.headers.get("set-cookie")).split(";")[0]!;
  return {
    core, host, cookie, calls,
    keysCookie: async () => String((await fetch(admin.links.secretUrl("x"), { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!,
    get: (path, c = cookie) => raw("GET", path, { host, cookie: c }),
    post: (body, p = {}) => raw("POST", "/api/browser-control", { host, origin: p.origin ?? `http://${host}`, cookie: p.cookie ?? cookie, "content-type": "application/json" }, JSON.stringify(body)),
  };
}

describe("admin: browser control (local)", () => {
  it("a session's line says the app, the browser and when it was last used in plain words", () => {
    const v = { mode: "hub", own: false, running: true, sessions: [{ id: "a", name: "shop", client: "attached|claude-code via Desk", backend: "Desk (attached PC)", idle_s: 1_747 }, { id: "b", name: "x", client: "claude-code", backend: "the hub's own browser", idle_s: 5 }],
      usable: [], popups: {}, quiet_sites: [], limits: { block_admin: false, run_permissions: "off", upload_dirs: [], check_origin: true, file_urls: "allow", cert_pass: "ask", popups: "allow" } } as never;
    const plain = browserControlSection("ko", v, true).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(plain).toContain("shop claude-code PC Desk · 마지막 사용 29분 전");
    expect(plain).toContain("허브 자신의 브라우저 · 마지막 사용 방금");
  });

  it("shows the sessions, the pop-up sites, the quiet sites and the limits under the extension page", async () => {
    const l = await local();
    const page = await l.get("/browser");
    expect(page.status).toBe(200);
    expect(page.body).toContain("Browser control");
    expect(page.body).toContain("default");
    expect(page.body).toContain("claude-code");
    expect(page.body).toContain("Chrome 157 (your browser)");
    expect(page.body).toContain('data-id="s0a1b2c3d4e5"');
    expect(page.body).toContain("shop.example");
    expect(page.body).toContain('data-act="popups_reset"');
    expect(page.body).toContain('data-act="reload_extension"');
    expect(page.body).toContain('name="quiet_sites"');
    expect(page.body).toContain("browser.block_admin");
    expect(page.body).toContain("config.yaml");
    const api = JSON.parse((await l.get("/api/browser-control")).body) as Record<string, unknown>;
    expect(api).toMatchObject({
      mode: "local", running: true,
      sessions: [{ id: "s0a1b2c3d4e5", name: "default", client: "claude-code", backend: "Chrome 157 (your browser)", tabs: 2, idle_s: 90 }],
      popups: { b1: ["shop.example"] }, quiet_sites: [],
      limits: { block_admin: false, run_permissions: "full", upload_dirs: [], check_origin: false, file_urls: "allow", cert_pass: "normal", popups: "work_sites" },
    });
  });

  it("says when browser control is not running", async () => {
    const l = await local({ control: false });
    const page = await l.get("/browser");
    expect(page.body).toContain("Browser control is not running");
    expect(JSON.parse((await l.get("/api/browser-control")).body)).toMatchObject({ running: false, sessions: [] });
    const r = await l.post({ action: "popups_reset" });
    expect(r.status).toBe(409);
  });

  it("saves quiet sites to config.yaml, refuses a bad one, and audits the change", async () => {
    const l = await local();
    const ok = await l.post({ action: "quiet_sites", sites: ["bank.example", "*.ticket.example"] });
    expect(ok.status).toBe(200);
    expect(l.core.config.get().browser.quiet_sites).toEqual(["bank.example", "*.ticket.example"]);
    expect(readFileSync(l.core.paths.config, "utf8")).toContain("ticket.example");
    const bad = await l.post({ action: "quiet_sites", sites: ["https://bad example/"] });
    expect(bad.status).toBe(400);
    expect(l.core.config.get().browser.quiet_sites).toEqual(["bank.example", "*.ticket.example"]);
    const clear = await l.post({ action: "quiet_sites", sites: [] });
    expect(clear.status).toBe(200);
    expect(l.core.config.get().browser.quiet_sites).toEqual([]);
    const audit = (await l.core.audit.query({})).filter((x) => x.tool === "admin_browser_control");
    expect(audit.length).toBeGreaterThanOrEqual(2);
  });

  it("gives pop-ups back, reloads the extension without force, and ends a session", async () => {
    const l = await local();
    expect((await l.post({ action: "popups_reset" })).status).toBe(200);
    expect((await l.post({ action: "reload_extension" })).status).toBe(200);
    expect((await l.post({ action: "end", id: "s0a1b2c3d4e5" })).status).toBe(200);
    expect(l.calls).toEqual(["popups", 'restart {"extension":true}', "end"]);
    expect((await l.post({ action: "end", id: "nope" })).status).toBe(404);
    expect((await l.post({ action: "release", id: "x" })).status).toBe(400);   // a hub's action
    expect((await l.post({ action: "dance" })).status).toBe(400);
  });

  it("refuses every action to a keys-only session and to a foreign Origin, and leaves the buttons disabled", async () => {
    const l = await local();
    const keys = await l.keysCookie();
    const page = (await l.get("/browser", keys)).body;
    expect(page).toContain("cannot change browser control");
    const panel = page.slice(page.indexOf('id="bc"'));
    const buttons = panel.match(/<button[^>]*data-act="[^"]+"[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    for (const b of buttons) expect(b).toContain("disabled");
    const before = (() => { try { return readFileSync(l.core.paths.config, "utf8"); } catch { return ""; } })();
    const actions = [
      { action: "end", id: "s0a1b2c3d4e5" }, { action: "popups_reset" }, { action: "reload_extension" },
      { action: "quiet_sites", sites: ["bank.example"] },
    ];
    for (const a of actions) {
      expect((await l.post(a, { cookie: keys })).status, `${a.action} keys-only`).toBe(403);
      expect((await l.post(a, { origin: "http://evil.example" })).status, `${a.action} foreign Origin`).toBe(403);
    }
    expect(l.calls).toEqual([]);
    expect(l.core.config.get().browser.quiet_sites).toEqual([]);
    expect((() => { try { return readFileSync(l.core.paths.config, "utf8"); } catch { return ""; } })()).toBe(before);
  });

  it("never shows a vault value or an account name, and shows upload_dirs only as the config value", async () => {
    const l = await local();
    const SECRET = "Pw-7e1c9a-never-shown";
    const ACCOUNT = "account-4d2b8f@example.test";
    await l.core.vault.set("site", "shop", "password", SECRET, { source: "tool", secret: true });
    await l.core.vault.set("site", "shop", "username", ACCOUNT, { source: "tool", secret: true });
    writeFileSync(l.core.paths.config, ["browser:", "  upload_dirs: [\"D:/to-send-marker\"]", ""].join(String.fromCharCode(10)));
    l.core.config.reload();
    const page = (await l.get("/browser")).body;
    const api = (await l.get("/api/browser-control")).body;
    for (const body of [page, api]) {
      expect(body).not.toContain(SECRET);
      expect(body).not.toContain(ACCOUNT);
      expect(body).toContain("D:/to-send-marker");
    }
    expect((JSON.parse(api) as { limits: { upload_dirs: string[] } }).limits.upload_dirs).toEqual(["D:/to-send-marker"]);
  });
});

describe("admin: browser control (hub)", () => {
  const PASSWORD = "correct horse battery";
  async function signedIn(): Promise<{ hub: NodeHub; api(method: string, path: string, json?: unknown): Promise<Response> }> {
    const h = await nodeHub();
    closers.push(() => h.close());
    await h.owner.setPassword(h.owner.newSetupCode(), PASSWORD);
    const r = await fetch(`${h.base}/login`, { method: "POST", headers: { "content-type": "application/json", origin: h.base }, body: JSON.stringify({ password: PASSWORD }) });
    const cookie = String(r.headers.get("set-cookie")).split(";")[0]!;
    const api = (method: string, path: string, json?: unknown): Promise<Response> => fetch(`${h.base}${path}`, {
      method, redirect: "manual",
      headers: { cookie, ...(json !== undefined ? { "content-type": "application/json", origin: h.base } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { hub: h, api };
  }
  const remote: SessionInfo = { id: "r1", client: "claude-ai", route: "remote", capabilities: {} };

  it("a hub on a PC (it has a screen) has the extension page with the sessions under it", async () => {
    const s = await signedIn();
    s.hub.core.hubBrowsers = new HubBrowsers(s.hub.jobs, { hubBrowser: () => true, clock: s.hub.core.clock });
    const page = await (await s.api("GET", "/browser")).text();
    expect(page).toContain("browser extension install");
    expect(page).toContain('data-act="reload_extension"');
    expect(page).toContain('href="/nodes"');
    expect(page).toContain('id="signout"');
    expect((await s.api("GET", "/api/extension")).status).toBe(200);
  });

  it("without a screen: lists the bound sessions and the usable browsers, and release unbinds", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const s = await signedIn();
    const browsers = new HubBrowsers(s.hub.jobs, { hubBrowser: () => true, clock: s.hub.core.clock });
    s.hub.core.hubBrowsers = browsers;
    const key = { client: "claude-ai|r1", name: "default" };
    browsers.bind(key, remote);
    const page = await (await s.api("GET", "/browser")).text();
    expect(page).toMatch(/aria-current="page"><svg[^\n]*?<\/svg><span>Browser control<\/span>/);
    expect(page).toContain("default");
    expect(page).toContain("the hub&#39;s own browser");
    expect(page).toContain('data-act="release"');
    expect(page).toContain('name="quiet_sites"');
    expect(await (await s.api("GET", "/nodes")).text()).toContain('href="/browser"');
    const api = await (await s.api("GET", "/api/browser-control")).json() as { mode: string; sessions: Array<{ id: string; backend: string }>; usable: string[] };
    expect(api.mode).toBe("hub");
    expect(api.usable).toEqual(["server"]);
    expect(api.sessions).toHaveLength(1);
    const rel = await s.api("POST", "/api/browser-control", { action: "release", id: api.sessions[0]!.id });
    expect(rel.status).toBe(200);
    expect(browsers.bound(key)).toBeUndefined();
    expect((await s.api("POST", "/api/browser-control", { action: "release", id: api.sessions[0]!.id })).status).toBe(404);
    expect((await s.api("POST", "/api/browser-control", { action: "popups_reset" })).status).toBe(400);   // a PC's action
  });
});

describe("admin: browser control (hub, refusals)", () => {
  const PASSWORD = "correct horse battery";
  const remote = (client: string): SessionInfo => ({ id: client, client, route: "remote", capabilities: {} });

  it("refuses release to a keys-only session, a foreign Origin and a signed-out caller", async () => {
    const h = await nodeHub();
    closers.push(() => h.close());
    await h.owner.setPassword(h.owner.newSetupCode(), PASSWORD);
    const r = await fetch(`${h.base}/login`, { method: "POST", headers: { "content-type": "application/json", origin: h.base }, body: JSON.stringify({ password: PASSWORD }) });
    const cookie = String(r.headers.get("set-cookie")).split(";")[0]!;
    const browsers = new HubBrowsers(h.jobs, { hubBrowser: () => true, clock: h.core.clock });
    h.core.hubBrowsers = browsers;
    const key = { client: "claude-ai|r1", name: "default" };
    browsers.bind(key, remote("r1"));
    const id = browsers.list()[0]!.id;
    const keys = `${COOKIE_NAME}=${new AdminAuth(h.core.paths, h.core.clock).newSession("keys")}`;
    const post = (headers: Record<string, string>) => fetch(`${h.base}/api/browser-control`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ action: "release", id }) });
    for (const body of [{ action: "release", id }, { action: "quiet_sites", sites: ["bank.example"] }]) {
      const send = (headers: Record<string, string>) => fetch(`${h.base}/api/browser-control`, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      expect([401, 403]).toContain((await send({ cookie: keys, origin: h.base })).status);
      expect((await send({ cookie, origin: "https://evil.example" })).status).toBe(403);
      expect((await send({ origin: h.base })).status).toBe(401);
    }
    expect(browsers.bound(key)).toMatchObject({ kind: "hub" });
    expect(h.core.config.get().browser.quiet_sites).toEqual([]);
    expect((await post({ cookie, origin: h.base })).status).toBe(200);
  });

  it("releases one client's session without touching another client's session of the same name", async () => {
    const h = await nodeHub();
    closers.push(() => h.close());
    await h.owner.setPassword(h.owner.newSetupCode(), PASSWORD);
    const r = await fetch(`${h.base}/login`, { method: "POST", headers: { "content-type": "application/json", origin: h.base }, body: JSON.stringify({ password: PASSWORD }) });
    const cookie = String(r.headers.get("set-cookie")).split(";")[0]!;
    const browsers = new HubBrowsers(h.jobs, { hubBrowser: () => true, clock: h.core.clock });
    h.core.hubBrowsers = browsers;
    const a = { client: "claude-ai|a", name: "default" }, b = { client: "claude-ai|b", name: "default" };
    browsers.bind(a, remote("a"));
    browsers.bind(b, remote("b"));
    const ids = browsers.list();
    expect(ids).toHaveLength(2);
    const idA = ids.find((x) => x.client === a.client)!.id;
    const res = await fetch(`${h.base}/api/browser-control`, { method: "POST", headers: { cookie, origin: h.base, "content-type": "application/json" }, body: JSON.stringify({ action: "release", id: idA }) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { done: string }).done).toContain("ended its session in the hub's own browser");
    expect(browsers.bound(a)).toBeUndefined();
    expect(browsers.bound(b)).toMatchObject({ kind: "hub" });
  });
});

describe("HubBrowsers.list", () => {
  it("lists live bindings with their idle time and drops an idle one", async () => {
    const h = await nodeHub();
    closers.push(() => h.close());
    const clock = h.core.clock as ReturnType<typeof fakeClock>;
    const browsers = new HubBrowsers(h.jobs, { hubBrowser: () => true, clock, idleMs: 60_000 });
    browsers.bind({ client: "c", name: "a" }, remote());
    clock.advance(30_000);
    expect(browsers.list()).toMatchObject([{ session: "a", client: "c", backend: { kind: "hub" }, idle_s: 30 }]);
    const id = browsers.list()[0]!.id;
    clock.advance(31_000);
    expect(browsers.list()).toEqual([]);
    expect(browsers.releaseId(id)).toBeUndefined();
    function remote(): SessionInfo { return { id: "r", client: "c", route: "remote", capabilities: {} }; }
  });
});
