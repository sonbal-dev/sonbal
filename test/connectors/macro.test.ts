import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { stoppedNote } from "../../connectors/macro/index.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore, type TestCoreOptions } from "../helpers/test-core.js";
import type { Recorded, FakeReply } from "../helpers/fake-fetch.js";

const KEYS = { "fred.default.api_key": "fakeFredKey123456", "ecos.default.api_key": "fakeEcosKey123456", "bls.default.api_key": "fakeBlsKey123456" };
const macro = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: KEYS, ...o });
type TestCore = Awaited<ReturnType<typeof macro>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (core: TestCore, args: Record<string, unknown>): Promise<any> =>
  core.registry.get("macro")!.module.tools!.series!.handler(args, core.pipeline.context("macro", undefined, GET));

const FRED_META = { seriess: [{ id: "DGS10", title: "10-Year Treasury", units: "Percent", frequency: "Daily", seasonal_adjustment: "Not Seasonally Adjusted", last_updated: "2026-11-17 15:16:02-06" }] };
const FRED_OBS = { realtime_start: "2026-11-18", realtime_end: "2026-11-18", observations: [
  { date: "2026-11-12", value: "." }, { date: "2026-11-13", value: "4.1" }] };
const ECOS = { StatisticSearch: { list_total_count: 2, row: [
  { STAT_NAME: "Base rate", ITEM_NAME1: "Base rate", ITEM_NAME2: "", ITEM_NAME3: null, UNIT_NAME: "% p.a.", WGT: null, TIME: "20260101", DATA_VALUE: "2.5" },
  { STAT_NAME: "Base rate", ITEM_NAME1: "Base rate", UNIT_NAME: "% p.a.", TIME: "20260102", DATA_VALUE: "" }] } };
const BLS = { status: "REQUEST_SUCCEEDED", Results: { series: [{ seriesID: "CUUR0000SA0", catalog: { series_title: "CPI-U all items", seasonality: "Not Seasonally Adjusted" }, data: [
  { year: "2026", period: "M13", periodName: "Annual", value: "301.5", footnotes: [{}] },
  { year: "2026", period: "M02", periodName: "February", value: "300.1", footnotes: [{ text: "preliminary" }] },
  { year: "2026", period: "M01", periodName: "January", value: "-", footnotes: [{}] }] }] } };
const DBN = { series: { docs: [{ series_name: "CPI Korea", "@frequency": "monthly", indexed_at: "2026-11-01", dimensions: { REF_AREA: "KR" },
  period: ["2025-12", "2026-01", "2026-02", "2026-Q1"], value: [100, "NA", 102.5, 5] }] } };

const respond = (r: Recorded): FakeReply | undefined => {
  const p = r.url.pathname;
  if (p === "/fred/series") return { status: 200, json: FRED_META };
  if (p === "/fred/series/observations") return { status: 200, json: FRED_OBS };
  if (p.startsWith("/api/StatisticSearch/")) return { status: 200, json: ECOS };
  if (p.startsWith("/publicAPI/v2/timeseries/data/")) return { status: 200, json: BLS };
  if (p.startsWith("/v22/series/")) return { status: 200, json: DBN };
  return undefined;
};

describe("macro_series", () => {

  it("auto picks the provider from the id shape", async () => {
    const core = await macro({ respond });
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["722Y001/D/0101000", { start: "20260101", end: "20260102" }, "ecos"],
      ["IMF/IFS/M.KR.PCPI_IX", {}, "dbnomics"],
      ["CUUR0000SA0", {}, "bls"],
      ["DGS10", {}, "fred"],
    ];
    for (const [series_id, extra, want] of cases) {
      const env = await run(core, { series_id, ...extra });
      expect(env, series_id).toMatchObject({ ok: true, provider_chosen: want, connector: want });
      expect(env.audit_id).toBeTruthy();
    }
  });

  it("fred: two calls, '.' becomes null, series metadata and as_of", async () => {
    const core = await macro({ respond });
    const env = await run(core, { series_id: "DGS10", start: "20261101", end: "2026-11-18", params: { units: "chg" } });
    expect(env.data).toEqual([{ date: "2026-11-12", value: null }, { date: "2026-11-13", value: 4.1 }]);
    expect(env.series).toEqual({ id: "DGS10", title: "10-Year Treasury", units: "Percent", frequency: "Daily",
      seasonal_adjustment: "Not Seasonally Adjusted", last_updated: "2026-11-17 15:16:02-06", realtime_period: ["2026-11-18", "2026-11-18"] });
    expect(env.as_of).toEqual({ latest_observation: "2026-11-13" });
    expect(env.endpoint).toMatch(/\/fred\/series\/observations$/);
    const obs = core.requests.find((r) => r.url.pathname === "/fred/series/observations")!.url.searchParams;
    expect([obs.get("observation_start"), obs.get("observation_end"), obs.get("units")]).toEqual(["2026-11-01", "2026-11-18", "chg"]);
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/fred/series", "/fred/series/observations"]);
  });

  it("fred keeps going when the metadata call fails", async () => {
    const core = await macro({ respond: (r) => (r.url.pathname === "/fred/series" ? { status: 500, json: {} } : respond(r)) });
    const env = await run(core, { series_id: "DGS10" });
    expect(env.ok).toBe(true);
    expect(env.data).toHaveLength(2);
    expect(env.series).toMatchObject({ id: "DGS10", title: null, units: null, frequency: null });
    expect(env.series.realtime_period).toEqual(["2026-11-18", "2026-11-18"]);
  });

  it("the fred metadata call is cached for an hour, longer than the connector's default", async () => {
    const clock = fakeClock();
    const core = await macro({ respond, clock });
    await run(core, { series_id: "DGS10" });
    clock.advance(1_800_000);
    await run(core, { series_id: "DGS10" });
    const paths = core.requests.map((r) => r.url.pathname);
    expect(paths.filter((p) => p === "/fred/series")).toHaveLength(1);
    expect(paths.filter((p) => p === "/fred/series/observations")).toHaveLength(2);
  });

  it("fred failure on observations returns the failure, not normalised rows", async () => {
    const core = await macro({ respond: (r) => (r.url.pathname.endsWith("observations") ? { status: 400, json: { error_code: 400, error_message: "Bad series" } } : respond(r)) });
    const env = await run(core, { series_id: "NOPE" });
    expect(env).toMatchObject({ ok: false, provider_chosen: "fred" });
    expect(env.error).toMatch(/FRED 400/);
    expect(env.series).toBeUndefined();
    expect(env.as_of).toBeUndefined();
  });

  it("ecos: rows to date/value with series metadata, key in the path and hidden", async () => {
    const core = await macro({ respond });
    const env = await run(core, { series_id: "722Y001/D/0101000", start: "20260101", end: "20260102" });
    expect(env.data).toEqual([{ date: "20260101", value: 2.5 }, { date: "20260102", value: null }]);
    expect(env.series).toEqual({ id: "722Y001/D/0101000", title: "Base rate", item: "Base rate", units: "% p.a.", frequency: "D", weight: null });
    expect(env.as_of).toEqual({ latest_observation: "20260102" });
    expect(core.requests[0]!.url.pathname).toBe("/api/StatisticSearch/fakeEcosKey123456/json/kr/1/100000/722Y001/D/20260101/20260102/0101000");
    expect(JSON.stringify(env)).not.toContain("fakeEcosKey");
  });

  it("ecos takes any usual date and fills in what was not given", async () => {
    const span = async (id: string, extra: Record<string, unknown>) => { const core = await macro({ respond }); await run(core, { series_id: id, ...extra }); return core.requests[0]!.url.pathname.split("/").slice(10, 12).join(" "); };
    expect(await span("901Y009/M/0", { start: "2025-08", end: "2026-02-10" })).toBe("202508 202602");
    expect(await span("722Y001/D/0101000", { start: "2026", end: "2026-02" })).toBe("20260101 20260228");
    expect(await span("200Y001/Q/10101", { start: "2025-05-01", end: "2026Q1" })).toBe("2025Q2 2026Q1");
    expect(await span("200Y001/A/10101", { start: "2020-01-01", end: 2025 })).toBe("2020 2025");
    expect(await span("901Y009/M/0", { end: "2026-06" })).toMatch(/^2021\d\d 202606$/);
    expect(await span("722Y001/D/0101000", { start: "20260101" })).toMatch(/^20260101 20\d{6}$/);
    const core = await macro({ respond });
    expect(String((await run(core, { series_id: "722Y001/D/0101000", end: "20260102" })).note)).toContain("no start was given: read from 2025");
  });

  it("ecos with a short id is a bad_request without a request", async () => {
    const core = await macro({ respond });
    const short = await run(core, { series_id: "722Y001/D", provider: "ecos", start: "2026", end: "2026" });
    expect(short).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });

  it("bls: catalog title, M13 kept apart, oldest first, default window of nine years", async () => {
    const core = await macro({ respond });
    const env = await run(core, { series_id: "CUUR0000SA0" });
    expect(env.data).toEqual([
      { date: "2026-01", value: null, period_name: "January", footnotes: null },
      { date: "2026-02", value: 300.1, period_name: "February", footnotes: ["preliminary"] },
      { date: "2026-M13", value: 301.5, period_name: "Annual", footnotes: null }]);
    expect(env.series).toEqual({ id: "CUUR0000SA0", title: "CPI-U all items", seasonality: "Not Seasonally Adjusted",
      units: "index or level as published (see title)", frequency: "M13 = annual average" });
    expect(env.as_of).toEqual({ latest_observation: "2026-M13" });
    const q = core.requests[0]!.url.searchParams;
    expect(core.requests[0]!.url.pathname).toBe("/publicAPI/v2/timeseries/data/CUUR0000SA0");
    expect([q.get("startyear"), q.get("endyear"), q.get("catalog")]).toEqual(["2014", "2023", "true"]);   // fake clock is 2023-11-14: today minus nine years .. today
  });

  it("bls takes the years of start and end", async () => {
    const core = await macro({ respond });
    await run(core, { series_id: "LNS14000000", start: "2020-05", end: "20231231" });
    const q = core.requests[0]!.url.searchParams;
    expect([q.get("startyear"), q.get("endyear")]).toEqual(["2020", "2023"]);
  });

  it("dbnomics: zips period and value, NA to null, filters date periods only", async () => {
    const core = await macro({ respond });
    const all = await run(core, { series_id: "IMF/IFS/M.KR.PCPI_IX" });
    expect(all.data).toEqual([{ date: "2025-12", value: 100 }, { date: "2026-01", value: null }, { date: "2026-02", value: 102.5 }, { date: "2026-Q1", value: 5 }]);
    expect(all.series).toEqual({ id: "IMF/IFS/M.KR.PCPI_IX", title: "CPI Korea", frequency: "monthly", indexed_at: "2026-11-01", dimensions: { REF_AREA: "KR" } });
    expect(all.as_of).toEqual({ latest_observation: "2026-Q1" });
    expect(core.requests[0]!.url.pathname).toBe("/v22/series/IMF/IFS/M.KR.PCPI_IX");
    expect(core.requests[0]!.url.searchParams.get("observations")).toBe("1");
    const cut = await run(core, { series_id: "IMF/IFS/M.KR.PCPI_IX", start: "2026-01", end: "2026-01-31" });
    expect(cut.data.map((d: { date: string }) => d.date)).toEqual(["2026-01", "2026-Q1"]);   // quarters are not date-like: kept
  });

  it("macro with fred unusable and provider fred: not_configured naming secret_request(\"fred\")", async () => {
    const core = await macro({ respond, secrets: { "ecos.default.api_key": "fakeEcosKey123456" } });
    const env = await run(core, { series_id: "DGS10", provider: "fred" });
    expect(env).toMatchObject({ ok: false, cause: "not_configured", provider_chosen: "fred", next_steps: [expect.stringMatching(/^Without the key: read_url\("https:\/\/fred/), expect.stringMatching(/^secret_request\("fred"\) opens a page/)] });
    expect(env.tried).toBeUndefined();
    expect(core.requests).toHaveLength(0);
  });

  it("an explicit provider wins over the id shape and a failure never moves to another source", async () => {
    const core = await macro({ respond: () => ({ status: 429, json: {}, headers: { "retry-after": "5" } }) });
    const env = await run(core, { series_id: "DGS10", provider: "bls" });
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", provider_chosen: "bls" });
    expect(env.alternatives).toEqual(expect.arrayContaining(["fred"]));      // the pipeline's alternatives stay
    expect(env.next_steps).toContain("series_id is a bls id; the same series may have a different id at fred, ecos, dbnomics; macro_series does not retry on another source");
    expect(env.next_steps.join(" ")).not.toMatch(/inferred/);                // provider was given
    expect(new Set(core.requests.map((r) => r.url.hostname))).toEqual(new Set(["api.bls.gov"]));
  });

  it("a failure of an inferred source says so and how to override it", async () => {
    const core = await macro({ respond: () => ({ status: 429, json: {} }) });
    const env = await run(core, { series_id: "DGS10" });
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", provider_chosen: "fred" });
    expect(env.alternatives).toBeDefined();
    expect(env.next_steps).toContain("series_id is a fred id; the same series may have a different id at ecos, bls, dbnomics; macro_series does not retry on another source");
    expect(env.next_steps.some((s: string) => /inferred from the shape of series_id; provider: "<x>" overrides it/.test(s))).toBe(true);
  });

  it("a BLS-shaped id goes to fred when only fred has keys, with a provider_note", async () => {
    const core = await macro({ respond, secrets: { "fred.default.api_key": "fakeFredKey123456" } });
    const env = await run(core, { series_id: "CUUR0000SA0" });
    expect(env).toMatchObject({ ok: true, provider_chosen: "fred", connector: "fred" });
    expect(env.provider_note).toMatch(/fred mirrors BLS/);
    // an explicit provider is never replaced
    const asked = await run(core, { series_id: "CUUR0000SA0", provider: "bls" });
    expect(asked).toMatchObject({ ok: false, cause: "not_configured", provider_chosen: "bls" });
    expect(asked.provider_note).toBeUndefined();
    // neither usable: not_configured for bls
    const none = await macro({ respond, secrets: {} });
    expect(await run(none, { series_id: "CUUR0000SA0" })).toMatchObject({ ok: false, cause: "not_configured", provider_chosen: "bls", next_steps: [expect.stringMatching(/^Without the key: read_url\("https:\/\/data\.bls/), expect.stringMatching(/^secret_request\("bls"\) opens a page/)] });
    expect(none.requests).toHaveLength(0);
  });

  it("bad dates are a bad_request without a request", async () => {
    const core = await macro({ respond });
    expect(await run(core, { series_id: "DGS10", start: "last year" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await run(core, { series_id: "", })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });

  it("says so when nothing lies after start", async () => {
    const env = await run(await macro({ respond: () => ({ status: 200, json: { series: { docs: [{ series_code: "M.KR.X", series_name: "X", period: ["2025-12", "2026-01"], value: [1, 2] }] } } }) }), { series_id: "IMF/IFS/M.KR.X", start: "2026-06-01" });
    expect(env).toMatchObject({ ok: true, data: [], note: expect.stringContaining("without start") });
  });

  it("is exposed as the macro_series tool", async () => {
    const core = await macro({ respond });
    expect(core.registry.usable("macro")).toBe(true);
    expect(core.registry.errors()).toEqual([]);
  });
});

describe("a series that has stopped is said to have stopped", () => {
  const now = Date.UTC(2026, 11, 23);
  it("by the rhythm of its newest period", () => {
    expect(stoppedNote("2025-07", now)).toContain("2025-07, about 16 months");
    for (const d of ["2026-11", "2026-09-30", "2026Q3", "2026-Q2", "2025", "2024", "20261222", null]) expect(stoppedNote(d, now), String(d)).toBeUndefined();
    expect(stoppedNote("2022", now)).toContain("2022");
  });
});
