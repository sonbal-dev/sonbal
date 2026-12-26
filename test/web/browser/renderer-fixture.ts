// Shared fixtures of the renderer tests (split into several files so vitest runs them in parallel).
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
export const devPlaywright = async (): Promise<PlaywrightModule> => await import("playwright-core");
// The fake site is on 127.0.0.1, which these tests treat as the public internet; ::1 stands in for a private address.
export const loopbackIsPublic = (ip: string): boolean => (ip === "127.0.0.1" ? false : isPrivateIp(ip));

export const cleanups = cleanupEach();

export async function listen(handler: (q: IncomingMessage, r: ServerResponse) => void, host = "127.0.0.1"): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((ok) => server.listen(0, host, () => ok()));
  cleanups.push(() => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }));
  return { server, port: (server.address() as AddressInfo).port };
}

export const PDF = Buffer.from("%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
export const html = (r: ServerResponse, body: string, status = 200): void => { r.writeHead(status, { "content-type": "text/html; charset=utf-8" }); r.end(body); };
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Site {
  base: string; port: number; hits: string[]; starts: Array<{ path: string; at: number }>; headers: Record<string, IncomingMessage["headers"]>;
  /** The endless download: bytes written so far (and when each chunk went), and when the browser hung up. */
  endless: { sent: number; log: Array<{ at: number; sent: number }>; closedAt?: number };
}

/** The fake site. Routes: see the switch. */
export async function site(privatePort = 0): Promise<Site> {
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
      case "/watched":   // a hidden part, text that comes for three seconds, and a script that counts how often the page was touched from outside
        return html(r, `<title>Watched</title><p id=t>start</p><div id=x style="display:none">hidden</div><script>
          let touched = 0; new MutationObserver(() => { document.documentElement.dataset.touched = String(++touched); }).observe(document.getElementById('x'), { attributes: true });
          let n = 0; const id = setInterval(() => { document.getElementById('t').textContent += ' more words of the page'.repeat(3); if (++n === 10) clearInterval(id); }, 300);</script>`);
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

export async function setup(o: { config?: string; challengeWaitMs?: number; textWaitMs?: number; session?: BrowserSessionOptions } = {}): Promise<{ core: Core; session: BrowserSession; renderer: LocalRenderer }> {
  const core = await testCore(o.config !== undefined ? { config: o.config } : {});
  const session = new BrowserSession(core, { forceHeadless: true, loadPlaywright: devPlaywright, ...o.session });
  const renderer = new LocalRenderer(core, {
    session,
    // These pages are a line long: each read would wait the full 8 s for more. The wait itself is tested in thin-page.test.ts.
    textWaitMs: o.textWaitMs ?? 1_000,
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

export const req = (url: string, extra: Partial<RenderRequest> = {}): RenderRequest => ({ url, timeout_ms: 15_000, max_bytes: 1_000_000, denyPrivate: false, ...extra });

/** A renderer whose page step is controlled by the test (no browser): `starts` is the order the reads began in. */
export function lineSetup(): { r: LocalRenderer; queue: CallQueue; starts: string[]; finish: Map<string, () => void>; hold: (url: string) => Promise<void> } {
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

