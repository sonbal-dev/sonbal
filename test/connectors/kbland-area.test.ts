// kbland_area_listings, the long price history and the empty search. The shapes were read from the live site on
// 2026-12-29; what matters most: KB ignores an upper limit sent without a lower one, and says nothing about it.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { SiteRequest } from "../../src/core/site-request.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const ok = (data: unknown) => ({ dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { data, resultCode: 11000 } });
const none = { dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { resultCode: 30210, message: "No Data." } };
const juso = (code: string, SIDO: string, GUGUN: string, DONG: string) => ({ BUBCODE: code, SIDO, GUGUN, DONG, JUSO_EXT: [SIDO, GUGUN, DONG].filter(Boolean).join(" ") });
const JUSO = [
  juso("1168000000", "서울특별시", "강남구", ""), juso("1168010100", "서울특별시", "강남구", "역삼동"), juso("1168010700", "서울특별시", "강남구", "신사동"),
  juso("1138010900", "서울특별시", "은평구", "신사동"), juso("4113500000", "경기도", "성남시 분당구", ""), juso("4113100000", "경기도", "성남시 수정구", ""), juso("1120011400", "서울특별시", "성동구", "성수동1가"), juso("1120011500", "서울특별시", "성동구", "성수동2가"), juso("2632000000", "부산광역시", "북구", ""), juso("2723000000", "대구광역시", "북구", ""), juso("4183000000", "경기도", "양평군", ""),
];
const COMPLEXES: Array<[string, string, string, string]> = [
  ["1", "1168010100", "서울특별시 강남구 역삼동", "37.500"], ["2", "1168010100", "서울특별시 강남구 역삼동", "37.501"], ["3", "1168010700", "서울특별시 강남구 신사동", "37.523"],
  ["8", "2632010100", "부산광역시 강남구 역삼동", "35.1"], ["9", "4113510500", "경기도 성남시분당구 서현동", "37.38"],
];
const STATION = { SUB_RNAME: "강남역", SUB_SNAME2: "강남역", BUBCODE: "1168010100" };
const ROW = { 매물일련번호: 7, 매물거래구분명: "월세", 월세보증금: 1000, 월세가: 80, 매매가: null, 전용면적: 20, 순전용면적: 20.9, 이미지도메인URL: "https://x", 매물상태구분: "2", 중개업소명: "가" };
const month = (m: string, sale: number) => ({ 기준년월: m, 매매일반거래가: sale, 전세일반거래가: sale / 2, 전세가율: sale ? 50 : null, 매매실거래평균가: 0, 매매실거래거래량: 0, 매매실거래금액리스트: [] });

async function run(name: string, args: Record<string, unknown>, list: unknown = ok({ 페이지번호: 1, 페이지개수: 3, 총조회수: 61, 총매물건수: 90, propertyList: [ROW] })) {
  const sent: SiteRequest[] = [], c = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => {
      const u = r.url;
      if (u.pathname.endsWith("/intgraSerch")) {
        const listed = /^(.*) (아파트|주상복합)$/.exec(u.searchParams.get("검색키워드")!);
        if (listed) return { status: 200, json: ok({ data: { HSCM: { data: COMPLEXES.filter(([id, , where]) => (id === "3") === (listed[2] === "주상복합") && listed[1]!.split(" ").every((w) => where.includes(w))).map(([COMPLEX_NO, BUBCODE, BUBADDR, WGS84_LAT]) => ({ COMPLEX_NO, BUBCODE, BUBADDR, WGS84_LAT, WGS84_LNG: "127.03" })) } } }) };
        const q = u.searchParams.get("검색키워드")!, words = q.replace("역", "").split(" ");
        const data = JUSO.filter((j) => words.every((w) => j.JUSO_EXT.includes(w)) || (q === "강남역" && j.JUSO_EXT.includes("강남")));
        return { status: 200, json: ok({ data: { JUSO: data.length > 0 ? { totcnt: q === "북구" ? "201" : String(data.length), data: q === "북구" && u.searchParams.get("출력갯수") === "50" ? data.slice(0, 1) : data } : { totcnt: "0" }, SUBWAY: q === "강남역" ? { data: [STATION] } : { totcnt: "0" } } }) };
      }
      if (u.pathname.endsWith("/mpriByType")) return { status: 200, json: ok([{ 면적일련번호: 9, 공급면적: 110, 전용면적: 84.9, 세대수: 10 }, { 면적일련번호: 8, 공급면적: 109, 전용면적: 84.8, 세대수: 5 }, { 면적일련번호: 7, 공급면적: 80, 전용면적: 59.9, 세대수: 50 }]) };
      if (u.pathname.endsWith("/preSaleChart")) return { status: 200, json: ok({ 시세: [month("201401", 0), ...[2015, 2016, 2017, 2018].flatMap((y) => ["01", "06", "12"].flatMap((m) => [month(`${y}${m}`, y)])), ...Array.from({ length: 30 }, (_, i) => month(`2019${String(i + 1).padStart(2, "0")}`, 5))] }) };
      if (u.pathname.endsWith("/siGunGuAreaNameList") && u.searchParams.get("시도명") === "서울특별시") return { status: 200, json: ok([{ 시군구명: "강남구" }, { 시군구명: "중랑구" }]) };
      if (u.pathname.endsWith("/map250mBlwInfoList")) return { status: 200, json: ok({ 단지리스트: [[1, 100, "1999", "10.0", "5.0"], [2, 900, "2024", "20.0", "12.0"], [3, 700, "2025", "0.0", "0.0"], [9, 5000, "2025", "30.0", "10.0"]].map(([id, homes, y, sale, lease]) => ({ 단지기본일련번호: id, 단지명: `C${id}`, 세대수: homes, 준공년도: y, 준공월: "03", 평수: "33", 매매평균가: sale, 전세평균가: lease, 매물개수: 4 })) }) };
      return { status: 200, json: none };
    },
  });
  c.siteSender = { send: async (r) => { sent.push(r); return { status: 200, headers: { "content-type": "application/json" }, body_base64: Buffer.from(JSON.stringify(list)).toString("base64"), final_url: r.url, elapsed_ms: 1 }; } };
  const env = await c.registry.get("kbland")!.module.tools![name]!.handler(args, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));
  return { env, sent, body: sent[0] ? JSON.parse(sent[0].body!) as Record<string, unknown> : undefined, asked: c.requests };
}

describe("kbland_area_listings", () => {
  it("sends the region's code, the kinds and every limit with a start: KB ignores an end alone", async () => {
    const { env, body } = await run("area_listings", { region: "역삼동", kinds: ["오피스텔"], trade: ["3"], deposit_max: 1000, rent_max: 100, area_min: 20, sort: "priceA" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 61, page: 1, pages: 3 }, note: expect.stringContaining("서울특별시 강남구 역삼동") });
    expect(env.note).toContain("kbland.kr shows 90");
    expect(body).toMatchObject({ 법정동코드: "1168010100", 물건종류: "04", 거래유형: "3", 보증금시작값: "0", 보증금종료값: "1000", 월세시작값: "0", 월세종료값: "100", 매매시작값: "", 매매종료값: "", 면적시작값: "20", 면적종료값: "", 정렬타입: "priceA", 중복타입: "02" });
    expect((env.data as { rows: unknown[] }).rows).toEqual([{ 매물일련번호: 7, 매물거래구분명: "월세", 월세보증금: 1000, 월세가: 80, 전용면적: 20.9, 중개업소명: "가" }]);
  });
  it("brief: false keeps every field and each 중개사's copy", async () => {
    const { env, body } = await run("area_listings", { region: "1168010100", brief: false });
    expect(body).toMatchObject({ 중복타입: "01", 물건종류: "01,02,41", 거래유형: "1" });
    expect((env.data as { rows: unknown[] }).rows).toEqual([ROW]);
  });
  it("a 구 by its short name, a station as the 동 it is in", async () => {
    expect((await run("area_listings", { region: "강남" })).body).toMatchObject({ 법정동코드: "1168000000" });
    const { env, body } = await run("area_listings", { region: "강남역 근처" });
    expect(body).toMatchObject({ 법정동코드: "1168010100" });
    expect(env.note).toContain("the 동 that 강남역 is in");
  });
  it("a name of several places, a 동 in parts, an unknown name: nothing is sent, and the way on is named; a 시 of several 구 goes whole", async () => {
    const two = await run("area_listings", { region: "신사동" });
    expect(two.env.error).toContain("서울특별시 은평구 신사동 (1138010900)"); expect(two.sent).toHaveLength(0);
    expect(two.env.next_steps).toContain('kbland_area_listings({"region": "서울특별시 은평구 신사동"})');
    expect((await run("area_listings", { region: "북구" })).env.error).toContain("대구광역시 북구 (2723000000)");
    expect((await run("area_listings", { region: "은평구 신사동" })).body).toMatchObject({ 법정동코드: "1138010900" });
    expect((await run("area_listings", { region: "성수동" })).env.error).toMatch(/성수동1가, 서울특별시 성동구 성수동2가/);
    expect((await run("area_listings", { region: "성남시" })).body).toMatchObject({ 법정동코드: "4113" });
    const no = await run("area_listings", { region: "은마" });
    expect(no.env).toMatchObject({ ok: false, cause: "bad_request" }); expect(JSON.stringify(no.env.next_steps)).toContain("kbland_search");
  });
  it("원 where 만원 is meant, and a limit of another trade, are refused", async () => {
    const won = await run("area_listings", { region: "역삼동", price_max: 500_000_000 });
    expect(won.env.error).toContain("give 50000"); expect(won.sent).toHaveLength(0);
    expect((await run("area_listings", { region: "역삼동", price_min: 90_000, price_max: 50_000 })).env.error).toContain("price_min (90000) is more than");
    expect((await run("area_listings", { region: "역삼동", rooms: 3, built_within: 5, households_min: 1000, gap_max: 10_000, jeonse_ratio_min: 70 })).body).toMatchObject({ 매매전세차시작값: "0", 매매전세차종료값: "10000", 전세가율시작값: "70", 전세가율종료값: "100", 방수: "3", 준공년도시작값: "0", 준공년도종료값: "6", 세대수시작값: "1000", 세대수종료값: "" });
    expect((await run("area_listings", { region: "역삼동", trade: ["2"], price_max: 50_000 })).env.error).toContain("deposit_max");
  });
  it("a complex's 84 is every type of that size in one request; 월세 by price says what it goes by", async () => {
    const { env, body } = await run("listings", { complex: 1, area: 84, trade: "3", sort: "priceA" });
    expect(body).toMatchObject({ 면적일련번호: "9,8", 정렬타입: "priceA" });
    expect(env.note).toContain("all 2 of its types"); expect(env.note).toContain("order of the 보증금");
  });
  it("a whole 시도 names all of its 시군구", async () => {
    expect((await run("area_listings", { region: "서울" })).env.error).toMatch(/서울 강남구, 서울 중랑구/);
  });
  it("no 매물 is an empty list, not a failure", async () => {
    expect((await run("area_listings", { region: "역삼동" }, none)).env).toMatchObject({ ok: true, data: { total: 0, rows: [] } });
    expect((await run("listings", { complex: 1 }, none)).env).toMatchObject({ ok: true, data: { total: 0, rows: [] } });
  });
});

describe("kbland_area_complexes", () => {
  it("lists the complexes of a 구 by their 법정동코드, not the neighbours the map has too, under the conditions", async () => {
    const { env, asked } = await run("area_complexes", { region: "강남구", built_within: 10, households_min: 500 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2, rows: [{ 단지명: "C2", 세대수: 900, 준공: "2024-03", 매매시세_억: 20, "전세가율_%": 60 }, { 단지명: "C3", 매매시세_억: null, "전세가율_%": null }] } });
    expect(asked.filter((r) => r.url.pathname.endsWith("/intgraSerch")).map((r) => r.url.searchParams.get("검색키워드"))).toEqual(["강남구", "서울특별시 강남구 아파트", "서울특별시 강남구 주상복합"]);
    expect(env.note).toContain("3 complexes of this kind there");
    const parts = await run("area_complexes", { region: "성수동" });   // 성수동1가 and 성수동2가 in one answer
    expect(parts.asked.map((r) => r.url.searchParams.get("검색키워드"))).toEqual(expect.arrayContaining(["서울특별시 성동구 성수동1가 아파트", "서울특별시 성동구 성수동2가 아파트"]));
    const bundang = await run("area_complexes", { region: "분당" });   // written 성남시분당구 in the list
    expect(bundang.env, String(bundang.env.error)).toMatchObject({ ok: true, data: { total: 1, rows: [{ 단지명: "C9" }] } });
    expect((await run("area_complexes", { region: "서울" })).env.error).toContain("call kbland_area_complexes once");
    const gap = (await run("area_complexes", { region: "강남구", gap_max: 60_000, sort: "gap" })).env;
    expect(gap).toMatchObject({ data: { total: 1, rows: [{ 단지명: "C1", 갭_억: 5 }] } }); expect(JSON.stringify(gap.data)).not.toContain("매물개수");
    const per = (await run("area_complexes", { region: "강남구", sort: "price_per_pyeong" })).env.data as { rows: Array<Record<string, unknown>> };
    expect(per.rows.every((r) => "평당가_만원" in r)).toBe(true);
  });
});

describe("kbland_price_history over many years", () => {
  it("one request; the last month of each year, and no months before the first 시세", async () => {
    const { env, asked } = await run("price_history", { complex: 1, area: 84, from: "2015", to: "2018" });
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect((env.data as { rows: unknown[][] }).rows).toHaveLength(12);
    const years = await run("price_history", { complex: 1, area: 84, from: "2010", to: "2018", each: "year" });
    expect((years.env.data as { rows: unknown[][] }).rows.map((r) => r.slice(0, 5))).toEqual([["201512", 2015, 1007.5, 50, null], ["201612", 2016, 1008, 50, null], ["201712", 2017, 1008.5, 50, null], ["201812", 2018, 1009, 50, null]]);
    expect(asked.filter((r) => r.url.pathname.endsWith("/preSaleChart"))).toHaveLength(1);
    expect((await run("price_history", { complex: 1, area: 84, year: "2016", from: "2015" })).env).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe("kbland_search and kbland_map", () => {
  it("a search with nothing in it says so and how to go on", async () => {
    const { env } = await run("search", { query: "분당 시범현대" });
    expect(env.ok).toBe(true); expect(env.note).toContain("\"시범현대\"");
  });
  it("a search for a 동 names the calls that answer for all of it", async () => {
    expect((await run("search", { query: "역삼동" })).env.note).toContain('kbland_area_complexes({"region": "역삼동"})');
  });
  it("a larger box is asked at the zoom that takes it; too large is refused", async () => {
    const { asked } = await run("map", { south: 37.48, north: 37.52, west: 127.02, east: 127.07 });
    expect(JSON.stringify(asked.at(-1)!.body)).toMatch(/zoomLevel\D+14/);
    expect(JSON.stringify(asked.at(-1)!.body)).toContain("01,02,41,05,06");
    expect(JSON.stringify((await run("map", { south: 37.48, north: 37.49, west: 127.02, east: 127.03, types: "officetel" })).asked.at(-1)!.body)).toMatch(/물건종류\W+04\W/);
    expect((await run("map", { south: 37.48, north: 37.49, west: 127.02, east: 127.03, types: "배" })).env).toMatchObject({ ok: false, cause: "bad_request" });
    expect((await run("map", { south: 37, north: 38, west: 127, east: 128 })).env).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
