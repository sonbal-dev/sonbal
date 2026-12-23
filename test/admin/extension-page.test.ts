// The admin page's Browser extension section (local mode): the pairings, the waiting extensions with accept and reject,
// the default, a pairing's profile, removal and the install steps. Writes need a full session and the page's Origin.
import { request, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { STARTED_NOT_CONNECTED } from "../../src/web/extension/install.js";
import { CHROME, closeFakeExtensions, EDGE, helloExtension, pairExtension, serveHub } from "../helpers/fake-extension.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

let core: Awaited<ReturnType<typeof testCore>>;
let admin: ReturnType<typeof createAdmin>;
let server: Server;
let port: number;
let host: string;
let ws: Awaited<ReturnType<typeof serveHub>>;

function raw(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, body: out }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function login(url = admin.links.adminUrl()): Promise<string> {
  const r = await fetch(url, { redirect: "manual" });
  return String(r.headers.get("set-cookie")).split(";")[0]!;
}

const post = (cookie: string, body: unknown) =>
  raw("POST", "/api/extension", { host, origin: `http://${host}`, cookie, "content-type": "application/json" }, JSON.stringify(body));

beforeEach(async () => {
  core = await testCore({ clock: fakeClock() });
  core.extension.port = 4321;
  admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true });
  ({ server, port } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler));
  host = `127.0.0.1:${port}`;
  ws = await serveHub(core.extension);
});

afterEach(async () => {
  closeFakeExtensions();
  await ws.stop();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await core.close();
});

describe("admin: browser extension", () => {
  it("lists the pairings and the waiting extensions, repeats the install steps, and accept pairs a waiting one", async () => {
    const a = await pairExtension(ws, { build: "0.1.0" });
    const b = await helloExtension(ws, { build: "0.1.0", browser: EDGE });
    expect(b.first).toEqual({ op: "pending" });
    const cookie = await login();

    const page = await raw("GET", "/browser", { host, cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain('href="/browser" aria-current="page"');
    expect(page.body).toContain("Chrome 157");
    expect(page.body).toContain("connected");
    expect(page.body).toContain("Waiting to be accepted");
    expect(page.body).toContain("Edge 140.0.3000.1");
    expect(page.body).toContain(`sonbal browser extension install`);
    expect(page.body).toContain("Load unpacked");
    expect(page.body).toContain(core.paths.extensionDir);
    expect(page.body).toContain("Read and change all your data on all websites");
    expect(page.body).toContain("Block content on any page");
    expect(page.body).toContain("clipboardWrite");
    expect(page.body).toContain("After an update");
    expect(page.body).toContain("never reads cookie values");
    expect(page.body).toContain("Allow access to file URLs&quot; on for an unpacked extension");
    expect(page.body).toContain("Port it connects to: 4321");
    expect(page.body).not.toContain(String(a.first.token));
    // Every admin page links here in local mode.
    expect((await raw("GET", "/locks", { host, cookie })).body).toContain('href="/browser"');

    const view = JSON.parse((await raw("GET", "/api/extension", { host, cookie })).body);
    expect(view.pending).toHaveLength(1);
    expect(JSON.stringify(view)).not.toContain("token");
    const key = view.pending[0].key as string;
    const r = await post(cookie, { action: "accept", key });
    expect(r.status).toBe(200);
    expect(await b.next()).toMatchObject({ op: "welcome", token: expect.any(String) });
    expect(core.extension.pending()).toEqual([]);
    expect(core.extension.pairings.list().map((p) => p.name).sort()).toEqual(["Chrome 157", "Edge 140"]);
    expect((await post(cookie, { action: "accept", key })).status).toBe(404);
    const audit = await core.audit.query({});
    expect(audit.some((x) => x.tool === "admin_extension" && String(x.note).includes("accepted the browser extension Edge 140"))).toBe(true);
  });

  it("rejects a waiting extension", async () => {
    await pairExtension(ws, { build: "0.1.0" });
    const b = await helloExtension(ws, { build: "0.1.0", browser: EDGE });
    const cookie = await login();
    const key = core.extension.pending()[0]!.key;
    expect((await post(cookie, { action: "reject", key })).status).toBe(200);
    expect(await b.closed).toBe(4403);
    expect(core.extension.pairings.list()).toHaveLength(1);
  });

  it("pins a default, sets a profile, removes a pairing; refuses bad input", async () => {
    const one = core.extension.pairings.add({ browser: { ...CHROME } }).pairing;
    const two = core.extension.pairings.add({ browser: { ...EDGE } }).pairing;
    const cookie = await login();

    expect((await post(cookie, { action: "pin", id: two.id })).status).toBe(200);
    expect(core.extension.pairings.pinned()).toBe(two.id);
    expect((await raw("GET", "/browser", { host, cookie })).body).toMatch(/Edge 140 <span class="ok">\(default\)<\/span>/);
    expect((await post(cookie, { action: "unpin", id: two.id })).status).toBe(200);
    expect(core.extension.pairings.pinned()).toBeUndefined();

    expect((await post(cookie, { action: "profile", id: one.id, profile: "Profile 2" })).status).toBe(200);
    expect(core.extension.pairings.get(one.id)?.profile).toBe("Profile 2");
    expect((await raw("GET", "/browser", { host, cookie })).body).toContain('value="Profile 2"');
    const bad = await post(cookie, { action: "profile", id: one.id, profile: "../evil" });
    expect(bad.status).toBe(400);
    for (const profile of ["Profile\u001b[31m 2", "Profile\n2", "Profile\u007f"]) {
      expect((await post(cookie, { action: "profile", id: one.id, profile })).status, JSON.stringify(profile)).toBe(400);
      expect(core.extension.pairings.get(one.id)?.profile, JSON.stringify(profile)).toBe("Profile 2");
    }
    expect(core.extension.pairings.get(one.id)?.profile).toBe("Profile 2");

    expect((await post(cookie, { action: "remove", id: one.id })).status).toBe(200);
    expect(core.extension.pairings.list().map((p) => p.id)).toEqual([two.id]);
    expect((await post(cookie, { action: "remove", id: one.id })).status).toBe(404);
    expect((await post(cookie, { action: "explode", id: two.id })).status).toBe(400);
  });

  it("shows the last wait's outcome when the browser started and the extension did not connect", async () => {
    const p = core.extension.pairings.add({ browser: { ...CHROME } }).pairing;
    core.extension.noteWait(p.id, true, false);
    const cookie = await login();
    expect((await raw("GET", "/browser", { host, cookie })).body).toContain(STARTED_NOT_CONNECTED);
  });

  it("changes need a full session and the page's Origin; korean page", async () => {
    const p = core.extension.pairings.add({ browser: { ...CHROME } }).pairing;
    const keys = await login(admin.links.secretUrl("x"));
    const page = await raw("GET", "/browser", { host, cookie: keys });
    expect(page.status).toBe(200);
    expect(page.body).toMatch(/<button type="button" class="no" data-act="remove" disabled>/);
    expect((await post(keys, { action: "remove", id: p.id })).status).toBe(403);
    const full = await login();
    const foreign = await raw("POST", "/api/extension", { host, origin: "http://evil.test", cookie: full, "content-type": "application/json" }, JSON.stringify({ action: "remove", id: p.id }));
    expect(foreign.status).toBe(403);
    expect((await raw("POST", "/api/extension", { host, origin: `http://${host}`, "content-type": "application/json" }, JSON.stringify({ action: "remove", id: p.id }))).status).toBe(401);
    expect(core.extension.pairings.list()).toHaveLength(1);
    const ko = await raw("GET", "/browser", { host, cookie: full, "accept-language": "ko" });
    expect(ko.body).toContain("브라우저 확장");
    expect(ko.body).toContain("쿠키 값은 절대 읽지 않습니다");
  });
});
