import net, { type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { findBrowser } from "../../../src/web/browser/find.js";
import { LocalRenderer } from "../../../src/web/browser/renderer.js";
import { waitFor } from "../../helpers/wait.js";
import { PDF, html, sleep, site, setup, req, listen } from "./renderer-fixture.js";
describe.skipIf(!findBrowser())("LocalRenderer with the installed browser (6)", () => {
  it("a page that stops responding fails within the read's deadline and names its stages, and frees its host and tab", async () => {
    const { renderer } = await setup({ config: "web:\n  browser:\n    tabs: 1\n", challengeWaitMs: 1_000 });
    const s = await site();
    const t0 = Date.now();
    const e = await renderer.render(req(`${s.base}/busy`, { timeout_ms: 2_000, deadline: t0 + 6_000 })).catch((x: unknown) => x);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(e).toMatchObject({ cause: "unreachable", message: expect.stringMatching(/^the page stopped responding within [1-6] s$/) });
    expect((e as SonbalError).extra.stages!.map((x) => x.stage)).toContain("load");
    const r = await renderer.render(req(`${s.base}/js`));   // same host, the only tab
    expect(r.html).toContain("inserted by script");
  }, 60_000);

  it("a long extra_ms is part of the read's deadline (no false 'stopped responding')", async () => {
    // Without extra_ms in it the deadline would be 2 s + 1 s + 10 s; the read waits 14 s after the load.
    const { renderer } = await setup({ challengeWaitMs: 1_000 });
    const s = await site();
    const r = await renderer.render(req(`${s.base}/js`, { timeout_ms: 2_000, wait: { until: "load", extra_ms: 14_000 } }));
    expect(r.html).toContain("inserted by script");
  }, 60_000);

  it("with one tab, two different hosts are read one after the other", async () => {
    const { renderer } = await setup({ config: "web:\n  browser:\n    tabs: 1\n" });
    const s = await site();
    await Promise.all([
      renderer.render(req(`${s.base}/slow?ms=800&n=1`)),
      renderer.render(req(`http://localhost:${s.port}/slow?ms=800&n=2`)),
    ]);
    const at = (n: number): number => s.starts.find((x) => x.path.includes(`n=${n}`))!.at;
    expect(Math.abs(at(2) - at(1))).toBeGreaterThanOrEqual(700);
  }, 60_000);

  it("a download in progress is cancelled when the read is given up (the server sees the browser hang up)", async () => {
    const { renderer } = await setup();
    const s = await site();
    const ac = new AbortController();
    const pending = renderer.render(req(`${s.base}/endless-later`, { max_bytes: 1e9 }), ac.signal).catch((x: unknown) => x);
    await waitFor(() => s.endless.sent > 0, 30_000);
    await sleep(300);
    ac.abort();
    const at = Date.now();
    expect(await pending).toMatchObject({ cause: "unreachable" });
    await waitFor(() => s.endless.closedAt !== undefined, 5_000);
    expect(s.endless.closedAt! - at).toBeLessThan(3_000);
  }, 60_000);

  it("an endless download past max_bytes is stopped soon after the limit", async () => {
    const { renderer } = await setup();
    const s = await site();
    const max = 500_000;
    const e = await renderer.render(req(`${s.base}/endless`, { max_bytes: max })).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "bad_request", extra: { setting: "web.max_bytes" } });
    await waitFor(() => s.endless.closedAt !== undefined, 5_000);
    // The cancel follows the browser's progress reports, so some more arrives past the limit: a bound in bytes depends
    // on the bandwidth (a bound of 5 × max_bytes failed at 2.55 MB under load), one in time does not. Measured: about 0.45 s.
    const crossed = s.endless.log.find((x) => x.sent > max)!.at;
    expect(s.endless.closedAt! - crossed).toBeLessThan(2_000);
  }, 60_000);

  it("a page that downloads a PDF after a JS redirect, or at once, gives the file", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/redirect-pdf`));
    expect(r.kind).toBe("file");
    expect(r.file?.name).toBe("report.pdf");
    expect(r.file?.mime).toBe("application/pdf");
    expect(Buffer.from(r.file!.bytes)).toEqual(PDF);
    expect(r.final_url).toBe(`${s.base}/report.pdf`);
    expect(r.status).toBe(200);

    const direct = await renderer.render(req(`${s.base}/report.pdf`));
    expect(direct.kind).toBe("file");
    expect(Buffer.from(direct.file!.bytes)).toEqual(PDF);
  }, 60_000);

  it("a page with a same-origin and a cross-origin iframe returns both frames (a data: frame is skipped)", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/with-frames`));
    expect(r.frames?.map((f) => f.url)).toEqual([`${s.base}/frame-a`, `http://localhost:${s.port}/frame-b`]);
    expect(r.frames![0]!.html).toContain("FRAME A TEXT");
    expect(r.frames![1]!.html).toContain("FRAME B TEXT");
  }, 60_000);

  it("a page that a script opens in a frame of another page is waited for; a server's redirect is not", async () => {
    // A place on a map: opened alone, it goes to the map (another host), which opens the place beside itself after a while.
    const { renderer } = await setup();
    let port = 0;
    const words = "The map and its many words. ".repeat(40);
    ({ port } = await listen((q, r) => {
      if (q.url!.startsWith("/place/")) return html(r, `<title>Place</title><h1>Station Pharmacy</h1><p>Opens at 09:00, closes at 22:00.</p><script>if (self === top) location.href = "http://127.0.0.1:${port}/map?id=7654321"</script>`);
      if (q.url!.startsWith("/moved/")) { r.writeHead(302, { location: `http://127.0.0.1:${port}/plain?id=7654321` }); return void r.end(); }
      if (q.url!.startsWith("/map")) return html(r, `<title>Map</title><p>${words}</p><script>setTimeout(() => { const f = document.createElement("iframe"); f.width = 300; f.src = "http://localhost:${port}/place/7654321"; document.body.append(f); }, 2500)</script>`);
      html(r, `<title>Plain</title><p>${words}</p>`);
    }));
    const r = await renderer.render(req(`http://localhost:${port}/place/7654321`));
    expect(r.final_url).toBe(`http://127.0.0.1:${port}/map?id=7654321`);
    expect(r.frames?.find((f) => f.url === `http://localhost:${port}/place/7654321`)?.html).toContain("Opens at 09:00");
    const at = Date.now();
    expect((await renderer.render(req(`http://localhost:${port}/moved/7654321`))).final_url).toContain("/plain?id=7654321");
    expect(Date.now() - at).toBeLessThan(4_500);
  }, 60_000);

  it("counts the content images of the page and its frames (a loaded size over 100 px, or an alt)", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/pictures`));
    expect(r.meaningfulImages).toBe(2);   // the 200 px picture, and the framed one with an alt; not the 16 px icon
  }, 60_000);

});
