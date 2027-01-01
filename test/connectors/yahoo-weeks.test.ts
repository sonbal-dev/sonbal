import { describe, expect, it } from "vitest";
import { firstDayOfBar, startOfRange } from "../../connectors/yahoo/weeks.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { pointsOf } from "../../src/core/align.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const s = (d: string) => String(Date.parse(`${d}T00:00:00Z`) / 1000);
const run = async (tool: [string, string], args: Record<string, unknown>) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, clock: fakeClock(Date.UTC(2027, 0, 1, 7)), respond: () => ({ status: 200, json: { chart: { result: [{ meta: { exchangeTimezoneName: "America/New_York", dataGranularity: "1wk" }, timestamp: [1767589200], indicators: { quote: [{ open: [1], high: [1], low: [1], close: [1], volume: [1] }] } }], error: null } } }) });
  await core.registry.get(tool[0])!.module.tools![tool[1]]!.handler(args, core.pipeline.context(tool[0], undefined, GET));
  return Object.fromEntries(core.requests[0]!.url.searchParams);
};

it("a week begins on its Monday, also in the year before; a quarter on that of the calendar", () => {
  expect(["2026-01-01", "2026-01-04", "2026-01-05", "2026-03-04"].map((d) => firstDayOfBar(d, "1wk"))).toEqual(["2025-12-29", "2025-12-29", "2026-01-05", "2026-03-02"]);
  expect([firstDayOfBar("2026-05-20", "3mo"), firstDayOfBar("2026-05-20", "1mo"), firstDayOfBar("2026-05-20", "1d")]).toEqual(["2026-04-01", "2026-05-01", "2026-05-20"]);
  const now = Date.UTC(2027, 0, 1, 7); expect(["1y", "6mo", "ytd", "max"].map((r) => startOfRange(r, now))).toEqual(["2026-01-01", "2026-07-01", "2027-01-01", undefined]);
});
describe("weekly bars are asked for from a Monday", () => {
  it("equity_ohlcv, with a start and without one", async () => {
    const ask = (o: Record<string, unknown>) => run(["equity", "ohlcv"], { symbol: "AAPL", provider: "yahoo", interval: "1wk", ...o });
    expect((await ask({ start: "2026-01-01" })).period1).toBe(s("2025-12-29")); expect(await ask({})).toMatchObject({ period1: s("2025-12-29") }); expect((await ask({})).range).toBeUndefined();
    expect((await run(["equity", "ohlcv"], { symbol: "AAPL", provider: "yahoo", start: "2026-01-01" })).period1).toBe(s("2026-01-01"));
  });
  it("yahoo_chart, by start, and by a range that begins before a year's first Monday", async () => {
    const ask = (o: Record<string, unknown>) => run(["yahoo", "chart"], { symbol: "AAPL", interval: "1wk", ...o });
    expect((await ask({ start: "2026-01-01", end: "2026-12-31" })).period1).toBe(s("2025-12-29"));
    const r = await ask({ range: "1y" }); expect(r).toMatchObject({ period1: s("2025-12-29"), period2: String(Date.UTC(2027, 0, 1, 7) / 1000) }); expect(r.range).toBeUndefined();
    expect((await ask({ range: "max" })).range).toBe("max"); expect((await run(["yahoo", "chart"], { symbol: "AAPL", interval: "1d", range: "1y" })).range).toBe("1y");
  });
});
it("a summer month of a chart read in winter stays in its month", () => {
  const at = (d: string) => Date.parse(d) / 1000, chart = { chart: { result: [{ meta: { gmtoffset: -18000, exchangeTimezoneName: "America/New_York" }, timestamp: [at("2026-03-01T05:00:00Z"), at("2026-04-01T04:00:00Z"), at("2026-11-01T04:00:00Z")], indicators: { quote: [{ close: [3, 4, 11] }] } }] } };
  const r = pointsOf(chart); expect("points" in r && r.points.map((p) => [p.t.slice(0, 7), p.v])).toEqual([["2026-03", 3], ["2026-04", 4], ["2026-11", 11]]);
});
it("KOSIS rows are read by themselves, a quarter as its first month", () => {
  const rows = (se: string, de: string[]) => pointsOf(de.map((PRD_DE, i) => ({ PRD_SE: se, PRD_DE, DT: String(i + 1), ORG_ID: "101" })));
  expect(rows("M", ["202601", "202602"])).toMatchObject({ date: "PRD_DE", value: "DT", points: [{ t: "2026-01-01", v: 1 }, { t: "2026-02-01", v: 2 }] });
  expect(rows("Q", ["202601", "202602", "202604"])).toMatchObject({ points: [{ t: "2026-01-01" }, { t: "2026-04-01" }, { t: "2026-10-01" }] });
});
it("before the first session of a year, year to date is told to be the year before", async () => {
  const ask = async (last: string, now: number) => { const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, clock: fakeClock(now), respond: () => ({ status: 200, json: { chart: { result: [{ meta: { exchangeTimezoneName: "America/New_York", dataGranularity: "1d" }, timestamp: [Date.parse("2026-01-02T14:30:00Z") / 1000, Date.parse(last) / 1000], indicators: { quote: [{ open: [1, 2], high: [1, 2], low: [1, 2], close: [1, 2], volume: [1, 1] }] } }], error: null } } }) });
    return (await core.registry.get("yahoo")!.module.tools!.chart!.handler({ symbol: "AAPL", range: "ytd" }, core.pipeline.context("yahoo", undefined, GET))).note; };
  expect(await ask("2026-12-31T14:30:00Z", Date.UTC(2027, 0, 1, 7))).toMatch(/no trading day of 2027 is here yet: these are the bars of 2026/);
  expect(await ask("2026-11-02T14:30:00Z", Date.UTC(2026, 10, 2, 22))).toBeUndefined();
});
