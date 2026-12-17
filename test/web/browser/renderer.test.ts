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

// The devDependency stands in for the downloaded module, so these tests never download anything.
const devPlaywright = async (): Promise<PlaywrightModule> => await import("playwright-core");
// The fake site is on 127.0.0.1, which these tests treat as the public internet; ::1 stands in for a private address.
const loopbackIsPublic = (ip: string): boolean => (ip === "127.0.0.1" ? false : isPrivateIp(ip));

const cleanups = cleanupEach();

async function listen(handler: (q: IncomingMessage, r: ServerResponse) => void, host = "127.0.0.1"): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((ok) => server.listen(0, host, () => ok()));
  cleanups.push(() => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }));
  return { server, port: (server.address() as AddressInfo).port };
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const html = (r: ServerResponse, body: string, status = 200): void => { r.writeHead(status, { "content-type": "text/html; charset=utf-8" }); r.end(body); };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Site {
  base: string; port: number; hits: string[]; starts: Array<{ path: string; at: number }>; headers: Record<string, IncomingMessage["headers"]>;
  /** The endless download: bytes written so far (and when each chunk went), and when the browser hung up. */
  endless: { sent: number; log: Array<{ at: number; sent: number }>; closedAt?: number };
}

/** The fake site. Routes: see the switch. */
async function site(privatePort = 0): Promise<Site> {
  const s: Site = { base: "", port: 0, hits: [], starts: [], headers: {}, endless: { sent: 0, log: [] } };
  const { port } = await listen((q, r) => {
    const u = new URL(q.url ?? "/", "http://x");
    s.hits.push(u.pathname);
    s.starts.push({ path: u.pathname + u.search, at: Date.now() });
    s.headers[u.pathname] = q.headers;
    switch (u.pathname) {
      case "/js":
        return html(r, "<title>JS page</title><div id=app></div><script>document.getElementById('app').textContent = 'inserted by script ' + navigator.userAgent</script>");
      case "/redirect-phish":   // a page that sends the browser on by script after it loaded
        return html(r, `<title>Moving on</title><p>${"One moment, this page forwards you. ".repeat(12)}</p><script>setTimeout(() => { location.href = ${JSON.stringify(u.searchParams.get("to") ?? "")}; }, 300)</script>`);
      case "/redirect-pdf":
        return html(r, "<title>Download</title><p>Your file is on its way</p><script>setTimeout(() => { location.href = '/report.pdf'; }, 50)</script>");
      case "/report.pdf":
        r.writeHead(200, { "content-type": "application/pdf", "content-disposition": "attachment; filename=\"report.pdf\"" });
        return r.end(PDF);
      case "/big.bin":
        r.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=\"big.bin\"" });
        return r.end(Buffer.alloc(300_000, 1));
      case "/challenge-clears": {
        if (/passed=1/.test(q.headers.cookie ?? "")) return html(r, "<title>Real page</title><p id=real>the real content</p>");
        return html(r, "<title>Just a moment...</title><p>Checking your browser before accessing the site.</p>" +
          "<script>setTimeout(() => { document.cookie = 'passed=1; path=/'; location.reload(); }, 3000)</script>", 403);
      }
      case "/challenge-forever":
        return html(r, "<title>Just a moment...</title><p>Checking your browser before accessing the site.</p>", 403);
      case "/deny-static":   // an edge server's static refusal page: final, nothing on it ever changes
        return html(r, "<title>Access Denied</title><h1>Access Denied</h1><p>You don't have permission to access \"http://shop.example.test/item\" on this server.</p><p>Reference #18.2f4e1b02.1700000000.1a2b3c4d</p>", 403);
      case "/load-never":   // the document is complete, but an image request never ends: `load` does not fire
        return html(r, `<title>Late load</title><p id=real>${"The page's own words are all here. ".repeat(12)}</p><img src="/hang.png">`);
      case "/hang.png":
        return void r.writeHead(200, { "content-type": "image/png" });
      case "/shadow":   // most of the words are in an open shadow root
        return html(r, "<title>Shadow</title><p>A short light line.</p><div id=h></div>" +
          `<script>const s = document.getElementById('h').attachShadow({ mode: 'open' }); s.innerHTML = '<p>SHADOW ' + 'ROOT TEXT ${"inside the root. ".repeat(20)}</p><div id=n></div>'; s.getElementById('n').attachShadow({ mode: 'open' }).innerHTML = '<p>NESTED ' + 'ROOT TEXT</p>';</script>`);
      case "/hidden-modal":   // a sign-in modal and a mobile-only menu that the browser does not render, a closed accordion
        return html(r, '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><title>Guide</title><style>.sheet-overlay{display:none}.menu-strip.narrow{visibility:hidden}</style>' +
          "<div id=modal class=sheet-overlay><p>Sign in to view</p><input type=password></div><nav id=mob class='menu-strip narrow'><a href=/m>menu</a></nav>" +
          `<main id=main><p id=shown>${"The guide's own words. ".repeat(12)}</p><details id=faq><summary>FAQ</summary><p id=answer>Parking is by the north gate.</p></details></main>`);
      case "/slow":
        return void setTimeout(() => html(r, `<title>slow</title><p>slow ${u.search}</p>`), Number(u.searchParams.get("ms") ?? 1000));
      case "/private-reach":
        return html(r, "<title>Reach</title><p>public page</p>" +
          `<iframe src="http://lan.example.test:${privatePort}/frame"></iframe>` +
          `<script>fetch('http://[::1]:${privatePort}/secret').catch(() => {}); fetch('http://lan.example.test:${privatePort}/secret2').catch(() => {});</script>`);
      case "/big-html":
        return html(r, `<title>big</title><p>${"x".repeat(5000)}</p>`);
      case "/ua":   // a cross-site frame (another host name) that fetches; the top page shows its client hints
        return html(r, `<title>UA</title><p id=brands></p><iframe src="http://localhost:${s.port}/ua-frame"></iframe>` +
          "<script>document.getElementById('brands').textContent = 'brands:' + JSON.stringify((navigator.userAgentData || {}).brands || [])</script>");
      case "/ua-frame":
        return html(r, "<script>fetch('/ua-fetch')</script>");
      case "/with-frames":   // a same-origin and a cross-origin (another host name) iframe, and a data: one that is skipped
        return html(r, `<title>Framed</title><p>outer text</p><iframe src="/frame-a"></iframe><iframe src="http://localhost:${s.port}/frame-b"></iframe><iframe src="data:text/html,<p>data frame</p>"></iframe>`);
      case "/frame-a": return html(r, "<p>FRAME A TEXT</p>");
      case "/frame-b": return html(r, "<p>FRAME B TEXT</p>");
      case "/frame-big": return html(r, `<p>${"y".repeat(5000)}</p>`);
      case "/pictures":
        return html(r, '<title>Pics</title><img src="/big.svg"><img src="/small.svg"><iframe src="/pictures-frame"></iframe>');
      case "/pictures-frame": return html(r, '<img src="/missing.png" alt="a framed chart">');
      case "/big.svg":
        r.writeHead(200, { "content-type": "image/svg+xml" });
        return r.end('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect width="200" height="200"/></svg>');
      case "/small.svg":
        r.writeHead(200, { "content-type": "image/svg+xml" });
        return r.end('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
      case "/frameset":
        return html(r, "<title>Set</title><frameset cols=\"50%,50%\"><frame src=\"/frame-a\"><frame src=\"/frame-b\"></frameset>");
      case "/small-with-big-frame": return html(r, "<title>S</title><p>small</p><iframe src=\"/frame-big\"></iframe>");
      case "/slow-frame": return html(r, "<title>SF</title><p>outer</p><iframe src=\"/frame-a\"></iframe><iframe src=\"/slow?ms=20000\"></iframe>");
      case "/busy":   // the page's script never returns: the renderer stops answering
        return html(r, "<title>busy</title><p>busy</p><script>setTimeout(() => { for (;;) {} }, 100)</script>");
      case "/endless-later":
        return html(r, "<title>soon</title><p>soon</p><script>setTimeout(() => { location.href = '/endless'; }, 50)</script>");
      case "/endless": {   // an attachment that never ends; how much was sent and when the browser hung up
        r.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=\"endless.bin\"" });
        const chunk = Buffer.alloc(64 * 1024, 7);
        const t = setInterval(() => { s.endless.sent += chunk.length; s.endless.log.push({ at: Date.now(), sent: s.endless.sent }); r.write(chunk); }, 10);
        r.on("close", () => { clearInterval(t); s.endless.closedAt = Date.now(); });
        return;
      }
      case "/auth":   // HTTP Basic authentication
        r.writeHead(401, { "www-authenticate": 'Basic realm="private"', "content-type": "text/html" });
        return r.end("<title>401</title>Unauthorized");
      case "/auth-frame":   // a page whose frame asks for authentication
        return html(r, `<title>Framed auth</title><p>${"The page's own words. ".repeat(20)}</p><iframe src="/auth"></iframe>`);
      case "/to-private":
        r.writeHead(302, { location: `http://lan.example.test:${privatePort}/` });
        return r.end();
      default:
        return html(r, "<title>nf</title>not found", 404);
    }
  });
  s.port = port;
  s.base = `http://127.0.0.1:${port}`;
  return s;
}

async function setup(o: { config?: string; challengeWaitMs?: number; session?: BrowserSessionOptions } = {}): Promise<{ core: Core; session: BrowserSession; renderer: LocalRenderer }> {
  const core = await testCore(o.config !== undefined ? { config: o.config } : {});
  const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: devPlaywright, ...o.session });
  const renderer = new LocalRenderer(core, {
    session,
    ...(o.challengeWaitMs !== undefined ? { challengeWaitMs: o.challengeWaitMs } : {}),
    proxy: { isPrivateIp: loopbackIsPublic, lookup: async (h) => (h === "lan.example.test" ? ["::1"] : ["127.0.0.1"]) },
  });
  cleanups.push(async () => {
    await renderer.close();
    await session.close();
    await core.close();
    await removeHome(core.paths.home);
  });
  return { core, session, renderer };
}

const req = (url: string, extra: Partial<RenderRequest> = {}): RenderRequest => ({ url, timeout_ms: 15_000, max_bytes: 1_000_000, denyPrivate: false, ...extra });

/** A renderer whose page step is controlled by the test (no browser): `starts` is the order the reads began in. */
function lineSetup(): { r: LocalRenderer; queue: CallQueue; starts: string[]; finish: Map<string, () => void>; hold: (url: string) => Promise<void> } {
  const session = { get: async () => { throw new Error("not reached"); }, touch: () => {}, running: undefined, onExit: () => () => {} } as unknown as BrowserSession;
  const starts: string[] = [];
  const finish = new Map<string, () => void>();
  const queue = new CallQueue();
  const r = new LocalRenderer({ ...({} as Core), config: { get: () => ({ web: { browser: { tabs: 4, exclude: [] } }, network: {} }) }, log: { warn() {}, info() {} }, selfOrigins: undefined, queue } as unknown as Core, { session });
  const ri = r as unknown as { renderIn: (u: URL, q: RenderRequest, s?: AbortSignal) => Promise<unknown> };
  ri.renderIn = async (u: URL, _q: RenderRequest, s?: AbortSignal) => {
    starts.push(u.href);
    await new Promise<void>((ok, no) => { finish.set(u.href, ok); s?.addEventListener("abort", () => no(new Error("aborted")), { once: true }); });
    return { final_url: u.href, status: 200, challenge: "none", kind: "html", html: "x" };
  };
  return { r, queue, starts, finish, hold: async (u) => { await waitFor(() => starts.includes(u), 5_000); } };
}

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
    expect(took).toBeLessThan(40_000);   // 2 s + 0.3 s + 1 s + 10 s (load after a check) + 8 s (thin page) + 2 s (scroll) + 10 s margin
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
    expect(Date.now() - t0).toBeLessThan(12_000);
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
    await waitFor(async () => { try { await page.click("#go", { timeout: 500 }); return true; } catch { return false; } }, 10_000);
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

  /** A loopback https server with a hand-made certificate; `hits` counts the requests that got through TLS. */
  async function tls(kind: "expired" | "name" | "self" | "reset", o: { hsts?: boolean; onHit?: (path: string) => void } = {}): Promise<{ base: string; hits: string[] }> {
    const hits: string[] = [];
    const now = Date.now();
    const day = 86_400_000;
    if (kind === "reset") {   // a plain TCP listener that hangs up on the TLS hello
      const server = net.createServer((c) => c.destroy());
      await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
      cleanups.push(() => new Promise<void>((ok) => server.close(() => ok())));
      return { base: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
    }
    const ca = makeCa("W6 test root");
    const leaf = kind === "self"
      ? makeLeaf({ names: ["127.0.0.1"], selfSigned: true, notBefore: new Date(now - day), notAfter: new Date(now + 30 * day) })
      : makeLeaf({ names: [kind === "name" ? "other.example.test" : "127.0.0.1"], ca, notBefore: new Date(now - (kind === "expired" ? 30 : 1) * day), notAfter: new Date(now + (kind === "expired" ? -day : 30 * day)) });
    const server: HttpsServer = createHttps({ key: leaf.keyPem, cert: leaf.certPem }, (q, r) => {
      const u = new URL(q.url ?? "/", "https://x");
      hits.push(u.pathname);
      o.onHit?.(u.pathname);
      if (o.hsts) r.setHeader("strict-transport-security", "max-age=31536000");
      if (u.pathname === "/late") return html(r, "late");
      if (u.pathname === "/late-page") return html(r, "<title>late page</title><p>late page</p><script>setTimeout(() => { fetch('/late').catch(() => {}); }, 100)</script>");
      if (u.pathname === "/slow") return void setTimeout(() => html(r, "<title>slow tls</title><p>slow tls page</p>"), 2500);
      html(r, "<title>TLS page</title><p>read over a bad certificate</p>");
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
    cleanups.push(() => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }));
    return { base: `https://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
  }

  it("expired / name mismatch / self-signed pages are read with certificate set", async () => {
    const { renderer } = await setup();
    // The test root is not trusted by this browser, and Chrome then reports the authority first for all three (the
    // spike saw the same, the OS store is not touched); the DATE_INVALID and COMMON_NAME_INVALID mapping is in the table above.
    for (const kind of ["expired", "name", "self"] as const) {
      const s = await tls(kind);
      const r = await renderer.render(req(`${s.base}/`));
      expect(r, kind).toMatchObject({ kind: "html", title: "TLS page", certificate: "untrusted" });
      expect(r.html).toContain("read over a bad certificate");
    }
  }, 90_000);

  it("a page with a good connection has no certificate field", async () => {
    const { renderer } = await setup();
    const s = await site();
    expect((await renderer.render(req(`${s.base}/js`))).certificate).toBeUndefined();
  }, 60_000);

  it("another tab of the same browser does not ignore certificate errors meanwhile, nor after the read", async () => {
    const { renderer, session } = await setup();
    const s = await tls("expired");
    const pending = renderer.render(req(`${s.base}/slow`));
    pending.catch(() => {});
    await waitFor(() => s.hits.includes("/slow"), 30_000);   // the second load (after the pass) reached the server
    const h = await session.get({ visible: false, lease: true });
    try {
      const other = await h.context.newPage();
      await expect(other.goto(`${s.base}/`, { timeout: 10_000 })).rejects.toThrow(/ERR_CERT_/);
      await other.close();
    } finally { h.release?.(); }
    expect(await pending).toMatchObject({ certificate: "untrusted", title: "slow tls" });
    const h2 = await session.get({ visible: false, lease: true });
    try {
      const after = await h2.context.newPage();
      await expect(after.goto(`${s.base}/`, { timeout: 10_000 })).rejects.toThrow(/ERR_CERT_/);
      await after.close();
    } finally { h2.release?.(); }
  }, 90_000);

  /** Records the order of Security.setIgnoreCertificateErrors sends (and anything `mark` adds) on the browser's tab sessions. */
  async function recordIgnore(session: BrowserSession): Promise<{ log: string[]; stop: () => void }> {
    const log: string[] = [];
    const h = await session.get({ visible: false, lease: true });
    const orig = h.context.newCDPSession.bind(h.context);
    (h.context as { newCDPSession: unknown }).newCDPSession = async (pg: Parameters<typeof orig>[0]) => {
      const cdp = await orig(pg);
      const send = cdp.send.bind(cdp) as (m: string, p?: unknown) => Promise<unknown>;
      (cdp as { send: unknown }).send = (m: string, p?: { ignore?: boolean }) => {
        if (m === "Security.setIgnoreCertificateErrors") log.push(p?.ignore ? "on" : "off");
        return send(m, p);
      };
      return cdp;
    };
    return { log, stop: () => { (h.context as { newCDPSession: unknown }).newCDPSession = orig; h.release?.(); } };
  }

  it("the ignore setting is turned off after a retry that timed out", async () => {
    const { renderer, session } = await setup();
    const s = await tls("self");
    const rec = await recordIgnore(session);
    try {
      const e = await renderer.render(req(`${s.base}/slow`, { timeout_ms: 1_000 })).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect(rec.log).toEqual(["on", "off"]);
    } finally { rec.stop(); }
  }, 60_000);

  it("the ignore setting is still on while a late same-origin subresource loads, and off at the end", async () => {
    const { renderer, session } = await setup();
    const rec = await recordIgnore(session);
    try {
      const s = await tls("self", { onHit: (p) => { if (p === "/late") rec.log.push("late-hit"); } });
      const r = await renderer.render(req(`${s.base}/late-page`));
      expect(r.certificate).toBe("untrusted");
      expect(rec.log).toEqual(["on", "late-hit", "off"]);
    } finally { rec.stop(); }
  }, 60_000);

  it("a bad certificate on an HSTS host is not passed", async () => {
    const { renderer, session } = await setup();
    const rec = await recordIgnore(session);
    try {
      const s = await tls("self", { hsts: true });
      const e = await renderer.render(req(`${s.base}/`)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect((e as SonbalError).message).toBe(HSTS_REFUSAL);
      expect((e as SonbalError).extra.next_steps).toEqual([HSTS_ADVICE]);   // not "call again"
      expect(rec.log).toEqual([]);
      expect(s.hits).toEqual(["/"]);   // the probe only
    } finally { rec.stop(); }
  }, 60_000);

  it("an http address that redirects to an HSTS host with a bad certificate is not passed (the probe asks the https host)", async () => {
    const { renderer, session } = await setup();
    const rec = await recordIgnore(session);
    try {
      const s = await tls("self", { hsts: true });
      const { port } = await listen((_q, r) => { r.writeHead(302, { location: `${s.base}/` }); r.end(); });
      const e = await renderer.render(req(`http://127.0.0.1:${port}/start`)).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SonbalError);
      expect((e as SonbalError).message).toBe(HSTS_REFUSAL);
      expect(rec.log).toEqual([]);
      expect(s.hits).toEqual(["/"]);   // the probe only
    } finally { rec.stop(); }
  }, 60_000);

  it("an unlisted error (a page that answers with a reset) is not retried as a certificate pass", async () => {
    const { renderer } = await setup();
    const s = await tls("reset");
    const e = await renderer.render(req(`${s.base}/`)).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SonbalError);
    expect((e as SonbalError).message).toMatch(/did not load/);
    expect((e as SonbalError).message).not.toMatch(/certificate/);
  }, 60_000);

  it("an aborted read fails at once and frees its host", async () => {
    const { renderer } = await setup();
    const s = await site();
    const ac = new AbortController();
    const pending = renderer.render(req(`${s.base}/slow?ms=8000&n=7`), ac.signal).catch((x: unknown) => x);
    await waitFor(() => s.starts.some((x) => x.path.includes("n=7")), 30_000);
    ac.abort();
    expect(await pending).toMatchObject({ cause: "unreachable" });
    const r = await renderer.render(req(`${s.base}/js`));
    expect(r.kind).toBe("html");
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
