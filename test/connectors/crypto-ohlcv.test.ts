import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const DAY = 864e5, T0 = Date.parse("2020-01-01");
/** An exchange with daily candles from 2020-01-01; Upbit's newest first. */
const exchange = (failAt = 0) => {
  let n = 0;
  return testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => {
      const u = new URL(r.url), q = u.searchParams;
      if (failAt > 0 && ++n >= failAt) return { status: 500, json: {} };
      if (u.pathname === "/api/v3/klines") {
        const from = Math.max(T0, Math.ceil(Number(q.get("startTime")) / DAY) * DAY), out = [];
        for (let t = from; t <= Number(q.get("endTime")) && out.length < 1000; t += DAY) out.push([t, "1", "3", "0.5", "2", "10", t + DAY - 1, "20", 5, "0", "0", "0"]);
        return { status: 200, json: out };
      }
      const out = [];
      for (let t = Math.floor((Date.parse(q.get("to")!) - 1) / DAY) * DAY; t >= T0 && out.length < 200; t -= DAY) out.push({ candle_date_time_utc: new Date(t).toISOString().slice(0, 19), opening_price: 1, high_price: 3, low_price: 0.5, trade_price: 2, candle_acc_trade_volume: 10, candle_acc_trade_price: 20 });
      return { status: 200, json: out };
    },
  });
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (c: Awaited<ReturnType<typeof exchange>>, args: Record<string, unknown>): Promise<any> => c.registry.get("crypto")!.module.tools!.ohlcv!.handler(args, c.pipeline.context("crypto", undefined, GET));

describe("crypto_ohlcv", () => {
  it.each(["binance", "upbit"])("%s: every page of the span, oldest first, each day once", async (ex) => {
    const c = await exchange();
    const r = await run(c, { exchange: ex, start: "2020-01-01", end: "2023-12-31" });
    expect(r.ok, String(r.error)).toBe(true);
    expect(r.data).toHaveLength(1461);
    expect(new Set(r.data.map((x: { time: string }) => x.time)).size).toBe(1461);
    expect([r.data[0], r.data[1460].time]).toEqual([{ time: "2020-01-01", open: 1, high: 3, low: 0.5, close: 2, volume: 10, quote_volume: 20 }, "2023-12-31"]);
    expect(r.unit).toContain(ex === "upbit" ? "KRW" : "USDT");
    expect(r.note).toContain('save: "<name>.csv"');
  });
  it("a page that fails gives no history with a hole; a start before the listing is said", async () => {
    expect(await run(await exchange(2), { start: "2020-01-01", end: "2023-12-31" })).toMatchObject({ ok: false, error: expect.stringContaining("would have a hole") });
    expect((await run(await exchange(), { start: "2019-01-01", end: "2020-02-01" })).note).toContain("none before 2020-01-01");
  });
  it("wrong dates and spans that are too long are refused before anything is asked", async () => {
    const c = await exchange();
    for (const a of [{ start: "2020-13-45" }, { start: "2024-01-01", end: "2020-01-01" }, { interval: "1m", start: "2018-01-01" }, { base: "BTC/ETH" }]) expect((await run(c, a)).cause, JSON.stringify(a)).toBe("bad_request");
    expect(c.requests).toHaveLength(0);
  });
});

/** The other exchanges, each in its own order of pages and columns, with daily candles from 2020-01-01. */
const others = () => testCore({
  builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
  respond: (r) => {
    const u = new URL(r.url), q = u.searchParams, back = (to: number, from: number, size: number, off = 0) => { const out: number[] = []; for (let t = Math.floor((to - off) / DAY) * DAY + off; t >= Math.max(T0 + off, from) && out.length < size; t -= DAY) out.push(t); return out; };
    if (u.pathname.startsWith("/api/v5/market/")) return { status: 200, json: { code: "0", data: back(Number(q.get("after")) - 1, 0, 300).map((t) => [String(t), "1", "3", "0.5", "2", "10", "11", "20", "1"]) } };
    if (u.pathname === "/v5/market/kline") return { status: 200, json: { retCode: 0, result: { list: back(Number(q.get("end")), Number(q.get("start")), 1000).map((t) => [String(t), "1", "3", "0.5", "2", "10", "20"]) } } };
    if (u.pathname === "/api/v4/spot/candlesticks") return { status: 200, json: back(Number(q.get("to")) * 1000, Number(q.get("from")) * 1000, 1000).reverse().map((t) => [String(t / 1000), "20", "2", "3", "0.5", "1", "10", "true"]) };
    return { status: 200, json: back(Date.parse(`${q.get("to")!.replace(" ", "T")}+09:00`) - 1, 0, 200, -9 * 36e5).map((t) => ({ candle_date_time_utc: new Date(t).toISOString().slice(0, 19), opening_price: 1, high_price: 3, low_price: 0.5, trade_price: 2, candle_acc_trade_volume: 10, candle_acc_trade_price: 20 })) };
  },
});
describe("crypto_ohlcv at the other exchanges", () => {
  it.each([["okx", "USDT"], ["bybit", "USDT"], ["gateio", "USDT"], ["bithumb", "KRW"]])("%s: the same rows, every day once", async (ex, quote) => {
    const r = await run(await others(), { exchange: ex, start: "2020-01-01", end: "2023-11-10" });
    expect(r.ok, String(r.error)).toBe(true); expect(r.data).toHaveLength(1410); expect(new Set(r.data.map((x: { time: string }) => x.time)).size).toBe(1410);
    expect([r.data[0], r.data.at(-1).time]).toEqual([{ time: "2020-01-01", open: 1, high: 3, low: 0.5, close: 2, volume: 10, quote_volume: 20 }, "2023-11-10"]); expect(r.unit).toContain(`in ${quote}`);
    if (ex === "bithumb") expect(r.unit).toContain("day in Korea");
  });
  it("Gate.io: windows before the listing are empty and passed over; further back than it gives is refused with the day", async () => {
    expect((await run(await others(), { exchange: "gateio", start: "2015-01-01", end: "2020-01-03" })).data.map((x: { time: string }) => x.time)).toEqual(["2020-01-01", "2020-01-02", "2020-01-03"]);
    const c = await others(), r = await run(c, { exchange: "gateio", interval: "1h", start: "2020-01-01", end: "2020-01-05" });
    expect(r.cause).toBe("bad_request"); expect(r.error).toMatch(/last 9990 candles of an interval only: of 1h from \d{4}-\d\d-\d\d on/); expect(c.requests).toHaveLength(0);
  });
});

it("a refusal for too many calls in a second is waited out, and the span comes whole", async () => {
  let n = 0;
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
    if (++n === 3) return { status: 429, json: { error: { name: 429, message: "Too many API requests." } } };
    const out = []; for (let t = Math.floor((Date.parse(new URL(r.url).searchParams.get("to")!) - 1) / DAY) * DAY; t >= T0 && out.length < 200; t -= DAY) out.push({ candle_date_time_utc: new Date(t).toISOString().slice(0, 19), opening_price: 1, high_price: 3, low_price: 0.5, trade_price: 2, candle_acc_trade_volume: 10, candle_acc_trade_price: 20 });
    return { status: 200, json: out };
  } });
  const slept: number[] = [], ctx = c.pipeline.context("crypto", undefined, GET);
  const r: any = await c.registry.get("crypto")!.module.tools!.ohlcv!.handler({ exchange: "upbit", start: "2020-01-01", end: "2021-12-31" }, { ...ctx, sleep: async (ms: number) => { slept.push(ms); await (c.clock as unknown as { advance(ms: number): void }).advance(ms); } });
  expect(r.ok, String(r.error)).toBe(true); expect(r.data).toHaveLength(731); expect(slept).toEqual([2200]);
});
