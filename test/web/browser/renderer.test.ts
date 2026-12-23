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
describe("the same-site line (core.queue local|<host>)", () => {
  it("three reads of one site run one after another, none refused", async () => {
    const { r, queue, starts, finish, hold } = lineSetup();
    const reads = ["a", "b", "c"].map((p) => r.render(req(`http://one.example.test/${p}`)));
    await hold("http://one.example.test/a");
    await sleep(50);
    expect(starts).toEqual(["http://one.example.test/a"]);
    expect(queue.pending("local|one.example.test")).toMatchObject({ running: { label: "one.example.test" }, waiting: 2 });
    finish.get("http://one.example.test/a")!();
    await hold("http://one.example.test/b");
    await sleep(50);
    expect(starts).toEqual(["http://one.example.test/a", "http://one.example.test/b"]);
    finish.get("http://one.example.test/b")!();
    await hold("http://one.example.test/c");
    finish.get("http://one.example.test/c")!();
    await expect(Promise.all(reads)).resolves.toHaveLength(3);
    expect(queue.pending("local|one.example.test")).toEqual({ waiting: 0, waiters: [] });
  });

  it("a waiter whose budget would leave less than 10 s for rendering is skipped with SAME_SITE_BUSY", async () => {
    const { r, starts, finish, hold } = lineSetup();
    const holder = r.render(req("http://one.example.test/a"));
    await hold("http://one.example.test/a");
    const t0 = Date.now();
    const e = await r.render(req("http://one.example.test/b", { deadline: Date.now() + MIN_RENDER_MS + 300 })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "unreachable", message: SAME_SITE_BUSY, extra: { skip: true, extension: "busy" } });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(Date.now() - t0).toBeLessThan(2_000);
    // A waiter already past that point leaves at once.
    const late = await r.render(req("http://one.example.test/c", { deadline: Date.now() + 1_000 })).catch((x: unknown) => x);
    expect(late).toMatchObject({ message: SAME_SITE_BUSY });
    expect(starts).toEqual(["http://one.example.test/a"]);
    finish.get("http://one.example.test/a")!();
    await holder;
  });

  it("an aborted waiter leaves the line, and the next one gets the turn", async () => {
    const { r, starts, finish, hold } = lineSetup();
    const holder = r.render(req("http://one.example.test/a"));
    await hold("http://one.example.test/a");
    const ac = new AbortController();
    const gone = r.render(req("http://one.example.test/b"), ac.signal).catch((x: unknown) => x);
    const next = r.render(req("http://one.example.test/c"));
    await sleep(30);
    ac.abort();
    expect(await gone).toMatchObject({ cause: "unreachable", message: "the read was cancelled by the caller" });
    finish.get("http://one.example.test/a")!();
    await holder;
    await hold("http://one.example.test/c");
    expect(starts).toEqual(["http://one.example.test/a", "http://one.example.test/c"]);
    finish.get("http://one.example.test/c")!();
    await next;
  });

  it("the turn is released on every path: a holder that hangs and is aborted lets the next read start", async () => {
    const { r, starts, finish, hold } = lineSetup();
    const ac = new AbortController();
    const hung = r.render(req("http://one.example.test/a"), ac.signal).catch((x: unknown) => x);
    await hold("http://one.example.test/a");
    const next = r.render(req("http://one.example.test/b"));
    await sleep(30);
    ac.abort();
    expect(await hung).toBeInstanceOf(Error);
    await hold("http://one.example.test/b");
    finish.get("http://one.example.test/b")!();
    await next;
    // An error from the page step releases it too.
    const ri = r as unknown as { renderIn: () => Promise<never> };
    ri.renderIn = async () => { throw new SonbalError("unreachable", "boom"); };
    await expect(r.render(req("http://one.example.test/c"))).rejects.toMatchObject({ message: "boom" });
    await expect(r.render(req("http://one.example.test/d"))).rejects.toMatchObject({ message: "boom" });
    expect(starts).toEqual(["http://one.example.test/a", "http://one.example.test/b"]);
  });

  it("another site is not held up by a busy one", async () => {
    const { r, starts, finish, hold } = lineSetup();
    const a = r.render(req("http://one.example.test/a"));
    await hold("http://one.example.test/a");
    const b = r.render(req("http://two.example.test/b"));
    await hold("http://two.example.test/b");
    expect(starts).toHaveLength(2);
    finish.get("http://one.example.test/a")!();
    finish.get("http://two.example.test/b")!();
    await Promise.all([a, b]);
  });
});

describe("LocalRenderer without a browser", () => {
  it("refuses a non-http address and this daemon's admin page before opening anything", async () => {
    const core = await testCore();
    let gets = 0;
    const session = { get: async () => { gets++; throw new Error("not reached"); }, touch: () => {}, running: undefined, onExit: () => () => {} } as unknown as BrowserSession;
    const r = new LocalRenderer(core, { session });
    core.selfOrigins = new Set(["http://127.0.0.1:7662"]);
    blockAdminRequests(core);
    await expect(r.render(req("file:///etc/passwd"))).rejects.toMatchObject({ cause: "bad_request" });
    const e = await r.render(req("http://127.0.0.1:7662/approvals")).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect(e).toMatchObject({ cause: "blocked_by_policy", extra: { setting: "admin_page" } });
    expect(gets).toBe(0);
    await r.close();
    await core.close();
  });

  it("passes onProgress to the session, and a browser still being prepared at the open bound says to try again in a minute", async () => {
    const core = await testCore();
    const seen: unknown[] = [];
    const session = {
      get: (o: { onProgress?: (m: string) => void }) => { seen.push(o); o.onProgress?.("preparing the browser module (3 MB to download)"); return new Promise(() => {}); },
      touch: () => {}, running: undefined, onExit: () => () => {},
    } as unknown as BrowserSession;
    const r = new LocalRenderer(core, { session, openMs: 50 });
    const progress: string[] = [];
    const e = await r.render(req("http://127.0.0.1:9/x", { onProgress: (m) => progress.push(m) })).catch((x: unknown) => x);
    expect(e).toMatchObject({ cause: "unreachable", message: "the browser (or its module) is still being prepared; try again in a minute", extra: { retry_in_s: 60, next_steps: ["The browser is still being prepared; call again in about a minute."] } });
    expect(progress).toEqual(["preparing the browser module (3 MB to download)"]);
    expect(seen).toEqual([expect.objectContaining({ visible: false })]);
    await r.close();
    await core.close();
  });
});

describe("StageLog onBegin", () => {
  it("is told each stage once as it begins (a stage that already runs is not told again)", () => {
    const begun: string[] = [];
    const log = new StageLog((s) => begun.push(stageLabel(s)));
    log.begin("navigate");
    log.begin("navigate");
    log.begin("load");
    log.begin("collect");
    expect(begun).toEqual(["nav", "load", "html"]);
    expect(log.end().map((x) => x.stage)).toEqual(["navigate", "load", "collect"]);
  });
});

describe("certKindOfNavError", () => {
  it("passes only the three listed certificate errors", () => {
    expect(PASSABLE_CERT_ERRORS).toEqual({
      "net::ERR_CERT_DATE_INVALID": "expired", "net::ERR_CERT_COMMON_NAME_INVALID": "name_mismatch", "net::ERR_CERT_AUTHORITY_INVALID": "untrusted",
    });
    const table: Array<[string, CertKind | undefined]> = [
      ["page.goto: net::ERR_CERT_DATE_INVALID at https://x.test/\nCall log:", "expired"],
      ["net::ERR_CERT_COMMON_NAME_INVALID", "name_mismatch"],
      ["page.goto: net::ERR_CERT_AUTHORITY_INVALID at https://x.test/", "untrusted"],
      ["net::ERR_CERT_REVOKED", undefined],
      ["net::ERR_CERT_PINNED_KEY_MISSING", undefined],
      ["net::ERR_SSL_PROTOCOL_ERROR", undefined],
      ["net::ERR_CONNECTION_RESET", undefined],
      ["net::ERR_BLOCKED_BY_CLIENT at https://x.test/", undefined],   // Safe Browsing's (and HTTPS-first's) error text
      ["Timeout 15000ms exceeded", undefined],
    ];
    for (const [m, k] of table) expect(certKindOfNavError(m), m).toBe(k);
  });
});

describe("collectFrames", () => {
  const MAIN = { url: () => "http://main.example.test/", isDetached: () => false };
  const frame = (url: string, content: () => Promise<string>) => ({ url: () => url, isDetached: () => false, content });
  const pageOf = (frames: unknown[]) => ({ mainFrame: () => MAIN, frames: () => [MAIN, ...frames] }) as never;
  const never = (): Promise<string> => new Promise(() => {});
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };

  it("a frame that never answers, one that throws and one that rejects late are skipped within the bound; the good one comes", async () => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    try {
      const late = (): Promise<string> => new Promise((_ok, no) => setTimeout(() => no(new Error("detached late")), FRAME_CONTENT_MS + 500));
      const t0 = Date.now();
      const out = await collectFrames(pageOf([
        frame("http://a.example.test/hang", never),
        frame("http://a.example.test/throws", () => Promise.reject(new Error("detached"))),
        frame("http://a.example.test/late", late),
        frame("http://a.example.test/good", async () => "<p>GOOD</p>"),
      ]), () => false, () => 60_000);
      const took = Date.now() - t0;
      expect(out).toEqual([{ url: "http://a.example.test/good", html: "<p>GOOD</p>" }]);
      expect(took).toBeGreaterThanOrEqual(FRAME_CONTENT_MS - 100);
      expect(took).toBeLessThan(FRAME_CONTENT_MS + 500);
      await sleep(1_000);   // past the late rejection
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", onUnhandled); }
  }, 20_000);

  it("a remaining deadline shorter than the bound clamps the wait", async () => {
    const t0 = Date.now();
    const out = await collectFrames(pageOf([frame("http://a.example.test/hang", never)]), () => false, () => 400);
    expect(out).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });

  it("skips non-http frames and admin-origin frames, and keeps at most FRAMES_MAX", async () => {
    const frames = [
      frame("about:blank", async () => "x"), frame("data:text/html,x", async () => "x"), frame("blob:http://a.example.test/1", async () => "x"),
      frame("http://admin.example.test/s", async () => "x"),
      ...Array.from({ length: 60 }, (_v, i) => frame(`http://a.example.test/f${i}`, async () => `<p>${i}</p>`)),
    ];
    const out = await collectFrames(pageOf(frames), (u) => u.startsWith("http://admin."), () => 60_000);
    expect(out).toHaveLength(FRAMES_MAX);
    expect(out[0]!.url).toBe("http://a.example.test/f0");
    expect(out.every((f) => f.url.startsWith("http://a.example.test/f"))).toBe(true);
  });
});

describe("countMeaningfulImages", () => {
  const MAIN = { url: () => "http://main.example.test/", isDetached: () => false, evaluate: async () => 2 };
  const frame = (url: string, evaluate: () => Promise<unknown>) => ({ url: () => url, isDetached: () => false, evaluate });
  const pageOf = (frames: unknown[]) => ({ mainFrame: () => MAIN, frames: () => [MAIN, ...frames] }) as never;

  it("adds the main frame's count and each readable frame's; a frame that never answers, throws, or is not http(s) or the admin page adds nothing", async () => {
    const t0 = Date.now();
    const n = await countMeaningfulImages(pageOf([
      frame("http://a.example.test/one", async () => 3),
      frame("http://a.example.test/hang", () => new Promise(() => {})),
      frame("http://a.example.test/throws", () => Promise.reject(new Error("detached"))),
      frame("about:blank", async () => 50),
      frame("http://admin.example.test/s", async () => 50),
    ]), (u) => u.startsWith("http://admin."), () => 400);
    expect(n).toBe(5);
    expect(Date.now() - t0).toBeLessThan(1_500);
  });
});

describe("openReadTab", () => {
  /** A handle whose browser records CDP calls and whose context announces the created tab like playwright does. */
  function fakeHandle(o: { visible: boolean; announce?: boolean | "early"; noSession?: boolean }) {
    const calls: Array<{ method: string; params?: unknown }> = [];
    const listeners = new Set<(p: unknown) => void>();
    const pages: Array<{ id: string }> = [{ id: "USER" }];
    const newPage = vi.fn(async () => ({ id: "NEWPAGE" }));
    const context = {
      pages: () => [...pages],
      on: (_e: string, cb: (p: unknown) => void) => { listeners.add(cb); },
      off: (_e: string, cb: (p: unknown) => void) => { listeners.delete(cb); },
      newPage,
      newCDPSession: async (p: { id: string }) => ({
        send: async () => ({ targetInfo: { targetId: p.id } }), detach: async () => {},
      }),
    };
    const browser = {
      newBrowserCDPSession: async () => {
        if (o.noSession) throw new Error("Target closed");
        return {
          send: async (method: string, params?: unknown) => {
            calls.push({ method, ...(params !== undefined ? { params } : {}) });
            if (method === "Target.createTarget") {
              if (o.announce === "early") {
                // The page event arrives before createTarget answers (and so before its target id is known).
                const p = { id: "T1" };
                pages.push(p);
                for (const l of listeners) l(p);
              } else if (o.announce !== false) {
                // Another tab of the user's appears first; then the read's own.
                setTimeout(() => { for (const l of listeners) l({ id: "OTHER" }); }, 5);
                setTimeout(() => { const p = { id: "T1" }; pages.push(p); for (const l of listeners) l(p); }, 10);
              }
              return { targetId: "T1" };
            }
            return {};
          },
          detach: async () => {},
        };
      },
    };
    return { handle: { browser, context, visible: o.visible } as unknown as Parameters<typeof openReadTab>[0], calls, listeners, newPage };
  }

  it("in the visible window: creates the tab in the background over CDP and picks that page by its target id", async () => {
    const f = fakeHandle({ visible: true });
    const r = await openReadTab(f.handle);
    expect(r).toEqual({ page: { id: "T1" }, targetId: "T1" });
    expect(f.calls).toEqual([{ method: "Target.createTarget", params: { url: "about:blank", background: true } }]);
    expect(f.newPage).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it("the page event arriving before createTarget answers is still picked", async () => {
    const f = fakeHandle({ visible: true, announce: "early" });
    expect(await openReadTab(f.handle, { pickupMs: 2_000 })).toEqual({ page: { id: "T1" }, targetId: "T1" });
    expect(f.listeners.size).toBe(0);
  });

  it("no browser CDP session: fails without leaving a page listener", async () => {
    const f = fakeHandle({ visible: true, noSession: true });
    await expect(openReadTab(f.handle)).rejects.toThrow("Target closed");
    expect(f.listeners.size).toBe(0);
    expect(f.calls).toEqual([]);
  });

  it("headless: playwright's newPage", async () => {
    const f = fakeHandle({ visible: false });
    expect(await openReadTab(f.handle)).toEqual({ page: { id: "NEWPAGE" } });
    expect(f.calls).toEqual([]);
  });

  it("a created tab that never shows up is closed and the read fails (nothing left in the user's window)", async () => {
    const f = fakeHandle({ visible: true, announce: false });
    await expect(openReadTab(f.handle, { pickupMs: 50 })).rejects.toMatchObject({ cause: "unreachable", message: "the browser did not hand over the read's tab" });
    expect(f.calls).toEqual([
      { method: "Target.createTarget", params: { url: "about:blank", background: true } },
      { method: "Target.closeTarget", params: { targetId: "T1" } },
    ]);
    expect(f.listeners.size).toBe(0);
  });
});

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

  it("a page that stops responding fails within the read's deadline and frees its host and tab", async () => {
    const { renderer } = await setup({ config: "web:\n  browser:\n    tabs: 1\n", challengeWaitMs: 1_000 });
    const s = await site();
    const t0 = Date.now();
    const e = await renderer.render(req(`${s.base}/busy`, { timeout_ms: 2_000 })).catch((x: unknown) => x);
    const took = Date.now() - t0;
    expect(e).toMatchObject({ cause: "unreachable" });
    expect((e as Error).message).toMatch(/^the page stopped responding within \d+ s$/);
    expect(took).toBeLessThan(47_000);   // 2 s + 0.3 s + 1 s + 10 s (load after a check) + 15 s (a page that says it is loading) + 2 s (scroll) + 10 s margin
    const r = await renderer.render(req(`${s.base}/js`));   // same host, the only tab
    expect(r.html).toContain("inserted by script");
  }, 60_000);

  it("a read deadline sooner than the window's own budget fails the read with its stages", async () => {
    const { renderer } = await setup({ challengeWaitMs: 1_000 });
    const s = await site();
    const t0 = Date.now();
    const e = await renderer.render(req(`${s.base}/busy`, { timeout_ms: 2_000, deadline: t0 + 6_000 })).catch((x: unknown) => x);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(e).toMatchObject({ cause: "unreachable", message: expect.stringMatching(/^the page stopped responding within [4-6] s$/) });
    const stages = (e as SonbalError).extra.stages!;
    expect(stages.map((x) => x.stage)).toContain("load");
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

  it("counts the content images of the page and its frames (a loaded size over 100 px, or an alt)", async () => {
    const { renderer } = await setup();
    const s = await site();
    const r = await renderer.render(req(`${s.base}/pictures`));
    expect(r.meaningfulImages).toBe(2);   // the 200 px picture, and the framed one with an alt; not the 16 px icon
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
