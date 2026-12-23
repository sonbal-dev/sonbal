// Child frames inlined by the HTML converter (design 4, 5.3 step 5): the user's own browser sends each frame's HTML,
// and a frame whose address equals an <iframe src> takes that iframe's place before Readability and turndown.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { convert } from "../../src/web/convert/index.js";
import { htmlToMarkdown, isFrameset } from "../../src/web/convert/html.js";
import { tmpDir } from "../helpers/tmp-dir.js";

const BASE = "https://blog.example.com/someone/123";
const POST_URL = "https://blog.example.com/PostView.naver?blogId=someone&logNo=123";
const SENTENCE = "The post body lives in a frame of its own, and this sentence is long enough to count as text. ";
const POST = `<html><head><title>Post</title><script>var x = "FRAMESCRIPT";</script></head><body>
<div class="se-main-container"><h2>Frame heading</h2>${Array.from({ length: 6 }, (_, i) => `<p>${SENTENCE}${i}</p>`).join("")}
<p><a href="/other-post">another post</a> <img data-src="img/photo.jpg" src="data:image/gif;base64,R0lGOD" alt="photo"></p></div>
</body></html>`;
const OUTER = `<html><head><title>Someone's blog</title></head><body><div id="top">BLOG MENU</div>
<iframe id="mainFrame" src="/PostView.naver?blogId=someone&amp;logNo=123"></iframe></body></html>`;

describe("htmlToMarkdown with frames", () => {
  it("a frame src with a #fragment is the frame fetched without it", () => {
    const outer = OUTER.replace('logNo=123"', 'logNo=123#top"');
    const r = htmlToMarkdown(outer, { baseUrl: BASE, mode: "full", frames: [{ url: POST_URL, html: POST }] });
    expect(r.markdown).toContain("Frame heading");
  });

  it("a frame whose address equals an iframe's src replaces it; its links and images resolve against the frame", () => {
    const r = htmlToMarkdown(OUTER, { baseUrl: BASE, mode: "full", frames: [{ url: POST_URL, html: POST }] });
    expect(r.markdown).toContain("Frame heading");
    expect(r.markdown).toContain(SENTENCE.trim());
    expect(r.markdown).toContain("BLOG MENU");
    expect(r.markdown).not.toContain("FRAMESCRIPT");
    expect(r.markdown).toContain("(https://blog.example.com/other-post)");
    expect(r.images).toEqual(["https://blog.example.com/img/photo.jpg"]);
    expect(r.text).toContain(SENTENCE.trim());
    expect(r.visibleChars).toBeGreaterThan(600);
  });

  it("article mode picks the frame's text as the article", () => {
    const r = htmlToMarkdown(OUTER, { baseUrl: BASE, mode: "article", frames: [{ url: POST_URL, html: POST }] });
    expect(r.markdown).toContain(SENTENCE.trim());
    expect(r.notes).toEqual([]);
  });

  it("a frame no iframe points to is ignored, and an iframe without its frame stays empty", () => {
    const r = htmlToMarkdown(OUTER, { baseUrl: BASE, mode: "full", frames: [{ url: "https://ads.example.net/slot", html: "<body><p>AD FRAME TEXT</p></body>" }] });
    expect(r.markdown).not.toContain("AD FRAME TEXT");
    expect(r.markdown).not.toContain(SENTENCE.trim());
    expect(r.markdown).toContain("BLOG MENU");
  });

  it("a frame a script gave its address is shown where the iframe without one is (a disclosure viewer's document)", () => {
    const text = "The board decided on the terms of the trade with the affiliate. ".repeat(4);
    const page = `<html><body><h1>Viewer</h1><iframe name="toc" src="/toc.htm"></iframe><iframe name="doc" src=""></iframe><iframe name="path"></iframe><p>Footer</p></body></html>`;
    const frames = [{ url: "https://x.test/toc.htm", html: "<p>Contents</p>" }, { url: "https://x.test/external/80702.htm", html: `<p>${text}</p>` }, { url: "https://x.test/path.do", html: "<p></p>" }, { url: "https://ads.test/a", html: `<p>${"Buy this now. ".repeat(20)}</p>` }];
    const r = htmlToMarkdown(page, { baseUrl: "https://x.test/viewer", mode: "full", frames });
    expect(r.markdown.indexOf("terms of the trade")).toBeGreaterThan(r.markdown.indexOf("Contents"));
    expect(r.markdown.indexOf("Footer")).toBeGreaterThan(r.markdown.indexOf("terms of the trade"));
    expect(r.markdown).not.toContain("Buy this now");
  });

  it("a frame whose address changed after it loaded takes the place of the one iframe left of its origin", () => {
    const outer = '<html><body><p>MAP</p><iframe id="searchIframe" src="https://place.example.com/place/list?query=x"></iframe><iframe src="https://ads.example.net/a"></iframe></body></html>';
    const r = htmlToMarkdown(outer, {
      baseUrl: "https://map.example.com/", mode: "full",
      frames: [{ url: "https://place.example.com/restaurant/list?query=x", html: "<body><ul><li>RESTAURANT ONE</li></ul></body>" }],
    });
    expect(r.markdown).toContain("RESTAURANT ONE");
    // Two iframes or two frames of that origin: which is which is a guess, so neither is inlined.
    const two = '<html><body><iframe src="https://place.example.com/a"></iframe><iframe src="https://place.example.com/b"></iframe></body></html>';
    const r2 = htmlToMarkdown(two, { baseUrl: "https://map.example.com/", mode: "full", frames: [{ url: "https://place.example.com/c", html: "<body><p>WHICH ONE</p></body>" }] });
    expect(r2.markdown).not.toContain("WHICH ONE");
  });

  it("counts the text outside the header, menus and footer (bodyChars)", () => {
    const page = `<html><body><header><a href="/">Shop</a> <a href="/cart">Cart</a></header><nav>${"Category ".repeat(20)}</nav><div id="app"></div><footer>${"Company details. ".repeat(40)}</footer></body></html>`;
    const r = htmlToMarkdown(page, { baseUrl: "https://shop.example/", mode: "full" });
    expect(r.bodyChars).toBe(0);
    expect(r.visibleChars).toBeGreaterThan(600);
    const wrapped = `<html><body><div class="page-footer-wrap"><main><h1>Story</h1><p>${"Text. ".repeat(100)}</p></main></div></body></html>`;
    expect(htmlToMarkdown(wrapped, { baseUrl: "https://shop.example/", mode: "full" }).bodyChars).toBeGreaterThan(500);
  });

  it("nested frames are inlined (an inner src resolves against its own frame), and frames pointing at each other do not loop", () => {
    const outer = '<html><body><p>OUTER</p><iframe src="https://a.example.com/one"></iframe></body></html>';
    const one = '<html><body><p>FRAME ONE</p><iframe src="two"></iframe></body></html>';
    const two = '<html><body><p>FRAME TWO</p><iframe src="https://a.example.com/one"></iframe></body></html>';
    const r = htmlToMarkdown(outer, {
      baseUrl: "https://site.example.com/", mode: "full",
      frames: [{ url: "https://a.example.com/one", html: one }, { url: "https://a.example.com/two", html: two }],
    });
    expect(r.markdown).toContain("OUTER");
    expect(r.markdown).toContain("FRAME ONE");
    expect(r.markdown).toContain("FRAME TWO");
    expect(r.markdown.match(/FRAME ONE/g)).toHaveLength(1);
  });

  it("without frames the page converts as before", () => {
    const r = htmlToMarkdown(OUTER, { baseUrl: BASE, mode: "full" });
    expect(r.markdown).toContain("BLOG MENU");
    expect(r.markdown).not.toContain(SENTENCE.trim());
  });
});

describe("convert passes frames", () => {
  const opts = { baseUrl: BASE, mode: "full" as const, contentType: "text/html; charset=utf-8", frames: [{ url: POST_URL, html: POST }] };
  let dir: string;
  let workerFile: string;
  beforeAll(() => {
    dir = tmpDir("sonbal-frames-");
    workerFile = join(dir, "worker.mjs");
    buildSync({ entryPoints: ["src/web/convert/worker.ts"], outfile: workerFile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
      banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" } });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("in this thread: the frame's text is in the Markdown and in the page signals", async () => {
    const r = await convert("html", new TextEncoder().encode(OUTER), opts);
    expect(r.markdown).toContain(SENTENCE.trim());
    expect(r.page?.textHead).toContain(SENTENCE.trim());
  });

  it("bot-check and sign-in signals are judged on the page itself, not on an inlined frame", async () => {
    const page = '<html><body><h1>Contact</h1><p>Write to us.</p><iframe src="https://challenges.example.com/widget"></iframe></body></html>';
    const frames = [{ url: "https://challenges.example.com/widget", html: '<body><p>Verify you are human</p><form><input type="password"></form></body>' }];
    const r = await convert("html", new TextEncoder().encode(page), { ...opts, frames });
    expect(r.markdown).toContain("Verify you are human");
    expect(r.page).toMatchObject({ botCheck: false, login: false });
    expect(r.page?.textHead).toContain("Verify you are human");
    // A frame given as a fragment (no <html>, with or without <body>) is read too.
    for (const html of ["<p>FRAGMENT TEXT</p>", '<body class="x"><p>FRAGMENT TEXT</p></body>']) {
      const f = await convert("html", new TextEncoder().encode(page), { ...opts, frames: [{ url: "https://challenges.example.com/widget", html }] });
      expect(f.markdown).toContain("FRAGMENT TEXT");
    }
    const own = await convert("html", new TextEncoder().encode("<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>"), opts);
    expect(own.page?.botCheck).toBe(true);
  });

  it("a page that is little more than a frame at a sign-in address is a sign-in page", async () => {
    const host = '<html><body><input type="hidden" name="redirectURL" value="x"><iframe src="https://data.example.com/view/login.jsp?site=mdc"></iframe></body></html>';
    const frames = [{ url: "https://data.example.com/view/login.jsp?site=mdc", html: '<body><h2>Sign in</h2><p>ID Password</p><form><input name="id"><input type="password" name="pw"></form></body>' }];
    expect((await convert("html", new TextEncoder().encode(host), { ...opts, frames })).page?.login).toBe(true);
    // The same frame on a page with text of its own is a sign-in box on that page.
    const article = `<html><body><h1>Market data</h1><p>${"Daily figures for the index, with notes. ".repeat(8)}</p><iframe src="https://data.example.com/view/login.jsp?site=mdc"></iframe></body></html>`;
    expect((await convert("html", new TextEncoder().encode(article), { ...opts, frames })).page?.login).toBe(false);
  });

  it("in a worker thread", async () => {
    const r = await convert("html", new TextEncoder().encode(OUTER), opts, { workerFile });
    expect(r.markdown).toContain(SENTENCE.trim());
  });
});

describe("framesets", () => {
  const B = "https://site.example.com/index.html";
  const page = (name: string, text: string): { url: string; html: string } => ({ url: `https://site.example.com/${name}.html`, html: `<html><body><p>${text}</p></body></html>` });
  const read = (html: string, frames: { url: string; html: string }[] = []): string => htmlToMarkdown(html, { baseUrl: B, mode: "full", frames }).markdown;

  it("a frameset's frames become the body in document order", () => {
    const html = '<html><head><title>Set</title></head><frameset cols="20%,*"><frame src="menu.html"><frame src="main.html"></frameset></html>';
    const md = read(html, [page("main", "MAIN TEXT"), page("menu", "MENU TEXT")]);
    expect(md.indexOf("MENU TEXT")).toBeGreaterThanOrEqual(0);
    expect(md.indexOf("MENU TEXT")).toBeLessThan(md.indexOf("MAIN TEXT"));
  });

  it("a 0-size frame (rows=\"0,*\") goes last", () => {
    const html = '<html><frameset rows=" 0 , *"><frame src="head.html"><frame src="body.html"></frameset></html>';
    const md = read(html, [page("head", "HEAD TEXT"), page("body", "BODY TEXT")]);
    expect(md.indexOf("BODY TEXT")).toBeGreaterThanOrEqual(0);
    expect(md.indexOf("BODY TEXT")).toBeLessThan(md.indexOf("HEAD TEXT"));
    for (const zero of ["0px", "0%"]) {
      const m = read(`<html><frameset rows="${zero},*"><frame src="head.html"><frame src="body.html"></frameset></html>`, [page("head", "HEAD TEXT"), page("body", "BODY TEXT")]);
      expect(m.indexOf("BODY TEXT")).toBeLessThan(m.indexOf("HEAD TEXT"));
    }
  });

  it("nested framesets keep document order and the 0 rule at each level", () => {
    const html = `<html><frameset rows="*,0"><frameset cols="0,*,30%"><frame src="a.html"><frame src="b.html"><frame src="c.html"></frameset><frame src="z.html"></frameset></html>`;
    const md = read(html, ["a", "b", "c", "z"].map((n) => page(n, `T-${n.toUpperCase()}`)));
    const order = ["T-B", "T-C", "T-A", "T-Z"].map((t) => md.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    // A zero-size parent makes its whole subtree zero-size, whatever the inner sizes are.
    const zeroParent = '<html><frameset rows="0,*"><frameset cols="*,*"><frame src="a.html"><frame src="b.html"></frameset><frame src="c.html"></frameset></html>';
    const m = read(zeroParent, ["a", "b", "c"].map((n) => page(n, `T-${n.toUpperCase()}`)));
    expect(m.indexOf("T-C")).toBeLessThan(m.indexOf("T-A"));
    expect(m.indexOf("T-A")).toBeLessThan(m.indexOf("T-B"));
  });

  it("a frame with no HTML given leaves no text and no error", () => {
    const html = '<html><frameset cols="*,*"><frame src="gone.html"><frame src="here.html"></frameset></html>';
    const md = read(html, [page("here", "HERE TEXT")]);
    expect(md).toContain("HERE TEXT");
    expect(read(html)).toBe("");
  });

  it("a cross-origin frame's HTML is inlined when given (browser path)", () => {
    const html = '<html><frameset><frame src="https://other.example.org/part"></frameset></html>';
    expect(read(html, [{ url: "https://other.example.org/part", html: "<body><p>OTHER ORIGIN</p></body>" }])).toContain("OTHER ORIGIN");
  });

  it("noframes content is ignored when frames exist, and missing size tokens count as non-zero", () => {
    const html = '<html><frameset rows="0"><frame src="a.html"><frame src="b.html"><noframes><body>NO FRAMES NOTICE</body></noframes></frameset></html>';
    const md = read(html, [page("a", "T-A"), page("b", "T-B")]);
    expect(md).not.toContain("NO FRAMES NOTICE");
    expect(md.indexOf("T-B")).toBeLessThan(md.indexOf("T-A"));
  });

  it("a frameset inside a given frame is read too", () => {
    const inner = { url: "https://site.example.com/inner.html", html: '<html><frameset cols="*"><frame src="leaf.html"></frameset></html>' };
    const md = read('<html><body><iframe src="inner.html"></iframe></body></html>', [inner, page("leaf", "LEAF TEXT")]);
    expect(md).toContain("LEAF TEXT");
  });

  it("isFrameset sees a frameset tag outside comments without a DOM", () => {
    expect(isFrameset('<html><FRAMESET rows="*">')).toBe(true);
    expect(isFrameset("<frameset>")).toBe(true);
    expect(isFrameset("<html><body><p>frameset</p><!-- <frameset> --></body></html>")).toBe(false);
    expect(isFrameset("<html><body><framesetx></body></html>")).toBe(false);
  });
});
