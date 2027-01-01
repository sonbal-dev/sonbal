import { describe, expect, it } from "vitest";
import { catalogEntryFor } from "../../src/connectors/catalog.js";
import { underNearName, validateInput } from "../../src/connectors/input.js";
import { PART_OF } from "../../src/core/types.js";
import { inItsUnits } from "../../src/connectors/units.js";
import { splitPath } from "../../src/connectors/paths.js";
import { notItsNames } from "../../src/connectors/param-names.js";
import { REPO_CONNECTORS, GET, TEST_SESSION, testCore } from "../helpers/test-core.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";

const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: {}, respond: () => ({ status: 200, json: [{ market: "KRW-BTC" }] }) });
const said = (id: string, path: string, names: string[], ok = true): string | undefined => {
  const c = core.registry.get(id)!; return notItsNames(c.def, c.module.catalog ? catalogEntryFor(c.module.catalog, "GET", path) : undefined, path, names, ok);
};

describe("a parameter the address calls by another name", () => {
  it("is told with its name there", () => {
    expect(said("upbit", "/v1/candles/days", ["market", "end"])).toMatch(/does not know end \(here it is to\)\. The provider most likely ignored it, so this answer is NOT limited by it/);
    expect(said("upbit", "/v1/candles/days", ["market", "limit"])).toMatch(/limit \(here it is count\)/);
    expect(said("okx", "/api/v5/market/candles", ["instId", "interval", "limit"])).toMatch(/interval \(here it is bar\)/);
    expect(said("binance", "/fapi/v1/fundingRate", ["symbol", "start_time"])).toMatch(/start_time \(here it is startTime/);
    expect(said("fred", "/fred/series/observations", ["series_id", "start", "end"])).toMatch(/start \(here it is observation_start\), end \(here it is observation_end\).*ignored them/);
    expect(said("coingecko", "/api/v3/simple/price", ["ids", "currency"], false)).toMatch(/currency \(here it is vs_currencies.*Call again with the right name/);
  });
  it("nothing is said of right names, of names nothing here is like, nor where no list is", () => {
    expect(said("upbit", "/v1/candles/days", ["market", "to", "count"])).toBeUndefined();
    expect(said("upbit", "/v1/candles/days", ["market", "verbose"])).toBeUndefined();
    expect(said("upbit", "/v1/candles/days", ["market", "count", "limit"])).toBeUndefined();   // count is given already
    expect(said("kis", "/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice", ["FID_COND_MRKT_DIV_CODE", "FID_INPUT_DATE_1"])).toBeUndefined();
  });
  it("a definition says itself which names an address takes", () => {
    expect(said("nagerdate", "/api/v3/PublicHolidays/2027/KR", ["month"])).toMatch(/does not know month\. It takes no parameters: pick the rows with where\. The provider most likely ignored it/);
    expect(said("treasury", "/services/api/fiscal_service/v2/accounting/od/debt_to_penny", ["start_date", "limit", "filter"])).toMatch(/does not know start_date, limit \(here it is page\[size\]\)\. It takes only fields, filter/);
    expect(said("openmeteo", "/v1/forecast", ["latitude", "daily", "start", "end"])).toMatch(/start \(here it is start_date\), end \(here it is end_date\)/); expect(said("openmeteo", "/v1/forecast", ["latitude", "days"])).toMatch(/days \(here it is forecast_days\)/);
    expect(said("openmeteo", "/v1/forecast", ["latitude", "wind_speed_unit"])).toBeUndefined();
  });
  it("the answer carries it", async () => {
    const r = await core.pipeline.call({ connector: "upbit", method: "GET", path: "/v1/candles/days", params: { market: "KRW-BTC", end: "2026-01-05" } }, GET);
    expect(r.note, JSON.stringify(r)).toMatch(/here it is to/);
  });
});

it("an @ in a path is part of a name; before the first slash it is a user of a host", () => {
  expect(splitPath("/public/rest/data/OECD.SDD.STES,DSD_STES@DF_CLI/KOR.M", {}).path).toBe("/public/rest/data/OECD.SDD.STES,DSD_STES%40DF_CLI/KOR.M");
  for (const bad of ["me@evil.example/x", "//me@evil.example/x", "https://me@evil.example/x", "/a/../b@c"]) expect(() => splitPath(bad, {}), bad).toThrow(/path must be a path/);
});

describe("a moment in the unit the address takes", () => {
  const sent = (id: string, path: string, params: Record<string, unknown>, method = "GET") => inItsUnits(core.registry.get(id)!.def, { method, path, params });
  it("seconds and a day become milliseconds, and the other way round; the last day is in the period", () => {
    expect(sent("binance", "/api/v3/klines", { symbol: "BTCUSDT", startTime: 1767225600, endTime: "2026-01-05" })).toEqual({
      req: { method: "GET", path: "/api/v3/klines", params: { symbol: "BTCUSDT", startTime: "1767225600000", endTime: "1767657599999" } },
      told: "Sent startTime 1767225600 as 1767225600000 (milliseconds, 2026-01-01T00:00:00Z), endTime 2026-01-05 as 1767657599999 (milliseconds, 2026-01-05T23:59:59Z): the form this address takes." });
    expect(sent("gateio", "/api/v4/spot/candlesticks?from=1767225600000", { limit: 2 }).req.params).toEqual({ from: "1767225600", limit: "2" });
    expect(sent("bybit", "/v5/market/mark-price-kline", { start: "2026-01-01" }).req.params).toEqual({ start: "1767225600000" });
    expect(sent("bithumb", "/v1/candles/days", { to: "2026-01-05" }).req.params).toEqual({ to: "2026-01-06 00:00:00" });
    expect(sent("upbit", "/v1/candles/days", { to: "20260105" }).req.params).toEqual({ to: "2026-01-06T00:00:00+09:00" });
  });
  it("right values, other parameters, other addresses and writes stay as they are", () => {
    for (const [id, path, params] of [["binance", "/api/v3/klines", { startTime: 1767225600000, fromId: 1767225600 }], ["okx", "/api/v5/market/history-trades", { after: "1767225600" }], ["fred", "/fred/series/observations", { observation_start: "2026-12-01", limit: 20261201 }], ["upbit", "/v1/candles/days", { to: "2026-01-05T00:00:00" }]] as const) {
      const r = sent(id, path, params); expect(r.told, path).toBeUndefined(); expect(r.req.params).toBe(params);
    }
    expect(sent("binance", "/api/v3/order", { startTime: 1767225600 }, "POST").told).toBeUndefined();
  });
  it("the answer says what was sent", async () => {
    const r = await core.pipeline.call({ connector: "binance", method: "GET", path: "/api/v3/klines", params: { symbol: "BTCUSDT", interval: "1d", startTime: 1767225600 } }, GET);
    expect(r.note).toMatch(/^Sent startTime 1767225600 as 1767225600000/); expect(JSON.stringify(r.params)).toContain("1767225600000");
  });
});

describe("tools asked in the usual words", () => {
  const args = (tool: string, given: Record<string, unknown>) => { const t = core.registry.get(tool.split("_")[0]!)!.module.tools![tool.slice(tool.indexOf("_") + 1)]!; const v = validateInput(t.input, underNearName(given, t.input!)); return v.ok ? v.value : v.errors.join("; "); };
  it("symbol is what the exchange calls an instrument, a contract or a market", () => {
    expect(args("okx_funding_rate", { symbol: "BTC" })).toMatchObject({ instId: "BTC-USDT-SWAP" }); expect(args("upbit_candles", { symbol: "BTC", count: 5 })).toMatchObject({ market: "KRW-BTC", count: 5 });
    expect(args("gateio_funding_rate", { symbol: "ETH", start: "2026-12-01", end: "2026-12-31" })).toMatchObject({ contract: "ETH_USDT", from: "2026-12-01", to: "2026-12-31" }); expect(args("coingecko_market_chart", { symbol: "BTC", days: 30 })).toMatchObject({ id: "bitcoin" });
  });
  it("a market is no symbol, and a symbol no series", () => {
    expect(args("binance_funding_history", { market: "KOSPI" })).toMatch(/missing required argument "symbol"/); expect(args("fred_series", { symbol: "DGS10" })).toMatch(/unknown argument "symbol"/);
  });
});

it("rows that are some of a count are told with the number of rows that brings them all", async () => {
  const items = (n: number) => ({ response: { header: { resultCode: "00" }, body: { totalCount: 729, items: { item: Array.from({ length: n }, (_, i) => ({ basDt: "20261230", clpr: i })) } } } });
  const some = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "k", "datagokr.default.key": "k" }, respond: () => ({ status: 200, json: items(100) }) });
  const r = await some.registry.get("datagokr")!.module.tools!.index_price!.handler({ index: "코스피", start: "20240101", end: "20261231" }, some.pipeline.context("datagokr", undefined, { ...GET, tool: "datagokr_index_price", session: TEST_SESSION }));
  expect((r as any)[PART_OF], JSON.stringify(r).slice(0, 300)).toMatchObject({ here: 100, total: 729, rest: "call it again with rows: 729" });
});

it("CoinGecko's reason stands in the error, with where the longer period is", async () => {
  const no = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 401, json: { error: { status: { error_code: 10012, error_message: "Public API users are limited to the past 365 days." } } } }) });
  const r = await no.pipeline.call({ connector: "coingecko", method: "GET", path: "/api/v3/coins/bitcoin/market_chart", params: { vs_currency: "usd", days: 1095 } }, GET);
  expect(r.error).toMatch(/CoinGecko 10012: Public API users are limited.*crypto_ohlcv/);
});
