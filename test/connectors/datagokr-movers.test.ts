import { describe, expect, it } from "vitest";
import { datagokr } from "../../connectors/datagokr.js";

const s = (srtnCd: string, clpr: number, vs: number, mrktCtg = "KOSDAQ") => ({ srtnCd, itmsNm: `n${srtnCd}`, mrktCtg, clpr: String(clpr), vs: String(vs), mrktTotAmt: String(clpr * 1000) });
// C is split three for one on the 14th: its close goes from 300 to 110, its reference price to 100, so it rose 10%.
const DAYS: Record<string, ReturnType<typeof s>[]> = {
  "20261211": [s("A", 100, 0), s("B", 200, 0), s("C", 300, 0), s("D", 300, 0, "KOSPI"), s("E", 0, 0)],
  "20261214": [s("A", 120, 20), s("B", 150, -50), s("C", 110, 10), s("D", 330, 30, "KOSPI"), s("E", 0, 0)],
  "20261216": [s("A", 150, 30), s("B", 100, -50), s("C", 110, 0), s("D", 600, 270, "KOSPI"), s("E", 10, 10), s("N", 50, 40)],
};
const run = async (args: Record<string, unknown>, total?: number) => {
  const asked: string[] = [];
  const ctx = { get: async (_c: string, _p: string, o: { params: Record<string, string> }) => {
    asked.push(o.params.basDt!); const item = DAYS[o.params.basDt!] ?? [];
    return { ok: true, source: "x", data: { response: { body: { items: { item }, totalCount: total ?? item.length } } } };
  } };
  return { r: await datagokr.tools!.stock_movers!.handler(args, ctx as never) as Record<string, any>, asked };
};

describe("datagokr_stock_movers", () => {
  it("ranks by the change from the close before the period, day by day; a split is no fall; the days really used are said", async () => {
    const { r, asked } = await run({ from: "20261214", to: "20261220" });
    expect(r.data.map((x: any) => [x.code, x.close_before, x.close, x.change_pct, x.adjusted])).toEqual([
      ["D", 300, 600, 100, undefined], ["A", 100, 150, 50, undefined], ["C", 100, 110, 10, true], ["B", 200, 100, -50, undefined]]);
    expect(r.note).toMatch(/close of 20261211 to the close of 20261216, of 4 stocks; 20261220 has no prices.*adjusted: true marks.*1 stocks listed since/);
    expect(asked.sort()).toEqual(["20261211", "20261214", "20261215", "20261216", "20261217", "20261218"]);   // none for the weekend
  });
  it("one market, the fallen first", async () => {
    const { r } = await run({ from: "20261214", to: "20261218", market: "KOSDAQ", order: "down", count: 1 });
    expect(r.data.map((x: any) => x.code)).toEqual(["B"]);
    expect(r.note).not.toContain("adjusted");
  });
  it("the base goes back over holidays; no day at all, a cut list, a period too long or the wrong way round are failures", async () => {
    expect((await run({ from: "20261216", to: "20261216" })).asked).toEqual(["20261215", "20261214", "20261216"]);
    expect((await run({ from: "20261221", to: "20261223" })).r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("No closing prices") });
    expect((await run({ from: "20261214", to: "20261218" }, 9999)).r).toMatchObject({ ok: false, cause: "upstream_error" });
    const long = await run({ from: "20200101", to: "20261218" });
    expect(long.r).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("three years") });
    expect(long.asked).toEqual([]);
    expect((await run({ from: "20261218", to: "20261214" })).r).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a year is the same ranking as every day multiplied, with a fraction of the days read", async () => {
    // 300 stocks for a year of weekdays; some are split, merged or given bonus shares, and the number of shares follows 20 weekdays later.
    let seed = 7;
    const rnd = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const days: string[] = [];
    for (let t = Date.UTC(2025, 11, 30); t <= Date.UTC(2026, 11, 23); t += 864e5) if (![0, 6].includes(new Date(t).getUTCDay())) days.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ""));
    const book = new Map<string, Record<string, string>[]>(days.map((d) => [d, []])), truth: Array<{ code: string; pct: number }> = [];
    for (let i = 0; i < 300; i++) {
      const code = String(100000 + i), drift = (rnd() - 0.5) * 0.02, event = i % 4 === 0 ? 1 + Math.floor(rnd() * (days.length - 2)) : -1, ratio = [5, 0.1, 3, 0.2][Math.floor(rnd() * 4)]!;
      let close = 100_000, factor = 1;
      days.forEach((d, k) => {
        const reference = k === event ? close / ratio : close, next = k === 0 ? close : reference * (1 + drift + (rnd() - 0.5) * 0.04);
        if (k > 0) factor *= next / reference;
        close = next;
        book.get(d)!.push({ srtnCd: code, itmsNm: code, mrktCtg: i % 2 ? "KOSPI" : "KOSDAQ", clpr: String(close), vs: String(k === 0 ? 0 : close - reference), mrktTotAmt: "1", lstgStCnt: String(event >= 0 && k >= event + 20 ? 1e6 * ratio : 1e6), basDt: d });
      });
      truth.push({ code, pct: (factor - 1) * 100 });
    }
    let whole = 0, single = 0;
    const ctx = { get: async (_c: string, _p: string, o: { params: Record<string, string> }) => {
      const { basDt, likeSrtnCd, beginBasDt, endBasDt } = o.params;
      if (basDt !== undefined) whole++; else single++;
      const item = basDt !== undefined ? book.get(basDt) ?? [] : days.filter((d) => d >= beginBasDt! && d < endBasDt!).map((d) => book.get(d)!.find((r) => r.srtnCd === likeSrtnCd)!);
      return { ok: true, source: "x", data: { response: { body: { items: { item }, totalCount: item.length } } } };
    } };
    for (const order of ["up", "down"]) {
      const r = await datagokr.tools!.stock_movers!.handler({ from: "20251231", to: "20261223", order, count: 15 }, ctx as never) as Record<string, any>;
      const right = [...truth].sort((x, y) => (order === "up" ? y.pct - x.pct : x.pct - y.pct)).slice(0, 15);
      expect(r.data.map((x: any) => x.code), order).toEqual(right.map((x) => x.code));
      r.data.forEach((x: any, i: number) => expect(x.change_pct).toBeCloseTo(right[i]!.pct, 1));
      expect(r.note).toMatch(/of 300 stocks/);
    }
    expect(whole / 2).toBeLessThan(60);
    expect(single / 2).toBeLessThan(75);
  });
});
