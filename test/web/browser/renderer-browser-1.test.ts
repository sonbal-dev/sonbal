import { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { findBrowser } from "../../../src/web/browser/find.js";
import { LocalRenderer, openReadTab } from "../../../src/web/browser/renderer.js";
import { BLOCKED_BY_CHROME, stageLabel } from "../../../src/web/render-types.js";
import { listen, html, site, setup, req } from "./renderer-fixture.js";
describe.skipIf(!findBrowser())("LocalRenderer with the installed browser", () => {
  it("a read in the visible window (launched headless here) opens its tab in the background and closes it after use", async () => {
    const { renderer, session } = await setup();
    const s = await site();
    const h = await session.get({ visible: true });
    const t = await openReadTab(h);
    expect(h.context.pages()).toContain(t.page);
    expect(t.targetId).toMatch(/^[0-9A-F]{32}$/);
    await t.page.close();
    const r = await renderer.render(req(`${s.base}/js`, { visible: true }));
    expect(r).toMatchObject({ kind: "html", title: "JS page" });
    expect(h.context.pages().filter((p) => p.url().startsWith(s.base))).toEqual([]);
  }, 60_000);

  it.runIf(process.platform === "win32")("a headed read (visible) runs in a window off-screen that keeps rendering, and reads the page with its stages (Windows)", async () => {
    const { renderer, session } = await setup({ session: { forceHeadless: false } });
    const s = await site();
    const r = await renderer.render(req(`${s.base}/js`, { visible: true }));
    expect(r).toMatchObject({ kind: "html", status: 200, title: "JS page" });
    expect(r.html).toContain("inserted by script");
    expect(r.stages?.length ?? 0).toBeGreaterThan(0);
    // Headed (not headless), not the user's window, and its window is off every screen.
    expect(session.running).toMatchObject({ visible: false });
    const h = await session.get({ visible: false });
    const page = await h.context.newPage();
    const cdp = await h.context.newCDPSession(page);
    const { windowId } = await cdp.send("Browser.getWindowForTarget") as { windowId: number };
    const { bounds } = await cdp.send("Browser.getWindowBounds", { windowId }) as { bounds: { left: number; top: number; windowState: string } };
    expect(bounds.windowState).toBe("normal");
    expect(bounds.left).toBeLessThan(-10_000);
    expect(bounds.top).toBeLessThan(-10_000);
    await page.close();
  }, 90_000);

  it("renders a JS-only page with the browser's normal user agent and Korean-first languages", async () => {
    const { renderer, session } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/js`));
    expect(r).toMatchObject({ kind: "html", status: 200, title: "JS page", challenge: "none", final_url: `${s.base}/js` });
    expect(r.html).toContain("inserted by script Mozilla/5.0");
    expect(r.html).not.toContain("HeadlessChrome");
    expect(s.headers["/js"]!["user-agent"]).not.toContain("Headless");
    expect(s.headers["/js"]!["accept-language"]).toMatch(/^ko-KR,ko;q=0\.9,en;q=0\.8/);
    expect(r.blocked).toBeUndefined();
    // the tab was closed after use
    const h = await session.get({ visible: false });
    expect(h.context.pages().filter((p) => p.url().startsWith(s.base))).toEqual([]);
  }, 60_000);

  it("each stage of a dedicated-window read is reported as '<host>: <stage>'", async () => {
    const { renderer } = await setup();
    const s = await site();
    const progress: string[] = [];
    const r = await renderer.render(req(`${s.base}/js`, { onProgress: (m) => progress.push(m) }));
    const reported = progress.filter((m) => m.startsWith("127.0.0.1: "));
    // One message per stage as it begins, in the order the stages ran (the result's own list).
    expect(reported).toEqual(r.stages!.map((x) => `127.0.0.1: ${stageLabel(x.stage)}`));
    expect(reported[0]).toBe("127.0.0.1: nav");
    expect(reported.at(-1)).toBe("127.0.0.1: html");
  }, 60_000);

  it("cross-site frames send the normal user agent too, and the client hints stay consistent with it", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/ua`, { wait: { until: "load", extra_ms: 300 } }));
    const fetched = s.headers["/ua-fetch"]!;
    expect(fetched.host).toBe(`localhost:${s.port}`);
    expect(fetched["user-agent"]).toMatch(/Chrome\/\d+/);
    expect(fetched["user-agent"]).not.toContain("Headless");
    const brands = JSON.parse(/brands:(\[[^<]*\])/.exec(r.html!)![1]!.replace(/&quot;/g, "\"")) as Array<{ brand: string; version: string }>;
    const major = /Chrome\/(\d+)/.exec(fetched["user-agent"]!)![1];
    expect(brands.some((b) => /Google Chrome|Microsoft Edge|Chromium/.test(b.brand) && b.version === major)).toBe(true);
    expect(brands.some((b) => /Headless/i.test(b.brand))).toBe(false);
    expect(s.headers["/ua"]!["sec-ch-ua"]).toContain(`v="${major}"`);
  }, 60_000);
});

describe.skipIf(!findBrowser())("HTTPS-First in the dedicated window", () => {
  // Chrome's HTTPS-First (balanced) is on by default in a new profile; the test that leaves the launch flags out also
  // sets its preference in the temp profile (the Task 1 recipe), so it reproduces the mode in any Chrome version. The name
  // is invented: its port 80 is the loopback site (plain http only) and its port 443 a closed loopback port, so the
  // upgrade to https fails as it does for a real http-only site (Chrome upgrades default ports only).
  const NAME = "plain-site.example.com";
  async function mode(withoutHttpsFlags = false): Promise<{ renderer: LocalRenderer; url: string }> {
    const s = await site();
    const closed = await new Promise<number>((ok) => { const t = net.createServer(); t.listen(0, "127.0.0.1", () => { const p = (t.address() as AddressInfo).port; t.close(() => ok(p)); }); });
    const rules = `--host-resolver-rules=MAP ${NAME}:80 127.0.0.1:${s.port}, MAP ${NAME}:443 127.0.0.1:${closed}`;
    const { renderer } = await setup({ session: { extraArgs: [rules], ...(withoutHttpsFlags ? { withoutHttpsFlags, profilePrefs: { https_first_balanced_mode_enabled: true } } : {}) } });
    return { renderer, url: `http://${NAME}/js` };
  }

  it("an http-only page reads in the dedicated window", async () => {
    const { renderer, url } = await mode();
    const r = await renderer.render(req(url));
    expect(r).toMatchObject({ kind: "html", status: 200, title: "JS page" });
    expect(r.html).toContain("inserted by script");
  }, 60_000);

  it("without the launch flags the same profile is blocked (blocked by the browser): the test reproduces the mode", async () => {
    const { renderer, url } = await mode(true);
    await expect(renderer.render(req(url))).rejects.toMatchObject({ message: BLOCKED_BY_CHROME, extra: { final: true } });   // ERR_BLOCKED_BY_CLIENT, final
  }, 60_000);

  it("a Safe Browsing block (Chrome's test switch marks a local address) is final: blocked_by_policy with extra.final", async () => {
    const s = await site();
    const bad = "http://phish-site.example.com/js";
    const rules = `--host-resolver-rules=MAP phish-site.example.com:80 127.0.0.1:${s.port}`;
    const { renderer } = await setup({ session: { extraArgs: [rules, `--mark_as_phishing=${bad}`] } });
    const e = await renderer.render(req(bad)).then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "blocked_by_policy", message: BLOCKED_BY_CHROME, extra: { final: true } });
  }, 60_000);

  it("a script's redirect after the load to a Safe Browsing address is final too (any main-frame block of the read)", async () => {
    const s = await site();
    const bad = "http://phish-site.example.com/js";
    const rules = `--host-resolver-rules=MAP phish-site.example.com:80 127.0.0.1:${s.port}`;
    const { renderer } = await setup({ session: { extraArgs: [rules, `--mark_as_phishing=${bad}`] } });
    const e = await renderer.render(req(`${s.base}/redirect-phish?to=${encodeURIComponent(bad)}`)).then(() => undefined, (x: unknown) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy", message: BLOCKED_BY_CHROME, extra: { final: true } });
  }, 60_000);
});
