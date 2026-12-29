// kbland_region_price, kbland_volume and naverpresale_schedule_list: a question by place, month or stage in one call.
// The shapes were read from the live sites on 2026-12-29.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const ok = (data: unknown) => ({ dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { data, resultCode: 11000 } });
const at = (code: string, 지역명: string, 상위레벨지역명: string, 평당: number, ratio: string, extra = {}) => ({ 법정동코드: code, 지역명, 상위레벨지역명, 매매평당가: 평당, 매매평균가: "10.0", 전세평균가: "5.0", 전세평당가: 1000, 전세가율: ratio, 월간매매변동률: "-0.1", 월간전세변동률: "0.2", 실거래매매건수: 3, 실거래전세건수: 4, 시세기준년월일: "20261225", ...extra });
const DONG = [at("1168010600", "대치동", "서울시 강남구", 9857, "34.57"), at("1168011000", "압구정동", "서울시 강남구", 14519, "21.14"), at("1165010600", "잠원동", "서울시 서초구", 11992, "33.20"), at("1168010700", "신사동", "서울시 강남구", 0, "0")];
const GU = [at("1168000000", "강남구", "서울시", 9302, "37.60"), at("4125000000", "동두천시", "경기도", 608, "80.40"), at("4167000000", "여주시", "경기도", 752, "80.20")];
const JUSO = [{ BUBCODE: "1168000000", SIDO: "서울특별시", GUGUN: "강남구", DONG: "", JUSO_EXT: "서울특별시 강남구" }, { BUBCODE: "1168010600", SIDO: "서울특별시", GUGUN: "강남구", DONG: "대치동", JUSO_EXT: "서울특별시 강남구 대치동" }];
const sale = (n: number, build_nm: string, address: string, bubdong_code: string, stage: string, recruit_date: string, schdl_info: object, more = {}) => ({ build_dtl_cd: n, supp_cd: n + 1, build_nm, address, bubdong_code, supp_proc_step_nm: stage, bclass_nm: "아파트", recruit_date, schdl_info, min_price: 500_000_000, max_price: 700_000_000, total_house_cnt: 500, ...more });
const SALES = [
  sale(1, "시흥거모A-10블록", "경기도 시흥시 거모동", "4139010900", "분양중", "2026-12-11", { schdl_title: "특별공급청약접수", start_date: "2027-01-04", end_date: "2027-01-04" }),
  sale(2, "써밋그란디스", "경기도 과천시 별양동", "4129010900", "분양계획", "2027-01", {}, { min_price: 0, max_price: 1 }),
  sale(3, "소사휴먼빌", "경기도 부천시 소사구 소사본동", "4119410900", "분양중", "2026-11-20", { schdl_title: "당첨자계약", start_date: "2027-01-04", end_date: "2027-01-06" }),
  sale(4, "서초롯데캐슬아트팰리스", "서울시 서초구 서초동", "1165010800", "분양중", "2026-12-03", { schdl_title: "당첨자계약", start_date: "2027-01-04", end_date: "2027-01-06" }),
  sale(5, "광주 하나", "경기도 광주시 쌍령동", "4161010200", "미분양", "2026-01-03", {}), sale(6, "빛고을", "광주시 북구 운암동", "1217010100", "분양중", "2026-12-01", {}, { bclass_nm: "주상복합" }),
  sale(7, "성수 하나", "서울시 성동구 성수동1가", "1120011400", "청약중", "2026-12-20", { schdl_title: "청약접수1순위", start_date: "2026-12-29", end_date: "2026-12-29" }),
];
async function run(id: string, name: string, args: Record<string, unknown>) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
    const p = r.url.pathname;
    if (p.endsWith("/regionPrice")) return { status: 200, json: ok(r.url.searchParams.get("레벨") === "14" ? DONG : GU) };
    if (p.endsWith("/intgraSerch")) { const q = r.url.searchParams.get("검색키워드")!, data = JUSO.filter((j) => q.split(" ").every((w) => j.JUSO_EXT.includes(w))); return { status: 200, json: ok({ data: { JUSO: { totcnt: String(data.length), data } } }) }; }
    if (p.endsWith("/volumeTrendChart")) return { status: 200, json: ok({ 거래량: ["200601", "202511", "202601", "202611", "202612"].map((m, i) => ({ 기준년월: m, 전체거래량: i + 2, 매매거래량: i + 1, 전세거래량: 1, 월세거래량: 0 })) }) };
    if (p.endsWith("/hscmList")) return { status: 200, json: ok([{ 단지명: r.url.searchParams.get("법정동코드") }]) };
    if (p.endsWith("/api/map/complex")) return { status: 200, json: { isSuccess: true, result: { total_count: SALES.length, list: SALES } } };
    if (p.endsWith("/api/search/pre-sale")) return { status: 200, json: { isSuccess: true, result: { hasNextPage: false, totalCount: 0, list: [] } } };
    return { status: 404, json: {} };
  } });
  const env = await c.registry.get(id)!.module.tools![name]!.handler(args, c.pipeline.context(id, undefined, { tool: `${id}_${name}`, session: TEST_SESSION, mode: "get" }));
  return { env, rows: (Array.isArray(env.data) ? env.data : (env.data as { rows?: unknown[] } | undefined)?.rows) as Array<Record<string, unknown>>, asked: c.requests };
}

describe("kbland_region_price", () => {
  it("the 동 of a 구 by 평당가, from one box around the whole country: none is missed at an edge", async () => {
    const { env, rows, asked } = await run("kbland", "region_price", { region: "강남구" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 3 } });
    expect(rows.map((r) => r.지역명)).toEqual(["압구정동", "대치동", "신사동"]);
    expect(rows[2]).toMatchObject({ "매매평당가_만원": null, "전세가율_%": null });
    expect(asked.at(-1)!.url.searchParams.get("시작위도지점")).toBe("33");
  });
  it("the 시군구 of a province by 전세가율; a 동 by itself", async () => {
    expect((await run("kbland", "region_price", { region: "경기도", sort: "jeonse_ratio" })).rows.map((r) => r.지역명)).toEqual(["동두천시", "여주시"]);
    expect((await run("kbland", "region_price", { region: "대치동" })).rows.map((r) => r.지역명)).toEqual(["대치동"]);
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
  const names = async (args: Record<string, unknown>) => (await run("naverpresale", "schedule_list", args)).rows.map((r) => r.build_nm);
  it("whose 청약 is in a month: the date set for it, or planned for it, not a contract day", async () => {
    expect(await names({ region: "경기", month: "2027-01" })).toEqual(["써밋그란디스", "시흥거모A-10블록"]);
  });
  it("a place by its address; 광주 is the province, 경기 광주시 the city", async () => {
    expect(await names({ region: "광주" })).toEqual(["빛고을"]);
    expect(await names({ region: "경기 광주시", stage: ["미분양"] })).toEqual(["광주 하나"]);
    expect(await names({ region: "성수동" })).toEqual(["성수 하나"]);
    expect(await names({ region: "서초구", kinds: ["아파트"] })).toEqual(["서초롯데캐슬아트팰리스"]);
  });
  it("a price not announced is null, and does not pass a limit", async () => {
    const { rows } = await run("naverpresale", "schedule_list", { name: "써밋" });
    expect(rows[0]).toMatchObject({ min_price: null, max_price: null });
    expect(await names({ region: "경기", price_max: 600_000_000 })).not.toContain("써밋그란디스");
    expect((await run("naverpresale", "schedule_list", { price_max: 60_000 })).env.error).toContain("600000000");
  });
  it("a whole name the site's search does not know is found in the list", async () => {
    const { env } = await run("naverpresale", "search", { query: "서초 롯데캐슬아트팰리스" });
    expect(env.data).toMatchObject({ result: { totalCount: 1, list: [{ build_dtl_cd: 4, supp_cd: 5 }] } });
  });
});

describe("what a small model got wrong on 2026-12-29", () => {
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
