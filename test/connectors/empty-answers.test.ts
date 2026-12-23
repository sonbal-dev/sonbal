// What a tool answers when its provider found nothing: an empty list that says so, never an error or a bare silence.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

async function run(connector: string, tool: string, args: Record<string, unknown>, respond: (r: Recorded) => FakeReply | undefined) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "bls.default.api_key": "fakeBlsKey123456" }, respond });
  return { core, env: await core.registry.get(connector)!.module.tools![tool]!.handler(args, core.pipeline.context(connector, undefined, GET)) };
}

describe("a provider that found nothing", () => {
  it("Open-Meteo leaves the list out", async () => {
    const { env } = await run("openmeteo", "place", { name: "zz" }, () => ({ status: 200, json: { generationtime_ms: 0.4 } }));
    expect(env).toMatchObject({ ok: true, data: [] });
    expect(env.note).toMatch(/^no place has this name/);
  });
  it("BLS says so in a message of its own", async () => {
    const { env } = await run("bls", "series", { series_id: "NOPE" }, () => ({
      status: 200, json: { status: "REQUEST_SUCCEEDED", message: ["Invalid Series for Series NOPE"], Results: { series: [{ seriesID: "NOPE", data: [] }] } },
    }));
    expect(env).toMatchObject({ ok: true, data: [], note: "Invalid Series for Series NOPE" });
  });
  it("the statistics offices, DART and data.go.kr have a code for it: no failure, an empty list and their words", async () => {
    const cases: [string, string, Record<string, unknown>, unknown, RegExp][] = [
      ["ecos", "series", { stat_code: "722Y001", cycle: "D", start: "20300101", end: "20300102", items: "0101000" }, { RESULT: { CODE: "INFO-200", MESSAGE: "none here" } }, /ECOS INFO-200: none here/],
      ["kosis", "search", { query: "zz" }, { err: "30", errMsg: "none here" }, /KOSIS 30: none here/],
      ["opendart", "filings", { corp_code: "00126380" }, { status: "013", message: "none here" }, /OpenDART 013: none here/],
    ];
    const secrets = { "ecos.default.api_key": "fakeEcosKey123456", "kosis.default.api_key": "fakeKosisKey12345", "opendart.default.api_key": "fakeDartKey123456" };
    for (const [connector, tool, args, json, words] of cases) {
      const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets, respond: () => ({ status: 200, json }) });
      const env = await core.registry.get(connector)!.module.tools![tool]!.handler(args, core.pipeline.context(connector, undefined, GET));
      expect(env, connector).toMatchObject({ ok: true, data: [] });
      expect(env.note).toMatch(words);
    }
  });
  it("another code of the same provider is still a failure", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "ecos.default.api_key": "fakeEcosKey123456" }, respond: () => ({ status: 200, json: { RESULT: { CODE: "ERROR-100", MESSAGE: "bad key" } } }) });
    const env = await core.registry.get("ecos")!.module.tools!.items!.handler({ stat_code: "X" }, core.pipeline.context("ecos", undefined, GET));
    expect(env).toMatchObject({ ok: false, cause: "upstream_error", error: "ECOS ERROR-100: bad key" });
  });
  it("CoinGecko answers {}", async () => {
    const { env } = await run("coingecko", "price", { ids: "nope", vs_currencies: "usd" }, () => ({ status: 200, json: {} }));
    expect(env.note).toMatch(/^no coin has these ids/);
  });
  it("a null list is an empty one; a list missing from an answer that should have it is still an error", async () => {
    const row = await run("treasury", "dataset", { endpoint: "v2/a/b" }, () => ({ status: 200, json: { data: null } }));
    expect(row.env).toMatchObject({ ok: true, data: [], note: expect.stringContaining("nothing matched") });
    const gone = await run("treasury", "dataset", { endpoint: "v2/a/b" }, () => ({ status: 200, json: { other: 1 } }));
    expect(gone.env).toMatchObject({ ok: false, error: expect.stringContaining("Expected a list") });
  });
  it("DBnomics' latest release is followed to where it leads", async () => {
    const { core, env } = await run("dbnomics", "series", { series_id: "IMF/WEO:latest/K" }, (r) => (r.url.pathname.includes("latest")
      ? { status: 302, headers: { location: "/v22/series/IMF/WEO:2025-04/K?observations=1" }, text: "" } : { status: 200, json: { series: { docs: [1] } } }));
    expect(env.ok).toBe(true);
    expect(core.requests).toHaveLength(2);
  });
  it("DART filings without a start look back 89 days from the end and say so (the provider's own default is one day)", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "opendart.default.api_key": "fakeDartKey123456" }, respond: () => ({ status: 200, json: { status: "000", total_count: 3, list: [{ corp_name: "x" }] } }) });
    const ask = (args: Record<string, unknown>) => core.registry.get("opendart")!.module.tools!.filings!.handler(args, core.pipeline.context("opendart", undefined, GET));
    const env = await ask({ corp_code: "00126380", end: "20261223" });
    expect(core.requests[0]!.url.searchParams.get("bgn_de")).toBe("20260925");
    expect(env.note).toBe("1 of the 3 rows the provider has for this request; start was not given: 20260925 was used");
    await ask({ corp_code: "00126380" });
    expect(core.requests[1]!.url.searchParams.get("bgn_de")).toMatch(/^\d{8}$/);
    const own = await ask({ corp_code: "00126380", start: "20200101" });
    expect(core.requests[2]!.url.searchParams.get("bgn_de")).toBe("20200101");
    expect(own.note).not.toContain("not given");
  });
  it("BLS wants both years or none: the year of today is sent when only the first is given", async () => {
    const ask = async (args: Record<string, unknown>) => {
      const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "bls.default.api_key": "fakeKey1234567890" }, respond: () => ({ status: 200, json: { status: "REQUEST_SUCCEEDED", message: [], Results: { series: [{ data: [{ year: "2026", period: "M11", value: "4.4" }] }] } } }) });
      const env = await core.registry.get("bls")!.module.tools!.series!.handler({ series_id: "LNS14000000", ...args }, core.pipeline.context("bls", undefined, GET));
      return { env, sent: Object.fromEntries(core.requests.at(-1)?.url.searchParams ?? []) };
    };
    const one = await ask({ start_year: 2024 });
    expect(one.sent).toMatchObject({ startyear: "2024", endyear: expect.stringMatching(/^20\d\d$/) });
    expect(one.env.note).toMatch(/end_year was not given: 20\d\d was used/);
    expect((await ask({})).sent.endyear).toBeUndefined();
  });
});
