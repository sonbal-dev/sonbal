import { describe, expect, it } from "vitest";
import { otherSymbol, overdue } from "../../connectors/yahoo/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

async function chart(result: unknown, args: Record<string, unknown> = {}) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { chart: { result: [result], error: null } } }) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env: any = await core.registry.get("yahoo")!.module.tools!.chart!.handler({ symbol: "^KQ11", range: "ytd", ...args }, core.pipeline.context("yahoo", undefined, GET));
  return { env, url: core.requests[0]!.url };
}
const day = (d: string): number => Date.parse(`${d}T00:00:00Z`) / 1000;   // 09:00 in Seoul

it("the chart comes as Yahoo sends it, with its highest, lowest, first and last close and their dates beside it", async () => {
  const result = {
    meta: { exchangeTimezoneName: "Asia/Seoul", dataGranularity: "1d", regularMarketPrice: 741, regularMarketTime: Date.parse("2026-12-23T06:30:00Z") / 1000 }, timestamp: ["2026-01-02", "2026-04-27", "2026-04-28", "2026-12-23"].map(day),
    indicators: { quote: [{ close: [900, 1226.18, null, 740.53], high: [905, 1229.42, null, 750], low: [890, 1190, null, 735] }] },
  };
  const { env, url } = await chart(result);
  expect(env.data.chart.result[0]).toEqual(result);
  expect(Object.fromEntries(url.searchParams)).toEqual({ range: "ytd", interval: "1d" });
  expect(env.summary).toEqual({
    bars: 3, first_close: { value: 900, at: "2026-01-02" }, last_close: { value: 740.53, at: "2026-12-23" }, change_pct: -17.72,
    last_day: { change_pct: -39.61, from: { value: 1226.18, at: "2026-04-27" } },
    max_drawdown: expect.stringContaining("daily bars only"),   // four bars months apart are no daily chart
    highest_close: { value: 1226.18, at: "2026-04-27" }, lowest_close: { value: 740.53, at: "2026-12-23" },
    highest_in_a_bar: { value: 1229.42, at: "2026-04-27" }, lowest_in_a_bar: { value: 735, at: "2026-12-23" }, latest_price: { value: 741, at: "2026-12-23 15:30" }, dates: "in Asia/Seoul",
    closes: { "2026-01-02": 900, "2026-04-27": 1226.18, "2026-12-23": 740.53 },
  });
});

it("a year to date also has its change from the last close of the year before", async () => {
  const bars = (meta: Record<string, unknown>) => ({ meta: { exchangeTimezoneName: "UTC", dataGranularity: "1d", ...meta }, timestamp: ["2026-01-02", "2026-12-24"].map(day), indicators: { quote: [{ close: [110, 121] }] } });
  expect((await chart(bars({ chartPreviousClose: 100 }))).env.summary).toMatchObject({ change_pct: 10, close_before_first_bar: 100, change_from_it_pct: 21 });
  expect((await chart(bars({}))).env.summary).not.toHaveProperty("change_from_it_pct");
  expect((await chart(bars({ chartPreviousClose: 100, dataGranularity: "5m" }), { interval: "5m" })).env.summary).not.toHaveProperty("change_from_it_pct");
});

it("the last day's change is from the day before it, also when that day has two bars; chartPreviousClose is not that", async () => {
  const bars = (days: string[], close: number[], meta = {}) => ({ meta: { exchangeTimezoneName: "UTC", dataGranularity: "1d", chartPreviousClose: 13.6, ...meta }, timestamp: days.map(day), indicators: { quote: [{ close }] } });
  const two = (await chart(bars(["2026-12-22", "2026-12-23", "2026-12-24"], [15, 16, 14.8]))).env.summary;
  expect(two.last_day).toEqual({ change_pct: -7.5, from: { value: 16, at: "2026-12-23" } });
  const live = bars(["2026-12-22", "2026-12-23", "2026-12-23"], [15, 16, 18]); live.timestamp[2]! += 3600;
  expect((await chart(live)).env.summary.last_day).toEqual({ change_pct: 20, from: { value: 15, at: "2026-12-22" } });
  expect((await chart(bars(["2026-11-01", "2026-12-01"], [15, 16], { dataGranularity: "1mo" }), { interval: "1mo" })).env.summary).not.toHaveProperty("last_day");
});

it("the change with dividends stands beside the price's, so that funds paying differently are compared rightly", async () => {
  const fund = (close: Array<number | null>, adjclose: Array<number | null>) => ({ meta: { exchangeTimezoneName: "UTC", dataGranularity: "1d" }, timestamp: ["2025-12-23", "2025-12-24", "2026-12-24"].map(day), indicators: { quote: [{ close }], adjclose: [{ adjclose }] } });
  expect((await chart(fund([null, 24905, 24500], [null, 24661.83, 24500]))).env.summary).toMatchObject({ change_pct: -1.63, with_dividends_pct: -0.66 });
  expect((await chart(fund([null, 100, 110], [null, 100, 110]))).env.summary).not.toHaveProperty("with_dividends_pct");
  expect((await chart(fund([null, 100, 110], [null, 100.005, 110]))).env.summary).not.toHaveProperty("with_dividends_pct");   // rounding, no dividend
  expect((await chart(fund([null, 100, 110], [null, null, 110]))).env.summary).not.toHaveProperty("with_dividends_pct");
});

it("a chart of one bar or none has no summary, and minutes keep their time", async () => {
  expect((await chart({ meta: {}, timestamp: [1], indicators: { quote: [{ close: [1] }] } })).env.summary).toBeUndefined();
  expect((await chart({ meta: {}, indicators: { quote: [{}] } })).env).toMatchObject({ ok: true });
  const m = await chart({ meta: { exchangeTimezoneName: "America/New_York", dataGranularity: "1m" }, timestamp: [1766586600, 1766586660], indicators: { quote: [{ close: [1, 2] }] } });
  expect(m.env.summary.last_close.at).toBe("2025-12-24 09:31");
});

it("a year to date by months says that January is missing, and whose close a month's bar has", async () => {
  const result = { meta: { exchangeTimezoneName: "UTC", dataGranularity: "1mo" }, timestamp: ["2026-02-01", "2026-03-01"].map(day), indicators: { quote: [{ close: [1, 2] }] } };
  const monthly = (await chart(result, { interval: "1mo" })).env;
  expect(monthly.note).toMatch(/January .*range 1y/);
  expect(monthly.summary.dates).toMatch(/month's bar carries its first day/);
  expect((await chart(result, { interval: "1mo", range: "1y" })).env.note ?? "").not.toMatch(/January/);
});

describe("yahoo_financials", () => {
  it("says when the newest quarter it has is not the latest one", () => {
    const at = (day: string): number => Date.parse(`${day}T00:00:00Z`) / 1000;
    expect(overdue("AAPL", "2026-09-30", at("2026-12-24"))).toBe("");
    expect(overdue("NVDA", "2026-07-31", at("2026-12-24"))).toMatch(/NOT THE LATEST QUARTER.*CIK=NVDA/);
    expect(overdue("005930.KS", "2026-06-30", at("2026-12-24"))).toContain("opendart_key_accounts");
  });
});

it("a daily chart says its maximum drawdown with the dates; the day still trading may have two bars", async () => {
  const times = [...["2026-12-21", "2026-12-22", "2026-12-23"].map(day), day("2026-12-23") + 3600];
  const { env } = await chart({ meta: { exchangeTimezoneName: "Asia/Seoul", dataGranularity: "1d" }, timestamp: times, indicators: { quote: [{ close: [100, 120, 80, 90] }] } });
  expect(env.summary).toMatchObject({ change_pct: -10, max_drawdown: { pct: -25, from: "2026-12-22", to: "2026-12-23" } });
});

it("the chart takes days (start, end) as well as Yahoo's epoch seconds, the last day with it", async () => {
  const asked = async (args: Record<string, unknown>) => Object.fromEntries((await chart({}, { range: undefined, ...args })).url.searchParams);
  expect(await asked({ start: "2026-01-02", end: "20261223" })).toEqual({ interval: "1d", period1: String(day("2026-01-02")), period2: String(day("2026-12-24")) });
  const open = await asked({ start: "2026-01-02", range: "1y" });
  expect(open.range).toBeUndefined();
  expect(Number(open.period2)).toBeGreaterThan(day("2026-01-02"));
});

it("a symbol Yahoo has not: an expired futures contract names the one traded now, a Korean code its market", () => {
  const now = Date.UTC(2026, 11, 26);
  expect(otherSymbol("MESZ26.CME", now)).toMatch(/December 2026.*MES=F.*MESH27\.CME/);
  expect(otherSymbol("ESM26.CME", now)).toContain("ESZ26.CME".replace("Z26", "H27"));
  expect(otherSymbol("CLX26.NYM", now)).toContain("CLF27.NYM");
  expect(otherSymbol("CLG27.NYM", now)).toBeUndefined();
  expect(otherSymbol("005930", now)).toContain("005930.KS");
  expect(otherSymbol("AAPL", now)).toBeUndefined();
});

it("the day just over, whose bar has no close yet, closes at the price of the close", async () => {
  const at = (t: string): number => Date.parse(t) / 1000, end = at("2026-12-31T21:00:00Z");
  const bars = (time: number) => ({ meta: { exchangeTimezoneName: "America/New_York", dataGranularity: "1d", regularMarketPrice: 34.52, regularMarketTime: time, currentTradingPeriod: { regular: { end } } },
    timestamp: [at("2026-12-29T14:30:00Z"), at("2026-12-30T14:30:00Z"), at("2026-12-31T14:30:00Z")], indicators: { quote: [{ close: [34.97, 34.71, null] }], adjclose: [{ adjclose: [34.97, 34.71, null] }] } });
  const { env } = await chart(bars(end), { symbol: "SCHD" });
  expect(env.summary).toMatchObject({ bars: 3, last_close: { value: 34.52, at: "2026-12-31" }, change_pct: -1.29, last_day: { change_pct: -0.55 } });
  expect(env.data.chart.result[0].indicators.quote[0].close).toEqual([34.97, 34.71, null]);
  // While the session runs the price is no close.
  expect((await chart(bars(end - 3600), { symbol: "SCHD" })).env.summary).toMatchObject({ bars: 2, last_close: { at: "2026-12-30" } });
});

it("the last day asked for is the last bar, where a day begins at 00:00 UTC or before it", async () => {
  // Real: Toyota asked until 2026-12-23 came with the 24th, and its change was told up to there.
  const times = ["2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"].map(day), of = (tz: string, shift = 0) => ({
    meta: { exchangeTimezoneName: tz, dataGranularity: "1d", chartPreviousClose: 3440 }, timestamp: times.map((t) => t + shift), indicators: { quote: [{ close: [3440, 3573, 3595, 3551], high: [1, 2, 3, 4] }], adjclose: [{ adjclose: [3440, 3573, 3595, 3551] }] } });
  for (const [tz, shift] of [["Asia/Tokyo", 0], ["UTC", 0], ["Australia/Sydney", -3600]] as const) {
    const { env } = await chart(of(tz, shift), { range: undefined, start: "2026-12-21", end: "2026-12-23" });
    expect(env.summary, tz).toMatchObject({ bars: 3, last_close: { value: 3595, at: "2026-12-23" }, change_pct: 4.51 });
    expect(env.summary.close_before_first_bar, "the first bar's own close is not the one before it").toBeUndefined();
    const c = env.data.chart.result[0];
    expect([c.timestamp.length, c.indicators.quote[0].close.length, c.indicators.quote[0].high.length, c.indicators.adjclose[0].adjclose.length]).toEqual([3, 3, 3, 3]);
  }
  const open = await chart(of("Asia/Tokyo"), { range: undefined, start: "2026-12-21" });
  expect(open.env.summary.bars).toBe(4);
});

it("says so when the newest day has no close yet", async () => {
  const { env } = await chart({ meta: { exchangeTimezoneName: "UTC", dataGranularity: "1d" }, timestamp: ["2026-12-29", "2026-12-30", "2026-12-31"].map(day), indicators: { quote: [{ close: [48033, 49938, null] }] } }, { symbol: "BTC-USD" });
  expect(env.summary.no_close_yet).toBe("Yahoo has no close for 2026-12-31: last_close and every change end at 2026-12-30");
});
