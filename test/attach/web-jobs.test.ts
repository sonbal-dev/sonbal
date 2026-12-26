// The jobs a hub hands an attached PC for the web (W4): browser.read renders with this PC's renderers, browser.open shows
// an address in the user's browser or the dedicated window, web.fetch fetches on this PC. Fake renderers stand in for the
// browsers; the fake site is on loopback.
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWebJobHandlers, type BrowserReadAnswer, type WebFetchAnswer } from "../../src/attach/web-jobs.js";
import { globalFetch } from "../../src/core/http.js";
import { SonbalError } from "../../src/core/types.js";
import { MIN_RENDER_MS } from "../../src/web/read.js";
import { SAME_SITE_BUSY } from "../../src/web/extension/wire.js";
import type { Renderer, RenderRequest, RenderResult } from "../../src/web/render-types.js";
import { testCore } from "../helpers/test-core.js";
import { blockAdminRequests } from "../helpers/admin-block.js";

const MB = 1024 * 1024;
const PAGE = "<html><head><title>T</title></head><body><p>hello</p></body></html>";

class FakeRenderer implements Renderer {
  readonly calls: RenderRequest[] = [];
  constructor(readonly id: string, readonly label: string, private readonly answer: (req: RenderRequest) => RenderResult | Promise<RenderResult>, readonly authoritative = false) {}
  async render(req: RenderRequest): Promise<RenderResult> { this.calls.push(req); return this.answer(req); }
}
const page = (html = PAGE, extra: Partial<RenderResult> = {}) => (req: RenderRequest): RenderResult =>
  ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html, ...extra });
const skip = (msg: string) => (): never => { throw new SonbalError("unreachable", msg, { skip: true }); };
const args = (extra: Record<string, unknown> = {}) => ({ url: "https://site.example/a", timeout_ms: 30_000, max_bytes: 5 * MB, deny_private: false, ...extra });
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(SonbalError);
  return e as SonbalError;
};

describe("browser.read", () => {
  it("tells the PC's extension whether it may pass a warning: skip with a dedicated window next, allow for a signed-in site or without one", async () => {
    const run = async (o: { renderers: () => FakeRenderer[]; login?: boolean; recorded?: boolean }): Promise<string | undefined> => {
      const list = o.renderers();
      const core = await testCore({ renderers: list });
      if (o.recorded) await core.loginHosts.add(["site.example"], "local");
      await createWebJobHandlers(core)["browser.read"](args(o.login ? { login: true } : {}));
      await core.close();
      return list[0]!.calls[0]!.warningPass;
    };
    const both = () => [new FakeRenderer("extension", "your browser", page()), new FakeRenderer("local", "this computer's browser", page())];
    expect(await run({ renderers: both })).toBe("skip");
    expect(await run({ renderers: both, login: true })).toBe("allow");   // the hub says the site is signed in
    expect(await run({ renderers: both, recorded: true })).toBe("allow");   // this PC recorded its login host
    expect(await run({ renderers: () => [new FakeRenderer("extension", "your browser", page())] })).toBe("allow");
    // The dedicated window is never told anything.
    const list = both();
    const core = await testCore({ renderers: [new FakeRenderer("extension", "your browser", skip("not connected")), list[1]!] });
    await createWebJobHandlers(core)["browser.read"](args());
    expect(list[1]!.calls[0]!.warningPass).toBeUndefined();
    await core.close();
  });

  it("renders with the PC's renderers in order: the extension first, then the dedicated window", async () => {
    const ext = new FakeRenderer("extension", "your browser", skip("the extension is not connected"));
    const local = new FakeRenderer("local", "this computer's browser", page());
    const core = await testCore({ renderers: [ext, local] });
    const h = createWebJobHandlers(core);
    const a = await h["browser.read"](args({ wait: { until: "networkidle", extra_ms: 500 } })) as BrowserReadAnswer;
    expect(a).toMatchObject({ via: "local", final_url: "https://site.example/a", status: 200, challenge: "none", kind: "html", html: PAGE });
    expect(a.tried).toEqual([{ via: "extension", detail: expect.stringContaining("not connected") }]);
    expect(ext.calls).toHaveLength(1);
    expect(local.calls[0]).toMatchObject({ url: "https://site.example/a", timeout_ms: 30_000, max_bytes: 5 * MB, denyPrivate: false, wait: { until: "networkidle", extra_ms: 500 } });
    await core.close();
  });

  it("a final failure of the extension (Safe Browsing's warning) ends the job: the dedicated window is not tried", async () => {
    const ext = new FakeRenderer("extension", "your browser", () => { throw new SonbalError("blocked_by_policy", "marked dangerous", { final: true }); }, true);
    const local = new FakeRenderer("local", "this computer's browser", page());
    const core = await testCore({ renderers: [ext, local] });
    const e = await failure(createWebJobHandlers(core)["browser.read"](args()));
    expect(e).toMatchObject({ cause: "blocked_by_policy", message: "marked dangerous", extra: { final: true } });
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a name the user's browser cannot resolve is not tried again in the dedicated window", async () => {
    const ext = new FakeRenderer("extension", "your browser", () => { throw new SonbalError("unreachable", "the page did not load (net::ERR_NAME_NOT_RESOLVED)"); });
    const local = new FakeRenderer("local", "this computer's browser", page());
    const core = await testCore({ renderers: [ext, local] });
    expect((await failure(createWebJobHandlers(core)["browser.read"](args()))).message).toContain("ERR_NAME_NOT_RESOLVED");
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a final failure that comes as the job's time runs out is still the final failure, not a time-out", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());   // the job's time is over
    try {
      const ext = new FakeRenderer("extension", "your browser", () => { throw new SonbalError("blocked_by_policy", "marked dangerous", { final: true }); }, true);
      const core = await testCore({ renderers: [ext] });
      const e = await failure(createWebJobHandlers(core)["browser.read"](args()));
      expect(e).toMatchObject({ cause: "blocked_by_policy", message: "marked dangerous", extra: { final: true } });
      await core.close();
    } finally { spy.mockRestore(); }
  });

  it("the hub's time left becomes this PC's own deadline, and the renderer's stages go back", async () => {
    const stages = [{ stage: "load" as const, ms: 900 }, { stage: "wait_text" as const, ms: 1200, chars: 55 }];
    const ext = new FakeRenderer("extension", "your browser", page(PAGE, { stages }), true);
    const core = await testCore({ renderers: [ext] });
    const h = createWebJobHandlers(core);
    const before = Date.now();
    const a = await h["browser.read"](args({ deadline_in_ms: 40_000 })) as BrowserReadAnswer;
    expect(ext.calls[0]!.deadline).toBeGreaterThanOrEqual(before + 40_000);
    expect(ext.calls[0]!.deadline).toBeLessThanOrEqual(Date.now() + 40_000);
    expect(a.stages).toEqual(stages);
    // An older hub sends none: no deadline, and a malformed one is ignored.
    await h["browser.read"](args());
    await h["browser.read"](args({ deadline_in_ms: "soon" }));
    expect(ext.calls[1]!.deadline).toBeUndefined();
    expect(ext.calls[2]!.deadline).toBeUndefined();
    await core.close();
  });

  it("with the extension first and the dedicated window after it, the extension's deadline leaves the window MIN_RENDER_MS (P2)", async () => {
    const ext = new FakeRenderer("extension", "your browser", skip("the extension is not connected"), true);
    const local = new FakeRenderer("local", "this computer's browser", page());
    const core = await testCore({ renderers: [ext, local] });
    const h = createWebJobHandlers(core);
    await h["browser.read"](args({ deadline_in_ms: 80_000 }));
    const e = ext.calls[0]!.deadline!, l = local.calls[0]!.deadline!;
    expect(l - e).toBe(MIN_RENDER_MS);
    // Alone, the extension keeps the whole deadline.
    const solo = new FakeRenderer("extension", "your browser", page(), true);
    const core2 = await testCore({ renderers: [solo] });
    await createWebJobHandlers(core2)["browser.read"](args({ deadline_in_ms: 80_000 }));
    expect(solo.calls[0]!.deadline! - e).toBeGreaterThan(MIN_RENDER_MS - 1_000);
    await core.close();
    await core2.close();
  });

  it("renderers that all only waited in the same-site line end the job with a busy skip; one real failure does not", async () => {
    const busy = (): never => { throw new SonbalError("unreachable", SAME_SITE_BUSY, { skip: true, extension: "busy" }); };
    const a = new FakeRenderer("extension", "your browser", busy, true);
    const b = new FakeRenderer("local", "this computer's browser", busy);
    const core = await testCore({ renderers: [a, b] });
    const e = await failure(createWebJobHandlers(core)["browser.read"](args()));
    expect(e).toMatchObject({ cause: "unreachable", message: SAME_SITE_BUSY, extra: { skip: true, extension: "busy" } });
    await core.close();
    const c = new FakeRenderer("extension", "your browser", busy, true);
    const d = new FakeRenderer("local", "this computer's browser", () => { throw new SonbalError("unreachable", "the browser closed during the read"); });
    const core2 = await testCore({ renderers: [c, d] });
    const e2 = await failure(createWebJobHandlers(core2)["browser.read"](args()));
    expect(e2.extra.skip).toBeUndefined();
    expect(e2.message).toContain("the browser closed during the read");
    await core2.close();
  });

  it("the first renderer that gives the page ends the walk, with no tried list", async () => {
    const ext = new FakeRenderer("extension", "your browser", page(PAGE, { title: "T", frames: [{ url: "https://f.example/", html: "<p>f</p>" }], dialogs: [{ type: "alert", message: "hi" }], blocked: ["x:1 (private address)"] }), true);
    const local = new FakeRenderer("local", "this computer's browser", page());
    const core = await testCore({ renderers: [ext, local] });
    const a = await createWebJobHandlers(core)["browser.read"](args()) as BrowserReadAnswer;
    expect(a.via).toBe("extension");
    expect(a.tried).toBeUndefined();
    expect(a).toMatchObject({ title: "T", frames: [{ url: "https://f.example/", html: "<p>f</p>" }], dialogs: [{ type: "alert", message: "hi" }], blocked: ["x:1 (private address)"] });
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("carries the warning the PC's own browser passed to the hub (W6 Task 20)", async () => {
    const passed = new FakeRenderer("extension", "your browser", page(PAGE, { warningPassed: { kind: "certificate", cert: "expired" } }), true);
    const core = await testCore({ renderers: [passed] });
    expect(((await createWebJobHandlers(core)["browser.read"](args())) as BrowserReadAnswer).warningPassed).toEqual({ kind: "certificate", cert: "expired" });
    await core.close();
  });

  it("carries the renderer's notes to the hub", async () => {
    const noted = new FakeRenderer("extension", "your browser", page(PAGE, { notes: ["1 frame did not answer in 3 s"] }), true);
    const core = await testCore({ renderers: [noted] });
    expect(((await createWebJobHandlers(core)["browser.read"](args())) as BrowserReadAnswer).notes).toEqual(["1 frame did not answer in 3 s"]);
    await core.close();
  });

  it("carries the renderer's popup count to the hub", async () => {
    const opened = new FakeRenderer("local", "l", page(PAGE, { popups: 2 }));
    const core = await testCore({ renderers: [opened] });
    expect(((await createWebJobHandlers(core)["browser.read"](args())) as BrowserReadAnswer).popups).toBe(2);
    await core.close();
  });

  it("carries the renderer's content image count to the hub, and none when the renderer gave none", async () => {
    const counted = new FakeRenderer("local", "l", page(PAGE, { meaningfulImages: 4 }));
    const core = await testCore({ renderers: [counted] });
    expect(((await createWebJobHandlers(core)["browser.read"](args())) as BrowserReadAnswer).meaningfulImages).toBe(4);
    await core.close();
    const plain = new FakeRenderer("local", "l", page());
    const core2 = await testCore({ renderers: [plain] });
    expect("meaningfulImages" in ((await createWebJobHandlers(core2)["browser.read"](args())) as BrowserReadAnswer)).toBe(false);
    await core2.close();
  });

  it("returns a file as base64, and refuses one over 20 MB before sending", async () => {
    const bytes = new Uint8Array([1, 2, 3, 250]);
    const small = new FakeRenderer("local", "l", (req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "file", file: { name: "a.pdf", mime: "application/pdf", bytes } }));
    const core = await testCore({ renderers: [small] });
    const a = await createWebJobHandlers(core)["browser.read"](args()) as BrowserReadAnswer;
    expect(a).toMatchObject({ kind: "file", file: { name: "a.pdf", mime: "application/pdf", base64: Buffer.from(bytes).toString("base64") } });
    await core.close();

    const big = new FakeRenderer("local", "l", (req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "file", file: { name: "b.bin", mime: "application/octet-stream", bytes: new Uint8Array(20 * MB + 1) } }));
    const core2 = await testCore({ renderers: [big] });
    const e = await failure(createWebJobHandlers(core2)["browser.read"](args({ max_bytes: 20 * MB })));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toContain("larger than 20 MB");
    await core2.close();
  });

  it("refuses a page over max_bytes (HTML plus frames)", async () => {
    const r = new FakeRenderer("local", "l", page("x".repeat(600), { frames: [{ url: "https://f.example/", html: "y".repeat(600) }] }));
    const core = await testCore({ renderers: [r] });
    const e = await failure(createWebJobHandlers(core)["browser.read"](args({ max_bytes: 1000 })));
    expect(e.cause).toBe("bad_request");
    await core.close();
  });

  it("takes the stricter private-address policy", async () => {
    const r = new FakeRenderer("local", "l", page());
    const core = await testCore({ renderers: [r] });   // this PC allows private addresses
    const h = createWebJobHandlers(core);
    await h["browser.read"](args({ deny_private: true }));
    await h["browser.read"](args({ deny_private: false }));
    expect(r.calls.map((c) => c.denyPrivate)).toEqual([true, false]);
    await core.close();

    const r2 = new FakeRenderer("local", "l", page());
    const core2 = await testCore({ renderers: [r2], config: "network:\n  private_addresses: deny\n" });
    await createWebJobHandlers(core2)["browser.read"](args({ deny_private: false }));
    expect(r2.calls[0]!.denyPrivate).toBe(true);
    await core2.close();
  });

  it("honours web.browser.use: dedicated leaves the extension out", async () => {
    const ext = new FakeRenderer("extension", "your browser", page());
    const local = new FakeRenderer("local", "l", page());
    const core = await testCore({ renderers: [ext, local], config: "web:\n  browser:\n    use: dedicated\n" });
    const a = await createWebJobHandlers(core)["browser.read"](args()) as BrowserReadAnswer;
    expect(a.via).toBe("local");
    expect(ext.calls).toHaveLength(0);
    await core.close();
  });

  it("with no renderer that works fails with each renderer's reason", async () => {
    const ext = new FakeRenderer("extension", "your browser", skip("the extension is not connected"));
    const local = new FakeRenderer("local", "l", () => { throw new SonbalError("unreachable", "no browser is installed"); });
    const core = await testCore({ renderers: [ext, local] });
    const e = await failure(createWebJobHandlers(core)["browser.read"](args()));
    expect(e.message).toContain("the extension is not connected");
    expect(e.message).toContain("no browser is installed");
    await core.close();
  });

  it("an authoritative renderer's unresolved check ends the walk and is answered as it is", async () => {
    const ext = new FakeRenderer("extension", "your browser", page(PAGE, { challenge: "unresolved" }), true);
    const local = new FakeRenderer("local", "l", page());
    const core = await testCore({ renderers: [ext, local] });
    const a = await createWebJobHandlers(core)["browser.read"](args()) as BrowserReadAnswer;
    expect(a).toMatchObject({ via: "extension", challenge: "unresolved" });
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("refuses arguments over the limits", async () => {
    const core = await testCore({ renderers: [new FakeRenderer("local", "l", page())] });
    const h = createWebJobHandlers(core);
    for (const bad of [{ timeout_ms: 90_000 }, { max_bytes: 30 * MB }, { timeout_ms: 0 }, { url: "" }, { url: "ftp://x.example/" }]) {
      expect((await failure(h["browser.read"](args(bad)))).cause).toBe("bad_request");
    }
    await core.close();
  });
});

describe("browser.open", () => {
  const conn = { pairing: { name: "pc-ext", browser: { name: "chrome" } } } as never;
  const stubs = (connected: boolean) => {
    const opened: string[] = []; const requested: unknown[] = [];
    return {
      opened, requested,
      hub: { pick: () => (connected ? conn : undefined), pairings: { list: () => (connected ? [{}] : []) }, request: async (_c: unknown, op: string, a: unknown) => { requested.push([op, a]); return {}; } } as never,
      window: { open: async (u: string) => { opened.push(u); return { url: u, downloads: "x" }; } } as never,
    };
  };

  it("opens in the user's browser when an extension is connected, else in the dedicated window", async () => {
    const ext = new FakeRenderer("extension", "your browser", page());
    const core = await testCore({ renderers: [ext, new FakeRenderer("local", "l", page())] });
    const s = stubs(true);
    expect(await createWebJobHandlers(core, { hub: s.hub, window: s.window })["browser.open"]({ url: "https://site.example/login" })).toEqual({ opened: "extension" });
    expect(s.requested).toEqual([["open", { url: "https://site.example/login" }]]);
    expect(s.opened).toEqual([]);

    const s2 = stubs(false);
    expect(await createWebJobHandlers(core, { hub: s2.hub, window: s2.window })["browser.open"]({ url: "https://site.example/login" })).toEqual({ opened: "dedicated" });
    expect(s2.opened).toEqual(["https://site.example/login"]);
    await core.close();
  });

  it("opens a file of this PC in the user's browser (checked here, where the file is), fragment kept", async () => {
    const core = await testCore({ renderers: [] });
    const dir = mkdtempSync(join(tmpdir(), "pc-file-"));
    const p = join(dir, "보고서.pdf");
    writeFileSync(p, "%PDF-1.4\n");
    const s = stubs(true);
    const launched: string[][] = [];
    const h = createWebJobHandlers(core, { hub: s.hub, window: s.window, launchFile: (_f, a) => { launched.push(a); }, findBrowser: () => ({ path: "chrome", kind: "chrome" }) });
    const href = `${pathToFileURL(p).href}#page=2`;
    expect(await h["browser.open"]({ url: href })).toEqual({ opened: "file" });
    expect(await h["browser.open"]({ url: p })).toEqual({ opened: "file" });
    expect(launched).toEqual([[href], [pathToFileURL(p).href]]);
    expect((await failure(h["browser.open"]({ url: join(dir, "none.pdf") }))).cause).toBe("bad_request");
    expect(s.requested).toEqual([]);
    await core.close();
  });

  it("refuses an address that is not http(s)", async () => {
    const core = await testCore({ renderers: [] });
    const s = stubs(false);
    expect((await failure(createWebJobHandlers(core, { hub: s.hub, window: s.window })["browser.open"]({ url: "file:///x" }))).cause).toBe("bad_request");
    await core.close();
  });
});

describe("web.fetch", () => {
  const server = createServer((q, s) => {
    if (q.url === "/file") { s.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-disposition": 'attachment; filename="r.html"' }); s.end(Buffer.from([60, 112, 62, 255])); return; }
    if (q.url === "/busy") { s.writeHead(429, { "retry-after": "30" }); s.end(""); return; }
    if (q.url === "/to-admin") { s.writeHead(302, { location: `${admin}/settings` }); s.end(); return; }
    if (q.url === "/settings") { adminHits++; s.writeHead(200, { "content-type": "text/html" }); s.end("<p>admin</p>"); return; }
    s.writeHead(404); s.end();
  });
  let base = "";
  /** This PC's admin page: the same loopback server under another name (another origin). */
  let admin = "";
  let adminHits = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    admin = `http://localhost:${port}`;
  });
  afterAll(() => { server.close(); });

  it("refuses a redirect to this PC's admin page before following it", async () => {
    const core = await testCore({ fetch: globalFetch });
    core.selfOrigins = new Set([admin]);
    blockAdminRequests(core);
    const e = await failure(createWebJobHandlers(core)["web.fetch"]({ url: `${base}/to-admin`, max_bytes: 5 * MB, deny_private: false }));
    expect(e.cause).toBe("blocked_by_policy");
    expect(e.extra.setting).toBe("admin_page");
    expect(adminHits).toBe(0);
    await core.close();
  });

  it("fetches on the PC and hands back the body as base64", async () => {
    const core = await testCore({ fetch: globalFetch });
    const a = await createWebJobHandlers(core)["web.fetch"]({ url: `${base}/file`, max_bytes: 5 * MB, deny_private: false }) as WebFetchAnswer;
    expect(a).toMatchObject({ final_url: `${base}/file`, status: 200, content_type_header: "text/html; charset=utf-8", filename: "r.html", redirects: [] });
    expect([...Buffer.from(a.body_base64, "base64")]).toEqual([60, 112, 62, 255]);
    const busy = await createWebJobHandlers(core)["web.fetch"]({ url: `${base}/busy`, max_bytes: 5 * MB, deny_private: false }) as WebFetchAnswer;
    expect(busy).toMatchObject({ status: 429, retry_in_s: 30 });
    await core.close();
  });

  it("with deny_private refuses a private address", async () => {
    const core = await testCore({ fetch: globalFetch });   // this PC allows private addresses; the hub's stricter policy wins
    const e = await failure(createWebJobHandlers(core)["web.fetch"]({ url: `${base}/file`, max_bytes: 5 * MB, deny_private: true }));
    expect(e.cause).toBe("blocked_by_policy");
    await core.close();
  });

  it("refuses arguments over the limits", async () => {
    const core = await testCore({ fetch: globalFetch });
    const h = createWebJobHandlers(core);
    expect((await failure(h["web.fetch"]({ url: `${base}/file`, max_bytes: 30 * MB, deny_private: false }))).cause).toBe("bad_request");
    expect((await failure(h["web.fetch"]({ url: "nope", max_bytes: 1000, deny_private: false }))).cause).toBe("bad_request");
    await core.close();
  });
});

describe("browser.open budget", () => {
  const conn = { pairing: { name: "pc-ext", browser: { name: "chrome" } } } as never;
  const withRenderer = (connection: (o: { signal?: AbortSignal }) => Promise<unknown>) =>
    Object.assign(new FakeRenderer("extension", "your browser", page()), { connection });

  it("ends before the hub's deadline when the extension never connects, and nothing opens afterwards", async () => {
    const requested: unknown[] = [];
    const hub = { pick: () => undefined, pairings: { list: () => [{}] }, request: async (...a: unknown[]) => { requested.push(a); return {}; } } as never;
    // A wait that honours the signal, as the extension renderer's does.
    const r = withRenderer((o) => new Promise((_, reject) => o.signal?.addEventListener("abort", () => reject(new SonbalError("unreachable", "cancelled")))));
    const core = await testCore({ renderers: [r] });
    const t0 = Date.now();
    const e = await failure(createWebJobHandlers(core, { hub, openBudgetMs: 80 })["browser.open"]({ url: "https://site.example/login" }));
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(e.message).toMatch(/nothing was opened|not connected/);
    await new Promise((res) => setTimeout(res, 150));
    expect(requested).toEqual([]);
    await core.close();
  });

  it("drops a connection that arrives after the budget (a wait that ignores the signal)", async () => {
    const requested: unknown[] = [];
    const hub = { pick: () => undefined, pairings: { list: () => [{}] }, request: async (...a: unknown[]) => { requested.push(a); return {}; } } as never;
    const r = withRenderer(() => new Promise((res) => setTimeout(() => res(conn), 200)));
    const core = await testCore({ renderers: [r] });
    const e = await failure(createWebJobHandlers(core, { hub, openBudgetMs: 60 })["browser.open"]({ url: "https://site.example/login" }));
    expect(e.message).toContain("nothing was opened");
    await new Promise((res) => setTimeout(res, 300));
    expect(requested).toEqual([]);
    await core.close();
  });
});

describe("a host this PC's own network rests on (it blocked this network)", () => {
  it("web.fetch and browser.read answer with the rest, and nothing is requested or rendered", async () => {
    const { BlockRests, SELF_NETWORK } = await import("../../src/web/block-rest.js");
    const { jobFailureExtra } = await import("../../src/node-link.js");
    const local = new FakeRenderer("local", "this computer's browser", page());
    let requested = 0;
    const core = await testCore({ renderers: [local], fetch: async (url, init) => { requested++; return globalFetch(url, init); } });
    await BlockRests.of(core).start(SELF_NETWORK, "site.example", "it answered 403: test").saved;
    const h = createWebJobHandlers(core);
    for (const run of [() => h["web.fetch"]({ url: "https://site.example/a", max_bytes: 5 * MB, deny_private: false }), () => h["browser.read"](args())]) {
      const e = await failure(run());
      expect(e.cause).toBe("rate_limited");
      expect(e.message).toMatch(/^site\.example blocked this network \(it answered 403: test\); not requested again until /);
      expect(e.extra.retry_in_s).toBe(30 * 60);
      // What travels to the hub: the reason and the time left, so the hub keeps this PC's rest.
      expect(jobFailureExtra(e.extra)).toMatchObject({ retry_in_s: 30 * 60, block_rest: { why: "it answered 403: test", host: "site.example" } });
    }
    expect(requested).toBe(0);
    expect(local.calls).toHaveLength(0);
    await core.close();
  });
});

describe("a redirect to a host this PC's own network rests on", () => {
  it("web.fetch stops at the hop: the rest names the host it rests on, and the hop is not requested", async () => {
    const { BlockRests, SELF_NETWORK } = await import("../../src/web/block-rest.js");
    const { jobFailureExtra } = await import("../../src/node-link.js");
    const asked: string[] = [];
    const core = await testCore({
      fetch: async (url) => {
        asked.push(url);
        return { status: 302, headers: { get: (n: string) => (n.toLowerCase() === "location" ? "https://rested.example/x" : null) }, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    await BlockRests.of(core).start(SELF_NETWORK, "rested.example", "it answered 403: test").saved;
    const e = await failure(createWebJobHandlers(core)["web.fetch"]({ url: "https://site.example/a", max_bytes: 5 * MB, deny_private: false }));
    expect(e.cause).toBe("rate_limited");
    expect(e.message).toMatch(/^rested\.example blocked this network/);
    expect(jobFailureExtra(e.extra)).toMatchObject({ block_rest: { why: "it answered 403: test", host: "rested.example" } });
    expect(asked).toEqual(["https://site.example/a"]);
    await core.close();
  });
});
