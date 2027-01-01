import { describe, expect, it } from "vitest";
import { koreanDays } from "../../connectors/nagerdate/index.js";
import type { ConnectorContext } from "../../src/connectors/api.js";
import { closedOn, officialClose, saysClose, saysCloses, saysWhichDay } from "../../src/connectors/krx-day.js";

const HOLIDAYS = [{ date: "2027-01-01", localName: "새해" }, { date: "2026-12-25", localName: "크리스마스" }, { date: "2026-10-05", localName: "개천절 대체공휴일" }, { date: "2026-07-20", localName: "기념일", day_off: false }];
const at = (when: string, known = true): ConnectorContext => ({ now: () => Date.parse(when),
  use: (_: string, a: { year: number }) => Promise.resolve(known ? { ok: true, data: HOLIDAYS.filter((h) => h.date.startsWith(String(a.year))) } : { ok: false, cause: "unreachable", error: "x" }) }) as unknown as ConnectorContext;
const quote = { ok: true, as_of: { note: "real-time snapshot at retrieved_at" }, data: 1 };

describe("the day a Korean broker's price is of", () => {
  it.each([["2027-01-01T08:30:00+09:00", "2026-12-30", /does not trade today \(2027-01-01, a public holiday \(새해\)\)/], ["2026-12-31T11:00:00+09:00", "2026-12-30", /year-end closing/],
    ["2026-10-05T11:00:00+09:00", "2026-10-02", /대체공휴일/], ["2026-12-27T11:00:00+09:00", "2026-12-24", /a weekend/], ["2027-01-04T08:30:00+09:00", "2026-12-30", /has not opened yet/]])("%s", async (when, day, why) => {
    const env = await saysWhichDay(quote, at(when));
    expect(env).toMatchObject({ data: 1, as_of: { trading_day: day }, note: expect.stringMatching(why) });
  });
  it("nothing is said on a trading day, before nine of a venue that opens earlier, of a failed answer, or when the holidays did not come", async () => {
    expect(await saysWhichDay(quote, at("2027-01-04T10:00:00+09:00"))).toBe(quote);
    expect(await saysWhichDay(quote, at("2026-07-20T10:00:00+09:00"))).toBe(quote);
    expect(await saysWhichDay(quote, at("2027-01-04T08:30:00+09:00"), false)).toBe(quote);
    expect(await saysWhichDay(quote, at("2027-01-01T10:00:00+09:00", false))).toBe(quote);
    const failed = { ok: false, error: "x" };
    expect(await saysWhichDay(failed, at("2027-01-01T10:00:00+09:00"))).toBe(failed);
  });
  it("the last weekday of the year is closed when the 31st falls on a weekend", () => {
    expect(closedOn("2028-12-29", new Map())).toMatch(/year-end/);
    expect(closedOn("2028-12-28", new Map())).toBeUndefined();
    expect(closedOn("2027-12-30", new Map())).toBeUndefined();
  });
});

it("노동절 on a Saturday stands beside its substitute day", () => {
  const rows = koreanDays([{ date: "2027-05-03", localName: "노동절", name: "Labour Day", types: ["Public"] }], 2027);
  expect(rows.map((r) => [r.date, r.localName])).toEqual([["2027-05-01", "노동절"], ["2027-05-03", "노동절 대체공휴일"]]);
});

describe("the official close, where brokers give the last price of the after-market", () => {
  // KIS' minute bars of 삼성전자 on 2026-12-30: the closing auction at 15:30, then trades of 16:00 to 19:59.
  const bar = (hour: string, price: string, day = "20261230") => ({ stck_bsop_date: day, stck_cntg_hour: hour, stck_prpr: price });
  const asked: unknown[] = [];
  const kis = (when: string, usable = true, rows = [bar("153000", "176100"), bar("151900", "176900")]): ConnectorContext =>
    ({ ...at(when), usable: () => usable, get: (_: string, path: string, o: unknown) => { asked.push([path, o]); return Promise.resolve({ ok: true, data: { output2: rows } }); } }) as unknown as ConnectorContext;
  it("is found on a holiday, in the evening and before nine, and not while KRX trades", async () => {
    for (const when of ["2027-01-01T09:30:00+09:00", "2026-12-30T21:00:00+09:00", "2027-01-04T08:30:00+09:00"]) expect(await officialClose(kis(when), "005930"), when).toEqual({ date: "2026-12-30", price: 176100 });
    expect(asked[0]).toMatchObject([expect.stringContaining("inquire-time-dailychartprice"), { params: { FID_INPUT_HOUR_1: "153900", FID_INPUT_DATE_1: "20261230" } }]);
    expect(await officialClose(kis("2026-12-30T14:00:00+09:00"), "005930")).toBeUndefined();
  });
  it("is told where the broker's price is another, with its change", async () => {
    const env = await saysClose(quote, kis("2026-12-30T21:00:00+09:00"), { code: "005930", price: 176500, base: 181100 });
    expect(env).toMatchObject({ data: 1, official_close: { date: "2026-12-30", price: 176100, change_pct: -2.76 }, note: expect.stringContaining("official close of 2026-12-30 (15:30) is 176100") });
    expect(await saysClose(quote, kis("2026-12-30T21:00:00+09:00"), { code: "005930", price: 176100 })).toBe(quote);
    expect(await saysClose(quote, kis("2026-12-30T21:00:00+09:00", false), { code: "005930", price: 176500, close: 176100 })).toMatchObject({ official_close: { price: 176100 } });
  });
  it("stands in every row of a ranking, with the change to it", async () => {
    const rows = [{ code: "005930", price: 176500, change_pct: -2.54 }, { code: "005935", price: 176100, change_pct: 1 }];
    const env = await saysCloses({ ok: true, data: rows }, kis("2026-12-30T21:00:00+09:00"), rows, (_r, i) => [-4600, 1100][i]!);
    expect(env.data).toEqual([{ ...rows[0], official_close: 176100, official_change_pct: -2.76 }, { ...rows[1], official_close: 176100, official_change_pct: 0.63 }]);
    expect((await saysCloses({ ok: true, data: rows }, kis("2026-12-30T14:00:00+09:00"), rows, () => 0)).data).toBe(rows);
    const unread = await saysCloses({ ok: true, data: rows }, kis("2026-12-30T21:00:00+09:00", true, []), rows, () => 0);
    expect(unread.data).toBe(rows); expect(unread.note).toContain("can differ from the official close");
  });
  it("is said to be possibly another where it cannot be read, or for a list", async () => {
    for (const env of [await saysClose(quote, kis("2026-12-30T21:00:00+09:00", false), { code: "005930", price: 176500 }), await saysClose(quote, kis("2026-12-30T21:00:00+09:00")), await saysClose(quote, kis("2026-12-30T21:00:00+09:00", true, [bar("153000", "1", "20261229")]), { code: "005930", price: 176500 })]) {
      expect(env.official_close).toBeUndefined(); expect(env.note).toContain("can differ from the official close");
    }
  });
});
