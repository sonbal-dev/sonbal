import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

type Place = { name: string; country_code: string; admin1: string; latitude: number; longitude: number; population?: number; feature_code: string };
let spot = 0;
const at = (name: string, admin1: string, population?: number, country_code = "KR"): Place =>
  ({ name, country_code, admin1, latitude: 30 + ++spot, longitude: 120, feature_code: population ? "PPLA" : "PPL", ...(population ? { population } : {}) });
// What the service answers (2026-12-23): the short name finds hamlets, the full one the city.
const PLACES: Record<string, Place[]> = {
  "부산": [at("부산", "충청북도"), at("Pusan", "경상남도")], "부산광역시": [at("부산광역시", "부산광역시", 3285147)],
  "서울특별시": [at("서울특별시", "서울특별시", 10349312)],
  "강릉": [at("강릉", "황해북도", undefined, "KP")], "강릉시": [at("강릉시", "강원도", 208161)],
  "고성군": [at("고성군", "강원도", 30000), at("고성군", "경상남도", 50000)],
  "광주": [at("광주", "충청남도")], "광주광역시": [at("광주광역시", "광주광역시", 1401235)], "광주시": [at("광주시", "경기도", 380000)],
  "도쿄": [at("도쿄", "도쿄 도", 9733276, "JP")], "두메": [at("두메", "전라남도")], "Kyoto": [at("교토시", "교토부", 1459640, "JP")],
};
async function place(args: Record<string, unknown>) {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => { if (r.url.host === "ko.wikipedia.org") return { status: 200, json: { query: { pages: [] } } }; const n = r.url.searchParams.get("name")!; return { status: 200, json: PLACES[n] ? { results: PLACES[n] } : { generationtime_ms: 0.1 } }; } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env: any = await core.registry.get("openmeteo")!.module.tools!.place!.handler(args, core.pipeline.context("openmeteo", undefined, GET));
  return { env, asked: core.requests.map((r) => r.url.searchParams.get("name")).filter((x) => x !== null) };
}

describe("openmeteo_place", () => {
  it("a Korean city by its everyday name is the city, not a hamlet or a hill of that name", async () => {
    for (const [name, full] of [["부산", "부산광역시"], ["서울", "서울특별시"], ["강릉", "강릉시"], ["광주", "광주광역시"]] as const) expect((await place({ name })).env.data[0].name, name).toBe(full);
    expect((await place({ name: "광주" })).env.data.map((p: Place) => p.name)).toEqual(["광주광역시", "광주시", "광주"]);
    expect((await place({ name: "고성" })).env.data.map((p: Place) => p.admin1)).toEqual(["경상남도", "강원도"]);
    expect((await place({ name: "광주", count: 1 })).env.data).toHaveLength(1);
  });

  it("a full name, a name in other letters and a foreign city are asked for as they are", async () => {
    expect((await place({ name: "Kyoto" })).asked).toEqual(["Kyoto"]);
    expect((await place({ name: "강릉시" })).asked).toEqual(["강릉시"]);
    expect((await place({ name: "도쿄" })).env.data[0]).toMatchObject({ name: "도쿄", country_code: "JP" });
  });

  it("says so when only small places have the name, and when none has", async () => {
    const small = await place({ name: "두메" });
    expect(small.env.data).toHaveLength(1);
    expect(small.env.note).toMatch(/no town of any size/);
    const none = await place({ name: "zz" });
    expect(none.env.data).toEqual([]);
    expect(none.env.note).toMatch(/no place has this name/);
  });
});

describe("the weather tools take a place's name", () => {
  async function call(tool: string, args: Record<string, unknown>) {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
      const n = r.url.searchParams.get("name");
      return { status: 200, json: n !== null ? (PLACES[n] ? { results: PLACES[n] } : {}) : { daily: { time: ["2026-12-24", "2026-12-25"], weather_code: [63, null] }, current: { time: "t", pm10: 10, pm2_5: 10 } } };
    } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env: any = await core.registry.get("openmeteo")!.module.tools![tool]!.handler(args, core.pipeline.context("openmeteo", undefined, GET));
    return { env, last: core.requests.at(-1)?.url, asked: core.requests.length };
  }
  const busan = PLACES["부산광역시"]![0]!;
  const period = { start_date: "2025-12-24", end_date: "2025-12-26" };

  it("the largest place of the name is used, and the answer says which", async () => {
    for (const [tool, more] of [["forecast", { forecast_days: 2 }], ["climate", period], ["air", {}]] as const) {
      const r = await call(tool, { place: "부산", ...more });
      expect(r.env.ok, tool).toBe(true);
      expect(r.last!.searchParams.get("latitude"), tool).toBe(String(busan.latitude));
      expect(r.env.place, tool).toMatchObject({ name: "부산광역시", country_code: "KR" });
    }
  });

  it("a forecast in Korea says where the official warnings are; elsewhere it does not", async () => {
    expect((await call("forecast", { place: "부산" })).env.note).toContain("weather/warning.do");
    expect((await call("climate", { place: "부산", ...period })).env.note).not.toContain("weather.go.kr");
    expect((await call("forecast", { place: "도쿄" })).env.note ?? "").not.toContain("weather.go.kr");
  });

  it("coordinates are used as given, without a search", async () => {
    const r = await call("forecast", { latitude: 37.5, longitude: 127 });
    expect(r.asked).toBe(1);
    expect(r.env.data.daily.weather).toEqual(["비 (rain)", null]);
    expect(r.env.data.daily.weekday).toEqual(["목 (Thu)", "금 (Fri)"]);
    expect(Object.fromEntries(r.last!.searchParams)).toMatchObject({ latitude: "37.5", longitude: "127", forecast_days: "7", timezone: "auto" });
    const dates = await call("forecast", { latitude: 37.5, longitude: 127, ...period });
    expect(dates.last!.searchParams.get("start_date")).toBe("2025-12-24");
    expect(r.last!.searchParams.get("current")).toContain("apparent_temperature");      // the weather now, but not with dates
    expect(dates.last!.searchParams.has("current")).toBe(false);
    expect(dates.last!.searchParams.has("forecast_days")).toBe(false);
  });

  it("a week or more comes with its averages", async () => {
    const time = Array.from({ length: 8 }, (_, i) => `2025-01-0${i + 1}`);
    const daily = { time, weather_code: time.map(() => 0), temperature_2m_max: [10, 12, 14, 16, 18, 20, 22, null], temperature_2m_min: [1, 2, 3, -4, 5, 6, 8, null], precipitation_sum: [0, 0.5, 3, 0, 1, 0, 0, null] };
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { daily } }) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const env: any = await core.registry.get("openmeteo")!.module.tools!.climate!.handler({ latitude: 1, longitude: 2, start_date: "2025-01-01", end_date: "2025-01-08" }, core.pipeline.context("openmeteo", undefined, GET));
    expect(env.summary).toMatchObject({ days: 7, average_high: 16, average_low: 3, warmest: { v: 22, at: "2025-01-07" }, coldest: { v: -4, at: "2025-01-04" }, precipitation_mm: 4.5, wet_days: 2 });
    expect(env.note).toContain("not measured at a station");
  });

  it("without a place, or with one nobody knows, it says what to give", async () => {
    const none = await call("forecast", {});
    expect(none.env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(none.env.error).toMatch(/place/);
    expect(none.asked).toBe(0);
    const unknown = await call("air", { place: "zz" });
    expect(unknown.env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(unknown.env.error).toContain("zz");
  });
});
