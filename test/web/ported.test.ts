// Markdown MCP's test matrix (tools/test-matrix.mjs), ported: the items that need no real site, as tool-level tests of
// read_url and read_image on a loopback fake site. Each test is named after its Markdown MCP id. Items that differ on
// purpose say how in their name (V-items: refused under network.private_addresses: deny instead of always; L4: limits
// are clamped and an offset past the end gives the last part instead of an error).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { globalFetch } from "../../src/core/http.js";
import type { LookupFn } from "../../src/core/netaddr.js";
import type { FetchLike } from "../../src/core/types.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { connect, text, type Connected } from "../helpers/mcp.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3]);
const PARA = "A paragraph of the ported test article, long enough that the reader keeps it as the main text of the page. ";
const page = (title: string, body: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1>${body}</article></body></html>`;
const ARTICLE = page("Article", `${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}
<p>See <a href="/next">the next page</a>, <a href="../up/other.html">another</a> and <a href="https://example.com/x">an outside one</a>.</p>
<p><img src="/img/pic.png" alt="pic"></p>`);
const KOREAN = page("대한민국", Array.from({ length: 8 }, (_, i) => `<p>대한민국은 동아시아의 한반도 남부에 있는 나라이다. ${PARA}${i}</p>`).join(""));
const SPA = '<html><head><title>App</title></head><body><div id="root"></div><img src="/logo.png" width="320" height="200"><noscript>You need to enable JavaScript to run this app.</noscript><script>render()</script></body></html>';
/** About 300,000 characters of plain text in paragraphs. */
const LONG = Array.from({ length: 3000 }, (_, i) => `Paragraph ${i}. ${"word ".repeat(18)}`).join("\n\n");
/** About 3.2 million characters: over the 3,000,000-character result cap. */
const HUGE = ("x".repeat(99) + "\n").repeat(32_000);

const hits: string[] = [];
type Handler = (q: IncomingMessage, s: ServerResponse) => void;
const send = (status: number, headers: Record<string, string>, body: string | Uint8Array): Handler => (_q, s) => { s.writeHead(status, headers); s.end(body); };
const html = (body: string): Handler => send(200, { "content-type": "text/html; charset=utf-8" }, body);
const routes: Record<string, Handler> = {
  "/secret": send(200, { "content-type": "text/plain" }, "secret on the private network"),
  "/article": html(ARTICLE),
  "/up/deep/article": html(ARTICLE),
  "/repos/sonbal": send(200, { "content-type": "application/json; charset=utf-8" }, '{"name":"sonbal","topics":["mcp","web"],"stars":3}'),
  "/rfc.txt": send(200, { "content-type": "text/plain; charset=utf-8" }, "RFC 9110\r\n\r\nHTTP Semantics\r\n\r\n\r\n\r\nAbstract text.\r\n"),
  "/img/pic.png": send(200, { "content-type": "image/png" }, PNG),
  "/plain-http": send(301, { location: "https://secure.example.test/landing" }, ""),
  "/landing": html(ARTICLE),
  ["/wiki/" + encodeURIComponent("대한민국")]: html(KOREAN),
  "/spa": html(SPA),
  "/long.txt": send(200, { "content-type": "text/plain; charset=utf-8" }, LONG),
  "/short": html(page("Short", `<p>${PARA}</p>`.repeat(7))),
  "/huge.txt": send(200, { "content-type": "text/plain" }, HUGE),
};
const server = createServer((q, s) => {
  const path = new URL(q.url!, "http://x").pathname;
  hits.push(path);
  (routes[path] ?? send(404, {}, ""))(q, s);
});
let port = 0;
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});
afterAll(() => { server.close(); });
const count = (path: string) => hits.filter((h) => h === path).length;

/**
 * Every address is sent to the fake site, whatever its host, scheme or port: a request that should have been refused
 * shows up there (as a hit) instead of failing quietly on a network that does not exist.
 */
const anyToSite: FetchLike = (url, init) => {
  const u = new URL(url);
  u.protocol = "http:"; u.hostname = "127.0.0.1"; u.port = String(port);
  return globalFetch(u.toString(), init);
};
/** localhost and names ending in -loop.example.test resolve to loopback; every other name to a public address. */
const lookup: LookupFn = async (host) => [{ address: host === "localhost" || host.endsWith("-loop.example.test") ? "127.0.0.1" : "203.0.113.7", family: 4 }];

const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=x", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=a", approvalUrl: () => "http://127.0.0.1:7662/?t=p" };
const clock = fakeClock();
async function tc(o: { deny?: boolean } = {}): Promise<Connected> {
  let me: Connected | undefined;
  const c = await connect({
    core: { fetch: anyToSite, lookup, clock, ...(o.deny ? { config: "network:\n  private_addresses: deny\n" } : {}) },
    register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session] }),
  });
  me = c;
  return c;
}
const parse = (r: CallToolResult) => JSON.parse(text(r));
const imagesOf = (r: CallToolResult) => r.content.filter((b) => b.type === "image") as Array<{ type: "image"; data: string; mimeType: string }>;
let local: Connected;
let deny: Connected;
beforeAll(async () => { local = await tc(); deny = await tc({ deny: true }); });

describe("safety: private addresses under network.private_addresses: deny", () => {
  const refused = async (tool: string, url: string): Promise<void> => {
    const before = count("/secret");
    const e = parse(await deny.call(tool, { url }));
    expect(e).toMatchObject({ ok: false, cause: "blocked_by_policy", setting: "network.private_addresses" });
    expect(e.error).toContain("is a private or local address and network.private_addresses is deny");
    expect(e.steps).toEqual([expect.objectContaining({ step: "fetch", via: "direct", ok: false, cause: "blocked_by_policy", code: "BLOCKED_BY_POLICY" })]);
    expect(e.next_steps.length).toBeGreaterThan(0);
    expect(count("/secret")).toBe(before);   // never sent
  };

  it("a public name is read (the control for the refusals below)", async () => {
    const e = parse(await deny.call("read_url", { url: "http://public.example.test/article" }));
    expect(e).toMatchObject({ ok: true, format: "html", title: "Article" });
  });
  it("V7 IP literal (deny)", () => refused("read_url", "http://10.20.30.40:8080/secret"));
  it("V8 localhost (deny)", () => refused("read_url", "http://localhost:8080/secret"));
  it("V9 name that resolves to loopback (deny)", () => refused("read_url", "http://nas-loop.example.test/secret"));
  it("V12 decimal IP (deny)", async () => {
    await refused("read_url", "http://2130706433/secret");   // 127.0.0.1 written as one number
    await refused("read_url", "http://0x7f.1/secret");
  });
  it("V13 IPv6 literal (deny)", async () => {
    await refused("read_url", "http://[::1]/secret");
    await refused("read_url", "http://[::ffff:127.0.0.1]/secret");
  });
  it("V14 read_image on a private address (deny)", () => refused("read_image", "http://img-loop.example.test/secret"));
});

describe("validation", () => {
  const badRequest = async (args: Record<string, unknown>, error: RegExp): Promise<void> => {
    const e = parse(await local.call("read_url", args));
    expect(e).toMatchObject({ ok: false, cause: "bad_request" });
    expect(e.next_steps?.length ?? 0).toBeGreaterThan(0);
    expect(e.error).toMatch(error);
  };
  it("V1 missing url", () => badRequest({}, /url/));
  it("V2 bad render", () => badRequest({ url: `${base}/article`, render: "x" }, /render/));
  it("V3 ftp scheme", () => badRequest({ url: "ftp://example.com/a" }, /only http and https addresses are read \(this one is ftp\)/));
  it("V4 not a URL", () => badRequest({ url: "hello world" }, /not a valid address: hello world/));
  it("V5 max_images 0", () => badRequest({ url: `${base}/article`, images: "attach", max_images: 0 }, /max_images must be a whole number from 1 to 5/));
  it("V6 bad via", async () => {
    await badRequest({ url: `${base}/article`, via: "x" }, /via must be one of auto, direct/);
    await badRequest({ url: `${base}/article`, via: "pc" }, /via "pc" renders on a PC attached to a hub/);
    await badRequest({ url: `${base}/article`, via: "server" }, /via "server" reads in a hub's own browser/);
  });
  it("nothing is fetched for a refused call", async () => {
    const before = count("/article");
    await local.call("read_url", { url: `${base}/article`, via: "x" });
    await local.call("read_url", { url: `${base}/article`, images: "attach", max_images: 0 });
    expect(count("/article")).toBe(before);
  });
});

describe("features", () => {
  it("F8 JSON endpoint", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/repos/sonbal` }));
    expect(e).toMatchObject({ ok: true, format: "json" });
    expect(e.data).toBe('```json\n{\n  "name": "sonbal",\n  "topics": [\n    "mcp",\n    "web"\n  ],\n  "stars": 3\n}\n```');
  });

  it("F9 plain text", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/rfc.txt` }));
    expect(e).toMatchObject({ ok: true, format: "text", data: "RFC 9110\n\nHTTP Semantics\n\nAbstract text.\n" });
  });

  it("F10 image via read_url", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/img/pic.png` }));
    expect(e).toMatchObject({ ok: true, format: "image", data: `![image](${base}/img/pic.png)` });
  });

  it("F11 read_image png", async () => {
    const r = await local.call("read_image", { url: `${base}/img/pic.png` });
    expect(parse(r)).toMatchObject({ ok: true, data: `image/png, ${PNG.length} bytes` });
    expect(imagesOf(r)).toEqual([{ type: "image", mimeType: "image/png", data: PNG.toString("base64") }]);
  });

  it("F12 read_image on HTML", async () => {
    const r = await local.call("read_image", { url: `${base}/article` });
    expect(imagesOf(r)).toEqual([]);
    expect(parse(r)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/^not an image this takes .*: the answer is html \(text\/html, /) });
  });

  it("F13 http→https redirect", async () => {
    const e = parse(await local.call("read_url", { url: "http://plain.example.test/plain-http" }));
    expect(e).toMatchObject({ ok: true, final_url: "https://secure.example.test/landing", title: "Article" });
    expect(e.steps[0]).toMatchObject({ step: "fetch", ok: true, detail: expect.stringContaining("1 redirect") });
  });

  it("F14 Korean URL", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/wiki/대한민국` }));
    expect(e).toMatchObject({ ok: true, title: "대한민국", final_url: `${base}/wiki/${encodeURIComponent("대한민국")}` });
    expect(e.data).toContain("대한민국은 동아시아의 한반도 남부에 있는 나라이다.");
  });

  it("F15 render=never on a JavaScript page", async () => {
    const never = parse(await local.call("read_url", { url: `${base}/spa`, render: "never" }));
    expect(never.ok).toBe(true);
    expect(never.steps.map((s: { step: string }) => s.step)).toEqual(["fetch", "convert"]);
    expect(never.notes.filter((n: string) => n.includes("needs a browser"))).toEqual([]);
    const auto = parse(await local.call("read_url", { url: `${base}/spa` }));
    // The test core has no renderer (read-render.test.ts covers rendering).
    expect(auto.steps).toContainEqual({ step: "render", via: "none", ok: false, cause: "unreachable", detail: "no renderer is set up" });
    expect(auto.notes[0]).toBe("rendering failed (no renderer is set up); this is the server HTML only");
    expect(auto.notes[1]).toMatch(/^the page needs a browser \(little text \(\d+ chars\)\)$/);
    expect(auto.data.startsWith("> Note: rendering failed")).toBe(true);
  });

  it("F21 links absolute", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/up/deep/article` }));
    expect(e.data).toContain(`[the next page](${base}/next)`);
    expect(e.data).toContain(`[another](${base}/up/up/other.html)`);
    expect(e.data).toContain("[an outside one](https://example.com/x)");
    expect(e.data).toContain(`![pic](${base}/img/pic.png)`);
    expect(e.data.match(/\]\((?!https?:|#|mailto:)[^)]+\)/g)).toBeNull();
  });

  it("F22 cache separates render", async () => {
    const c = await tc();
    const before = count("/short");
    const never = parse(await c.call("read_url", { url: `${base}/short`, render: "never" }));
    const always = parse(await c.call("read_url", { url: `${base}/short`, render: "always" }));
    const neverAgain = parse(await c.call("read_url", { url: `${base}/short`, render: "never" }));
    expect([never.cached, always.cached, neverAgain.cached]).toEqual([undefined, undefined, true]);   // cached false is left out
    expect(count("/short")).toBe(before + 2);
    expect(always.notes).toContain("the page needs a browser (render: always was asked)");
    expect(neverAgain.steps[0]).toMatchObject({ step: "cache", ok: true });
  });

  it("F23 images: none strips images", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/article`, images: "none" }));
    expect(e.ok).toBe(true);
    expect(e.data).not.toMatch(/!\[[^\]]*\]\(/);
    expect(e.data).toContain(PARA.trim());
  });

  it("F25 huge page", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/huge.txt` }));
    expect(e.ok).toBe(true);
    expect(e.notes).toEqual(["the result was cut at 3,000,000 characters (the whole text has 3,200,000)"]);
    expect(e.page.total_chars).toBe(3_000_000);
    expect(e.page.next_offset).toBeGreaterThan(0);
    const last = parse(await local.call("read_url", { url: `${base}/huge.txt`, offset: 2_990_000 }));
    expect(last.cached).toBe(true);
    expect(last.data.endsWith("> Note: the result was cut at 3,000,000 characters (the whole text has 3,200,000).")).toBe(true);
    expect(count("/huge.txt")).toBe(1);
  });
});

describe("paging", () => {
  it("L1 long page is paged", async () => {
    const r = await local.call("read_url", { url: `${base}/long.txt` });
    const e = parse(r);
    expect(e.page).toMatchObject({ offset: 0, total_chars: LONG.length, next_offset: expect.any(Number) });
    expect(e.page.hint).toContain("call again with offset=next_offset");
    expect(text(r).length).toBeLessThanOrEqual(45_000);
    expect(LONG.startsWith(e.data)).toBe(true);
    expect(e.data.endsWith("\n\n")).toBe(true);
  });

  it("L2 offset continues + last chunk", async () => {
    const first = parse(await local.call("read_url", { url: `${base}/long.txt` }));
    const next = parse(await local.call("read_url", { url: `${base}/long.txt`, offset: first.page.next_offset }));
    expect(next.data).toBe(LONG.slice(first.page.next_offset, first.page.next_offset + next.data.length));
    const tot = first.page.total_chars as number;
    const last = parse(await local.call("read_url", { url: `${base}/long.txt`, offset: tot - 3000, max_chars: 5000 }));
    expect(last.page).toEqual({ offset: tot - 3000, total_chars: tot });
    expect(last.data).toBe(LONG.slice(tot - 3000));
  });

  it("L3 numeric-string offset accepted", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/long.txt`, offset: "1000", max_chars: "3000" }));
    expect(e.page.offset).toBe(1000);
    expect(e.data).toBe(LONG.slice(1000, e.page.next_offset));
  });

  it("L4 paging limits (clamped; an offset past the end gives the last part with a note)", async () => {
    const small = await local.call("read_url", { url: `${base}/long.txt`, max_chars: 10 });
    expect(parse(small).ok).toBe(true);
    expect(text(small).length).toBeGreaterThan(1000);   // raised to the 2000-character minimum
    expect(text(small).length).toBeLessThanOrEqual(2000);
    const big = await local.call("read_url", { url: `${base}/long.txt`, max_chars: 10_000_000 });
    expect(text(big).length).toBeLessThanOrEqual(140_000);
    const past = parse(await local.call("read_url", { url: `${base}/long.txt`, offset: 99_999_999 }));
    expect(past.ok).toBe(true);
    expect(past.notes).toContain(`offset is past the end (${LONG.length.toLocaleString("en-US")} characters); showing the last part`);
    expect(past.page.next_offset).toBeUndefined();
    expect(LONG.endsWith(past.data)).toBe(true);
  });

  it("L5 short page unpaged", async () => {
    const e = parse(await local.call("read_url", { url: `${base}/short` }));
    expect(e.ok).toBe(true);
    expect(e.page).toEqual({ offset: 0, total_chars: e.data.length });
  });
});
