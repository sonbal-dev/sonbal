import { describe, expect, it } from "vitest";
import { coverage, msStamp, num, parseDay, toMs } from "../../src/core/annotate.js";
import { SonbalError } from "../../src/core/types.js";

describe("annotate helpers", () => {
  it("parseDay accepts the old gateway's forms", () => {
    const cases: Array<[string, string]> = [["2026-11-13","2026-11-13"],["20261113","2026-11-13"],["2026/11/13","2026-11-13"],["2026-11","2026-11-01"],["202611","2026-11-01"],["2026","2026-01-01"],["2026-11-13T09:00:00+09:00","2026-11-13"]];
    for (const [i, o] of cases) expect(parseDay(i)).toBe(o);
    expect(() => parseDay("13/11/2026")).toThrow(/YYYY-MM-DD/);
    let thrown: unknown;
    try { parseDay("nope"); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(SonbalError);
    expect((thrown as SonbalError).cause).toBe("bad_request");
    expect(() => parseDay("2026-02-31")).toThrow(/YYYY-MM-DD/);
  });
  it("toMs and msStamp", () => {
    expect(toMs("2026-01-02")).toBe(Date.UTC(2026, 0, 2)); expect(toMs(1767312000000)).toBe(1767312000000);
    expect(toMs("2026-01-02T09:00:00+09:00")).toBe(Date.UTC(2026, 0, 2));
    expect(toMs("2026-01-02T00:00:00")).toBe(Date.UTC(2026, 0, 2));
    expect(toMs("1767312000000")).toBe(1767312000000);
    expect(() => toMs("garbage")).toThrow(/YYYY-MM-DD/);
    expect(msStamp(Date.UTC(2026, 0, 2, 0, 0), "Asia/Seoul")).toEqual({ utc: "2026-01-02T00:00:00Z", local: "2026-01-02T09:00:00+09:00" });
    expect(msStamp("1767312000000", "UTC")).toEqual({ utc: "2026-01-02T00:00:00Z", local: "2026-01-02T00:00:00+00:00" });
    expect(msStamp(undefined, "UTC")).toBeUndefined();
  });
  it("num coerces provider placeholders to null", () => {
    expect([num("."), num("NA"), num(""), num(null), num("4.10"), num(3)]).toEqual([null, null, null, null, 4.1, 3]);
    expect([num("-"), num(undefined), num("abc"), num(NaN)]).toEqual([null, null, null, null]);
  });
  it("coverage explains listing gaps (port of test_coverage_explains_listing_gaps)", () => {
    const c = coverage({ firstTradeDate: "2020-03-02", requestedStart: "2019-01-01", firstBar: "2020-03-02" })!;
    expect(c.first_bar).toBe("2020-03-02"); expect(c.note).toMatch(/listing/);
    expect(coverage({ firstTradeDate: "2020-03-02", requestedStart: "2019-01-01", requestedEnd: "2019-12-31" })!.no_data_reason).toMatch(/before the first trade date/);
    expect(coverage({ requestedStart: "2026-01-02", firstBar: "2026-01-02" })).toBeUndefined();
    // Without a first trade date the old wording is kept verbatim (tools.py:725-726).
    expect(coverage({ requestedStart: "2026-01-02", firstBar: "2026-02-20" })!.note)
      .toBe("no data before first_bar: listing date, provider history depth or market holidays");
    expect(coverage({ firstTradeDate: "2020-03-02", requestedStart: "2019-01-01", firstBar: "2021-06-01" })!.note)
      .toBe("no data before first_bar: listing date, provider history depth or market holidays");
  });
});
