import { expect, it } from "vitest";
import { currencyAtStart } from "../../connectors/yahoo/weeks.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { pointsOf } from "../../src/core/align.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const NOW = Date.UTC(2027, 0, 1, 7), secrets = { "twelvedata.default.api_key": "fakeTwelveKey123456" };
const run = async (args: Record<string, unknown>, json: unknown, id = "equity", tool = "ohlcv") => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets, clock: fakeClock(NOW), respond: () => ({ status: 200, json }) });
  const env = await core.registry.get(id)!.module.tools![tool]!.handler(args, core.pipeline.context(id, undefined, GET));
  return { env: env as Record<string, unknown>, asked: Object.fromEntries(core.requests[0]!.url.searchParams) };
};
const values = (datetime: string) => [{ datetime, open: "1", high: "2", low: "1", close: "2", volume: "3" }];

it("Twelve Data's hourly bars are asked for in UTC and told with the exchange's offset", async () => {
  const r = await run({ symbol: "AAPL", provider: "twelvedata", interval: "15m", start: "2026-12-21" }, { meta: { exchange_timezone: "America/New_York" }, values: values("2026-12-21 14:30:00"), status: "ok" });
  expect(r.asked).toMatchObject({ interval: "15min", timezone: "UTC" });
  expect(r.env).toMatchObject({ ok: true, timezone: "America/New_York", data: [{ date: "2026-12-21T09:30:00-05:00" }] });
});
it("a currency's hours are UTC; daily bars keep their day and ask for no zone", async () => {
  const fx = await run({ symbol: "EUR/USD", provider: "twelvedata", interval: "1h", start: "2026-12-21" }, { meta: {}, values: values("2026-12-21 14:00:00"), status: "ok" });
  expect(fx.env).toMatchObject({ timezone: "UTC", data: [{ date: "2026-12-21T14:00:00+00:00" }] });
  const d = await run({ symbol: "EUR/USD", provider: "twelvedata", start: "2026-12-21" }, { meta: {}, values: values("2026-12-21"), status: "ok" });
  expect(d.asked.timezone).toBeUndefined(); expect(d.env).toMatchObject({ data: [{ date: "2026-12-21" }] });
});
const chart = (symbol: string) => ({ chart: { result: [{ meta: { symbol, exchangeTimezoneName: "Europe/London", dataGranularity: "1d" }, timestamp: [1798416000, 1798502400], indicators: { quote: [{ open: [1, 2], high: [1, 2], low: [1, 2], close: [1, 2], volume: [0, 0] }] } }], error: null } });
it("Yahoo's daily currency close is told to be that of the day before, and only there", async () => {
  expect(currencyAtStart("KRW=X", "1d")).toContain('symbol: "USD/KRW"'); expect(currencyAtStart("EURUSD=X", "1d")).toContain('symbol: "EUR/USD"');
  expect([currencyAtStart("KRW=X", "1wk"), currencyAtStart("AAPL", "1d"), currencyAtStart("CL=F", "1d")]).toEqual([undefined, undefined, undefined]);
  expect((await run({ symbol: "KRW=X", provider: "yahoo" }, chart("KRW=X"))).env.note).toContain("the day BEFORE");
  expect((await run({ symbol: "AAPL", provider: "yahoo" }, chart("AAPL"))).env.note).toBeUndefined();
  expect((await run({ symbol: "EURUSD=X", range: "5d", interval: "1d" }, chart("EURUSD=X"), "yahoo", "chart")).env.note).toContain("the day BEFORE");
});
it("BEA's rows are read by themselves", () => {
  expect(pointsOf([{ TimePeriod: "2026Q2", DataValue: "32,563,030" }, { TimePeriod: "2026Q3", DataValue: "33,067,806" }])).toMatchObject({ points: [{ t: "2026-04-01", v: 32563030 }, { t: "2026-07-01", v: 33067806 }] });
});
