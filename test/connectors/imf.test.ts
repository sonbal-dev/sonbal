import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const xml = (inner: string): string => `<?xml version='1.0'?><message:StructureSpecificData xmlns:xsi="x"><message:Header><message:ID>D</message:ID></message:Header>`
  + `<message:DataSet xsi:type="ns1:DataSetType" UPDATE_DATE="2026-10-13" PUBLISHER="IMF" LICENSE="&#169; IMF &amp; co" FULL_DESCRIPTION="A page &gt; of words">${inner}</message:DataSet></message:StructureSpecificData>`;
const WEO = xml(`<Group xsi:type="ns1:GROUP_COUNTRY__INDICATOR" INDICATOR="CPI" COUNTRY="KOR" LATEST_ACTUAL_ANNUAL_DATA="2025"/><Group xsi:type="ns1:GROUP_INDICATOR" INDICATOR="CPI" SERIES_NAME="Prices > all" UNIT="PT"/>`
  + `<Series COUNTRY="KOR" INDICATOR="CPI" FREQUENCY="A" NOTE_DATE="9/24"><Obs TIME_PERIOD="2025" OBS_VALUE="2.1"/><Obs TIME_PERIOD="2026" OBS_VALUE="2.7"/></Series>`
  + `<Series COUNTRY="USA" INDICATOR="CPI" FREQUENCY="A" NOTE_DATE="9/30"><Obs TIME_PERIOD="2025" OBS_VALUE="NaN"/></Series>`);

const run = async (text: string, args: Record<string, unknown>) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, text, headers: { "content-type": "application/xml" } }) as never });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { core, env: await core.registry.get("imf")!.module.tools!.data!.handler(args, core.pipeline.context("imf", undefined, GET)) as any };
};

describe("imf_data", () => {
  it("gives rows named by the dimensions that differ, with what is shared said once", async () => {
    const { core, env } = await run(WEO, { dataflow: "IMF.RES,WEO", key: "KOR+USA.CPI.A", start: 2025 });
    expect(core.requests[0]!.url.pathname).toBe("/external/sdmx/2.1/data/IMF.RES,WEO/KOR+USA.CPI.A");
    expect(core.requests[0]!.url.searchParams.get("startPeriod")).toBe("2025");
    expect(env.data).toEqual([
      { COUNTRY: "KOR", TIME_PERIOD: "2025", OBS_VALUE: 2.1 }, { COUNTRY: "KOR", TIME_PERIOD: "2026", OBS_VALUE: 2.7 }, { COUNTRY: "USA", TIME_PERIOD: "2025", OBS_VALUE: null },
    ]);
    expect(env.same_for_all).toEqual({ INDICATOR: "CPI", FREQUENCY: "A", SERIES_NAME: "Prices > all", UNIT: "PT" });
    expect(env.note).toContain("values after 2025 are the IMF's estimates and forecasts");
    expect(env.series).toEqual([{ COUNTRY: "KOR", NOTE_DATE: "9/24", LATEST_ACTUAL_ANNUAL_DATA: "2025" }, { COUNTRY: "USA", NOTE_DATE: "9/30" }]);
    expect(env.dataset).toEqual({ UPDATE_DATE: "2026-10-13", LICENSE: "© IMF & co" });
  });

  it("the IMF's remarks on many series do not take the place of the figures", async () => {
    const many = xml(Array.from({ length: 90 }, (_, i) => `<Series COUNTRY="C${i}" INDICATOR="LUR" SERIES_NAME="${i < 2 ? "Rate, national" : "Rate"}" SOURCE_NOTE="${"words ".repeat(40)}${i}"><Obs TIME_PERIOD="2026" OBS_VALUE="${i}"/></Series>`).join(""));
    const { env } = await run(many, { dataflow: "IMF.RES,WEO", key: ".LUR.A" });
    expect(env.data).toHaveLength(90);
    expect(env.series[0]).toEqual({ COUNTRY: "C0", SERIES_NAME: "Rate, national" });
    expect(env.series_note).toContain("fewer series");
    // Series that differ in nothing but their name in the rows need no list of their own.
    expect((await run(xml(`<Series COUNTRY="A" INDICATOR="G"><Obs TIME_PERIOD="1" OBS_VALUE="1"/></Series><Series COUNTRY="B" INDICATOR="G"><Obs TIME_PERIOD="1" OBS_VALUE="2"/></Series>`), { dataflow: "X,Y", key: "all" })).env.series).toBeUndefined();
  });

  it("says so when the key matches nothing, and refuses a key that is no key", async () => {
    expect((await run(xml(""), { dataflow: "IMF.STA,CPI", key: "XXX" })).env).toMatchObject({ ok: true, data: [], note: expect.stringContaining("no observation") });
    expect((await run(WEO, { dataflow: "IMF.STA,CPI", key: "a?b" })).env).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
