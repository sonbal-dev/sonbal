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
    for (const a of [{ start: "2020/01/01" }, { start: "2024-01-01", end: "2020-01-01" }, { interval: "1m", start: "2018-01-01" }, { base: "BTC/USDT" }]) expect((await run(c, a)).cause, JSON.stringify(a)).toBe("bad_request");
    expect(c.requests).toHaveLength(0);
  });
});
