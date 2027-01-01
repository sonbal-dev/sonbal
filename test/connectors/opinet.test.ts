// opinet_stations: the stations of a district's search page, the cheapest first.
import { describe, expect, it } from "vitest";
import { regionOf, stationsOf } from "../../connectors/opinet/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const block = (o: Record<string, string>): string => Object.entries({ B027_P: "99999", D047_P: "", B027_DT: " ", SELF_DIV_CD: "N", SEL24_YN: "N", OS_NM: "x", DISC_IF_CONTS: "a \\\"b\\\" c", ...o }).map(([k, v]) => `\t\tvar ${k}\t= "${v}";`).join("\r\n");
const PAGES: Record<string, string> = {
  마포구: [block({ B027_P: "1859", OS_NM: "마포주유소", UNI_ID: "A1", RD_ADDR: "서울 마포구 1" }), block({ B027_P: "1798", OS_NM: "A&amp;B", UNI_ID: "A2", SELF_DIV_CD: "Y", B027_DT: "2026-12-25 17:59:52" }), block({ UNI_ID: "A3", OS_NM: "경유만", D047_P: "1700" })].join("\n fn_marker0(B027_P);\n"),
  중구: block({ B027_P: "1824", OS_NM: "약수", UNI_ID: "B1", SEL24_YN: "Y" }),
  고양시: block({ B027_P: "1700", OS_NM: "고양", UNI_ID: "C1" }),
};
async function run(args: Record<string, unknown>) {
  const seen: string[] = [];
  const c = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => {
      const f = new URLSearchParams(r.body!), gu = f.get("SIGUNGU_NM");
      seen.push(`${f.get("SIDO_NM")} ${gu ?? "?"}`);
      if (gu === null) return { status: 200, text: JSON.stringify({ result: (f.get("SIDO_NM") === "경기도" ? ["고양시", "고양시덕양구"] : ["마포구", "중구"]).map((n) => ({ SIGUNGU_NM: n })) }), headers: { "content-type": "text/html;charset=UTF-8" } };
      return { status: 200, text: `<html><script>${PAGES[gu] ?? ""}</script></html>`, headers: { "content-type": "text/html;charset=UTF-8" } };
    },
  });
  const env = await c.registry.get("opinet")!.module.tools!.stations!.handler(args, c.pipeline.context("opinet", undefined, { tool: "opinet_stations", session: TEST_SESSION, mode: "get" }));
  return { env, seen, data: env.data as Record<string, any> };
}

describe("opinet_stations", () => {
  it("lists a district's stations that sell the fuel, the cheapest first, with their average", async () => {
    const { env, seen, data } = await run({ region: "서울", district: "마포구" });
    expect(env, String(env.error)).toMatchObject({ ok: true, unit: "KRW per litre" });
    expect(seen).toEqual(["서울특별시 ?", "서울특별시 마포구"]);
    expect(data).toMatchObject({ stations_counted: 2, average: 1829, stations: [{ name: "A&B", price: 1798, self: true, price_time: "2026-12-25 17:59:52" }, { name: "마포주유소", price: 1859, address: "서울 마포구 1" }] });
    expect((await run({ region: "서울", district: "마포구", fuel: "diesel" })).data.stations.map((s: { name: string }) => s.name)).toEqual(["경유만"]);
    expect((await run({ region: "서울", district: "마포구", self: true })).data.stations).toHaveLength(1);
  });
  it("without a district asks each of the region, a city once with its 구", async () => {
    const all = await run({ region: "서울특별시", limit: 2 });
    expect(all.data.stations.map((s: { price: number }) => s.price)).toEqual([1798, 1824]);
    expect(all.env.note).toContain("the 2 cheapest of 3");
    expect((await run({ region: "경기" })).seen).toEqual(["경기도 ?", "경기도 고양시"]);
  });
  it("near a place: the stations of every district the circle touches, each with how far it is", async () => {
    const pages: Record<string, string> = {
      강남구: [block({ B027_P: "1789", OS_NM: "멀리", UNI_ID: "D1", GIS_X_COOR: "319000", GIS_Y_COOR: "544000" }), block({ B027_P: "1799", OS_NM: "강남", UNI_ID: "D2", GIS_X_COOR: "314600", GIS_Y_COOR: "544300" })].join("\n"),
      서초구: block({ B027_P: "1795", OS_NM: "서초", UNI_ID: "E1", GIS_X_COOR: "314000", GIS_Y_COOR: "543000" }),
    };
    const sent: string[] = [];
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoRestKey0123456789" }, respond: (r) => {
      const path = r.url.pathname, q = r.url.searchParams;
      if (path.endsWith("keyword.json")) return { status: 200, json: { documents: q.get("query") === "강남역" ? [{ place_name: "강남역 2호선", address_name: "서울 강남구 역삼동 858", x: "127.028", y: "37.498" }] : [] } };
      if (path.endsWith("transcoord.json")) return { status: 200, json: { documents: [{ x: 314200, y: 544400 }] } };
      if (path.endsWith("coord2regioncode.json")) return { status: 200, json: { documents: [{ region_1depth_name: "서울특별시", region_2depth_name: Number(q.get("x")) < 127.02 ? "서초구" : "강남구" }] } };
      const gu = new URLSearchParams(r.body!).get("SIGUNGU_NM");
      if (gu === null) return { status: 200, text: JSON.stringify({ result: ["강남구", "서초구", "송파구"].map((n) => ({ SIGUNGU_NM: n })) }), headers: { "content-type": "text/html;charset=UTF-8" } };
      sent.push(gu);
      return { status: 200, text: `<html><script>${pages[gu] ?? ""}</script></html>`, headers: { "content-type": "text/html;charset=UTF-8" } };
    } });
    const ask = (args: Record<string, unknown>) => c.registry.get("opinet")!.module.tools!.stations!.handler(args, c.pipeline.context("opinet", undefined, { tool: "opinet_stations", session: TEST_SESSION, mode: "get" }));
    const env = await ask({ near: "강남역" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { near: "강남역 2호선, 서울 강남구 역삼동 858", km: 3, stations_counted: 2, stations: [{ name: "서초", km: 1.4, price: 1795 }, { name: "강남", km: 0.4, price: 1799 }] } });
    expect(sent.sort()).toEqual(["강남구", "서초구"]);
    expect(await ask({ near: "없는곳" })).toMatchObject({ ok: false, error: expect.stringContaining("no place is called") });
    expect(await ask({})).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("give near") });
  });
  it("names the choices for a place it does not have", async () => {
    expect((await run({ region: "서울", district: "해운대구" })).env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("마포구, 중구") });
    const no = await run({ region: "도쿄" });
    expect(no.env).toMatchObject({ ok: false, error: expect.stringContaining("서울, 부산") });
    expect(no.seen).toEqual([]);
  });
  it("knows the regions by their everyday names", () => {
    expect(["서울", "경기도", "광주", "전남", "강원", "제주도", "세종시", "경남", "부산시"].map(regionOf)).toEqual(["서울특별시", "경기도", "전남광주통합특별시", "전남광주통합특별시", "강원특별자치도", "제주특별자치도", "세종특별자치시", "경상남도", "부산광역시"]);
    expect(stationsOf("<html>var B027_P = \"1\"; no name</html>")).toEqual([]);
  });
});
