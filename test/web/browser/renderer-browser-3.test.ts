import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { CallQueue } from "../../../src/core/calls.js";
import type { Core } from "../../../src/core/index.js";
import { isPrivateIp } from "../../../src/core/netaddr.js";
import { SonbalError } from "../../../src/core/types.js";
import { findBrowser } from "../../../src/web/browser/find.js";
import { certKindOfNavError, collectFrames, countMeaningfulImages, FRAME_CONTENT_MS, FRAMES_MAX, HSTS_ADVICE, HSTS_REFUSAL, LocalRenderer, openReadTab, PASSABLE_CERT_ERRORS } from "../../../src/web/browser/renderer.js";
import { BrowserSession, HOLD_DEFERRED, type BrowserSessionOptions, type PlaywrightModule } from "../../../src/web/browser/session.js";
import { BLOCKED_BY_CHROME, MIN_RENDER_MS, StageLog, stageLabel, type CertKind, type RenderRequest } from "../../../src/web/render-types.js";
import { SAME_SITE_BUSY } from "../../../src/web/extension/wire.js";
import { HIDDEN_ATTR } from "../../../src/web/page-snapshot.js";
import { parseHTML } from "linkedom";
import { makeCa, makeLeaf } from "../../helpers/certs.js";
import { createServer as createHttps, type Server as HttpsServer } from "node:https";
import { cleanupEach, removeHome } from "../../helpers/cleanups.js";
import { testCore } from "../../helpers/test-core.js";
import { waitFor } from "../../helpers/wait.js";
import { blockAdminRequests } from "../../helpers/admin-block.js";
import { devPlaywright, loopbackIsPublic, cleanups, listen, PDF, html, sleep, Site, site, setup, req, lineSetup } from "./renderer-fixture.js";

describe.skipIf(!findBrowser())("LocalRenderer with the installed browser (3)", () => {
  it("under deny, a top-level private address is blocked_by_policy", async () => {
    const priv = await listen((_q, r) => html(r, "<p>private</p>"), "::1");
    const { renderer } = await setup();
    const e = await renderer.render(req(`http://[::1]:${priv.port}/`, { denyPrivate: true })).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy", extra: { setting: "network.private_addresses" } });
  }, 60_000);

  it("under deny, a redirect into a private host is blocked_by_policy, naming that host, with blocked on the error", async () => {
    let privateHits = 0;
    const priv = await listen((_q, r) => { privateHits++; html(r, "<p>private</p>"); }, "::1");
    const { renderer } = await setup();
    const s = await site(priv.port);
    const e = await renderer.render(req(`${s.base}/to-private`, { denyPrivate: true })).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy", extra: { setting: "network.private_addresses", blocked: [`lan.example.test:${priv.port} (private address)`] } });
    expect((e as Error).message).toMatch(/^lan\.example\.test is a private or local address/);
    expect(privateHits).toBe(0);
  }, 60_000);

  it("a Basic-auth page fails at once with the HTTP authentication error, and a normal page still loads its sub-resources", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const e = await renderer.render(req(`${s.base}/auth`)).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "upstream_error", message: "the page did not load (net::ERR_INVALID_AUTH_CREDENTIALS)" });
    expect(Date.now() - t0).toBeLessThan(10_000);
    const ok = await renderer.render(req(`${s.base}/pictures`));
    expect(ok).toMatchObject({ kind: "html", title: "Pics" });
    expect(s.hits).toContain("/big.svg");   // the sub-resources were not held back by the interception
    const js = await renderer.render(req(`${s.base}/js`));
    expect(js.html).toContain("inserted by script");
  }, 60_000);

  it("a frame that asks for authentication is cancelled and does not fail the read", async () => {
    const { renderer } = await setup();
    const s = await site();
    const res = await renderer.render(req(`${s.base}/auth-frame`));
    expect(res).toMatchObject({ kind: "html", title: "Framed auth" });
  }, 60_000);

  it("a page that navigates to this daemon's admin page is stopped", async () => {
    const { core, renderer } = await setup();
    const admin = await listen((_q, r) => html(r, "<title>admin</title><p>admin page</p>"));
    core.selfOrigins = new Set([`http://127.0.0.1:${admin.port}`]);
    blockAdminRequests(core);
    const s = await listen((_q, r) => html(r, `<title>go</title><script>location.href = 'http://127.0.0.1:${admin.port}/approvals'</script>`));
    const e = await renderer.render(req(`http://localhost:${s.port}/`)).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "blocked_by_policy", extra: { setting: "admin_page" } });
    expect((e as Error).message).toMatch(/the request may have reached it/);   // caught in flight (no filter under allow)
  }, 60_000);

  /** Clicks the page's button (a user gesture, which the browser's popup blocker wants) while a slow frame keeps the read open. */
  const clickWhenOpen = async (h: { context: { pages(): Array<{ url(): string; click(sel: string, o?: { timeout?: number }): Promise<void> }> } }, base: string, times: number): Promise<void> => {
    await waitFor(() => h.context.pages().some((p) => p.url().startsWith(base) && !p.url().includes("/pop")), 10_000);
    const page = h.context.pages().find((p) => p.url().startsWith(base))!;
    // One click that waits for the button: a retried short click can land twice under load (a third window).
    await page.click("#go", { timeout: 10_000 });
    for (let i = 1; i < times; i++) await page.click("#go");
  };

  it("a page that opens 2 windows is read; both close after the read, which counts them", async () => {
    const { renderer, session } = await setup();
    const hits: string[] = [];
    const s = await listen((q, r) => {
      hits.push(q.url ?? "");
      if (q.url === "/opens") return html(r, `<title>Opens</title><p>${"Text of the page. ".repeat(20)}</p><button id=go onclick="window.open('/pop')">go</button><iframe src="/slow?ms=2500"></iframe>`);
      if (q.url?.startsWith("/slow")) return void setTimeout(() => html(r, "<p>slow</p>"), 2500);
      return html(r, "<title>Popup</title><p>an ad</p>");
    });
    const h = await session.get({ visible: true });
    const base = `http://localhost:${s.port}`;
    const reading = renderer.render(req(`${base}/opens`, { visible: true }));
    await clickWhenOpen(h as never, base, 2);
    const res = await reading;
    expect(res).toMatchObject({ kind: "html", title: "Opens", popups: 2 });
    expect(hits.filter((x) => x === "/pop").length).toBe(2);
    await waitFor(() => h.context.pages().filter((p) => p.url().startsWith(base)).length === 0, 10_000);
  }, 60_000);

  it("a window a popup opens is counted and closed too", async () => {
    const { renderer, session } = await setup();
    const s = await listen((q, r) => {
      if (q.url === "/opens") return html(r, `<title>Opens</title><p>${"Text of the page. ".repeat(20)}</p><button id=go onclick="window.open('/pop')">go</button><iframe src="/slow?ms=2500"></iframe>`);
      if (q.url?.startsWith("/slow")) return void setTimeout(() => html(r, "<p>slow</p>"), 2500);
      if (q.url === "/pop") return html(r, "<title>Popup</title><button id=go2 onclick=\"window.open('/pop2')\">again</button>");
      return html(r, "<title>Popup 2</title><p>an ad</p>");
    });
    const h = await session.get({ visible: true });
    const base = `http://localhost:${s.port}`;
    const reading = renderer.render(req(`${base}/opens`, { visible: true }));
    await clickWhenOpen(h as never, base, 1);
    await waitFor(() => h.context.pages().some((p) => p.url() === `${base}/pop`), 10_000);
    const pop = h.context.pages().find((p) => p.url() === `${base}/pop`)!;
    await pop.click("#go2");
    const res = await reading;
    expect(res).toMatchObject({ kind: "html", popups: 2 });
    await waitFor(() => h.context.pages().filter((p) => p.url().startsWith(base)).length === 0, 10_000);
  }, 60_000);

  it("a popup that asks for authentication is cancelled; it does not fail the read and is closed", async () => {
    const { renderer, session } = await setup();
    const authHits: string[] = [];
    const s = await listen((q, r) => {
      if (q.url === "/opens") return html(r, `<title>Opens</title><p>${"Text of the page. ".repeat(20)}</p><button id=go onclick="window.open('/auth')">go</button><iframe src="/slow?ms=2500"></iframe>`);
      if (q.url?.startsWith("/slow")) return void setTimeout(() => html(r, "<p>slow</p>"), 2500);
      authHits.push(q.url ?? "");
      r.writeHead(401, { "www-authenticate": 'Basic realm="private"' });
      return r.end("no");
    });
    const h = await session.get({ visible: true });
    const base = `http://localhost:${s.port}`;
    const reading = renderer.render(req(`${base}/opens`, { visible: true }));
    await clickWhenOpen(h as never, base, 1);
    const res = await reading;
    expect(res).toMatchObject({ kind: "html", title: "Opens", popups: 1 });
    expect(authHits.length).toBeGreaterThan(0);
    await waitFor(() => h.context.pages().filter((p) => p.url().startsWith(base)).length === 0, 10_000);
  }, 60_000);

  it("a page that opens no window carries no popups field", async () => {
    const { renderer } = await setup();
    const s = await site();
    const res = await renderer.render(req(`${s.base}/js`));
    expect("popups" in res).toBe(false);
  }, 60_000);

  it("a popup to this daemon's admin page stops the read, and the popup is closed", async () => {
    const { core, renderer, session } = await setup();
    const admin = await listen((_q, r) => html(r, "<title>admin</title><p>admin page</p>"));
    core.selfOrigins = new Set([`http://127.0.0.1:${admin.port}`]);
    blockAdminRequests(core);
    const s = await listen((q, r) => {
      if (q.url?.startsWith("/slow")) return void setTimeout(() => html(r, "<p>slow</p>"), 2500);
      return html(r, `<title>go</title><p>${"Text. ".repeat(40)}</p><button id=go onclick="window.open('http://127.0.0.1:${admin.port}/approvals')">go</button><iframe src="/slow?ms=2500"></iframe>`);
    });
    const h = await session.get({ visible: true });
    const base = `http://localhost:${s.port}`;
    const reading = renderer.render(req(`${base}/`, { visible: true })).catch((x: unknown) => x);
    await clickWhenOpen(h as never, base, 1);
    expect(await reading).toMatchObject({ cause: "blocked_by_policy", extra: { setting: "admin_page" } });
    await waitFor(() => h.context.pages().every((p) => !p.url().startsWith(base) && !p.url().includes(`:${admin.port}`)), 10_000);
  }, 60_000);

  it("a read in progress when the visible window is asked for finishes first (the headless browser is replaced after it)", async () => {
    const { renderer, session } = await setup();
    const s = await site();
    const pending = renderer.render(req(`${s.base}/slow?ms=1500&n=9`)).catch((x: unknown) => x);
    await waitFor(() => s.starts.some((x) => x.path.includes("n=9")), 30_000);
    const headless = session.running!.pid;
    const v = await session.get({ visible: true });
    expect(await pending).toMatchObject({ kind: "html", title: "slow" });
    expect(v.visible).toBe(true);
    expect(session.running!.pid).not.toBe(headless);
  }, 60_000);

});
