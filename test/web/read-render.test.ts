// The read pipeline with renderers (design 6.3, 6.5): a fake renderer stands in for the browser, so these tests run
// without one. The fake site on loopback answers the direct reads.
import { readFileSync, writeFileSync } from "node:fs";
import { HIDDEN_ATTR } from "../../src/web/page-snapshot.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CERT_TEXT, DNS_TEXT, globalFetch, hostNotFound, RESET_TEXT, TCP_TIMEOUT_TEXT } from "../../src/core/http.js";
import { SonbalError, type FetchLike, type SessionInfo } from "../../src/core/types.js";
import { webFailure } from "../../src/mcp/tools/read-url.js";
import { COOLDOWN_MS } from "../../src/web/cooldown.js";
import { BOTH_FAILED } from "../../src/web/direct-failure.js";
import { SAME_SITE_BUSY } from "../../src/web/extension/wire.js";
import { NO_PC_ONLINE } from "../../src/web/pc-renderer.js";
import { warningPassFor } from "../../src/web/read.js";
import { PhaseRecorder, withPhases } from "../../src/core/phases.js";
import { YOUTUBE_NOTE, YOUTUBE_PLAIN, certNote, dialogNote, EMPTY_RENDER, HTTP_AUTH, IMAGES_NO_TEXT, NO_TEXT, NOT_FOUND_ADVICE, NOT_FOUND_KEEP, NOT_FOUND_NOTE, passCheckAdvice, popupsNote, readUrl, RENDER_TIMEOUT_MS, NO_CONNECT_RENDER_MS, signInAdvice, SITE_REFUSED, SITE_REFUSED_ADVICE, type ReadArgs } from "../../src/web/read.js";
import type { Renderer, RenderRequest, RenderResult } from "../../src/web/render-types.js";
import { HOLD_DEFERRED } from "../../src/web/browser/session.js";
import type { LookupFn } from "../../src/core/netaddr.js";
import { fakeClock } from "../helpers/clock.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";

const PDF = new Uint8Array(readFileSync(new URL("../fixtures/web/one-page.pdf", import.meta.url)));
const PARA = "This paragraph was put on the page by its scripts, long enough to read as the real content of the page. ";
const RENDERED = `<html><head><title>Rendered app</title></head><body><article><h1>Rendered app</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}</article></body></html>`;
const SPA = '<html><head><title>App</title></head><body><div id="root"></div><img src="/logo.png" width="320" height="200"><noscript>You need to enable JavaScript to run this app.</noscript><script>render()</script></body></html>';
const LOGIN = '<html><body><form><label>Member ID</label><input name="id"><input type="password" name="pw"></form></body></html>';
const BOT = "<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>";
/** A signed-in site's board answering a reader without its cookies: a short body that is only a notice (W6 2.6: 300 characters or more are not one). */
/** A page whose only members-only notice sits in an element marked as not rendered (as a browser snapshot marks it). */
const MEMBERS_MARKED = `<!DOCTYPE html><html><head><title>Club board</title></head><body><div class="sheet-overlay" ${HIDDEN_ATTR}=""><p>이 게시판은 회원만 볼 수 있습니다.</p></div><article><h1>Club board</h1><p>${PARA}</p></article></body></html>`;
const MEMBERS = `<html><head><title>Club board</title></head><body><article><h1>Club board</h1><p>이 게시판은 회원만 볼 수 있습니다.</p></article></body></html>`;

const anon = (name: string): string => readFileSync(new URL(`../fixtures/web/anon/${name}`, import.meta.url), "utf8");

const hits: string[] = [];
type Handler = (q: IncomingMessage, s: ServerResponse) => void;
const send = (status: number, headers: Record<string, string>, body: string | Uint8Array): Handler => (_q, s) => { s.writeHead(status, headers); s.end(body); };
const html = (body: string, status = 200): Handler => send(status, { "content-type": "text/html; charset=utf-8" }, body);
const server = createServer((q, s) => {
  const path = new URL(q.url!, "http://x").pathname;
  hits.push(path);
  if (path.startsWith("/spa")) return html(SPA)(q, s);
  if (path === "/fs-thin") return html('<html><head><title>Thin frames</title></head><frameset cols="*,*"><frame src="/fs-thin-a"><frame src="/fs-thin-b"></frameset></html>')(q, s);
  if (path === "/fs-thin-a" || path === "/fs-thin-b") return html("<html><body><p>Menu</p></body></html>")(q, s);
  if (path.startsWith("/blank")) return html("<html><head><title>Blank</title></head><body><div></div></body></html>")(q, s);
  if (path === "/rendered-article") return html(RENDERED)(q, s);
  if (path === "/comic-thin") return html('<html><body><img src="/p.png" width="600" height="400"></body></html>')(q, s);
  if (path === "/login") return html(LOGIN)(q, s);
  if (path === "/members") return html(MEMBERS)(q, s);
  if (path === "/members-marked") return html(MEMBERS_MARKED)(q, s);
  if (path === "/protected") return html(BOT, 403)(q, s);
  if (path === "/busy") return send(429, { "content-type": "text/plain", "retry-after": "30" }, "Too many requests")(q, s);
  if (path === "/api-403") return send(403, { "content-type": "application/json" }, '{"error":"forbidden"}')(q, s);
  // What Cloudflare answers some non-browser clients (seen from investing.com): a bare "403" as plain text.
  if (path === "/plain-403") return send(403, { "content-type": "text/plain" }, "403")(q, s);
  if (path === "/long-plain-403") return send(403, { "content-type": "text/plain" }, `forbidden: ${"x".repeat(2000)}`)(q, s);
  // A shopping site's block page for non-browser clients (418), and a news site's 401 asking for JavaScript.
  // What Akamai or ModSecurity answers some non-browser clients (seen on invesco.com): a bare 406.
  if (path === "/block-406") return send(406, {}, "")(q, s);
  if (path === "/block-418") return html("<html><body><h1>서비스 접속이 일시적으로 제한되었습니다</h1><p>비정상적인 접근이 감지되었습니다.</p></body></html>", 418)(q, s);
  if (path === "/js-401") return html("<html><body>example.com Please enable JS and disable any ad blocker</body></html>", 401)(q, s);
  // A site that sets a cookie and redirects to itself until the cookie comes back (seen on brunch.co.kr).
  if (path === "/cookie-loop") return send(302, { location: "/cookie-loop", "set-cookie": "seen=1" }, "")(q, s);
  // A moved address answered with the site's "page not found" page and status 200 (seen on FnGuide).
  if (path === "/Error/NotFound") return html("<html><head><title>페이지 없음</title></head><body><p>페이지를 찾을 수 없습니다.</p></body></html>")(q, s);
  if (path.startsWith("/anon/")) return html(anon(path.slice(6)))(q, s);
  if (path === "/api-401") return send(401, { "content-type": "application/json" }, '{"error":"unauthorized"}')(q, s);
  // Error pages a site gives programs only (W6 spec 2.4), and the ones that stay the answer.
  if (path === "/to-nx") return send(302, { location: "http://nx-hop.example.test/x" }, "")(q, s);
  if (path === "/to-local") return send(302, { location: "http://localhost:3999/x" }, "")(q, s);
  if (path === "/bad-400") return html("<html><body><h1>Bad Request</h1></body></html>", 400)(q, s);
  if (path === "/err-500") return html("<html><body><h1>Internal Server Error</h1></body></html>", 500)(q, s);
  if (path === "/missing-404") return html("<html><body><h1>Not Found</h1></body></html>", 404)(q, s);
  if (path === "/gone-410") return html("<html><body><h1>Gone</h1></body></html>", 410)(q, s);
  if (path === "/down-503") return send(503, { "content-type": "text/html", "retry-after": "120" }, "<html><body>Down for maintenance</body></html>")(q, s);
  return send(404, {}, "")(q, s);
});
let base = "";
let port = 0;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => { server.close(); });
const count = (path: string) => hits.filter((h) => h === path).length;

const siteFetch: FetchLike = (url, init) => {
  const u = new URL(url);
  if (u.hostname.endsWith(".example.test")) { u.hostname = "127.0.0.1"; u.port = String(port); }
  return globalFetch(u.toString(), init);
};
const args = (url: string, extra: Partial<ReadArgs> = {}): ReadArgs =>
  ({ url, render: "auto", via: "auto", mode: "article", images: "links", max_images: 3, fresh: false, ...extra });
const ATTACHED: SessionInfo = { ...TEST_SESSION, route: "attached", node: "pc1" };
const failure = async (p: Promise<unknown>): Promise<SonbalError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(SonbalError);
  return e as SonbalError;
};

/** A renderer that answers from `answer` and records each request. */
class FakeRenderer implements Renderer {
  readonly label = "this computer's browser";
  readonly calls: RenderRequest[] = [];
  constructor(public answer: (req: RenderRequest) => RenderResult | Promise<RenderResult>, readonly id = "local") {}
  async render(req: RenderRequest): Promise<RenderResult> {
    this.calls.push(req);
    req.onProgress?.("preparing the browser module (3 MB to download)");
    return this.answer(req);
  }
}
const page = (h: string, extra: Partial<RenderResult> = {}) => (req: RenderRequest): RenderResult =>
  ({ final_url: req.url, status: 200, challenge: "none", kind: "html", html: h, ...extra });

async function setup(answer: FakeRenderer["answer"], o: { config?: string; clock?: ReturnType<typeof fakeClock>; lookup?: LookupFn; fetch?: FetchLike } = {}) {
  const r = new FakeRenderer(answer);
  const core = await testCore({
    fetch: o.fetch ?? siteFetch, renderers: [r], ...(o.config ? { config: o.config } : {}), ...(o.clock ? { clock: o.clock } : {}), ...(o.lookup ? { lookup: o.lookup } : {}),
  });
  return { core, r };
}
/** The renderer's open bound while the browser is being prepared (renderer.ts). */
const preparing = (): never => {
  throw new SonbalError("unreachable", "the browser (or its module) is still being prepared; try again in a minute", {
    retry_in_s: 60, next_steps: ["The browser is still being prepared; call again in about a minute."],
  });
};
/** Every name resolves to a public address (the deny checks pass). */
const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

describe("readUrl with a renderer", () => {
  it("a read in the dedicated browser a control session holds names its deferred settings in the render step", async () => {
    const { core } = await setup(page(RENDERED, { deferred: HOLD_DEFERRED }));
    const res = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(res.steps).toContainEqual({ step: "render", via: "local", ok: true, detail: expect.stringMatching(new RegExp(`^200 text/html, \\d+ bytes; ${HOLD_DEFERRED}$`)) });
    await core.close();
  });

  it("a frameset whose frames hold little text still goes to the browser", async () => {
    const { core, r } = await setup(page(RENDERED));
    const res = await readUrl(core, args(`${base}/fs-thin`), TEST_SESSION);
    expect(res.via).toBe("local");
    expect(res.markdown).toContain(PARA.trim());
    expect(res.steps.map((x) => x.step)).toEqual(["fetch", "frames", "convert", "render", "convert"]);
    expect(count("/fs-thin-a")).toBe(1);
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a JavaScript-only page goes through the renderer: its content, both steps, via local, cached", async () => {
    const { core, r } = await setup(page(RENDERED));
    const progress: string[] = [];
    const res = await readUrl(core, args(`${base}/spa`), TEST_SESSION, { onProgress: (m) => progress.push(m) });
    expect(res).toMatchObject({ via: "local", title: "Rendered app", final_url: `${base}/spa`, format: "html" });
    expect(res.markdown).toContain(PARA.trim());
    expect(res.markdown).not.toContain("> Note");
    expect(res.steps).toEqual([
      { step: "fetch", via: "direct", ok: true, detail: expect.stringMatching(/^200 text\/html/) },
      { step: "convert", via: "html", ok: true },
      { step: "render", via: "local", ok: true, detail: expect.stringMatching(/^200 text\/html, \d+ bytes$/) },
      { step: "convert", via: "html", ok: true },
    ]);
    expect(r.calls).toEqual([{ url: `${base}/spa`, timeout_ms: RENDER_TIMEOUT_MS, max_bytes: 52_428_800, denyPrivate: false, deadline: expect.any(Number), onProgress: expect.any(Function) }]);
    expect(progress).toEqual(["reading 127.0.0.1 in this computer's browser", "preparing the browser module (3 MB to download)"]);
    const again = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(again.cached).toBe(true);
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a static refusal page says the site refused access, not that a bot check stayed after 30 s", async () => {
    const { core } = await setup(page(BOT, { challenge: "unresolved", refused: true }));
    const res = await readUrl(core, args(`${base}/spa1`), TEST_SESSION);
    expect(res.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "upstream_error", detail: SITE_REFUSED });
    expect(res.steps).not.toContainEqual(expect.objectContaining({ detail: "bot check unresolved after 30 s" }));
    expect(SITE_REFUSED).toBe("the site refused access (a static block page; waiting does not clear it)");
    await core.close();
  });

  it("a static refusal page has its own advice and starts no cooldown: the next read tries the browser again", async () => {
    const { core, r } = await setup(page(BOT, { challenge: "unresolved", refused: true }));
    const first = await readUrl(core, args(`${base}/spa1`), TEST_SESSION);
    expect(first.next_steps).toEqual([SITE_REFUSED_ADVICE]);
    expect(first.next_steps).not.toContain(passCheckAdvice(`${base}/spa1`));
    const again = await readUrl(core, args(`${base}/spa1`), TEST_SESSION);
    expect(again.steps).toContainEqual(expect.objectContaining({ step: "render", via: "local", detail: SITE_REFUSED }));
    expect(again.steps.map((s) => s.detail ?? "")).not.toContainEqual(expect.stringMatching(/rests on|after a bot check/));
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("an empty page whose browser read met a static refusal names a block page, not a bot check", async () => {
    const { core } = await setup(page(BOT, { challenge: "unresolved", refused: true }));
    const e = await failure(readUrl(core, args(`${base}/blank-refused`, { render: "always" }), TEST_SESSION));
    expect(e.message).toBe(`${NO_TEXT} (likely: javascript only, a block page)`);
    expect(e.extra.next_steps).toContain(SITE_REFUSED_ADVICE);
    await core.close();
  });

  it("a page the renderer cannot pass (bot check) starts a cooldown; the next read skips it; fresh tries again and a success clears it", async () => {
    const clock = fakeClock();
    const { core, r } = await setup(page(BOT, { challenge: "unresolved" }), { clock });
    const first = await readUrl(core, args(`${base}/spa1`), TEST_SESSION);
    expect(first.via).toBe("direct");
    expect(first.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "upstream_error", detail: "bot check unresolved after 30 s" });
    expect(first.markdown.split("\n")[0]).toBe("> Note: rendering failed (local: bot check unresolved after 30 s); this is the server HTML only.");
    expect(first.notes[0]).toBe("rendering failed (local: bot check unresolved after 30 s); this is the server HTML only");
    expect(first.next_steps).toEqual([passCheckAdvice(`${base}/spa1`)]);
    expect(passCheckAdvice("https://example.com/")).toBe('open it with browser_open("https://example.com/"), pass the check in the dedicated window, then read again');

    // Not cached (a bot check is no successful read): the next read goes out again, and skips the renderer at once.
    const before = count("/spa1");
    clock.advance(5 * 60_000);
    const second = await readUrl(core, args(`${base}/spa1`), TEST_SESSION);
    expect(count("/spa1")).toBe(before + 1);
    expect(r.calls).toHaveLength(1);
    expect(second.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "rate_limited", detail: "skipped (bot-check cooldown, 10 min left)" });
    expect(second.markdown).toContain("> Note: rendering failed (local: skipped (bot-check cooldown, 10 min left)); this is the server HTML only.");
    expect(second.next_steps).toEqual([passCheckAdvice(`${base}/spa1`), expect.stringContaining("fresh: true")]);
    // No retry_in_s: waiting out the cooldown is not the advice (passing the check and fresh: true is).
    expect(second.retry_in_s).toBeUndefined();
    // Another page of the same host rests too.
    expect((await readUrl(core, args(`${base}/spa2`), TEST_SESSION)).steps).toContainEqual(expect.objectContaining({ via: "local", cause: "rate_limited" }));

    // The user passed the check: fresh: true tries the browser before the cooldown ends, and its success clears it.
    r.answer = page(RENDERED);
    const fresh = await readUrl(core, args(`${base}/spa1`, { fresh: true }), TEST_SESSION);
    expect(fresh.via).toBe("local");
    expect(r.calls).toHaveLength(2);
    expect((await readUrl(core, args(`${base}/spa2`), TEST_SESSION)).via).toBe("local");
    expect(r.calls).toHaveLength(3);
    await core.close();
  });

  it("the cooldown ends after 15 minutes", async () => {
    const clock = fakeClock();
    const { core, r } = await setup(page(BOT, { challenge: "unresolved" }), { clock });
    await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    clock.advance(COOLDOWN_MS - 60_000);
    expect((await readUrl(core, args(`${base}/spa`), TEST_SESSION)).steps).toContainEqual(expect.objectContaining({ detail: "skipped (bot-check cooldown, 1 min left)" }));
    expect(r.calls).toHaveLength(1);
    clock.advance(60_000);
    r.answer = page(RENDERED);
    expect((await readUrl(core, args(`${base}/spa`), TEST_SESSION)).via).toBe("local");
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("no browser found: the server HTML with the Note, and next_steps to install Chrome or Edge; via local fails with the same advice", async () => {
    const { core } = await setup(() => {
      throw new SonbalError("unreachable", "no Chrome or Edge was found on this computer", { setting: "web.browser.path", next_steps: ["install Chrome or Edge, or set web.browser.path"] });
    });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.markdown.startsWith("> Note: rendering failed (local: no Chrome or Edge was found on this computer); this is the server HTML only.")).toBe(true);
    expect(r.next_steps).toEqual(["install Chrome or Edge, or set web.browser.path"]);
    const e = await failure(readUrl(core, args(`${base}/spa`, { via: "local" }), TEST_SESSION));
    expect(e).toMatchObject({ cause: "unreachable", message: "no Chrome or Edge was found on this computer" });
    const env = webFailure(e);
    expect(env).toMatchObject({ ok: false, cause: "unreachable", setting: "web.browser.path", next_steps: ["install Chrome or Edge, or set web.browser.path"] });
    expect(env.steps).toEqual([{ step: "render", via: "local", ok: false, cause: "unreachable", detail: "no Chrome or Edge was found on this computer" }]);
    await core.close();
  });

  it("a page that downloads a file in the browser gives the converted PDF", async () => {
    const { core } = await setup((req) => ({
      final_url: `${base}/files/report.pdf`, status: 200, challenge: "none", kind: "file",
      file: { name: "report.pdf", mime: "application/pdf", bytes: PDF },
    }));
    const r = await readUrl(core, args(`${base}/spa-download`, { save_original: true }), TEST_SESSION);
    expect(r).toMatchObject({ via: "local", format: "pdf", final_url: `${base}/files/report.pdf` });
    expect(r.steps.slice(2)).toEqual([
      { step: "render", via: "local", ok: true, detail: `200 application/pdf, ${PDF.length} bytes` },
      { step: "convert", via: "pdf", ok: true, detail: "1 page" },
    ]);
    expect(r.markdown.length).toBeGreaterThan(0);
    expect(r.original).toMatchObject({ name: "report.pdf", mime: "application/pdf" });
    await core.close();
  });

  it("via local renders without a direct fetch, with the site rule's wait; under deny it asks for the egress filter", async () => {
    const { core, r } = await setup(page(RENDERED), { config: "network:\n  private_addresses: deny\n" });
    core.webRules.add("wait_test", "id: wait_test\nmatch:\n  hosts: [app.example.test]\nwait: { until: networkidle, extra_ms: 2500 }\n");
    const before = count("/spa-local");
    const res = await readUrl(core, args("https://app.example.test/spa-local", { via: "local" }), TEST_SESSION);
    expect(count("/spa-local")).toBe(before);
    expect(res.via).toBe("local");
    expect(res.steps.map((s) => `${s.step}:${s.via}:${s.ok}`)).toEqual(["rule:wait_test:true", "render:local:true", "convert:html:true"]);
    expect(r.calls[0]).toMatchObject({ url: "https://app.example.test/spa-local", denyPrivate: true, wait: { until: "networkidle", extra_ms: 2500 } });
    await expect(readUrl(core, args("https://app.example.test/x", { via: "local", render: "never" }), TEST_SESSION)).rejects.toMatchObject({ cause: "bad_request" });
    await core.close();
  });

  it("a busy skip returns the server HTML with the note, and is not cached", async () => {
    const { core, r } = await setup(() => { throw new SonbalError("unreachable", SAME_SITE_BUSY, { skip: true, extension: "busy" }); });
    const res = await readUrl(core, args(`${base}/spa-busy`), TEST_SESSION);
    expect(res.via).toBe("direct");
    expect(res.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "unreachable", detail: SAME_SITE_BUSY });
    expect(res.markdown).toContain(`> Note: rendering failed (local: ${SAME_SITE_BUSY}); this is the server HTML only.`);
    expect(res.cached).toBeUndefined();
    // Not cached: the next read asks the renderer again, and gets the page once the site is free.
    r.answer = page(RENDERED);
    const again = await readUrl(core, args(`${base}/spa-busy`), TEST_SESSION);
    expect(again.cached).toBeUndefined();
    expect(again.via).toBe("local");
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("a busy skip with no server HTML to give fails unreachable with that step", async () => {
    const { core } = await setup(() => { throw new SonbalError("unreachable", SAME_SITE_BUSY, { skip: true, extension: "busy" }); });
    const e = await failure(readUrl(core, args(`${base}/spa-busy2`, { via: "browser" }), TEST_SESSION));
    expect(e.cause).toBe("unreachable");
    expect(e.extra.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "unreachable", detail: SAME_SITE_BUSY });
    await core.close();
  });

  it("a page that is still a sign-in page in the browser fails with the browser_open sign-in advice, and is not cached", async () => {
    const { core, r } = await setup(page(LOGIN));
    const e = await failure(readUrl(core, args(`${base}/login`), TEST_SESSION));
    expect(e).toMatchObject({ cause: "upstream_error", message: "the page asks to sign in, also in the browser" });
    expect(e.extra.next_steps).toEqual([signInAdvice(`${base}/login`)]);
    expect(e.extra.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "upstream_error", detail: "still a sign-in page in the browser" });
    await failure(readUrl(core, args(`${base}/login`), TEST_SESSION));
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("a direct answer refused with a bot check (403) goes to the renderer; a 429 does not", async () => {
    const { core, r } = await setup(page(RENDERED));
    const res = await readUrl(core, args(`${base}/protected`), TEST_SESSION);
    expect(res.via).toBe("local");
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "upstream_error", detail: expect.stringMatching(/^403/) });
    expect(res.steps[1]).toMatchObject({ step: "render", via: "local", ok: true });
    // Each read below is of another host: a host whose bot protection refused a direct read is read in the browser first.
    const busy = await failure(readUrl(core, args("http://busy.example.test/busy"), TEST_SESSION));
    expect(busy.cause).toBe("rate_limited");
    expect(r.calls).toHaveLength(1);
    // When the renderer fails too, the failure names both.
    r.answer = page(BOT, { challenge: "unresolved" });
    const e = await failure(readUrl(core, args("http://walled2.example.test/protected", { fresh: true }), TEST_SESSION));
    expect(e.cause).toBe("upstream_error");
    expect(e.extra.http_status).toBe(403);
    expect(e.message).toMatch(/^the site answered 403: .*; rendering failed \(local: bot check unresolved after 30 s\)$/);
    expect(e.extra.next_steps).toEqual([passCheckAdvice("http://walled2.example.test/protected")]);
    await core.close();
  });

  it("an attached session whose PC is not online renders in the hub's browser after a failed pc step, and render: never or via direct keep the W1 read", async () => {
    const { core, r } = await setup(page(RENDERED));
    const att = await readUrl(core, args(`http://site.example.test:${port}/spa`), ATTACHED);
    expect(att.steps).toContainEqual({ step: "render", via: "pc", ok: false, cause: "unreachable", detail: NO_PC_ONLINE });
    expect(att.via).toBe("local");
    expect(r.calls).toHaveLength(1);
    const never = await readUrl(core, args(`${base}/spa`, { render: "never" }), TEST_SESSION);
    expect(never.steps.some((s) => s.step === "render")).toBe(false);
    expect(never.markdown).not.toContain("> Note");
    const direct = await readUrl(core, args(`${base}/spa`, { via: "direct" }), TEST_SESSION);
    expect(direct.notes[0]).toMatch(/^this page needs a browser to show its content \(.*\); via "direct" reads the server HTML only$/);
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a page whose parts had not loaded in the first browser is read in the next; without a better one it is given with a note", async () => {
    const parts = (status: string) => RENDERED.replace("</article>", `<div data-section-status="${status}">${status === "loaded" ? "<p>The tool's table.</p>" : ""}</div></article><script src="/aemedge/scripts/aem.js"></script>`);
    const first = new FakeRenderer(page(parts("initialized"))), second = new FakeRenderer(page(parts("loaded")));
    const core = await testCore({ fetch: siteFetch, renderers: [first, second] });
    const res = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(res.markdown).toContain("The tool's table.");
    expect(res.notes.join(" ")).not.toContain("some parts of the page");
    second.answer = () => { throw new SonbalError("unreachable", "no browser"); };
    const left = await readUrl(core, args(`${base}/spa`, { fresh: true }), TEST_SESSION);
    expect(left.markdown).toContain("Rendered app");
    expect(left.notes.join(" ")).toContain("some parts of the page had not loaded");
    await core.close();
  });

  it("a render that cleared a bot check or had requests refused says so; a 404 in the browser is a failed step", async () => {
    const { core, r } = await setup(page(RENDERED, { challenge: "waited", blocked: ["10.0.0.5:80 (private address)"] }));
    const res = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(res.steps[2]).toMatchObject({ step: "render", via: "local", ok: true, detail: expect.stringContaining("a bot check cleared while waiting; the address filter refused 10.0.0.5:80 (private address)") });
    expect(res.notes).toEqual([
      "the address filter refused some of the page's requests (10.0.0.5:80 (private address)); parts of the page may be missing",
      "a bot check cleared by itself while the browser waited",
    ]);
    r.answer = page("<html><body>Not found</body></html>", { status: 404 });
    const gone = await readUrl(core, args(`${base}/spa-gone`), TEST_SESSION);
    expect(gone.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "upstream_error", detail: "the site answered 404 in the browser" });
    expect(gone.via).toBe("direct");
    await core.close();
  });

  it("with no renderer set up, a page that needs one comes back as its server HTML with the Note", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.steps).toContainEqual({ step: "render", via: "none", ok: false, cause: "unreachable", detail: "no renderer is set up" });
    expect(r.markdown.startsWith("> Note: rendering failed (no renderer is set up); this is the server HTML only.")).toBe(true);
    await expect(readUrl(core, args(`${base}/spa`, { via: "browser" }), TEST_SESSION)).rejects.toMatchObject({ cause: "unreachable", message: "no renderer is set up" });
    await core.close();
  });

  it("an API's JSON 403 is the answer, not a page to render", async () => {
    const { core, r } = await setup(page(RENDERED));
    const e = await failure(readUrl(core, args(`${base}/api-403`), TEST_SESSION));
    expect(e).toMatchObject({ cause: "upstream_error", extra: { http_status: 403 } });
    expect(r.calls).toHaveLength(0);
    await core.close();
  });

  it("a 418 block page, a bare 406 and a 401 page asking for JavaScript go to the renderer; an API's JSON 401 does not", async () => {
    const { core, r } = await setup(page(RENDERED));
    for (const p of ["/block-418", "/js-401", "/block-406"]) {
      const res = await readUrl(core, args(`http://h${p.slice(1)}.example.test${p}`, { fresh: true }), TEST_SESSION);
      expect(res.via).toBe("local");
      expect(res.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "upstream_error" });
    }
    const e = await failure(readUrl(core, args("http://api.example.test/api-401"), TEST_SESSION));
    expect(e).toMatchObject({ cause: "upstream_error", extra: { http_status: 401 } });
    expect(r.calls).toHaveLength(3);
    await core.close();
  });

  it("a site rule with direct: false goes to the browser with no direct request; via direct still fetches", async () => {
    const { core, r } = await setup(page(RENDERED));
    core.webRules.add("shop_test", "id: shop_test\nmatch:\n  hosts: [shop.example.test]\ndirect: false\n");
    const before = count("/spa-shop");
    const res = await readUrl(core, args("http://shop.example.test/spa-shop"), TEST_SESSION);
    expect(count("/spa-shop")).toBe(before);
    expect(res.via).toBe("local");
    expect(res.steps[1]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "skipped", detail: "skipped (the site rule shop_test reads this site in the browser first)" });
    await readUrl(core, args("http://shop.example.test/spa-shop", { via: "direct", fresh: true }), TEST_SESSION);
    expect(count("/spa-shop")).toBe(before + 1);
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a host whose bot protection refused the direct read while the browser read it is read in the browser first for 7 days", async () => {
    const clock = fakeClock();
    const { core, r } = await setup(page(RENDERED), { clock });
    const first = await readUrl(core, args("http://guarded.example.test/block-418"), TEST_SESSION);
    expect(first.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "upstream_error" });
    const before = count("/block-418");
    const again = await readUrl(core, args("http://guarded.example.test/block-418", { fresh: true }), TEST_SESSION);
    expect(count("/block-418")).toBe(before);   // no direct request this time
    expect(again.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "skipped" });
    expect(again.via).toBe("local");
    // Another host is untouched; after 7 days the direct read is tried again.
    await readUrl(core, args("http://other.example.test/block-418", { fresh: true }), TEST_SESSION);
    expect(count("/block-418")).toBe(before + 1);
    clock.advance(7 * 24 * 60 * 60_000 + 1);
    await readUrl(core, args("http://guarded.example.test/block-418", { fresh: true }), TEST_SESSION);
    expect(count("/block-418")).toBe(before + 2);
    expect(r.calls).toHaveLength(4);
    await core.close();
  });

  it("a rendered page with certificate gets certNote on top", async () => {
    const { core } = await setup(page(RENDERED, { certificate: "expired" }));
    const res = await readUrl(core, args("http://old.example.test/spa", { render: "always" }), TEST_SESSION);
    expect(certNote("expired")).toBe("the connection's certificate could not be verified (the site's certificate has expired); the page was read anyway");
    expect(res.notes[0]).toBe(certNote("expired"));
    expect(res.markdown.startsWith(`> Note: ${certNote("expired")}`)).toBe(true);
    await core.close();
  });

  it("the frames a renderer left out are told in a note", async () => {
    const { core } = await setup(page(RENDERED, { notes: ["3 frames did not answer in 3 s"] }));
    const res = await readUrl(core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION);
    expect(res.notes).toContain("3 frames did not answer in 3 s");
    await core.close();
  });

  it("the windows a page opened are told in a note, in the singular for one", async () => {
    const two = await setup(page(RENDERED, { popups: 2 }));
    const res = await readUrl(two.core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION);
    expect(res.notes).toContain("the page opened 2 windows (closed)");
    expect(popupsNote(1)).toBe("the page opened 1 window (closed)");
    await two.core.close();
    const none = await setup(page(RENDERED));
    const res2 = await readUrl(none.core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION);
    expect(res2.notes.some((n) => n.includes("opened"))).toBe(false);
    await none.core.close();
  });

  it("a page with no text of its own that said something in a dialog fails with what it said", async () => {
    const { core } = await setup(page('<html><body><img src="/logo.png" alt="Logo"></body></html>', { meaningfulImages: 1, dialogs: [{ type: "alert", message: "There is no such table." }] }));
    await expect(readUrl(core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION)).rejects.toThrow(/shows no text; the page showed a dialog.*There is no such table\./);
    await core.close();
  });

  const twoBrowsers = async (message: string) => {
    const blank = "<html><body><div id=app></div></body></html>";
    const first = new FakeRenderer(page(blank, { dialogs: [{ type: "alert", message }] })), second = new FakeRenderer(page(blank));
    const core = await testCore({ fetch: async () => new Response(blank, { headers: { "content-type": "text/html" } }), renderers: [first, second] });
    const error = await readUrl(core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION).then(() => undefined, (e: SonbalError) => e);
    await core.close();
    return { error: error!, second };
  };

  it("an empty page that says access is refused is not opened again in the next browser", async () => {
    for (const said of ["시스템에서 비정상적인 활동이 감지되었습니다. 계속될 경우 계정이 차단될 수 있습니다. (ErrorCode:200)", "We have detected unusual activity from your network.", "접근이 차단되었습니다."]) {
      const { error, second } = await twoBrowsers(said);
      expect(error.message).toContain("the site refused access");
      expect(error.message).toContain(said);
      expect(error.extra.next_steps).toEqual([SITE_REFUSED_ADVICE]);
      expect(second.calls).toHaveLength(0);
    }
  });

  it("the server's HTML in place of an empty page says what the browser's page showed", async () => {
    const { core } = await setup(page("<html><body></body></html>", { dialogs: [{ type: "alert", message: "접근이 차단되었습니다." }] }));
    const r = await readUrl(core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION);
    expect(r.notes.some((n) => n.includes(EMPTY_RENDER) && n.includes("접근이 차단되었습니다."))).toBe(true);
    await core.close();
  });

  it("what an empty page said in the first browser is kept when the next one shows nothing", async () => {
    const { error, second } = await twoBrowsers("There is no such table.");
    expect(second.calls).toHaveLength(1);
    expect(error.message).toMatch(/shows no text; the page showed a dialog.*There is no such table\./);
  });

  it("the dialogs a page showed in the browser are quoted in a note, with how they were answered", async () => {
    const dialogs = [{ type: "confirm" as const, message: "성인 인증이 필요합니다.\n계속할까요?" }, { type: "alert" as const, message: "x".repeat(300) }];
    const { core } = await setup(page(RENDERED, { dialogs }));
    const res = await readUrl(core, args("http://gate.example.test/spa", { render: "always" }), TEST_SESSION);
    expect(res.notes).toContain(dialogNote(dialogs));
    expect(dialogNote(dialogs)).toBe(`the page showed 2 dialogs, answered as a person reading it would (confirm: OK, prompt: its default): confirm "성인 인증이 필요합니다. 계속할까요?"; alert "${"x".repeat(200)}..."`);
    expect(dialogNote(Array.from({ length: 20 }, (_, i) => ({ type: "alert" as const, message: `a${i}` })))).toMatch(/^the page showed 20 or more dialogs, .*alert "a4" and 15 more$/);
    await core.close();
  });

  it("HTTP authentication in the browser fails at once with the sign-in advice, not a retry", async () => {
    const { core } = await setup(() => { throw new SonbalError("unreachable", "the page did not load (net::ERR_INVALID_AUTH_CREDENTIALS)"); });
    const url = "http://intranet.example.test/spa";
    const e = await failure(readUrl(core, args(url, { render: "always" }), TEST_SESSION));
    expect(e.message).toBe("the page asks to sign in, also in the browser");
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "render", ok: false, detail: HTTP_AUTH }));
    expect(e.extra.next_steps).toEqual([signInAdvice(url)]);
    await core.close();
  });

  it("a soft 404 (the site's \"page not found\" page with status 200) fails with the not-found note and is not read again in a browser", async () => {
    const { core, r } = await setup(page(RENDERED));
    const e = await failure(readUrl(core, args("http://moved.example.test/Error/NotFound"), TEST_SESSION));
    expect(e.message).toBe(NOT_FOUND_NOTE);
    expect(e.extra.next_steps).toEqual([NOT_FOUND_ADVICE, NOT_FOUND_KEEP]);
    expect(e.extra.steps?.map((s) => s.step)).not.toContain("render");
    // One convert step, the failing one with its code: no ok convert step contradicts it.
    expect(e.extra.steps?.filter((s) => s.step === "convert")).toEqual([{ step: "convert", via: "html", ok: false, cause: "upstream_error", detail: NOT_FOUND_NOTE, code: "SOFT_404" }]);
    expect(r.calls).toHaveLength(0);
    await core.close();
  });

  it.each(["soft404-ko1.html", "soft404-en1.html", "soft404-ko2.html", "soft404-en2.html"])("a soft-404 fixture (%s) served with 200 fails with the not-found note", async (name) => {
    const { core, r } = await setup(page(RENDERED));
    const e = await failure(readUrl(core, args(`${base}/anon/${name}`), TEST_SESSION));
    expect(e.message).toBe(NOT_FOUND_NOTE);
    expect(r.calls).toHaveLength(0);
    await core.close();
  });

  it("a soft 404 with render: never is returned with the not-found note, not failed", async () => {
    const { core } = await setup(page(RENDERED));
    const res = await readUrl(core, args("http://moved.example.test/Error/NotFound", { render: "never" }), TEST_SESSION);
    expect(res.notes.some((n) => n.includes(NOT_FOUND_NOTE))).toBe(true);
    expect(res.markdown).toContain(NOT_FOUND_NOTE);
    await core.close();
  });

  it("a menu-login public page on a login host reads directly", async () => {
    const { core, r } = await setup(page(RENDERED));
    await core.loginHosts.add(["club.example.test"], "local");   // recorded as example.test
    for (const name of ["stats", "carshare", "society"]) {
      const res = await readUrl(core, args(`http://club.example.test:${port}/anon/menu-login-public-${name}.html`), TEST_SESSION);
      expect(res.via).toBe("direct");
      expect(res.steps.map((s) => s.step)).not.toContain("render");
    }
    expect(r.calls).toHaveLength(0);
    await core.close();
  });

  it("a redirect loop of the direct read (a cookie each hop sets) goes to the browser, and the host is read there first after", async () => {
    const { core, r } = await setup(page(RENDERED));
    const res = await readUrl(core, args("http://loopy.example.test/cookie-loop"), TEST_SESSION);
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: expect.stringContaining("redirects"), code: "REDIRECT_LOOP" });
    expect(res.via).toBe("local");
    expect(r.calls).toHaveLength(1);
    const again = await readUrl(core, args("http://loopy.example.test/cookie-loop", { fresh: true }), TEST_SESSION);
    expect(again.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "skipped" });
    const e = await failure(readUrl(core, args("http://loopy2.example.test/cookie-loop", { render: "never" }), TEST_SESSION));
    expect(e.cause).toBe("unreachable");
    await core.close();
  });

  it("a host is not read in the browser first when the browser could not read it either", async () => {
    const { core } = await setup(page(BOT));
    await failure(readUrl(core, args("http://walled.example.test/block-418"), TEST_SESSION));
    const before = count("/block-418");
    await failure(readUrl(core, args("http://walled.example.test/block-418", { fresh: true }), TEST_SESSION));
    expect(count("/block-418")).toBe(before + 1);
    await core.close();
  });

  it("a 403 with a short plain-text body (a bot block's bare \"403\") goes to the renderer; a long text error does not", async () => {
    const { core, r } = await setup(page(RENDERED));
    const res = await readUrl(core, args(`${base}/plain-403`), TEST_SESSION);
    expect(res.via).toBe("local");
    expect(res.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "upstream_error", detail: "403: 403" });
    const e = await failure(readUrl(core, args("http://long.example.test/long-plain-403"), TEST_SESSION));
    expect(e).toMatchObject({ cause: "upstream_error", extra: { http_status: 403 } });
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("what the browser gave that cannot be converted falls back to the server HTML with a Note", async () => {
    const bad = new TextEncoder().encode("%PDF-1.4\nthis is not really a PDF\n%%EOF\n");
    const { core } = await setup((req) => ({ final_url: req.url, status: 200, challenge: "none", kind: "file", file: { name: "x.pdf", mime: "application/pdf", bytes: bad } }));
    const r = await readUrl(core, args(`${base}/spa-badfile`), TEST_SESSION);
    expect(r.via).toBe("direct");
    expect(r.steps).toContainEqual(expect.objectContaining({ step: "convert", via: "pdf", ok: false }));
    expect(r.markdown.split("\n")[0]).toMatch(/^> Note: rendering failed \(local: what the browser gave could not be converted \(.+\)\); this is the server HTML only\.$/);
    await core.close();
  });
});

describe("readUrl with a renderer: the cache across sessions, policies and passing failures", () => {
  it("an attached session's fallback without its PC online is not cached for the hub's own sessions", async () => {
    // The hub's browser fails for a reason that holds (no browser found); no PC online may change at any moment.
    const { core, r } = await setup(() => { throw new SonbalError("unreachable", "no Chrome or Edge was found", { setting: "web.browser.path" }); });
    const url = `http://site.example.test:${port}/spa-att`;
    const att = await readUrl(core, args(url), ATTACHED);
    expect(att.via).toBe("direct");
    expect(att.markdown.startsWith(`> Note: rendering failed (pc: ${NO_PC_ONLINE}; local: no Chrome or Edge was found); this is the server HTML only.`)).toBe(true);
    r.answer = page(RENDERED);
    const mine = await readUrl(core, args(url), TEST_SESSION);
    expect(mine.cached).toBeUndefined();
    expect(mine.via).toBe("local");
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("a page rendered in this daemon's browser is never served from the cache to an attached session", async () => {
    const { core, r } = await setup(page(RENDERED));
    const url = `http://site.example.test:${port}/spa-hub`;
    expect((await readUrl(core, args(url), TEST_SESSION)).via).toBe("local");
    expect((await readUrl(core, args(url), TEST_SESSION)).cached).toBe(true);
    const att = await readUrl(core, args(url), ATTACHED);
    expect(att.cached).toBeUndefined();
    expect(att.steps).toContainEqual(expect.objectContaining({ step: "render", via: "pc", detail: NO_PC_ONLINE }));
    expect(att.via).toBe("local");
    expect(r.calls).toHaveLength(2);
    // The rendered entry stays for this machine's sessions.
    expect((await readUrl(core, args(url), TEST_SESSION)).cached).toBe(true);
    await core.close();
  });

  it("under deny only a page rendered through the egress filter is served from the cache", async () => {
    const { core, r } = await setup(page(RENDERED), { lookup: publicLookup });
    const url = "http://pub.example.test/spa-deny";
    await readUrl(core, args(url, { via: "local" }), TEST_SESSION);
    expect((await readUrl(core, args(url, { via: "local" }), TEST_SESSION)).cached).toBe(true);
    writeFileSync(core.paths.config, "network:\n  private_addresses: deny\n");
    core.config.reload();
    const denied = await readUrl(core, args(url, { via: "local" }), TEST_SESSION);
    expect(denied.cached).toBeUndefined();                         // rendered without the filter: read again
    expect(r.calls.map((c) => c.denyPrivate)).toEqual([false, true]);
    expect((await readUrl(core, args(url, { via: "local" }), TEST_SESSION)).cached).toBe(true);   // filtered: served
    await core.close();
  });

  it("a browser still being prepared: the fallback says when to call again and is not cached; via local fails with that advice", async () => {
    const { core, r } = await setup(preparing);
    const first = await readUrl(core, args(`${base}/spa-prep`), TEST_SESSION);
    expect(first.via).toBe("direct");
    expect(first.next_steps).toEqual(["The browser is still being prepared; call again in about a minute."]);
    expect(first.retry_in_s).toBe(60);
    r.answer = page(RENDERED);
    expect((await readUrl(core, args(`${base}/spa-prep`), TEST_SESSION)).via).toBe("local");   // not the cached fallback

    r.answer = preparing;
    const env = webFailure(await failure(readUrl(core, args(`${base}/spa-prep2`, { via: "local" }), TEST_SESSION)));
    expect(env).toMatchObject({ ok: false, cause: "unreachable", retry_in_s: 60, next_steps: ["The browser is still being prepared; call again in about a minute."] });
    await core.close();
  });

  it("a passing failure (the browser closed mid-read) is not cached and says to call again; no browser found stays cached", async () => {
    const { core, r } = await setup(() => { throw new SonbalError("unreachable", "the browser closed during the read"); });
    const first = await readUrl(core, args(`${base}/spa-crash`), TEST_SESSION);
    expect(first.next_steps).toEqual([expect.stringMatching(/^Call again in a moment: the browser read failed/)]);
    expect((await readUrl(core, args(`${base}/spa-crash`), TEST_SESSION)).cached).toBeUndefined();
    expect(r.calls).toHaveLength(2);
    r.answer = () => { throw new SonbalError("unreachable", "no Chrome or Edge was found on this computer", { setting: "web.browser.path", next_steps: ["install Chrome or Edge, or set web.browser.path"] }); };
    await readUrl(core, args(`${base}/spa-nobrowser`), TEST_SESSION);
    expect((await readUrl(core, args(`${base}/spa-nobrowser`), TEST_SESSION)).cached).toBe(true);
    expect(r.calls).toHaveLength(3);
    await core.close();
  });

  it("a signed-in site (login host) whose direct answer is a sign-in page goes to the renderer, for that reason", async () => {
    const { core, r } = await setup(() => { throw new SonbalError("unreachable", "the browser closed during the read"); });
    await core.loginHosts.add(["login.example.test"], "local");   // recorded as example.test
    const fallback = await readUrl(core, args(`http://login.example.test:${port}/login`), TEST_SESSION);
    expect(r.calls).toHaveLength(1);
    expect(fallback.notes).toContain("the page needs a browser (login host)");
    // In the browser that holds the sign-in, the site shows its page instead.
    r.answer = page(RENDERED, { final_url: `http://www.login.example.test:${port}/inbox` });
    const res = await readUrl(core, args(`http://www.login.example.test:${port}/login`), TEST_SESSION);
    expect(res.via).toBe("local");
    expect(r.calls).toHaveLength(2);
    // Elsewhere a sign-in page still renders, as any sign-in page does, for the plain reason.
    r.answer = () => { throw new SonbalError("unreachable", "the browser closed during the read"); };
    const other = await readUrl(core, args(`${base}/login`), TEST_SESSION);
    expect(other.notes).toContain("the page needs a browser (login page)");
    await core.close();
  });

  it("a signed-in site's members-only notice goes to the renderer; the same page of another site is the answer", async () => {
    const { core, r } = await setup(page(RENDERED));
    await core.loginHosts.add(["club.example.test"], "local");   // recorded as example.test
    const res = await readUrl(core, args(`http://club.example.test:${port}/members`), TEST_SESSION);
    expect(r.calls).toHaveLength(1);
    expect(res.via).toBe("local");
    expect(res.title).toBe("Rendered app");
    expect(res.steps).toContainEqual(expect.objectContaining({ step: "render", ok: true }));
    // Short as it is, this page would go to a browser for its little text; render: "never" shows what the members-only rule alone does.
    const other = await readUrl(core, args(`${base}/members`, { render: "never" }), TEST_SESSION);
    expect(r.calls).toHaveLength(1);
    expect(other.via).toBe("direct");
    expect(other.markdown).toContain("회원만 볼 수 있습니다");
    await core.close();
  });

  it("a browser's marks are honoured: a notice only in an element it did not render is no notice; direct HTML's attribute is not", async () => {
    const { core, r } = await setup(page(MEMBERS_MARKED));
    await core.loginHosts.add(["club.example.test"], "local");
    // Read directly, the attribute is the page's own: the notice counts, and the page goes to the browser.
    const res = await readUrl(core, args(`http://club.example.test:${port}/members-marked`), TEST_SESSION);
    expect(r.calls).toHaveLength(1);
    // In the browser's snapshot the mark is the browser's: the page is the answer, not a sign-in failure.
    expect(res.via).toBe("local");
    expect(res.markdown).toContain("회원만 볼 수 있습니다");
    expect(res.markdown).not.toContain(HIDDEN_ATTR);
    await core.close();
  });

  it("save_original of a browser's page keeps its doctype and leaves out the hidden-element marks", async () => {
    const { core } = await setup(page(MEMBERS_MARKED));
    const res = await readUrl(core, args(`${base}/spa-original`, { via: "local", save_original: true }), TEST_SESSION);
    expect(res.via).toBe("local");
    const saved = new TextDecoder().decode(res.original!.bytes);
    expect(saved.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(saved).not.toContain(HIDDEN_ATTR);
    expect(saved).toContain("회원만 볼 수 있습니다");
    await core.close();
  });

  it("still a members-only notice in the browser: the sign-in failure with browser_open advice, not cached", async () => {
    const { core, r } = await setup(page(MEMBERS));
    await core.loginHosts.add(["club.example.test"], "local");
    const url = `http://club.example.test:${port}/members`;
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    expect(e).toMatchObject({ cause: "upstream_error", message: "the page asks to sign in, also in the browser" });
    expect(e.extra.next_steps).toEqual([signInAdvice(url), expect.stringContaining('render: "never"')]);
    expect(signInAdvice(url)).toBe(`sign in with browser_open(${JSON.stringify(url)}) (choose "keep me signed in" or similar), then read again`);
    expect(e.extra.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "upstream_error", detail: "still a members-only notice in the browser" });
    // Not cached: the next read (also via browser, fresh) asks the browser again.
    await failure(readUrl(core, args(url), TEST_SESSION));
    await failure(readUrl(core, args(url, { via: "browser", fresh: true }), TEST_SESSION));
    expect(r.calls).toHaveLength(3);
    // Once signed in, the browser shows the page.
    r.answer = page(RENDERED);
    expect((await readUrl(core, args(url), TEST_SESSION)).title).toBe("Rendered app");
    await core.close();
  });
});

/** A fetch failing as Node's does for the hosts in `codes` (the error code at the cause, as undici gives it); others reach the fake site. */
function failingFetch(codes: Record<string, string>): FetchLike & { tries: string[] } {
  const tries: string[] = [];
  const f = ((url, init) => {
    const host = new URL(url).hostname;
    tries.push(host);
    const code = codes[host];
    if (code) return Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(`connect ${code} ${host}`), { code }) }));
    return siteFetch(url, init);
  }) as FetchLike & { tries: string[] };
  f.tries = tries;
  return f;
}
const notResolved = (): never => { throw new SonbalError("unreachable", "the page did not load (net::ERR_NAME_NOT_RESOLVED)"); };

describe("readUrl: failed direct reads go to the browser (W6 spec 2.4)", () => {
  it("ENOTFOUND, ENOENT and EAI_AGAIN go to the browser; a renderer success is the answer, and steps hold both", async () => {
    const fetch = failingFetch({ "a.example.test": "ENOTFOUND", "b.example.test": "ENOENT", "c.example.test": "EAI_AGAIN" });
    const { core, r } = await setup(page(RENDERED), { fetch });
    for (const [h, code] of [["a", "ENOTFOUND"], ["b", "ENOENT"], ["c", "EAI_AGAIN"]] as const) {
      const res = await readUrl(core, args(`http://${h}.example.test/spa`), TEST_SESSION);
      expect(res.via).toBe("local");
      expect(res.title).toBe("Rendered app");
      expect(res.steps[0]).toEqual({ step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: `${h}.example.test: ${DNS_TEXT}`, code });
      expect(res.steps[1]).toMatchObject({ step: "render", via: "local", ok: true });
    }
    expect(r.calls).toHaveLength(3);
    await core.close();
  });

  it("a read's phases say how long it fetched, rendered and converted", async () => {
    const { core } = await setup(page(RENDERED));
    const rec = new PhaseRecorder();
    await withPhases(rec, () => readUrl(core, args(`${base}/spa`), TEST_SESSION));
    expect(Object.keys(rec.snapshot()!)).toEqual(expect.arrayContaining(["fetch", "render", "convert"]));
    await core.close();
  });

  it("a table sent as an Excel file is whole: no browser, even where the site's rule asks for one; a page there still goes to it", async () => {
    const table = `<html><body><table><tr><th>회사명</th><th>상장일</th></tr>${Array.from({ length: 40 }, (_, i) => `<tr><td>예시회사${i}</td><td>2026-01-${10 + (i % 20)}</td></tr>`).join("")}</table></body></html>`;
    const url = "https://kind.krx.co.kr/corpgeneral/corpList.do?method=download";
    for (const [type, body, calls] of [["application/vnd.ms-excel; charset=utf-8", table, 0], ["text/html; charset=utf-8", table, 1], ["application/vnd.ms-excel", "<html><body>x</body></html>", 1]] as const) {
      const { core, r } = await setup(page(RENDERED), { fetch: async () => new Response(body, { headers: { "content-type": type } }), lookup: publicLookup });
      const res = await readUrl(core, args(url), TEST_SESSION);
      expect(r.calls, type).toHaveLength(calls);
      if (calls === 0) expect(res.markdown).toContain("예시회사39");
      await core.close();
    }
  });

  it("a YouTube video is read from the server's page, with no browser unless one is asked for", async () => {
    const html = `<html><head><title>x</title></head><body><script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"a","title":"The talk","shortDescription":"About it"}};</script></body></html>`;
    const fetch: FetchLike = async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    const { core, r } = await setup(page(RENDERED), { fetch, lookup: publicLookup });
    const res = await readUrl(core, args("https://www.youtube.com/watch?v=a"), TEST_SESSION);
    expect(res).toMatchObject({ via: "direct", title: "The talk" });
    expect(res.markdown).toContain("## Description\n\nAbout it");
    expect(res.notes).toEqual([YOUTUBE_NOTE]);
    expect(r.calls).toHaveLength(0);
    // The whole page is no other content here: its menus and the player's words are all it adds.
    expect((await readUrl(core, args("https://www.youtube.com/watch?v=a", { mode: "full" }), TEST_SESSION)).markdown).toBe(res.markdown);
    expect(r.calls).toHaveLength(0);
    const shown = await readUrl(core, args("https://www.youtube.com/watch?v=a", { render: "always" }), TEST_SESSION);
    expect(shown.via).toBe("local");
    expect(shown.notes[0]).toBe(YOUTUBE_PLAIN);
    await core.close();
  });

  it("a YouTube search is read from the server's page too, and goes to a browser when it holds no list", async () => {
    const html = (data: string) => `<html><head><title>x</title></head><body><script>var ytInitialData = ${data};</script></body></html>`;
    for (const [data, via] of [['{"contents":[{"videoRenderer":{"videoId":"v1","title":{"simpleText":"Found"}}}]}', "direct"], ['{"contents":[]}', "local"]] as const) {
      const { core, r } = await setup(page(RENDERED), { fetch: async () => new Response(html(data), { headers: { "content-type": "text/html; charset=utf-8" } }), lookup: publicLookup });
      const res = await readUrl(core, args("https://www.youtube.com/results?search_query=x"), TEST_SESSION);
      expect(res.via).toBe(via);
      if (via === "direct") { expect(res.markdown).toContain("1. [Found](https://www.youtube.com/watch?v=v1)"); expect(res.notes[0]).toContain("the first 1 entries"); expect(r.calls).toHaveLength(0); }
      await core.close();
    }
  });

  it("ECONNRESET and a connect timeout go to the browser", async () => {
    const fetch = failingFetch({ "reset.example.test": "ECONNRESET", "slow.example.test": "UND_ERR_CONNECT_TIMEOUT" });
    const { core, r } = await setup(page(RENDERED), { fetch });
    const reset = await readUrl(core, args("http://reset.example.test/spa"), TEST_SESSION);
    expect(reset.via).toBe("local");
    expect(reset.steps[0]).toMatchObject({ step: "fetch", ok: false, detail: RESET_TEXT, code: "ECONNRESET" });
    const slow = await readUrl(core, args("http://slow.example.test/spa"), TEST_SESSION);
    expect(slow.via).toBe("local");
    expect(slow.steps[0]).toMatchObject({ step: "fetch", ok: false, code: "UND_ERR_CONNECT_TIMEOUT" });
    expect(r.calls).toHaveLength(2);
    // A site that never answered gets half the wait of one that did.
    expect(r.calls.map((c) => c.timeout_ms)).toEqual([RENDER_TIMEOUT_MS, NO_CONNECT_RENDER_MS]);
    await core.close();
  });

  it("a certificate error and ETIMEDOUT go to the browser", async () => {
    const fetch = failingFetch({ "expired.example.test": "CERT_HAS_EXPIRED", "tcp.example.test": "ETIMEDOUT" });
    const { core, r } = await setup(page(RENDERED), { fetch });
    const cert = await readUrl(core, args("https://expired.example.test/spa"), TEST_SESSION);
    expect(cert.via).toBe("local");
    expect(cert.steps[0]).toEqual({ step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: CERT_TEXT.expired, code: "CERT_HAS_EXPIRED" });
    const tcp = await readUrl(core, args("http://tcp.example.test/spa"), TEST_SESSION);
    expect(tcp.via).toBe("local");
    expect(tcp.steps[0]).toEqual({ step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: TCP_TIMEOUT_TEXT, code: "ETIMEDOUT" });
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("after a redirect, the hop that failed is judged and named: Host not found names it, a refused PC-side hop is final (P5)", async () => {
    const fetch = failingFetch({ "nx-hop.example.test": "ENOTFOUND", localhost: "ECONNREFUSED" });
    const { core, r } = await setup(notResolved, { fetch });
    const e = await failure(readUrl(core, args("http://start.example.test/to-nx"), TEST_SESSION));
    expect(e.message).toBe(hostNotFound("nx-hop.example.test"));
    expect(r.calls).toHaveLength(1);
    const refused = await failure(readUrl(core, args("http://pub.example.test/to-local"), TEST_SESSION));
    expect(refused.message).toBe("localhost: the connection was refused");
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a refused connection goes to the browser for a public host, not for a PC-side one (P5)", async () => {
    const fetch = failingFetch({ "refused.example.test": "ECONNREFUSED", localhost: "ECONNREFUSED" });
    const { core, r } = await setup(page(RENDERED), { fetch });
    expect((await readUrl(core, args("http://refused.example.test/spa"), TEST_SESSION)).via).toBe("local");
    const e = await failure(readUrl(core, args("http://localhost:3000/spa"), TEST_SESSION));
    expect(e.cause).toBe("unreachable");
    expect(e.message).toBe("localhost: the connection was refused");
    expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: e.message, code: "ECONNREFUSED" }]);
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a 400 HTML page goes to the browser; 404 and 410 do not", async () => {
    const { core, r } = await setup(page(RENDERED));
    for (const p of ["/bad-400", "/err-500"]) {
      const res = await readUrl(core, args(`http://e${p.slice(1)}.example.test${p}`), TEST_SESSION);
      expect(res.via).toBe("local");
      expect(res.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "upstream_error", detail: expect.stringMatching(/^(400|500): /) });
    }
    for (const [p, status] of [["/missing-404", 404], ["/gone-410", 410]] as const) {
      const e = await failure(readUrl(core, args(`http://e${p.slice(1)}.example.test${p}`), TEST_SESSION));
      expect(e).toMatchObject({ cause: "upstream_error", extra: { http_status: status } });
    }
    expect(r.calls).toHaveLength(2);
    // When the browser fails too, both causes are said.
    r.answer = () => { throw new SonbalError("unreachable", "the browser closed during the read"); };
    const both = await failure(readUrl(core, args("http://e2.example.test/bad-400"), TEST_SESSION));
    expect(both.message).toBe(BOTH_FAILED("the site answered 400: Bad Request", "local: the browser closed during the read"));
    expect(both.extra.http_status).toBe(400);
    await core.close();
  });

  it("429 and Retry-After 503 without bot wording are rate_limited and no renderer runs", async () => {
    const { core, r } = await setup(page(RENDERED));
    for (const p of ["/busy", "/down-503"]) {
      const e = await failure(readUrl(core, args(`http://r${p.slice(1)}.example.test${p}`), TEST_SESSION));
      expect(e.cause).toBe("rate_limited");
      expect(e.extra.retry_in_s).toBeGreaterThan(0);
    }
    expect(r.calls).toHaveLength(0);
    await core.close();
  });

  it("after a browser success following a network error or a 4xx, the next read starts direct (no browser-first mark)", async () => {
    const fetch = failingFetch({ "flaky.example.test": "ENOENT" });
    const { core } = await setup(page(RENDERED), { fetch });
    await readUrl(core, args("http://flaky.example.test/spa"), TEST_SESSION);
    await readUrl(core, args("http://flaky.example.test/spa", { fresh: true }), TEST_SESSION);
    expect(fetch.tries.filter((h) => h === "flaky.example.test")).toHaveLength(2);
    const before = count("/bad-400");
    const first = await readUrl(core, args("http://four.example.test/bad-400"), TEST_SESSION);
    const again = await readUrl(core, args("http://four.example.test/bad-400", { fresh: true }), TEST_SESSION);
    expect(count("/bad-400")).toBe(before + 2);
    expect([first.via, again.via]).toEqual(["local", "local"]);
    expect(again.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "upstream_error" });
    await core.close();
  });

  it("after a bot refusal and a browser success, the next read is browser-first", async () => {
    const { core } = await setup(page(RENDERED));
    await readUrl(core, args("http://bot.example.test/protected"), TEST_SESSION);
    const before = count("/protected");
    const again = await readUrl(core, args("http://bot.example.test/protected", { fresh: true }), TEST_SESSION);
    expect(count("/protected")).toBe(before);
    expect(again.steps[0]).toMatchObject({ step: "fetch", via: "direct", ok: false, cause: "skipped" });
    await core.close();
  });

  it("a name one browser cannot resolve: this network's other browsers are not asked, a plugin elsewhere is, and a direct read that only timed out is Host not found too", async () => {
    const fetch = failingFetch({ "nowhere.example.test": "UND_ERR_CONNECT_TIMEOUT", "filtered.example.test": "ENOTFOUND" });
    const pc = new FakeRenderer(notResolved, "extension"), own = new FakeRenderer(page(RENDERED), "local"), plugin = new FakeRenderer(() => { throw new SonbalError("unreachable", "HTTP 422"); }, "plugin:far");
    const core = await testCore({ fetch, renderers: [pc, own, plugin] });
    const e = await failure(readUrl(core, args("http://nowhere.example.test/x"), TEST_SESSION));
    expect(e.message).toBe(hostNotFound("nowhere.example.test"));
    expect(e.extra.next_steps).toEqual([expect.stringContaining("check its spelling")]);
    expect([pc.calls.length, own.calls.length, plugin.calls.length]).toEqual([1, 0, 1]);
    plugin.answer = page(RENDERED);
    expect((await readUrl(core, args("http://filtered.example.test/spa"), TEST_SESSION)).via).toBe("plugin:far");
    await core.close();
  });

  it("dns failure + browser ERR_NAME_NOT_RESOLVED → Host not found (host); dns failure + browser success → success", async () => {
    const fetch = failingFetch({ "nowhere.example.test": "ENOTFOUND", "filtered.example.test": "ENOENT" });
    const { core, r } = await setup(notResolved, { fetch });
    const e = await failure(readUrl(core, args("http://nowhere.example.test/x"), TEST_SESSION));
    expect(e.cause).toBe("unreachable");
    expect(e.message).toBe(hostNotFound("nowhere.example.test"));
    expect(e.extra.net).toEqual({ kind: "dns", code: "ENOTFOUND" });
    expect(e.extra.steps).toEqual([
      { step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: `nowhere.example.test: ${DNS_TEXT}`, code: "ENOTFOUND" },
      { step: "render", via: "local", ok: false, cause: "unreachable", detail: "the page did not load (net::ERR_NAME_NOT_RESOLVED)" },
    ]);
    // Another browser failure: the direct sentence with the render cause.
    r.answer = () => { throw new SonbalError("unreachable", "the browser closed during the read"); };
    const other = await failure(readUrl(core, args("http://nowhere.example.test/y"), TEST_SESSION));
    expect(other.message).toBe(BOTH_FAILED(`nowhere.example.test: ${DNS_TEXT}`, "local: the browser closed during the read"));
    r.answer = page(RENDERED);
    expect((await readUrl(core, args("http://filtered.example.test/spa"), TEST_SESSION)).via).toBe("local");
    await core.close();
  });

  it("render: never and via: direct keep failing at once", async () => {
    const fetch = failingFetch({ "gone.example.test": "ENOTFOUND" });
    const { core, r } = await setup(page(RENDERED), { fetch });
    for (const extra of [{ render: "never" as const }, { via: "direct" }]) {
      const e = await failure(readUrl(core, args("http://gone.example.test/spa", extra), TEST_SESSION));
      expect(e.message).toBe(`gone.example.test: ${DNS_TEXT}`);
      expect(e.extra.steps).toHaveLength(1);
      const bad = await failure(readUrl(core, args("http://eb.example.test/bad-400", extra), TEST_SESSION));
      expect(bad.message).toBe("the site answered 400: Bad Request");
    }
    expect(r.calls).toHaveLength(0);
    await core.close();
  });

  it("a redirect loop with no renderer keeps the rendering tail; an HTML error page and a network error fail with their own sentence", async () => {
    const core = await testCore({ fetch: failingFetch({ "nr.example.test": "ENOTFOUND" }) });
    const loop = await failure(readUrl(core, args("http://loop.example.test/cookie-loop"), TEST_SESSION));
    expect(loop.message).toMatch(/redirects.*; rendering failed \(no renderer is set up\)$/);
    const bad = await failure(readUrl(core, args("http://eb.example.test/bad-400"), TEST_SESSION));
    expect(bad.message).toBe("the site answered 400: Bad Request");
    expect((await failure(readUrl(core, args("http://nr.example.test/x"), TEST_SESSION))).message).toBe(`nr.example.test: ${DNS_TEXT}`);
    await core.close();
  });

  it("a failed fetch step carries the original code", async () => {
    const fetch = failingFetch({ "odd.example.test": "EPROTO" });
    const { core, r } = await setup(page(RENDERED), { fetch });
    const e = await failure(readUrl(core, args("http://odd.example.test/spa"), TEST_SESSION));
    expect(e.extra.steps).toEqual([expect.objectContaining({ step: "fetch", via: "direct", ok: false, cause: "unreachable", code: "EPROTO" })]);
    expect(r.calls).toHaveLength(0);
    await core.close();
  });
});

describe("readUrl with a renderer: empty and very short results (W2, W9)", () => {
  const BLANK = "<html><head><title>Blank</title></head><body><div></div></body></html>";
  const fails = (): never => { throw new SonbalError("unreachable", "the browser crashed"); };

  it("the server-HTML fallback with 0 characters after the renderers failed fails with NO_TEXT and the render causes; steps stay, nothing is cached", async () => {
    const { core, r } = await setup(fails);
    const e = await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(e.cause).toBe("upstream_error");
    expect(e.message).toBe(`${NO_TEXT} (likely: javascript only)`);
    expect(e.extra.steps).toContainEqual({ step: "render", via: "local", ok: false, cause: "unreachable", detail: "the browser crashed" });
    const before = count("/blank");
    await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(count("/blank")).toBe(before + 1);
    expect(r.calls).toHaveLength(2);
    await core.close();
  });

  it("a rendered page without text and images fails without the javascript cause; the browser's image count makes it a success", async () => {
    const { core } = await setup(page(BLANK));
    const e = await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION));
    expect(e.message).toBe(NO_TEXT);
    await core.close();

    const counted = await setup(page(BLANK, { meaningfulImages: 2 }));
    const r = await readUrl(counted.core, args(`${base}/blank`), TEST_SESSION);
    expect(r.via).toBe("local");
    expect(r.notes).toContain(IMAGES_NO_TEXT);
    await counted.core.close();

    // An older extension or PC sends no count: unknown, so the direct page's own count stands (none here).
    const zero = await setup(page(BLANK, { meaningfulImages: 0 }));
    expect((await failure(readUrl(zero.core, args(`${base}/blank`), TEST_SESSION))).message).toBe(NO_TEXT);
    await zero.core.close();
  });

  it("a direct page with a content image and a rendered page without text keeps the direct image, with the empty-render note", async () => {
    const { core } = await setup(page(BLANK));
    const r = await readUrl(core, args(`${base}/comic-thin`), TEST_SESSION);
    expect(r.via).toBe("direct");
    expect(r.notes).toContain(IMAGES_NO_TEXT);
    expect(r.notes).toContain(`rendering failed (local: ${EMPTY_RENDER}); this is the server HTML only`);
    expect(r.images).toEqual([`${base}/p.png`]);
    await core.close();
  });

  it("render: always on an article whose browser read is blank answers with the server text and the note, not NO_TEXT", async () => {
    const { core, r } = await setup(page(BLANK));
    const res = await readUrl(core, args(`${base}/rendered-article`, { render: "always" }), TEST_SESSION);
    expect(res.via).toBe("direct");
    expect(res.markdown).toContain(PARA.trim());
    expect(res.notes).toContain(`rendering failed (local: ${EMPTY_RENDER}); this is the server HTML only`);
    expect(r.calls).toHaveLength(1);
    await core.close();
  });

  it("a renderer that met the site's not-found page is believed: no server-HTML fallback, the not-found note", async () => {
    const { core } = await setup(page("<html><head><title>Page not found</title></head><body><p>Nothing here.</p></body></html>"));
    const e = await failure(readUrl(core, args(`${base}/rendered-article`, { render: "always" }), TEST_SESSION));
    expect(e.message).toBe(NOT_FOUND_NOTE);
    expect(e.extra.next_steps?.[0]).toBe(NOT_FOUND_ADVICE);
    expect(e.extra.next_steps?.at(-1)).toBe(NOT_FOUND_KEEP);
    await core.close();
  });

  it("a soft 404 read with render: always whose browser page is empty fails as not found, not as an empty page", async () => {
    const { core } = await setup(page(BLANK));
    const e = await failure(readUrl(core, args("http://moved.example.test/Error/NotFound", { render: "always" }), TEST_SESSION));
    expect(e.message).toBe(NOT_FOUND_NOTE);
    await core.close();
  });

  it("a frameset the browser read and found empty names the frameset", async () => {
    const { core } = await setup(page('<html><frameset cols="*"><frame src="/x"></frameset></html>'));
    expect((await failure(readUrl(core, args(`${base}/blank`), TEST_SESSION))).message).toBe(`${NO_TEXT} (likely: frameset)`);
    await core.close();
  });
});

describe("readUrl: whether the user's own browser may pass a warning (warning_pass)", () => {
  /** A renderer with its own id that records each request; `answer` gives its result. */
  class IdRenderer implements Renderer {
    readonly calls: RenderRequest[] = [];
    constructor(readonly id: string, readonly label: string, public answer: (req: RenderRequest) => RenderResult | Promise<RenderResult>, private readonly up = true) {}
    available(): boolean { return this.up; }
    async render(req: RenderRequest): Promise<RenderResult> { this.calls.push(req); return this.answer(req); }
  }
  /** The user's own browser, as the extension answers: a skipped pass fails (not final) with the HTTPS-First text. */
  const extension = () => new IdRenderer("extension", "your Chrome", (req) => {
    if (req.warningPass === "skip") throw new SonbalError("upstream_error", "Chrome's HTTPS-First mode warned about this http site; it was not passed (left to the dedicated window (the site is not a signed-in one))");
    return page(RENDERED)(req);
  });
  const dedicated = (up = true) => new IdRenderer("local", "this computer's browser", page(RENDERED), up);

  it("a site that is not signed in, with the dedicated window there: the extension is told to skip, and the window reads it", async () => {
    const ext = extension();
    const local = dedicated();
    const core = await testCore({ fetch: siteFetch, renderers: [ext, local] });
    const res = await readUrl(core, args("http://plain.example.test/rendered-article", { render: "always" }), TEST_SESSION);
    expect(ext.calls.map((c) => c.warningPass)).toEqual(["skip"]);
    expect(local.calls).toHaveLength(1);
    expect(local.calls[0]!.warningPass).toBeUndefined();   // only the user's own browser is told
    expect(res).toMatchObject({ via: "local" });
    await core.close();
  });

  it("a signed-in site (a recorded login host): the extension may pass", async () => {
    const ext = extension();
    const core = await testCore({ fetch: siteFetch, renderers: [ext, dedicated()] });
    await core.loginHosts.add(["club.example.test"], "local");
    const res = await readUrl(core, args("http://club.example.test/rendered-article", { render: "always" }), TEST_SESSION);
    expect(ext.calls.map((c) => c.warningPass)).toEqual(["allow"]);
    expect(res).toMatchObject({ via: "extension" });
    await core.close();
  });

  it("no dedicated window after it (none in the list, or none available): the extension may pass", async () => {
    for (const renderers of [() => [extension()], () => [extension(), dedicated(false)]]) {
      const list = renderers();
      const core = await testCore({ fetch: siteFetch, renderers: list });
      const res = await readUrl(core, args("http://plain.example.test/rendered-article", { render: "always" }), TEST_SESSION);
      expect((list[0] as IdRenderer).calls.map((c) => c.warningPass)).toEqual(["allow"]);
      expect(res).toMatchObject({ via: "extension" });
      await core.close();
    }
  });

  it("warningPassFor: signed in, or no available dedicated window after it", () => {
    expect(warningPassFor(false, [dedicated()])).toBe("skip");
    expect(warningPassFor(true, [dedicated()])).toBe("allow");
    expect(warningPassFor(false, [])).toBe("allow");
    expect(warningPassFor(false, [dedicated(false)])).toBe("allow");
    expect(warningPassFor(false, [new IdRenderer("pc", "a PC", page(RENDERED))])).toBe("allow");
  });
});
