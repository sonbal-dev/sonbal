// skopenapi_transit_routes: names in, readable routes out, and the places taken are said.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const POI: Record<string, unknown> = {
  강남역: { name: "강남역[수도권2호선]", frontLat: "37.49", frontLon: "127.02", upperAddrName: "서울", middleAddrName: "강남구", lowerAddrName: "역삼동" },
  서면: { name: "서면", frontLat: "35.15", frontLon: "129.05", upperAddrName: "부산", middleAddrName: "부산진구", lowerAddrName: "" },
};
POI.서울역 = [["서울역[KTX정차역]", "126.970", "기차역"], ["서울역 주차장", "126.971", "주차장"], ["서울역[수도권1호선]", "126.972", "지하철역"]].map(([name, frontLon, lowerBizName]) => ({ name, frontLat: "37.55", frontLon, lowerBizName }));
const at = (name: string) => ({ name, lon: 1, lat: 2 });
const PLAN = { metaData: { plan: { itineraries: [{ totalTime: 9000, totalWalkDistance: 120, transferCount: 1, fare: { regular: { totalFare: 56950 } }, legs: [
  { mode: "WALK", sectionTime: 94, distance: 85, start: at("출발지"), end: at("강남"), steps: [{ linestring: "1,2 3,4" }] },
  { mode: "TRAIN", route: "KTX:광명-부산", sectionTime: 8514, start: at("광명"), end: at("부산"), service: 1, routePayment: 53500, passShape: { linestring: "x" }, passStopList: { stations: [at("광명"), at("부산")] }, Lane: [{ route: "KTX산천:광명-부산" }] },
  { mode: "SUBWAY", route: "부산1호선", sectionTime: 600, start: at("부산역"), end: at("서면"), service: 0, passStopList: { stations: [at("a"), at("b"), at("c")] } },
] }] } } };

async function ask(args: Record<string, unknown>, answer: unknown = PLAN, o: { spent?: boolean } = {}) {
  const bodies: Record<string, unknown>[] = [], names: string[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "skopenapi.default.app_key": "fakeSkOpenApiAppKey01" }, respond: (r) => {
    if (r.url.pathname === "/transit/routes" && o.spent) return { status: 429, json: { error: { code: "QUOTA_EXCEEDED", message: "Limit Exceeded" } } };
    if (r.url.pathname.startsWith("/transit/routes")) { bodies.push(JSON.parse(String(r.body)) as Record<string, unknown>); return { status: 200, json: answer }; }
    const name = r.url.searchParams.get("searchKeyword")!; names.push(name);
    return POI[name] ? { status: 200, json: { searchPoiInfo: { pois: { poi: [POI[name]].flat() } } } } : { status: 204, text: "" };
  } });
  const env = await core.registry.get("skopenapi")!.module.tools!.transit_routes!.handler(args, core.pipeline.context("skopenapi", undefined, GET));
  return { env, bodies, names };
}

describe("skopenapi_transit_routes", () => {
  it("looks both names up and gives each route as its rides and walks", async () => {
    const { env, bodies } = await ask({ from: "강남역", to: "서면" });
    expect(bodies).toEqual([{ startX: "127.02", startY: "37.49", endX: "129.05", endY: "35.15", count: 3, lang: 0, format: "json" }]);
    expect(env).toMatchObject({ ok: true, from: "강남역[수도권2호선] (서울 강남구 역삼동)", to: "서면 (부산 부산진구)" });
    expect(env.data).toEqual([{ route: 1, minutes: 150, fare_won: 56950, transfers: 1, walk_meters: 120, legs: [
      { by: "WALK", to: "강남", minutes: 2, meters: 85 },
      { by: "TRAIN", line: "KTX:광명-부산", from: "광명", to: "부산", minutes: 142, stops: 1, fare_won: 53500, or_line: ["KTX산천:광명-부산"] },
      { by: "SUBWAY", line: "부산1호선", from: "부산역", to: "서면", minutes: 10, stops: 2, running_now: false },
    ] }]);
  });

  it("a railway station that is an underground one too is the underground one, unless its trains are asked for", async () => {
    expect((await ask({ from: "서울역", to: "서면" })).bodies[0]).toMatchObject({ startX: "126.972" });
    expect((await ask({ from: "서울역 KTX", to: "서면" }, PLAN)).bodies).toEqual([]);   // no such name in the fake search: nothing is sent
    POI["서울역 KTX"] = POI.서울역;
    expect((await ask({ from: "서울역 KTX", to: "서면" })).bodies[0]).toMatchObject({ startX: "126.970" });
  });
  it("coordinates are taken as they are, one side or both", async () => {
    const { bodies, names } = await ask({ start_lon: 126.9, start_lat: "37.5", to: "서면" });
    expect(names).toEqual(["서면"]);
    expect(bodies[0]).toMatchObject({ startX: "126.9", startY: "37.5", endX: "129.05" });
  });

  it("a missing or unknown place costs none of the day's ten routes", async () => {
    for (const args of [{ from: "강남역" }, { from: "없는곳", to: "서면" }, { to: "서면", start_lon: 1 }]) {
      const { env, bodies } = await ask(args);
      expect(env).toMatchObject({ ok: false, cause: "bad_request" });
      expect(bodies).toEqual([]);
    }
  });

  it("with the day's routes used up the times and fares still come, and where the lines are", async () => {
    const { env, bodies } = await ask({ from: "강남역", to: "서면" }, PLAN, { spent: true });
    expect(bodies).toHaveLength(1);
    expect(env.data).toEqual([{ route: 1, minutes: 150, fare_won: 56950, transfers: 1, walk_meters: 120 }]);
    expect(env.note).toContain(`https://www.google.com/maps/dir/?api=1&hl=ko&origin=${encodeURIComponent("강남역")}&destination=${encodeURIComponent("서면")}&travelmode=transit`);
  });

  it("no route says why", async () => {
    const { env } = await ask({ from: "강남역", to: "서면" }, { result: { status: 11, message: "출발지/도착지 간 거리가 가까워서 탐색된 경로 없음" } });
    expect(env).toMatchObject({ ok: true, data: [], note: expect.stringContaining("거리가 가까워서") as unknown });
  });
});
