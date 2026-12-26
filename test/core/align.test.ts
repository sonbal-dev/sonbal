import { describe, expect, it } from "vitest";
import { correlations, dateOf, farthest, joined, pearson, periodOf, perPeriod, pointsOf } from "../../src/core/align.js";

const pts = (data: unknown, want = {}) => { const f = pointsOf(data, want); return "problem" in f ? f.problem : [f.date, f.value, ...f.points.map((p) => `${p.t.slice(0, 10)}=${p.v}`)].join(" "); };

describe("dates and columns, in whatever shape a provider sends", () => {
  it("reads the usual spellings of a date, and nothing else", () => {
    for (const [given, out] of [["20261224", "2026-12-24"], ["202601", "2026-01-01"], ["2026Q3", "2026-07-01"], ["2026-Q3", "2026-07-01"], ["2026", "2026-01-01"], ["2026-12-24T09:00:00", "2026-12-24T09:00"], ["2026.12.24", "2026-12-24"]] as const) expect(dateOf(given), given).toBe(out);
    expect(dateOf(1797897600000)?.slice(0, 10)).toBe("2026-12-22");
    expect(dateOf(1797897600)?.slice(0, 10)).toBe("2026-12-22");
    for (const no of ["", null, "20261399", "abc", 183900, "183900.5", "1500"]) expect(dateOf(no), String(no)).toBeUndefined();
  });
  it("finds the date and the close of eight providers", () => {
    expect(pts([{ date: "2026-06-01", value: "3.63" }, { date: "2026-07-01", value: "." }])).toBe("date value 2026-06-01=3.63");
    expect(pts([{ STAT_CODE: "722Y001", UNIT_NAME: "%", TIME: "202601", DATA_VALUE: "2.5" }])).toBe("TIME DATA_VALUE 2026-01-01=2.5");
    expect(pts({ output1: { a: 1 }, output2: [{ stck_bsop_date: "20261224", stck_clpr: "183900", stck_oprc: "184100" }] })).toBe("stck_bsop_date stck_clpr 2026-12-24=183900");
    expect(pts([{ date: "2026-12-01", open: 1, high: 2, low: 0, close: 1.5, volume: 9 }])).toBe("date close 2026-12-01=1.5");
    expect(pts([{ market: "KRW-BTC", candle_date_time_kst: "2026-12-24T09:00:00", trade_price: 66998000, timestamp: 1 }])).toBe("candle_date_time_kst trade_price 2026-12-24=66998000");
    expect(pts([{ symbol: "X", fundingTime: 1797897600000, fundingRate: "0.0001", markPrice: "2" }])).toBe("fundingTime fundingRate 2026-12-22=0.0001");
    expect(pts([[1797897600000, "1", "2", "0", "1.7", "5"]])).toBe("0 4 2026-12-22=1.7");
    expect(pts({ prices: [[1797897600000, 48000]] })).toBe("0 1 2026-12-22=48000");
    expect(pts({ chart: { result: [{ meta: { gmtoffset: 32400 }, timestamp: [1797865200, 1797951600], indicators: { quote: [{ close: [10, null] }], adjclose: [{ adjclose: [9, null] }] } }] } })).toBe("timestamp adjclose 2026-12-22=9");
  });
  it("does not guess: several rows a date, no clear value, a wrong name", () => {
    expect(pts([{ date: "20260101", value: 1, region: "a" }, { date: "20260101", value: 2, region: "b" }])).toContain("several rows for 2026-01-01");
    expect(pts([{ date: "20260101", long: 1, short: 2 }])).toMatch(/value cannot be told; its columns are date, long, short/);
    expect(pts([{ date: "20260101", long: 1, short: 2 }], { value: "short" })).toBe("date short 2026-01-01=2");
    expect(pts([{ date: "20260101", long: 1 }], { value: "x" })).toContain('no column "x"');
    expect(pts({ a: 1 })).toContain("no list of rows");
  });
});

describe("periods, the table and the arithmetic", () => {
  it("puts a day into its week, quarter and year, and takes the last, first or mean whatever the order", () => {
    expect([periodOf("2026-12-27", "week"), periodOf("2026-12-28", "week"), periodOf("2026-12-27", "quarter"), periodOf("2026-12-27", "year")]).toEqual(["2026-12-21", "2026-12-28", "2026-Q4", "2026"]);
    const p = [{ t: "2026-01-31", v: 3 }, { t: "2026-01-02", v: 1 }, { t: "2026-02-02", v: 8 }];
    expect([...perPeriod(p, "month", "last")]).toEqual([["2026-01", 3], ["2026-02", 8]]);
    expect(perPeriod(p, "month", "first").get("2026-01")).toBe(1);
    expect(perPeriod(p, "month", "mean").get("2026-01")).toBe(2);
  });
  it("leaves a gap empty, or carries the value before it when asked", () => {
    const s = [{ name: "a", by: new Map([["2026-01", 1], ["2026-03", 3]]) }, { name: "b", by: new Map([["2026-02", 5]]) }];
    expect(joined(s, false)).toEqual([{ date: "2026-01", a: 1, b: null }, { date: "2026-02", a: null, b: 5 }, { date: "2026-03", a: 3, b: null }]);
    expect(joined(s, true)).toEqual([{ date: "2026-01", a: 1, b: null }, { date: "2026-02", a: 1, b: 5 }, { date: "2026-03", a: 3, b: 5 }]);
  });
  it("correlates changes and values as worked out by hand, and skips the rows one of them has not", () => {
    expect(pearson([1, 2, 3, 4], [2, 1, 4, 3])).toBeCloseTo(0.6, 10);
    expect(pearson([1, 2], [1, 2])).toBeUndefined();
    expect(pearson([1, 1, 1], [1, 2, 3])).toBeUndefined();
    const rows = [[1, 10], [2, 20], [null, 25], [3, 30], [6, 15]].map(([a, b], i) => ({ date: String(i), a: a!, b: b! }));
    // changes: a +100%, +50%, +100%; b +100%, +50%, -50%
    const [c] = correlations(rows, ["a", "b"]);
    expect(c).toMatchObject({ pair: "a / b", rows_both_have: 4 });
    expect(c!.changes).toBeCloseTo(pearson([1, 0.5, 1], [1, 0.5, -0.5])!, 4);
    expect(c!.values).toBeCloseTo(pearson([1, 2, 3, 6], [10, 20, 30, 15])!, 4);
  });
  it("takes plain changes where a value is zero or below, instead of a percent of nothing", () => {
    const rows = [[0, 1], [0.25, 2], [-0.5, 1], [1, 4]].map(([a, b], i) => ({ date: String(i), a: a!, b: b! }));
    expect(correlations(rows, ["a", "b"])[0]!.changes).toBeCloseTo(pearson([0.25, -0.75, 1.5], [1, -0.5, 3])!, 4);
  });
  it("names every row of the largest difference", () => {
    expect(farthest([{ date: "a", d: 1 }, { date: "b", d: 2 }, { date: "c", d: null }, { date: "e", d: 2 }], "d")).toEqual({ highest: { value: 2, dates: ["b", "e"] }, lowest: { value: 1, dates: ["a"] } });
  });
});
