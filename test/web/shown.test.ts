// What a read's answer spends on itself: the page's text comes first.
import { describe, expect, it } from "vitest";
import { addressShown, stepsShown } from "../../src/web/shown.js";
import { convert } from "../../src/web/convert/index.js";
import { render } from "../../src/core/envelope.js";
import { Redactor } from "../../src/core/redact.js";

describe("a read's answer", () => {
  it("gives an address with its letters, only where it is still the same address", () => {
    expect(addressShown("https://ko.wikipedia.org/wiki/%EC%84%9C%EC%9A%B8")).toBe("https://ko.wikipedia.org/wiki/서울");
    expect(addressShown("https://a.test/?q=%ED%95%9C%26b%2Fc")).toBe("https://a.test/?q=한%26b%2Fc");
    for (const same of ["https://a.test/x%20y", "https://a.test/%ED%95%9C%20%EA%B5%AD", "https://a.test/%C7%D1", "https://a.test/%E2%80%AEevil", "https://a.test/plain"]) expect(addressShown(same)).toBe(same);
  });

  it("keeps the times of the browser's stages out of the steps", () => {
    const steps = [{ step: "fetch", via: "direct", ok: true, detail: "200 text/html" }, { step: "render", via: "pc", ok: true, detail: "200 text/html; stages: load 1.2 s, text 3.4 s", stages: [{ stage: "load", ms: 1200 }] }] as never;
    expect(stepsShown(steps)).toEqual([{ step: "fetch", via: "direct", ok: true, detail: "200 text/html" }, { step: "render", via: "pc", ok: true, detail: "200 text/html" }]);
  });

  it("a small max_chars is the text's length, a large one the whole answer's", () => {
    const env = { ok: true, source: "web", format: "html", notes: ["n".repeat(900)], paging: "chars", data: "가나다라 ".repeat(20_000) } as never;
    const at = (max_chars: number) => { const t = render(env, { max_chars }, new Redactor()); return { all: t.length, text: (JSON.parse(t) as { data: string }).data.length }; };
    expect(at(2_000).text).toBeGreaterThan(1_990);
    expect(at(10_000).text).toBeGreaterThan(9_990);
    expect(at(40_000).all).toBeLessThanOrEqual(40_000);
  });

  it("letters of a picture font, invisible pictures and the bullets they leave are not text", async () => {
    const html = "<html><head><title>T</title></head><body><main><h1>Routes</h1><ul><li>\uE52E</li><li>\uE531 52 min</li></ul><p><img src='https://a.test/1x1-white.png'><img src='https://a.test/map.png' alt='map'></p><p>" + "Take the express line to the airport. ".repeat(20) + "</p></main></body></html>";
    const md = (await convert("html", new TextEncoder().encode(html), { url: "https://a.test/", mode: "auto" } as never, { inThread: true })).markdown;
    expect(md).not.toMatch(/[\uE000-\uF8FF]|1x1-white|^\s*-\s*$/m);
    expect(md).toContain("52 min");
    expect(md).toContain("map.png");
  });
});
