import { describe, expect, it } from "vitest";
import { filtered } from "../../src/core/envelope.js";

const ms = (d: string): number => Date.parse(`${d}Z`);
const rates = ["2026-11-30T16:00:00", "2026-12-01T00:00:00", "2026-12-30T08:00:00", "2026-12-31T00:00:00"].map((t, i) => ({ symbol: "BTCUSDT", fundingTime: ms(t), rate: String(i + 1) }));
const got = (rows: unknown[], where: Record<string, unknown>): any[] => filtered(rows, where) as any[];

describe("times given in milliseconds or seconds", () => {
  it("a date compares with them, as a bound, a day and a month", () => {
    expect(got(rates, { fundingTime: ">=2026-12-30" }).map((r) => r.rate)).toEqual(["3", "4"]);
    expect(got(rates, { fundingTime: ">=2026-12-01 <2026-12-31" }).map((r) => r.rate)).toEqual(["2", "3"]);
    expect(got(rates, { fundingTime: "2026-12-30" }).map((r) => r.rate)).toEqual(["3"]);
    expect(got(rates, { fundingTime: "2026-12" }).map((r) => r.rate)).toEqual(["2", "3", "4"]);
    expect(got([{ t: ms("2026-12-30") / 1000 }, { t: 5 }], { t: ">=2026-12-30" })).toHaveLength(1);
  });
  it("a number stays a number to a bound that is one", () => {
    expect(got([{ cap: 1_700_000_000 }, { cap: 30_000_000 }], { cap: ">20261230" })).toHaveLength(2);
    expect(got([{ cap: 1_700_000_000 }, { cap: 30_000_000 }], { cap: "<20261230" })).toHaveLength(0);
  });
  it("they group by month and hour", () => {
    expect(got(rates, { group_by: "month(fundingTime) sum rate" })).toEqual([{ month_fundingTime: "2026-11", rows: 1, sum_rate: 1 }, { month_fundingTime: "2026-12", rows: 3, sum_rate: 9 }]);
    expect(got(rates, { group_by: "hour(fundingTime) count" }).map((r) => [r.hour_fundingTime, r.rows])).toEqual([["00", 2], ["08", 1], ["16", 1]]);
  });
});

describe("groups by time", () => {
  const days = [["2026-03-30", 10], ["2026-03-31", 20], ["2026-04-01", 40], ["2026-04-05", 50], ["2026-04-06", 60]].map(([date, close]) => ({ date, close, last: close }));
  it("weekday from Monday on, week by its Monday, quarter", () => {
    expect(got(days, { group_by: "weekday(date) mean close" }).map((r) => [r.weekday_date, r.mean_close])).toEqual([["Mon", 35], ["Tue", 20], ["Wed", 40], ["Sun", 50]]);
    expect(got(days, { group_by: "week(date) count" }).map((r) => [r.week_date, r.rows])).toEqual([["2026-03-30", 4], ["2026-04-06", 1]]);
    expect(got(days, { group_by: "quarter(date) last close" }).map((r) => [r.quarter_date, r.last_close])).toEqual([["2026-Q1", 20], ["2026-Q2", 60]]);
  });
  it("first and last go by time in a list with its newest row first, and std is of a sample", () => {
    for (const rows of [days, [...days].reverse()]) expect(got(rows, { group_by: "month(date) first close, last close" })).toMatchObject([{ first_close: 10, last_close: 20 }, { first_close: 40, last_close: 60 }]);
    expect(got(days, { group_by: "month(date) std close" })[1].std_close).toBe(10);
    expect(got(days, { group_by: "month(date) first(close) last(close)" })[0]).toMatchObject({ first_close: 10, last_close: 20 });
    const volumes = [{ name: "a", volume: 1_900_000_000, x: 1 }, { name: "a", volume: 1_100_000_000, x: 2 }];   // ten digits, and no time
    expect(got(volumes, { group_by: "name first x" })[0].first_x).toBe(1);
  });
  it("a column named last is still one", () => {
    expect(got(days, { group_by: "last" })).toHaveLength(5); expect(got(days, { group_by: "month(date) mean last" })[0].mean_last).toBe(15);
    expect(got(days, { group_by: "last mean close" })[0]).toMatchObject({ last: 60, mean_close: 60 });
  });
});
