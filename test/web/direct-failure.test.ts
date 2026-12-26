// Where a failed direct read goes (W6 spec 2.4): the browser, a bot refusal's browser-first route, or the final answer.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SonbalError, type FailureExtra } from "../../src/core/types.js";
import { BOTH_FAILED, htmlPageSummary, botRefusal, errorText, routeOfError, routeOfStatus, stepCode } from "../../src/web/direct-failure.js";
import type { RawResponse } from "../../src/web/fetch.js";

const net = (kind: NonNullable<FailureExtra["net"]>["kind"], code: string, extra: FailureExtra = {}): SonbalError =>
  new SonbalError("unreachable", `failed (${code})`, { net: { kind, code }, ...extra });

const raw = (status: number, contentType: string, body: string, extra: Partial<RawResponse> = {}): RawResponse => ({
  finalUrl: "https://site.example.com/a", status, contentType, contentTypeHeader: contentType, bytes: new TextEncoder().encode(body),
  redirects: [], elapsedMs: 1, ...extra,
});
const HTML = "text/html";
const BOT = "<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>";

describe("routeOfError", () => {
  const PUBLIC = "https://site.example.com/a";
  it.each([
    ["dns ENOTFOUND", net("dns", "ENOTFOUND"), PUBLIC, "browser"],
    ["dns ENOENT", net("dns", "ENOENT"), PUBLIC, "browser"],
    ["dns EAI_AGAIN", net("dns", "EAI_AGAIN"), PUBLIC, "browser"],
    ["reset", net("reset", "ECONNRESET"), PUBLIC, "browser"],
    ["connect timeout", net("connect_timeout", "UND_ERR_CONNECT_TIMEOUT"), PUBLIC, "browser"],
    ["TCP timeout (ETIMEDOUT)", net("connect_timeout", "ETIMEDOUT"), PUBLIC, "browser"],
    ["certificate", new SonbalError("unreachable", "x", { net: { kind: "cert", code: "CERT_HAS_EXPIRED", cert: "expired" } }), PUBLIC, "browser"],
    ["refused on a public address", net("refused", "ECONNREFUSED"), PUBLIC, "browser"],
    ["refused on loopback", net("refused", "ECONNREFUSED"), "http://127.0.0.1:8080/", "final"],
    ["refused on localhost", net("refused", "ECONNREFUSED"), "http://localhost:3000/x", "final"],
    ["the whole-response timeout", net("timeout", "TIMEOUT"), PUBLIC, "final"],
    ["no answer at all in that time", net("timeout", "NO_ANSWER"), PUBLIC, "browser"],
    ["no answer from this computer", net("timeout", "NO_ANSWER"), "http://127.0.0.1:8080/", "final"],
    ["another network error", net("other", "EPROTO"), PUBLIC, "final"],
    ["a redirect loop", new SonbalError("unreachable", "Stopped after 10 redirects", { redirect_loop: true }), PUBLIC, "browser"],
    ["blocked by policy", new SonbalError("blocked_by_policy", "private address", {}), PUBLIC, "final"],
    ["the size cap", new SonbalError("bad_request", "the answer is larger than the limit", { setting: "web.max_bytes" }), PUBLIC, "final"],
  ] as const)("%s", (_name, e, url, route) => {
    expect(routeOfError(e, url)).toBe(route);
  });
});

describe("routeOfStatus", () => {
  it.each([
    ["400 HTML", raw(400, HTML, "<html><body><h1>Bad Request</h1></body></html>"), "browser"],
    ["500 HTML", raw(500, HTML, "<html><body><h1>Internal Server Error</h1></body></html>"), "browser"],
    ["502 with no body", raw(502, "application/octet-stream", ""), "browser"],
    ["500 XHTML", raw(500, "application/xhtml+xml", "<html><body>oops</body></html>"), "browser"],
    ["404 HTML", raw(404, HTML, "<html><body>Not found</body></html>"), "final"],
    ["410", raw(410, HTML, "<html><body>Gone</body></html>"), "final"],
    ["429 without bot wording", raw(429, "text/plain", "Too many requests", { retryInS: 30 }), "final"],
    ["503 with Retry-After", raw(503, HTML, "<html><body>Down for maintenance</body></html>", { retryInS: 120 }), "final"],
    ["400 JSON", raw(400, "application/json", '{"error":"bad"}'), "final"],
    ["500 XML", raw(500, "application/xml", "<error/>"), "final"],
    ["a long plain-text 403", raw(403, "text/plain", `forbidden: ${"x".repeat(2000)}`), "final"],
    ["403 bot page", raw(403, HTML, BOT), "bot"],
    ["500 bot-check page", raw(500, HTML, BOT), "bot"],
    ["a bare plain-text 403", raw(403, "text/plain", "403"), "bot"],
  ] as const)("%s", (_name, r, route) => {
    expect(routeOfStatus(r)).toBe(route);
  });

  it("botRefusal is the bot route's test", () => {
    expect(botRefusal(raw(403, HTML, BOT))).toBe(true);
    expect(botRefusal(raw(400, HTML, "<html><body>Bad Request</body></html>"))).toBe(false);
  });
});

it("BOTH_FAILED names both causes", () => {
  expect(BOTH_FAILED("a: the name did not resolve", "local: x")).toBe("a: the name did not resolve; rendering failed (local: x)");
});

describe("stepCode", () => {
  it.each([
    ["a network error keeps its own code", net("dns", "ENOENT"), false, "ENOENT"],
    ["a redirect loop", new SonbalError("unreachable", "Stopped after 10 redirects", { redirect_loop: true }), false, "REDIRECT_LOOP"],
    ["a policy block", new SonbalError("blocked_by_policy", "private address", { setting: "network.private_addresses" }), false, "BLOCKED_BY_POLICY"],
    ["the size cap", new SonbalError("bad_request", "the answer is larger than the limit", { setting: "web.max_bytes" }), false, "TOO_LARGE"],
    ["a malformed PC answer", new SonbalError("upstream_error", "the PC sent a malformed fetch result (status)"), true, "BAD_PC_ANSWER"],
    ["anything else: its cause", new SonbalError("bad_request", "refused redirect"), false, "BAD_REQUEST"],
  ] as const)("%s", (_name, e, badPc, code) => {
    expect(stepCode(e, badPc)).toBe(code);
  });
});

// Task 11 (W6 2.5): bot wording is judged before the site's request to wait; the Cloudflare-style "Attention Required" page.
const anon = (name: string): string => readFileSync(new URL(`../fixtures/web/anon/${name}`, import.meta.url), "utf8");
const bytesOf = (s: string, bom = false): Uint8Array => new Uint8Array([...(bom ? [0xef, 0xbb, 0xbf] : []), ...new TextEncoder().encode(s)]);

describe("bot checks are judged before rate limits", () => {
  it("a 429 Vercel-checkpoint-like page is a bot refusal (browser), not rate_limited", () => {
    const r = raw(429, HTML, anon("checkpoint-429.html"), { retryInS: 60 });
    expect(botRefusal(r)).toBe(true);
    expect(routeOfStatus(r)).toBe("bot");
  });
  it.each(["We're verifying your browser", "We’re verifying your browser"])("%s", (phrase) => {
    expect(routeOfStatus(raw(403, HTML, `<html><body><p>${phrase}</p></body></html>`))).toBe("bot");
  });
  it("Please enable cookies counts only in the title or a short page", () => {
    expect(botRefusal(raw(200, HTML, anon("cookie-notice-short.html")))).toBe(true);
    expect(botRefusal(raw(200, HTML, "<html><head><title>Please enable cookies</title></head><body>" + "<p>text of an ordinary page</p>".repeat(100) + "</body></html>"))).toBe(true);
  });
  it("an article that quotes 'please enable cookies' in a long text is not a bot check", () => {
    expect(botRefusal(raw(200, HTML, anon("article-cookie-quote.html")))).toBe(false);
  });
  it("429 with a plain 'Too Many Requests' body stays rate_limited", () => {
    expect(routeOfStatus(raw(429, "text/plain", "Too Many Requests", { retryInS: 30 }))).toBe("final");
    expect(routeOfStatus(raw(429, HTML, "<html><body><h1>Too Many Requests</h1></body></html>", { retryInS: 30 }))).toBe("final");
  });
});

describe("the Cloudflare-style Attention Required 403 reaches the browser", () => {
  const page = anon("edge-attention-required.html");
  // a page whose only sign is a title far from the start of the text
  const lateTitle = `<html><body><p>${"Welcome to the site, nothing unusual is on this page. ".repeat(8)}</p><svg><title>Attention Required! | Edge Shield</title></svg></body></html>`;
  it.each([
    ["(a) text/html", raw(403, HTML, page)],
    ["(b) no Content-Type", { ...raw(403, "application/octet-stream", page), contentTypeHeader: "" }],
    ["(c) application/octet-stream", raw(403, "application/octet-stream", page)],
    ["(d) the phrase only in the title, past 200 characters of text", { ...raw(200, HTML, lateTitle) }],
    ["(e) a UTF-8 BOM", { ...raw(403, HTML, ""), bytes: bytesOf(page, true) }],
  ] as const)("%s", (_n, r) => {
    expect(routeOfStatus(r)).toBe("bot");
  });
  it("a binary answer with no page text is not a bot refusal", () => {
    expect(botRefusal({ ...raw(403, "application/octet-stream", ""), bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3]) })).toBe(false);
  });
});

describe("Task 11 fix round 1", () => {
  const page = anon("edge-attention-required.html");
  it("a binary body at an .html address is not a page (octet-stream or no header)", () => {
    const bin = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3, 4]);
    for (const header of ["application/octet-stream", ""]) {
      const r = { ...raw(403, "application/octet-stream", ""), contentTypeHeader: header, bytes: bin, finalUrl: "https://site.example.com/report.html" };
      expect(botRefusal(r)).toBe(false);
    }
  });
  const long = (phrase: string): string =>
    "<html><head><title>Field notes</title></head><body><p>" + phrase + "</p>" + "<p>An invented paragraph of ordinary article prose, long enough to matter.</p>".repeat(120) + "</body></html>";
  it.each(["Attention required", "We're verifying your browser"])("a long article quoting %s near the top is not a bot refusal", (phrase) => {
    const body = long(phrase);
    expect(botRefusal(raw(404, HTML, body))).toBe(false);
    expect(routeOfStatus(raw(404, HTML, body))).toBe("final");
    expect(botRefusal(raw(500, HTML, body))).toBe(false);
    const r429 = raw(429, HTML, body, { retryInS: 30 });
    expect(botRefusal(r429)).toBe(false);
    expect(routeOfStatus(r429)).toBe("final");
  });
  it.each([
    ["(b) no Content-Type", { ...raw(500, "application/octet-stream", page), contentTypeHeader: "" }],
    ["(c) application/octet-stream", raw(500, "application/octet-stream", page)],
    ["(e) a UTF-8 BOM", { ...raw(500, HTML, ""), bytes: bytesOf(page, true) }],
    ["(b) at 429", { ...raw(429, "application/octet-stream", page, { retryInS: 30 }), contentTypeHeader: "" }],
    ["(c) at 429", raw(429, "application/octet-stream", page, { retryInS: 30 })],
    ["(e) at 429", { ...raw(429, HTML, "", { retryInS: 30 }), bytes: bytesOf(page, true) }],
  ] as const)("%s without a blocking status is judged by its wording", (_n, r) => {
    expect(routeOfStatus(r)).toBe("bot");
  });
});

describe("errorText", () => {
  it("leaves out a script, style or comment the 16 KB head cut before its end (its code is not the page's text)", () => {
    const code = `var a = "${"x".repeat(20_000)}";`;
    expect(errorText(raw(500, HTML, `<html><body><h1>Server error</h1><script>${code}</script><p>later</p></body></html>`))).toBe("Server error");
    expect(errorText(raw(500, HTML, `<html><body><h1>Server error</h1><style>.a{color:red}${" ".repeat(20_000)}</style></body></html>`))).toBe("Server error");
    expect(errorText(raw(500, HTML, `<html><body><h1>Server error</h1><!-- ${"c".repeat(20_000)} --></body></html>`))).toBe("Server error");
    // A closed script before the text still goes, and the text after it stays.
    expect(errorText(raw(500, HTML, "<html><body><script>var b = 1;</script><h1>Server error</h1></body></html>"))).toBe("Server error");
  });

  it("says what the page says, not its menu or the code of a picture the head cut (Apple's 404)", () => {
    const menu = `<nav><a href="/store">Store</a><svg><path d="m1 1"/></svg></nav>`;
    expect(errorText(raw(404, HTML, `<html><head><title>Page Not Found - Shop</title></head><body>${menu}<main><h1>The page can't be found.</h1></main><footer>Company</footer></body></html>`)))
      .toBe("Page Not Found - Shop The page can't be found.");
    expect(errorText(raw(404, HTML, `<html><head><title>Page Not Found</title></head><body><p>Gone</p><svg><path d="${"m1 1".repeat(9_000)}"/></svg></body></html>`))).toBe("Page Not Found Gone");
    expect(errorText(raw(404, HTML, `<html><body><header><h1>Not here</h1></header></body></html>`))).toBe("Not here");
  });

  it("a custom element whose name starts like one of those (<template-card>, <style-x>, <script-loader>) keeps its text and what follows", () => {
    expect(errorText(raw(500, HTML, "<html><body><template-card><h1>Server error</h1></template-card><p>Try later</p></body></html>"))).toBe("Server error Try later");
    expect(errorText(raw(500, HTML, "<html><body><style-x>Down for maintenance</style-x></body></html>"))).toBe("Down for maintenance");
    expect(errorText(raw(500, HTML, `<html><body><script-loader></script-loader><h1>Server error</h1>${" ".repeat(20_000)}</body></html>`))).toBe("Server error");
    expect(errorText(raw(500, HTML, "<html><body><script/><h1>Server error</h1></body></html>"))).toBe("");   // <script/> still opens a script
  });
});

it("an error page's words come without character references, numbered ones too", () => {
  expect(htmlPageSummary("<html><head><title>없는 페이지 &#8211; 센터 &hellip;</title></head><body>A &amp; B&nbsp;&#x27;C&#x27; &amp;lt;</body></html>", "text/html"))
    .toEqual({ page_title: "없는 페이지 – 센터 …", page_text: "A & B 'C' &lt;" });
});

it("a server whose encryption this process refuses (an old way to agree on it, a weak key) goes to the browser, which speaks to it", () => {
  for (const code of ["ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]) expect(routeOfError(net("other", code), "https://site.example.com/")).toBe("browser");
  expect(routeOfError(net("other", "SOMETHING"), "https://site.example.com/")).toBe("final");
});
