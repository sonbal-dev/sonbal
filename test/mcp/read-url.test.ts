// read_url and read_image through the toolset against a fake site on loopback: the answer envelope, character
// paging over the cache, image blocks, .md and original saving (here and on an attached PC), failures.
import { randomBytes } from "node:crypto";
import { PNG as PngImage } from "pngjs";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createJobHandlers, ReadGrants } from "../../src/attach/handlers.js";
import { globalFetch } from "../../src/core/http.js";
import { saveAnswer, saveOriginal } from "../../src/core/save.js";
import type { FetchLike } from "../../src/core/types.js";
import { Session } from "../../src/mcp/session.js";
import { Toolset } from "../../src/mcp/toolset.js";
import type { Renderer } from "../../src/web/render-types.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { JobHub } from "../../src/server/jobs.js";
import { VERSION } from "../../src/version.js";
import { fakeClock } from "../helpers/clock.js";
import { fakePc } from "../helpers/fake-pc.js";
import { connect, text, type Connected } from "../helpers/mcp.js";
import { testCore } from "../helpers/test-core.js";

const PDF = new Uint8Array(readFileSync(new URL("../fixtures/web/one-page.pdf", import.meta.url)));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3]);
const PARA = "This paragraph is part of a plain article served by the fake site, long enough to read as real content. ";
const ARTICLE = `<!doctype html><html><head><title>Plain article</title></head><body>
<article><h1>Plain article</h1>${Array.from({ length: 8 }, (_, i) => `<p>${PARA}${i}</p>`).join("")}
<p><img src="/img/a.png" alt="a"> <img src="/img/not-image" alt="b"> <img src="/img/c.png" alt="c"></p></article></body></html>`;
/** About 60,000 characters of plain text in paragraphs: more than one default page. */
const LONG = Array.from({ length: 600 }, (_, i) => `Paragraph ${i}. ${"word ".repeat(18)}`).join("\n\n");

let shrunk = false;
const hits: string[] = [];
type Handler = (q: IncomingMessage, s: ServerResponse) => void;
const send = (status: number, headers: Record<string, string>, body: string | Uint8Array): Handler => (_q, s) => { s.writeHead(status, headers); s.end(body); };
const routes: Record<string, Handler> = {
  "/article": send(200, { "content-type": "text/html; charset=utf-8" }, ARTICLE),
  "/linked": send(200, { "content-type": "text/html; charset=utf-8" }, `<!doctype html><html><head><title>Linked</title></head><body><article><h1>Linked</h1>
<p>${PARA}See <a href="/wiki/%EC%84%9C%EC%9A%B8">서울</a> and <a href="https://other.test/x?utm_source=feed&amp;id=3">other</a>.</p><p>${PARA}</p><p>${PARA}</p></article></body></html>`),
  "/long.txt": send(200, { "content-type": "text/plain; charset=utf-8" }, LONG),
  "/shrinks.txt": (q, s) => send(200, { "content-type": "text/plain" }, shrunk ? "short now" : LONG)(q, s),
  "/img/a.png": send(200, { "content-type": "image/png" }, PNG),
  "/img/c.png": send(200, { "content-type": "image/png" }, PNG),
  "/img/not-image": send(200, { "content-type": "text/html" }, "<html><body>not an image</body></html>"),
  "/report": send(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.pdf" }, PDF),
  "/long.pdf.txt": send(200, { "content-type": "text/plain; charset=utf-8", "content-disposition": "attachment; filename=long.txt" }, LONG),
  "/huge.bin": send(200, { "content-type": "application/octet-stream" }, new Uint8Array(21 * 1048576)),
  "/big.png": send(200, { "content-type": "image/png", "content-length": String(PNG.length + 2_000_000) }, Buffer.concat([PNG, Buffer.alloc(2_000_000)])),
  // Noise does not compress: a real 800×600 PNG of about 1.9 MB, within 2000 px, so nothing shrinks it.
  "/img/noisy.png": (_q, s) => { const p = new PngImage({ width: 800, height: 600 }); randomBytes(p.data.length).copy(p.data); s.writeHead(200, { "content-type": "image/png" }); s.end(PngImage.sync.write(p)); },
  "/img/wide.png": (_q, s) => { const p = new PngImage({ width: 2600, height: 100 }); p.data.fill(255); s.writeHead(200, { "content-type": "image/png" }); s.end(PngImage.sync.write(p)); },
  "/table": send(200, { "content-type": "text/html; charset=utf-8" }, `<!doctype html><html><head><title>People</title></head><body><article><h1>People</h1><p>${PARA}</p><p>${PARA}</p><p>${PARA}</p><h2>Since 1945</h2>
<table><tr><th>연도 (년)</th><th>인구(명)</th><th>출생자수</th></tr>${[[1945, "16,695,819", "544,786"], [2020, "51,836,239", "272,337"], [2021, "51,744,876", "260,562"], [2022, "51,628,117", "249,186"]].map((r) => `<tr>${r.map((v) => `<td>${v}</td>`).join("")}</tr>`).join("")}</table></article></body></html>`),
  "/missing": send(404, { "content-type": "text/html" }, "<html><body><h1>Not here</h1></body></html>"),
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

/** *.example.test names go to the fake site (an attached session may not read loopback addresses on the hub). */
const siteFetch: FetchLike = (url, init) => {
  const u = new URL(url);
  if (u.hostname.endsWith(".example.test")) { u.hostname = "127.0.0.1"; u.port = String(port); }
  return globalFetch(u.toString(), init);
};

const links: AdminLinks = { secretUrl: () => "http://127.0.0.1:7662/?t=x", open: vi.fn(async () => true), adminUrl: () => "http://127.0.0.1:7662/?t=a", approvalUrl: () => "http://127.0.0.1:7662/?t=p" };
const clock = fakeClock();
async function tc(o: { route?: "local" | "remote" | "attached"; jobs?: JobHub } = {}): Promise<Connected> {
  let me: Connected | undefined;
  const c = await connect({
    core: { fetch: siteFetch, clock },
    route: o.route ?? "local",
    register: (ts, k) => {
      if (o.jobs) k.nodeJobs = o.jobs;
      registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [me!.session] });
    },
  });
  me = c;
  if (o.route === "attached") { c.session.info.node = "n1"; c.session.info.pc = "pc-n1"; }
  return c;
}
const parse = (r: CallToolResult) => JSON.parse(text(r));
const imagesOf = (r: CallToolResult) => r.content.filter((b) => b.type === "image") as Array<{ type: "image"; data: string; mimeType: string }>;

describe("read_url", () => {
  it("answers with the Markdown and its metadata, pages by characters, and is audited", async () => {
    const c = await tc();
    const r = await c.call("read_url", { url: `${base}/article` });
    expect(r.content).toHaveLength(1);
    const e = parse(r);
    expect(e).toMatchObject({ ok: true, source: "web", final_url: `${base}/article`, title: "Plain article", format: "html", via: "direct", notes: [] });
    expect(e.cached).toBeUndefined();
    expect(e.retrieved_at).toMatch(/[+-]\d\d:\d\d$/);   // local time with its offset
    expect(e.paging).toBeUndefined();
    expect(e.steps.map((s: { step: string }) => s.step)).toEqual(["fetch", "convert"]);
    expect(e.data).toContain(PARA.trim());
    expect(e.page).toEqual({ offset: 0, total_chars: e.data.length });
    expect(typeof e.audit_id).toBe("string");
    const [rec] = (await c.core.audit.query({})).filter((a) => a.tool === "read_url");
    expect(rec).toMatchObject({ effect: "read", result: { ok: true } });
    expect(rec!.note).toContain(`"url":"${base}/article"`);
    const listed = (await c.client.listTools()).tools.find((t) => t.name === "read_url")!;
    expect(Object.keys(listed.inputSchema.properties!).sort()).toEqual(
      ["fresh", "images", "links", "max_chars", "max_images", "mode", "offset", "render", "save", "save_original", "search", "table", "url", "via"].sort(),
    );
    expect(listed.annotations?.readOnlyHint).toBe(true);
  });

  it("links: short (default) decodes addresses and keeps them absolute; none keeps the text; full keeps them as converted", async () => {
    const c = await tc();
    const short = parse(await c.call("read_url", { url: `${base}/linked` })).data as string;
    expect(short).toContain(`[서울](${base}/wiki/서울)`);
    expect(short).toContain("[other](https://other.test/x?id=3)");
    expect(parse(await c.call("read_url", { url: `${base}/linked`, links: "none" })).data).toContain("See 서울 and other.");
    expect(parse(await c.call("read_url", { url: `${base}/linked`, links: "full" })).data).toContain(`[서울](${base}/wiki/%EC%84%9C%EC%9A%B8)`);
  });

  it("read_image shrinks an image over 2000 px on its long side and says so in its steps", async () => {
    const c = await tc();
    const r = await c.call("read_image", { url: `${base}/img/wide.png` });
    const [img] = imagesOf(r);
    const back = PngImage.sync.read(Buffer.from(img!.data, "base64"));
    expect([back.width, back.height]).toEqual([2000, 77]);
    expect(parse(r).steps.at(-1)).toMatchObject({ step: "fit", ok: true, detail: expect.stringContaining("shrunk from 2600×100") });
  });

  it("offset calls page through the cached text without fetching again; numeric strings are taken", async () => {
    const c = await tc();
    const before = count("/long.txt");
    let offset: unknown = 0;
    let joined = "";
    let calls = 0;
    for (;;) {
      const e = parse(await c.call("read_url", { url: `${base}/long.txt`, offset, max_chars: "20000" }));
      expect(e.ok).toBe(true);
      expect(e.notes).toEqual([]);
      joined += e.data;
      calls++;
      if (e.page.next_offset === undefined) break;
      expect(e.data.endsWith("\n\n")).toBe(true);   // cut at a paragraph break
      offset = String(e.page.next_offset);
    }
    expect(joined).toBe(LONG);
    expect(calls).toBeGreaterThan(2);
    expect(count("/long.txt")).toBe(before + 1);
  });

  it("where and fields narrow the table asked for, also in the saved file and a batch; a wrong column names the right ones", async () => {
    const c = await tc(), url = `${base}/table`;
    const ask = async (args: Record<string, unknown>) => parse(await c.call("read_url", { url, table: "1945", ...args }));
    const some = await ask({ where: { "연도": ">=2021" }, fields: ["연도", "인구"] });
    expect(some.data).toBe("## Since 1945\n\n| 연도 (년) | 인구(명) |\n| --- | --- |\n| 2021 | 51,744,876 |\n| 2022 | 51,628,117 |");
    expect(some.notes).toContain("2 of the table's 4 rows fit where");
    expect((await ask({ where: { order_by: "출생자수 desc 1" } })).data).toMatch(/\| 1945 \| 16,695,819 \| 544,786 \|$/);
    expect((await ask({ where: { group_by: "연도 max 출생자수", order_by: "출생자수 desc 1" } })).data).toBe("## Since 1945\n\n| 연도 (년) | rows | max_출생자수 |\n| --- | --- | --- |\n| 1945 | 1 | 544786 |");
    expect(await ask({ where: { group_by: "year" } })).toMatchObject({ ok: false, error: expect.stringContaining('no column "year"') });
    expect(await ask({ where: { year: 2021 } })).toMatchObject({ ok: false, cause: "bad_request", error: 'The table has no column "year". Its columns: 연도 (년), 인구(명), 출생자수.' });
    expect(JSON.stringify(parse(await c.call("batch", { calls: [{ tool: "read_url", args: { url, table: "1945", where: { "연도": 2022 } } }] })))).not.toContain("51,744,876");
    const saved = await ask({ where: { "연도": ">=2021" }, save: "people.csv" });
    expect(readFileSync(saved.data.saved, "utf8").replace(/^\uFEFF/, "").trim().split(/\r?\n/)).toHaveLength(3);
    const whole = parse(await c.call("read_url", { url, where: { "연도": ">=2021" } }));
    expect(whole.data).toContain("16,695,819");
    expect(whole.page.view_note).toMatch(/NOT applied/);
    expect(JSON.stringify(parse(await c.call("batch", { calls: [{ tool: "read_url", args: { url, where: { "연도": 2022 } } }] })))).toContain("NOT applied");
  });
  it("search: only the places with the words, an offset that reads on from there, also in a batch; nothing found says so", async () => {
    const c = await tc();
    const url = `${base}/long.txt`;
    const e = parse(await c.call("read_url", { url, search: "paragraph 321." }));
    expect(e.data).toMatch(/^\[offset \d+\]\nParagraph 321\. word/);
    expect(e.data.length).toBeLessThan(200);
    expect(e.notes.join(" ")).toContain(`1 place with "paragraph 321.", in the text of ${LONG.length.toLocaleString("en-US")} characters`);
    const at = Number(/\d+/.exec(e.data)![0]);
    expect(parse(await c.call("read_url", { url, offset: at, max_chars: 4000 })).data.startsWith("Paragraph 321.")).toBe(true);
    expect(parse(await c.call("read_url", { url, search: "paragraph 9", offset: at, max_chars: 4000 })).data.startsWith("Paragraph 321.")).toBe(true);
    const b = parse(await c.call("batch", { calls: [{ tool: "read_url", args: { url, search: "paragraph 5." } }] }));
    expect(b.data[0].data).toContain("Paragraph 5.");
    expect(parse(await c.call("read_url", { url, max_chars: 4000 })).page.one_point).toContain("search");
    const none = parse(await c.call("read_url", { url, search: "zebra" }));
    expect(none).toMatchObject({ ok: true, data: "" });
    expect(none.notes.join(" ")).toContain("stands nowhere");
    // Where it is answered: the topic's own source when one is known, else a search of the web.
    expect(none.notes.join(" ")).toContain("https://html.duckduckgo.com/html/?q=zebra");
    const known = parse(await c.call("read_url", { url, search: "근로장려금" }));
    expect(known.notes.join(" ")).toContain("cntntsId=7783");
    expect(known.notes.join(" ")).not.toContain("search.naver.com");
  });

  it("fresh: true re-reads with the first part only; offset calls with the same arguments page through the cache (one fetch)", async () => {
    const c = await tc();
    await c.call("read_url", { url: `${base}/long.txt`, max_chars: 20_000 });   // a cached copy that fresh must skip
    const before = count("/long.txt");
    let offset = 0;
    let joined = "";
    for (;;) {
      const e = parse(await c.call("read_url", { url: `${base}/long.txt`, fresh: true, offset, max_chars: 20_000 }));
      expect(e.ok).toBe(true);
      expect(e.cached).toBe(offset > 0 ? true : undefined);   // false is left out
      if (offset === 0) expect(e.page.hint).toContain("fresh");
      joined += e.data;
      if (e.page.next_offset === undefined) break;
      offset = e.page.next_offset;
    }
    expect(joined).toBe(LONG);
    expect(count("/long.txt")).toBe(before + 1);
  });

  it("an offset call after the cache expired reads again and says so; a page that shrank gives its last part with a note", async () => {
    const c = await tc();
    shrunk = false;
    const first = parse(await c.call("read_url", { url: `${base}/shrinks.txt` }));
    const next = first.page.next_offset as number;
    expect(next).toBeGreaterThan(0);
    clock.advance(6 * 60_000);
    const again = parse(await c.call("read_url", { url: `${base}/shrinks.txt`, offset: next }));
    expect(again.cached).toBeUndefined();
    expect(again.notes).toEqual(["re-read (content may have changed)"]);
    expect(again.page.offset).toBe(next);
    clock.advance(6 * 60_000);
    shrunk = true;
    const gone = parse(await c.call("read_url", { url: `${base}/shrinks.txt`, offset: next }));
    expect(gone.ok).toBe(true);
    expect(gone.data).toBe("short now");
    expect(gone.notes).toEqual(["re-read (content may have changed)", "offset is past the end (9 characters); showing the last part"]);
    expect(gone.page).toEqual({ offset: 0, total_chars: 9 });
    shrunk = false;
  });

  it("images: attach adds image blocks after the text; an image that cannot be read is a note, and max_images limits them", async () => {
    const c = await tc();
    const r = await c.call("read_url", { url: `${base}/article`, images: "attach" });
    expect(r.content[0]!.type).toBe("text");
    const blocks = imagesOf(r);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });
    const e = parse(r);
    expect(e._images).toBeUndefined();
    expect(text(r)).not.toContain(PNG.toString("base64"));
    expect(e.images_attached).toEqual([`${base}/img/a.png`, `${base}/img/c.png`]);
    expect(e.notes).toEqual([expect.stringMatching(new RegExp(`^image ${base}/img/not-image was not attached: not an image this takes .*html`))]);

    const one = await c.call("read_url", { url: `${base}/article`, images: "attach", max_images: "1" });
    expect(imagesOf(one)).toHaveLength(1);
    expect(parse(one).notes).toEqual(["2 more images not attached (max_images 1; their links are in the text)"]);
    const later = await c.call("read_url", { url: `${base}/article`, images: "attach", offset: 10 });
    expect(imagesOf(later)).toHaveLength(0);
    expect(parse(later).notes).toContain("images are attached to the first part only (offset 0)");
    expect(parse(await c.call("read_url", { url: `${base}/article`, images: "attach", max_images: 9 }))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("save: \"page.md\" writes the whole Markdown", async () => {
    const c = await tc();
    const whole = parse(await c.call("read_url", { url: `${base}/long.txt`, max_chars: 140_000 })).data as string;
    expect(whole).toBe(LONG);
    const e = parse(await c.call("read_url", { url: `${base}/long.txt`, save: "page.md" }));
    expect(e).toMatchObject({ ok: true, data: { saved: join(c.core.paths.workspace, "page.md"), chars: LONG.length } });
    expect(e.page).toBeUndefined();
    expect(readFileSync(join(c.core.paths.workspace, "page.md"), "utf8")).toBe(LONG);
  });

  it("save_original writes the received bytes with the extension of its format, or under its own (Korean) name in a folder", async () => {
    const c = await tc();
    const e = parse(await c.call("read_url", { url: `${base}/report`, save_original: "doc" }));
    expect(e).toMatchObject({ ok: true, format: "pdf", saved_original: { saved: join(c.core.paths.workspace, "doc.pdf"), bytes: PDF.length, received_name: "보고서.pdf", mime: "application/pdf" } });
    expect(Buffer.from(readFileSync(join(c.core.paths.workspace, "doc.pdf"))).equals(Buffer.from(PDF))).toBe(true);
    expect(e.data).toContain("Sonbal PDF fixture");
    const own = parse(await c.call("read_url", { url: `${base}/report`, save_original: "reports/" }));
    expect(own.saved_original.saved).toBe(join(c.core.paths.workspace, "reports", "보고서.pdf"));
    const again = parse(await c.call("read_url", { url: `${base}/report`, save_original: "doc.pdf" }));
    expect(again.saved_original.saved).toBe(join(c.core.paths.workspace, "doc-1.pdf"));   // never overwritten
    // true (a flag; often coerced to "true") keeps the received name, not a file called "true".
    const flag = parse(await c.call("read_url", { url: `${base}/report`, save_original: true }));
    expect(flag.saved_original?.saved, JSON.stringify(flag).slice(0, 400)).toBe(join(c.core.paths.workspace, "보고서.pdf"));
  });

  it("a save_original that can never work is refused before anything is fetched", async () => {
    const before = count("/report");
    const local = await tc();
    expect(parse(await local.call("read_url", { url: `${base}/report`, save_original: "../out" }))).toMatchObject({ ok: false, cause: "bad_request" });
    const remote = await tc({ route: "remote" });
    expect(parse(await remote.call("read_url", { url: `${base}/report`, save_original: "doc" }))).toMatchObject({ ok: false, cause: "bad_request" });
    for (const r of [
      parse(await local.call("read_url", { url: `${base}/report`, save_original: "../out" })),
      parse(await local.call("read_url", { url: `${base}/report`, max_images: 0 })),
    ]) {
      expect(r).toMatchObject({ ok: false, source: "web", steps: [] });
      expect(r.next_steps.length).toBeGreaterThan(0);
    }
    expect(count("/report")).toBe(before);
  });

  it("save_original with offsets: the file is saved with the first part, the rest come from the cache (one fetch, one file)", async () => {
    const c = await tc();
    const before = count("/long.pdf.txt");
    let offset = 0;
    let joined = "";
    for (;;) {
      const e = parse(await c.call("read_url", { url: `${base}/long.pdf.txt`, save_original: "kept", offset, max_chars: 20_000 }));
      expect(e.ok).toBe(true);
      if (offset === 0) {
        expect(e.saved_original.saved).toBe(join(c.core.paths.workspace, "kept.txt"));
        expect(e.page.hint).toContain("save_original and images: attach apply to the first part only");
      } else {
        expect(e.saved_original).toBeUndefined();
        expect(e.cached).toBe(true);
        expect(e.notes).toEqual(["the original is saved with the first part (offset 0) only"]);
      }
      joined += e.data;
      if (e.page.next_offset === undefined) break;
      offset = e.page.next_offset;
    }
    expect(joined).toBe(LONG);
    expect(count("/long.pdf.txt")).toBe(before + 1);
    expect(readdirSync(c.core.paths.workspace)).toEqual(["kept.txt"]);
  });

  it("a cached answer keeps the time of the read that filled the cache in retrieved_at", async () => {
    const c = await tc();
    const first = parse(await c.call("read_url", { url: `${base}/article`, mode: "full" }));
    clock.advance(60_000);
    const second = parse(await c.call("read_url", { url: `${base}/article`, mode: "full" }));
    expect(second.cached).toBe(true);
    expect(second.retrieved_at).toEqual(first.retrieved_at);
  });

  it("a failed read is ok:false with cause, error, steps and next_steps", async () => {
    const c = await tc();
    const e = parse(await c.call("read_url", { url: `${base}/missing` }));
    expect(e).toMatchObject({ ok: false, source: "web", cause: "upstream_error", http_status: 404 });
    expect(e.error).toContain("404");
    expect(e.steps).toEqual([{ step: "fetch", via: "direct", ok: false, cause: "upstream_error", detail: expect.stringContaining("404: Not here"), code: "404" }]);
    expect(e.next_steps).toEqual([expect.stringMatching(/^Check the address: the site says there is no such page\. .*search\.naver\.com/)]);
    expect(typeof e.audit_id).toBe("string");
    const bad = parse(await c.call("read_url", { url: "ftp://example.com/x" }));
    expect(bad).toMatchObject({ ok: false, cause: "bad_request", steps: [] });
    expect(bad.next_steps[0]).toContain('help("web")');
  });

  it("inside batch the text comes without the paging marker or image blocks", async () => {
    const c = await tc();
    const r = await c.call("batch", { calls: [{ tool: "read_url", args: { url: `${base}/article`, images: "attach" } }] });
    expect(imagesOf(r)).toHaveLength(0);
    const item = parse(r).data[0];
    expect(item).toMatchObject({ ok: true, tool: "read_url", format: "html" });
    expect(item.paging).toBeUndefined();
    expect(item._images).toBeUndefined();
    expect(item.images_note).toMatch(/only when read_url or read_image is called on its own/);
  });

  it("inside batch each read_url item is a part of its text: its own max_chars and offset, or a share of the batch's", async () => {
    const c = await tc();
    const shared = parse(await c.call("batch", { calls: [0, 1, 2].map(() => ({ tool: "read_url", args: { url: `${base}/long.txt` } })), max_chars: 30_000 }));
    expect(shared.page).toBeUndefined();   // all three parts fit in one answer
    for (const it of shared.data) {
      expect(it.page).toMatchObject({ offset: 0, next_offset: expect.any(Number), total_chars: LONG.length });
      expect(it.data.length).toBeLessThan(10_000);
      expect(LONG.startsWith(it.data)).toBe(true);
    }
    const own = parse(await c.call("batch", { calls: [{ tool: "read_url", args: { url: `${base}/long.txt`, max_chars: 4000, offset: 5000 } }] }));
    expect(own.data[0].page.offset).toBe(5000);
    expect(own.data[0].data.length).toBeLessThanOrEqual(4000);
    expect(LONG.slice(5000).startsWith(own.data[0].data)).toBe(true);
    // For other tools the length is the whole batch's: said, not refused.
    const other = parse(await c.call("batch", { calls: [{ tool: "status", args: { max_chars: 4000 } }] }));
    expect(other.data[0]).toMatchObject({ ok: true, batch_note: expect.stringContaining("next to calls") });
  });
});

describe("read_image", () => {
  it("returns a PNG as an image block, and refuses an HTML page with its format and size", async () => {
    const c = await tc();
    const r = await c.call("read_image", { url: `${base}/img/a.png` });
    expect(parse(r)).toMatchObject({ ok: true, source: "web", final_url: `${base}/img/a.png`, data: `image/png, ${PNG.length} bytes` });
    expect(imagesOf(r)).toEqual([{ type: "image", mimeType: "image/png", data: PNG.toString("base64") }]);
    const page = await c.call("read_image", { url: `${base}/article` });
    expect(imagesOf(page)).toHaveLength(0);
    const e = parse(page);
    expect(e).toMatchObject({ ok: false, cause: "bad_request" });
    expect(e.error).toMatch(/the answer is html \(text\/html, \d+(\.\d)? (bytes|KB)\)/);
  });

  it("refuses an image that is still over 1.2 MB once fetched (and shrunk where it could be), with its size", async () => {
    const c = await tc();
    const e = parse(await c.call("read_image", { url: `${base}/img/noisy.png` }));
    expect(e).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/^the image is \d\.\d MB, over 1\.2 MB, the most an image block takes/) });
    expect(e.setting).toBeUndefined();   // not about web.max_bytes
  });
});

describe("help and instructions", () => {
  it("help(\"web\") explains read_url and read_image; the instructions name read_url and stay under 4096 characters", async () => {
    const { HELP_TOPICS } = await import("../../src/mcp/help.js");
    const { INSTRUCTIONS } = await import("../../src/mcp/instructions.js");
    expect(HELP_TOPICS.web).toContain("read_image(url)");
    expect(HELP_TOPICS.web).toContain("next_offset");
    expect(HELP_TOPICS.overview).toContain('help("web")');
    expect(INSTRUCTIONS).toContain("read_url(url)");
    expect(INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
  });

  it("the instructions say to use read_url rather than curl, and to read one page of a site at a time (ruling R4)", async () => {
    const { HELP_TOPICS } = await import("../../src/mcp/help.js");
    const { INSTRUCTIONS } = await import("../../src/mcp/instructions.js");
    expect(INSTRUCTIONS).toContain("not curl or another HTTP client, for pages, files and JSON");
    expect(INSTRUCTIONS).toContain("it paces each site");
    expect(INSTRUCTIONS).toContain("One page of a site at a time.");
    expect(HELP_TOPICS.web).toContain("one request at a time per site");
    expect(HELP_TOPICS.web).toContain("blocked this network");
  });
});

describe("read_url from an attached session", () => {
  /** Fast deadlines: a job nobody answers fails after a few ms. */
  const quick = (): JobHub => new JobHub({ timers: { every: () => () => {}, after: (fn, ms) => { const t = setTimeout(fn, Math.min(ms, 2000)); return () => clearTimeout(t); } } });

  it("save_original sends the bytes as base64 in a save_file job, and the PC writes identical bytes; .md goes the same way", async () => {
    const pcCore = await testCore();
    const handlers = createJobHandlers({
      hubOrigin: "https://hub.example.test", notices: pcCore.notices, openUrl: async () => true,
      save: (data, name) => saveAnswer({ data, name, paths: pcCore.paths, config: pcCore.config.get(), redactor: pcCore.redactor, route: "local" }),
      saveOriginal: (bytes, name) => saveOriginal({ bytes, name, paths: pcCore.paths, config: pcCore.config.get(), route: "local" }),
      readGrants: new ReadGrants(), home: pcCore.paths.home,
    });
    const jobs = quick();
    const pc = fakePc(jobs, "n1", (job) => {
      handlers.save_file(job.args).then((data) => jobs.result("n1", job.id, { ok: true, data }), (err: Error) => jobs.result("n1", job.id, { ok: false, error: err.message }));
      return "silent";
    });
    const c = await tc({ route: "attached", jobs });
    const e = parse(await c.call("read_url", { url: "http://files.example.test/report", save_original: "doc" }));
    expect(e).toMatchObject({ ok: true, format: "pdf", saved_original: { saved: join(pcCore.paths.workspace, "doc.pdf"), bytes: PDF.length } });
    expect(pc.jobs[0]).toMatchObject({ kind: "save_file", args: { name: "doc.pdf", ext: ".pdf", encoding: "base64" } });
    expect(Buffer.from(pc.jobs[0]!.args.text as string, "base64").equals(Buffer.from(PDF))).toBe(true);
    expect(Buffer.from(readFileSync(join(pcCore.paths.workspace, "doc.pdf"))).equals(Buffer.from(PDF))).toBe(true);

    const md = parse(await c.call("read_url", { url: "http://files.example.test/article", save: "page.md" }));
    expect(md).toMatchObject({ ok: true, data: { saved: join(pcCore.paths.workspace, "page.md") } });
    expect(readFileSync(join(pcCore.paths.workspace, "page.md"), "utf8")).toContain(PARA.trim());
    expect(c.core.paths.workspace).not.toBe(pcCore.paths.workspace);
    await pcCore.close();
  });

  it("an original over 20 MB is not sent to the PC; the answer is kept and says why", async () => {
    const jobs = quick();
    const pc = fakePc(jobs, "n1", () => ({ ok: true, data: { saved: "x", bytes: 0 } }));
    const c = await tc({ route: "attached", jobs });
    const e = parse(await c.call("read_url", { url: "http://files.example.test/huge.bin", save_original: "big" }));
    expect(e.ok).toBe(true);
    expect(e.save_original_error).toMatchObject({ cause: "bad_request", error: "the file is 21 MB; an attached PC receives originals up to 20 MB" });
    expect(e.save_original_error.next_steps.length).toBeGreaterThan(0);
    expect(pc.jobs).toEqual([]);
  });

  it("with the PC gone, the answer is kept and says the original was not saved", async () => {
    const c = await tc({ route: "attached", jobs: quick() });
    const e = parse(await c.call("read_url", { url: "http://files.example.test/report", save_original: "doc" }));
    expect(e).toMatchObject({ ok: true, format: "pdf", save_original_error: { cause: "unreachable", received_name: "보고서.pdf" } });
    expect(e.data).toContain("Sonbal PDF fixture");
  });
});

describe("read_url progress through the tracker", () => {
  it("a render step reaches a client that asked for progress, once, and a step after the call ended sends nothing", async () => {
    vi.useFakeTimers();
    try {
      let late!: (m: string) => void;
      const renderer: Renderer = {
        id: "local", label: "this computer's browser",
        render: async (req) => {
          late = req.onProgress!;
          req.onProgress?.("preparing the browser module (3 MB to download)");
          return { final_url: req.url, status: 200, challenge: "none", kind: "html", html: `<html><body><article>${"<p>Rendered text of the page, long enough. </p>".repeat(20)}</article></body></html>` };
        },
      };
      const core = await testCore({ renderers: [renderer] });
      const toolset = new Toolset(core);
      registerCoreTools(toolset, core, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] });
      const sent: string[] = [];
      const r = await toolset.call("read_url", { url: "https://app.example.test/", via: "local" }, {
        session: new Session({ id: "s1", client: "x", route: "local", capabilities: {} }), requestId: 1, resent: false,
        progress: (p) => { sent.push(p.message); },
      });
      expect(JSON.parse(text(r))).toMatchObject({ ok: true, via: "local" });
      expect(sent).toEqual(["reading app.example.test in this computer's browser", "preparing the browser module (3 MB to download)"]);
      late("a launch that outlived the read");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
