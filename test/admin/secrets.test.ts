import { request, type Server } from "node:http";
import { servicesPage } from "../../src/admin/ui/services.js";
import { frameOf } from "../helpers/frame.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OwnerAccount } from "../../src/server/owner.js";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { ECHO, testCore } from "../helpers/test-core.js";

afterEach(() => { vi.unstubAllEnvs(); });

const PASSWORD = "fakeSitePassword987654";
let core: Awaited<ReturnType<typeof testCore>>;
let admin: ReturnType<typeof createAdmin>;
let server: Server;
let port: number;
let host: string;
let cookie: string;

function raw(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: { host, cookie, ...headers } }, (res) => {
      let out = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { out += c; });
      res.on("end", () => resolve({ status: res.statusCode!, body: out }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const get = (path: string) => raw("GET", path, {});
const post = (body: unknown) => raw("POST", "/api/secrets", { origin: `http://${host}`, "content-type": "application/json" }, JSON.stringify(body));

beforeEach(async () => {
  core = await testCore({ user: { "echo.yaml": ECHO } });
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

describe("site sign-in entry page", () => {
  it("GET /secrets/site shows the four fields and prefills origins from the link", async () => {
    const r = await get("/secrets/site?profile=demo&prefill_origins=" + encodeURIComponent("https://a.example"));
    expect(r.status).toBe(200);
    for (const f of ["username", "password", "totp", "origins"]) expect(r.body).toContain(`data-field="${f}"`);
    expect(r.body).toMatch(/<textarea id="f_origins" data-field="origins"[^>]*>https:\/\/a\.example<\/textarea>/);
    expect(r.body).not.toContain('id="page_entry"');
  });

  it("a link made by secretUrl carries the prefill through the one-time token", async () => {
    const link = admin.links.secretUrl("site", "demo", undefined, { full: true, prefill: { origins: "https://b.example" } });
    const first = await fetch(link, { redirect: "manual" });
    const c = String(first.headers.get("set-cookie")).split(";")[0]!;
    const page = await fetch(new URL(first.headers.get("location")!, link), { headers: { cookie: c } });
    expect(await page.text()).toContain("https://b.example</textarea>");
  });

  it("the stored origins are shown again; a new prefill is added to them", async () => {
    await core.vault.set("site", "demo", "origins", "https://a.example", { source: "tool", secret: false });
    const r = await get("/secrets/site?profile=demo&prefill_origins=" + encodeURIComponent("https://b.example"));
    expect(r.body).toContain("https://a.example\nhttps://b.example</textarea>");
  });

  it("POST stores site.demo.password and site.demo.origins; the password is masked and never shown again", async () => {
    const r = await post({ connector: "site", profile: "demo", values: { password: PASSWORD, origins: "https://a.example" } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).stored).toEqual(["site.demo.password", "site.demo.origins"]);
    expect(core.vault.resolveField("site", "demo", "password")!.value).toBe(PASSWORD);
    expect(core.redactor.count(PASSWORD)).toBe(1);
    expect(core.vault.list("site").find((e) => e.field === "origins")!.secret).toBe(false);
    expect((await get("/secrets/site?profile=demo")).body).not.toContain(PASSWORD);
    expect(JSON.stringify(await core.audit.query({}))).not.toContain(PASSWORD);
  });

  it("a keys-only session (the link secret_request gives) cannot change a site's origins and sees them read-only (I2)", async () => {
    await core.vault.set("site", "bank", "origins", "https://bank.example", { source: "admin", secret: false });
    const keysLink = admin.links.secretUrl("site", "bank", undefined, { prefill: { origins: "https://evil.example" } });
    const first = await fetch(keysLink, { redirect: "manual" });
    const keysCookie = String(first.headers.get("set-cookie")).split(";")[0]!;
    const asKeys = (path: string, body?: unknown) => raw(body === undefined ? "GET" : "POST", path, { cookie: keysCookie, ...(body === undefined ? {} : { origin: `http://${host}`, "content-type": "application/json" }) }, body === undefined ? undefined : JSON.stringify(body));
    const r = await asKeys("/api/secrets", { connector: "site", profile: "bank", values: { password: PASSWORD, origins: "https://bank.example\nhttps://evil.example" } });
    expect(r.status).toBe(403);
    expect(core.vault.resolveField("site", "bank", "origins")!.value).toBe("https://bank.example");
    expect(core.vault.resolveField("site", "bank", "password")).toBeUndefined();
    const page = (await asKeys("/secrets/site?profile=bank&prefill_origins=" + encodeURIComponent("https://evil.example"))).body;
    expect(page).not.toContain('data-field="origins"');
    expect(page).toMatch(/<textarea id="f_origins"[^>]* readonly[^>]*>https:\/\/bank\.example<\/textarea>/);
    expect(page).not.toContain("https://evil.example");
    expect(page).toContain("data-field=\"password\"");
    // A new site's origins too: setting them is the user's decision.
    expect((await asKeys("/api/secrets", { connector: "site", profile: "fresh", values: { origins: "https://evil.example" } })).status).toBe(403);
    // The same origins again change nothing and pass; the password alone is saved.
    expect((await asKeys("/api/secrets", { connector: "site", profile: "bank", values: { password: PASSWORD, origins: " https://bank.example " } })).status).toBe(200);
    expect((await asKeys("/api/secrets", { connector: "site", profile: "bank", values: { password: PASSWORD } })).status).toBe(200);
    // A full session changes them.
    expect((await post({ connector: "site", profile: "bank", values: { origins: "https://bank.example\nhttps://www.bank.example" } })).status).toBe(200);
    expect(core.vault.resolveField("site", "bank", "origins")!.value).toBe("https://bank.example\nhttps://www.bank.example");
  });

  it("POST refuses an undeclared field and a page_entry on a site", async () => {
    expect((await post({ connector: "site", profile: "demo", values: { nope: "x" } })).status).toBe(400);
    expect((await post({ connector: "site", profile: "demo", values: { password: "x" }, page_entry: true })).status).toBe(400);
  });

  it("the index lists the site under Site sign-ins with its field names and no values", async () => {
    await post({ connector: "site", profile: "demo", values: { username: "fakeUser", password: PASSWORD } });
    const r = await get("/services");
    expect(r.body).toContain("Site sign-ins");
    expect(r.body).toContain("<b>demo</b>");
    expect(r.body).toContain("username, password");
    expect(r.body).toContain('href="/secrets/site?profile=demo"');
    expect(r.body).not.toContain(PASSWORD);
    expect(r.body).not.toContain("fakeUser");
  });
});

const list = (rows: object[]): string => servicesPage(frameOf("ko"), { rows: rows as never, sites: [], plugins: [] }, null);

describe("page entry for connector keys", () => {
  it("the connector page has the box, off by default; saving it writes and clears _page_entry", async () => {
    const page = await get("/secrets/echo");
    expect(page.body).toContain('id="page_entry"');
    expect(page.body).not.toMatch(/id="page_entry"[^>]* checked>/);
    expect(core.vault.kvGet("_page_entry", "echo")).toBeUndefined();

    expect((await post({ connector: "echo", values: {}, page_entry: true })).status).toBe(200);
    expect(core.vault.kvGet("_page_entry", "echo")?.value).toBe("on");
    expect((await get("/secrets/echo")).body).toMatch(/id="page_entry"[^>]* checked>/);

    expect((await post({ connector: "echo", values: {}, page_entry: false })).status).toBe(200);
    expect(core.vault.kvGet("_page_entry", "echo")).toBeUndefined();
  });

  it("a key and the box are saved together; an empty save without the box is still refused", async () => {
    const r = await post({ connector: "echo", values: { token: "fakeEchoToken123456" }, page_entry: true });
    expect(JSON.parse(r.body).stored).toContain("echo.default.token");
    expect(core.vault.kvGet("_page_entry", "echo")?.value).toBe("on");
    expect((await post({ connector: "echo", values: {} })).status).toBe(400);
    expect((await post({ connector: "echo", values: { token: "x" }, page_entry: "yes" })).status).toBe(400);
  });

  it("a keys-only session cannot set page entry and is not shown the box; a full one can", async () => {
    const keysLink = admin.links.secretUrl("echo");
    const first = await fetch(keysLink, { redirect: "manual" });
    const keysCookie = String(first.headers.get("set-cookie")).split(";")[0]!;
    const asKeys = (path: string, body?: unknown) => raw(body === undefined ? "GET" : "POST", path, { cookie: keysCookie, ...(body === undefined ? {} : { origin: `http://${host}`, "content-type": "application/json" }) }, body === undefined ? undefined : JSON.stringify(body));
    expect((await asKeys("/secrets/echo")).body).not.toContain('id="page_entry"');
    expect((await asKeys("/api/secrets", { connector: "echo", values: {}, page_entry: true })).status).toBe(403);
    expect((await asKeys("/api/secrets", { connector: "echo", values: { token: "fakeEchoToken123456" }, page_entry: true })).status).toBe(403);
    expect(core.vault.kvGet("_page_entry", "echo")).toBeUndefined();
    expect(core.vault.list("echo")).toEqual([]);
    // Keys can still be saved without touching the box.
    expect((await asKeys("/api/secrets", { connector: "echo", values: { token: "fakeEchoToken123456" } })).status).toBe(200);
    expect((await post({ connector: "echo", values: {}, page_entry: true })).status).toBe(200);
  });

  it("a save of keys records no page entry line; the box saves by itself on a change, with no key values", async () => {
    const r = await post({ connector: "echo", values: { token: "fakeEchoToken123456" } });
    expect(JSON.parse(r.body).stored).toEqual(["echo.default.token"]);
    const page = (await get("/secrets/echo")).body;
    expect(page).toContain('data-initial="false"');
    expect(page).toMatch(/peBox\.addEventListener\("change"/);
    expect(page).toContain('id="pe_out"');
    // What the box sends: page_entry with empty values.
    const on = await post({ connector: "echo", values: {}, page_entry: true });
    expect(on.status).toBe(200);
    expect(core.vault.kvGet("_page_entry", "echo")?.value).toBe("on");
    const same = await post({ connector: "echo", values: {}, page_entry: true });
    expect(same.status).toBe(200);
    const off = await post({ connector: "echo", values: {}, page_entry: false });
    expect(off.status).toBe(200);
    expect(core.vault.kvGet("_page_entry", "echo")).toBeUndefined();
  });

  it("the key page lists the connector's profiles with their account number's last four, and a form to add one", async () => {
    await post({ connector: "echo", values: { token: "fakeEchoToken123456" } });
    await post({ connector: "echo", profile: "second", values: { token: "fakeEchoToken654321" } });
    const page = (await get("/secrets/echo")).body;
    expect(page).toContain('href="/secrets/echo?profile=second"');
    expect(page).toContain('data-open="addacc"');
  });

  it("the key list tells a connector usable without its optional key from one whose key is registered, and has a search", async () => {
    const page = (await get("/services")).body;
    expect(page).toContain('type="search" id="q"');
    expect(page).not.toContain("Key stored");
    await post({ connector: "echo", values: { token: "fakeEchoToken123456" } });
    expect((await get("/services")).body).toMatch(/href="\/secrets\/echo"[^]*?Key stored/);
  });

  it("a service without keys is one to choose, not one that needs a look: only a half-entered or expiring key does", () => {
    const row = (id: string, more: object) => ({ id, title: id, category: "macro", usable: true, hasKeys: true, needsKeys: true, ...more });
    const page = list([row("used", {}), row("unused", { usable: false, hasKeys: false }), row("half", { usable: false }), row("free", { needsKeys: false, hasKeys: false })]);
    const part = (mark: string): string => page.slice(page.indexOf(mark), page.indexOf("</section>", page.indexOf(mark))), more = 'data-in="more"';
    expect(part("확인이 필요한 것")).toContain("/secrets/half");
    expect(part("확인이 필요한 것")).not.toContain("unused");
    expect(part(more)).toContain("/secrets/unused");
    expect(part(more)).not.toContain('class="bad"');
    expect(page.indexOf(more)).toBeGreaterThan(page.indexOf("/secrets/used"));
    expect(list([row("used", {}), row("unused", { usable: false, hasKeys: false })])).not.toContain("확인이 필요한 것");
  });

  it("an outside server waiting for a sign-in is one to choose; one that is down for now is no task for the user; one that will not start is", () => {
    const row = (id: string, mcp: object) => ({ id, title: id, category: "travel", usable: true, hasKeys: false, needsKeys: false, mcp: { state: "stopped", tools: 0, waits: false, ...mcp } });
    const page = list([row("fly", { signIn: true }), row("kite", { error: "kite did not start: HTTP 403: <x>", away: true }), row("local", { error: "command not found: abc" })]);
    const part = (mark: string): string => page.slice(page.indexOf(mark), page.indexOf("</section>", page.indexOf(mark))), more = 'data-in="more"';
    expect(part(more)).toContain("fly에 로그인할게");
    expect(part("<h2>항공·숙박")).toContain("서버가 지금 응답하지 않아");
    expect(part("확인이 필요한 것")).toContain("command not found");
    expect(part("확인이 필요한 것")).not.toMatch(/fly|kite/);
  });

  it("no tool writes _page_entry: the namespace is internal to the kv store", async () => {
    await expect(core.kv.set("_page_entry", "echo", "on")).rejects.toThrow(/Reserved kv namespace/);
  });
});

describe("site sign-ins on a hub (J16)", () => {
  it("the admin of a hub without a screen refuses the site page and storing a site entry; connector keys still work", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const PUBLIC = "https://sonbal.example.com", PW = "correct horse battery";
    const owner = new OwnerAccount(core.paths, core.clock, core.log);
    await owner.setPassword(owner.newSetupCode(), PW);
    let bound = 0;
    const hubAdmin = createAdmin(core, new Toolset(core), { port: () => bound, server: { publicBase: PUBLIC, lanHosts: [], owner } });
    const started = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: false }, hubAdmin.handler);
    bound = started.port;
    const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) => new Promise<{ status: number; headers: Record<string, any>; body: string }>((resolve, reject) => {
      const q = request({ host: "127.0.0.1", port: bound, method, path, headers: { host: "sonbal.example.com", origin: PUBLIC, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
        let out = ""; res.setEncoding("utf8"); res.on("data", (c) => { out += c; });
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: out }));
      });
      q.on("error", reject);
      q.end(body === undefined ? undefined : JSON.stringify(body));
    });
    try {
      const login = await send("POST", "/login", {}, { password: PW, next: "/" });
      const c = String(login.headers["set-cookie"]).split(";")[0]!;
      expect((await send("GET", "/secrets/site?profile=demo", { cookie: c })).status).toBe(400);
      const stored = await send("POST", "/api/secrets", { cookie: c }, { connector: "site", profile: "demo", sealed: {} });
      expect(stored.status).toBe(400);
      expect(stored.body).toContain("J16");
      expect(core.vault.list("site")).toEqual([]);
      expect((await send("GET", "/secrets/echo", { cookie: c })).status).toBe(200);
    } finally { started.server.closeAllConnections(); await new Promise<void>((x) => started.server.close(() => x())); }
  });
});
