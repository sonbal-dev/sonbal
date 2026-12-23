import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { validateInput } from "../../src/connectors/input.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";

const cftc = (respond?: (r: Recorded) => FakeReply | undefined) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond });
type TestCore = Awaited<ReturnType<typeof cftc>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (core: TestCore, args: Record<string, unknown>): Promise<any> => {
  const tool = core.registry.get("cftc")!.module.tools!.cot!;
  // As the server calls it: the declared defaults are filled in before the handler sees the arguments.
  const v = validateInput(tool.input ?? {}, args);
  return tool.handler(v.ok ? v.value : args, core.pipeline.context("cftc", undefined, GET));
};

const row = (name: string, date: string, extra: Record<string, unknown> = {}) => ({
  report_date_as_yyyy_mm_dd: `${date}T00:00:00.000`, market_and_exchange_names: name, cftc_contract_market_code: "067651",
  open_interest_all: "1000", change_in_open_interest_all: "5", unrelated_column: "x", ...extra,
});
const DIS = [
  row("WTI-PHYSICAL - NEW YORK MERCANTILE EXCHANGE", "2026-11-10", { m_money_positions_long_all: "300000", m_money_positions_short_all: "100500" }),
  row("CRUDE OIL, LIGHT SWEET - ICE FUTURES EUROPE", "2026-11-03", { m_money_positions_long_all: "10", m_money_positions_short_all: "40" }),
  row("WTI-PHYSICAL - NEW YORK MERCANTILE EXCHANGE", "2026-11-03", { m_money_positions_long_all: "n/a", m_money_positions_short_all: "1" }),
];
const ok = (rows: unknown[]) => (): FakeReply => ({ status: 200, json: rows });

describe("cftc_cot", () => {
  it("a 6-character code with a digit queries by contract market code, upper-cased", async () => {
    const core = await cftc(ok(DIS));
    await run(core, { market: " 13874a " });
    const q = core.requests[0]!.url.searchParams;
    expect(q.get("$where")).toBe("cftc_contract_market_code='13874A'");
    expect(q.get("$order")).toBe("report_date_as_yyyy_mm_dd DESC,:id");   // :id breaks date ties (stable paging)
    expect(q.get("$limit")).toBe("24");   // up to two reports a week
  });

  it("a name queries by upper-cased fragment; six letters without a digit are a name; quotes are stripped", async () => {
    const core = await cftc(ok(DIS));
    await run(core, { market: "crude oil" });
    await run(core, { market: "GOLDEN" });
    await run(core, { market: "O'NEIL" });
    const where = core.requests.map((r) => r.url.searchParams.get("$where"));
    expect(where).toEqual([
      "upper(market_and_exchange_names) like '%CRUDE OIL%'",
      "upper(market_and_exchange_names) like '%GOLDEN%'",
      "upper(market_and_exchange_names) like '%ONEIL%'",
    ]);
  });

  it("(report, combined) picks the dataset; the default report is disaggregated", async () => {
    const core = await cftc(ok(DIS));
    const cases: Array<[Record<string, unknown>, string]> = [
      [{}, "72hh-3qpy"], [{ combined: true }, "kh3c-gbw2"], [{ report: "legacy" }, "6dca-aqww"], [{ report: "legacy", combined: true }, "jun7-fc8e"],
      [{ report: "disaggregated" }, "72hh-3qpy"], [{ report: "disaggregated", combined: true }, "kh3c-gbw2"],
      [{ report: "tff" }, "gpe5-46if"], [{ report: "tff", combined: true }, "yw9f-hn96"],
    ];
    let n = 0;                                    // a distinct market per case keeps the pipeline cache out of the way
    for (const [extra, ds] of cases) {
      const env = await run(core, { market: `06765${n++}`, ...extra });
      expect(env.dataset, JSON.stringify(extra)).toBe(ds);
      expect(core.requests.at(-1)!.url.pathname).toBe(`/resource/${ds}.json`);
    }
  });

  it("weeks counts weeks, not reports: two a week since the CFTC's schedule changed, one before", async () => {
    const days = ["2026-12-16", "2026-12-14", "2026-12-08", "2026-12-01", "2026-11-24", "2026-11-17"];
    const core = await cftc(ok(days.map((d) => row("GOLD - COMMODITY EXCHANGE INC.", d))));
    const dates = async (weeks: number) => (await run(core, { market: "088691", weeks })).data.map((r: Record<string, string>) => r.report_date_as_yyyy_mm_dd!.slice(0, 10));
    expect(await dates(1)).toEqual(["2026-12-16", "2026-12-14"]);
    expect(await dates(3)).toEqual(["2026-12-16", "2026-12-14", "2026-12-08", "2026-12-01"]);
  });

  it("weeks is clamped to 1..260", async () => {
    const core = await cftc(ok(DIS));
    for (const w of [999, 0, 52]) await run(core, { market: "067651", weeks: w });
    expect(core.requests.map((r) => r.url.searchParams.get("$limit"))).toEqual(["520", "2", "104"]);
  });

  it("disaggregated: default columns only, computed net managed money as an integer, annotations", async () => {
    const core = await cftc(ok(DIS));
    const env = await run(core, { market: "WTI", report: "disaggregated" });
    expect(env.ok).toBe(true);
    expect(env.data[0]).toEqual({
      report_date_as_yyyy_mm_dd: "2026-11-10T00:00:00.000", market_and_exchange_names: "WTI-PHYSICAL - NEW YORK MERCANTILE EXCHANGE",
      cftc_contract_market_code: "067651", open_interest_all: "1000", change_in_open_interest_all: "5",
      m_money_positions_long_all: "300000", m_money_positions_short_all: "100500", computed_net_managed_money: 199500,
    });
    expect(env.data[1].computed_net_managed_money).toBe(-30);
    expect("computed_net_managed_money" in env.data[2]).toBe(false);          // unparsable long: no computed value
    expect(env.as_of).toEqual({ positions_date: "2026-11-10", timezone: "US/Eastern" });
    expect(env).toMatchObject({ frequency: expect.stringContaining("twice a week from 2026-12-14"), dataset: "72hh-3qpy" });
    expect(env.unit).toMatch(/contracts.*long - short/);
    expect(env.markets_matched).toEqual(["CRUDE OIL, LIGHT SWEET - ICE FUTURES EUROPE", "WTI-PHYSICAL - NEW YORK MERCANTILE EXCHANGE"]);
  });

  it("without report, the disaggregated dataset and net managed money are used", async () => {
    const core = await cftc(ok(DIS));
    const env = await run(core, { market: "WTI" });
    expect(env.dataset).toBe("72hh-3qpy");
    expect(core.requests[0]!.url.pathname).toBe("/resource/72hh-3qpy.json");
    expect(env.data[0].computed_net_managed_money).toBe(199500);
    const c = await run(core, { market: "WTI", combined: true });
    expect(c.dataset).toBe("kh3c-gbw2");
  });

  it("legacy and tff computed names and default column lists", async () => {
    const legacy = await cftc(ok([row("GOLD", "2026-11-10", { noncomm_positions_long_all: "50", noncomm_positions_short_all: "20", noncomm_postions_spread_all: "3", comm_positions_long_all: "1", extra: "z" })]));
    const l = await run(legacy, { market: "088691", report: "legacy" });
    expect(l.data[0]).toMatchObject({ computed_net_noncommercial: 30, noncomm_postions_spread_all: "3", comm_positions_long_all: "1" });
    expect("extra" in l.data[0]).toBe(false);
    const tff = await cftc(ok([row("E-MINI", "2026-11-10", { lev_money_positions_long: "5", lev_money_positions_short: "9", dealer_positions_long_all: "2" })]));
    const t = await run(tff, { market: "13874A", report: "tff" });
    expect(t.data[0]).toMatchObject({ computed_net_leveraged_funds: -4, dealer_positions_long_all: "2" });
    expect("unrelated_column" in t.data[0]).toBe(false);
  });

  it("all_fields keeps every column and still adds the computed net", async () => {
    const core = await cftc(ok(DIS));
    const env = await run(core, { market: "WTI", report: "disaggregated", all_fields: true });
    expect(env.data[0].unrelated_column).toBe("x");
    expect(env.data[0].computed_net_managed_money).toBe(199500);
  });

  it("an empty result is ok:false with the old message and a hint to cot_search", async () => {
    const core = await cftc(ok([]));
    const a = await run(core, { market: "nothing", report: "tff", combined: true });
    expect(a).toMatchObject({ ok: false, error: "no COT rows for 'nothing' in tff combined" });
    expect(JSON.stringify(a.next_steps)).toMatch(/cftc_cot_search/);
    expect(a.as_of).toBeUndefined();
    const b = await run(core, { market: "nothing" });
    expect(b.error).toBe("no COT rows for 'nothing' in disaggregated");
  });

  it("a failed call keeps the pipeline's cause and has no annotations", async () => {
    const core = await cftc(() => ({ status: 500, json: { message: "boom" } }));
    const env = await run(core, { market: "067651" });
    expect(env).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(env.as_of).toBeUndefined();
    expect(env.dataset).toBeUndefined();
  });

  it("an empty market is a bad_request without a request", async () => {
    const core = await cftc(ok(DIS));
    const env = await run(core, { market: "  " });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });

  it("a financial contract is found without naming its report, and the search looks through every market", async () => {
    const yen = [row("JAPANESE YEN - CHICAGO MERCANTILE EXCHANGE", "2026-12-16", { cftc_contract_market_code: "097741", lev_money_positions_long_all: "1", lev_money_positions_long: "30", lev_money_positions_short: "50" })];
    const core = await cftc((r) => ({ status: 200, json: r.url.pathname.includes("gpe5-46if") ? yen : [] }));
    const a = await run(core, { market: "yen" });
    expect(a).toMatchObject({ ok: true, dataset: "gpe5-46if", markets_matched: ["JAPANESE YEN - CHICAGO MERCANTILE EXCHANGE"] });
    expect(a.note).toMatch(/tff/);
    expect(a.data[0].computed_net_leveraged_funds).toBe(-20);
    expect((await run(core, { market: "yen", report: "disaggregated" })).ok).toBe(false);   // asked for: no other is tried
    const before = core.requests.length;
    await core.registry.get("cftc")!.module.tools!.cot_search!.handler({ name: "yen" }, core.pipeline.context("cftc", undefined, GET));
    const q = core.requests[before]!.url;
    expect(q.pathname).toBe("/resource/6dca-aqww.json");   // legacy: commodities and financials
    expect(q.searchParams.get("$group")).toBe("market_and_exchange_names,cftc_contract_market_code");
  });

  it("cot_search (YAML) still works and the module's cot replaces the YAML cot", async () => {
    const core = await cftc(ok(DIS));
    const tools = core.registry.get("cftc")!.module.tools!;
    expect(Object.keys(tools).sort()).toEqual(["cot", "cot_search"]);
    await tools.cot_search!.handler({ name: "crude oil" }, core.pipeline.context("cftc", undefined, GET));
    expect(core.requests[0]!.url.searchParams.get("$where")).toBe("upper(market_and_exchange_names) like '%CRUDE OIL%'");
  });
});
