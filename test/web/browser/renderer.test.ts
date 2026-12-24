import net, { type AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { SonbalError } from "../../../src/core/types.js";
import { certKindOfNavError, collectFrames, countMeaningfulImages, FRAME_CONTENT_MS, FRAMES_MAX, LocalRenderer, openReadTab, PASSABLE_CERT_ERRORS } from "../../../src/web/browser/renderer.js";
import { BrowserSession } from "../../../src/web/browser/session.js";
import { MIN_RENDER_MS, StageLog, stageLabel, type CertKind } from "../../../src/web/render-types.js";
import { SAME_SITE_BUSY } from "../../../src/web/extension/wire.js";
import { testCore } from "../../helpers/test-core.js";
import { blockAdminRequests } from "../../helpers/admin-block.js";
import { html, sleep, site, req, lineSetup } from "./renderer-fixture.js";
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
