import { readFileSync, writeFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DNS_TEXT, globalFetch } from "../../src/core/http.js";
import { SonbalError, type FetchLike, type SessionInfo } from "../../src/core/types.js";
import { isPcSideAddress } from "../../src/web/pc-address.js";
import { CONVERTER_FAILED_ADVICE, emptyCauses, IMAGES_NO_TEXT, KEEP_FILE_ADVICE, NO_TEXT, noticeOnly, PC_SIDE_REFUSAL, readUrl, shortTextNote, type ReadArgs } from "../../src/web/read.js";
import { HWPJS } from "../../src/core/modules.js";
import { CONVERT_TIMEOUT_ADVICE } from "../../src/web/convert/index.js";
import { webFailure } from "../../src/mcp/tools/read-url.js";
import { originOf } from "../../src/core/effects.js";
import { BRAND } from "../../src/brand.js";
import { TEST_SESSION, testCore } from "../helpers/test-core.js";
import { blockAdminRequests } from "../helpers/admin-block.js";

const PDF = new Uint8Array(readFileSync(new URL("../fixtures/web/one-page.pdf", import.meta.url)));
const EUCKR = Buffer.from([0xc7, 0xd1, 0xb1, 0xb9, 0xbe, 0xee]); // "한국어"
const PARA = "This paragraph is part of a plain article served by the fake site, long enough to read as real content. ";
const ARTICLE = `<!doctype html><html><head><title>Plain article</title></head><body>
<nav><a href="/">Home</a></nav>
<article><h1>Plain article</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}
<p><img src="/img/a.png" alt="a"> and <a href="/next">next</a></p></article></body></html>`;
const BLOG = (body: string) => `<html><head><meta property="og:title" content="Blog title"></head><body>
<div class="sidebar">Sidebar text that is not the post. ${PARA.repeat(8)}</div>
<div class="se-main-container"><div class="se-module-oglink"><img data-lazy-src="/og.jpg" src="data:,"></div>
<p>${body}</p><img data-lazy-src="/photo.jpg" src="data:,"></div></body></html>`;

const hits: string[] = [];
type Handler = (q: IncomingMessage, s: ServerResponse) => void;
const send = (status: number, headers: Record<string, string>, body: string | Uint8Array): Handler => (_q, s) => { s.writeHead(status, headers); s.end(body); };
const routes: Record<string, Handler> = {
  "/article": send(200, { "content-type": "text/html; charset=utf-8" }, ARTICLE),
  "/euckr-meta": send(200, { "content-type": "text/html" }, Buffer.concat([Buffer.from('<html><head><meta charset="euc-kr"></head><body><p>'), EUCKR, Buffer.from("</p></body></html>")])),
  "/euckr-header": send(200, { "content-type": "text/html; charset=euc-kr" }, Buffer.concat([Buffer.from("<html><body><p>"), EUCKR, Buffer.from("</p></body></html>")])),
  "/download": send(302, { location: "/files/42" }, ""),
  "/files/42": send(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.pdf" }, PDF),
  "/to-private": (_q, s) => { s.writeHead(302, { location: `http://127.0.0.1:${port}/secret` }); s.end(); },
  "/secret": send(200, { "content-type": "text/plain" }, "secret"),
  "/m/someone/1": send(200, { "content-type": "text/html" }, BLOG(`The real post body. ${PARA}`)),
  "/m/someone/2": send(200, { "content-type": "text/html" }, BLOG("short")),
  "/spa": send(200, { "content-type": "text/html" }, '<html><head><title>App</title></head><body><div id="root"></div><img src="/logo.png" width="320" height="200"><noscript>You need to enable JavaScript to run this app.</noscript><script>render()</script></body></html>'),
  "/huge": send(200, { "content-type": "text/plain" }, ("x".repeat(99) + "\n").repeat(31_000)),
  "/missing": send(404, { "content-type": "text/html" }, "<html><head><style>p{}</style></head><body><h1>Not here</h1><p>The page is gone.</p></body></html>"),
  "/data.json": send(200, { "content-type": "application/json" }, '{"a":1,"b":["```"]}'),
  "/img.png": send(200, { "content-type": "image/png" }, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])),
  "/hostile": send(200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename="..\\\\..\\\\CON"' }, PDF),
  "/dots": send(200, { "content-type": "application/pdf", "content-disposition": 'attachment; filename=".."' }, PDF),
  "/blob": send(200, { "content-type": "application/octet-stream" }, Buffer.from([0, 1, 2, 3, 0, 255, 254, 0])),
  "/old.xls": send(200, { "content-type": "application/octet-stream" }, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])),
  "/notes.txt": send(200, { "content-type": "text/plain" }, "line 1\r\n\r\n\r\n\r\nline 2\n"),
  "/busy": send(429, { "content-type": "text/plain", "retry-after": "30" }, "Too many requests"),
  "/moment": (q, s) => { const first = !hits.includes("moment"); hits.push("moment"); (first ? send(429, { "content-type": "text/plain", "retry-after": "1" }, "Slow down") : send(200, { "content-type": "text/html; charset=utf-8" }, ARTICLE))(q, s); },
  "/moments": send(429, { "content-type": "text/plain", "retry-after": "1" }, "Slow down"),
  "/down": send(503, { "content-type": "text/plain", "retry-after": "120" }, "Maintenance"),
  "/broken": send(503, { "content-type": "text/plain" }, "Broken"),
  "/oops": send(500, { "content-type": "text/html" }, "<html><body><h1>Server Error</h1></body></html>"),
  "/botcheck": send(200, { "content-type": "text/html" }, "<html><head><title>Just a moment...</title></head><body><p>Checking your browser</p></body></html>"),
  "/login": send(200, { "content-type": "text/html" }, '<html><body><form><label>Member ID</label><input name="id"><input type="password" name="pw"></form></body></html>'),
  "/old.hwp": send(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="old.hwp"' }, Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)])),
  "/bad.pdf": send(200, { "content-type": "application/pdf" }, "%PDF-1.4\nthis is not really a PDF\n%%EOF\n"),
  "/rows.xlsx": send(200, { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, zipSync({
    "xl/workbook.xml": strToU8('<workbook xmlns:r="r"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${Array.from({ length: 30250 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i + 1}</v></c></row>`).join("")}</sheetData></worksheet>`),
  })),
  "/notice": send(200, { "content-type": "text/html; charset=utf-8" }, "<!DOCTYPE html><html><head><title>안내</title><script language='javascript'>\r\nalert('유효하지 않은 요청입니다.\\n다시 확인하세요');\r\nhistory.back();\r\n</script></head></html>"),
  "/waiting": send(200, { "content-type": "text/html; charset=utf-8" }, "<html><head><title>Waitingroom</title></head><body><h2>서비스 접속 대기 중입니다.</h2><p>지금은 사용자가 많아 접속이 지연되고 있습니다.</p></body></html>"),
  "/refresh": send(200, { "content-type": "text/html" }, '<html><head><meta http-equiv="Refresh" content="0; URL=\'/article\'"></head><body><p>Redirecting...</p></body></html>'),
  "/refresh-loop": send(200, { "content-type": "text/html" }, '<html><head><meta http-equiv="refresh" content="1;url=/refresh-loop2"></head><body>One</body></html>'),
  "/refresh-loop2": send(200, { "content-type": "text/html" }, '<html><head><meta http-equiv="refresh" content="0;url=/refresh-loop"></head><body>Two</body></html>'),
  "/refresh-slow": send(200, { "content-type": "text/html" }, '<html><head><meta http-equiv="refresh" content="30; url=/article"></head><body>Wait</body></html>'),
  "/refresh-long": send(200, { "content-type": "text/html" }, `<html><head><meta http-equiv="refresh" content="0; url=/article"></head><body><p>${PARA.repeat(8)}</p></body></html>`),
  "/refresh-private": (_q, s) => { s.writeHead(200, { "content-type": "text/html" }); s.end(`<html><head><meta http-equiv="refresh" content="0; url=http://127.0.0.1:${port}/secret"></head><body>Go</body></html>`); },
  "/no-location": send(302, { "content-type": "text/html" }, "<html><body>Moved</body></html>"),
  "/bad-location": send(301, { location: "http://[not-an-address" }, ""),
  "/bad.json": send(200, { "content-type": "application/json" }, "{not json"),
  // Framesets (W1): the frames' text, in order; many frames; another origin; frames that redirect.
  "/fs": send(200, { "content-type": "text/html" }, '<html><head><title>Frames page</title></head><frameset rows="0,*"><frame src="/fs-menu"><frame src="/fs-a"><frame src="/fs-b"></frameset></html>'),
  "/fs-menu": send(200, { "content-type": "text/html" }, "<html><body><p>MENUHEAD</p></body></html>"),
  "/fs-a": send(200, { "content-type": "text/html" }, `<html><body><h1>Alpha part</h1>${Array.from({ length: 4 }, (_, i) => `<p>ALPHA ${PARA}${i}</p>`).join("")}</body></html>`),
  "/fs-b": send(200, { "content-type": "text/html" }, `<html><body><h1>Beta part</h1>${Array.from({ length: 4 }, (_, i) => `<p>BETA ${PARA}${i}</p>`).join("")}</body></html>`),
  "/fs-many": send(200, { "content-type": "text/html" }, `<html><frameset cols="*">${Array.from({ length: 12 }, (_, i) => `<frame src="/fs-n${i}">`).join("")}</frameset></html>`),
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`/fs-n${i}`, send(200, { "content-type": "text/html" }, `<html><body><p>NUMBERED ${i} ${PARA}${PARA}</p></body></html>`)])),
  "/fs-other": send(200, { "content-type": "text/html" }, '<html><frameset cols="*,*"><frame src="/fs-a"><frame src="http://other.example.org/page"></frameset></html>'),
  "/fs-redirect": send(200, { "content-type": "text/html" }, '<html><frameset cols="*,*"><frame src="/fs-a"><frame src="/to-private"></frameset></html>'),
  "/guide": send(200, { "content-type": "text/html" }, `<html><head><title>Guide</title></head><body><h1>Renting a home</h1><h2>The order</h2><IFRAME class="guide_content_frame" src="/fs-a" title="본문"></IFRAME><h2>Questions</h2><p>QUESTIONS ${PARA}${PARA}</p><iframe src="/fs-b" height="60"></iframe></body></html>`),
  // Empty and very short pages (W2, W9).
  "/login-bare": send(200, { "content-type": "text/html" }, '<html><body><form><input name="id"><input type="password" name="pw"></form></body></html>'),
  "/empty": send(200, { "content-type": "text/html" }, "<html><head><title>Blank</title></head><body><div></div></body></html>"),
  "/fs-empty": send(200, { "content-type": "text/html" }, '<html><frameset cols="*,*"><frame src="/empty"><frame src="/empty"></frameset></html>'),
  "/comic": send(200, { "content-type": "text/html" }, '<html><head><title>Comic</title></head><body><img src="/p1.png" width="640" height="480"></body></html>'),
  "/alt-only": send(200, { "content-type": "text/html" }, '<html><body><img src="/chart.png" alt="A chart of the weekly rain"></body></html>'),
  "/icon-only": send(200, { "content-type": "text/html" }, '<html><body><img src="/i.png" width="80" height="80"></body></html>'),
  "/short150": send(200, { "content-type": "text/html" }, `<html><body><p>${"a".repeat(150)}</p></body></html>`),
  "/ip": send(200, { "content-type": "text/plain" }, "2001:db8::1:2:3"),
  "/big.bin": send(200, { "content-type": "application/octet-stream", "content-length": "1200000" }, new Uint8Array(1_200_000)),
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

/** Real requests to the fake site; *.example.test names are sent to it too (their lookup is up to the test). */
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
const count = (path: string) => hits.filter((h) => h === path).length;

describe("readUrl", () => {
  it("reads a plain article: markdown, title, absolute links and images, steps", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/article`), TEST_SESSION);
    expect(r).toMatchObject({ title: "Plain article", final_url: `${base}/article`, format: "html", via: "direct" });
    expect(r.markdown).toContain(PARA.trim());
    expect(r.markdown).toContain(`![a](${base}/img/a.png)`);
    expect(r.markdown).toContain(`[next](${base}/next)`);
    expect(r.images).toEqual([`${base}/img/a.png`]);
    expect(r.steps).toEqual([
      { step: "fetch", via: "direct", ok: true, detail: expect.stringMatching(/^200 text\/html, \d+ bytes$/) },
      { step: "convert", via: "html", ok: true },
    ]);
    expect(r.notes).toEqual([]);
    expect(r.original).toBeUndefined();
    await core.close();
  });

  it("decodes an EUC-KR page declared only in <meta>, and one declared only in Content-Type", async () => {
    const core = await testCore({ fetch: siteFetch });
    expect((await readUrl(core, args(`${base}/euckr-meta`), TEST_SESSION)).markdown).toContain("한국어");
    expect((await readUrl(core, args(`${base}/euckr-header`, { render: "never" }), TEST_SESSION)).markdown).toContain("한국어");
    await core.close();
  });

  it("sniffs an attachment PDF behind a redirect by its bytes and keeps the Korean file name for the original", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/download`, { save_original: true }), TEST_SESSION);
    expect(r).toMatchObject({ format: "pdf", final_url: `${base}/files/42` });
    expect(r.markdown).toContain("Sonbal PDF fixture");
    expect(r.steps[0]!.detail).toMatch(/^200 application\/octet-stream, \d+ bytes, 1 redirect$/);
    expect(r.original).toMatchObject({ name: "보고서.pdf", mime: "application/pdf" });
    expect(Buffer.from(r.original!.bytes).equals(Buffer.from(PDF))).toBe(true);
    await core.close();
  });

  it("refuses a redirect to a private address under deny at that hop, and says so in steps", async () => {
    const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const core = await testCore({ fetch: siteFetch, lookup, config: "network:\n  private_addresses: deny\n" });
    const before = count("/secret");
    const e = await failure(readUrl(core, args("http://site.example.test/to-private"), TEST_SESSION));
    expect(e.cause).toBe("blocked_by_policy");
    expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "blocked_by_policy", detail: expect.stringContaining("127.0.0.1"), code: "BLOCKED_BY_POLICY" }]);
    expect(count("/to-private")).toBeGreaterThan(0);
    expect(count("/secret")).toBe(before);
    await core.close();
  });

  it("rewrites a Naver blog address through the site rule and extracts the post; a too-short post falls back without the rule", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.webRules.add("naver_blog", `id: naver_blog
match:
  hosts: [blog.naver.com, m.blog.naver.com]
  paths: ["/{blogId}/{logNo}", "/PostView.naver"]
rewrite: "${base}/m/{blogId}/{logNo}"
extract:
  main: ".se-main-container"
  title: "meta[property='og:title']@content"
  image_attr: [data-lazy-src, src]
  last: [".se-module-oglink"]
render: never
min_text: 80
`);
    const r = await readUrl(core, args("https://blog.naver.com/someone/1"), TEST_SESSION);
    expect(r.final_url).toBe(`${base}/m/someone/1`);
    expect(r.title).toBe("Blog title");
    expect(r.markdown).toContain("The real post body.");
    expect(r.markdown).not.toContain("Sidebar text");
    expect(r.images).toEqual([`${base}/photo.jpg`, `${base}/og.jpg`]);   // the link-card image moved last
    expect(r.steps[0]).toEqual({ step: "rule", via: "naver_blog", ok: true, detail: `address rewritten to ${base}/m/someone/1` });
    expect(r.steps.some((s) => s.step === "render")).toBe(false);   // render: never

    const short = await readUrl(core, args("https://blog.naver.com/PostView.naver?blogId=someone&logNo=2"), TEST_SESSION);
    expect(short.steps).toContainEqual({ step: "rule", via: "naver_blog", ok: false, detail: "found 5 characters (under min_text 80); converted without the rule's selectors" });
    const fallback = "the site rule naver_blog found 5 characters (under min_text 80); this is the page converted without it";
    expect(short.notes[0]).toBe(fallback);
    expect(short.markdown.startsWith(`> Note: ${fallback}.\n\n`)).toBe(true);
    expect(short.markdown).toContain("Sidebar text");
    await core.close();
  });

  it("a received file name that would escape or break a save is made a plain file name", async () => {
    const core = await testCore({ fetch: siteFetch });
    expect((await readUrl(core, args(`${base}/hostile`, { save_original: true }), TEST_SESSION)).original!.name).toBe("_CON");
    expect((await readUrl(core, args(`${base}/dots`, { save_original: true }), TEST_SESSION)).original!.name).toBe("dots");   // filename="..": the address's own name instead
    await core.close();
  });

  it("a rule whose main selector matches nothing falls back with a readable Note", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.webRules.add("sel_test", `id: sel_test\nmatch:\n  hosts: [sel.example.com]\nrewrite: "${base}/article"\nextract:\n  main: ".nope"\nrender: never\n`);
    const r = await readUrl(core, args("https://sel.example.com/"), TEST_SESSION);
    const n = `the site rule sel_test: its main selector ".nope" matched nothing; this is the page converted without it`;
    expect(r.notes[0]).toBe(n);
    expect(r.markdown.startsWith(`> Note: ${n}.\n\n`)).toBe(true);
    await core.close();
  });

  it("a rule that only holds browser tips changes nothing in a read: no rule step (Task 22, P33)", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.webRules.add("tips_only", `id: tips_only
match:
  hosts: ["127.0.0.1"]
browser:
  recipes: A tip for the browser tools.
`);
    const r = await readUrl(core, args(`${base}/article`), TEST_SESSION);
    expect(r.steps.filter((s) => s.step === "rule")).toEqual([]);
    await core.close();
  });

  it("a JavaScript-only page without a renderer gives the direct result with the render Note and a render step", async () => {
    const core = await testCore({ fetch: siteFetch });   // no renderers: see read-render.test.ts for those
    const r = await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect(r.steps).toContainEqual({ step: "render", via: "none", ok: false, cause: "unreachable", detail: "no renderer is set up" });
    expect(r.markdown.startsWith("> Note: rendering failed (no renderer is set up); this is the server HTML only.")).toBe(true);
    expect(r.notes.some((n) => /^the page needs a browser \(little text \(\d+ chars\)\)$/.test(n))).toBe(true);
    const never = await readUrl(core, args(`${base}/spa`, { render: "never" }), TEST_SESSION);
    expect(never.steps.some((s) => s.step === "render")).toBe(false);
    expect(never.markdown).not.toContain("> Note");
    await core.close();
  });

  it("cuts a result over 3,000,000 characters with a note", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/huge`), TEST_SESSION);
    expect(r.format).toBe("text");
    expect(r.markdown.length).toBeLessThanOrEqual(3_000_000);
    expect(r.markdown.length).toBeGreaterThan(2_999_000);
    expect(r.markdown).toMatch(/> Note: the result was cut at 3,000,000 characters \(the whole text has 3,100,000\)\.$/);
    expect(r.notes).toContain("the result was cut at 3,000,000 characters (the whole text has 3,100,000)");
    await core.close();
  });

  it("serves a second call from the cache without a new request; fresh bypasses it", async () => {
    const core = await testCore({ fetch: siteFetch });
    const before = count("/article");
    const first = await readUrl(core, args(`${base}/article#top`), TEST_SESSION);
    const second = await readUrl(core, args(`${base}/article`), TEST_SESSION);
    expect(count("/article")).toBe(before + 1);
    expect(second.cached).toBe(true);
    expect(second.markdown).toBe(first.markdown);
    expect(second.steps[0]).toMatchObject({ step: "cache", via: "cache", ok: true });
    expect(second.steps.slice(1)).toEqual(first.steps);
    second.notes.push("changed by the caller");
    expect((await readUrl(core, args(`${base}/article`), TEST_SESSION)).notes).toEqual([]);   // the cached copy is not shared
    await readUrl(core, args(`${base}/article`, { mode: "full" }), TEST_SESSION);   // another key
    expect(count("/article")).toBe(before + 2);
    const fresh = await readUrl(core, args(`${base}/article`, { fresh: true }), TEST_SESSION);
    expect(count("/article")).toBe(before + 3);
    expect(fresh.cached).toBeUndefined();
    await core.close();
  });

  it("never caches the original: a save_original call fetches again, and a later plain call has no original", async () => {
    const core = await testCore({ fetch: siteFetch });
    const before = count("/files/42");
    expect((await readUrl(core, args(`${base}/files/42`, { save_original: true }), TEST_SESSION)).original).toBeDefined();
    const plain = await readUrl(core, args(`${base}/files/42`), TEST_SESSION);
    expect(plain.cached).toBe(true);
    expect(plain.original).toBeUndefined();
    expect((await readUrl(core, args(`${base}/files/42`, { save_original: true }), TEST_SESSION)).original).toBeDefined();
    expect(count("/files/42")).toBe(before + 2);
    await core.close();
  });

  it("refuses a PC-side address from an attached session without any request leaving", async () => {
    const fetch = vi.fn<FetchLike>(siteFetch);
    const core = await testCore({ fetch });
    for (const url of ["http://localhost:3000/", "http://192.168.0.10/", "http://nas/", "http://printer.local/"]) {
      const e = await failure(readUrl(core, args(url), ATTACHED));
      expect(e.cause).toBe("bad_request");
      expect(e.message).toBe(PC_SIDE_REFUSAL);
      expect(e.extra.steps).toEqual([]);
    }
    expect(fetch).not.toHaveBeenCalled();
    await core.close();
  });

  it("a 404 is upstream_error with the status and the page text without tags", async () => {
    const core = await testCore({ fetch: siteFetch });
    const e = await failure(readUrl(core, args(`${base}/missing`), TEST_SESSION));
    expect(e.cause).toBe("upstream_error");
    expect(e.message).toBe("the site answered 404: Not here The page is gone.");
    expect(e.extra.http_status).toBe(404);
    expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "upstream_error", detail: "404: Not here The page is gone.", code: "404" }]);
    await core.close();
  });

  it("with no browser to go to, a network error and an HTML error page fail at once with their own sentence and code (W6 spec 2.4)", async () => {
    const fetch: FetchLike = (url, init) => new URL(url).hostname === "nx.example.test"
      ? Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOENT nx.example.test"), { code: "ENOENT" }) }))
      : siteFetch(url, init);
    const core = await testCore({ fetch });
    const e = await failure(readUrl(core, args("http://nx.example.test/a"), TEST_SESSION));
    expect(e).toMatchObject({ cause: "unreachable", message: `nx.example.test: ${DNS_TEXT}`, extra: { net: { kind: "dns", code: "ENOENT" } } });
    expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "unreachable", detail: e.message, code: "ENOENT" }]);
    // A message box and a step back is the site's answer, said in its own words; a waiting page is no content.
    const notice = await failure(readUrl(core, args(`${base}/notice`), TEST_SESSION));
    expect(notice).toMatchObject({ cause: "upstream_error", message: 'the site answered with a notice and no page: "유효하지 않은 요청입니다. 다시 확인하세요"' });
    expect(await failure(readUrl(core, args(`${base}/waiting`, { render: "never" }), TEST_SESSION))).toMatchObject({ cause: "upstream_error", extra: { retry_in_s: 120 } });
    expect(noticeOnly("<script>alert('로그인이 필요합니다.');history.back();</script>")).toBeUndefined();
    expect(noticeOnly("<script>alert('ok');location.href='/a'</script>")).toBeUndefined();
    const oops = await failure(readUrl(core, args(`${base}/oops`), TEST_SESSION));
    expect(oops).toMatchObject({ cause: "upstream_error", message: "the site answered 500: Server Error", extra: { http_status: 500 } });
    expect(oops.extra.steps).toHaveLength(1);
    await core.close();
  });

  it("refuses bad addresses and renderer plugins that are not installed, before any request", async () => {
    const fetch = vi.fn<FetchLike>(siteFetch);
    const core = await testCore({ fetch });
    const bad = async (a: ReadArgs, message: RegExp) => {
      const e = await failure(readUrl(core, a, TEST_SESSION));
      expect(e.cause, a.url).toBe("bad_request");
      expect(e.message).toMatch(message);
    };
    await bad(args("ftp://example.com/x"), /only http and https/);
    for (const local of ["C:\\Users\\me\\a.xlsx", "file:///C:/a.xlsx"]) await bad(args(local), /reads web addresses, not files on this computer/);
    await bad(args("not a url"), /not a valid address/);
    await bad(args("https://user:pw@example.com/"), /user name or password/);
    await bad(args("https://example.com/" + "a".repeat(4096)), /longer than 4096 characters/);
    // Under 4096 as given, over it once percent-encoded (each Korean syllable becomes 9 characters).
    await bad(args("https://example.com/" + "가".repeat(500)), /longer than 4096 characters once encoded/);
    await bad(args("https://example.com/", { via: "browser", render: "never" }), /render: "never" rules out/);
    await bad(args("https://example.com/", { via: "local", render: "never" }), /render: "never" rules out/);
    await bad(args("https://example.com/", { via: "pc" }), /via "pc" renders on a PC attached to a hub/);
    await bad(args("https://example.com/", { via: "server" }), /via "server" reads in a hub's own browser, and this .* is not a hub/);
    await bad(args("https://example.com/", { via: "plugin:cloudflare" }), /no renderer plugin named "cloudflare" is installed/);
    await bad(args("https://example.com/", { via: "carrier-pigeon" }), /via must be one of/);
    expect(fetch).not.toHaveBeenCalled();
    await core.close();
  });

  it("JSON as a fenced block, an image as a link, text as is, binary refused (or kept as the original when asked)", async () => {
    const core = await testCore({ fetch: siteFetch });
    const json = await readUrl(core, args(`${base}/data.json`), TEST_SESSION);
    expect(json.format).toBe("json");
    expect(json.markdown).toBe('````json\n{\n  "a": 1,\n  "b": [\n    "```"\n  ]\n}\n````');
    const img = await readUrl(core, args(`${base}/img.png`), TEST_SESSION);
    expect(img).toMatchObject({ format: "image", markdown: `![image](${base}/img.png)`, images: [`${base}/img.png`] });
    expect((await readUrl(core, args(`${base}/notes.txt`), TEST_SESSION)).markdown).toBe("line 1\n\nline 2\n");
    const e = await failure(readUrl(core, args(`${base}/blob`), TEST_SESSION));
    expect(e).toMatchObject({ cause: "bad_request", message: "this file type cannot be read as text (application/octet-stream, 8 bytes)" });
    expect(e.extra.steps).toContainEqual({ step: "convert", via: "binary", ok: false, cause: "bad_request", detail: e.message });
    expect((await failure(readUrl(core, args(`${base}/old.xls`), TEST_SESSION))).message).toMatch(/^this is an old Office file \(\.xls, 12 bytes\), .*\.docx, \.pdf/);
    const kept = await readUrl(core, args(`${base}/blob`, { save_original: true }), TEST_SESSION);
    expect(kept.original).toMatchObject({ name: "blob", mime: "application/octet-stream" });
    expect(kept.markdown).toBe("> Note: this file type cannot be read as text (application/octet-stream, 8 bytes); the original file is kept for saving.");
    await core.close();
  });

  it("a document's notes are also at the top of the text, so a saved .md keeps them", async () => {
    const core = await testCore({ fetch: siteFetch });
    const x = await readUrl(core, args(`${base}/rows.xlsx`), TEST_SESSION);
    expect(x.format).toBe("xlsx");
    expect(x.notes).toEqual(["Big: 30250 rows in total, first 30000 shown (save_original keeps the whole file)"]);
    expect(x.markdown.startsWith("> Note: Big: 30250 rows in total, first 30000 shown (save_original keeps the whole file).\n\n## Big\n\n")).toBe(true);
    const j = await readUrl(core, args(`${base}/bad.json`), TEST_SESSION);
    expect(j.markdown).toBe("> Note: the answer is not valid JSON; shown as text.\n\n{not json");
    await core.close();
  });

  it("images: none leaves image links out", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/article`, { images: "none" }), TEST_SESSION);
    expect(r.markdown).not.toContain("![");
    expect(r.images).toBeUndefined();
    expect(r.markdown).toContain(`[next](${base}/next)`);
    await core.close();
  });
});

describe("readUrl: empty and very short results (W2, W9)", () => {
  const never = (path: string) => args(`${base}${path}`, { render: "never" });

  it("an empty HTML page fails with NO_TEXT and its likely cause; the steps stay and nothing is cached", async () => {
    const core = await testCore({ fetch: siteFetch });
    const e = await failure(readUrl(core, never("/empty"), TEST_SESSION));
    expect(e.cause).toBe("upstream_error");
    expect(e.message).toBe(`${NO_TEXT} (likely: javascript only)`);
    expect(e.extra.steps?.map((x) => x.step)).toEqual(["fetch", "convert"]);
    const before = hits.filter((h) => h === "/empty").length;
    await failure(readUrl(core, never("/empty"), TEST_SESSION));
    expect(hits.filter((h) => h === "/empty").length).toBe(before + 1);
    await core.close();
  });

  it("names a frameset and a sign-in page as the likely cause", async () => {
    const core = await testCore({ fetch: siteFetch });
    expect((await failure(readUrl(core, never("/fs-empty"), TEST_SESSION))).message).toBe(`${NO_TEXT} (likely: frameset, javascript only)`);
    const bare = await failure(readUrl(core, args(`${base}/login-bare`), TEST_SESSION));
    expect(bare.message).toContain(NO_TEXT);
    expect(bare.message).toContain("sign-in");
    // With a label on it the sign-in page is a short page: the cause leads the note.
    const login = await readUrl(core, args(`${base}/login`), TEST_SESSION);
    expect(login.notes[0]).toMatch(/^very little text \(\d+ chars\); likely /);
    await core.close();
  });

  it("an image-only page (a 640x480 image) succeeds with IMAGES_NO_TEXT, also one with only an image with alt", async () => {
    const core = await testCore({ fetch: siteFetch });
    const comic = await readUrl(core, never("/comic"), TEST_SESSION);
    expect(comic.notes).toContain(IMAGES_NO_TEXT);
    expect(comic.images).toEqual([`${base}/p1.png`]);
    const alt = await readUrl(core, never("/alt-only"), TEST_SESSION);
    expect(alt.notes).toContain(IMAGES_NO_TEXT);
    await core.close();
  });

  it("an 80x80 icon without alt does not count", async () => {
    const core = await testCore({ fetch: siteFetch });
    expect((await failure(readUrl(core, never("/icon-only"), TEST_SESSION))).message).toContain(NO_TEXT);
    await core.close();
  });

  it("a page of 150 characters carries 'very little text (150 chars)' first, with its likely cause", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, never("/short150"), TEST_SESSION);
    expect(r.notes[0]).toBe(shortTextNote(150, "javascript only"));
    expect(r.notes[0]).toMatch(/^very little text \(150 chars\)/);
    expect(r.markdown.startsWith(`> Note: ${r.notes[0]}.`)).toBe(true);
    await core.close();
  });

  it("a 15-character text/plain answer (an IP) is a plain success", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, never("/ip"), TEST_SESSION);
    expect(r.format).toBe("text");
    expect(r.notes).toEqual([]);
    expect(r.markdown.trim()).toBe("2001:db8::1:2:3");
    await core.close();
  });

  it("emptyCauses lists the causes in a fixed order", () => {
    const none = { frameset: false, login: false, botCheck: false, budgetOver: false, rendered: false };
    expect(emptyCauses(none)).toEqual([]);
    expect(emptyCauses({ ...none, frameset: true, renderReason: "little text", login: true, botCheck: true, refused: true, budgetOver: true }))
      .toEqual(["frameset", "javascript only", "sign-in", "a bot check", "a block page", "time ran out"]);
    expect(emptyCauses({ ...none, renderReason: "little text", rendered: true })).toEqual([]);
  });
});

describe("readUrl: framesets read directly (W1)", () => {
  it("a page whose text stands in a frame of its own site reads with it, in its place; a small frame is not asked for", async () => {
    const core = await testCore({ fetch: siteFetch });
    const before = hits.length;
    const r = await readUrl(core, args(`${base}/guide`), TEST_SESSION), m = r.markdown;
    expect(m.indexOf("The order")).toBeLessThan(m.indexOf("ALPHA"));
    expect(m.indexOf("ALPHA")).toBeLessThan(m.indexOf("QUESTIONS"));
    expect(hits.slice(before).sort()).toEqual(["/fs-a", "/guide"]);
    await core.close();
  });

  it("a frameset page reads as the text of its frames, in order, with a frames step", async () => {
    const core = await testCore({ fetch: siteFetch });
    const before = hits.length;
    const r = await readUrl(core, args(`${base}/fs`, { mode: "full" }), TEST_SESSION);
    expect(r.via).toBe("direct");
    const m = r.markdown;
    expect(m).toContain("ALPHA");
    expect(m).toContain("BETA");
    expect(m.indexOf("ALPHA")).toBeLessThan(m.indexOf("BETA"));
    expect(m.indexOf("BETA")).toBeLessThan(m.indexOf("MENUHEAD"));   // the zero-size frame goes last
    expect(r.steps.map((x) => x.step)).toEqual(["fetch", "frames", "convert"]);
    expect(r.steps[1]).toEqual({ step: "frames", via: "direct", ok: true, detail: "3 of 3 same-origin frames fetched" });
    expect(hits.slice(before).sort()).toEqual(["/fs", "/fs-a", "/fs-b", "/fs-menu"]);
    await core.close();
  });

  it("fetches at most 8 frames (a page with 12)", async () => {
    const core = await testCore({ fetch: siteFetch });
    const before = hits.length;
    const r = await readUrl(core, args(`${base}/fs-many`, { mode: "full" }), TEST_SESSION);
    expect(hits.slice(before).filter((h) => h.startsWith("/fs-n"))).toHaveLength(8);
    expect(r.steps.find((x) => x.step === "frames")?.detail).toBe("8 of 12 same-origin frames fetched");
    expect(r.markdown).toContain("NUMBERED 0");
    expect(r.markdown).not.toContain("NUMBERED 11");
    await core.close();
  });

  it("does not fetch a frame on another origin, and counts it in the step", async () => {
    const core = await testCore({ fetch: siteFetch });
    const seen: string[] = [];
    const watch: FetchLike = (url, init) => { seen.push(url); return siteFetch(url, init); };
    const c2 = await testCore({ fetch: watch });
    const r = await readUrl(c2, args(`${base}/fs-other`, { mode: "full" }), TEST_SESSION);
    expect(seen.some((u) => u.includes("other.example.org"))).toBe(false);
    expect(r.steps.find((x) => x.step === "frames")?.detail).toBe("1 of 1 same-origin frames fetched; 1 from other sites left for the browser");
    expect(r.markdown).toContain("ALPHA");
    await core.close();
    await c2.close();
  });

  it("a frame that redirects to the admin page is refused like a redirect; the other frame is still read", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.selfOrigins = new Set([originOf(base)]);
    blockAdminRequests(core);
    // The frameset is at another name; its frame redirects to the admin origin.
    const r = await readUrl(core, args("http://pub.example.test/fs-redirect", { mode: "full" }), TEST_SESSION);
    expect(count("/secret")).toBe(0);
    expect(r.steps.find((x) => x.step === "frames")).toMatchObject({ ok: true, detail: "1 of 2 same-origin frames fetched; 1 refused" });
    expect(r.markdown).toContain("ALPHA");
    expect(r.markdown).not.toContain("secret");
    await core.close();
  });

  it("a frame redirecting to a private address under deny is refused; the read goes on", async () => {
    const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const core = await testCore({ fetch: siteFetch, lookup, config: "network:\n  private_addresses: deny\n" });
    const before = count("/secret");
    const r = await readUrl(core, args("http://pub.example.test/fs-redirect", { mode: "full" }), TEST_SESSION);
    expect(count("/secret")).toBe(before);
    expect(r.steps.find((x) => x.step === "frames")).toMatchObject({ ok: true, detail: "1 of 2 same-origin frames fetched; 1 refused" });
    expect(r.markdown).toContain("ALPHA");
    await core.close();
  });
});

describe("readUrl: framesets and the cache guards (W1)", () => {
  const url = "http://pub.example.test/fs-redirect";
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const PRIVATE_DENY = ["network:", "  private_addresses: deny", ""].join("\n");

  it("a frame that redirected to a PC-side address makes the cached result PC-side: an attached session does not get it", async () => {
    const core = await testCore({ fetch: siteFetch, lookup });
    const first = await readUrl(core, args(url, { mode: "full" }), TEST_SESSION);
    expect(first.steps.find((x) => x.step === "frames")?.detail).toContain("1 of 2 same-origin frames fetched; 1 not HTML");
    expect((await readUrl(core, args(url, { mode: "full" }), TEST_SESSION)).cached).toBe(true);
    const attached = await readUrl(core, args(url, { mode: "full" }), ATTACHED);
    expect(attached.cached).not.toBe(true);
    await core.close();
  });

  it("after a switch to deny, a cached frameset whose frame redirected to a private address is not served", async () => {
    const core = await testCore({ fetch: siteFetch, lookup });
    await readUrl(core, args(url, { mode: "full" }), TEST_SESSION);
    expect((await readUrl(core, args(url, { mode: "full" }), TEST_SESSION)).cached).toBe(true);
    writeFileSync(core.paths.config, PRIVATE_DENY);
    core.config.reload();
    const before = count("/secret");
    const r = await readUrl(core, args(url, { mode: "full" }), TEST_SESSION);
    expect(r.cached).not.toBe(true);
    expect(count("/secret")).toBe(before);
    await core.close();
  });
});

describe("readUrl: waits, redirects, cache safety, admin page", () => {
  it("a rule's format applies only when the bytes say nothing clear: an HTML answer stays HTML, with a note", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.webRules.add("as_pdf", `id: as_pdf\nmatch:\n  hosts: [fmt.example.test]\nformat: pdf\n`);
    const r = await readUrl(core, args("http://fmt.example.test/article"), TEST_SESSION);
    const n = "the site rule as_pdf expects pdf, but the answer is html; read as html";
    expect(r.format).toBe("html");
    expect(r.notes[0]).toBe(n);
    expect(r.markdown.startsWith(`> Note: ${n}.\n\n`)).toBe(true);
    expect(r.markdown).toContain(PARA.trim());
    core.webRules.add("as_text", `id: as_text\nmatch:\n  hosts: [txt.example.test]\nformat: text\n`);
    const b = await readUrl(core, args("http://txt.example.test/blob"), TEST_SESSION);   // binary by its bytes: the rule decides
    expect(b.format).toBe("text");
    expect(b.notes).toEqual([]);
    await core.close();
  });

  it("the short-text note is first in notes and in the text, ahead of a site rule's format mismatch", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.webRules.add("short_pdf", `id: short_pdf
match:
  hosts: [short.example.test]
format: pdf
render: never
`);
    const r = await readUrl(core, args("http://short.example.test/short150"), TEST_SESSION);
    expect(r.notes[0]).toMatch(/^very little text \(150 chars\)/);
    expect(r.notes[1]).toBe("the site rule short_pdf expects pdf, but the answer is html; read as html");
    expect(r.markdown.startsWith(`> Note: ${r.notes[0]}.`)).toBe(true);
    await core.close();
  });

  it("follows a <meta refresh> of a page with little text once, as a step, through the same checks", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/refresh`), TEST_SESSION);
    expect(r).toMatchObject({ final_url: `${base}/article`, title: "Plain article" });
    expect(r.markdown).toContain(PARA.trim());
    expect(r.steps.map((s) => s.step)).toEqual(["fetch", "convert", "refresh", "fetch", "convert"]);
    expect(r.steps[2]).toEqual({ step: "refresh", via: "direct", ok: true, detail: `the page has a <meta refresh> to ${base}/article and little text; followed` });
    const loop = await readUrl(core, args(`${base}/refresh-loop`), TEST_SESSION);   // followed once only
    expect(loop.final_url).toBe(`${base}/refresh-loop2`);
    expect(loop.steps.filter((s) => s.step === "refresh")).toHaveLength(1);
    for (const path of ["/refresh-slow", "/refresh-long"]) {   // a delay over 5 s, or a page with text of its own: not followed
      const n = await readUrl(core, args(`${base}${path}`), TEST_SESSION);
      expect(n.final_url, path).toBe(`${base}${path}`);
      expect(n.steps.some((s) => s.step === "refresh"), path).toBe(false);
    }
    await core.close();
  });

  it("a <meta refresh> to a private address under deny is refused at that step", async () => {
    const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const core = await testCore({ fetch: siteFetch, lookup, config: "network:\n  private_addresses: deny\n" });
    const before = count("/secret");
    const e = await failure(readUrl(core, args("http://pub.example.test/refresh-private"), TEST_SESSION));
    expect(e.cause).toBe("blocked_by_policy");
    expect(e.extra.steps!.map((s) => `${s.step}:${s.ok}`)).toEqual(["fetch:true", "convert:true", "refresh:true", "fetch:false"]);
    expect(count("/secret")).toBe(before);
    await core.close();
  });

  it("a redirect without a usable Location is upstream_error, not content", async () => {
    const core = await testCore({ fetch: siteFetch });
    for (const [path, status] of [["/no-location", 302], ["/bad-location", 301]] as const) {
      const e = await failure(readUrl(core, args(`${base}${path}`), TEST_SESSION));
      expect(e, path).toMatchObject({ cause: "upstream_error", message: `the site answered a redirect (${status}) without a usable Location`, extra: { http_status: status } });
      expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "upstream_error", detail: `${status} without a usable Location`, code: "NO_LOCATION" }]);
    }
    await core.close();
  });

  it("a 429, or a 503 with Retry-After, is rate_limited with retry_in_s; a plain 503 is upstream_error", async () => {
    const core = await testCore({ fetch: siteFetch });
    const busy = await failure(readUrl(core, args(`${base}/busy`), TEST_SESSION));
    expect(busy).toMatchObject({ cause: "rate_limited", message: "the site answered 429: Too many requests; it asks to wait 30 s" });
    expect(busy.extra).toMatchObject({ retry_in_s: 30, http_status: 429 });
    expect(busy.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "rate_limited", detail: "429: Too many requests", code: "429" }]);
    // A wait of a few seconds that the site asks for is waited out, once.
    const moment = await readUrl(core, args(`${base}/moment`), TEST_SESSION);
    expect(moment.steps.map((x) => [x.step, x.ok])).toEqual([["fetch", false], ["fetch", true], ["convert", true]]);
    const moments = await failure(readUrl(core, args(`${base}/moments`), TEST_SESSION));
    expect(moments).toMatchObject({ cause: "rate_limited", extra: { retry_in_s: 1 } });
    expect(moments.extra.steps).toHaveLength(2);
    const down = await failure(readUrl(core, args(`${base}/down`), TEST_SESSION));
    expect(down).toMatchObject({ cause: "rate_limited", extra: { retry_in_s: 120, http_status: 503 } });
    const broken = await failure(readUrl(core, args(`${base}/broken`), TEST_SESSION));
    expect(broken.cause).toBe("upstream_error");
    expect(broken.extra.retry_in_s).toBeUndefined();
    await core.close();
  });

  it("an attached session is refused at a redirect to a PC-side address, even under allow, and the address is never asked", async () => {
    const core = await testCore({ fetch: siteFetch });
    const before = count("/secret");
    const e = await failure(readUrl(core, args("http://pub.example.test/to-private"), ATTACHED));
    expect(e.cause).toBe("bad_request");
    expect(e.message).toBe(`${PC_SIDE_REFUSAL} (the site redirected to 127.0.0.1)`);
    expect(e.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "bad_request", detail: e.message, code: "BAD_REQUEST" }]);
    expect(count("/secret")).toBe(before);
    await core.close();
  });

  it("a result a local session read from a PC-side address is not served to an attached session from the cache", async () => {
    const core = await testCore({ fetch: siteFetch });
    const local = await readUrl(core, args("http://pub.example.test/to-private"), TEST_SESSION);
    expect(local.markdown).toBe("secret");
    expect((await readUrl(core, args("http://pub.example.test/to-private"), TEST_SESSION)).cached).toBe(true);
    const before = count("/secret");
    const e = await failure(readUrl(core, args("http://pub.example.test/to-private"), ATTACHED));
    expect(e.message).toMatch(/the site redirected to 127\.0\.0\.1/);
    expect(count("/secret")).toBe(before);
    // A public result is shared with attached sessions.
    await readUrl(core, args("http://pub.example.test/article"), TEST_SESSION);
    expect((await readUrl(core, args("http://pub.example.test/article"), ATTACHED)).cached).toBe(true);
    await core.close();
  });

  it("after a switch to network.private_addresses: deny, a cached result from a private address is not served", async () => {
    // lan.example.test is a public-looking name that resolves to a LAN address.
    const lookup = async (host: string) => [{ address: host.startsWith("lan.") ? "192.168.0.20" : "93.184.216.34", family: 4 }];
    const core = await testCore({ fetch: siteFetch, lookup });
    expect((await readUrl(core, args("http://pub.example.test/to-private"), TEST_SESSION)).markdown).toBe("secret");
    expect((await readUrl(core, args("http://pub.example.test/to-private"), TEST_SESSION)).cached).toBe(true);
    await readUrl(core, args("http://lan.example.test/article"), TEST_SESSION);
    expect((await readUrl(core, args("http://lan.example.test/article"), TEST_SESSION)).cached).toBe(true);
    // A public result stays cached across the switch.
    await readUrl(core, args("http://pub.example.test/article"), TEST_SESSION);
    writeFileSync(core.paths.config, "network:\n  private_addresses: deny\n");
    core.config.reload();
    const before = count("/secret");
    const e = await failure(readUrl(core, args("http://pub.example.test/to-private"), TEST_SESSION));
    expect(e.cause).toBe("blocked_by_policy");
    expect(count("/secret")).toBe(before);
    expect(await failure(readUrl(core, args("http://lan.example.test/article"), TEST_SESSION))).toMatchObject({ cause: "blocked_by_policy" });
    expect((await readUrl(core, args("http://pub.example.test/article"), TEST_SESSION)).cached).toBe(true);
    await core.close();
  });

  it("an attached session is refused when a site rule rewrites to a PC-side address, before any request", async () => {
    const fetch = vi.fn<FetchLike>(siteFetch);
    const core = await testCore({ fetch });
    core.webRules.add("to_pc", { id: "to_pc", match: { hosts: ["rw.example.test"], paths: ["/{x}"] }, rewrite: `${base}/{x}` });
    const e = await failure(readUrl(core, args("http://rw.example.test/article"), ATTACHED));
    expect(e).toMatchObject({ cause: "bad_request", message: `${PC_SIDE_REFUSAL} (the site rule to_pc points to 127.0.0.1)` });
    expect(e.extra.steps).toEqual([{ step: "rule", via: "to_pc", ok: true, detail: `address rewritten to ${base}/article` }]);
    expect(fetch).not.toHaveBeenCalled();
    await core.close();
  });

  it("refuses this daemon's admin page as the address, as a rewrite and as a redirect, like the pipeline does", async () => {
    const core = await testCore({ fetch: siteFetch });
    core.selfOrigins = new Set([originOf(base)]);
    blockAdminRequests(core);
    const admin = { cause: "blocked_by_policy", extra: { setting: "admin_page" } };
    const before = hits.length;
    const direct = await failure(readUrl(core, args(`${base}/?t=one-time`), TEST_SESSION));
    expect(direct).toMatchObject(admin);
    expect(direct.message).toBe(`${originOf(base)} is this computer's ${BRAND.product} admin page; the web reader cannot send requests to it. Nothing was sent.`);
    expect(direct.extra.next_steps?.length).toBe(1);
    core.webRules.add("to_admin", { id: "to_admin", match: { hosts: ["rw.example.test"], paths: ["/{x}"] }, rewrite: `${base}/{x}` });
    expect(await failure(readUrl(core, args("http://rw.example.test/article"), TEST_SESSION))).toMatchObject(admin);
    expect(hits.length).toBe(before);
    const hop = await failure(readUrl(core, args("http://pub.example.test/to-private"), TEST_SESSION));
    expect(hop).toMatchObject(admin);
    expect(hop.extra.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "blocked_by_policy", detail: hop.message, code: "BLOCKED_BY_POLICY" }]);
    expect(hits.slice(before)).toEqual(["/to-private"]);   // the redirect target was never asked
    await core.close();
  });

  it("caches neither bot-check nor login pages, but does cache a low-text page", async () => {
    const core = await testCore({ fetch: siteFetch });
    for (const [path, reason] of [["/botcheck", "bot-check page"], ["/login", "login page"]] as const) {
      const before = count(path);
      const r = await readUrl(core, args(`${base}${path}`), TEST_SESSION);
      expect(r.notes).toContain(`the page needs a browser (${reason})`);
      await readUrl(core, args(`${base}${path}`), TEST_SESSION);
      expect(count(path), path).toBe(before + 2);
    }
    const before = count("/spa");
    await readUrl(core, args(`${base}/spa`), TEST_SESSION);
    expect((await readUrl(core, args(`${base}/spa`), TEST_SESSION)).cached).toBe(true);
    expect(count("/spa")).toBe(before + 1);
    await core.close();
  });

  it("render: always gives the render step and Note with its reason, and clearing on a rule change drops the cache", async () => {
    const core = await testCore({ fetch: siteFetch });
    const r = await readUrl(core, args(`${base}/article`, { render: "always" }), TEST_SESSION);
    expect(r.steps).toContainEqual({ step: "render", via: "none", ok: false, cause: "unreachable", detail: "no renderer is set up" });
    expect(r.markdown.startsWith("> Note: rendering failed (no renderer is set up); this is the server HTML only.\n\n")).toBe(true);
    expect(r.notes).toContain("the page needs a browser (render: always was asked)");
    // No renderer set up holds for the next 5 minutes too: this fallback is cached.
    expect((await readUrl(core, args(`${base}/article`, { render: "always" }), TEST_SESSION)).cached).toBe(true);
    core.webRules.add("other", { id: "other", match: { hosts: ["other.example.test"] } });
    expect((await readUrl(core, args(`${base}/article`, { render: "always" }), TEST_SESSION)).cached).toBeUndefined();
    await core.close();

    // A browser read that failed for a passing reason (a timeout) is tried again on the next call, not served from the cache.
    let calls = 0;
    const flaky = await testCore({ fetch: siteFetch, renderers: [{ id: "local", label: "this computer's browser", render: async () => { calls++; throw new SonbalError("unreachable", "the page did not load within 30 s"); } }] });
    await readUrl(flaky, args(`${base}/article`, { render: "always" }), TEST_SESSION);
    expect((await readUrl(flaky, args(`${base}/article`, { render: "always" }), TEST_SESSION)).cached).toBeUndefined();
    expect(calls).toBe(2);
    await flaky.close();
  });
});

describe("readUrl: what to do after a failed conversion or a size limit (next_steps)", () => {
  const advice = async (core: Awaited<ReturnType<typeof testCore>>, url: string) => {
    const e = await failure(readUrl(core, args(url), TEST_SESSION));
    return { e, env: webFailure(e) as unknown as { cause: string; next_steps: string[]; setting?: string } };
  };

  it("HWP 5: a converter module that cannot be installed is said, with trying again later or keeping the file", async () => {
    // The npm registry is out of reach here (no test downloads the real module).
    const noRegistry: FetchLike = (url, init) => (new URL(url).hostname === new URL(HWPJS.tarball).hostname
      ? Promise.reject(new TypeError("fetch failed (ENOTFOUND)")) : siteFetch(url, init));
    const core = await testCore({ fetch: noRegistry });
    const { e, env } = await advice(core, `${base}/old.hwp`);
    expect(e.cause).toBe("unreachable");
    expect(e.message).toContain(`could not install the ${HWPJS.name}@${HWPJS.version} module`);
    expect(e.extra.steps).toContainEqual(expect.objectContaining({ step: "convert", via: "hwp", ok: false }));
    expect(env.next_steps).toEqual([CONVERTER_FAILED_ADVICE]);
    await core.close();
  });

  it("a binary file and a damaged PDF: save_original keeps the file as is", async () => {
    const core = await testCore({ fetch: siteFetch });
    for (const path of ["/blob", "/bad.pdf"]) {
      const { e, env } = await advice(core, `${base}${path}`);
      expect(e.cause, path).toBe("bad_request");
      expect(env.next_steps, path).toEqual([KEEP_FILE_ADVICE]);
    }
    await core.close();
  });

  it("an answer over web.max_bytes names the setting and how to raise it", async () => {
    const core = await testCore({ fetch: siteFetch, config: "web:\n  max_bytes: 1048576\n" });
    const { env } = await advice(core, `${base}/big.bin`);
    expect(env).toMatchObject({ cause: "bad_request", setting: "web.max_bytes" });
    expect(env.next_steps).toEqual(['Raise the limit: config(action: "set", key: "web.max_bytes", value: <bytes, more than 1200000>), or web.max_bytes in config.yaml; then call again.']);
    await core.close();
  });

  it("a conversion that ran out of time: try again later (the advice is set where the time limit fires)", async () => {
    const e = new SonbalError("upstream_error", "converting the pdf took longer than 60 s", { next_steps: [CONVERT_TIMEOUT_ADVICE] });
    expect((webFailure(e) as unknown as { next_steps: string[] }).next_steps).toEqual([CONVERT_TIMEOUT_ADVICE]);
    expect(CONVERT_TIMEOUT_ADVICE).toMatch(/^Try again later; /);
  });
});

describe("isPcSideAddress", () => {
  it("knows loopback, private and link-local addresses, dotless hosts and local suffixes", () => {
    for (const u of ["http://localhost/", "http://app.localhost/", "http://127.0.0.1/", "http://[::1]/", "http://10.1.2.3/", "http://172.16.0.1/",
      "http://192.168.1.1/", "http://169.254.169.254/", "http://[fe80::1]/", "http://[fd00::1]/", "http://nas/", "http://printer.local/",
      "http://router.lan/", "http://svc.internal/", "http://LOCALHOST./", "http://nas.home.arpa/"]) {
      expect(isPcSideAddress(new URL(u)), u).toBe(true);
    }
    for (const u of ["https://example.com/", "http://8.8.8.8/", "http://[2606:4700::1111]/", "https://local.example.com/", "https://internal.example.com/"]) {
      expect(isPcSideAddress(new URL(u)), u).toBe(false);
    }
  });
});
