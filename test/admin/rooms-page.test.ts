// The Rooms page: what it takes and gives, the one-time file addresses, and the page itself in the installed Chrome.
import { afterEach, describe, expect, it } from "vitest";
import { chromium } from "playwright-core";
import { createAdmin } from "../../src/admin/server.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { LINK_MS } from "../../src/rooms/links.js";
import { OWNER } from "../../src/rooms/store.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { fakeClock } from "../helpers/clock.js";
import { testCore } from "../helpers/test-core.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

async function made(names = ["Ann", "Ben", "Cid"]) {
  const clock = fakeClock(), core = await testCore({ clock });
  let port = 0;
  const admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true });
  const { server, port: p } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler);
  port = p;
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await core.close(); });
  const base = `http://127.0.0.1:${port}`, sign = async (url: string) => String((await fetch(url, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
  const cookie = await sign(admin.links.adminUrl());
  const post = (path: string, body: BodyInit | object, c = cookie, type = "application/json") => fetch(base + path, { method: "POST", headers: { origin: base, cookie: c, "content-type": type }, body: typeof body === "object" && type === "application/json" ? JSON.stringify(body) : body as BodyInit });
  const get = (path: string, c = cookie) => fetch(base + path, { headers: { cookie: c } });
  const ids = names.map((n) => { const m = core.rooms.store.addMember(n, [`k:${n}`]); core.rooms.store.editMember(m.id, { on: true }); return m.id; });
  return { core, clock, base, admin, post, get, ids, st: core.rooms.store, keys: () => sign(admin.links.secretUrl("x")) };
}

describe("the Rooms page's addresses", () => {
  it("the owner makes a room, writes, gives work with files, stops, renames and deletes", async () => {
    const { core, post, get, ids: [a, b], st } = await made(), woken: string[] = [];
    core.rooms.waker = (w) => { woken.push(w); };
    const room = (await (await post("/api/rooms", { do: "make", name: "Trip", members: [a, b, "m_nobody"] })).json()).id as string;
    expect(st.rooms.get(room)!.members).toEqual([a, b]);
    expect((await post("/api/rooms", { do: "post", room, text: "find a hotel", to: [a], task: true })).status).toBe(200);
    const head = JSON.stringify({ x: { room, text: "two files" }, names: [["a.txt", 3], ["b.txt", 4]] });
    expect((await post("/api/rooms/files", Buffer.from(`${head}\noneTWO!`), undefined, "application/octet-stream")).status).toBe(200);
    expect(woken).toEqual([a]);
    const { posts } = await (await get(`/api/rooms/posts?room=${room}`)).json();
    expect(posts).toMatchObject([{ by: OWNER, text: "find a hotel", task: { state: "open" } }, { files: [{ name: "a.txt", size: 3 }, { name: "b.txt", size: 4 }] }]);
    expect(posts[0].n).toBeUndefined();
    const file = await get(`/api/rooms/file?id=${posts[1].files[1].id}`);
    expect([await file.text(), file.headers.get("content-disposition"), file.headers.get("content-security-policy")]).toEqual(["TWO!", "attachment; filename*=UTF-8''b.txt", expect.stringContaining("sandbox")]);
    await post("/api/rooms", { do: "cancel", post: posts[0].id });
    await post("/api/rooms", { do: "pause", room });
    expect(await (await get("/api/rooms")).json()).toMatchObject({ rooms: [{ name: "Trip", paused: true, open_tasks: 0 }] });
    expect((await post("/api/rooms", { do: "change", room, name: "Journey", members: [b] })).status).toBe(200);
    expect(st.rooms.get(room)).toMatchObject({ name: "Journey", members: [b] });
    expect(await (await post("/api/rooms", { do: "make", name: "journey" })).json()).toMatchObject({ ok: false, error: expect.stringContaining("already") });
    expect((await post("/api/rooms", { do: "delete_room", room })).status).toBe(200);
    expect(st.rooms.size).toBe(0);
    expect((await post("/api/rooms", { do: "toString" })).status).toBe(400);
  });
  it("a link handed out for a key shows nothing of the rooms", async () => {
    const { get, post, keys } = await made(), c = await keys();
    expect([(await get("/api/rooms", c)).status, (await post("/api/rooms", { do: "make", name: "x" }, c)).status]).toEqual([403, 403]);
  });
  it("a one-time address takes one file and gives one, once, for 15 minutes", async () => {
    const { core, clock, base, ids: [a, b], st } = await made(), room = st.makeRoom("R", a!, [b!]);
    const up = core.rooms.links.make({ who: a!, put: { room: room.id, name: "big.pdf", post: { text: "the scan", to: [b!] } } })!;
    expect((await fetch(up)).status).toBe(404);
    expect(await (await fetch(up, { method: "PUT", body: Buffer.alloc(5_000_000, 1) })).json()).toMatchObject({ ok: true, bytes: 5_000_000 });
    expect((await fetch(up, { method: "PUT", body: "again" })).status).toBe(404);
    const p = st.unread(b!)[0]!;
    expect(p).toMatchObject({ by: a, text: "the scan", files: [{ name: "big.pdf", mime: "application/pdf" }] });
    const down = core.rooms.links.make({ who: b!, get: p.files![0]!.id })!;
    expect((await (await fetch(down)).arrayBuffer()).byteLength).toBe(5_000_000);
    expect((await fetch(down)).status).toBe(404);
    const old = core.rooms.links.make({ who: b!, get: p.files![0]!.id })!;
    clock.advance(LINK_MS);
    expect((await fetch(old)).status).toBe(404);
    expect((await fetch(`${base}/room-file/nothing`)).status).toBe(404);
  });
});

const chrome = findBrowser();
describe.skipIf(chrome === undefined)("the Rooms page in Chrome", () => {
  it("lets AIs in, makes a room, writes to one of them, shows a new post by itself, and runs nothing an AI wrote", async () => {
    const { core, admin, base, st } = await made([]);
    const [a, b] = ["Ann", "Ben"].map((n) => st.addMember(n, [`k:${n}`]).id);
    const browser = await chromium.launch({ executablePath: chrome!.path, headless: true });
    closers.push(() => browser.close());
    const page = await (await browser.newContext({ locale: "en" })).newPage(), errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message)); page.on("dialog", (d) => { errors.push(`dialog ${d.message()}`); void d.dismiss(); });
    await page.goto(admin.links.adminUrl()); await page.goto(`${base}/rooms`);
    for (const n of ["Ann", "Ben"]) { await page.click(`#first [role=switch][aria-label="${n}"]`); await page.waitForFunction((x) => document.querySelector(`#first [role=switch][aria-label="${x}"]`) === null || document.querySelector<HTMLInputElement>(`#first [role=switch][aria-label="${x}"]:checked`) !== null, n); }
    // Neither looks by itself: the sentence to send stands there at once, and goes when one does.
    await page.waitForSelector('#first .fix:has-text("Send this once to Ann, Ben")', { timeout: 8_000 });
    for (const id of [a!, b!]) st.editMember(id, { looks: [3, 2, 1, 0].map((n) => core.clock.now() - n * 300_000) });
    await page.waitForFunction(() => document.querySelector("#first .fix") === null, undefined, { timeout: 8_000 });
    await page.click("#first button");
    await page.fill("dialog input:not([type])", "Trip"); await page.click('dialog label:has-text("Ann")'); await page.click('dialog label:has-text("Ben")'); await page.click("dialog form button:last-child");
    await page.waitForSelector('#name:text("Trip")');
    await page.click('#to label:has-text("Ben")'); await page.click('label:has(#only)'); await page.fill("#text", "just us"); await page.keyboard.press("Enter");
    await page.waitForSelector('.p:has-text("just us")');
    const room = [...st.rooms.values()][0]!;
    expect(st.list(room.id, b!)).toMatchObject([{ text: "just us", only: [b, OWNER].sort() }]);
    expect(st.list(room.id, a!)).toEqual([]);
    st.post(room, a!, { text: '<img src=x onerror=alert(1)> **bold** https://example.com/a <script>alert(2)</script>' });
    await page.waitForSelector('.p:has-text("bold")', { timeout: 8_000 });
    expect(await page.evaluate(() => ({ img: document.querySelectorAll("#flow img, #flow script").length, link: document.querySelector("#flow a")?.getAttribute("href"), strong: document.querySelector("#flow strong")?.textContent }))).toEqual({ img: 0, link: "https://example.com/a", strong: "bold" });
    const box = await page.locator("#send").boundingBox();
    expect(box!.y + box!.height).toBeLessThan(page.viewportSize()!.height);
    expect(errors).toEqual([]);
    expect(core.rooms.store.members.size).toBe(2);
  }, 40_000);
});
