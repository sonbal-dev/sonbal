// skopenapi_travel_time: by car now or at a given time, and on foot.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const props = (p: Record<string, unknown>) => ({ type: "FeatureCollection", features: [{ type: "Feature", properties: p }] });
async function ask(args: Record<string, unknown>) {
  const sent: { path: string; body: Record<string, unknown> }[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "skopenapi.default.app_key": "fakeSkOpenApiAppKey01" }, respond: (r) => {
    if (r.url.pathname === "/tmap/pois") return { status: 200, json: { searchPoiInfo: { pois: { poi: [{ name: r.url.searchParams.get("searchKeyword"), frontLat: "37.5", frontLon: "127.0", upperAddrName: "서울" }] } } } };
    sent.push({ path: r.url.pathname, body: JSON.parse(String(r.body)) as Record<string, unknown> });
    return { status: 200, json: props({ totalDistance: 128462, totalTime: 5621, totalFare: 6800, taxiFare: 203860, ...(r.url.pathname.endsWith("prediction") ? { departureTime: "2026-12-28T05:55:27+0900", arrivalTime: "2026-12-28T08:00:00+0900" } : {}) }) };
  } });
  const t = core.registry.get("skopenapi")!.module.tools!.travel_time!;
  return { env: await t.handler(args, core.pipeline.context("skopenapi", undefined, GET)), sent };
}

describe("skopenapi_travel_time", () => {
  it("by car: minutes, distance, toll and taxi fare with the traffic now", async () => {
    const { env, sent } = await ask({ from: "정부세종청사", to: "강남역" });
    expect(sent.map((s) => s.path)).toEqual(["/tmap/routes"]);
    expect(env).toMatchObject({ ok: true, from: "정부세종청사 (서울)", data: { by: "car", minutes: 94, km: 128.5, toll_won: 6800, taxi_fare_won: 203860 } });
  });

  it("a time to leave or to be there asks for the forecast, in Korean time where no zone is given", async () => {
    const by = await ask({ from: "a", to: "b", arrive_by: "2026-12-28T08:00" });
    expect(by.sent[0]).toMatchObject({ path: "/tmap/routes/prediction", body: { routesInfo: { predictionType: "departure", predictionTime: "2026-12-28T08:00:00+0900" } } });
    expect(by.env.data).toMatchObject({ depart: "2026-12-28T05:55:27+0900", arrive: "2026-12-28T08:00:00+0900" });
    expect((await ask({ from: "a", to: "b", depart_at: "2026-12-28 08:00:00Z" })).sent[0]).toMatchObject({ body: { routesInfo: { predictionType: "arrival", predictionTime: "2026-12-28T08:00:00+0000" } } });
  });

  it("on foot there is no fare; what cannot be asked is refused before anything is sent", async () => {
    const walk = await ask({ from: "a", to: "b", by: "walk" });
    expect(walk.sent[0]!.path).toBe("/tmap/routes/pedestrian");
    expect(Object.keys(walk.env.data as object)).toEqual(["by", "minutes", "km"]);
    for (const args of [{ from: "a" }, { from: "a", to: "b", depart_at: "내일 8시" }, { from: "a", to: "b", depart_at: "2026-12-28T08:00", arrive_by: "2026-12-28T09:00" }, { from: "a", to: "b", by: "walk", depart_at: "2026-12-28T08:00" }]) {
      const { env, sent } = await ask(args);
      expect([env.ok, sent], JSON.stringify(args)).toEqual([false, []]);
    }
  });
});
