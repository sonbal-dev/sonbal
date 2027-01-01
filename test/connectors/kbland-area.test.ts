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
  juso("4812300000", "경상남도", "창원시 성산구", ""),
  juso("5111000000", "강원특별자치도", "춘천시", ""), juso("4157025300", "경기도", "김포시", "양촌읍"),
  juso("1168000000", "서울특별시", "강남구", ""), juso("1168010100", "서울특별시", "강남구", "역삼동"), juso("1168010700", "서울특별시", "강남구", "신사동"),
  juso("1138010900", "서울특별시", "은평구", "신사동"), juso("4113500000", "경기도", "성남시 분당구", ""), juso("4113100000", "경기도", "성남시 수정구", ""), juso("1120011400", "서울특별시", "성동구", "성수동1가"), juso("5275034000", "전북특별자치도", "임실군", "성수면"), juso("4145010500", "경기도", "하남시", "미사동"), juso("1120011500", "서울특별시", "성동구", "성수동2가"), juso("2632000000", "부산광역시", "북구", ""), juso("2723000000", "대구광역시", "북구", ""), juso("4183000000", "경기도", "양평군", ""),
];
const COMPLEXES: Array<[string, string, string, string]> = [
  ["20", "5111010100", "강원특별자치도 춘천시 후평동", "37.70"], ["21", "5111010100", "강원특별자치도 춘천시 후평동", "37.705"], ["22", "5111036000", "강원특별자치도 춘천시 신북읍", "38.05"],
  ["1", "1168010100", "서울특별시 강남구 역삼동", "37.500"], ["2", "1168010100", "서울특별시 강남구 역삼동", "37.501"], ["3", "1168010700", "서울특별시 강남구 신사동", "37.523"],
  ["8", "2632010100", "부산광역시 강남구 역삼동", "35.1"], ["9", "4113510500", "경기도 성남시분당구 서현동", "37.38"],
];
const STATION = { SUB_RNAME: "강남역", SUB_SNAME2: "강남역", BUBCODE: "1168010100", WGS84_LAT: "37.4979502", WGS84_LNG: "127.0276368" };
const ROW = { 매물일련번호: 7, 매물거래구분명: "월세", 월세보증금: 1000, 월세가: 80, 매매가: null, 전용면적: 20, 순전용면적: 20.9, 이미지도메인URL: "https://x", 매물상태구분: "2", 중개업소명: "가" };
const month = (m: string, sale: number) => ({ 기준년월: m, 매매일반거래가: sale, 전세일반거래가: sale / 2, 전세가율: sale ? 50 : null, 매매실거래평균가: 777, 매매실거래거래량: 0, 전세실거래평균가: 400, 전세실거래거래량: 2, 매매실거래금액리스트: [] });

async function run(name: string, args: Record<string, unknown>, list: unknown = ok({ 페이지번호: 1, 페이지개수: 3, 총조회수: 61, 총매물건수: 90, propertyList: [ROW] })) {
  const sent: SiteRequest[] = [], c = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => {
      const u = r.url;
      if (u.pathname.endsWith("/intgraSerch")) {
        const listed = /^(.*) (아파트|주상복합)$/.exec(u.searchParams.get("검색키워드")!);
        if (listed) return { status: 200, json: ok({ data: { HSCM: { data: COMPLEXES.filter(([id, , where]) => (id === "3") === (listed[2] === "주상복합") && listed[1]!.split(" ").every((w) => where.includes(w))).map(([COMPLEX_NO, BUBCODE, BUBADDR, WGS84_LAT]) => ({ COMPLEX_NO, BUBCODE, BUBADDR, WGS84_LAT, WGS84_LNG: "127.03" })) } } }) };
        if (/강남구 초등학교$/.test(u.searchParams.get("검색키워드")!)) return { status: 200, json: ok({ data: { SCHOOL: { totcnt: "3", data: [["역삼초등학교", "초등학교", "1199910100", "37.5010"], ["먼초등학교", "초등학교", "1168010700", "37.5900"], ["역삼중학교", "중학교", "1168010100", "37.5001"]].map(([SCH_NAME, SCH_CNAME, BUBCODE, WGS84_LAT]) => ({ SCH_NAME, SCH_CNAME, BUBCODE, WGS84_LAT, WGS84_LNG: "127.0276368" })) } } }) };
        if (u.searchParams.get("검색키워드") === "하남시 미사") return { status: 200, json: ok({ data: { HSCM: { data: [...Array(4).fill("망월동"), ...Array(3).fill("풍산동"), "선동"].map((d, i) => ({ HSCM_NM: `미사강변${i}단지`, BUBADDR: `경기도 하남시 ${d}` })) } } }) };
        const hugok = ({ "후곡 4단지": [["1", "후곡(4단지금호,한양)", "경기도 고양시일산서구 일산동"], ["2", "후곡(14단지청구)", "경기도 고양시일산서구 일산동"]], "후곡마을 4단지": [["3", "후곡마을뜨란채(4단지)", "경기도 파주시 금촌동"], ["4", "상계주공(4단지)", "서울특별시 노원구 상계동"]] } as Record<string, string[][]>)[u.searchParams.get("검색키워드")!];
        if (hugok) return { status: 200, json: ok({ data: { HSCM: { totcnt: String(hugok.length), data: hugok.map(([COMPLEX_NO, HSCM_NM, BUBADDR]) => ({ COMPLEX_NO, HSCM_NM, BUBADDR })) } } }) };
        const village = ({ "일산 강선": [["강선(7단지삼환,유원)", "37.4979"], ["강선(1단지대우,벽산)", "37.5005"], ["강선빌딩", "36.0"]], "강선": [["강선(7단지삼환,유원)", "37.4979"], ["강선(1단지)", "36.0"]] } as Record<string, string[][]>)[u.searchParams.get("검색키워드")!];
        if (village) return { status: 200, json: ok({ data: { HSCM: { data: village.map(([HSCM_NM, WGS84_LAT]) => ({ HSCM_NM, WGS84_LAT, WGS84_LNG: "127.0276368", BUBADDR: `경기도 고양시 ${WGS84_LAT === "36.0" ? "먼동" : "주엽동"}` })) } } }) };
        if (/마을$/.test(u.searchParams.get("검색키워드")!)) return { status: 200, json: ok({ data: { HSCM: { data: [["느티마을공무원(3단지)", "37.4979"], ["느티마을경남,선경", u.searchParams.get("검색키워드") === "먼 느티마을" ? "36.0" : "37.5005"]].map(([HSCM_NM, WGS84_LAT]) => ({ HSCM_NM, WGS84_LAT, WGS84_LNG: "127.0276368", BUBADDR: "경기도 성남시분당구 정자동" })) } } }) };
        if (/둘리/.test(u.searchParams.get("검색키워드")!)) return { status: 200, json: ok({ data: u.searchParams.get("검색키워드") === "화곡동 둘리" ? { HSCM: { totcnt: "0" }, VILLA: { totcnt: "1", data: [{ COMPLEX_NO: "77", HSCM_NM: "둘리빌라(8-1)", BUBADDR: "서울특별시 강서구 화곡동" }] } } : { HSCM: { totcnt: "0" }, VILLA: { totcnt: "0" } } }) };
        if (/계명/.test(u.searchParams.get("검색키워드")!)) return { status: 200, json: ok({ data: u.searchParams.get("검색키워드") === "화곡동 계명 연립" ? { VILLA: { totcnt: "3", data: [["1115237", "계명"], ["1116411", "계명(396-9)"]].map(([COMPLEX_NO, HSCM_NM]) => ({ COMPLEX_NO, HSCM_NM })) } } : { HSCM: { totcnt: "0" }, VILLA: { totcnt: "0" } } }) };
        const q = u.searchParams.get("검색키워드")!, words = q.replace("역", "").split(" ");
        const data = JUSO.filter((j) => words.every((w) => j.JUSO_EXT.includes(w)) || (q === "강남역" && j.JUSO_EXT.includes("강남")));
        return { status: 200, json: ok({ data: { JUSO: data.length > 0 ? { totcnt: q === "북구" ? "201" : String(data.length), data: q === "북구" && u.searchParams.get("출력갯수") === "50" ? data.slice(0, 1) : data } : { totcnt: "0" }, SUBWAY: q === "강남역" ? { data: [STATION] } : { totcnt: "0" }, HSCM: q === "새들신도시" ? { data: Array.from({ length: 6 }, () => ({ BUBADDR: "경기도 하남시 학암동" })) } : q === "새들" ? { data: ["경기도 하남시 학암동", "서울특별시 송파구 장지동", "경기도 하남시 학암동", "서울특별시 송파구 장지동", "경기도 하남시 학암동", "서울특별시 송파구 장지동", "경기도 하남시 학암동", "서울특별시 송파구 오금동"].map((BUBADDR) => ({ BUBADDR })) } : { totcnt: "0" } } }) };
      }
      if (u.pathname.endsWith("/mpriByDongAll")) return { status: 200, json: u.searchParams.get("단지기본일련번호") === "5" ? ok({ dataList: [["가", "B01", 0, null], ["가", "101", 28300, "2026-12-25"], ["나", "101", 28500, "2026-12-25"]].map(([동명, 호명, p, 기준년월], i) => ({ 동명, 호명, 동일련번호: 50 + i, 호일련번호: 70 + i, 전용면적: "61.20", 공급면적: "70.00", 매매일반거래가: String(p), 매매하한가: String(p), 매매상한가: String(p), 신뢰등급코드: p ? "A" : null, 기준년월 })) }) : none };
      if (u.pathname.endsWith("/vlaDealPricePastYearInq")) return { status: 200, json: ok({ vlaDealPricePastYear: [{ 기준년: "2026" }, { 기준년: "2025" }] }) };
      if (u.pathname.endsWith("/vlaPastDealPriceInqByYear")) return { status: 200, json: ok({ vlaPastDealPriceByYear: [{ groupCategory: u.searchParams.get("기준년월일배열"), items: [{ 기준월: "12", 시세일반가: 28500, 시세하한가: 27000, 시세상한가: 29000, 신뢰등급코드: "A" }, { 기준월: "11", 시세일반가: 0, 시세하한가: 0, 시세상한가: 0, 신뢰등급코드: null }] }] }) };
      if (u.pathname.endsWith("/mpriByType")) return { status: 200, json: ok([{ 면적일련번호: 9, 공급면적: 110, 전용면적: 84.9, 세대수: 10 }, { 면적일련번호: 8, 공급면적: 109, 전용면적: 84.8, 세대수: 5 }, { 면적일련번호: 7, 공급면적: 80, 전용면적: 59.9, 세대수: 50 }]) };
      if (u.pathname.endsWith("/preSaleChart")) return { status: 200, json: ok({ 시세: [month("201401", 0), ...[2015, 2016, 2017, 2018].flatMap((y) => ["01", "06", "12"].flatMap((m) => [month(`${y}${m}`, y)])), ...Array.from({ length: 30 }, (_, i) => month(`2019${String(i + 1).padStart(2, "0")}`, 5))] }) };
      if (u.pathname.endsWith("/siGunGuAreaNameList") && u.searchParams.get("시도명") === "서울특별시") return { status: 200, json: ok([{ 시군구명: "강남구" }, { 시군구명: "중랑구" }]) };
      if (u.pathname.endsWith("/regionPrice")) return { status: 200, json: ok([["1168010100", "역삼동", "서울시 강남구", "37.4995"], ["1168010700", "신사동", "서울시 강남구", "37.523"], ["4129010900", "별양동", "경기도 과천시", "37.6"]].map(([법정동코드, 지역명, 상위레벨지역명, 위도]) => ({ 법정동코드, 지역명, 상위레벨지역명, wgs84중심위도: 위도, wgs84중심경도: "127.0276368" }))) };
      if (u.pathname.endsWith("/complex/main")) return { status: 200, json: ({ "1": ok({ 세대당주차대수비율: 1.57 }), "2": ok({ 세대당주차대수비율: 0.9 }) } as Record<string, unknown>)[u.searchParams.get("단지기본일련번호")!] ?? none };
      if (u.pathname.endsWith("/map250mBlwInfoList")) return { status: 200, json: ok({ 단지리스트: [[1, 100, "1999", "10.0", "5.0"], [2, 900, "2024", "20.0", "12.0"], [3, 700, "2025", "0.0", "0.0"], [9, 5000, "2025", "30.0", "10.0"], [20, 300, "2010", "3.0", "2.0"], [22, 200, "2012", "2.0", "1.5"]].map(([id, homes, y, sale, lease]) => ({ 단지기본일련번호: id, 단지명: `C${id}`, 세대수: homes, 준공년도: y, 준공월: "03", 평수: "33", 매매평균가: sale, 전세평균가: lease, 매물개수: 4, wgs84위도: id === 1 ? 37.5 : id === 2 ? 37.501 : 37.6, wgs84경도: 127.0276368, 재건축여부: id === 1 ? "1" : "0", 월간매매변동률: id === 1 ? "-1.20" : id === 2 ? "0.50" : null })) }) };
      return { status: 200, json: none };
    },
  });
  c.siteSender = { send: async (r) => { sent.push(r); return { status: 200, headers: { "content-type": "application/json" }, body_base64: Buffer.from(JSON.stringify(typeof list === "function" ? (list as (body: string) => unknown)(r.body!) : list)).toString("base64"), final_url: r.url, elapsed_ms: 1 }; } };
  const env = await c.registry.get("kbland")!.module.tools![name]!.handler(args, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));
  return { env, sent, body: sent[0] ? JSON.parse(sent[0].body!) as Record<string, unknown> : undefined, asked: c.requests };
}

describe("kbland_area_listings", () => {
  it("a 리 is asked by its 읍 or 면, and the note says how to keep to it", async () => {
    const { env, sent } = await run("area_listings", { region: "김포시 양촌읍 구래리", kinds: ["토지"], trade: ["1"] });
    expect(env, String(env.error)).toMatchObject({ ok: true, note: expect.stringContaining('where: {"상세번지내용": "~구래리"}') });
    expect(sent.at(-1)!.body).toContain("4157025300");
    expect((await run("area_listings", { region: "구래리", kinds: ["토지"], trade: ["1"] })).env).toMatchObject({ ok: false, error: expect.stringContaining("give the one 구래리 is in") });
  });
  it("a villa named in one word with its kind is found, with the tool that goes on from it", async () => {
    for (const query of ["화곡동 계명연립", "화곡동 계명빌라", "화곡동 계명 빌라"]) {
      const { env } = await run("search", { query });
      expect(env.note, query).toMatch(/searched "화곡동 계명 연립"/); expect(env.note).toContain('kbland_villa({"complex": 1115237})'); expect(env.note).toContain("same name"); expect(env.note).toContain("2 of 3 빌라");
    }
    expect((await run("search", { query: "화곡동 계명맨션" })).env.note).toContain("KB found nothing");
    expect((await run("search", { query: "화곡동 둘리빌라트" })).env.note).toMatch(/kbland_villa\(\{"complex": 77\}\).*searched "화곡동 둘리"/);
  });
  it("villa: every home with its price, no price as null, and one home month by month", async () => {
    const all = (await run("villa", { complex: "5" })).env;
    expect(all, String(all.error)).toMatchObject({ ok: true, data: [{ home: "가동 B01호", 매매일반가: null }, { home: "가동 101호", 매매일반가: 28300, 신뢰등급: "A" }, { home: "나동 101호" }], note: expect.stringMatching(/3 homes, 1 without a price.*naverland_home/) });
    for (const home of ["나동 101호", "나 101", "나101"]) expect((await run("villa", { complex: 5, home })).env.data).toMatchObject({ home: "나동 101호", months: [{ month: "2025-11", 매매일반가: null }, { month: "2025-12", 매매일반가: 28500 }, { month: "2026-11" }, { month: "2026-12" }] });
    expect((await run("villa", { complex: "5", home: "B01호" })).env).toMatchObject({ ok: true, data: { home: "가동 B01호" } });
    expect((await run("villa", { complex: "5", home: "101" })).env).toMatchObject({ ok: false, error: expect.stringContaining('"가동 101호", "나동 101호"') });
    expect((await run("villa", { complex: "5", home: "다동 101" })).env).toMatchObject({ ok: false, error: expect.stringContaining("no home") });
    expect((await run("villa", { complex: "6" })).env).toMatchObject({ ok: false, error: expect.stringContaining("VILLA") });
  });

  it("sends the region's code, the kinds and every limit with a start: KB ignores an end alone", async () => {
    const { env, body } = await run("area_listings", { region: "역삼동", kinds: ["오피스텔"], trade: ["3"], deposit_max: 1000, rent_max: 100, area_min: 20, sort: "priceA" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 61, page: 1, pages: 3 }, note: expect.stringContaining("서울특별시 강남구 역삼동") });
    expect(env.note).toContain("kbland.kr shows 90");
    expect(body).toMatchObject({ 법정동코드: "1168010100", 물건종류: "04", 거래유형: "3", 보증금시작값: "0", 보증금종료값: "1000", 월세시작값: "0", 월세종료값: "100", 매매시작값: "", 매매종료값: "", 면적시작값: "20", 면적종료값: "", 정렬타입: "priceA", 중복타입: "02" });
    expect((env.data as { rows: unknown[] }).rows).toEqual([{ 매물일련번호: 7, 매물거래구분명: "월세", 월세보증금: 1000, 월세가: 80, 전용면적: 20.9, 중개업소명: "가" }]);
  });
  it("a 동 with nothing in it, whose name a new town goes by: where the complexes of that name stand", async () => {
    const zero = ok({ 페이지번호: 1, 페이지개수: 0, 총조회수: 0, 총매물건수: 0, propertyList: [] }), said = "미사 may be meant as a wider place: complexes with it in their name stand in 경기도 하남시 망월동 (4), 경기도 하남시 풍산동 (3); ask for these as region";
    expect((await run("area_listings", { region: "하남 미사동", trade: ["2"] }, zero)).env).toMatchObject({ ok: true, data: { total: 0 }, note: expect.stringContaining(said) });
    expect((await run("area_complexes", { region: "하남 미사동" })).env).toMatchObject({ ok: true, data: { total: 0 }, note: expect.stringContaining(said) });
    expect((await run("area_listings", { region: "역삼동", trade: ["2"] }, zero)).env.note).not.toContain("wider place");
    for (const region of ["경남 창원시 성산구", "경상남도 창원시 성산구"]) expect((await run("area_listings", { region }, zero)).env.note, region).toContain("경상남도 창원시 성산구");
  });
  it("land posted at several prices has the price per 평 of the lowest beside KB's", async () => {
    const plot = (most: Record<string, unknown>) => ({ 매물일련번호: 1, 대지면적: 992, 매매가: 24000, 평당단가: 80, ...most });
    const { env } = await run("area_listings", { region: "역삼동", kinds: ["토지"] }, ok({ 페이지번호: 1, 페이지개수: 1, 총조회수: 2, 총매물건수: 3, propertyList: [plot({ 최소매매가: 15600, 최대매매가: 24000 }), plot({}), { 매물일련번호: 3, 전세가: 100, 평당단가: 0 }] }));
    const rows = (env.data as { rows: Array<Record<string, unknown>> }).rows;
    expect(rows.slice(0, 2)).toMatchObject([{ 평당단가: 80, 최저평당단가: 52 }, { 평당단가: 80, 최저평당단가: 80 }]); expect(rows[2]).not.toHaveProperty("최저평당단가");
    expect(env.note).toContain("최저평당단가");
  });
  it("an area of 토지 is that of the land: by 전용면적 none comes", async () => {
    const { env, body } = await run("area_listings", { region: "역삼동", kinds: ["토지"], trade: ["1"], area_min: 330 });
    expect(body).toMatchObject({ 면적시작값: "330", 전용면적선택여부: false }); expect(env.note).toContain("대지면적");
    expect((await run("area_listings", { region: "역삼동", kinds: ["오피스텔"], area_min: 20 })).body).toMatchObject({ 전용면적선택여부: true });
    expect((await run("area_listings", { region: "역삼동", kinds: ["공장", "건물"], area_min: 20 })).env.note).toContain("go by the 연면적");
    expect((await run("area_listings", { region: "역삼동", kinds: ["오피스텔", "건물"], area_min: 20 })).env).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("a size over 100 is read in hundreds and joined, one 매물 once; a page after it goes on where it ended", async () => {
    let page = 0; const many = () => ({ get dataHeader() { page++; return { resultCode: "10000", message: "NO_ERROR" }; }, dataBody: { get data() { return { 페이지번호: page, 페이지개수: 3, 총조회수: 250, 총매물건수: 250, propertyList: [{ 매물일련번호: page }, { 매물일련번호: page + 1 }] }; }, resultCode: 11000 } });
    const { env, sent } = await run("area_listings", { region: "역삼동", size: 1000 }, many());
    expect(sent.map((r) => { const b = JSON.parse(r.body!) as Record<string, unknown>; return [b.페이지번호, b.페이지목록수]; })).toEqual([[1, 100], [2, 100], [3, 100]]);
    expect(env.data).toMatchObject({ total: 250, page: 1, pages: 1, rows: [{ 매물일련번호: 1 }, { 매물일련번호: 2 }, { 매물일련번호: 3 }, { 매물일련번호: 4 }] });
    page = 0; const second = await run("area_listings", { region: "역삼동", size: 200, page: 2 }, many());
    expect(JSON.parse(second.sent[0]!.body!)).toMatchObject({ 페이지번호: 3 });
    expect(await run("area_listings", { region: "역삼동", size: 250 })).toMatchObject({ sent: [], env: { ok: false, error: expect.stringContaining("give 300") } });
  });
  it("rentA of a region of many 매물 asks for those under a 월세 with enough of them, not the first ones by 보증금", async () => {
    // 2,000 매물 with a 월세 of 1 to 2,000: the lowest are the last by 보증금.
    const answer = (body: string) => { const b = JSON.parse(body) as Record<string, string | number>, most = Math.min(Number(b.월세종료값 || 2000), 2000), page = Number(b.페이지번호), size = Number(b.페이지목록수);
      return ok({ 페이지번호: page, 페이지개수: Math.ceil(most / size), 총조회수: most, 총매물건수: most, propertyList: Array.from({ length: Math.max(0, Math.min(size, most - (page - 1) * size)) }, (_, i) => ({ 매물일련번호: most - (page - 1) * size - i, 월세가: most - (page - 1) * size - i })) }); };
    const { env, sent } = await run("area_listings", { region: "역삼동", trade: ["3"], sort: "rentA", size: 30 }, answer);
    expect((env.data as { rows: Array<{ 월세가: number }> }).rows.map((r) => r.월세가), String(env.error)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(env.note).toContain("every one of the 30 with a 월세 of at most 30만원 was read, of 2000 in all"); expect(env.data).toMatchObject({ total: 2000, pages: 67 });
    expect(sent.length).toBeLessThan(8);
    const few = await run("area_listings", { region: "역삼동", trade: ["3"], sort: "rentA", size: 30, rent_max: 200 }, answer);
    expect(few.env.note).toContain("lowest 월세 first of all 200"); expect(few.sent).toHaveLength(2);
  });
  it("area_listings marks a 매물 KB lists twice, but not two homes that only look alike", async () => {
    const at = (매물일련번호: number, more: Record<string, unknown>) => ({ 매물일련번호, 읍면동명: "강상면", 상세번지내용: "병산리 879-4", 매매가: 37000, ...more });
    const list = [at(1, { 대지면적: 992 }), at(2, { 대지면적: 992 }), at(3, { 대지면적: 992, 매매가: 36000 }), at(4, { 전용면적: 59, 해당층수: "중간층" }), at(5, { 전용면적: 59, 해당층수: "중간층" }), at(6, { 전용면적: 45, 해당층수: "1층" }), at(7, { 전용면적: 45, 해당층수: "1층" }), at(8, { 대지면적: 992, 상세번지내용: "" }), at(9, { 대지면적: 992, 상세번지내용: "" }), at(10, { 대지면적: 992, 연면적: 139, 사용승인일: "20160503", 법정동코드: "4183031021" }), at(11, { 대지면적: 992, 연면적: 139.49, 사용승인일: "20160503", 법정동코드: "4183031000" })];
    const { env } = await run("area_listings", { region: "역삼동" }, ok({ 페이지번호: 1, 페이지개수: 1, 총조회수: 11, 총매물건수: 11, propertyList: list }));
    expect((env.data as { rows: Array<{ same_as?: string }> }).rows.map((r) => r.same_as)).toEqual([undefined, "1", undefined, undefined, undefined, undefined, "6", undefined, undefined, undefined, "10"]);
    expect(env.note).toContain("3 of these 11 rows have the same 번지");
  });
  it("a home posted at two prices shows the lowest, by which KB puts it in order", async () => {
    const at = (매매가: number, lo: number, hi: number) => ({ 매물일련번호: lo, 매매가, 최소매매가: lo, 최대매매가: hi, 최소전세가: 0, 최대전세가: 0 });
    const { env } = await run("area_listings", { region: "역삼동", sort: "priceA" }, ok({ 페이지번호: 1, 페이지개수: 1, 총조회수: 2, 총매물건수: 4, propertyList: [at(305_000, 302_000, 305_000), at(303_000, 303_000, 303_000)] }));
    expect((env.data as { rows: unknown[] }).rows).toEqual([{ 매물일련번호: 302_000, 매매가: 305_000, 최소매매가: 302_000, 최대매매가: 305_000 }, { 매물일련번호: 303_000, 매매가: 303_000 }]);
    expect(env.note).toContain("the lowest asking price is the 최소");
    const said = await run("area_listings", { region: "역삼동" }, ok({ 페이지번호: 1, 페이지개수: 1, 총조회수: 2, 총매물건수: 2, propertyList: [{ 융자금: "융자금 없음", 입주가능일협의여부: "1" }, { 융자금: "융자금정보 없음", 입주가능일협의여부: "0" }] }));
    expect((said.env.data as { rows: unknown[] }).rows).toEqual([{ 융자금: "융자금 없음", 입주가능일협의: "가능" }, {}]);
    expect((await run("area_listings", { region: "역삼동", sort: "priceA" })).env.note).not.toContain("최소");
  });
  it("brief: false keeps every field and each 중개사's copy", async () => {
    const { env, body } = await run("area_listings", { region: "1168010100", brief: false });
    expect(env.note).toContain("the number of postings, not of homes for sale");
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
    for (const tool of ["complex_screener", "price_records"]) expect((await run(tool, { region: "신사동", ...(tool === "price_records" ? { kind: "all_time_high" } : {}) })).env.next_steps, tool).toContain(`kbland_${tool}({"region": "서울특별시 은평구 신사동"})`);
    expect((await run("area_listings", { region: "북구" })).env.error).toContain("대구광역시 북구 (2723000000)");
    expect((await run("area_listings", { region: "은평구 신사동" })).body).toMatchObject({ 법정동코드: "1138010900" });
    expect((await run("area_listings", { region: "성수동" })).env.error).toMatch(/성수동1가, 서울특별시 성동구 성수동2가/);
    expect((await run("area_listings", { region: "성수" })).env.error).toMatch(/3 places: .*성수동1가 .*임실군 성수면 .*성수동2가/);
    expect((await run("area_listings", { region: "성동구 성수" })).env.error).toMatch(/as 2 parts: 서울특별시 성동구 성수동1가, 서울특별시 성동구 성수동2가/);
    expect((await run("area_listings", { region: "성남시" })).body).toMatchObject({ 법정동코드: "4113" });
    const divided = (await run("area_listings", { region: "인천 서구" })).env;   // the search finds complexes called 서구 and no such 구
    expect(divided.error).toContain("인천광역시 서해구 and 인천광역시 검단구 took its place");
    expect(divided.next_steps).toEqual(['kbland_area_listings({"region": "인천광역시 서해구"})', 'kbland_area_listings({"region": "인천광역시 검단구"})']);
    const town = await run("area_listings", { region: "새들" });   // no 동, but the complexes there carry the name
    expect(town.env.error).toContain("stand in: 경기도 하남시 학암동 (4), 서울특별시 송파구 장지동 (3). Give"); expect(town.sent).toHaveLength(0);
    expect(town.env.next_steps).toEqual(['kbland_area_listings({"region": "경기도 하남시 학암동"})', 'kbland_area_listings({"region": "서울특별시 송파구 장지동"})']);
    // Five new towns are known by their 동 without a search.
    expect((await run("area_listings", { region: "위례" })).env).toMatchObject({ ok: false, error: expect.stringContaining("a new town over 4 of them"), next_steps: expect.arrayContaining(['kbland_area_listings({"region": "경기도 하남시 학암동"})']) });
    expect((await run("area_listings", { region: "새들신도시" })).env.error).toContain("Complexes with 새들 in their name stand in: 경기도 하남시 학암동 (4), 서울특별시 송파구 장지동 (3)");
    expect((await run("area_complexes", { region: "하남 새들" })).env.next_steps).toEqual(['kbland_area_complexes({"region": "경기도 하남시 학암동"})']);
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
  it("parking_min reads the 주차대수 of each complex and says how many it read; built_over keeps the old ones", async () => {
    const { env, asked } = await run("area_complexes", { region: "강남구", parking_min: 1.2 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 1, rows: [{ 단지명: "C1", 세대당_주차: 1.57 }] }, note: expect.stringContaining("read for 3 of the 3 complexes that meet the other conditions, 1 have 1.2 or more, the most first; KB has none for 1") });
    expect(env.note).not.toContain("NOT read yet"); expect(asked.filter((r) => r.url.pathname.endsWith("/complex/main"))).toHaveLength(3);
    const old = await run("area_complexes", { region: "강남구", parking_min: 0.5, built_over: 20 });
    expect(old.env).toMatchObject({ data: { rows: [{ 단지명: "C1" }] } }); expect(old.asked.filter((r) => r.url.pathname.endsWith("/complex/main"))).toHaveLength(1);
    expect((await run("area_complexes", { region: "강남구" })).env.data).not.toHaveProperty("rows.0.세대당_주차");
  });
  it("school_max: those with an elementary school so near, by the schools of the region in one request", async () => {
    const { env, asked } = await run("area_complexes", { region: "강남구", school_max: 200, sort: "newest" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { rows: [{ 단지명: "C2", 초등학교: "역삼초등학교", 초등학교_m: 0 }, { 단지명: "C1", 초등학교_m: 111 }] } });
    expect(env.note).toContain("to the 1 schools in and beside");   // by where it stands: its code is of before the 구 was divided
    expect(asked.filter((r) => r.url.searchParams.get("검색키워드")?.endsWith("초등학교"))).toHaveLength(1);
    // The complexes have 성남시분당구 in one word, the schools 성남시 분당구.
    const words = (await run("area_complexes", { region: "분당구", school_max: 200 })).asked.map((r) => r.url.searchParams.get("검색키워드"));
    expect(words).toContain("경기도 성남시 분당구 초등학교"); expect(words).toContain("분당구 초등학교");
    expect((await run("area_complexes", { near: "강남역", school_max: 200 })).env).toMatchObject({ ok: false, error: expect.stringContaining("goes with region") });
  });
  it("takes a station instead of a region: those within so many metres, with how far each is", async () => {
    const { env, asked } = await run("area_complexes", { near: "강남역 근처", within_m: 300, sort: "distance" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 1, rows: [{ 단지명: "C1", 거리_m: 228 }] } });
    expect(env.note).toContain("within 300 m of 강남역");
    expect(asked.filter((r) => r.url.pathname.endsWith("/map250mBlwInfoList"))).toHaveLength(1);
    expect(((await run("area_complexes", { near: "37.4979502, 127.0276368", sort: "distance" })).env.data as { rows: unknown[] }).rows).toMatchObject([{ 단지명: "C1" }, { 단지명: "C2", 거리_m: 339 }]);
    expect((await run("area_complexes", { near: "없는역" })).env).toMatchObject({ ok: false, error: expect.stringContaining("no station, school or complex called"), next_steps: expect.arrayContaining([expect.stringContaining("kakao_places")]) });
    expect((await run("area_complexes", {})).env).toMatchObject({ ok: false, error: expect.stringContaining("one of the two") });
    expect((await run("area_complexes", { region: "강남구", within_m: 300 })).env).toMatchObject({ ok: false, error: expect.stringContaining("goes with near") });
  });
  it("a 시 wider than KB's map is read in boxes, only those with a complex in them", async () => {
    const { env, asked } = await run("area_complexes", { region: "춘천시" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2 } });
    const boxes = asked.filter((r) => r.url.pathname.endsWith("/map250mBlwInfoList")).map((r) => JSON.parse(r.body as string) as Record<string, number>);
    expect(boxes).toHaveLength(2); for (const b of boxes) expect((b.endLat! - b.startLat!) * 111).toBeLessThanOrEqual(24);
  });
  it("a village is all the complexes of that name, where they stand told; not when they are far apart", async () => {
    const { env } = await run("area_complexes", { near: "정자동 느티마을", within_m: 300, sort: "distance" });
    expect(env).toMatchObject({ ok: true, data: { rows: [{ 단지명: "C2" }, { 단지명: "C1" }] }, note: expect.stringContaining("느티마을 (2 complexes of that name in 경기도 성남시분당구 정자동; the nearest counts)") });
    // KB writes 강선마을 as 강선(7단지...): found without the word; one name in two far places is asked back.
    const ilsan = (await run("area_complexes", { near: "일산 강선마을", within_m: 300 })).env;
    expect(ilsan, String(ilsan.error)).toMatchObject({ ok: true, data: { total: 2 }, note: expect.stringContaining("강선마을 (2 complexes") });
    expect((await run("area_complexes", { near: "강선마을" })).env).toMatchObject({ ok: false, error: expect.stringContaining("2 places"), next_steps: expect.arrayContaining(['near: "주엽동 강선마을"']) });
    expect((await run("area_complexes", { near: "먼 느티마을" })).env).toMatchObject({ ok: false, error: expect.stringContaining("longer name") });
  });
  it("a whole city in a few boxes of the map, each complex by the nearest 동: a call for each 구 took a trial over ten minutes", async () => {
    const { env, asked } = await run("area_complexes", { region: "서울 전체", jeonse_ratio_min: 40 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2 }, note: expect.stringContaining("시_경계") });
    expect((env.data as { rows: Array<Record<string, unknown>> }).rows.map((r) => [r.단지명, r.가까운_동]).sort()).toEqual([["C1", "서울시 강남구 역삼동"], ["C2", "서울시 강남구 역삼동"]]);
    expect(asked.filter((r) => r.url.pathname.endsWith("/intgraSerch"))).toHaveLength(0);
    expect((await run("area_complexes", { region: "서울", school_max: 300 })).env).toMatchObject({ ok: false, error: expect.stringContaining("too many") });
  });
  it("rebuilding: only those KB marks as 재건축, with the way to each one's stage", async () => {
    const { env } = await run("area_complexes", { region: "강남구", rebuilding: true });
    expect(env).toMatchObject({ ok: true, data: { total: 1, rows: [{ 단지명: "C1", 재건축: true }] }, note: expect.stringContaining("kbland_redevelopment({complex})") });
    // Seoul has every project of the 구 with its stage in one page: one call for each complex met the minute's limit.
    expect(env.note).toContain('scupBsnsSttus.signguCode=11680&pageSize=300", "table": "진행단계"');
    expect((await run("area_complexes", { region: "분당", rebuilding: true })).env.note).not.toContain("cleanup.seoul");
    expect((await run("area_complexes", { region: "강남구" })).env.note).not.toContain("kbland_redevelopment");
  });
  it("lists the complexes of a 구 by their 법정동코드, not the neighbours the map has too, under the conditions", async () => {
    const { env, asked } = await run("area_complexes", { region: "강남구", built_within: 10, households_min: 500 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2, rows: [{ 단지명: "C2", 세대수: 900, 준공: "2024-03", 매매시세_억: 20, "전세가율_%": 60 }, { 단지명: "C3", 매매시세_억: null, "전세가율_%": null }] } });
    expect(asked.filter((r) => r.url.pathname.endsWith("/intgraSerch")).map((r) => r.url.searchParams.get("검색키워드"))).toEqual(["강남구", "서울특별시 강남구 아파트", "서울특별시 강남구 주상복합"]);
    expect(env.note).toContain("3 complexes of this kind there");
    const parts = await run("area_complexes", { region: "성수동" });   // 성수동1가 and 성수동2가 in one answer
    expect(parts.asked.map((r) => r.url.searchParams.get("검색키워드"))).toEqual(expect.arrayContaining(["서울특별시 성동구 성수동1가 아파트", "서울특별시 성동구 성수동2가 아파트"]));
    const bundang = await run("area_complexes", { region: "분당" });   // written 성남시분당구 in the list
    expect(bundang.env, String(bundang.env.error)).toMatchObject({ ok: true, data: { total: 1, rows: [{ 단지명: "C9" }] } });
    expect((await run("area_complexes", { region: "경기도" })).env.error).toContain("call kbland_area_complexes once");
    expect((await run("area_complexes", { region: "강남구", gap_max: 200_000_000 })).env.error).toContain("give 20000");
    const gap = (await run("area_complexes", { region: "강남구", gap_max: 60_000, sort: "gap" })).env;
    expect(gap).toMatchObject({ data: { total: 1, rows: [{ 단지명: "C1", 갭_억: 5 }] } }); expect(JSON.stringify(gap.data)).not.toContain("매물개수");
    const moved = async (sort: string) => ((await run("area_complexes", { region: "강남구", sort })).env.data as { rows: Array<Record<string, unknown>> }).rows.map((r) => [r.단지명, r["월간매매변동률_%"]]);
    expect(await moved("month_change")).toEqual([["C2", 0.5], ["C1", -1.2], ["C3", null]]); expect(await moved("month_change_low")).toEqual([["C1", -1.2], ["C2", 0.5], ["C3", null]]);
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
    expect((years.env.data as { rows: unknown[][] }).rows[0]!.slice(5, 8)).toEqual([0, 400, 2]);   // KB repeats the last average in a month without a trade: null above
    expect(asked.filter((r) => r.url.pathname.endsWith("/preSaleChart"))).toHaveLength(1);
    // With 조회구분 2 KB has every count of trades at 0.
    expect(asked.find((r) => r.url.pathname.endsWith("/preSaleChart"))!.url.searchParams.get("조회구분")).toBe("0"); expect(env.note).toContain("the types of the same 공급 평");
    const chart = await run("asking_chart", { complex: 1, area: 84, from: "2016", to: "2016" });
    expect(chart.asked.find((r) => r.url.pathname.endsWith("/preSaleChart"))!.url.searchParams.get("조회구분")).toBe("0");
    expect((chart.env.data as { dataBody: { data: { 시세: Array<{ 기준년월: string }> } } }).dataBody.data.시세.map((r) => r.기준년월)).toEqual(["201601", "201606", "201612"]);
    expect((await run("price_history", { complex: 1, area: 84, year: "2016", from: "2015" })).env).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe("kbland_search and kbland_map", () => {
  it("a search with nothing in it says so and how to go on", async () => {
    const { env } = await run("search", { query: "분당 시범현대" });
    expect(env.ok).toBe(true); expect(env.note).toContain("\"시범현대\"");
  });
  it("a numbered complex of a 마을 is looked for without that word too, and by the place said", async () => {
    const found = async (query: string) => { const { env } = await run("search", { query }), d = env.data as { dataBody: { data: { data: { HSCM: { data: Array<{ COMPLEX_NO: string }> } } } } }; return { ids: d.dataBody.data.data.HSCM.data.map((r) => r.COMPLEX_NO), note: String(env.note) }; };
    expect(await found("후곡마을 4단지")).toMatchObject({ ids: ["1", "3"], note: expect.stringContaining("different places") });
    expect((await found("후곡마을4단지")).ids).toEqual(["1", "3"]); expect((await found("일산 후곡마을 4단지")).ids).toEqual(["1"]); expect((await found("파주 후곡마을 4단지")).ids[0]).toBe("3");   // none without 마을 there: what KB gives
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

it("a complex KB has no 재건축 project for is not told to have none", async () => {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { resultCode: 30210, message: "No Data." } } }) });
  const env = await c.registry.get("kbland")!.module.tools!.redevelopment!.handler({ complex: 187 }, c.pipeline.context("kbland", undefined, { tool: "kbland_redevelopment", session: TEST_SESSION, mode: "get" }));
  expect(env).toMatchObject({ ok: true, note: expect.stringMatching(/^nothing matched: .*does NOT mean there is none/) as unknown });
});
