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

describe.skipIf(!findBrowser())("LocalRenderer with the installed browser (2)", () => {
  it("a frameset page returns its frames", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/frameset`));
    expect(r.frames?.map((f) => f.html.includes("FRAME A TEXT") || f.html.includes("FRAME B TEXT"))).toEqual([true, true]);
  }, 60_000);

  it("frames count toward max_bytes", async () => {
    const { renderer } = await setup();
    const s = await site();
    expect((await renderer.render(req(`${s.base}/small-with-big-frame`, { max_bytes: 100_000 }))).frames).toHaveLength(1);
    await expect(renderer.render(req(`${s.base}/small-with-big-frame`, { max_bytes: 4000 }))).rejects.toMatchObject({ cause: "bad_request", extra: { setting: "web.max_bytes" } });
  }, 60_000);

  it("a frame whose response has not started (about:blank still) is left out and does not stall the read (the 3 s bound itself: collectFrames tests)", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/slow-frame`, { wait: { until: "domcontentloaded" } }));
    expect(Date.now() - t0).toBeLessThan(14_000);   // the empty page is waited for (8 s), then its frames (3 s)
    expect(r.frames?.map((f) => f.url)).toEqual([`${s.base}/frame-a`]);   // the unanswered frame has no address yet, so it is left out
    expect(r.frames?.some((f) => f.html.includes("FRAME A TEXT"))).toBe(true);
  }, 60_000);

  it("a download or a page over max_bytes is bad_request", async () => {
    const { renderer } = await setup();
    const s = await site();
    await expect(renderer.render(req(`${s.base}/big.bin`, { max_bytes: 100_000 }))).rejects.toMatchObject({ cause: "bad_request", extra: { setting: "web.max_bytes" } });
    await expect(renderer.render(req(`${s.base}/big-html`, { max_bytes: 1000 }))).rejects.toMatchObject({ cause: "bad_request" });
  }, 60_000);

  it("a bot check that clears by itself is waited for: challenge waited, with the final content", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/challenge-clears`));
    expect(r.challenge).toBe("waited");
    expect(r.html).toContain("the real content");
    expect(r.title).toBe("Real page");
    expect(r.status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 60_000);

  it("a bot check that never clears is unresolved after about 30 s, and nothing is clicked", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/challenge-forever`));
    const took = Date.now() - t0;
    expect(r.challenge).toBe("unresolved");
    expect(r.status).toBe(403);
    expect(r.html).toContain("Checking your browser");
    expect(took).toBeGreaterThanOrEqual(29_000);
    expect(took).toBeLessThan(40_000);
    expect(s.hits.filter((p) => p === "/challenge-forever")).toHaveLength(1);   // waited, not reloaded
  }, 45_000);

  it("a static refusal page is a block page at once: no 30 s wait", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/deny-static`));
    expect(r.challenge).toBe("unresolved");
    expect(r.refused).toBe(true);
    expect(r.status).toBe(403);
    expect(Date.now() - t0).toBeLessThan(10_000);
  }, 45_000);

  it("a page whose load never fires (a never-ending image request) is read within dcl + 10 s", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/load-never`, { timeout_ms: 40_000 }));
    const took = Date.now() - t0;
    expect(r.html).toContain("The page's own words");
    expect(r.challenge).toBe("none");
    expect(took).toBeGreaterThanOrEqual(9_000);
    expect(took).toBeLessThan(20_000);
  }, 60_000);

  it("a networkidle read of a page that never goes idle is read within dcl + 10 s too", async () => {
    const { renderer } = await setup();
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/load-never`, { timeout_ms: 40_000, wait: { until: "networkidle" } }));
    expect(r.html).toContain("The page's own words");
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 60_000);

  it("text inside an open shadow root is read (nested roots too), in the page's HTML", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/shadow`));
    expect(r.html).toContain("SHADOW ROOT TEXT");
    expect(r.html).toContain("NESTED ROOT TEXT");
    expect(r.html).not.toContain("<template");
    expect(r.html).toContain("A short light line.");
  }, 45_000);

  it("elements the browser does not render are marked in the page's HTML (a display:none modal, a hidden menu)", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/hidden-modal`));
    const { document } = parseHTML(r.html);
    const marked = Array.from(document.querySelectorAll(`[${HIDDEN_ATTR}]`)).map((e) => e.getAttribute("id"));
    expect(marked).toEqual(expect.arrayContaining(["modal", "mob"]));
    for (const id of ["main", "shown", "faq"]) expect(marked).not.toContain(id);
    // A closed accordion's content (content-visibility in current Chrome, which keeps its layout boxes) is in the HTML either way.
    expect(r.html).toContain("Parking is by the north gate.");
    // The snapshot's HTML keeps the document's doctype, with its public and system ids.
    expect(r.html?.startsWith('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd">')).toBe(true);
  }, 45_000);

  it("same host: one tab at a time, the rest wait in line and none is refused; another host runs in parallel", async () => {
    const { renderer } = await setup();
    const s = await site();
    const local = `http://localhost:${s.port}`;
    const first = renderer.render(req(`${s.base}/slow?ms=1200&n=1`));
    const second = renderer.render(req(`${s.base}/slow?ms=200&n=2`));
    const third = renderer.render(req(`${s.base}/slow?ms=200&n=3`));
    const other = renderer.render(req(`${local}/slow?ms=1200&n=4`));
    const [a, b, c, d] = await Promise.all([first, second, third, other]);
    expect([a, b, c, d].map((x) => x.html)).toEqual([expect.stringContaining("n=1"), expect.stringContaining("n=2"), expect.stringContaining("n=3"), expect.stringContaining("n=4")]);
    const at = (n: number): number => s.starts.find((x) => x.path.includes(`n=${n}`))!.at;
    expect(at(2) - at(1)).toBeGreaterThanOrEqual(1100);   // the second started after the first was answered
    expect(at(3)).toBeGreaterThanOrEqual(at(2) + 150);     // the third after the second (first come, first served)
    expect(Math.abs(at(4) - at(1))).toBeLessThan(1100);    // the other host did not wait
  }, 60_000);

  it("a read in the browser a control session holds behind the filter goes on without a relaunch and is told why its settings wait", async () => {
    const { renderer, session } = await setup();
    const s = await site();
    const release = session.hold("aaaaaaaaaaaa");
    await renderer.withEgress((proxy) => session.get({ visible: true, proxy }));
    const held = session.running!.pid;
    const r = await renderer.render(req(`${s.base}/js`));   // no filter asked for: deferred, never a relaunch
    expect(r.html).toContain("inserted by script");
    expect(r.deferred).toBe(HOLD_DEFERRED);
    // A download read the same way says so too (m9).
    const f = await renderer.render(req(`${s.base}/redirect-pdf`));
    expect(f.kind).toBe("file");
    expect(f.deferred).toBe(HOLD_DEFERRED);
    expect(session.running!.pid).toBe(held);
    release();
  }, 60_000);

  it("the browser dying mid-render is unreachable, and the next render relaunches and works", async () => {
    const { renderer, session } = await setup();
    const s = await site();
    const pending = renderer.render(req(`${s.base}/slow?ms=8000&n=9`)).catch((x: unknown) => x);
    await waitFor(() => s.starts.some((x) => x.path.includes("n=9")), 30_000);
    const t0 = Date.now();
    process.kill(session.running!.pid);
    const e = await pending;
    expect(e).toMatchObject({ cause: "unreachable", message: "the browser closed during the read" });
    expect(Date.now() - t0).toBeLessThan(5_000);
    const r = await renderer.render(req(`${s.base}/js`));
    expect(r.html).toContain("inserted by script");
  }, 60_000);

  it("under deny, the page's requests to private addresses are refused by the filter and reported by host", async () => {
    const priv = await listen((_q, r) => html(r, "<p>private</p>"), "::1");
    let privateHits = 0;
    priv.server.on("request", () => { privateHits++; });
    const { renderer, session } = await setup();
    const s = await site(priv.port);
    const r = await renderer.render(req(`${s.base}/private-reach`, { denyPrivate: true, wait: { until: "load", extra_ms: 500 } }));
    expect(r.html).toContain("public page");
    expect(privateHits).toBe(0);
    expect(r.blocked).toEqual(expect.arrayContaining([`[::1]:${priv.port} (private address)`, `lan.example.test:${priv.port} (private address)`]));
    expect(JSON.stringify(r.blocked)).not.toContain("secret");
    expect(session.running?.proxy).toBe(renderer.egressProxyUrl);

    // a second deny read keeps the same filter (no relaunch); closing the browser stops the filter
    const pid = session.running!.pid;
    await renderer.render(req(`${s.base}/js`, { denyPrivate: true }));
    expect(session.running!.pid).toBe(pid);
    const url = renderer.egressProxyUrl!;
    await session.close();
    await waitFor(() => renderer.egressProxyUrl === undefined, 5_000);
    const port = Number(new URL(url).port);
    const refused = await new Promise<boolean>((ok) => { const c = net.connect(port, "127.0.0.1"); c.on("connect", () => { c.destroy(); ok(false); }); c.on("error", () => ok(true)); });
    expect(refused).toBe(true);
  }, 60_000);

});
