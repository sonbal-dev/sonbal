import { describe, expect, it } from "vitest";
import { numbersOf } from "../../src/core/numbers.js";

const bars = (closes: number[], days: string[], name = "close") => closes.map((v, i) => ({ date: days[i]!, [name]: v }));
const said = (rows: Array<Record<string, unknown>>, name = "close") => numbersOf(rows)?.[name]?.over_time;

describe("a price over its days", () => {
  /** A price that stands at each value for 100 days, one bar a day. */
  const held = (values: number[]) => values.flatMap((v, k) => Array.from({ length: 100 }, (_, i) => ({ date: new Date(Date.UTC(2024, 0, 2) + (k * 100 + i) * 864e5).toISOString().slice(0, 10), close: v })));
  it("says the change, a year's average growth, and the deepest fall from a high before it", () => {
    // The lowest price of all (50) stands before the high, so the fall is 200 to 120, not 200 to 50.
    expect(said(held([60, 50, 200, 120, 121]))).toEqual({
      from: "2024-01-02", to: "2025-05-15", first: 60, last: 121, change_pct: 101.67, yearly_pct: 67.1, yearly_volatility_pct: expect.any(Number), max_drawdown_pct: -40, drawdown_from: "2024-07-20", drawdown_to: "2024-10-28" });
  });
  it("says the yearly volatility of a month or more of daily closes, by 252 days, or 365 where weekends trade too", () => {
    const from = (weekends: boolean, n: number) => {
      const days: string[] = [];
      for (let t = Date.UTC(2026, 0, 5); days.length < n; t += 864e5) if (weekends || ![0, 6].includes(new Date(t).getUTCDay())) days.push(new Date(t).toISOString().slice(0, 10));
      return said(days.map((date, i) => ({ date, close: i % 2 === 0 ? 100 : 101 })))!.yearly_volatility_pct;
    };
    expect([from(true, 30), from(false, 30), from(false, 15)]).toEqual([19.34, 16.07, undefined]);
  });
  it("newest first reads the same; one that only rose has no fall; under a year no yearly growth", () => {
    const rows = held([100, 90, 200, 80, 121]);
    expect(said([...rows].reverse())).toEqual(said(rows));
    expect(said(bars([10, 11, 12], ["20261201", "20261202", "20261203"], "TDD_CLSPRC"), "TDD_CLSPRC")).toEqual({ from: "20261201", to: "20261203", first: 10, last: 12, change_pct: 20, max_drawdown_pct: 0 });
  });
  it("is not said where it would be wrong: sorted by price, many stocks of one day, bars within a day, other columns, no price", () => {
    expect(said(bars([200, 121, 100], ["2024-12-02", "2026-01-02", "2024-01-02"]))).toBeUndefined();
    expect(said(bars([1, 2, 3], ["2026-12-24", "2026-12-24", "2026-12-24"]))).toBeUndefined();
    expect(said(bars([1, 2, 3], ["2026-12-24T09:00:00", "2026-12-24T10:00:00", "2026-12-25T09:00:00"]))).toBeUndefined();
    const days = ["2026-12-21", "2026-12-22", "2026-12-23"];
    expect(said(bars([4.1, 4.2, 4], days, "value"), "value")).toBeUndefined();
    expect(said(bars([5, 0, 3], days))).toBeUndefined();
  });
  it("weekly and monthly bars get no drawdown and no yearly growth, but the call that gives them", () => {
    const monthly = said(bars([100, 90, 80], ["2024-01-01", "2024-02-01", "2025-03-01"]));
    expect(monthly).toEqual({ from: "2024-01-01", to: "2025-03-01", first: 100, last: 80, change_pct: -20, note: expect.stringContaining("1d") });
  });
});

it("the lowest and highest are told by a name that differs, not by the day or the family all rows share", () => {
  const rows = ["코스피", "코스피 200", "건설"].map((IDX_NM, i) => ({ date: "2026-12-29", IDX_CLSS: "KOSPI", IDX_NM, rate: [1, 3, -2][i] }));
  expect(numbersOf(rows)?.rate).toMatchObject({ min_at: "건설", max_at: "코스피 200" });
});
