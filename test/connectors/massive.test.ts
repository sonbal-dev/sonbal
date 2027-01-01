// The day of a Massive bar: since the overnight session of US stocks a day begins at 21:00 of the evening before.
import { describe, expect, it } from "vitest";
import { barDay, massive } from "../../connectors/massive.js";
import type { ConnectorContext } from "../../src/connectors/api.js";

const at = (when: string): ConnectorContext => ({ now: () => Date.parse(when) }) as unknown as ConnectorContext;
const bars = (...starts: string[]) => () => Promise.resolve({ ok: true, data: { ticker: "NVDA", results: starts.map((t) => ({ t: Date.parse(t), c: 1 })) } });

describe("the trading day of a Massive bar", () => {
  it.each([["2026-12-04T05:00:00Z", "2026-12-04"], ["2026-12-07T02:00:00Z", "2026-12-07"], ["2026-12-30T02:00:00Z", "2026-12-30"], ["2026-07-01T04:00:00Z", "2026-07-01"], ["2027-07-01T01:00:00Z", "2027-07-01"], ["2026-12-01T05:00:00Z", "2026-12-01"]])("%s is of %s", (t, day) => {
    expect(barDay(Date.parse(t))).toBe(day);
  });
  it("a week is dated by its Monday, before and since", () => {
    expect([barDay(Date.parse("2026-11-29T05:00:00Z"), "week"), barDay(Date.parse("2026-12-07T02:00:00Z"), "week")]).toEqual(["2026-11-30", "2026-12-07"]);
  });
  it("stands in every daily row, and not in those of an hour", async () => {
    const run = massive.around!.bars!;
    const env = await run(bars("2026-12-29T02:00:00Z", "2026-12-30T02:00:00Z"), { symbol: "NVDA", from: "2026-12-29" }, at("2027-01-01T00:40:00Z"));
    expect((env.data as { results: unknown[] }).results).toMatchObject([{ date: "2026-12-29", c: 1 }, { date: "2026-12-30" }]); expect(env.note).toContain("21:00");
    const hours = await run(bars("2026-12-30T02:00:00Z"), { symbol: "NVDA", from: "2026-12-30", timespan: "hour" }, at("2027-01-01T00:40:00Z"));
    expect((hours.data as { results: object[] }).results[0]).not.toHaveProperty("date");
  });
  it("previous_close says whose day it is, and when a later one may be over", async () => {
    const run = massive.around!.previous_close!;
    const late = await run(bars("2026-12-30T02:00:00Z"), { symbol: "NVDA" }, at("2027-01-01T00:40:00Z"));
    expect(late).toMatchObject({ as_of: { trading_day: "2026-12-30" }, note: expect.stringContaining("2026-12-31 may have been a trading day too") });
    expect((await run(bars("2026-12-31T02:00:00Z"), { symbol: "NVDA" }, at("2026-12-31T18:00:00Z"))).note).toBeUndefined();
  });
});
