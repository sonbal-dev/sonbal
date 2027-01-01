// kbland_region_price, kbland_volume and naverpresale_schedule_list: a question by place, month or stage in one call.
// The shapes were read from the live sites on 2026-12-29.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const ok = (data: unknown) => ({ dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { data, resultCode: 11000 } });
const at = (code: string, 지역명: string, 상위레벨지역명: string, 평당: number, ratio: string, extra = {}) => ({ 법정동코드: code, 지역명, 상위레벨지역명, 매매평당가: 평당, 매매평균가: "10.0", 전세평균가: "5.0", 전세평당가: 1000, 전세가율: ratio, 월간매매변동률: "-0.1", 월간전세변동률: "0.2", 실거래매매건수: 3, 실거래전세건수: 4, 시세기준년월일: "20261225", ...extra });
const DONG = [at("1168010600", "대치동", "서울시 강남구", 9857, "34.57"), at("1168011000", "압구정동", "서울시 강남구", 14519, "21.14"), at("1165010600", "잠원동", "서울시 서초구", 11992, "33.20"), at("1168010700", "신사동", "서울시 강남구", 0, "0")];
const GU = [at("1168000000", "강남구", "서울시", 9302, "37.60"), at("4125000000", "동두천시", "경기도", 608, "80.40"), at("4167000000", "여주시", "경기도", 752, "80.20"), at("1224000000", "서구", "전남광주", 1200, "70.10"), at("1281000000", "무안군", "전남광주", 976, "71.00")];
const JUSO = [{ BUBCODE: "4420025300", SIDO: "충청남도", GUGUN: "아산시", DONG: "탕정면", JUSO_EXT: "충청남도 아산시 탕정면" }, { BUBCODE: "1168000000", SIDO: "서울특별시", GUGUN: "강남구", DONG: "", JUSO_EXT: "서울특별시 강남구" }, { BUBCODE: "1168010600", SIDO: "서울특별시", GUGUN: "강남구", DONG: "대치동", JUSO_EXT: "서울특별시 강남구 대치동" }, ...[["4113100000", "수정구"], ["4113300000", "중원구"], ["4113500000", "분당구"]].map(([BUBCODE, gu]) => ({ BUBCODE, SIDO: "경기도", GUGUN: `성남시 ${gu}`, DONG: "", JUSO_EXT: `경기도 성남시 ${gu}` }))];
const sale = (n: number, build_nm: string, address: string, bubdong_code: string, stage: string, recruit_date: string, schdl_info: object, more = {}) => ({ build_dtl_cd: n, supp_cd: n + 1, build_nm, address, bubdong_code, supp_proc_step_nm: stage, bclass_nm: "아파트", recruit_date, schdl_info, min_price: 500_000_000, max_price: 700_000_000, total_house_cnt: 500, ...more });
const SALES = [
  sale(1, "시흥거모A-10블록", "경기도 시흥시 거모동", "4139010900", "분양중", "2026-12-11", { schdl_title: "특별공급청약접수", start_date: "2027-01-04", end_date: "2027-01-04" }),
  sale(2, "써밋그란디스", "경기도 과천시 별양동", "4129010900", "분양계획", "2027-01", {}, { min_price: 0, max_price: 1 }),
  sale(3, "소사휴먼빌", "경기도 부천시 소사구 소사본동", "4119410900", "분양중", "2026-11-20", { schdl_title: "당첨자계약", start_date: "2027-01-04", end_date: "2027-01-06" }),
  sale(4, "서초롯데캐슬아트팰리스", "서울시 서초구 서초동", "1165010800", "분양중", "2026-12-03", { schdl_title: "당첨자계약", start_date: "2027-01-04", end_date: "2027-01-06" }),
  sale(5, "광주 하나", "경기도 광주시 쌍령동", "4161010200", "미분양", "2026-01-03", {}), sale(6, "빛고을", "광주시 북구 운암동", "1217010100", "분양중", "2026-12-01", {}, { bclass_nm: "주상복합" }),
  sale(8, "장안솔렌시아", "대전시 중구 은행동", "3014010100", "분양중", "2026-12-21", { schdl_title: "특별공급청약접수", start_date: "2026-12-31", end_date: "2026-12-31" }),
  sale(10, "청라 하나", "인천시 서해구 청라동", "2827511100", "분양중", "2026-12-01", {}), sale(11, "검단 하나", "인천시 검단구 왕길동", "2829010200", "청약중", "2026-12-02", {}),
  sale(9, "늦은하늘채", "대전시 서구 둔산동", "3017011200", "분양계획", "2026-12", {}),
  sale(7, "성수 하나", "서울시 성동구 성수동1가", "1120011400", "청약중", "2026-12-20", { schdl_title: "청약접수1순위", start_date: "2026-12-29", end_date: "2026-12-29" }),
];
const record = (단지명: string, 거래금액: number, 변동가격: number, 거래년월일: string, 거래층: string) => ({ 단지명, 지역명: "서울 노원구 하계동", 전용면적: "27", 공급평형: 10, 거래금액, 거래년월일, 거래층, 직전거래금액: 거래금액 - 변동가격, 직전거래년월일: "20261210", 직전거래층: "7", 변동가격, 변동률: (변동가격 / (거래금액 - 변동가격)) * 100, 단지기본일련번호: 1065 });
const RECORDS = [record("다른집", 30000, -500, "2026-12-20", "9"), record("한신", 20300, -17700, "2026-12-24", "1")];
const valued = (단지기본일련번호: number, 단지명: string, area: string, homes: number, age: number, price: string, up: string, jeonse: string, jeonseUp: string, ratio: string, gap: string) => ({ 단지기본일련번호, 지역명: "강남구 대치동", 데이터정보: { I2010: { 단지명 }, I2020: { 전용면적: area, 공급면적평: 30 }, I2030: { 지수: homes }, I2040: { 지수: age }, I2050: { 지수: "9,584.38" }, I2060: { 지수: price, 증감: up }, I2070: { 지수: jeonse, 증감: jeonseUp }, I2080: { 지수: ratio, 증감: "0" }, I2090: { 지수: gap } } });
const VALUES = [valued(186, "은마", "76.79", 2674, 48, "29.43", "-15.50", "4.67", "-39.11", "15.86", "24.77"), valued(186, "은마", "84.43", 1750, 48, "32.50", "-16.30", "5.50", "-36.56", "16.92", "27.00"), valued(1, "새집", "84.90", 300, 5, "20.00", "3.00", "16.00", "1.00", "80.00", "4.00"), valued(2, "전세없음", "59.90", 700, 20, "10.00", "9.00", "0", "0", "0", "0")];
/** More contracts at the ministry, where a test gives some. */
let MORE: Array<Record<string, unknown>> = [];
async function run(id: string, name: string, args: Record<string, unknown>) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey1234567890" }, respond: (r) => {
    if (r.url.pathname.endsWith("/selectAPTLttotPblancListView.do")) return { status: 200, headers: { "content-type": "text/html;charset=UTF-8" }, text: [["2023000501", "대전가정 A-1블록 공공분양주택", "2023-12-04 ~ 2023-12-06"], ["2023000502", "지난 단지", "2023-11-01 ~ 2023-11-03"], ["2023000503", "장안 솔렌시아 아파트", "2023-12-11 ~ 2023-12-13"]].map(([n, name, days]) => `<tr data-pbno="${n}" data-hmno="${n}" data-honm="${name}"> <td>대전</td> <td>국민</td> <td>분양주택</td> <td class="txt_l"><a href="#b"><b>${name}</b></a></td> <td>LH</td> <td>☎ 02-1</td> <td>2023-11-10</td> <td>${days}</td> <td>2023-12-20</td> <td></td> <td></td> </tr>`).join("").replace(/^/, "<table>") };
    const p = r.url.pathname;
    if (p.endsWith("/regionPrice")) return { status: 200, json: ok(r.url.searchParams.get("레벨") === "14" ? DONG : GU) };
    if (p.endsWith("/intgraSerch")) { const q = r.url.searchParams.get("검색키워드")!, data = JUSO.filter((j) => q.split(" ").every((w) => j.JUSO_EXT.includes(w))); return { status: 200, json: ok({ data: { JUSO: { totcnt: String(data.length), data } } }) }; }
    if (p.endsWith("/volumeTrendChart")) return { status: 200, json: ok({ 거래량: ["200601", "202511", "202601", "202611", "202612"].map((m, i) => ({ 기준년월: m, 전체거래량: i + 2, 매매거래량: i + 1, 전세거래량: 1, 월세거래량: 0 })) }) };
    if (p.endsWith("/getInventoryList")) { const b = JSON.parse(String(r.body)) as { 페이지번호: number; 페이지목록수: number }; return { status: 200, json: ok({ totalCount: 501, 청약접수시작일시: "2026.12.30 10:00", 청약접수종료일시: "2027.01.08 17:00", 매물목록: Array.from({ length: b.페이지번호 === 1 ? 500 : 1 }, (_, i) => ({ 주소: `서울특별시 강서구 화곡동 ${b.페이지번호}-${i}`, 건물명: "하나", 주택유형명: "다세대주택", 전용면적: 30, 층수: 3, 임대보증금액: b.페이지번호 === 1 ? 200_000_000 : 90_900_000, 든든전세주택번호: i })) }) }; }
    if (p.endsWith("/invstTblAptSearch") && r.url.searchParams.get("지역리스트")!.startsWith("44200")) return { status: 200, json: ok({ total_count: 2, 데이터목록: r.url.searchParams.get("지역리스트") === "4420000000" ? [{ ...VALUES[0], 법정동코드: "4420025324" }, { ...VALUES[2], 법정동코드: "4420010100" }] : [] }) };
    if (p.endsWith("/invstTblAptSearch")) return { status: 200, json: ok({ 날짜정보: { 시작년월일: "20260622", 종료년월일: "20261221" }, total_count: r.url.searchParams.get("지역리스트") === "1168010600" ? 9 : VALUES.length, 데이터목록: VALUES }) };
    if (p.includes("/api/rank/")) { const q = r.url.searchParams; return { status: 200, json: ok({ 업데이트일자: "20261230", size: RECORDS.length, list: q.get("페이지번호") === "1" ? RECORDS : [] }) }; }
    if (p.endsWith("/getRTMSDataSvcAptTrade")) return { status: 200, json: { response: { header: { resultCode: "000" }, body: { totalCount: 1, items: { item: [{ aptNm: "한신", umdNm: "하계동", dealYear: 2026, dealMonth: 12, dealDay: 24, excluUseAr: 27, floor: 1, dealAmount: "20,300", dealingGbn: "직거래", cdealType: " " }, ...MORE] } } } } };
    if (p.endsWith("/hscmList")) return { status: 200, json: ok([{ 단지명: r.url.searchParams.get("법정동코드") }]) };
    if (p.endsWith("/api/map/complex")) return { status: 200, json: { isSuccess: true, result: { total_count: SALES.length, list: SALES } } };
    if (p.endsWith("/api/complex/schedule")) return { status: 200, json: { isSuccess: true, result: { list: [["입주자모집공고", "2026-12-21", ""], ["특별공급청약접수", "2026-12-31", "2026-12-31"], ["청약접수1순위", "2027-01-04", "2027-01-05"], ["당첨자발표", "2027-02-01", "2027-02-01"]].map(([schdl_code, start_ymd, end_ymd]) => ({ schdl_code, start_ymd, end_ymd })) } } };
    if (p.endsWith("/api/search/pre-sale")) return { status: 200, json: { isSuccess: true, result: { hasNextPage: false, totalCount: 0, list: [] } } };
    return { status: 404, json: {} };
  } });
  const ctx = (of: string, tool: string) => c.pipeline.context(of, undefined, { tool: `${of}_${tool}`, session: TEST_SESSION, mode: "get" });
  const env = await c.registry.get(id)!.module.tools![name]!.handler(args, { ...ctx(id, name), use: (tool, given) => { const [of, ...rest] = tool.split("_"), its = rest.join("_"); return c.registry.get(of!)!.module.tools![its]!.handler(given, ctx(of!, its)); } });
  return { env, rows: (Array.isArray(env.data) ? env.data : (env.data as { rows?: unknown[] } | undefined)?.rows) as Array<Record<string, unknown>>, asked: c.requests };
}

describe("kbland_region_price", () => {
  it("the 동 of a 구 by 평당가, from one box around the whole country: none is missed at an edge", async () => {
    const { env, rows, asked } = await run("kbland", "region_price", { region: "강남구" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 3 } });
    expect(rows.map((r) => r.지역명)).toEqual(["압구정동", "대치동", "신사동"]);
    expect(rows[2]).toMatchObject({ "매매평당가_만원": null, "전세가율_%": null });
    expect(asked.at(-1)!.url.searchParams.get("시작위도지점")).toBe("33");
    // As people and Naver write it; KB's own search has nothing under 서울시.
    for (const region of ["서울시 강남구", "서울강남구", "서울특별시 강남구"]) expect((await run("kbland", "region_price", { region })).env, region).toMatchObject({ ok: true, data: { total: 3 } });
  });
  it("a 동 whose average jumps in a month is said to have a complex come or go, not a rise", async () => {
    expect((await run("kbland", "region_price", { region: "강남구" })).env.note).not.toContain("NOT homes that became dearer");
    DONG.push(at("1168010500", "삼성동", "서울시 강남구", 9000, "40.00", { 월간매매변동률: "22.34", 월간전세변동률: "15.43" }));
    const { env } = await run("kbland", "region_price", { region: "강남구" }); DONG.pop();
    expect(env.note).toContain("삼성동 (매매 22.34%, 전세 15.43%)"); expect(env.note).toContain('kbland_area_complexes({"region": "강남구 삼성동"');
  });
  it("the 시군구 of a province by 전세가율; a 동 by itself", async () => {
    expect((await run("kbland", "region_price", { region: "경기도", sort: "jeonse_ratio" })).rows.map((r) => r.지역명)).toEqual(["동두천시", "여주시"]);
    expect((await run("kbland", "region_price", { region: "대치동" })).rows.map((r) => r.지역명)).toEqual(["대치동"]);
  });
  it("광주광역시 is its five 구 without 전남; a plain 광주시 is two places", async () => {
    expect((await run("kbland", "region_price", { region: "광주" })).rows.map((r) => r.지역명)).toEqual(["서구"]);
    expect((await run("kbland", "region_price", { region: "전남" })).rows).toHaveLength(2);
    for (const tool of ["region_price", "area_complexes"]) expect((await run("kbland", tool, { region: "광주시", ...(tool === "area_complexes" ? { kinds: ["아파트"] } : {}) })).env.error).toContain("two places");
  });
});
describe("kbland_hug_leases", () => {
  it("reads every page before it takes the lowest deposits, and sends the 구 and the kind as the site does", async () => {
    const { env, rows, asked } = await run("kbland", "hug_leases", { region: "서울시 강서구", kind: "다세대주택", deposit_max: 25_000, size: 2 }), sent = asked.filter((r) => r.url.pathname.endsWith("/getInventoryList")).map((r) => JSON.parse(String(r.body)) as Record<string, unknown>);
    expect(env.error).toBeUndefined(); expect(sent).toHaveLength(2); expect(sent[0]).toMatchObject({ 시도명: "서울", 시군구명: "강서구", 물건종류: "다세대주택", 분양시작값: 0, 분양종료값: 25_000, 면적시작값: "" });
    expect(rows.map((r) => r["보증금_만원"])).toEqual([9090, 20_000]); expect(env.note).toContain("2 of 501");
  });
  it("another 시·도 is refused with the ones there are, before the site is asked", async () => {
    expect(JSON.stringify((await run("kbland", "hug_leases", { region: "관악구" })).asked)).toMatch(/"시도명[^,]*서울[^,]*,[^,]*시군구명[^,]*관악구/);
    expect(JSON.stringify((await run("kbland", "hug_leases", { region: "부천시" })).asked)).toMatch(/"시도명[^,]*경기[^,]*,[^,]*시군구명[^,]*부천시/);
    expect((await run("kbland", "hug_leases", { region: "강서구" })).env).toMatchObject({ ok: false, error: expect.stringContaining("서울 강서구, 부산 강서구") as unknown });
    const { env, asked } = await run("kbland", "hug_leases", { region: "대구" }); expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toContain("부산"); expect(asked).toHaveLength(0);
  });
});
describe("kbland_complex_screener", () => {
  it("one row for a complex, by its type with the most homes; the change, the 갭 and the prices in 만원", async () => {
    const { env, rows, asked } = await run("kbland", "complex_screener", { region: "서울", period: "1y", sort: "fall" }); expect(env.error).toBeUndefined();
    expect(Object.fromEntries(asked.at(-1)!.url.searchParams)).toEqual({ 기간코드: "12", 지역리스트: "1100000000" }); expect(env.data).toMatchObject({ total: 3, from: "2026-06-22", to: "2026-12-21" });
    expect(rows.map((r) => [r.name, r.area_m2, r.price_만원, r.change_percent, r.gap_만원])).toEqual([["은마", 76.79, 294300, -15.5, 247700], ["새집", 84.9, 200000, 3, 40000], ["전세없음", 59.9, 100000, 9, null]]);
    expect((await run("kbland", "complex_screener", { region: "서울", households_min: 4000, every_type: true })).rows).toHaveLength(2);
  });
  it("a home without a 전세 시세 is no small 갭; the conditions hold together", async () => {
    expect((await run("kbland", "complex_screener", { region: "전국", sort: "gap" })).rows.map((r) => r.name)).toEqual(["새집", "은마"]);
    expect((await run("kbland", "complex_screener", { region: "전국", area_max: 84, price_max: 100_000 })).rows.map((r) => r.name)).toEqual(["전세없음"]);
    expect((await run("kbland", "complex_screener", { region: "전국", built_within: 10, jeonse_ratio_min: 80 })).rows.map((r) => r.name)).toEqual(["새집"]);
  });
  it("the tool of one 구 sends a question about a whole province here", async () => {
    expect((await run("kbland", "area_complexes", { region: "경기도", gap_max: 5000 })).env.error).toContain('kbland_complex_screener({"region": "경기');
  });
  it("a 면, for which the table has nothing, is read from that of its 시", async () => { expect((await run("kbland", "complex_screener", { region: "탕정면" })).rows.map((r) => r.name)).toEqual(["은마"]); });
  it("성남시 is asked by its 구; a list that came short is said", async () => {
    expect((await run("kbland", "complex_screener", { region: "성남시" })).asked.map((r) => r.url.searchParams.get("지역리스트")).filter(Boolean)).toEqual(["4113100000", "4113300000", "4113500000"]);
    expect((await run("kbland", "complex_screener", { region: "대치동" })).env.note).toContain("9 types there and 4 came");
  });
});
describe("kbland_price_records", () => {
  const params = (r: { url: URL }) => Object.fromEntries(r.url.searchParams);
  it("the largest falls of a 구, with the 직거래 of the ministry marked", async () => {
    const { env, rows, asked } = await run("kbland", "price_records", { kind: "change", region: "강남구", sort: "fall" });
    expect(env.error).toBeUndefined(); const list = asked.filter((r) => r.url.pathname.endsWith("/rank/upDownPriceList"));
    expect(list).toHaveLength(1); expect(params(list[0]!)).toMatchObject({ 신고가구분: "05", 법정동코드: "1168000000", 정렬구분: "MA", 건물유형구분: "01", 거래구분: "01" });
    expect(rows.map((r) => [r.단지명, r.직거래 ?? null, r["직전_만원"], r.계약일])).toEqual([["한신", true, 38000, "2026-12-24"], ["다른집", null, 30500, "2026-12-20"]]);
    expect(env.note).toContain("do not take it for a fall"); expect(env.note).toContain("KB took the trade in");
  });
  it("in a list of lows the site calls the largest fall by the code of a rise; what a record is set against has its own name", async () => {
    const { asked, rows } = await run("kbland", "price_records", { kind: "all_time_low", region: "강남구" });
    expect(params(asked.find((r) => r.url.pathname.endsWith("/allNewLowPriceList"))!)).toMatchObject({ 정렬구분: "MD" }); expect(Object.keys(rows[0]!)).toContain("이전최저_만원");
    expect(Object.keys((await run("kbland", "price_records", { kind: "year_high", region: "강남구" })).rows[0]!)).toContain("역대최고_만원");
  });
  it("a record of one type has the dearest of its whole ㎡ beside it, of that complex and 동, no 직거래", async () => {
    const deal = (dealAmount: string, o: object = {}) => ({ aptNm: "한신", umdNm: "하계동", dealYear: 2026, dealMonth: 11, dealDay: 2, excluUseAr: 27.4, floor: 5, dealAmount, dealingGbn: "중개거래", cdealType: " ", ...o });
    MORE = [deal("45,000"), deal("44,000"), deal("50,000", { umdNm: "중계동" }), deal("60,000", { dealingGbn: "직거래" }), deal("70,000", { excluUseAr: 28.1 }), deal("80,000", { cdealType: "O" })];
    try {
      const { env, rows } = await run("kbland", "price_records", { kind: "all_time_high", region: "강남구" }); expect(env.error).toBeUndefined();
      expect(rows.find((r) => r.단지명 === "한신")).toMatchObject({ "같은면적_최고_만원": 45000, "같은면적_최고_계약일": "2026-11-02", "같은면적_차이_만원": -24700 }); expect(rows.find((r) => r.단지명 === "다른집")).not.toHaveProperty("같은면적_최고_만원");
      expect(env.note).toContain("같은면적_차이, not 차이");
      expect((await run("kbland", "price_records", { kind: "change", region: "강남구" })).env.note).not.toContain("같은면적");
    } finally { MORE = []; }
  });
  it("the whole country in one call, 전세 without a look at the sales", async () => {
    const { asked } = await run("kbland", "price_records", { kind: "all_time_high", deal: "전세", home: "오피스텔" });
    expect(params(asked[0]!)).toMatchObject({ 법정동코드: "0000000000", 거래구분: "02", 건물유형구분: "02" }); expect(asked).toHaveLength(1);
  });
});
describe("kbland_volume", () => {
  it("only the months asked for, though KB answers all since 2006, with their sum", async () => {
    const { env, rows } = await run("kbland", "volume", { complex: 186, from: "2026", to: "2026" });
    expect(rows.map((r) => r.기준년월)).toEqual(["202601", "202611", "202612"]);
    expect(env.note).toContain("매매 12");
    expect((await run("kbland", "volume", { complex: 186, from: "2025-11", to: "2026", each: "year" })).rows).toEqual([{ 기준년: "2025", 전체거래량: 3, 매매거래량: 2, 전세거래량: 1, 월세거래량: 0 }, { 기준년: "2026", 전체거래량: 15, 매매거래량: 12, 전세거래량: 3, 월세거래량: 0 }]);
    expect((await run("kbland", "volume", { complex: 186, from: "2027", to: "2026" })).env).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
it("kbland_dong_complexes takes the name of a 동, and says what to call for a 구", async () => {
  expect((await run("kbland", "dong_complexes", { code: "대치동" })).rows).toEqual([{ 단지명: "1168010600" }]);
  expect((await run("kbland", "dong_complexes", { code: "강남구" })).env.error).toContain("kbland_area_complexes");
});
describe("naverpresale_schedule_list", () => {
  it("by days: those that take applications then, with the steps of these days; 수도권 is 서울, 경기 and 인천", async () => {
    // The schedule of each has 특별공급 on 12-31 and 1순위 on 01-04 to 01-05.
    const { env, rows } = await run("naverpresale", "schedule_list", { region: "대전", from: "2027-01-04", to: "2027-01-08" });
    expect(env.error).toBeUndefined(); expect(rows.find((r) => r.build_nm === "장안솔렌시아")).toMatchObject({ takes_applications: "1순위 01-04~01-05", subscription_from: "2026-12-31" });
    expect((await run("naverpresale", "schedule_list", { region: "대전", from: "2027-01-01", to: "2027-01-03" })).rows).toEqual([]);
    const all = (await run("naverpresale", "schedule_list", { region: "수도권" })).rows.map((r) => String(r.address).slice(0, 2));
    expect([...new Set(all)].sort()).toEqual(["경기", "서울", "인천"]);
    expect((await run("naverpresale", "schedule_list", { month: "2027-01", from: "2027-01-04" })).env.error).toContain("not both"); expect((await run("naverpresale", "schedule_list", { from: "내일" })).env.error).toContain("YYYY-MM-DD");
  });
  it("adds the 아파트 of 청약홈 that Naver has not, still open or to come, and none it has under another spelling", async () => {
    const { env } = await run("naverpresale", "schedule_list", { region: "대전" }); expect(env.error).toBeUndefined(); 
    expect((env.data as any).also_at_applyhome).toEqual([{ number: "2023000501", name: "대전가정 A-1블록 공공분양주택", region: "대전", kind: "국민", apply: "2023-12-04 ~ 2023-12-06", winners: "2023-12-20" }]); expect(env.note).toContain("1 more 아파트");
    const month = (await run("naverpresale", "schedule_list", { region: "대전", month: "2023-12" })).env.data as any; expect(month.also_at_applyhome.map((x: any) => x.name)).toEqual(["대전가정 A-1블록 공공분양주택", "장안 솔렌시아 아파트"]);
    expect((await run("naverpresale", "schedule_list", { region: "인천 서구" })).env.note).toContain("applyhome_open");
  });
  const names = async (args: Record<string, unknown>) => (await run("naverpresale", "schedule_list", args)).rows.map((r) => r.build_nm);
  it("whose 청약 is in a month: the date set for it, or planned for it, not a contract day", async () => {
    expect(await names({ region: "경기", month: "2027-01" })).toEqual(["써밋그란디스", "시흥거모A-10블록"]);
  });
  it("a 청약 that goes on into the month is in it, though its next step is before; one planned earlier without a day is named", async () => {
    const { env, rows } = await run("naverpresale", "schedule_list", { region: "대전", month: "2027-01" });
    expect(rows).toEqual([expect.objectContaining({ build_nm: "장안솔렌시아", subscription_from: "2026-12-31", subscription_to: "2027-01-05" })]);
    expect(env.note).toContain("늦은하늘채 (2026-12)"); expect(env.note).toContain('"from": "2026-12"');
    expect(await names({ region: "대전", month: "2027-02" })).toEqual([]);
  });
  it("a place by its address; 광주 is the province, 경기 광주시 the city", async () => {
    expect(await names({ region: "광주" })).toEqual(["빛고을"]);
    expect(await names({ region: "경기 광주시", stage: ["미분양"] })).toEqual(["광주 하나"]);
    expect(await names({ region: "성수동" })).toEqual(["성수 하나"]);
    expect(await names({ region: "서초구", kinds: ["아파트"] })).toEqual(["서초롯데캐슬아트팰리스"]);
  });
  it("인천 서구, divided since, has the pre-sales of both, and says so", async () => {
    const { env, rows } = await run("naverpresale", "schedule_list", { region: "인천 서구" });
    expect(rows.map((r) => r.build_nm)).toEqual(["검단 하나", "청라 하나"]);
    expect(env.note).toContain("인천 서구 is no district of today: 인천광역시 서해구 and 인천광역시 검단구 took its place. Those of all of these are listed");
  });
  it("a price not announced is null, and does not pass a limit", async () => {
    const { rows } = await run("naverpresale", "schedule_list", { name: "써밋" });
    expect(rows[0]).toMatchObject({ min_price: null, max_price: null, price_read: null });
    expect(await names({ region: "경기", price_max: 600_000_000 })).not.toContain("써밋그란디스");
    expect((await run("naverpresale", "schedule_list", { price_max: 60_000 })).env.error).toContain("600000000");
  });
  it("a whole name the site's search does not know is found in the list", async () => {
    const { env } = await run("naverpresale", "search", { query: "서초 롯데캐슬아트팰리스" });
    expect(env.data).toMatchObject({ result: { totalCount: 1, list: [{ build_dtl_cd: 4, supp_cd: 5 }] } });
  });
});

describe("what a small model got wrong on 2026-12-29", () => {
  it("naverpresale_types says the exclusive area and the price in words: 73 is 공급, 전용 is 54", async () => {
    const row = { py_nm: "73", supp_price: 807000000, deposit_price: 0, month_rent_price: 0, supp_size: 73.66, use_area_size: 54.08 }, let_ = { py_nm: "47", supp_price: 0, deposit_price: 199600000, month_rent_price: 790000, supp_size: 0, use_area_size: 47 };
    const env = await BUILTIN_MODULES.naverpresale!.around!.types!(async () => ({ ok: true, data: { result: { list: [row, let_] } } }), {}, undefined as never);
    expect(env.data).toMatchObject({ result: { list: [{ size_read: "전용 54.08㎡ (공급 73.66㎡, 22평)", price_read: "분양가 8억 700만원", py_nm: "73" }, { size_read: "전용 47㎡", price_read: "임대 보증금 1억 9,960만원, 월 79만원" }] } });
  });
  it("naverpresale_map sends its corners as text: numbers were a 400", async () => {
    const c = await run("naverpresale", "schedule_list", {});
    expect(c.env.ok).toBe(true);
    const sent: unknown[] = [], around = BUILTIN_MODULES.naverpresale!.around!.map!;
    await around(async () => ({ ok: true }), { west: 126.9, east: 127, south: 37.5, north: 37.55 }, { get: async (_id: string, _p: string, o: { body: unknown }) => { sent.push(o.body); return { ok: true }; } } as never);
    expect(sent).toEqual([expect.objectContaining({ top: "126.9", bottom: "127", right: "37.5", left: "37.55", zoom: "13" })]);
  });
  it("naverpresale_nearby looks up the 동 and the kind itself", async () => {
    const around = BUILTIN_MODULES.naverpresale!.around!.nearby!, given: unknown[] = [];
    await around(async (x) => { given.push(x); return { ok: true }; }, { build_dtl_cd: 1, supp_cd: 2 }, { get: async () => ({ ok: true, data: { result: { bubdong_code: "1165010800", bclass: "IA01" } } }) } as never);
    expect(given).toEqual([{ build_dtl_cd: 1, supp_cd: 2, bubdong_code: "1165010800", bclass: "IA01" }]);
  });
  it("naverpresale_search says that a page is not all", async () => {
    const page = (hasNextPage: boolean) => async () => ({ ok: true, data: { result: { hasNextPage, totalCount: 59, list: [{}, {}] } } }), around = BUILTIN_MODULES.naverpresale!.around!.search!;
    expect((await around(page(true), { query: "푸르지오", page: 1 }, {} as never)).note).toBe("NOT all: 2 of 59. page: 2 gives the next");
    expect((await around(page(false), { query: "푸르지오", page: 2 }, {} as never)).note).toBeUndefined();
  });
  it("naverpresale_search of a place names the one call that has them all", async () => {
    const around = BUILTIN_MODULES.naverpresale!.around!.search!, some = async () => ({ ok: true, data: { result: { list: [{}] } } });
    expect((await around(some, { query: "부산" }, {} as never)).note).toContain('naverpresale_schedule_list({"region": "부산", "sort": "price_low"})');
    expect((await around(some, { query: "롯데캐슬" }, {} as never)).note).toBeUndefined();
  });
  it("kbland_volume without dates is 12 months, not 13", async () => {
    const { env } = await run("kbland", "volume", { complex: 186, to: "2026-12" });
    expect(env.note).toContain("202601 to 202612");
    expect((await run("kbland", "volume", { complex: 186, to: "2026-11" })).env.note).toContain("202512 to 202611");
  });
});
