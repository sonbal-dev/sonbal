import { describe, expect, it } from "vitest";
import { valueIn } from "../../connectors/finnhub.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

type FakeReply = { status: number; json: unknown };

const start = (respond: (r: { url: URL }) => FakeReply | undefined) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "bls.default.api_key": "fakeBlsKey123456", "finnhub.default.api_key": "fakeFinnKey123456", "massive.default.api_key": "fakeMassiveKey1234", "twelvedata.default.api_key": "fakeTwelveKey1234" }, respond });

describe("bls_series over more than 20 years", () => {
  const years = (r: { url: URL }) => [Number(r.url.searchParams.get("startyear")), Number(r.url.searchParams.get("endyear"))] as const;
  const answer = (r: { url: URL }): FakeReply => { const [a, b] = years(r); return { status: 200, json: { status: "REQUEST_SUCCEEDED", message: [], Results: { series: [{ data: Array.from({ length: b - a + 1 }, (_, i) => ({ year: String(b - i), period: "M01", periodName: "January", value: "1", footnotes: [{}] })) }] } } }; };
  it("asks for the years in pieces, newest first and without a gap", async () => {
    const core = await start(answer);
    const run = (args: Record<string, unknown>) => core.registry.get("bls")!.module.tools!.series!.handler(args, core.pipeline.context("bls", undefined, GET));
    const env = await run({ series_id: "LNS14000000", start_year: 1980, end_year: 2026 });
    expect((env.data as Array<{ year: string }>).map((x) => Number(x.year))).toEqual(Array.from({ length: 47 }, (_, i) => 2026 - i));
    expect(core.requests.map(years)).toEqual(expect.arrayContaining([[2007, 2026], [1987, 2006], [1980, 1986]]));
    expect(env.note).toContain("3 requests");
    core.requests.length = 0;
    await run({ series_id: "CUUR0000SA0", start_year: 2007, end_year: 2026 });
    expect(core.requests).toHaveLength(1);
    await core.close();
  });
  it("a piece that failed fails the call: a hole is not handed over as the whole", async () => {
    const core = await start((r) => years(r)[1] < 2007 ? { status: 200, json: { status: "REQUEST_NOT_PROCESSED", message: ["daily threshold"] } } : answer(r));
    expect(await core.registry.get("bls")!.module.tools!.series!.handler({ series_id: "X", start_year: 1995, end_year: 2026 }, core.pipeline.context("bls", undefined, GET))).toMatchObject({ ok: false });
    await core.close();
  });
});

describe("finnhub_profile says in what money the market value stands", () => {
  it.each([["AAPL", "AAPL", "USD", undefined], ["BRK.B", "BRK.A", "USD", undefined], ["BABA", "BABA", "CNY", /in million US dollars: CNY is only/], ["SPOT", "SPOT", "EUR", /in million US dollars/],
    ["TSM", "2330.TW", "TWD", /millions of TWD, not in US dollars\. /], ["HSBC", "HSBA.L", "USD", /millions of GBP .*currency \(USD\) is only/], ["TEVA", "TEVA.TA", "USD", /millions of ILS/], ["JD", "9618.HK", "CNY", /the currency that listing trades in/]])("%s", (asked, ticker, currency, said) => {
    const got = valueIn(asked, ticker, currency);
    if (said === undefined) expect(got).toBeUndefined(); else expect(got).toMatch(said);
  });
  it("the tool's answer carries it", async () => {
    const core = await start(() => ({ status: 200, json: { ticker: "BABA", currency: "CNY", marketCapitalization: 205526.9 } }));
    expect((await core.registry.get("finnhub")!.module.tools!.profile!.handler({ symbol: "baba" }, core.pipeline.context("finnhub", undefined, GET))).note).toContain("US dollars");
    await core.close();
  });
});

describe("an answer that begins later than asked says so", () => {
  const call = async (id: string, tool: string, args: Record<string, unknown>, json: unknown) => {
    const core = await start(() => ({ status: 200, json }));
    const env = await core.registry.get(id)!.module.tools![tool]!.handler(args, core.pipeline.context(id, undefined, GET));
    await core.close();
    return env;
  };
  const bars = (day: string) => ({ status: "OK", results: [{ t: Date.parse(day + "T05:00:00Z"), c: 1 }] });
  it("massive_bars before the plan's reach", async () => {
    const ask = { symbol: "aapl", from: "2010-01-01", to: "2026-12-31" };
    expect((await call("massive", "bars", ask, bars("2024-12-31"))).note).toMatch(/begin on 2024-12-31, not at from \(2010-01-01\).*"symbol": "AAPL"/);
    expect((await call("massive", "bars", { ...ask, from: "2026-01-01" }, bars("2026-01-02"))).note).not.toMatch(/begin on/);
    expect((await call("massive", "bars", { ...ask, from: "2026-01-02", timespan: "month" }, bars("2026-02-01"))).note).not.toMatch(/begin on/);
  });
  it("bybit_funding_history and twelvedata_time_series at the most rows of one call", async () => {
    const list = (n: number) => ({ retCode: 0, result: { list: Array.from({ length: n }, (_, i) => ({ symbol: "BTCUSDT", fundingRate: "0.0001", fundingRateTimestamp: String(1.7e12 - i) })) } });
    expect((await call("bybit", "funding_history", { symbol: "BTCUSDT" }, list(200))).note).toContain("endTime = the fundingRateTimestamp of the last row");
    expect((await call("bybit", "funding_history", { symbol: "BTCUSDT" }, list(90))).note ?? "").not.toContain("there may be more");
    expect((await call("twelvedata", "time_series", { symbol: "AAPL" }, { status: "ok", values: Array.from({ length: 5000 }, () => ({ datetime: "2020-01-02", close: "1" })) })).note).toContain("end_date = the datetime of the first row");
  });
});

it("while the hub that holds the keys is away, no source is called one without a key", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  const ask = (id: string, tool: string, args: Record<string, unknown>, away: boolean) => core.registry.get(id)!.module.tools![tool]!.handler(args,
    core.pipeline.context(id, undefined, away ? { ...GET, session: { ...GET.session, standalone: "fetch failed" } } : GET));
  for (const [id, tool, args] of [["macro", "series", { series_id: "DGS10", provider: "fred" }], ["equity", "ohlcv", { symbol: "AAPL", provider: "tiingo" }]] as const) {
    expect(await ask(id, tool, args, true), id).toMatchObject({ ok: false, cause: "unreachable", error: expect.stringMatching(/keys are on the hub, which cannot be reached/), next_steps: [expect.stringContaining("Call again"), expect.anything()] });
    expect(await ask(id, tool, args, false), id).toMatchObject({ ok: false, cause: "not_configured" });
  }
  expect(core.requests).toHaveLength(0);
  await core.close();
});
