// Which answers are a site's block of this network (ruling R2, fix round 1): the explicit wording, judged where a block
// notice says it and not where an ordinary answer only mentions it (a search echo, a security log, a help page).
import { describe, expect, it } from "vitest";
import { networkBlockMatch } from "../../src/web/bot-check.js";
import { networkBlockQuote } from "../../src/web/direct-failure.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const answer = (status: number, type: string, body: string, finalUrl = "https://example.com/x") =>
  ({ status, bytes: enc(body), contentType: type.split(";")[0]!, contentTypeHeader: type, finalUrl });

describe("ordinary answers that mention the wording are not blocks", () => {
  it.each([
    ["a search API echoing its query (200 JSON)", answer(200, "application/json", '{"query":"suspected scraping","total":0,"results":[]}'), undefined],
    ["a short raw text file served as it is (200 text)", answer(200, "text/plain; charset=utf-8", "Your IP has been temporarily blocked."), undefined],
    ["a security event log (200 JSON)", answer(200, "application/json", '{"events":[{"ip":"203.0.113.7","rule":"suspected scraping","action":"challenge"}]}'), undefined],
    ["a short help page (200 HTML)", answer(200, "text/html", "<html><head><title>Help</title></head><body><h1>What to do if your IP has been blocked</h1><p>Contact support.</p></body></html>"), undefined],
    ["an issue whose title is the wording (200 JSON, long body)", answer(200, "application/json", `{"number":123,"title":"This IP address is blocked due to suspected web scraping on sync","body":"${"x".repeat(3000)}"}`, "https://api.example.com/repos/o/r/issues/123"), undefined],
    ["an issue whose title is the wording (200 JSON, short)", answer(200, "application/json", '{"number":123,"title":"This IP address is blocked due to suspected web scraping on sync"}'), undefined],
    ["a repository whose description is the wording (200 JSON)", answer(200, "application/json", '{"name":"ipwatch","description":"Your IP has been banned? Get notified","stars":5}', "https://api.example.com/repos/o/ipwatch"), undefined],
    ["a 200 JSON message in a large answer", answer(200, "application/json", `{"message":"This IP address is blocked.","items":"${"x".repeat(2000)}"}`), undefined],
    ["a 400 echoing a parameter", answer(400, "application/json", '{"error":"invalid value for q: too many requests from this ip"}', "https://example.com/search?q=too%20many%20requests%20from%20this%20ip"),
      "https://example.com/search?q=too%20many%20requests%20from%20this%20ip"],
  ])("%s", (_n, a, requestUrl) => {
    expect(networkBlockQuote(a, requestUrl)).toBeUndefined();
  });

  it("a 2xx page's wording counts only in its first 300 characters", () => {
    const late = `<html><body><p>${"Welcome to the shop. ".repeat(20)}</p><p>This IP address is blocked.</p></body></html>`;
    expect(networkBlockQuote(answer(200, "text/html", late))).toBeUndefined();
    expect(networkBlockQuote(answer(403, "text/html", late))).toBeDefined();   // an error answer: its first 2500 characters
  });
});

describe("block answers still are", () => {
  const JSON_BLOCK = '{"message":"This IP address is blocked due to suspected web scraping activity and has been reported. Reference: 0.5e6f7a8b.1700000000.1a2b3c4d"}';
  it.each([
    ["a JSON 403 with message", answer(403, "application/json", JSON_BLOCK)],
    ["the same JSON with 200", answer(200, "application/json", JSON_BLOCK)],
    ["a JSON error object's message", answer(403, "application/json", '{"error":{"code":1015,"message":"Your IP has been banned."}}')],
    ["a JSON detail", answer(429, "application/json", '{"detail":"Too many requests from this IP"}')],
    ["a plain-text 403", answer(403, "text/plain", "Your IP has been temporarily blocked.")],
    ["a plain-text 503", answer(503, "text/plain", "Your IP has been temporarily blocked.")],
    ["a short HTML block page with 200", answer(200, "text/html", `<html><body><p>${JSON_BLOCK}</p></body></html>`)],
    ["a 403 HTML block page", answer(403, "text/html", "<html><head><title>Blocked</title></head><body><h1>Access blocked</h1><p>This IP has been blocked due to automated traffic.</p></body></html>")],
    ["a 403 block page with nav text that has 'Why' before its heading", answer(403, "text/html", "<html><body><nav>Home About Why us Contact</nav><h1>Your IP address has been blocked</h1></body></html>", "https://shop.example.com/x")],
    ["a 403 JSON title (error answers keep the field list)", answer(403, "application/json", '{"title":"Your IP has been banned"}')],
    ["a 200 JSON reason", answer(200, "application/json", '{"reason":"Too many requests from this IP"}')],
  ])("%s", (_n, a) => {
    expect(networkBlockQuote(a)).toBeDefined();
  });
});

describe("networkBlockMatch", () => {
  it("ignores a match whose words are in the request address (an echo)", () => {
    expect(networkBlockMatch("too many requests from this ip", { echo: "https://example.com/?q=too+many+requests+from+this+ip" })).toBeUndefined();
    expect(networkBlockMatch("Too many requests from this IP", { echo: "https://example.com/items" })).toBe("Too many requests from this IP");
  });

  it.each([
    "If your IP has been blocked, contact us.",
    "Learn whether your IP was blocked.",
    "Why your IP is blocked and what to do.",
    "How to tell your IP has been banned",
    "What to do when your IP has been blocked",
    "차단된 경우 your IP has been blocked",
  ])("ignores question framing: %s", (text) => {
    expect(networkBlockMatch(text)).toBeUndefined();
  });

  it("framing counts only within 40 characters before the match, and a colon or semicolon starts a new sentence", () => {
    expect(networkBlockMatch("Why choose our network for your business and your family today Your IP has been blocked")).toBe("Your IP has been blocked");
    expect(networkBlockMatch("왜 우리 회사를 골라야 하는지 알아보세요 지금 바로 확인하시고 문의하십시오 Your IP has been blocked")).toBe("Your IP has been blocked");
    expect(networkBlockMatch("Why: your IP has been blocked")).toBe("your IP has been blocked");
    expect(networkBlockMatch("If you need help; your IP has been blocked")).toBe("your IP has been blocked");
    expect(networkBlockMatch("If your IP has been blocked")).toBeUndefined();
  });

  it("a question in an earlier sentence does not hide a later block notice", () => {
    expect(networkBlockMatch("Why am I seeing this? Your IP has been blocked.")).toBe("Your IP has been blocked");
  });
});
