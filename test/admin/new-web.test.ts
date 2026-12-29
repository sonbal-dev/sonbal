// The admin site's own addresses (design 2026-12-27-new-web): who may open them, where / leads, and that the addresses
// it had before still lead to the right page.
import { writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { waiting } from "../../src/admin/ui/waiting.js";
import { UpdateCheck } from "../../src/core/updates.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { OwnerAccount } from "../../src/server/owner.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

async function made(hub = false) {
  const clock = fakeClock(), core = await testCore({ clock });
  let port = 0;
  const owner = new OwnerAccount(core.paths, clock, core.log);
  const admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true, ...(hub ? { server: { lanHosts: [], owner } as never } : {}) });
  const { server, port: p } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler);
  port = p;
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await core.close(); });
  const base = `http://127.0.0.1:${port}`, sign = async (url: string) => String((await fetch(url, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
  const get = (path: string, cookie = "") => fetch(base + path, { redirect: "manual", headers: { cookie, "accept-language": "en" } });
  return { core, owner, base, get, full: hub ? "" : await sign(admin.links.adminUrl()), keys: hub ? "" : await sign(admin.links.secretUrl("fred")) };
}
const PAGES = ["/rooms", "/inbox", "/services", "/settings", "/allow", "/filter", "/browser", "/settings/trades", "/locks", "/backup", "/secrets/site?profile=abc"];

describe("the admin site", () => {
  it("every page opens for a signed-in user only, and loads nothing from elsewhere", async () => {
    const { get, full } = await made();
    for (const p of PAGES) {
      const shut = await get(p), open = await get(p, full), html = await open.text();
      expect([p, shut.status, open.status]).toEqual([p, 401, 200]);
      expect(html, p).not.toMatch(/<(script|link|img)[^>]+(src|href)="(https?:)?\/\//);
      expect(html.match(/ on[a-z]+="/g), p).toBeNull();
    }
    expect((await get("/nothing", full)).status).toBe(404);
  });
  it("/ leads to the rooms once there is one, else to the services", async () => {
    const { core, get, full } = await made(), to = async () => (await get("/", full)).headers.get("location");
    expect(await to()).toBe("/services");
    core.rooms.store.makeRoom("Trip", core.rooms.store.addMember("Ann", ["k:Ann"]).id, []);
    expect(await to()).toBe("/rooms");
    writeFileSync(core.paths.config, "rooms: { enabled: false }\n"); core.config.reload();
    expect(await to()).toBe("/services");
  });
  it("To do names a newer Sonbal until the update; the menu counts it until it was seen", async () => {
    const { core, get, full } = await made(), page = async () => (await get("/inbox", full)).text();
    expect(await page()).not.toContain("is out");
    const file = `${core.paths.state}/u.json`;
    core.updates = new UpdateCheck({ file, now: () => core.clock.now(), current: "0.2.3", enabled: () => true, log: core.log, fetchLatest: async () => ({ version: "v0.2.4", url: "javascript:alert(1)" }) });
    await core.updates.touch();
    expect(waiting(core)).toBe(1);
    const html = await page();
    expect(html).toContain("Sonbal 0.2.4 is out");
    expect(html).toContain('href="https://github.com/sonbal-dev/sonbal/releases"');   // never an address from elsewhere
    expect(html).toContain("run the install command again");
    expect(waiting(core)).toBe(0);
    expect(await page()).toContain("Sonbal 0.2.4 is out");
  });
  it("addresses from before lead to the same page, and never to another site", async () => {
    const { get, full } = await made(), to = async (p: string) => { const r = await get(p, full); return [r.status, r.headers.get("location")]; };
    for (const [from, there] of [["/approvals", "/inbox"], ["/new", "/"], ["/new/rooms?r=abc", "/rooms?r=abc"], ["/new/settings/trades", "/settings/trades"], ["/new//evil.example", "/evil.example"], ["/new///evil.example/x", "/evil.example/x"]] as const) expect([from, ...await to(from)]).toEqual([from, 302, there]);
  });
  it("a link handed out for a key shows no rooms and changes no filter", async () => {
    const { core, get, keys } = await made();
    core.rooms.store.addMember("Ann", ["k:Ann"]);
    expect(await (await get("/rooms", keys)).text()).not.toContain("Ann");
    expect((await get("/api/rooms", keys)).status).toBe(403);
    expect(await (await get("/filter", keys)).text()).toContain("disabled");
  });
  it("signing in goes back to the page that was asked for", async () => {
    const { get, owner, base } = await made(true);
    await owner.setPassword(owner.newSetupCode(), "a long password");
    expect((await get("/rooms")).headers.get("location")).toBe("/login?next=%2Frooms");
    const r = await fetch(`${base}/login`, { method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify({ password: "a long password", next: "/rooms" }) });
    expect(await r.json()).toMatchObject({ ok: true, next: "/rooms" });
  });
});

describe("the To do page", () => {
  it("shows what an approval sends in the open, with nothing to unfold", async () => {
    const { core, get, full } = await made();
    core.approvals.create({ expires: core.clock.now() + 60_000, connector: "kis", tool: "kis_order", session: { client: "Claude", route: "remote" }, hash: "h", description: { kind: "order", summary: "Buy 10 of 005930", amount: { currency: "KRW", value: 710000 }, details: [{ name: "price type", value: "LIMIT-71000" }] } } as never, async () => ({ ok: true }) as never);
    const card = /<article class="ask"[\s\S]*?<\/article>/.exec(await (await get("/inbox", full)).text())![0], open = card.slice(0, card.indexOf("<details>"));
    for (const x of ["Buy 10 of 005930", "710,000 KRW", "LIMIT-71000", "kis"]) expect(open).toContain(x);
  });
});
