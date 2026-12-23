import { describe, expect, it } from "vitest";
import { overdue } from "../../connectors/yahoo/index.js";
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
    highest_close: { value: 1226.18, at: "2026-04-27" }, lowest_close: { value: 740.53, at: "2026-12-23" },
    highest_in_a_bar: { value: 1229.42, at: "2026-04-27" }, lowest_in_a_bar: { value: 735, at: "2026-12-23" }, latest_price: { value: 741, at: "2026-12-23 15:30" }, dates: "in Asia/Seoul",
    closes: { "2026-01-02": 900, "2026-04-27": 1226.18, "2026-12-23": 740.53 },
  });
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
