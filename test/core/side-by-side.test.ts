// A provider's lists side by side are rows to the one who gives fields or where.
import { describe, expect, it } from "vitest";
import { narrow, render } from "../../src/core/envelope.js";
import { Redactor } from "../../src/core/redact.js";
import type { Envelope } from "../../src/core/types.js";

const T = Date.parse("2026-12-28T22:00:00Z") / 1000, D = 86_400;
const chart = (): Envelope => ({ ok: true, connector: "yahoo", endpoint: "GET x", data: { chart: { result: [{ meta: { symbol: "AAA", gmtoffset: 39_600, validRanges: ["1d", "5d"] }, timestamp: [T, T + D, T + 2 * D], indicators: { quote: [{ close: [5, 9, null], high: [6, 11, 7] }], adjclose: [{ adjclose: [5, 9, 7] }] } }] } }, summary: { bars: 3 } } as unknown as Envelope);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const shown = (env: Envelope, view: object): any => JSON.parse(render(env, { max_chars: 9000, ...view }, new Redactor()));

describe("lists side by side", () => {
  it("are sorted and cut by where and fields as rows, with the local day of each time", () => {
    const r = shown(chart(), { where: { order_by: "high desc 2" }, fields: ["date", "high"] });
    expect(r.data).toEqual([{ date: "2026-12-30", high: 11 }, { date: "2026-12-31", high: 7 }]);
    expect(JSON.stringify(r.hints)).toContain("put together as rows");
    expect(narrow(chart(), ["date", "close"], { date: "2026-12-29" }).data).toEqual([{ date: "2026-12-29", close: 5 }]);
  });
  it("stay as the provider sends them without fields and where, and when these name something else", () => {
    expect(shown(chart(), {}).data).toEqual(chart().data);
    expect(shown(chart(), { fields: ["summary"] }).summary).toEqual({ bars: 3 });
    expect(JSON.stringify(shown(chart(), { where: { volume: 3 } }).page)).toContain("volume");
    const record = { ok: true, connector: "x", endpoint: "GET x", data: { quote: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, i])) } } as unknown as Envelope;
    expect(shown(record, { where: { volume: 3 } }).page.view_note).toMatch(/no effect/);
  });
  it("of hours and days in one answer the ones with the names asked for", () => {
    const w = { ok: true, connector: "w", endpoint: "GET x", data: { hourly: { time: ["a", "b", "c"], temperature_2m: [1, 2, 3], wind: [1, 1, 1] }, daily: { time: ["2027-01-01", "2027-01-02"], temperature_2m_max: [5, 8] } } } as unknown as Envelope;
    expect(narrow(w, undefined, { order_by: "temperature_2m_max desc 1" }).data).toEqual([{ time: "2027-01-02", temperature_2m_max: 8 }]);
  });
  it("records under the names of their days, and CSV, are rows too", () => {
    const days = { ok: true, connector: "a", endpoint: "GET x", data: { "Meta Data": { "1. Symbol": "AAPL" }, "Time Series (Daily)": { "2026-12-30": { "4. close": "337.1" }, "2026-12-29": { "4. close": "340.0" } } } } as unknown as Envelope;
    expect(shown(days, { where: { order_by: "4. close desc 1" } }).data).toEqual([{ date: "2026-12-29", "4. close": "340.0" }]);
    const csv = { ok: true, connector: "ecb", endpoint: "GET x", data: 'KEY,TIME_PERIOD,OBS_VALUE\r\n"a,b",2026-12-01,1.0907\r\n"a,b",2026-12-02,1.0856\r\n' } as unknown as Envelope;
    expect(shown(csv, { where: { order_by: "OBS_VALUE desc 1" } }).data).toEqual([{ KEY: "a,b", TIME_PERIOD: "2026-12-01", OBS_VALUE: "1.0907" }]);
    expect(shown(csv, {}).data).toBe(csv.data);
  });
  it("summer time is counted by the zone's name, not by the offset of today", () => {
    const at = (d: string): number => Date.parse(d) / 1000;
    const env = { ok: true, connector: "yahoo", endpoint: "GET x", data: { result: [{ meta: { timezone: "EST", exchangeTimezoneName: "America/New_York", gmtoffset: -18_000 }, timestamp: [at("2008-07-01T04:00:00Z"), at("2008-12-01T05:00:00Z")], high: [147.27, 51] }] } } as unknown as Envelope;
    expect(narrow(env, ["date", "high"], { order_by: "high desc 1" }).data).toEqual([{ date: "2008-07-01", high: 147.27 }]);
  });
  it("hours stay hours", () => {
    const w = { ok: true, connector: "w", endpoint: "GET x", data: { utc_offset_seconds: 32_400, hourly: { time: ["2027-01-01T00:00", "2027-01-01T01:00"], temperature_2m: [-3, -4] } } } as unknown as Envelope;
    expect(shown(w, { where: { time: "2027-01-01T01:00" } }).data).toEqual([{ time: "2027-01-01T01:00", temperature_2m: -4 }]);
  });
});
