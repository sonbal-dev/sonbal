import { beforeEach, describe, expect, it } from "vitest";
import { resetKisTokens } from "../../connectors/kis/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { Toolset } from "../../src/mcp/toolset.js";
import { fakeClock } from "../helpers/clock.js";
import { FAKE_KIS } from "../helpers/fixtures.js";
import { GET, REPO_CONNECTORS, testCore, type TestCoreOptions } from "../helpers/test-core.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";

const KEYS = {
  "tiingo.default.api_key": "fakeTiingoKey123456",
  "twelvedata.default.api_key": "fakeTwelveKey123456",
  "massive.default.api_key": "fakeMassiveKey123456",
};
const YAHOO = "query2.finance.yahoo.com";

const equity = async (o: TestCoreOptions = {}) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: KEYS, ...o });
  new Toolset(core);                                   // attaches the tool runner that ctx.use needs (kis_daily)
  return core;
};
type TestCore = Awaited<ReturnType<typeof equity>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (core: TestCore, args: Record<string, unknown>): Promise<any> =>
  core.registry.get("equity")!.module.tools!.ohlcv!.handler(args, core.pipeline.context("equity", undefined, GET));

const sec = (y: number, m: number, d: number, h = 0, min = 0): number => Date.UTC(y, m - 1, d, h, min) / 1000;
const day = (y: number, m: number, d: number): string => String(sec(y, m, d));
const charts = (core: TestCore): Recorded[] => core.requests.filter((r) => r.url.hostname === YAHOO);
const q = (r: Recorded): Record<string, string> => Object.fromEntries(r.url.searchParams.entries());

/** [epoch s, open, high, low, close, volume, adjclose] */
type Bar = [number, number | null, number | null, number | null, number | null, number | null, (number | null)?];
function chart(bars: Bar[], meta: Record<string, unknown> = {}): unknown {
  const col = (i: number) => bars.map((b) => b[i] ?? null);
  return {
    chart: {
      error: null,
      result: [{
        meta: { symbol: "AAPL", exchangeName: "NMS", instrumentType: "EQUITY", exchangeTimezoneName: "America/New_York", firstTradeDate: 345479400, ...meta },
        timestamp: bars.map((b) => b[0]),
        indicators: {
          quote: [{ open: col(1), high: col(2), low: col(3), close: col(4), volume: col(5) }],
          adjclose: [{ adjclose: bars.map((b) => (b[6] === undefined ? b[4] : b[6])) }],
        },
      }],
    },
  };
}
const yahooError = (code: string, description: string, status: number): FakeReply => ({ status, json: { chart: { result: null, error: { code, description } } } });
const ABNB_FIRST_TRADE = 1607610600;                     // 2020-12-10 09:30 New York
const shiftDay = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** KIS domestic rows, newest first: `count` calendar days ending at `last` (YYYYMMDD). */
const kisPage = (last: string, count: number) => Array.from({ length: count }, (_, i) => {
  const d = shiftDay(`${last.slice(0, 4)}-${last.slice(4, 6)}-${last.slice(6)}`, -i).replaceAll("-", "");
  return { stck_bsop_date: d, stck_oprc: "1", stck_hgpr: "2", stck_lwpr: "0.5", stck_clpr: "1.5", acml_vol: "10" };
});
const abnbMeta = { symbol: "ABNB", firstTradeDate: ABNB_FIRST_TRADE };

describe("equity_ohlcv", () => {
  beforeEach(() => resetKisTokens());

  it("yahoo rows are normalised and adjusted closes used", async () => {
    const bars: Bar[] = [
      [sec(2026, 1, 2, 14, 30), 100, 110, 90, 105, 1000, 52.5],     // adjclose / close = 0.5
      [sec(2026, 1, 5, 14, 30), null, null, null, null, null, null], // a row Yahoo leaves empty is dropped
      [sec(2026, 1, 6, 14, 30), 200, 220, 180, 210, 2000, 210],
    ];
    const core = await equity({ respond: (r) => (r.url.hostname === YAHOO ? { status: 200, json: chart(bars) } : undefined) });
    const env = await run(core, { symbol: "aapl", provider: "yahoo", start: "2026-01-02", end: "20260106" });
    expect(env).toMatchObject({
      ok: true, connector: "yahoo", unofficial: true, adjusted: true, frequency: "daily", timezone: "America/New_York",
      as_of: { latest_bar: "2026-01-06" },
    });
    expect(env.data).toEqual([
      { date: "2026-01-02", open: 50, high: 55, low: 45, close: 52.5, volume: 1000 },
      { date: "2026-01-06", open: 200, high: 220, low: 180, close: 210, volume: 2000 },
    ]);
    expect(env.coverage).toEqual({ first_trade_date: "1980-12-12" });
    expect(env.tried).toBeUndefined();
    const req = charts(core)[0]!;
    expect(req.url.pathname).toBe("/v8/finance/chart/AAPL");
    expect(q(req)).toEqual({ interval: "1d", period1: day(2026, 1, 2), period2: day(2026, 1, 7) });

    const raw = await run(core, { symbol: "AAPL", provider: "yahoo", start: "2026-01-02", end: "2026-01-06", adjusted: false });
    expect(raw).toMatchObject({ ok: true, adjusted: false, unofficial: true });
    expect(raw.data[0]).toEqual({ date: "2026-01-02", open: 100, high: 110, low: 90, close: 105, volume: 1000 });
  });

  it("yahoo without start asks for one year; intraday dates keep the time in the exchange zone", async () => {
    const core = await equity({
      respond: (r) => {
        if (r.url.hostname !== YAHOO) return undefined;
        const json = chart([[sec(2026, 1, 2, 14, 30), 1, 2, 0.5, 1.5, 10]]) as { chart: { result: Array<{ indicators: Record<string, unknown> }> } };
        if (r.url.searchParams.get("interval") === "1h") delete json.chart.result[0]!.indicators.adjclose;   // as Yahoo: no adjclose intraday
        return { status: 200, json };
      },
    });
    const daily = await run(core, { symbol: "AAPL", provider: "yahoo" });
    expect(q(charts(core)[0]!)).toEqual({ interval: "1d", range: "1y" });
    expect(daily.data[0].date).toBe("2026-01-02");
    const hourly = await run(core, { symbol: "AAPL", provider: "yahoo", interval: "1h" });
    expect(q(charts(core)[1]!)).toMatchObject({ interval: "1h" });
    expect(hourly.data[0].date).toBe("2026-01-02T09:30:00-05:00");
    expect(hourly).toMatchObject({ frequency: "hourly", unofficial: true, adjusted: false, adjustment: expect.stringContaining("no adjusted close") });
    expect(hourly.data[0].close).toBe(1.5);
  });

  it("period counts back from end or today, over months of other lengths; nonsense and a start beside it are refused", async () => {
    const asked = async (args: Record<string, unknown>): Promise<string> => {
      const core = await equity({ clock: fakeClock(Date.UTC(2026, 11, 26, 3)), respond: () => ({ status: 200, json: chart([[sec(2026, 11, 2), 1, 1, 1, 1, 1, 1]]) }) });
      const env = await run(core, { symbol: "AAPL", provider: "yahoo", ...args });
      return charts(core).length > 0 ? new Date(Number(q(charts(core)[0]!).period1) * 1000).toISOString().slice(0, 10) : String(env.cause);
    };
    expect(await asked({ period: "1mo" })).toBe("2026-11-26");
    expect(await asked({ period: "ytd" })).toBe("2026-01-01");
    expect(await asked({ period: "2wk" })).toBe("2026-12-12");
    expect(await asked({ period: "1mo", end: "2026-03-31" })).toBe("2026-02-28");
    expect(await asked({ period: "1y", end: "2024-02-29" })).toBe("2023-02-28");
    expect(await asked({ period: "1mo", end: 20260331 })).toBe("2026-02-28");
    expect(await asked({ period: "long" })).toBe("bad_request");
    expect(await asked({ period: "1y", start: "2026-01-01" })).toBe("bad_request");
  });

  it("a range wholly before listing is ok with no data and a reason", async () => {
    const core = await equity({
      respond: (r) => {
        if (r.url.hostname !== YAHOO) return undefined;
        if (r.url.searchParams.get("range") === "5d") return { status: 200, json: chart([], abnbMeta) };
        return yahooError("Bad Request", `Data doesn't exist for startDate = ${day(2019, 1, 1)}, endDate = ${day(2020, 1, 1)}`, 400);
      },
    });
    const env = await run(core, { symbol: "ABNB", provider: "yahoo", start: "2019-01-01", end: "2019-12-31" });
    expect(env).toMatchObject({ ok: true, connector: "yahoo", unofficial: true, data: [], as_of: { latest_bar: null }, timezone: "America/New_York" });
    expect(env.coverage).toMatchObject({
      first_trade_date: "2020-12-10",
      no_data_reason: "requested range ends before the first trade date (listing)",
      upstream_message: expect.stringContaining("Data doesn't exist"),
    });
    expect(env.cause).toBeUndefined();
    expect(env.error).toBeUndefined();
    expect(env.http_status).toBeUndefined();                 // no failure trace outside coverage
    expect(JSON.stringify({ ...env, coverage: undefined })).not.toContain("Data doesn't exist");
    expect(charts(core).map((r) => q(r).range ?? "period")).toEqual(["period", "5d"]);
  });

  it("a start before listing is refetched from the first trade date with coverage", async () => {
    const core = await equity({
      respond: (r) => {
        if (r.url.hostname !== YAHOO) return undefined;
        const p = q(r);
        if (p.range === "5d") return { status: 200, json: chart([], abnbMeta) };
        if (p.period1 === day(2020, 12, 10)) {
          return { status: 200, json: chart([[ABNB_FIRST_TRADE, 146, 165, 141.25, 144.71, 70447500], [ABNB_FIRST_TRADE + 86400, 146.55, 151.5, 135.1, 139.25, 26980800]], abnbMeta) };
        }
        return yahooError("Bad Request", "Data doesn't exist for startDate = 1577836800, endDate = 1607731200", 400);
      },
    });
    const env = await run(core, { symbol: "ABNB", provider: "yahoo", start: "2020-01-01", end: "2020-12-11" });
    expect(env).toMatchObject({ ok: true, unofficial: true, as_of: { latest_bar: "2020-12-11" } });
    expect(env.data.map((b: { date: string }) => b.date)).toEqual(["2020-12-10", "2020-12-11"]);
    expect(env.coverage).toEqual({
      first_trade_date: "2020-12-10", requested_start: "2020-01-01", first_bar: "2020-12-10",
      note: "no data before first_bar: listing date",
    });
    const calls = charts(core);
    expect(calls).toHaveLength(3);
    expect(q(calls[2]!)).toEqual({ interval: "1d", period1: day(2020, 12, 10), period2: day(2020, 12, 12) });
  });

  it("twelvedata no-data error becomes an empty ok answer with coverage", async () => {
    const core = await equity({
      respond: (r) => (r.url.pathname === "/time_series"
        ? { status: 200, json: { code: 400, message: "No data is available on the specified dates. Try setting different start/end dates.", status: "error" } }
        : undefined),
    });
    const env = await run(core, { symbol: "abnb", provider: "twelvedata", start: "2019-01-01", end: "2019-12-31" });
    expect(env).toMatchObject({ ok: true, connector: "twelvedata", data: [], adjusted: "per Twelve Data plan (splits)" });
    expect(env.coverage).toEqual({
      no_data_reason: "provider reports no data in the requested range (e.g. before listing)",
      upstream_message: expect.stringContaining("No data is available"),
    });
    expect(env.cause).toBeUndefined();
    expect(env.error).toBeUndefined();
    expect(env.http_status).toBeUndefined();
    const p = q(core.requests[0]!);
    expect(p).toEqual({ symbol: "ABNB", interval: "1day", start_date: "2019-01-01", end_date: "2020-01-01", outputsize: "5000", order: "ASC" });
    // adjusted:false cannot be honoured there: the answer says so
    const raw = await run(core, { symbol: "abnb", provider: "twelvedata", start: "2019-01-01", end: "2019-12-31", adjusted: false });
    expect(raw.adjustment).toMatch(/adjusted:false is not available at Twelve Data/);
  });

  it("twelvedata, tiingo and massive rows become the same numeric shape", async () => {
    const core = await equity({
      respond: (r) => {
        if (r.url.pathname === "/time_series") {
          return { status: 200, json: { meta: { symbol: "AAPL", interval: "1week", exchange_timezone: "America/New_York" }, status: "ok",
            values: [{ datetime: "2026-01-02", open: "100.5", high: "110", low: "90", close: "105", volume: "1000" }] } };
        }
        if (r.url.hostname === "api.tiingo.com") {
          return { status: 200, json: [{ date: "2026-01-02T00:00:00.000Z", open: 100, high: 110, low: 90, close: 105, volume: 1000,
            adjOpen: 50, adjHigh: 55, adjLow: 45, adjClose: 52.5, adjVolume: 2000, divCash: 0, splitFactor: 1 }] };
        }
        if (r.url.hostname === "api.massive.com") {
          return { status: 200, json: { status: "OK", results: [{ t: Date.UTC(2023, 10, 13, 5), o: 1, h: 2, l: 0.5, c: 1.5, v: 300, vw: 1.2, n: 9 }] } };
        }
        return undefined;
      },
    });
    const td = await run(core, { symbol: "AAPL", provider: "twelvedata", interval: "1wk", start: "2026-01-01", end: "2026-01-31" });
    expect(td).toMatchObject({ ok: true, frequency: "weekly", timezone: "America/New_York", meta: { interval: "1week" } });
    expect(td.data).toEqual([{ date: "2026-01-02", open: 100.5, high: 110, low: 90, close: 105, volume: 1000 }]);
    expect(q(core.requests.at(-1)!)).toMatchObject({ interval: "1week" });

    const ti = await run(core, { symbol: "AAPL", provider: "tiingo", start: "2026-01-02", end: "2026-01-02" });
    expect(ti).toMatchObject({ ok: true, adjusted: true, frequency: "daily" });
    expect(ti.data).toEqual([{ date: "2026-01-02", open: 50, high: 55, low: 45, close: 52.5, volume: 2000 }]);
    expect(core.requests.at(-1)!.url.pathname).toBe("/tiingo/daily/aapl/prices");
    const tiRaw = await run(core, { symbol: "AAPL", provider: "tiingo", start: "2026-01-02", end: "2026-01-02", adjusted: false });
    expect(tiRaw.data).toEqual([{ date: "2026-01-02", open: 100, high: 110, low: 90, close: 105, volume: 1000 }]);

    // massive: the default window is the year ending today (UTC; the fake clock is 2023-11-14).
    const ma = await run(core, { symbol: "aapl", provider: "massive" });
    expect(ma).toMatchObject({ ok: true, adjusted: true, frequency: "daily", as_of: { latest_bar: "2023-11-13" } });
    expect(ma.data).toEqual([{ date: "2023-11-13", open: 1, high: 2, low: 0.5, close: 1.5, volume: 300, vwap: 1.2 }]);
    const mreq = core.requests.at(-1)!;
    expect(mreq.url.pathname).toBe("/v2/aggs/ticker/AAPL/range/1/day/2022-11-14/2023-11-14");
    expect(q(mreq)).toEqual({ adjusted: "true", sort: "asc", limit: "50000" });
  });

  it("massive: a bar that begins at 21:00 of the evening before is of the next day", async () => {
    const core = await equity({ respond: (r) => (r.url.hostname === "api.massive.com" ? { status: 200, json: { status: "OK", results: [{ t: Date.UTC(2026, 11, 30, 2), o: 1, h: 2, l: 0.5, c: 136.67, v: 300 }] } } : undefined) });
    expect((await run(core, { symbol: "NVDA", provider: "massive", start: "2026-12-29", end: "2026-12-31" })).data).toMatchObject([{ date: "2026-12-30", close: 136.67 }]);
  });

  it("a symbol two sources do not know and the last has no bars of is a wrong symbol, not an empty history", async () => {
    const all = (bars: unknown[]) => equity({ respond: (r) => {
      if (r.url.hostname === YAHOO) return { status: 404, json: { chart: { result: null, error: { code: "Not Found", description: "No data found, symbol may be delisted" } } } };
      if (r.url.hostname === "api.tiingo.com") return { status: 404, json: { detail: "Error: Ticker 'ZZZQX' not found" } };
      if (r.url.hostname === "api.twelvedata.com") return { status: 404, json: { code: 404, message: "**symbol** or **figi** parameter is missing or invalid.", status: "error" } };
      if (r.url.hostname === "api.massive.com") return { status: 200, json: { ticker: "ZZZQX", resultsCount: bars.length, status: "OK", ...(bars.length ? { results: bars } : {}) } };
      return undefined;
    } });
    const none = await run(await all([]), { symbol: "ZZZQX" });
    expect(none).toMatchObject({ ok: false, cause: "bad_request" }); expect(none.error).toContain("no source has prices for the symbol ZZZQX"); expect(none.error).toContain("massive has no bars"); expect(none.data).toBeUndefined();
    expect((await run(await all([{ t: Date.parse("2026-01-02T05:00:00Z"), o: 1, h: 2, l: 1, c: 2, v: 3 }]), { symbol: "ZZZQX", start: "2026-01-01", end: "2026-01-05" })).data).toHaveLength(1);
  });
  it("auto falls back to the next source and says so in tried", async () => {
    const core = await equity({
      respond: (r) => {
        if (r.url.hostname === YAHOO) return { status: 429, json: { finance: { error: "Too Many Requests" } } };
        if (r.url.hostname === "api.tiingo.com") {
          return { status: 200, json: [{ date: "2026-01-02T00:00:00.000Z", open: 100, high: 110, low: 90, close: 105, volume: 1000,
            adjOpen: 50, adjHigh: 55, adjLow: 45, adjClose: 52.5, adjVolume: 2000 }] };
        }
        return undefined;
      },
    });
    const env = await run(core, { symbol: "AAPL", start: "2026-01-02", end: "2026-01-02" });
    expect(env).toMatchObject({ ok: true, connector: "tiingo", data: [{ date: "2026-01-02", close: 52.5 }] });
    expect(env.tried[0]).toMatchObject({ connector: "yahoo", cause: "rate_limited" });
    expect(env.tried).toHaveLength(1);
    expect(env.unofficial).toBeUndefined();
  });

  it("a 6-digit code goes to KIS first", async () => {
    const row = (d: string, c: string) => ({ stck_bsop_date: d, stck_oprc: "70000", stck_hgpr: "71000", stck_lwpr: "69000", stck_clpr: c, acml_vol: "1234567" });
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.pathname.endsWith("/inquire-daily-itemchartprice")
        ? { status: 200, json: { rt_cd: "0", msg1: "OK", output1: {}, output2: [row("20260105", "70500"), row("20260102", "70100")] } }
        : undefined),
    });
    const env = await run(core, { symbol: "005930", start: "2026-01-02", end: "2026-01-05" });
    expect(env).toMatchObject({ ok: true, connector: "kis", timezone: "Asia/Seoul", frequency: "daily", adjusted: true, as_of: { latest_bar: "2026-01-05" } });
    expect(env.data).toEqual([
      { date: "2026-01-02", open: 70000, high: 71000, low: 69000, close: 70100, volume: 1234567 },
      { date: "2026-01-05", open: 70000, high: 71000, low: 69000, close: 70500, volume: 1234567 },
    ]);
    expect(env.tried).toBeUndefined();
    expect(charts(core)).toHaveLength(0);
    const daily = core.requests.filter((r) => r.url.pathname.endsWith("/inquire-daily-itemchartprice"));
    expect(daily).toHaveLength(1);
    expect(q(daily[0]!)).toMatchObject({ FID_INPUT_ISCD: "005930", FID_INPUT_DATE_1: "20260102", FID_INPUT_DATE_2: "20260105", FID_ORG_ADJ_PRC: "0" });
  });
  it("the newest bar closes at the official price of 15:30, not at the last one of the after-market", async () => {
    const row = (d: string, c: string) => ({ stck_bsop_date: d, stck_oprc: "177300", stck_hgpr: "177600", stck_lwpr: "175100", stck_clpr: c, acml_vol: "1" });
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS }, clock: fakeClock(Date.parse("2026-12-30T21:00:00+09:00")),
      respond: (r) => (r.url.pathname.endsWith("/inquire-daily-itemchartprice") ? { status: 200, json: { rt_cd: "0", output1: {}, output2: [row("20261230", "176500"), row("20261229", "181100")] } }
        : r.url.pathname.endsWith("/inquire-time-dailychartprice") ? { status: 200, json: { rt_cd: "0", output1: {}, output2: [{ stck_bsop_date: "20261230", stck_cntg_hour: "153000", stck_prpr: "176100" }] } }
        : r.url.hostname === "date.nager.at" ? { status: 200, json: [] } : undefined),
    });
    const env = await run(core, { symbol: "005930", provider: "kis", start: "2026-12-29" });
    expect(env.data.map((b: { close: number }) => b.close)).toEqual([181100, 176100]);
    expect(env.note).toContain("KIS gives 176500, the last price of the after-market");
  });
  it("an ETF: its payouts inside the adjusted prices are said", async () => {
    const row = (d: string, c: string) => ({ stck_bsop_date: d, stck_oprc: "70000", stck_hgpr: "71000", stck_lwpr: "69000", stck_clpr: c, acml_vol: "1234567" });
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.pathname.endsWith("/inquire-daily-itemchartprice")
        ? { status: 200, json: { rt_cd: "0", msg1: "OK", output1: {}, output2: [{ ...row("20260105", "70500"), flng_cls_code: "03", prtt_rate: "-1.16" }, row("20260102", "70100")] } }
        : undefined),
    });
    const env = await run(core, { symbol: "005930", start: "2026-01-02", end: "2026-01-05" });
    expect(String(env.adjustment)).toMatch(/payouts are in it \(분배락: 2026-01-05 1\.16%\).*As traded: adjusted: false/);
  });

  it("an index comes 50 bars a call: all of them are read, back to start", async () => {
    const all = Array.from({ length: 130 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10).replaceAll("-", "")).reverse();
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => {
        if (!r.url.pathname.endsWith("/inquire-daily-indexchartprice")) return undefined;
        const [from, to] = [q(r).FID_INPUT_DATE_1!, q(r).FID_INPUT_DATE_2!];
        return { status: 200, json: { rt_cd: "0", msg1: "OK", output1: {}, output2: all.filter((d) => d >= from && d <= to).slice(0, 50).map((d) => ({ stck_bsop_date: d, bstp_nmix_prpr: "4100" })) } };
      },
    });
    const env = await run(core, { symbol: "KOSPI", start: "2026-01-01", end: "2026-05-10" });
    expect((env.data as { date: string }[]).map((r) => r.date)).toHaveLength(130);
    expect((env.data as { date: string }[])[0]!.date).toBe("2026-01-01");
    expect(env).toMatchObject({ complete: true, kis_calls: 3 });
    expect(env.note).toBeUndefined();
  });
  it("a KRX index name goes to the KIS index chart, unadjusted, and Yahoo gets its own symbol when KIS fails", async () => {
    const row = (d: string, c: string) => ({ stck_bsop_date: d, bstp_nmix_oprc: "4000.1", bstp_nmix_hgpr: "4050.2", bstp_nmix_lwpr: "3990.3", bstp_nmix_prpr: c, acml_vol: "300000" });
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.pathname.endsWith("/inquire-daily-indexchartprice")
        ? { status: 200, json: { rt_cd: "0", msg1: "OK", output1: {}, output2: [row("20260105", "4135.00"), row("20260102", "4100.05")] } }
        : undefined),
    });
    const env = await run(core, { symbol: "KOSPI", start: "2026-01-02", end: "2026-01-05" });
    expect(env).toMatchObject({ ok: true, connector: "kis", adjusted: false, timezone: "Asia/Seoul" });
    expect(env.data).toEqual([
      { date: "2026-01-02", open: 4000.1, high: 4050.2, low: 3990.3, close: 4100.05, volume: 300000 },
      { date: "2026-01-05", open: 4000.1, high: 4050.2, low: 3990.3, close: 4135, volume: 300000 },
    ]);
    const idx = core.requests.filter((r) => r.url.pathname.endsWith("/inquire-daily-indexchartprice"));
    expect(q(idx[0]!)).toMatchObject({ FID_COND_MRKT_DIV_CODE: "U", FID_INPUT_ISCD: "0001", FID_INPUT_DATE_1: "20260102", FID_INPUT_DATE_2: "20260105" });
    expect(idx[0]!.headers.tr_id).toBe("FHKUP03500100");
    expect(charts(core)).toHaveLength(0);

    const down = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.pathname.endsWith("/inquire-daily-indexchartprice") ? { status: 500, json: { rt_cd: "1", msg1: "down" } }
        : r.url.hostname === YAHOO ? { status: 200, json: chart([[sec(2026, 1, 2), 1, 2, 0.5, 1.5, 10, 1.5]], { symbol: "^KS11", exchangeTimezoneName: "Asia/Seoul", instrumentType: "INDEX" }) } : undefined),
    });
    const fb = await run(down, { symbol: "^KS11", start: "2026-01-02", end: "2026-01-02" });
    expect(fb).toMatchObject({ ok: true, connector: "yahoo" });
    expect(fb.tried[0]).toMatchObject({ connector: "kis" });
    expect(charts(down)[0]!.url.pathname).toContain(encodeURIComponent("^KS11"));
  });

  it("kis pages back by 100 bars until the requested start", async () => {
    // Newest first, `count` calendar days ending at `last` (YYYYMMDD), as KIS lists them.
    const pageOf = (last: string, count: number) => Array.from({ length: count }, (_, i) => {
      const d = new Date(Date.UTC(+last.slice(0, 4), +last.slice(4, 6) - 1, +last.slice(6)) - i * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
      return { stck_bsop_date: d, stck_oprc: "1", stck_hgpr: "2", stck_lwpr: "0.5", stck_clpr: "1.5", acml_vol: "10" };
    });
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => {
        if (!r.url.pathname.endsWith("/inquire-daily-itemchartprice")) return undefined;
        const end = r.url.searchParams.get("FID_INPUT_DATE_2")!;
        // a full page of 100 ending 2026-01-05 (back to 2025-09-28), then the 8 days left down to the start
        return { status: 200, json: { rt_cd: "0", output2: end === "20260105" ? pageOf(end, 100) : pageOf(end, 8) } };
      },
    });
    const env = await run(core, { symbol: "005930", provider: "kis", start: "2025-09-20", end: "2026-01-05" });
    expect(env).toMatchObject({ ok: true, connector: "kis", kis_calls: 2, complete: true });
    expect(env.pages).toBeUndefined();                     // only a set cut short carries pages
    expect(env.data).toHaveLength(108);
    expect([env.data[0].date, env.data[7].date, env.data[8].date, env.data.at(-1).date]).toEqual(["2025-09-20", "2025-09-27", "2025-09-28", "2026-01-05"]);
    expect(env.coverage).toBeUndefined();
    const ends = core.requests.filter((r) => r.url.pathname.endsWith("/inquire-daily-itemchartprice")).map((r) => r.url.searchParams.get("FID_INPUT_DATE_2"));
    expect(ends).toEqual(["20260105", "20250927"]);
  });

  it("without KIS keys a 6-digit code is read from Yahoo as .KS, or .KQ for a KOSDAQ listing", async () => {
    const core = await equity({
      respond: (r) => {
        if (r.url.hostname !== YAHOO) return undefined;
        const sym = r.url.pathname.split("/").pop();
        if (sym === "005930.KS") return { status: 200, json: chart([[sec(2026, 1, 2), 1, 2, 0.5, 1.5, 10]], { symbol: sym, exchangeName: "KSC", exchangeTimezoneName: "Asia/Seoul" }) };
        if (sym === "247540.KS") return { status: 200, json: chart([], { symbol: sym, exchangeName: "KOE", instrumentType: "MUTUALFUND", exchangeTimezoneName: "Asia/Seoul" }) };
        if (sym === "247540.KQ") return { status: 200, json: chart([[sec(2026, 1, 2), 1, 2, 0.5, 1.5, 10]], { symbol: sym, exchangeName: "KOE", exchangeTimezoneName: "Asia/Seoul" }) };
        return yahooError("Not Found", "No data found, symbol may be delisted", 404);
      },
    });
    const kospi = await run(core, { symbol: "005930" });
    expect(kospi).toMatchObject({ ok: true, connector: "yahoo", symbol_used: "005930.KS", timezone: "Asia/Seoul", data: [{ date: "2026-01-02" }] });
    expect(kospi.tried).toEqual([{ connector: "kis", cause: "not_configured" }]);
    const kosdaq = await run(core, { symbol: "247540" });
    expect(kosdaq).toMatchObject({ ok: true, symbol_used: "247540.KQ" });
    const none = await run(core, { symbol: "999999", provider: "yahoo" });
    expect(none).toMatchObject({ ok: false, connector: "yahoo" });
    expect(none.error).toMatch(/999999\.KS.*999999\.KQ/);
  });

  it("a Korean code Yahoo only answers with stale placeholders fails cleanly, without the placeholder's data", async () => {
    const core = await equity({
      respond: (r) => (r.url.hostname === YAHOO
        ? { status: 200, json: chart([[sec(2019, 3, 4), 9, 9, 9, 9, 0]], { symbol: r.url.pathname.split("/").pop(), exchangeName: "YHD", instrumentType: "MUTUALFUND" }) }
        : undefined),
    });
    const env = await run(core, { symbol: "123456", provider: "yahoo" });
    expect(env).toMatchObject({ ok: false, cause: "upstream_error", connector: "yahoo", unofficial: true });
    expect(env.error).toMatch(/123456\.KS.*123456\.KQ/);
    expect(env.next_steps.join(" ")).toMatch(/005930\.KS/);
    for (const k of ["data", "retrieved_at", "http_status", "cached", "elapsed_ms", "upstream"]) expect(env).not.toHaveProperty(k);
  });

  it("an explicit source that fails keeps alternatives and says nothing else was tried", async () => {
    const core = await equity({ respond: (r) => (r.url.hostname === "api.tiingo.com" ? { status: 404, json: { detail: "Not found." } } : undefined) });
    const env = await run(core, { symbol: "NOPE", provider: "tiingo", start: "2026-01-02" });
    expect(env).toMatchObject({ ok: false, connector: "tiingo" });
    expect(env.alternatives).toEqual(expect.arrayContaining(["yahoo"]));
    expect(env.next_steps.join(" ")).toMatch(/did not try another source/);
    expect(env.tried).toBeUndefined();
  });

  it("when every source fails for a 6-digit code, the answer says the order came from the symbol", async () => {
    const core = await equity({ respond: (r) => (r.url.hostname === YAHOO ? { status: 503, json: {} } : undefined) });
    const env = await run(core, { symbol: "005930" });
    expect(env).toMatchObject({ ok: false });
    expect(env.tried.map((t: { connector: string }) => t.connector)).toEqual(["kis", "yahoo"]);
    expect(env.next_steps.join(" ")).toMatch(/6-digit/);
    expect(env.next_steps).toContainEqual(expect.stringMatching(/^secret_request\("kis"\) opens a page/));
  });

  // ---- fix round 1 ----------------------------------------------------------------------------------------------

  it("yahoo weekly and monthly bars dated before start are kept when their period reaches into the range", async () => {
    const at = (y: number, m: number, d: number): Bar => [sec(y, m, d, 14, 30), 1, 2, 0.5, 1.5, 10];
    const core = await equity({
      respond: (r) => {
        if (r.url.hostname !== YAHOO) return undefined;
        const weekly = r.url.searchParams.get("interval") === "1wk";
        // Yahoo dates a weekly bar by its Monday (2026-01-12 for a period1 of Thursday 2026-01-15), a monthly one by the 1st
        return { status: 200, json: chart(weekly
          ? [at(2026, 1, 5), at(2026, 1, 12), at(2026, 1, 19), at(2026, 1, 26), at(2026, 2, 2)]
          : [at(2025, 12, 1), at(2026, 1, 1), at(2026, 2, 1), at(2026, 3, 1)]) };
      },
    });
    const wk = await run(core, { symbol: "AAPL", provider: "yahoo", interval: "1wk", start: "2026-01-15", end: "2026-01-31" });
    expect(wk.data.map((b: { date: string }) => b.date)).toEqual(["2026-01-12", "2026-01-19", "2026-01-26"]);
    expect(wk).toMatchObject({ frequency: "weekly", as_of: { latest_bar: "2026-01-26" } });
    const mo = await run(core, { symbol: "AAPL", provider: "yahoo", interval: "1mo", start: "2026-01-15", end: "2026-02-10" });
    expect(mo.data.map((b: { date: string }) => b.date)).toEqual(["2026-01-01", "2026-02-01"]);
  });

  it("kis weekly and monthly bars are kept when their week or month overlaps the range", async () => {
    const bar = (d: string) => ({ stck_bsop_date: d, stck_oprc: "1", stck_hgpr: "2", stck_lwpr: "0.5", stck_clpr: "1.5", acml_vol: "10" });
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => {
        if (!r.url.pathname.endsWith("/inquire-daily-itemchartprice")) return undefined;
        const weekly = r.url.searchParams.get("FID_PERIOD_DIV_CODE") === "W";
        // weekly bars dated by the week's last business day, monthly ones by the month's first
        return { status: 200, json: { rt_cd: "0", output2: (weekly ? ["20260123", "20260116", "20260109"] : ["20260202", "20260102", "20251201"]).map(bar) } };
      },
    });
    const wk = await run(core, { symbol: "005930", provider: "kis", interval: "1wk", start: "2026-01-14", end: "2026-01-23" });
    expect(wk.data.map((b: { date: string }) => b.date)).toEqual(["2026-01-16", "2026-01-23"]);   // 01-09's week ends 01-11
    const mo = await run(core, { symbol: "005930", provider: "kis", interval: "1mo", start: "2026-01-15", end: "2026-02-20" });
    expect(mo.data.map((b: { date: string }) => b.date)).toEqual(["2026-01-02", "2026-02-02"]);
    expect(mo).toMatchObject({ frequency: "monthly", complete: true, kis_calls: 1 });
  });

  it("kis stops at the call cap with a structured marker and a coverage note naming the cap", async () => {
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.pathname.endsWith("/inquire-daily-itemchartprice")
        ? { status: 200, json: { rt_cd: "0", output2: kisPage(r.url.searchParams.get("FID_INPUT_DATE_2")!, 100) } }
        : undefined),
    });
    const env = await run(core, { symbol: "005930", provider: "kis", start: "2020-01-01", end: "2026-01-05" });
    const oldest = shiftDay("2026-01-05", -1999);              // 20 calls x 100 calendar days
    expect(env).toMatchObject({ ok: true, complete: false, kis_calls: 20, resume_end: shiftDay(oldest, -1) });
    // The same stop in the shape of a paged answer, for agents that look at pages.complete.
    expect(env.pages).toEqual({ complete: false, stopped: "call_cap", fetched: 20, items: 2000, next: { end: shiftDay(oldest, -1) } });
    expect(env.data).toHaveLength(2000);
    expect(env.coverage).toMatchObject({ requested_start: "2020-01-01", first_bar: oldest, note: expect.stringContaining("cap of 20 kis_daily calls") });
    expect(env.coverage.note).not.toMatch(/listing date/);
    expect(env.next_steps.join(" ")).toContain(`end ${shiftDay(oldest, -1)}`);
    expect(core.requests.filter((r) => r.url.pathname.endsWith("/inquire-daily-itemchartprice"))).toHaveLength(20);
  });

  it("a kis page that fails after earlier pages says how far it got and where to resume", async () => {
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => {
        if (!r.url.pathname.endsWith("/inquire-daily-itemchartprice")) return undefined;
        const end = r.url.searchParams.get("FID_INPUT_DATE_2")!;
        return end === "20260105"
          ? { status: 200, json: { rt_cd: "0", output2: kisPage(end, 100) } }
          : { status: 200, json: { rt_cd: "1", msg_cd: "EGW00201", msg1: "rate exceeded" } };
      },
    });
    const env = await run(core, { symbol: "005930", provider: "kis", start: "2025-01-01", end: "2026-01-05" });
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", complete: false, kis_calls: 1, bars_read: 100, resume_end: "2025-09-27" });
    expect(env.pages).toEqual({ complete: false, stopped: "failed", fetched: 1, items: 100, next: { end: "2025-09-27" } });
    expect(env.error).toMatch(/EGW00201/);
    expect(env.next_steps.join(" ")).toMatch(/call again with end 2025-09-27/);
  });

  it("kis pages that overlap at their edges give each date once", async () => {
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => {
        if (!r.url.pathname.endsWith("/inquire-daily-itemchartprice")) return undefined;
        const end = r.url.searchParams.get("FID_INPUT_DATE_2")!;
        // the second page repeats 2025-09-29 and 2025-09-28 from the first page's end
        return { status: 200, json: { rt_cd: "0", output2: end === "20260105" ? kisPage(end, 100) : kisPage("20250929", 8) } };
      },
    });
    const env = await run(core, { symbol: "005930", provider: "kis", start: "2025-09-22", end: "2026-01-05" });
    const dates = env.data.map((b: { date: string }) => b.date);
    expect(new Set(dates).size).toBe(dates.length);
    expect(dates).toHaveLength(106);
    expect([dates[0], dates.at(-1)]).toEqual(["2025-09-22", "2026-01-05"]);
    expect([...dates].sort()).toEqual(dates);
  });

  it("yahoo leaves a row without an adjusted close raw as a whole and counts it", async () => {
    const bars: Bar[] = [[sec(2026, 1, 2, 14, 30), 100, 110, 90, 105, 1000, 52.5], [sec(2026, 1, 5, 14, 30), 200, 220, 180, 210, 2000, null]];
    const core = await equity({ respond: (r) => (r.url.hostname === YAHOO ? { status: 200, json: chart(bars) } : undefined) });
    const env = await run(core, { symbol: "AAPL", provider: "yahoo", start: "2026-01-02", end: "2026-01-05" });
    expect(env.data).toEqual([
      { date: "2026-01-02", open: 50, high: 55, low: 45, close: 52.5, volume: 1000 },
      { date: "2026-01-05", open: 200, high: 220, low: 180, close: 210, volume: 2000 },
    ]);
    expect(env).toMatchObject({ adjusted: true, unadjusted_rows: 1, adjustment: expect.stringContaining("1 of 2 rows have no adjusted close") });
  });

  it("an index is said to leave dividends out, though Yahoo gives it an adjusted close", async () => {
    const answer = chart([[sec(2026, 1, 2, 14, 30), 100, 110, 90, 105, 1000, 105]]) as { chart: { result: Array<{ meta: Record<string, unknown> }> } };
    answer.chart.result[0]!.meta.instrumentType = "INDEX";
    const core = await equity({ respond: (r) => (r.url.hostname === YAHOO ? { status: 200, json: answer } : undefined) });
    const env = await run(core, { symbol: "^GSPC", provider: "yahoo", start: "2026-01-02", end: "2026-01-02" });
    expect(env.adjusted).toBe(false);
    expect(env.adjustment).toContain("leaves dividends out");
    expect(env.adjustment).toContain("^SP500TR");
  });

  it("yahoo's row for the day being traded joins its month's bar", async () => {
    const bars: Bar[] = [
      [sec(2026, 11, 1, 4), 759, 775, 686, 733, 1000, 733], [sec(2026, 12, 1, 5), 735, 741, 687, 731, 800, 731],
      [sec(2026, 12, 22, 21), 729, 745, 724, 728, 41, 728],
    ];
    const core = await equity({ clock: fakeClock(Date.UTC(2026, 11, 22, 22)), respond: (r) => (r.url.hostname === YAHOO ? { status: 200, json: chart(bars) } : undefined) });
    const env = await run(core, { symbol: "SPY", provider: "yahoo", interval: "1mo", start: "2026-11-01", end: "2026-12-31" });
    expect(env.data.map((b: { date: string }) => b.date)).toEqual(["2026-11-01", "2026-12-01"]);
    expect(env.data[1]).toEqual({ date: "2026-12-01", open: 735, high: 745, low: 687, close: 728, volume: 841 });
    expect(env.as_of.unfinished).toMatch(/2026-12-01 bar is not finished \(its period runs to 2026-12-31\)/);
  });

  it("a day's bar read before its close says it is not finished; after the close it does not", async () => {
    const respond: TestCoreOptions["respond"] = (r) => (r.url.pathname.endsWith("/inquire-daily-itemchartprice") ? { status: 200, json: { rt_cd: "0", output2: kisPage("20260105", 3) } } : undefined);
    const at = async (h: number, min: number) => run(await equity({ secrets: { ...KEYS, ...FAKE_KIS }, clock: fakeClock(Date.UTC(2026, 0, 5, h, min)), respond }), { symbol: "005930", provider: "kis", start: "2026-01-03", end: "2026-01-05" });
    expect((await at(4, 0)).as_of).toMatchObject({ latest_bar: "2026-01-05", unfinished: expect.stringContaining("that day's trading is not over") });
    resetKisTokens();
    expect((await at(6, 31)).as_of).toEqual({ latest_bar: "2026-01-05" });
  });

  it("yahoo's empty days and missing closes are named, with the day's quote beside a missing close", async () => {
    const bars: Bar[] = [
      [sec(2026, 1, 2, 14, 30), 100, 110, 90, 105, 1000, 105], [sec(2026, 1, 5, 14, 30), null, null, null, null, null, null],
      [sec(2026, 1, 6, 14, 30), 200, 220, 180, null, 2000, null],
    ];
    const meta = { regularMarketTime: sec(2026, 1, 6, 21), regularMarketPrice: 210 };
    const core = await equity({ respond: (r) => (r.url.hostname === YAHOO ? { status: 200, json: chart(bars, meta) } : undefined) });
    const env = await run(core, { symbol: "AAPL", provider: "yahoo", start: "2026-01-02", end: "2026-01-06" });
    expect(env.data.at(-1)).toMatchObject({ date: "2026-01-06", close: null });
    expect(env.gaps.join(" ")).toMatch(/without prices for 2026-01-05.*no close for 2026-01-06.*its quote for 2026-01-06 is 210/);
    expect(env.unadjusted_rows).toBeUndefined();
  });

  it("an unusable named source says whether it is disabled or lacks keys, without a request", async () => {
    const disabled = await equity({ config: "connectors:\n  disabled: [tiingo]\n" });
    const d = await run(disabled, { symbol: "AAPL", provider: "tiingo" });
    expect(d).toMatchObject({ ok: false, connector: "tiingo" });
    expect(d.error).toMatch(/disabled/);
    expect(d.error).not.toMatch(/keys/);
    const keyless = await equity({ secrets: { "tiingo.default.api_key": "fakeTiingoKey123456" } });
    const k = await run(keyless, { symbol: "AAPL", provider: "massive" });
    expect(k).toMatchObject({ ok: false, cause: "not_configured", connector: "massive", next_steps: [expect.stringMatching(/^secret_request\("massive"\) opens a page/)] });
    expect(k.error).toMatch(/not added yet/);
    expect(k.error).not.toMatch(/disabled/);
    expect([...disabled.requests, ...keyless.requests]).toHaveLength(0);
  });

  it("alternatives added after a named source fails take the symbol's shape", async () => {
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.hostname === YAHOO ? yahooError("Not Found", "No data found, symbol may be delisted", 404) : undefined),
    });
    const kr = await run(core, { symbol: "005930", provider: "yahoo" });
    expect(kr).toMatchObject({ ok: false, connector: "yahoo", alternatives: ["kis"] });
    const us = await run(core, { symbol: "ZZZZ", provider: "yahoo", start: "2026-01-02" });
    expect(us.alternatives).toEqual(["tiingo", "twelvedata", "massive"]);
  });

  it("kis overseas bars show the exchange used", async () => {
    const core = await equity({
      secrets: { ...KEYS, ...FAKE_KIS },
      respond: (r) => (r.url.pathname.endsWith("/dailyprice")
        ? { status: 200, json: { rt_cd: "0", output2: [{ xymd: "20260105", open: "1", high: "2", low: "0.5", clos: "1.5", tvol: "10" }] } }
        : undefined),
    });
    const env = await run(core, { symbol: "tsla", provider: "kis", exchange: "nys", start: "2026-01-02", end: "2026-01-05" });
    expect(env).toMatchObject({ ok: true, exchange: "NYS", timezone: "America/New_York", data: [{ date: "2026-01-05", close: 1.5, volume: 10 }] });
    expect(core.requests.find((r) => r.url.pathname.endsWith("/dailyprice"))!.url.searchParams.get("EXCD")).toBe("NYS");
  });

  it("kis leaves the volume of a foreign stock before a split as traded: it is adjusted with the prices", async () => {
    const day = (xymd: string, clos: string, tvol: string, tamt: string) => ({ xymd, open: clos, high: clos, low: clos, clos, tvol, tamt });
    const answer = (raw: boolean) => ({ status: 200, json: { rt_cd: "0", output2: [day("20261120", "79.24", "127860864", "10475818115"), day("20261119", raw ? "755.16" : "94.395", "15399591", "12138072363")] } });
    const start = (rawWorks: boolean) => equity({ secrets: { ...KEYS, ...FAKE_KIS }, respond: (r) => {
      if (!r.url.pathname.endsWith("/dailyprice")) return undefined;
      const raw = r.url.searchParams.get("MODP") === "0";
      return raw && !rawWorks ? { status: 200, json: { rt_cd: "1", msg_cd: "X", msg1: "no" } } : answer(raw);
    } });
    const ask = { symbol: "SNDK", provider: "kis", exchange: "NAS", start: "2026-11-19", end: "2026-11-20" };
    const env = await run(await start(true), ask);
    expect(env.data).toMatchObject([{ date: "2026-11-19", close: 94.395, volume: 123196728 }, { date: "2026-11-20", close: 79.24, volume: 127860864 }]);
    expect(env.adjustment).toContain("multiplied by the same ratio");
    const failed = await run(await start(false), ask);
    expect(failed.data[0].volume).toBe(15399591);
    expect(failed.adjustment).toContain("NOT adjusted");
  });

  it("a symbol with its .KQ suffix goes to Yahoo as given, without the board lookup", async () => {
    const core = await equity({
      respond: (r) => (r.url.hostname === YAHOO ? { status: 200, json: chart([[sec(2026, 1, 2), 1, 2, 0.5, 1.5, 10]], { symbol: "247540.KQ", exchangeName: "KOE", exchangeTimezoneName: "Asia/Seoul" }) } : undefined),
    });
    const env = await run(core, { symbol: "247540.kq", start: "2026-01-02", end: "2026-01-02" });
    expect(env).toMatchObject({ ok: true, connector: "yahoo", tried: [{ connector: "kis", cause: "not_configured" }] });
    expect(env.symbol_used).toBeUndefined();
    expect(charts(core).map((r) => r.url.pathname)).toEqual(["/v8/finance/chart/247540.KQ"]);
  });

  it("config sources.equity reorders the sources and reports ids it ignored", async () => {
    const core = await equity({
      config: "sources:\n  equity: [twelvedata, finnhub, yahoo]\n",
      respond: (r) => (r.url.pathname === "/time_series"
        ? { status: 200, json: { meta: { exchange_timezone: "America/New_York" }, status: "ok", values: [{ datetime: "2026-01-02", open: "1", high: "2", low: "0.5", close: "1.5", volume: "10" }] } }
        : undefined),
    });
    const env = await run(core, { symbol: "AAPL", start: "2026-01-02", end: "2026-01-02" });
    expect(env).toMatchObject({ ok: true, connector: "twelvedata", sources_ignored: ["finnhub"] });
    expect(env.tried).toBeUndefined();
    expect(charts(core)).toHaveLength(0);
  });

  it("bad dates and an interval a source lacks cost no request", async () => {
    const core = await equity();
    expect(await run(core, { symbol: "AAPL", start: "last tuesday" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("YYYY-MM-DD") });
    expect(await run(core, { symbol: "AAPL", provider: "tiingo", interval: "1h" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("1h") });
    expect(core.requests).toHaveLength(0);
  });
});
