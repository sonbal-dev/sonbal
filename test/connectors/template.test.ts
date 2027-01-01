import { describe, expect, it } from "vitest";
import { evalCond, getPath, renderTemplate, renderTyped, renderValues } from "../../src/connectors/template.js";

describe("templates", () => {
  it("renders, filters and omits", () => {
    expect(renderTemplate("{{s|upper}}USDT", { s: "btc" })).toBe("BTCUSDT"); expect(renderTemplate("{{start}}", {})).toBeUndefined();
    expect(renderTemplate("{{n|default:10}}", {})).toBe("10"); expect(renderValues({ a: "{{x}}", b: "{{y}}" }, { x: 1 })).toEqual({ a: "1" });
    expect(renderTemplate("{{secret.api_key}}", {})).toBe("{{secret.api_key}}");
  });
  it("handles lower, spacing and partial templates", () => {
    expect(renderTemplate("{{ s | lower }}", { s: "ABC" })).toBe("abc");
    expect(renderTemplate("/x/{{a}}/{{b}}", { a: 1 })).toBeUndefined();
    expect(renderTemplate("k={{secret.k}}&s={{s}}", { s: "v" })).toBe("k={{secret.k}}&s=v");
    expect(renderValues(undefined, {})).toEqual({});
  });
  it("keeps the type of a single placeholder, with inner spaces and filters", () => {
    expect(renderTyped("{{ n }}", { n: 5 })).toBe(5); expect(renderTyped("{{n}}", { n: false })).toBe(false);
    expect(renderTyped("{{ f | default:true }}", {})).toBe("true"); expect(renderTyped("{{ f | default:true }}", { f: false })).toBe(false);
    expect(renderTyped("{{ n | upper }}", { n: "a" })).toBe("A"); expect(renderTyped("x{{n}}", { n: 5 })).toBe("x5");
    expect(renderTyped("{{n}}", {})).toBeUndefined();
  });
  it("json escapes a value for a JSON string", () => {
    expect(renderTemplate('{"t":"{{t|json}}"}', { t: 'say "hi"\n\\ ok' })).toBe('{"t":"say \\"hi\\"\\n\\\\ ok"}');
    expect(JSON.parse(renderTemplate('{"t":"{{t|json}}"}', { t: 'a "b"\nc' })!)).toEqual({ t: 'a "b"\nc' });
    expect(renderTemplate('"{{d|default:|json}}"', {})).toBe('""');
  });
  it("encodes values on request", () => { expect(renderTemplate("/a/{{v}}", { v: "x y/?" }, true)).toBe("/a/x%20y%2F%3F"); });
  it("path filter keeps '/' and the characters a path segment allows, but encodes '@', '?', '#' and spaces", () => {
    expect(renderTemplate("/s/{{id|path}}", { id: "IMF/IFS/M.KR.PCPI_IX" }, true)).toBe("/s/IMF/IFS/M.KR.PCPI_IX");
    expect(renderTemplate("/d/{{f|path}}", { f: "A,B@C,1.0" }, true)).toBe("/d/A,B%40C,1.0");
    expect(renderTemplate("/p/{{c|path}}", { c: "coingecko:bitcoin,x+y;z=1" }, true)).toBe("/p/coingecko:bitcoin,x+y;z=1");
    expect(renderTemplate("/q/{{v|path}}", { v: "a b?c#d%e" }, true)).toBe("/q/a%20b%3Fc%23d%25e");
    expect(renderTemplate("/u/{{v|upper|path}}", { v: "wiki/prices" }, true)).toBe("/u/WIKI/PRICES");
    expect(renderTemplate("{{v|path}}", { v: "a/b c" })).toBe("a/b c");          // outside a path: unchanged
    expect(renderTemplate("/m/{{v|path}}", {}, true)).toBeUndefined();
  });
  it("a day is taken where a provider wants a moment: the end of it in Korea, or Unix time", () => {
    const as = (f: string, d: unknown) => renderTemplate(`{{d|${f}}}`, { d });
    expect(as("korean_day_end", "2026-12-05")).toBe("2026-12-06T00:00:00+09:00"); expect(as("korean_day_end", "20261231")).toBe("2027-01-01T00:00:00+09:00");
    expect(as("korean_day_end|korean_time", "2026-12-05")).toBe("2026-12-06 00:00:00");
    for (const t of ["2026-11-01T00:00:00+09:00", "2026-11-01 00:00:00"]) expect(as("korean_day_end", t)).toBe(t);
    const dec1 = Date.UTC(2026, 11, 1), dec6 = Date.UTC(2026, 11, 6);
    expect([as("epoch_ms", "2026-12-01"), as("epoch_ms_end", "2026-12-05"), as("epoch_s", "20261201"), as("epoch_s_end", "2026-12-05")]).toEqual([String(dec1), String(dec6 - 1), String(dec1 / 1000), String(dec6 / 1000 - 1)]);
    expect(as("epoch_ms_end", "2026-12-01T09:00:00+09:00")).toBe(String(dec1)); expect(as("epoch_ms", "2026-12-01 00:00")).toBe(String(dec1));
    for (const same of [1798761600000, "1798761600000", "yesterday"]) expect(as("epoch_ms", same)).toBe(String(same));
    expect(as("epoch_ms", undefined)).toBeUndefined();
  });
  it("next_day is for a provider that leaves the end date out; two_digits for a month", () => {
    expect(renderTemplate("{{d|next_day}}", { d: "20260228" })).toBe("20260301"); expect(renderTemplate("{{d|next_day}}", { d: "2026-12-31" })).toBe("2027-01-01");
    expect(renderTemplate("{{d|next_day}}", { d: "2026-03-20 15:00:00" })).toBe("2026-03-20 15:00:00"); expect(renderTemplate("{{d|next_day}}", {})).toBeUndefined();
    expect(renderTemplate("{{m|two_digits}}", { m: 2 })).toBe("02"); expect(renderTemplate("{{m|two_digits}}", { m: "12" })).toBe("12");
  });
  it("reads dot paths", () => {
    expect(getPath({ a: { b: [1, { c: 2 }] } }, "a.b.1.c")).toBe(2); expect(getPath({ a: 1 }, "a.b")).toBeUndefined();
  });
  it("evaluates conditions", () => {
    const d = { error_code: 400, rt: { cd: "1" } };
    expect(evalCond({ exists: "error_code" }, d)).toBe(true); expect(evalCond({ eq: { "rt.cd": "1" } }, d)).toBe(true);
    expect(evalCond({ any: [{ in: { "rt.cd": ["2"] } }, { ne: { "rt.cd": "0" } }] }, d)).toBe(true);
    expect(evalCond({ contains: "SERVICE_KEY_IS_NOT_REGISTERED" }, "<x>SERVICE_KEY_IS_NOT_REGISTERED</x>")).toBe(true);
    expect(evalCond({ all: [{ exists: "error_code" }, { eq: { "rt.cd": "2" } }] }, d)).toBe(false);
    expect(evalCond({ not_in: { "rt.cd": ["1"] } }, d)).toBe(false);
    expect(evalCond({ exists: "nope" }, d)).toBe(false);
  });
  it("omits a template with any missing variable, and ignores inherited properties", () => {
    expect(renderTemplate("{{s|upper}}USDT", {})).toBeUndefined();
    expect(renderTemplate("/x/{{a}}/{{b}}", { a: 1 })).toBeUndefined();
    expect(renderTemplate("{{toString}}", {})).toBeUndefined();
    expect(getPath({}, "constructor")).toBeUndefined();
    expect(evalCond({ exists: "constructor" }, {})).toBe(false);
  });
});
