import net, { type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { findBrowser } from "../../../src/web/browser/find.js";
import { collectFrames, LocalRenderer } from "../../../src/web/browser/renderer.js";
import { CHALLENGE_WAIT_MS } from "../../../src/web/waits.js";
import { html, site, setup, req } from "./renderer-fixture.js";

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

  it("a bot check that never clears is unresolved when its wait (30 s unless set) is over, and nothing is clicked", async () => {
    expect(CHALLENGE_WAIT_MS).toBe(30_000);
    const { renderer } = await setup({ challengeWaitMs: 4_000 });
    const s = await site();
    const t0 = Date.now();
    const r = await renderer.render(req(`${s.base}/challenge-forever`));
    const took = Date.now() - t0;
    expect(r.challenge).toBe("unresolved");
    expect(r.status).toBe(403);
    expect(r.html).toContain("Checking your browser");
    expect(took).toBeGreaterThanOrEqual(3_500);
    expect(took).toBeLessThan(15_000);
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
});
