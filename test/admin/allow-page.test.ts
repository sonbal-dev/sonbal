// The admin page's What an AI may do page: a choice is written to config.yaml and holds at once; the page's own script runs in the
// installed Chrome on a temporary profile.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { allowView, GROUPS, saveAllow } from "../../src/admin/allow.js";
import { createAdmin } from "../../src/admin/server.js";
import { allowPage } from "../../src/admin/ui/settings.js";
import { mergeConfigText } from "../../src/attach/mirror.js";
import { ownSettings } from "../../src/attach/own-settings.js";
import { parseConfig } from "../../src/core/config.js";
import { startHttp } from "../../src/daemon/http.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { findBrowser } from "../../src/web/browser/find.js";
import { fakeClock } from "../helpers/clock.js";
import { frameOf, shell } from "../helpers/frame.js";
import { testCore } from "../helpers/test-core.js";
import { tmpDir } from "../helpers/tmp-dir.js";

afterEach(() => { vi.unstubAllEnvs(); });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

async function local(config = "", attachedTo?: string) {
  const core = await testCore({ clock: fakeClock(), config });
  let port = 0;
  const admin = createAdmin(core, new Toolset(core), { port: () => port, open: async () => true, ...(attachedTo ? { attached: () => ({ hub: attachedTo, up: true }) } : {}) });
  const { server, port: p } = await startHttp({ host: "127.0.0.1", port: 0, fallbackToFreePort: true }, admin.handler);
  port = p;
  closers.push(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await core.close(); });
  const host = `127.0.0.1:${port}`;
  const cookieOf = async (url: string): Promise<string> => String((await fetch(url, { redirect: "manual" })).headers.get("set-cookie")).split(";")[0]!;
  const cookie = await cookieOf(admin.links.adminUrl());
  const raw = (method: string, path: string, body?: unknown, c = cookie): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
    const q = request({ host: "127.0.0.1", port, method, path, headers: { host, origin: `http://${host}`, cookie: c, "content-type": "application/json", "accept-language": "ko" } }, (r) => {
      let out = "";
      r.setEncoding("utf8"); r.on("data", (d) => { out += d; }); r.on("end", () => resolve({ status: r.statusCode!, body: out }));
    });
    q.on("error", reject);
    q.end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { core, raw, admin, keys: () => cookieOf(admin.links.secretUrl("x")) };
}

describe("the What an AI may do page", () => {
  it("every item is a setting there is, shows its value, and its choices are values it takes", async () => {
    const l = await local();
    const { body } = await l.raw("GET", "/allow");
    for (const i of GROUPS.flatMap((g) => g.items)) {
      expect(body, i.key).toContain(`data-key="${i.key}"`);
      for (const [v] of i.choices ?? []) expect((await l.raw("POST", "/api/allow", { set: { [i.key]: v } })).status, `${i.key} ${String(v)}`).toBe(200);
    }
    expect(body).not.toContain("undefined");
  });

  it("saves one choice and keeps the rest of the file; a wrong one changes nothing", async () => {
    const l = await local("# mine\ntimezone: Asia/Seoul\n");
    expect((await l.raw("POST", "/api/allow", { set: { "browser.network_files": "any", "browser.upload_dirs": ["D:\\\\out"] } })).status).toBe(200);
    expect(l.core.config.get().browser).toMatchObject({ network_files: "any", upload_dirs: ["D:\\\\out"] });
    const text = readFileSync(l.core.paths.config, "utf8");
    expect(text).toMatch(/^# mine\ntimezone: Asia\/Seoul/);
    for (const set of [{ "policy.writes": "maybe" }, { "server.enabled": true }, { "browser.file_urls": "deny", "web.block_rest_minutes": -1 }]) expect((await l.raw("POST", "/api/allow", { set })).status).toBe(400);
    expect(readFileSync(l.core.paths.config, "utf8")).toBe(text);
    expect((await l.raw("POST", "/api/allow", { set: { "policy.writes": "deny" } }, await l.keys())).status).toBe(403);
  });

  it("allow all opens every choice but a locked one, and leaves lists alone", async () => {
    const l = await local("browser: { file_urls: deny, block_admin: true, upload_dirs: ['D:\\out'] }\npolicy: { writes: deny }\n");
    await l.core.locks.set("policy.writes", true);
    expect((await l.raw("POST", "/api/allow", { all: true })).status).toBe(200);
    expect(l.core.config.get().browser).toMatchObject({ file_urls: "allow", network_files: "any", block_admin: false, upload_dirs: ["D:\\out"] });
    expect(l.core.config.get().policy.writes).toBe("deny");
    expect((await l.raw("POST", "/api/allow", { set: { "policy.writes": "allow" } })).status).toBe(409);
  });

  it("a hub on a PC (it has a screen) shows everything", async () => {
    const l = await local();
    expect(allowView(l.core, true).values).toHaveProperty("browser.file_urls");
    expect(allowPage(frameOf("ko"), shell, allowView(l.core, true))).not.toContain("sonbal open allow</code>");
  });

  it("the page of a hub without a screen has only what the hub decides", async () => {
    vi.stubEnv("SONBAL_SCREEN", "none");
    const l = await local();
    expect(allowView(l.core, true).values).not.toHaveProperty("browser.file_urls");
    expect(() => saveAllow(l.core, true, { set: { "browser.file_urls": "deny" } })).toThrow(/not a setting of this page/);
    expect(allowPage(frameOf("ko"), shell, allowView(l.core, true))).toContain("sonbal open allow");
  });

  it("an attached PC's page has what holds on that PC, says where the rest is, and its choices outlive the hub's copy", async () => {
    const hub = "https://hub.example";
    const l = await local("", hub);
    const { body } = await l.raw("GET", "/allow");
    expect(body).toContain('data-key="browser.popups"');
    expect(body).not.toContain('data-key="policy.writes"');
    expect(body).toContain(`href="${hub}/allow"`);
    const refused = await l.raw("POST", "/api/allow", { set: { "policy.writes": "deny" } });
    expect(refused.status).toBe(400);
    expect(refused.body).toContain(`${hub}/allow`);
    expect((await l.raw("POST", "/api/allow", { set: { "browser.popups": "work_sites", "files.save": "listed" } })).status).toBe(200);
    const copy = "browser: { popups: all, interstitial: report }\nfiles: { save: anywhere }\npolicy: { writes: deny }\n";
    const next = parseConfig(mergeConfigText(copy, readFileSync(l.core.paths.config, "utf8"), ownSettings(l.core.paths)));
    expect(next).toMatchObject({ config: { browser: { popups: "work_sites", interstitial: "report" }, files: { save: "listed" }, policy: { writes: "deny" } } });
  });

  it.runIf(findBrowser() !== undefined)("in a browser: a click saves, a refused one goes back", async () => {
    const l = await local();
    const { chromium } = await import("playwright-core");
    const ctx = await chromium.launchPersistentContext(tmpDir("allow-"), { executablePath: findBrowser()!.path, headless: true, viewport: { width: 1100, height: 900 }, locale: "ko-KR" });
    closers.push(() => ctx.close());
    const page = ctx.pages()[0]!;
    await page.goto(l.admin.links.allowUrl!());
    // Short choices stand side by side: one press.
    const choice = (key: string, name: string) => page.locator(".seg", { has: page.locator(`[data-key="${key}"]`) }).getByLabel(name);
    await choice("browser.network_files", "모든 서버").click();
    await page.locator("#toast:not([hidden])").waitFor();
    expect(l.core.config.get().browser.network_files).toBe("any");
    await page.locator("details", { has: page.locator('[data-key="browser.upload_dirs"]') }).locator("summary").click();
    await page.locator('textarea[data-key="browser.upload_dirs"]').fill("D:\\out\n");
    await page.locator(".page h1").click();
    await expect.poll(() => l.core.config.get().browser.upload_dirs).toEqual(["D:\\out"]);
    await l.core.locks.set("policy.writes", true);
    const writes = page.locator('.sw[data-key="policy.writes"]');
    await writes.click();
    await page.locator("#toast.bad").waitFor();
    expect(await writes.isChecked()).toBe(true);
    if (process.env.SHOT) for (const [w, scheme, name] of [[1100, "light", "wide"], [1100, "dark", "dark"], [390, "light", "phone"]] as const) {
      await page.setViewportSize({ width: w, height: 900 }); await page.emulateMedia({ colorScheme: scheme }); await page.reload();
      await page.screenshot({ path: `${process.env.SHOT}/${name}.png`, fullPage: true });
    }
  }, 60_000);
});
