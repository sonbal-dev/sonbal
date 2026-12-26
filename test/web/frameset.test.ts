// fetchFrames and framesetSources (W1): the frames of a frameset page, same origin only, at most 8, guarded per address.
import { describe, expect, it, vi } from "vitest";
import { SonbalError } from "../../src/core/types.js";
import type { RawResponse } from "../../src/web/fetch.js";
import { FRAMES_FAILED, FRAMES_NONE, FRAMES_NOT_HTML, FRAMES_REFUSED, FRAMESET_MAX_FRAMES, contentFrames, fetchFrames, framesetSources } from "../../src/web/frameset.js";
import { PC_SIDE_REFUSAL } from "../../src/web/read.js";
import { testCore } from "../helpers/test-core.js";

const BASE = "https://site.example.com/dir/index.html";
const page = (body: string, status = 200, type = "text/html; charset=utf-8"): RawResponse => ({
  finalUrl: "", status, contentType: type.split(";")[0]!, contentTypeHeader: type, bytes: new TextEncoder().encode(body), redirects: [], elapsedMs: 1,
});

describe("framesetSources", () => {
  it("lists same-origin frame and iframe addresses in document order, resolved, deduped, without fragments", () => {
    const html = `<frameset cols="20%,*"><frame src="menu.html#top"><frame src="/body.html?a=1&amp;b=2">
      <frame src="menu.html"><iframe src="https://site.example.com/x"></iframe></frameset>`;
    expect(framesetSources(html, BASE)).toEqual({
      same: ["https://site.example.com/dir/menu.html", "https://site.example.com/body.html?a=1&b=2", "https://site.example.com/x"], other: 0,
    });
  });

  it("counts other-site frames, and skips about:blank, javascript: and data: and frames in comments", () => {
    const html = `<frameset><!-- <frame src="/hidden.html"> --><frame src="https://other.example.org/a"><frame src="about:blank">
      <frame src="javascript:void(0)"><frame src="data:text/html,x"><frame src="http://site.example.com/plain"><frame src="https://other.example.org/a#z"></frameset>`;
    expect(framesetSources(html, BASE)).toEqual({ same: [], other: 2 });   // another scheme is another origin
  });
});

describe("contentFrames", () => {
  const of = (html: string) => contentFrames(html, BASE);
  it("names the page's own frames that hold its text: named so, or as tall as a document", () => {
    expect(of('<p>Around</p><iframe class="law_static_content_frame" src="/law/5-2.html?v=1&amp;w=2" title="생활법령 본문: 신청"></iframe>')).toEqual(["https://site.example.com/law/5-2.html?v=1&w=2"]);
    expect(of('<iframe src="notice.html" style="width:100%;height:900px"></iframe><iframe src="b.html" height="700"></iframe>')).toEqual(["https://site.example.com/dir/notice.html", "https://site.example.com/dir/b.html"]);
  });
  it("leaves out other sites, hidden and small ones, helpers, comments, sign-in, scripts' text, and the page itself", () => {
    for (const tag of ['src="https://other.example.org/x" title="본문"', 'src="/a" title="본문" style="display:none"', 'src="/a" class="content" width="0"', 'src="/a" class="content" height="1"', 'hidden src="/a" class="content"',
      'src="/a" height="80"', 'src="/a" id="hiddenFrame" height="400"', 'src="/comment/list" height="800"', 'src="/a" title="로그인 내용" height="500"', 'title="본문"', 'src="index.html#top" title="본문"']) expect(of(`<iframe ${tag}></iframe>`), tag).toEqual([]);
    expect(of(`<script>var a = '<iframe src="/a" title="본문"></iframe>';</script><!-- <iframe src="/b" title="본문"></iframe> -->`)).toEqual([]);
    expect(of(Array.from({ length: 6 }, (_, i) => `<iframe src="/d${i}" class="content"></iframe>`).join(""))).toHaveLength(3);
  });
});

describe("fetchFrames", () => {
  const opts = (now: number, fetch: (u: string) => Promise<RawResponse>, hop: (u: string) => void = () => {}) => ({ hop, deadline: now + 30_000, fetch });

  it("fetches frames in order, reads nested framesets, and reports the counts", async () => {
    const core = await testCore();
    const site: Record<string, string> = {
      "https://site.example.com/dir/a.html": "<p>A</p>",
      "https://site.example.com/dir/inner.html": '<frameset><frame src="b.html"></frameset>',
      "https://site.example.com/dir/b.html": "<p>B</p>",
    };
    const fetch = vi.fn(async (u: string) => page(site[u] ?? "<p>none</p>"));
    const html = '<frameset><frame src="a.html"><frame src="inner.html"><frame src="https://other.example.org/z"></frameset>';
    const r = await fetchFrames(core, BASE, html, opts(core.clock.now(), fetch));
    expect(r.frames.map((f) => f.url)).toEqual(["https://site.example.com/dir/a.html", "https://site.example.com/dir/inner.html", "https://site.example.com/dir/b.html"]);
    expect(r.step).toEqual({ step: "frames", via: "direct", ok: true, detail: "3 of 3 same-origin frames fetched; 1 from other sites left for the browser" });
    expect(fetch).toHaveBeenCalledTimes(3);
    await core.close();
  });

  it("fetches at most 8 frames of 12 and says so", async () => {
    const core = await testCore();
    const fetch = vi.fn(async () => page("<p>x</p>"));
    const html = `<frameset>${Array.from({ length: 12 }, (_, i) => `<frame src="/f${i}.html">`).join("")}</frameset>`;
    const r = await fetchFrames(core, BASE, html, opts(core.clock.now(), fetch));
    expect(FRAMESET_MAX_FRAMES).toBe(8);
    expect(fetch).toHaveBeenCalledTimes(8);
    expect(r.frames).toHaveLength(8);
    expect(r.step.detail).toBe("8 of 12 same-origin frames fetched");
    await core.close();
  });

  it("leaves out a refused (hop), failed, non-2xx or non-HTML frame and goes on", async () => {
    const core = await testCore();
    const fetch = vi.fn(async (u: string) => {
      if (u.endsWith("/boom")) throw new SonbalError("unreachable", "boom");
      if (u.endsWith("/missing")) return page("<p>gone</p>", 404);
      if (u.endsWith("/pic")) return page("x", 200, "image/png");
      return page("<p>ok</p>");
    });
    const hop = (u: string): void => { if (u.endsWith("/admin")) throw new SonbalError("blocked_by_policy", "admin"); };
    const html = '<frameset><frame src="/admin"><frame src="/boom"><frame src="/missing"><frame src="/pic"><frame src="/fine"></frameset>';
    const r = await fetchFrames(core, BASE, html, opts(core.clock.now(), fetch, hop));
    expect(r.frames.map((f) => f.url)).toEqual(["https://site.example.com/fine"]);
    expect(r.step).toMatchObject({ ok: true, detail: `1 of 5 same-origin frames fetched; 1 ${FRAMES_REFUSED}, 2 ${FRAMES_FAILED}, 1 ${FRAMES_NOT_HTML}` });
    expect(fetch).not.toHaveBeenCalledWith("https://site.example.com/admin");
    await core.close();
  });

  it("is not ok when no frame was fetched, and stops at the deadline", async () => {
    const core = await testCore();
    const slow = vi.fn(() => new Promise<RawResponse>(() => {}));
    const t0 = Date.now();
    const r = await fetchFrames(core, BASE, '<frameset><frame src="/a"><frame src="/b"></frameset>', { hop: () => {}, deadline: core.clock.now() + 100, fetch: slow });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.frames).toEqual([]);
    expect(r.step).toMatchObject({ step: "frames", ok: false, detail: `0 of 2 same-origin frames fetched; 1 ${FRAMES_FAILED}`, code: FRAMES_NONE });
    expect(slow).toHaveBeenCalledTimes(1);   // the deadline passed with the first fetch
    expect((slow.mock.calls[0] as unknown as [string, AbortSignal])[1].aborted).toBe(true);   // and its fetch was told to stop
    await core.close();
  });

  it("a frames step that got no frame carries the first failure's code; an ok step has none", async () => {
    const core = await testCore();
    const net = new SonbalError("unreachable", "reset", { net: { kind: "reset", code: "ECONNRESET" } });
    const failing = vi.fn(async (u: string): Promise<RawResponse> => { if (u.endsWith("/a")) throw net; return page("no", 503); });
    const r = await fetchFrames(core, BASE, '<frameset><frame src="/a"><frame src="/b"></frameset>', opts(core.clock.now(), failing));
    expect(r.step).toMatchObject({ ok: false, code: "ECONNRESET" });
    const status = await fetchFrames(core, BASE, '<frameset><frame src="/b"></frameset>', opts(core.clock.now(), failing));
    expect(status.step).toMatchObject({ ok: false, code: "503" });
    const pics = await fetchFrames(core, BASE, '<frameset><frame src="/p"></frameset>', opts(core.clock.now(), async () => page("x", 200, "image/png")));
    expect(pics.step).toMatchObject({ ok: false, code: FRAMES_NONE });
    const fine = await fetchFrames(core, BASE, '<frameset><frame src="/p"></frameset>', opts(core.clock.now(), async () => page("<p>ok</p>")));
    expect(fine.step).not.toHaveProperty("code");
    await core.close();
  });

  it("a frame the read's checks refuse (an attached session's PC-side address) counts as refused, not failed", async () => {
    const core = await testCore();
    const fetch = vi.fn(async () => page("<p>ok</p>"));
    const hop = (u: string): void => { if (u.endsWith("/lan")) throw new SonbalError("bad_request", `${PC_SIDE_REFUSAL} (the site redirected to 192.168.0.5)`); };
    const r = await fetchFrames(core, BASE, '<frameset><frame src="/lan"></frameset>', opts(core.clock.now(), fetch, hop));
    expect(r.step).toMatchObject({ ok: false, detail: `0 of 1 same-origin frames fetched; 1 ${FRAMES_REFUSED}`, code: "BAD_REQUEST" });
    expect(fetch).not.toHaveBeenCalled();
    await core.close();
  });

  it("gives each fetch a signal that aborts with the read's signal", async () => {
    const core = await testCore();
    const ctl = new AbortController();
    let seen: AbortSignal | undefined;
    const fetch = vi.fn((_u: string, signal: AbortSignal) => { seen = signal; return new Promise<RawResponse>(() => {}); });
    const run = fetchFrames(core, BASE, '<frameset><frame src="/a"><frame src="/b"></frameset>', { hop: () => {}, deadline: core.clock.now() + 30_000, signal: ctl.signal, fetch });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen!.aborted).toBe(false);
    ctl.abort();
    const r = await run;
    expect(seen!.aborted).toBe(true);
    expect(r.frames).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);   // nothing more is fetched after the abort
    await core.close();
  });

  it("returns every address touched (frames, redirects, final addresses), also of a non-2xx answer", async () => {
    const core = await testCore();
    const fetch = vi.fn(async (u: string): Promise<RawResponse> => u.endsWith("/a")
      ? { ...page("<p>a</p>"), redirects: ["http://192.168.0.5/hop"], finalUrl: "http://192.168.0.5/final" }
      : { ...page("no", 404), finalUrl: u });
    const r = await fetchFrames(core, BASE, '<frameset><frame src="/a"><frame src="/b"></frameset>', opts(core.clock.now(), fetch));
    expect(r.visited).toEqual(["https://site.example.com/a", "http://192.168.0.5/hop", "http://192.168.0.5/final", "https://site.example.com/b", "https://site.example.com/b"]);
    await core.close();
  });

  it("resolves a nested frameset's sources against the frame's final address, and judges same origin against the page's", async () => {
    const core = await testCore();
    const fetch = vi.fn(async (u: string): Promise<RawResponse> => u === "https://site.example.com/a/start"
      ? { ...page('<frameset><frame src="part.html"><frame src="https://other.example.org/x"></frameset>'), finalUrl: "https://site.example.com/b/moved" }
      : page("<p>part</p>"));
    const r = await fetchFrames(core, BASE, '<frameset><frame src="/a/start"></frameset>', opts(core.clock.now(), fetch));
    expect(fetch.mock.calls.map((c) => c[0])).toEqual(["https://site.example.com/a/start", "https://site.example.com/b/part.html"]);
    expect(r.step.detail).toBe("2 of 2 same-origin frames fetched; 1 from other sites left for the browser");
    await core.close();
  });
});
