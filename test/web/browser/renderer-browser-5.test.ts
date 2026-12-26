import net, { type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { LocalRenderer } from "../../../src/web/browser/renderer.js";
import { HOLD_DEFERRED } from "../../../src/web/browser/session.js";
import { HIDDEN_ATTR } from "../../../src/web/page-snapshot.js";
import { parseHTML } from "linkedom";
import { waitFor } from "../../helpers/wait.js";
import { listen, html, site, setup, req } from "./renderer-fixture.js";

describe.skipIf(!findBrowser())("LocalRenderer with the installed browser (5)", () => {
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

  it("a page that is waited for is only looked at: its elements are marked and its HTML is taken at the start and at the end", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/watched`));
    expect(r.html!.match(/more words/g)!.length).toBeGreaterThan(4);   // it was waited for
    expect(r.html).toContain(`id="x" style="display:none" ${HIDDEN_ATTR}=""`);
    expect(/data-touched="(\d+)"/.exec(r.html!)?.[1]).toBe("1");   // by the first; the last is taken before the count goes up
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
