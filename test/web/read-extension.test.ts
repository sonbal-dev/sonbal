// The read pipeline with the user's own browser (design 4, 5.4 and 6): fake renderers stand in for the extension and
// the dedicated window, a fake site on loopback answers the direct reads. The time budget, the authoritative end of
// the renderer loop, sign-in and members-only detection on every host while an extension is paired, skips and advice.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BRAND } from "../../src/brand.js";
import { globalFetch } from "../../src/core/http.js";
import { SonbalError, type FetchLike, type SessionInfo } from "../../src/core/types.js";
import { TEXT as EXTENSION_TEXT } from "../../extension/src/reader.js";
import { ExtensionRenderer, SKIP_DETAIL } from "../../src/web/extension/renderer.js";
import { SAME_SITE_BUSY } from "../../src/web/extension/wire.js";
import { certNote, HTTP_NOTE, IMAGES_NO_TEXT, NO_TEXT } from "../../src/web/read.js";
import { NO_PC_ONLINE } from "../../src/web/pc-renderer.js";
import {
  NOT_FOUND_ADVICE, NOT_FOUND_NOTE, READ_BUDGET_MS, RENDER_TIMEOUT_MS, readUrl, type ReadArgs,
} from "../../src/web/read.js";
import { BLOCKED_BY_CHROME, type Renderer, type RenderRequest, type RenderResult } from "../../src/web/render-types.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { closeFakeExtensions, pairExtension, serveHub } from "../helpers/fake-extension.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const PARA = "This paragraph was put on the page by its scripts, long enough to read as the real content of the page. ";
const RENDERED = `<html><head><title>Rendered app</title></head><body><article><h1>Rendered app</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}</article></body></html>`;
const SPA = '<html><head><title>App</title></head><body><div id="root"></div><img src="/logo.png" width="320" height="200"><noscript>You need to enable JavaScript to run this app.</noscript><script>render()</script></body></html>';
const LOGIN = '<html><body><form><input name="id"><input type="password" name="pw"></form></body></html>';
const BOT = "<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>";
/**
 * A cafe's members-only board as a reader without cookies gets it: about 1,500 characters of board lists and a notice
 * (the lists are not marked as menus: a page of nothing but menus and a footer goes to the browser for that reason).
 */
const MENU = "Cafe home, Notices, Free board, Photo board, Market, Events, Members, Ranking, Search. ";
const CAFE = `<html><head><title>Cafe board</title></head><body><div class="board-list">${Array.from({ length: 16 }, (_, i) => `<p>${MENU}${i}</p>`).join("")}</div>`
  + "<article><p>이 게시판은 회원만 볼 수 있습니다.</p></article></body></html>";
/** The same board with its lists marked as menus: its body is the notice alone (W6 2.6 judges the notice in the body, where 300 or more characters are not one). */
const CAFE_MEMBERS = CAFE.replace("<div class=\"board-list\">", "<nav class=\"board-list\">").replace("</div><article>", "</nav><article>");
const NAVER_OUTER = '<html><head><title>Someone\'s blog</title></head><body><div id="top">BLOG MENU</div><iframe id="mainFrame" src="/PostView.naver?blogId=someone&amp;logNo=1"></iframe></body></html>';
const FRAME_TEXT = "The post body lives in the blog's main frame, and this sentence is long enough to be read as content. ";
const NAVER_POST = `<html><body><div class="se-main-container">${Array.from({ length: 8 }, (_, i) => `<p>${FRAME_TEXT}${i}</p>`).join("")}</div></body></html>`;

const INSTALL = `install the ${BRAND.product} extension in your everyday browser: \`${BRAND.cli} browser extension install\``;
const ACCEPT = `accept the extension connection on the admin page or with ${BRAND.cli} browser status`;
const ownSignIn = (url: string) => `call browser_login({url: ${JSON.stringify(url)}}): it signs in with the login saved in the user's browser (do not ask the user to sign in first), then read again; if it has none, the user signs in with \`browser_open(${JSON.stringify(url)})\``;
const ownPassCheck = (url: string) => `pass the check with \`browser_open(${JSON.stringify(url)})\` in your own browser, then read again`;

const hits: string[] = [];
const server = createServer((q: IncomingMessage, s: ServerResponse) => {
  const path = new URL(q.url!, "http://x").pathname;
  const html = (body: string) => { s.writeHead(200, { "content-type": "text/html; charset=utf-8" }); s.end(body); };
  hits.push(path);
  if (path.startsWith("/spa")) return html(SPA);
  if (path === "/blank") return html("<html><body><div></div></body></html>");
  if (path === "/block-418") { s.writeHead(418, { "content-type": "text/html" }); return void s.end("<html><body><h1>서비스 접속이 일시적으로 제한되었습니다</h1><p>비정상적인 접근이 감지되었습니다.</p></body></html>"); }
  if (path === "/cafe") return html(CAFE);
  if (path === "/cafe-members") return html(CAFE_MEMBERS);
  if (path === "/blog") return html(NAVER_OUTER);
  if (path === "/article") return html(RENDERED);
  s.writeHead(404); s.end();
});
let base = "";
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => { server.close(); });
afterEach(() => { vi.useRealTimers(); });

/** Public-looking names (*.example.test) answered by the loopback site, for an attached session (PC-side addresses are refused). */
const siteFetch: FetchLike = (url, init) => {
  const u = new URL(url);
  if (u.hostname.endsWith(".example.test")) { u.hostname = "127.0.0.1"; u.port = String(port); }
  return globalFetch(u.toString(), init);
};
const args = (url: string, extra: Partial<ReadArgs> = {}): ReadArgs =>
  ({ url, render: "auto", via: "auto", mode: "article", images: "links", max_images: 3, fresh: false, ...extra });
const session = (id: string): SessionInfo => ({ ...TEST_SESSION, id });
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(SonbalError);
  return e as SonbalError;
};

type Answer = (req: RenderRequest, signal?: AbortSignal) => RenderResult | Promise<RenderResult>;
/** A renderer that answers from `answer` and records each request. */
class Fake implements Renderer {
  readonly calls: RenderRequest[] = [];
  constructor(readonly id: string, public answer: Answer, readonly authoritative = false, readonly label = `fake ${id}`) {}
  async render(req: RenderRequest, signal?: AbortSignal): Promise<RenderResult> {
    this.calls.push(req);
    return this.answer(req, signal);
  }
}
const page = (h: string, extra: Partial<RenderResult> = {}): Answer => (req) =>
  ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: h, ...extra });
const skipWith = (detail: string, extension: "not_installed" | "pending" | "excluded"): Answer => () => {
  throw new SonbalError("unreachable", detail, { skip: true, extension });
};
/** Waits until the signal aborts, then fails as a cancelled read does. */
const untilAborted: Answer = (_req, signal) => new Promise((_, reject) => {
  signal?.addEventListener("abort", () => reject(new SonbalError("unreachable", "the read was cancelled by the caller")), { once: true });
});

async function setup(o: { ext?: Answer; extAuthoritative?: boolean; local?: Answer; paired?: boolean; config?: string; fetch?: FetchLike; clock?: ReturnType<typeof fakeClock>; realExtension?: boolean } = {}) {
  const ext = new Fake("extension", o.ext ?? page(RENDERED), o.extAuthoritative ?? true, "your Chrome");
  const local = new Fake("local", o.local ?? page(RENDERED));
  const core = await testCore({
    fetch: o.fetch ?? siteFetch, ...(o.config ? { config: o.config } : {}), ...(o.clock ? { clock: o.clock } : {}),
    renderers: (c) => [o.realExtension ? new ExtensionRenderer(c) : ext, local],
  });
  if (o.paired) core.extension.pairings.add({ browser: { name: "chrome", version: "157.0.1.2" } });
  return { core, ext, local };
}

describe("the user's own browser is authoritative", () => {
  it("a sign-in page in the extension ends the loop: no dedicated window, no server HTML, the own-browser sign-in advice", async () => {
    const { core, ext, local } = await setup({ ext: page(LOGIN), paired: true });
    const url = `${base}/spa`;
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    expect(e.cause).toBe("upstream_error");
    expect(e.message).toBe("the page asks to sign in, also in the browser");
    expect(e.extra.next_steps).toEqual([ownSignIn(url)]);
    expect(e.extra.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "upstream_error", detail: "still a sign-in page in the browser" });
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a members-only notice in the extension ends the loop the same way", async () => {
    const { core, local } = await setup({ ext: page(CAFE_MEMBERS), paired: true });
    const url = `${base}/cafe-members`;
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    expect(e.extra.next_steps).toEqual([ownSignIn(url), expect.stringContaining('render: "never"')]);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ via: "extension", ok: false, detail: "still a members-only notice in the browser" }));
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a soft 404 in the extension ends the loop with the not-found note and its advice", async () => {
    const NF = "<html><head><title>Page not found</title></head><body><p>The page you asked for does not exist.</p></body></html>";
    const { core, local } = await setup({ ext: page(NF), paired: true });
    const e = await failure(readUrl(core, args(`${base}/spa`), TEST_SESSION));
    expect(e.message).toBe(NOT_FOUND_NOTE);
    expect(e.extra.next_steps).toContain(NOT_FOUND_ADVICE);
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("an unresolved bot check in the extension ends the loop, starts its cooldown and advises passing it in your own browser", async () => {
    const { core, local } = await setup({ ext: page(BOT, { challenge: "unresolved" }), paired: true });
    const url = `${base}/spa`;
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    expect(e.extra.next_steps).toEqual([ownPassCheck(url)]);
    expect(e.extra.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "upstream_error", detail: "bot check unresolved after 30 s" });
    expect(local.calls).toHaveLength(0);
    // The cooldown rule still applies: the next read skips the extension on that host, and the dedicated window reads.
    const next = await readUrl(core, args(url), TEST_SESSION);
    expect(next.via).toBe("local");
    expect(next.steps).toContainEqual(expect.objectContaining({ via: "extension", ok: false, cause: "rate_limited", detail: expect.stringMatching(/^skipped \(bot-check cooldown/) }));
    expect(next.next_steps).toBeUndefined();
    await core.close();
  });

  it("a bot-check page the extension loaded also ends the loop", async () => {
    const { core, local } = await setup({ ext: page(BOT), paired: true });
    const e = await failure(readUrl(core, args(`${base}/spa`), TEST_SESSION));
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ via: "extension", detail: "still a bot-check page in the browser" }));
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a sign-in page the extension got with a 403 still ends the loop with the own-browser sign-in advice", async () => {
    const { core, local } = await setup({ ext: page(LOGIN, { status: 403 }), paired: true });
    const url = `${base}/spa`;
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    expect(e.message).toBe("the page asks to sign in, also in the browser");
    expect(e.extra.next_steps).toEqual([ownSignIn(url)]);
    expect(local.calls).toHaveLength(0);
    // The page's judgement is its render step, in the order the attempts happened.
    expect(e.extra.steps!.slice(2)).toEqual([
      { step: "render", via: "extension", ok: false, cause: "upstream_error", detail: "still a sign-in page in the browser" },
      { step: "convert", via: "html", ok: true },
    ]);
    await core.close();
  });

  it("any other error page in the extension ends the loop too (no dedicated window); the server HTML may still come back", async () => {
    const { core, local } = await setup({ ext: page(RENDERED, { status: 404 }), paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(local.calls).toHaveLength(0);
    expect(r.via).toBe("direct");
    expect(r.markdown).toContain("> Note: rendering failed (extension: the site answered 404 in the browser); this is the server HTML only.");
    expect(r.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "upstream_error", detail: "the site answered 404 in the browser" });
    expect(r.steps.some((s) => s.step === "render" && s.ok)).toBe(false);
    await core.close();
  });

  it("a challenge widget in a frame of a short page does not make the page a bot check", async () => {
    const contact = `<html><head><title>Contact</title></head><body><h1>Contact us</h1>${Array.from({ length: 6 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}`
      + '<form><textarea name="msg"></textarea><iframe src="https://challenges.cloudflare.com/turnstile/v0/widget"></iframe></form></body></html>';
    const widget = '<html><head><title>Widget</title></head><body><p>Verify you are human</p></body></html>';
    const { core, local } = await setup({ paired: true, ext: page(contact, { frames: [{ url: "https://challenges.cloudflare.com/turnstile/v0/widget", html: widget }] }) });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("extension");
    expect(r.markdown).toContain(PARA.trim());
    expect(local.calls).toHaveLength(0);
    // No cooldown was started: the next fresh read goes to the extension again.
    expect((await readUrl(core, args(`${base}/spa`, { fresh: true }), TEST_SESSION)).via).toBe("extension");
    await core.close();
  });

  it("the page asked for is read out of the frame another page opened around it", async () => {
    const map = `<html><head><title>Map</title></head><body><h1>Map</h1>${"<p>Search the map, find a way, save a place to your list.</p>".repeat(20)}<iframe></iframe></body></html>`;
    const place = `<html><head><title>Station Pharmacy</title></head><body><h2>Station Pharmacy</h2><p>Opens at 09:00</p><p>${PARA}</p><p>${PARA}</p></body></html>`;
    const { core } = await setup({ paired: true, ext: page(map, { final_url: `${base}/map/7`, frames: [{ url: "https://ads.example.net/x", html: "<p>AD TEXT</p>" }, { url: `${base}/spa`, html: place }] }) });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.markdown).toContain("Opens at 09:00");
    expect(r.markdown).not.toMatch(/Search the map|AD TEXT/);
    // A frame of another address stays a part of the page.
    const { core: other } = await setup({ paired: true, ext: page(map, { final_url: `${base}/map/7`, frames: [{ url: `${base}/other`, html: place }] }) });
    expect((await readUrl(other, args(`${base}/spa`), TEST_SESSION)).markdown).toContain("Search the map");
    await core.close();
    await other.close();
  });

  it("a renderer that is not authoritative keeps the W3 behaviour: the next one is tried", async () => {
    const { core, ext, local } = await setup({ ext: page(LOGIN), extAuthoritative: false, paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("local");
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(1);
    expect(r.steps).toContainEqual(expect.objectContaining({ via: "extension", ok: false, detail: "still a sign-in page in the browser" }));
    await core.close();
  });

  it("the extension's page is the answer: via extension", async () => {
    const { core, local } = await setup({ paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("extension");
    expect(r.markdown).toContain(PARA.trim());
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("says \"reading <host> in your Chrome\" only when the user's browser takes the read; without the extension only the dedicated window's line", async () => {
    const without = await setup({ realExtension: true });
    const progress: string[] = [];
    await readUrl(without.core, args(`${base}/spa`), TEST_SESSION, { onProgress: (m) => progress.push(m) });
    expect(progress).toEqual(["reading 127.0.0.1 in fake local"]);
    await without.core.close();

    const { core } = await setup({ realExtension: true });
    const served = await serveHub(core.extension);
    try {
      const ext = await pairExtension(served, { build: VERSION });
      const seen: string[] = [];
      const read = readUrl(core, args(`${base}/spa`), TEST_SESSION, { onProgress: (m) => seen.push(m) });
      const r = await ext.next() as { id: string; req: { url: string } };
      ext.send({ id: r.id, ok: true, result: { final_url: r.req.url, status: 200, challenge: "none", kind: "html", html: RENDERED } });
      expect((await read).via).toBe("extension");
      expect(seen).toEqual(["reading 127.0.0.1 in your Chrome"]);
    } finally {
      closeFakeExtensions();
      await served.stop();
      await core.close();
    }
  });

  it("an extension whose same-site line ran out of time is a busy skip: the dedicated window reads the page", async () => {
    const { core, local } = await setup({ realExtension: true });
    const served = await serveHub(core.extension);
    try {
      const ext = await pairExtension(served, { build: VERSION });
      expect(ext.first.op).toBe("welcome");
      const read = readUrl(core, args(`${base}/spa?n=1`), TEST_SESSION);
      const asked = await ext.next() as { id: string };
      ext.send({ id: asked.id, ok: false, error: { cause: "unreachable", message: SAME_SITE_BUSY } });
      const res = await read;
      expect(res.via).toBe("local");
      expect(res.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "unreachable", detail: SAME_SITE_BUSY });
      expect(local.calls).toHaveLength(1);
    } finally {
      closeFakeExtensions();
      await served.stop();
      await core.close();
    }
  });

  it("a read that waits for another read of its host says so, and says 'reading' only when its own turn starts", async () => {
    const { core } = await setup({ realExtension: true });
    const served = await serveHub(core.extension);
    try {
      const ext = await pairExtension(served, { build: VERSION });
      expect(ext.first.op).toBe("welcome");
      const reads: { id: string; url: string }[] = [];
      ext.ws.on("message", (data) => { const m = JSON.parse(String(data)) as { id: string; op: string; req?: { url: string } }; if (m.op === "read") reads.push({ id: m.id, url: m.req!.url }); });
      const answer = (i: number): void => ext.send({ id: reads[i]!.id, ok: true, result: { final_url: reads[i]!.url, status: 200, challenge: "none", kind: "html", html: RENDERED } });
      const first = readUrl(core, args(`${base}/spa?n=1`), TEST_SESSION);
      await vi.waitFor(() => { expect(reads).toHaveLength(1); });
      const seen: string[] = [];
      const second = readUrl(core, args(`${base}/spa?n=2`), TEST_SESSION, { onProgress: (m) => seen.push(m) });
      await vi.waitFor(() => { expect(seen).toEqual(["waiting for another read of 127.0.0.1"]); });
      expect(reads).toHaveLength(1);
      answer(0);
      await first;
      await vi.waitFor(() => { expect(reads).toHaveLength(2); });
      expect(seen).toEqual(["waiting for another read of 127.0.0.1", "reading 127.0.0.1 in your Chrome"]);
      answer(1);
      expect((await second).via).toBe("extension");
    } finally {
      closeFakeExtensions();
      await served.stop();
      await core.close();
    }
  });

  it("a busy skip in the user's browser goes on to the dedicated window, and the call is a normal answer (not not_executed)", async () => {
    const { core, local } = await setup({ realExtension: true });
    const served = await serveHub(core.extension);
    try {
      const ext = await pairExtension(served, { build: VERSION });
      expect(ext.first.op).toBe("welcome");
      const reads: { id: string; url: string }[] = [];
      ext.ws.on("message", (data) => { const m = JSON.parse(String(data)) as { id: string; op: string; req?: { url: string } }; if (m.op === "read") reads.push({ id: m.id, url: m.req!.url }); });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const t0 = Date.now();
      // The first read holds the host in the user's browser (the fake extension does not answer it yet).
      const first = readUrl(core, args(`${base}/spa?n=1`), TEST_SESSION);
      for (let i = 0; i < 200 && reads.length === 0; i++) { await vi.advanceTimersByTimeAsync(10); await new Promise((r) => setImmediate(r)); }
      expect(reads.map((r) => r.url)).toEqual([`${base}/spa?n=1`]);
      let done = false;
      const second = readUrl(core, args(`${base}/spa?n=2`), TEST_SESSION).finally(() => { done = true; });
      for (let i = 0; i < 400 && !done; i++) {
        await vi.advanceTimersByTimeAsync(250);
        await new Promise((r) => setImmediate(r));   // the loopback fetch is real I/O
      }
      const res = await second;
      const waited = Date.now() - t0;
      // It left the daemon's line at its deadline − 10 s (90 − 5 − 10 − 10 s), never sent to the extension.
      expect(waited).toBeGreaterThanOrEqual(READ_BUDGET_MS - 35_000);
      expect(waited).toBeLessThan(READ_BUDGET_MS - 20_000);
      expect(reads.map((r) => r.url)).toEqual([`${base}/spa?n=1`]);
      expect(res.via).toBe("local");
      expect(res.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "unreachable", detail: SAME_SITE_BUSY });
      expect(local.calls.map((c) => c.url)).toEqual([`${base}/spa?n=2`]);
      vi.useRealTimers();
      ext.send({ id: reads[0]!.id, ok: true, result: { final_url: reads[0]!.url, status: 200, challenge: "none", kind: "html", html: RENDERED } });
      expect((await first).via).toBe("extension");
    } finally {
      vi.useRealTimers();
      closeFakeExtensions();
      await served.stop();
      await core.close();
    }
  });
});

describe("skips", () => {
  it("an extension that is not installed is a skip: the dedicated window reads, both steps are there, the install advice is given", async () => {
    const { core, local } = await setup({ realExtension: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("local");
    expect(local.calls).toHaveLength(1);
    expect(r.steps.filter((s) => s.step === "render")).toEqual([
      { step: "render", via: "extension", ok: false, cause: "unreachable", detail: SKIP_DETAIL.notInstalled },
      { step: "render", via: "local", ok: true, detail: expect.stringMatching(/^200 text\/html/) },
    ]);
    expect(r.next_steps).toEqual([INSTALL]);
    await core.close();
  });

  it("without the extension, no browser found keeps W3: the fallback is cached, the dedicated window's cause leads", async () => {
    const noBrowser = (): never => {
      throw new SonbalError("unreachable", "no Chrome or Edge was found on this computer", { setting: "web.browser.path", next_steps: ["install Chrome or Edge, or set web.browser.path"] });
    };
    const { core, local } = await setup({ realExtension: true, local: noBrowser });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("direct");
    expect(r.markdown.startsWith(`> Note: rendering failed (local: no Chrome or Edge was found on this computer; extension: ${SKIP_DETAIL.notInstalled}); this is the server HTML only.`)).toBe(true);
    expect(r.next_steps).toEqual(["install Chrome or Edge, or set web.browser.path", INSTALL]);
    expect(r.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "unreachable", detail: SKIP_DETAIL.notInstalled });
    const again = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(again.cached).toBe(true);
    expect(again.next_steps).toEqual(["install Chrome or Edge, or set web.browser.path"]);
    expect(local.calls).toHaveLength(1);
    const e = await failure(readUrl(core, args(`${base}/spa-x`, { via: "browser" }), TEST_SESSION));
    expect(e).toMatchObject({ cause: "unreachable", message: "no Chrome or Edge was found on this computer" });
    expect(e.extra.setting).toBe("web.browser.path");
    await core.close();
  });

  it("the install advice is given once per MCP session, and never from the cache", async () => {
    const { core } = await setup({ realExtension: true });
    const a = await readUrl(core, args(`${base}/spa-a`), session("s1"));
    expect(a.next_steps).toEqual([INSTALL]);
    const b = await readUrl(core, args(`${base}/spa-b`), session("s1"));
    expect(b.next_steps).toBeUndefined();
    const again = await readUrl(core, args(`${base}/spa-a`), session("s1"));
    expect(again.cached).toBe(true);
    expect(again.next_steps).toBeUndefined();
    const other = await readUrl(core, args(`${base}/spa-c`), session("s2"));
    expect(other.next_steps).toEqual([INSTALL]);
    await core.close();
  });

  it("an extension waiting for the user's accept: the dedicated window reads, with the accept advice every time", async () => {
    const { core } = await setup({ ext: skipWith(SKIP_DETAIL.pending, "pending"), paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("local");
    expect(r.next_steps).toEqual([ACCEPT]);
    expect((await readUrl(core, args(`${base}/spa`, { fresh: true }), TEST_SESSION)).next_steps).toEqual([ACCEPT]);
    await core.close();
  });

  it("a skip is never the main failure over the dedicated window's own cause", async () => {
    const preparing = (): never => {
      throw new SonbalError("unreachable", "the browser (or its module) is still being prepared; try again in a minute", {
        retry_in_s: 60, next_steps: ["The browser is still being prepared; call again in about a minute."],
      });
    };
    const { core } = await setup({ ext: skipWith(SKIP_DETAIL.excluded, "excluded"), local: preparing, paired: true });
    const e = await failure(readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION));
    expect(e.cause).toBe("unreachable");
    expect(e.extra.retry_in_s).toBe(60);
    expect(e.extra.skip).toBeUndefined();
    expect(e.extra.next_steps).toEqual(["The browser is still being prepared; call again in about a minute."]);
    // The dedicated window's own cause is said as it is; the skip keeps its step.
    expect(e.message).toBe("the browser (or its module) is still being prepared; try again in a minute");
    expect(e.extra.steps).toContainEqual({ step: "render", via: "extension", ok: false, cause: "unreachable", detail: SKIP_DETAIL.excluded });
    await core.close();
  });
});

describe("web.browser.use and via", () => {
  it("use: extension tries only the extension; its skip is then the failure, with its advice", async () => {
    const { core, local } = await setup({ realExtension: true, config: "web:\n  browser:\n    use: extension\n" });
    const e = await failure(readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION));
    expect(local.calls).toHaveLength(0);
    expect(e.message).toBe(`rendering failed (extension: ${SKIP_DETAIL.notInstalled})`);
    expect(e.extra.next_steps).toEqual([INSTALL]);
    // With a direct answer, the server HTML comes back with the Note (as for any renderer that failed).
    const r = await readUrl(core, args(`${base}/spa`), session("other"));
    expect(r.via).toBe("direct");
    expect(r.markdown).toContain(`> Note: rendering failed (extension: ${SKIP_DETAIL.notInstalled}); this is the server HTML only.`);
    expect(r.next_steps).toEqual([INSTALL]);
    await core.close();
  });

  it("use: dedicated tries only the dedicated window (no extension step)", async () => {
    const { core, ext, local } = await setup({ paired: true, config: "web:\n  browser:\n    use: dedicated\n" });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("local");
    expect(ext.calls).toHaveLength(0);
    expect(local.calls).toHaveLength(1);
    expect(r.steps.some((s) => s.via === "extension")).toBe(false);
    await core.close();
  });

  it("via local is the dedicated window; via browser tries the configured order; via local with use: extension is refused", async () => {
    const { core, ext, local } = await setup({ paired: true });
    expect((await readUrl(core, args(`${base}/spa-1`, { via: "local" }), TEST_SESSION)).via).toBe("local");
    expect(ext.calls).toHaveLength(0);
    expect((await readUrl(core, args(`${base}/spa-2`, { via: "browser" }), TEST_SESSION)).via).toBe("extension");
    expect(local.calls).toHaveLength(1);
    await core.close();
    const only = await setup({ config: "web:\n  browser:\n    use: extension\n" });
    const e = await failure(readUrl(only.core, args(`${base}/spa`, { via: "local" }), TEST_SESSION));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toContain("web.browser.use: extension");
    expect(only.local.calls).toHaveLength(0);
    await only.core.close();
  });

  it("an attached PC's session never renders in this daemon's extension (the hub's own sign-ins stay with its own sessions)", async () => {
    const { core, ext, local } = await setup({ paired: true });
    const r = await readUrl(core, args(`http://site.example.test:${port}/spa`), { ...TEST_SESSION, route: "attached", node: "pc1" });
    expect(r.via).toBe("local");
    expect(ext.calls).toHaveLength(0);
    expect(local.calls).toHaveLength(1);
    expect(r.steps.some((s) => s.via === "extension")).toBe(false);
    expect(r.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "unreachable", detail: NO_PC_ONLINE });
    await core.close();
  });
});

describe("sign-in detection on every host while an extension is paired (Review Focus 5)", () => {
  it("a members-only page with 1,500 characters of menus goes to the extension when one is paired", async () => {
    const { core, ext } = await setup({ paired: true });
    const r = await readUrl(core, args(`${base}/cafe-members`), TEST_SESSION);
    expect(r.via).toBe("extension");
    expect(ext.calls).toHaveLength(1);
    expect(r.steps[1]).toEqual({ step: "convert", via: "html", ok: true });
    await core.close();
  });

  it("with no pairing the same page is the direct answer", async () => {
    const { core, ext, local } = await setup({ paired: false });
    const r = await readUrl(core, args(`${base}/cafe`), TEST_SESSION);
    expect(r.via).toBe("direct");
    expect(r.markdown).toContain("Cafe home");
    expect(ext.calls).toHaveLength(0);
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a paired extension with use: dedicated does not widen the detection", async () => {
    const { core, local } = await setup({ paired: true, config: "web:\n  browser:\n    use: dedicated\n" });
    expect((await readUrl(core, args(`${base}/cafe`), TEST_SESSION)).via).toBe("direct");
    expect(local.calls).toHaveLength(0);
    await core.close();
  });
});

describe("the 90 s budget", () => {
  /** A direct fetch that takes `ms` on the core's clock. */
  const slowFetch = (clock: ReturnType<typeof fakeClock>, ms: number): FetchLike => async (url, init) => {
    clock.advance(ms);
    return globalFetch(url, init);
  };

  it("a slow direct fetch that leaves under 10 s skips the renderers (time budget)", async () => {
    const clock = fakeClock();
    const { core, ext, local } = await setup({ paired: true, clock, fetch: slowFetch(clock, 81_000) });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("direct");
    expect(ext.calls).toHaveLength(0);
    expect(local.calls).toHaveLength(0);
    expect(r.steps.filter((s) => s.step === "render")).toEqual([
      { step: "render", via: "extension", ok: false, cause: "unreachable", detail: "skipped (time budget)" },
      { step: "render", via: "local", ok: false, cause: "unreachable", detail: "skipped (time budget)" },
    ]);
    expect(r.markdown).toContain("> Note: rendering failed (extension: skipped (time budget); local: skipped (time budget)); this is the server HTML only.");
    await core.close();
  });

  it("each render's navigation limit fits what is left (less 5 s)", async () => {
    const clock = fakeClock();
    const { core, ext } = await setup({ paired: true, clock, fetch: slowFetch(clock, 70_000) });
    await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(ext.calls[0]!.timeout_ms).toBe(READ_BUDGET_MS - 70_000 - 5_000);
    await core.close();
    const fast = await setup({ paired: true });
    await readUrl(fast.core, args(`${base}/spa`), TEST_SESSION);
    expect(fast.ext.calls[0]!.timeout_ms).toBe(RENDER_TIMEOUT_MS);
    await fast.core.close();
  });

  it("a renderer still running at the end of the budget is stopped through its signal; the next one is skipped", async () => {
    const { core, ext, local } = await setup({ ext: untilAborted, paired: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = failure(readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION));
    await vi.advanceTimersByTimeAsync(READ_BUDGET_MS);
    const e = await p;
    vi.useRealTimers();
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(0);
    expect(e.extra.steps).toEqual([
      { step: "render", via: "extension", ok: false, cause: "unreachable", detail: "stopped (time budget)" },
      { step: "render", via: "local", ok: false, cause: "unreachable", detail: "skipped (time budget)" },
    ]);
    await core.close();
  });

  it("a slow extension read (fake, 80 s) leaves the dedicated window at least 10 s within 90 s total", async () => {
    // The fake extension works for 80 s unless its deadline comes first, as the real one does (it ends 2 s before it).
    const slow: Answer = (req) => new Promise((_, reject) => {
      const stop = Math.min(80_000, (req.deadline ?? Infinity) - Date.now() - 2_000);
      setTimeout(() => reject(new SonbalError("unreachable", "the read did not finish within 73 s", { stages: [{ stage: "load", ms: 1_000 }, { stage: "wait_text", ms: 70_000, chars: 12 }] })), stop);
    });
    const { core, ext, local } = await setup({ ext: slow, paired: true });
    let localCalledAt = 0;
    local.answer = (req) => { localCalledAt = Date.now(); return { final_url: req.url, status: 200, challenge: "none", kind: "html", html: RENDERED }; };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t0 = Date.now();
    let done = false;
    const p = readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION).finally(() => { done = true; });
    for (let i = 0; i < 400 && !done; i++) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise((r) => setImmediate(r));   // the loopback fetch is real I/O
    }
    const r = await p;
    const total = Date.now() - t0;
    vi.useRealTimers();
    expect(ext.calls[0]!.deadline).toBe(t0 + READ_BUDGET_MS - 15_000);   // the dedicated window follows: it keeps its minimum
    expect(local.calls).toHaveLength(1);
    expect(local.calls[0]!.deadline).toBe(t0 + READ_BUDGET_MS - 5_000);
    // What the window actually got: it was called while 10 s or more of the budget were left, with a navigation limit
    // that fits them (the extension's fake works for 80 s unless its deadline stops it, so without the deadline this fails).
    expect(localCalledAt - t0).toBeLessThanOrEqual(READ_BUDGET_MS - 15_000);
    expect(READ_BUDGET_MS - (localCalledAt - t0)).toBeGreaterThanOrEqual(10_000);
    expect(local.calls[0]!.timeout_ms).toBeGreaterThanOrEqual(5_000);
    expect(total).toBeLessThan(READ_BUDGET_MS);
    expect(r.via).toBe("local");
    const step = r.steps.find((x) => x.step === "render" && x.via === "extension")!;
    expect(step).toMatchObject({ ok: false, cause: "unreachable", stages: [{ stage: "load", ms: 1_000 }, { stage: "wait_text", ms: 70_000, chars: 12 }] });
    expect(step.detail).toBe("the read did not finish within 73 s; stages: load 1.0 s, text 70.0 s (12 chars)");
    await core.close();
  });

  it("a dedicated window stopped by the budget keeps the stages it timed in its step", async () => {
    const stages = [{ stage: "load" as const, ms: 2_000 }, { stage: "bot_wait" as const, ms: 40 }];
    const stoppedWithStages: Answer = (_req, signal) => new Promise((_, reject) => {
      signal?.addEventListener("abort", () => reject(new SonbalError("unreachable", "the read was cancelled by the caller", { stages })), { once: true });
    });
    const { core } = await setup({ local: stoppedWithStages, config: "web:\n  browser:\n    use: dedicated\n" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = failure(readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION));
    for (let i = 0; i < 400; i++) { await vi.advanceTimersByTimeAsync(250); await new Promise((r) => setImmediate(r)); }
    const e = await p;
    vi.useRealTimers();
    const step = (e.extra.steps ?? []).find((x) => x.step === "render" && x.via === "local")!;
    expect(step).toMatchObject({ ok: false, stages, detail: "stopped (time budget); stages: load 2.0 s, bot 0 s" });
    await core.close();
  });

  it("the extension is the last renderer: its deadline keeps only the 5 s margin", async () => {
    const { core, ext } = await setup({ paired: true, config: "web:\n  browser:\n    use: extension\n" });
    await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    const asked = ext.calls[0]!;
    expect(asked.deadline).toBeGreaterThan(Date.now() + READ_BUDGET_MS - 6_000);
    expect(asked.deadline).toBeLessThanOrEqual(Date.now() + READ_BUDGET_MS - 5_000);
    await core.close();
  });

  it("the render step carries stages", async () => {
    const stages = [{ stage: "load", ms: 1200 }, { stage: "bot_wait", ms: 10 }, { stage: "wait_text", ms: 3400, chars: 812 }, { stage: "scroll", ms: 600 }, { stage: "collect", ms: 100 }] as const;
    const { core } = await setup({ ext: page(RENDERED, { stages: [...stages] }), paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    const step = r.steps.find((x) => x.step === "render")!;
    expect(step.stages).toEqual(stages);
    expect(step.detail).toMatch(/; stages: load 1\.2 s, bot 0 s, text 3\.4 s \(812 chars\), scroll 0\.6 s, html 0\.1 s$/);
    await core.close();
  });

  it("a renderer that sends no stages leaves the detail without a stages part", async () => {
    const { core } = await setup({ paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    const step = r.steps.find((x) => x.step === "render")!;
    expect(step.stages).toBeUndefined();
    expect(step.detail).not.toContain("stages");
    await core.close();
  });

  it("the caller's own cancel still ends the read at once", async () => {
    const { core, local } = await setup({ ext: untilAborted, paired: true });
    const ac = new AbortController();
    const p = failure(readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION, { signal: ac.signal }));
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const e = await p;
    expect(e.message).toBe("the read was cancelled by the caller");
    expect(local.calls).toHaveLength(0);
    await core.close();
  });
});

describe("frames", () => {
  it("a blog page whose body is in an iframe: the frame's text is in the Markdown", async () => {
    const url = `${base}/blog`;
    const post = `${base}/PostView.naver?blogId=someone&logNo=1`;
    const { core } = await setup({ paired: true, ext: page(NAVER_OUTER, { frames: [{ url: post, html: NAVER_POST }, { url: "https://ads.example.net/x", html: "<p>AD TEXT</p>" }] }) });
    const r = await readUrl(core, args(url), TEST_SESSION);
    expect(r.via).toBe("extension");
    expect(r.markdown).toContain(FRAME_TEXT.trim());
    expect(r.markdown).not.toContain("AD TEXT");
    await core.close();
  });
});

describe("an empty page does not end the renderer loop (spec 2.3, after all routes)", () => {
  const BLANK = "<html><head><title>Blank</title></head><body><div></div></body></html>";

  it("the extension gives an empty page and the dedicated window the text: the read succeeds through the window", async () => {
    const { core, ext, local } = await setup({ ext: page(BLANK), paired: true });
    const res = await readUrl(core, args(`${base}/blank`), TEST_SESSION);
    expect(res.via).toBe("local");
    expect(res.markdown).toContain("This paragraph");
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(1);
    expect(res.steps.filter((x) => x.step === "render").map((x) => x.via)).toEqual(["extension", "local"]);
    await core.close();
  });

  it("every renderer returns an empty page: NO_TEXT, judged on the last one, steps of both attempts kept, nothing cached", async () => {
    const { core, ext, local } = await setup({ ext: page(BLANK), local: page(BLANK), paired: true });
    const e = await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(e.cause).toBe("upstream_error");
    expect(e.message).toBe(NO_TEXT);
    expect(e.extra.steps?.filter((x) => x.step === "render").map((x) => x.via)).toEqual(["extension", "local"]);
    await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(ext.calls).toHaveLength(2);
    expect(local.calls).toHaveLength(2);
    await core.close();
  });

  it("an empty page and then a sign-in page: the sign-in is the answer, not NO_TEXT", async () => {
    const { core, ext, local } = await setup({ ext: page(BLANK), extAuthoritative: false, local: page(LOGIN), paired: true });
    const e = await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(e.message).toBe("the page asks to sign in, also in the browser");
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(1);
    await core.close();
  });

  it("the NO_TEXT failure carries the render advice (install the extension)", async () => {
    const { core } = await setup({ ext: skipWith(SKIP_DETAIL.notInstalled, "not_installed"), local: page(BLANK), paired: false });
    const e = await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(e.message).toBe(NO_TEXT);
    expect(e.extra.next_steps).toEqual([INSTALL]);
    await core.close();
  });

  it("an empty page of the first renderer is still a success when the next one counts a content image", async () => {
    const { core } = await setup({ ext: page(BLANK), local: page(BLANK, { meaningfulImages: 1 }), paired: true });
    const res = await readUrl(core, args(`${base}/blank`), TEST_SESSION);
    expect(res.via).toBe("local");
    expect(res.notes).toContain(IMAGES_NO_TEXT);
    await core.close();
  });

  it("an empty render is not a browser success: the bot-protection mark is set only when a page with text comes back", async () => {
    const guarded = "http://guarded.example.test/block-418";
    const clock = fakeClock();
    const { core, local } = await setup({ ext: page(BLANK), local: page(BLANK), paired: true, clock });
    expect((await failure(readUrl(core, args(guarded), TEST_SESSION))).message).toContain(NO_TEXT);
    const before = hits.filter((h) => h === "/block-418").length;
    local.answer = page(RENDERED);
    const again = await readUrl(core, args(guarded, { fresh: true }), TEST_SESSION);
    expect(hits.filter((h) => h === "/block-418").length).toBe(before + 1);   // the direct read was tried again: no mark yet
    expect(again.steps[0]).not.toMatchObject({ cause: "skipped" });
    expect(again.via).toBe("local");
    // Now a browser success marked the host: the next read goes to the browser first.
    const third = await readUrl(core, args(guarded, { fresh: true }), TEST_SESSION);
    expect(third.steps[0]).toMatchObject({ step: "fetch", via: "direct", cause: "skipped" });
    await core.close();
  });
});

describe("a dangerous-site warning (Safe Browsing) is final for the whole read", () => {
  const dangerous = (): never => { throw new SonbalError("blocked_by_policy", EXTENSION_TEXT.dangerous, { final: true }); };

  it("the extension's final failure: no dedicated window, no server HTML, no cooldown", async () => {
    const { core, ext, local } = await setup({ ext: dangerous, paired: true });
    const url = `${base}/spa`;
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    expect(e.cause).toBe("blocked_by_policy");
    expect(e.message).toBe(EXTENSION_TEXT.dangerous);
    expect(e.extra.final).toBeUndefined();
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "render", via: "extension", ok: false, detail: EXTENSION_TEXT.dangerous }));
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(0);
    await core.close();
  });

  it("a failure that is not final (HTTPS-First's) still goes on to the dedicated window", async () => {
    const httpsFirst = (): never => { throw new SonbalError("upstream_error", EXTENSION_TEXT.httpsFirst); };
    const { core, local } = await setup({ ext: httpsFirst, paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.via).toBe("local");
    expect(local.calls).toHaveLength(1);
    await core.close();
  });

  it("an http read where the extension says HTTPS-First and the dedicated window's browser blocks it (final) returns no server HTML", async () => {
    const httpsFirst = (): never => { throw new SonbalError("upstream_error", EXTENSION_TEXT.httpsFirst); };
    const blocked = (): never => { throw new SonbalError("blocked_by_policy", BLOCKED_BY_CHROME, { final: true }); };
    const { core, ext, local } = await setup({ ext: httpsFirst, local: blocked, paired: true });
    const e = await failure(readUrl(core, args(`${base}/spa`), TEST_SESSION));
    expect(e.cause).toBe("blocked_by_policy");
    expect(e.message).toBe(BLOCKED_BY_CHROME);
    expect(e.extra.final).toBeUndefined();
    expect(e.extra.steps).toEqual(expect.arrayContaining([expect.objectContaining({ via: "extension", ok: false }), expect.objectContaining({ via: "local", ok: false, detail: BLOCKED_BY_CHROME })]));
    expect(ext.calls).toHaveLength(1);
    expect(local.calls).toHaveLength(1);
    await core.close();
  });

  it("through the real extension link: the answer's final flag survives, and the dedicated window is not tried", async () => {
    const { core, local } = await setup({ realExtension: true });
    const served = await serveHub(core.extension);
    try {
      const ext = await pairExtension(served, { build: VERSION });
      const read = failure(readUrl(core, args(`${base}/spa`), TEST_SESSION));
      const r = await ext.next() as { id: string };
      ext.send({ id: r.id, ok: false, error: { cause: "blocked_by_policy", message: EXTENSION_TEXT.dangerous, final: true } });
      const e = await read;
      expect(e.message).toBe(EXTENSION_TEXT.dangerous);
      expect(local.calls).toHaveLength(0);
    } finally {
      closeFakeExtensions();
      await served.stop();
      await core.close();
    }
  });
});

describe("a warning the user's own browser passed (W6 Task 20)", () => {
  it("warningPassed adds HTTP_NOTE / certNote on top", async () => {
    expect(HTTP_NOTE).toBe("the page was read over an unencrypted http connection (Chrome's HTTPS-First warning was passed)");
    for (const [passed, note] of [[{ kind: "https_first" }, HTTP_NOTE], [{ kind: "certificate", cert: "expired" }, certNote("expired")]] as const) {
      const { core } = await setup({ ext: page(RENDERED, { warningPassed: passed }), paired: true });
      const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
      expect(r.via).toBe("extension");
      expect(r.notes[0]).toBe(note);
      expect(r.markdown.startsWith(`> Note: ${note}`)).toBe(true);
      await core.close();
    }
  });

  it("the same certificate note is given once when both the pass and the page's certificate name it", async () => {
    const { core } = await setup({ ext: page(RENDERED, { warningPassed: { kind: "certificate", cert: "untrusted" }, certificate: "untrusted" }), paired: true });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.notes.filter((n) => n === certNote("untrusted"))).toHaveLength(1);
    await core.close();
  });

  it("extension only (no dedicated window): Safe Browsing's warning after the pass is final, and no page comes back", async () => {
    const ext = new Fake("extension", () => { throw new SonbalError("blocked_by_policy", EXTENSION_TEXT.dangerous, { final: true }); }, true, "your Chrome");
    const core = await testCore({ fetch: siteFetch, renderers: () => [ext] });
    core.extension.pairings.add({ browser: { name: "chrome", version: "157.0.1.2" } });
    // The server's own HTML of the page was read (an app shell): it is not handed back instead.
    const e = await failure(readUrl(core, args(`${base}/spa`), TEST_SESSION));
    expect(e.message).toBe(EXTENSION_TEXT.dangerous);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "fetch", via: "direct", ok: true }));
    expect(ext.calls).toHaveLength(1);
    await core.close();
  });

  it("through the real extension link: the answer's warningPassed reaches the notes (a malformed one is dropped)", async () => {
    for (const [passed, note] of [[{ kind: "https_first" }, HTTP_NOTE], [{ kind: "certificate", cert: "name_mismatch" }, certNote("name_mismatch")], [{ kind: "safe_browsing" }, undefined], [{ kind: "certificate", cert: "made_up" }, undefined]] as const) {
      const { core } = await setup({ realExtension: true });
      const served = await serveHub(core.extension);
      try {
        const ext = await pairExtension(served, { build: VERSION });
        const read = readUrl(core, args(`${base}/spa`), TEST_SESSION);
        const r = await ext.next() as { id: string; req: { url: string } };
        ext.send({ id: r.id, ok: true, result: { final_url: r.req.url, status: 200, challenge: "none", kind: "html", html: RENDERED, warningPassed: passed } });
        const res = await read;
        expect(res.via).toBe("extension");
        if (note) expect(res.notes[0]).toBe(note);
        else expect(res.notes.some((n) => n === HTTP_NOTE || n.startsWith("the connection's certificate"))).toBe(false);
      } finally {
        closeFakeExtensions();
        await served.stop();
        await core.close();
      }
    }
  });
});
