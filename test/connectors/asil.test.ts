// asil: 매물 counts of the past, completions, unsold homes, trades below the peak. The shapes were read from asil.kr on 2026-12-30.
import { districtCode } from "../../connectors/ministry-deals.js";
import { describe, expect, it } from "vitest";
import { manwon, rentOf } from "../../connectors/asil.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const complex = (apt: string, aptname: string, value: string, total: string, naverapt: string) => ({ idx: "1", area: "1129013400", areaname: "서울 성북구 길음동", apt, aptname, total, value, rate: "0", naverapt, m13: "어느 공인", m14: "홍길동", m16: "02-000-0000" });
const COUNTS: Record<string, ReturnType<typeof complex>[]> = {
  "1": [complex("1", "길음뉴타운8단지래미안", "59", "57", "26159"), complex("2", "길음뉴타운6단지래미안", "28", "32", "18212"), complex("3", "길음역롯데캐슬", "22", "1,029", "134843")],
  "12": [complex("1", "길음뉴타운8단지래미안", "69", "63", "26159"), complex("2", "길음뉴타운6단지래미안", "41", "44", "18212"), complex("3", "길음역롯데캐슬", "30", "1,039", "134843")],
};
const GU = [{ idx: "1", area: "11290", areaname: "서울 성북구", apt: "", aptname: "", total: "90", value: "100", rate: "-10", naverapt: "" }, { idx: "2", area: "11680", areaname: "서울 강남구", apt: "", aptname: "", total: "120", value: "100", rate: "20", naverapt: "" }];
const GAP = [
  { apt: "1", dong: "1168011000", m2: "63.87", ym: "26.12", day: "9", max_ym: "25.07", max_day: "11", aptname: "영동한양1차", household: "936", dongname: "강남구 압구정동", py: "27", money: "40.3억", rent: "", maxV: "56억", maxFloor: "9", gapV: "15.7억 하락(28%↓)", floor: "3" },
  { apt: "2", dong: "1168010300", m2: "33.18", ym: "26.12", day: "26", max_ym: "26.02", max_day: "04", aptname: "대치2단지", household: "1,758", dongname: "강남구 개포동", py: "14", money: "13.63억", rent: "", maxV: "16.55억", maxFloor: "8", gapV: "2.9억 하락(17%↓)", floor: "2" },
];
/** Completions 호갱노노 has, where a test gives some; its answer names twenty of them, the first entered. */
let HOMES: Array<{ id: number; name: string; regionCode: string; totalHousehold: number; day: string }> = [];
/** What KB plans, where a test gives some. */
let KB_PLANS: Array<Record<string, unknown>> = [];
/** Contracts the ministry has, where a test gives some. */
/** 분양권 the ministry has, where a test gives some. */
let RIGHTS: Array<{ aptNm: string; umdNm: string; excluUseAr: number; dealYear: number; dealMonth: number; dealDay: number; dealAmount: string; floor: number; cdealType: string }> | undefined;
/** Contracts of some months, cancelled ones too, where a test gives them. */
let PEAKS: Record<string, unknown[]> | undefined;
let SALES: Array<{ aptNm: string; excluUseAr: number; dealYear: number; dealMonth: number; dealDay: number; dealAmount: string; floor: number; cdealType: string }> = [];
async function run(name: string, args: Record<string, unknown>) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey123456", ...(SALES.length > 0 || RIGHTS !== undefined || PEAKS !== undefined ? { "datagokr.default.service_key": "fakeDataGoKey123456" } : {}) }, respond: (r) => {
    if (r.url.pathname.includes("RTMSDataSvcSilvTrade")) { const item = r.url.searchParams.get("DEAL_YMD") === "202311" ? RIGHTS ?? [] : []; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; }
    if (r.url.pathname.includes("RTMSDataSvcAptTrade")) { const item = PEAKS !== undefined ? PEAKS[r.url.searchParams.get("DEAL_YMD")!] ?? [] : r.url.searchParams.get("DEAL_YMD") === "202311" || r.url.searchParams.get("DEAL_YMD") === "202605" ? SALES : []; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; }
    const p = r.url.pathname, q = r.url.searchParams;
    if (p.startsWith("/api/v2/supplies/")) { const code = p.split("/").at(-1)!.replace(/0+$/, ""), all = HOMES.filter((h) => h.regionCode.startsWith(code) && h.day >= q.get("from")! && h.day <= q.get("to")!); return { status: 200, json: { status: "success", data: { aptList: [...all].sort((x, y) => x.id - y.id).slice(0, 20).map(({ day, ...h }) => ({ ...h, hash: `h${h.id}`, startDate: `${new Date(Date.parse(day) - 9 * 3_600_000).toISOString()}` })), regionSupply: { offerHouseholdTotal: all.reduce((n, h) => n + h.totalHousehold, 0) } } } }; }
    if (p === "/v2/local/search/address.json") return { status: 200, json: { documents: q.get("query") === "인천 송도동" ? [{ address: { b_code: "2818510600", address_name: "인천 연수구 송도동" } }] : [] } };
    if (p.endsWith("/searchArea.jsp") && q.get("area") === "28185") return { status: 200, json: [{ seq: 2818510600, dong: "송도동" }, { seq: 2818510100, dong: "옥련동" }] };
    if (p.endsWith("/data_deal_count.jsp")) return { status: 200, json: q.get("mode") === "3" ? COUNTS[q.get("deal")!] ?? [] : q.get("area")?.startsWith("36") ? [{ area: "36110", areaname: "세종시", total: { 123: "100", 12: "90", 1: "80" }[q.get("deal")!], value: { 123: "90", 12: "85", 1: "80" }[q.get("deal")!] }] : GU };
    if (p.endsWith("/searchArea.jsp")) return { status: 200, json: [{ seq: 1129013400, dong: "길음동" }, { seq: 1129010300, dong: "돈암동" }] };
    if (p.endsWith("/regionPrice")) return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { resultCode: 11000, data: [["1168010700", "신사동", "서울시 강남구"], ["1138010900", "신사동", "서울시 은평구"], ["1129013400", "길음동", "서울시 성북구"], ["1120011400", "성수동1가", "서울시 성동구"], ["1120011500", "성수동2가", "서울시 성동구"]].map(([법정동코드, 지역명, 상위레벨지역명]) => ({ 법정동코드, 지역명, 상위레벨지역명 })) } } };
    if (p.endsWith("/area_pricegap.jsp") && q.get("area")!.startsWith("44200")) return { status: 200, json: q.get("area") !== "44200" ? [] : [["1", "4420025324", "탕정집"], ["2", "4420010100", "온천집"]].map(([apt, dong, aptname]) => ({ ...GAP[0], apt, dong, aptname, ...(q.get("order") === "2" ? { money: "57억" } : {}) })) };
    if (p.endsWith("/area_pricegap.jsp") && q.get("order") === "2") {
      const many = q.get("area") === "11710", row = (o: Record<string, string>) => ({ ...GAP[0], ...o });   // 송파구: a whole page of highs, then the last of them
      if (many && q.get("start") === "0") return { status: 200, json: Array.from({ length: 300 }, (_, i) => row({ apt: String(i), money: "10억", maxV: "10억", max_ym: "26.12", max_day: "9", gapV: "" })) };
      return { status: 200, json: [row({ apt: "3", money: "10.25억", maxV: "7.3억", max_ym: "25.10", max_day: "18" }), row({ apt: "3", money: "9억", maxV: "7.3억", max_ym: "25.10", max_day: "18", day: "8" }), row({ apt: "4", day: "20", money: "6.6억", maxV: "6.6억", max_ym: "26.12", max_day: "20", gapV: "" }), row({ apt: "5", money: "5억", maxV: "5억" }), ...GAP] };
    }
    if (p.endsWith("/area_pricegap.jsp")) return { status: 200, json: q.get("area") === "11290" ? "[" : [...GAP, { ...GAP[0], money: "57억", gapV: "1억 상승(1%↑)" }] };
    if (p.endsWith("/data_ranking_highest.jsp") && q.get("area")!.startsWith("26710")) {
      const row = (n: number, dongcode: string) => ({ apt: String(n), py: "25", money1: "2억", money2: "3억", m2_supply: "83", aptname: `집${n}`, addr: "부산 기장군", dongcode }), own = row(1, "2671025600");
      return { status: 200, json: q.get("area") === "26710" ? [own, row(2, "2671025621"), ...Array.from({ length: 98 }, (_, i) => row(i + 3, "2671025021"))] : [own] };
    }
    if (p.endsWith("/data_ranking_highest.jsp")) return { status: 200, json: [{ apt: "1", py: "36", money1: "58억", money2: "66억", gap_money: "8억", m2_supply: "119.26", aptname: "신현대", addr: "서울 강남구 압구정동" }, { apt: "2", py: "54", money1: "63억1,000만", money2: "67억5,000만", m2_supply: "177.73", aptname: "현대8차", addr: "서울 강남구 압구정동" }] };
    if (p.endsWith("/data_movein.jsp")) return { status: 200, json: [{ idx: "1", seq: "1", name: "청계리버뷰자이", movein: "2027년 2월", household: "1,670", addr: "서울 성동구 용답동" }, { idx: "2", seq: "2", name: "창경궁롯데캐슬시그니처", movein: "2027년 4월", household: "1,223", addr: "서울 성북구 삼선동" }, { sum: "2,893" }] };
    if (p.endsWith("/data_household.jsp")) return { status: 200, text: '\r\nchartData.length = 0;\r\nchartData[0] = {"Date":"2026/1",V1:"8,659"\r\n};\r\nchartData[1] = {"Date":"2026/2",V1:"761"\r\n};\r\nline = 46335;' };
    if (p.endsWith("/data_unsoldapt_list.jsp")) return { status: 200, json: [{ idx: "1", name: "경기", yyyymm: "2026년 10월", sum: "13,001" }, { idx: "2", name: "경기", yyyymm: "2026년 9월", sum: "13,802" }, { idx: "3", name: "경기", yyyymm: "2020년 1월", sum: "1" }] };
    if (p.endsWith("/data_ranking_large.jsp") && q.get("area") === "41117") return { status: 200, json: [{ idx: "1", seq: "1", name: "영통", value: "60건", addr: "경기 수원시 영통구 영통동" }] };
    if (p.endsWith("/data_ranking_large.jsp")) return { status: 200, json: [{ idx: "1", seq: "1381", name: "은마", value: "49건", addr: "서울 강남구 대치동" }] };
    if (p.endsWith("/data_ranking.jsp")) return { status: 200, json: [{ idx: "1", seq: "2", name: "신현대", price: "112억5천만", yyyymm: "26년7월", m2: "59평", floor: "11층", addr: "서울 강남구 압구정동" }] };
    return undefined;
  } });
  const ctx = c.pipeline.context("asil", undefined, { tool: `asil_${name}`, session: TEST_SESSION, mode: "get" });
  const env = await c.registry.get("asil")!.module.tools![name]!.handler(args, KB_PLANS.length === 0 ? ctx : { ...ctx, use: async () => ({ ok: true, data: { rows: KB_PLANS } }) as never });
  return { env, asked: c.requests.filter((r) => r.url.hostname === "asil.kr").map((r) => r.url), held: [...new Set(c.requests.filter((r) => r.url.pathname.includes("RTMSDataSvcAptTrade")).map((r) => r.url.searchParams.get("LAWD_CD")))] };
}

describe("asil", () => {
  it("finds a 동 outside 서울 said without its 구, and one said without 동", async () => {
    const { env, asked } = await run("ranking", { region: "인천 송도", days: 30 });
    expect(env.error).toBeUndefined(); expect(env.note).toContain("연수구 송도동"); expect(asked.at(-1)!.searchParams.get("area")).toBe("2818510600");
    expect((await run("ranking", { region: "성북구 길음", days: 30 })).asked.at(-1)!.searchParams.get("area")).toBe("1129013400");
    expect((await run("ranking", { region: "인천 없는동", days: 30 })).env).toMatchObject({ ok: false, error: expect.stringContaining("no 시·도") });
  });
  it("reads its ways of writing money", () => {
    expect(["40.3억", "63억1,000만", "112억5천만", "9,500만", "5천만", "", "없음"].map(manwon)).toEqual([403000, 631000, 1125000, 9500, 5000, null, null]);
  });
  it("listing_change: each complex of a 동 by name, on the two days, without the agents", async () => {
    const { env, asked } = await run("listing_change", { region: "성북구 길음동", name: "래미안", since: "2023-10-31", until: "2023-11-13" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2, before: 87, now: 89, rows: [{ name: "길음뉴타운8단지래미안", naver_complex: 26159, before: 59, now: 57, change: -2 }, { name: "길음뉴타운6단지래미안", change: 4 }] } });
    expect(JSON.stringify(env.data)).not.toMatch(/공인|홍길동|02-000/);
    const q = asked.at(-1)!.searchParams; expect([q.get("mode"), q.get("area"), q.get("today"), q.get("yyyymm"), q.get("deal")]).toEqual(["3", "1129013400", "20231113", "20231031", "1"]);
  });
  it("all the kinds of a region in one call, each of them too", async () => {
    const { env } = await run("listing_change", { region: "세종", trade: "all", since: "2023-10-31", until: "2023-11-13" }); expect(env.error).toBeUndefined();
    expect(env.data).toMatchObject({ before: 90, now: 100, by_trade: { 매매: { before: 80, now: 80 }, 전세: { before: 5, now: 10, change_percent: 100 }, 월세: { before: 5, now: 10 } } });
  });
  it("listing_change: 전세 alone comes empty from the site, so it is 매매 and 전세 less 매매", async () => {
    const { env } = await run("listing_change", { region: "길음동", trade: "jeonse", since: "2023-10-31", until: "2023-11-13", sort: "most" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { rows: [{ name: "길음뉴타운6단지래미안", before: 13, now: 12 }, { name: "길음역롯데캐슬", before: 8, now: 10 }, { name: "길음뉴타운8단지래미안", before: 10, now: 6 }] }, note: expect.stringContaining("전세 매물") });
  });
  it("listing_change: a complex too small for the list of 매매 has an unknown number of 전세, not all of them", async () => {
    COUNTS["12"]!.push(complex("9", "상계주공5단지", "24", "24", "9999"));
    const { env } = await run("listing_change", { region: "길음동", trade: "jeonse", since: "2023-10-31", until: "2023-11-13" }); COUNTS["12"]!.pop();
    expect(env.data).toMatchObject({ total: 3 }); expect(env.note).toMatch(/상계주공5단지 \(매매 and 전세 together 24\)/); expect(env.note).toMatch(/some 20 매물/);
  });
  it("listing_change: the 구 of a city; a month before when no day is given; a name of two places is asked back", async () => {
    const { env, asked } = await run("listing_change", { region: "서울", until: "2023-03-31", sort: "risen" });
    expect(env.data).toMatchObject({ rows: [{ name: "서울 강남구", code: "11680", change_percent: 20 }, { name: "서울 성북구", change_percent: -10 }] });
    expect(asked[0]!.searchParams.get("yyyymm")).toBe("20230228"); expect(asked[0]!.searchParams.get("mode")).toBe("1");
    expect((await run("listing_change", { region: "신사동" })).env).toMatchObject({ ok: false, error: expect.stringContaining("2 places") });
    const both = await run("listing_change", { region: "성수동", since: "2023-10-01", until: "2023-11-01" });   // 성수동 is 성수동1가 and 2가
    expect(both.asked.map((u) => u.searchParams.get("area"))).toEqual(["1120011400", "1120011500"]);
    expect((await run("listing_change", { region: "성북구 없는동" })).env).toMatchObject({ ok: false, error: expect.stringContaining("돈암동") });
    expect((await run("listing_change", { region: "서울", since: "작년" })).env).toMatchObject({ ok: false, error: expect.stringContaining("YYYY-MM-DD") });
  });
  it("below_peak: prices in 만원 with their days; every parameter is sent, the empty ones too; a broken answer is no empty list", async () => {
    const { env, asked } = await run("below_peak", { region: "강남구", households_min: 900 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2, rows: [{ name: "영동한양1차", date: "2026-12-09", "price_만원": 403000, "peak_만원": 560000, peak_date: "2025-07-11", "below_만원": 157000, below_percent: -28 }, { name: "대치2단지" }] } });
    expect(asked.at(-1)!.search).toMatch(/household=500.*maxV=&/);
    expect(env.note).toContain("not held against the ministry");
    expect((await run("below_peak", { region: "강남구", households_min: 1000 })).env.data).toMatchObject({ total: 1 });
    expect((await run("below_peak", { region: "성북구" })).env).toMatchObject({ ok: false, cause: "upstream_error" });
  });
  it("a 면, under which the list has nothing, is read from that of its 시", async () => {
    for (const tool of ["below_peak", "new_highs"]) { const { env } = await run(tool, { region: "4420025300" }); expect(env.data, tool).toMatchObject({ total: 1, rows: [{ name: "탕정집" }] }); }
  });
  it("new_highs: above the old record, or the record itself; the best of each size, equal ones only counted, every page of them", async () => {
    const { env, asked } = await run("new_highs", { region: "강남구" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2, rows: [{ date: "2026-12-20", "price_만원": 66000, "before_만원": null, over_percent: null }, { "price_만원": 102500, "before_만원": 73000, before_date: "2025-10-18", "over_만원": 29500, over_percent: 40.4 }] }, note: expect.stringContaining("1 more only equal") });
    expect(asked).toHaveLength(1);
    const pages = await run("new_highs", { region: "송파구", sort: "over", size: 1 });
    expect(pages.asked.map((u) => u.searchParams.get("start"))).toEqual(["0", "300"]);
    expect(pages.env.data).toMatchObject({ rows: [{ "over_만원": 29500 }] });
  });
  it("new_highs: one that a contract of the ministry beats or equals is no record, a cancelled one beats nothing, and a later record stands before", async () => {
    const deal = (dealMonth: number, dealDay: number, dealAmount: string, floor: number, cdealType = " ") => ({ aptNm: "한양1", excluUseAr: 63.87, dealYear: 2026, dealMonth, dealDay, dealAmount, floor, cdealType }), floor = Number(GAP[0]!.floor);
    SALES = [deal(12, 20, "66,000", floor), deal(11, 23, "66,500", 3), deal(12, 9, "102,500", floor)];
    expect((await run("new_highs", { region: "강남구" })).env).toMatchObject({ data: { total: 1, rows: [{ "price_만원": 102500, "before_만원": 73000 }], no_records: [{ "price_만원": 66000, "earlier_만원": 102500 }] }, note: expect.stringContaining("1 that 아실 calls") });
    SALES = [deal(12, 20, "66,000", floor), deal(11, 23, "66,500", 3, "O"), deal(12, 9, "102,500", floor), deal(11, 2, "80,000", 1)].map((d, i) => (i === 0 ? { ...d, aptNm: "다른단지" } : d));
    expect((await run("new_highs", { region: "강남구" })).env.data).toMatchObject({ total: 2, rows: [{ "price_만원": 66000 }, { "price_만원": 102500, "before_만원": 80000, before_date: "2026-11-02", "over_만원": 22500 }] });
    // 아실 has no price before it: the dearest of the year's contracts stands there under a name of its own.
    SALES = [deal(12, 20, "66,000", floor), deal(10, 3, "61,000", 2), deal(11, 23, "64,500", 3)];
    const year = (await run("new_highs", { region: "강남구" })).env; expect((year.data as { rows: unknown[] }).rows[0]).toMatchObject({ "price_만원": 66000, "before_만원": null, "highest_of_13_months_만원": 64500, highest_of_13_months_date: "2026-11-23" }); expect(year.note).toContain("not the old record");
    // Another type of the same whole ㎡ that went for more before.
    SALES = [deal(12, 9, "102,500", floor), { ...deal(11, 5, "101,000", 4), excluUseAr: 63.12 }];
    const typed = (await run("new_highs", { region: "강남구" })).env; expect((typed.data as { rows: unknown[] }).rows).toContainEqual(expect.objectContaining({ "price_만원": 102500, "other_type_만원": 101000, "over_other_type_만원": 1500 })); expect(typed.note).toContain("over_other_type");
    SALES = [];
    expect((await run("new_highs", { region: "강남구" })).env.note).toContain("not held against the ministry's contracts");
  });
  it("below_peak: a peak that was cancelled, of a larger home or a 분양권 is told as none", async () => {
    // The peaks are of July 2025 (56억, 63.87㎡) and February 2026 (16.55억, 33.18㎡).
    const at = (dealYear: number, dealMonth: number, dealDay: number, dealAmount: string, excluUseAr: number, cdealType = " ", cdealDay = " ") => ({ aptNm: "x", dealYear, dealMonth, dealDay, dealAmount, excluUseAr, floor: 9, cdealType, cdealDay });
    PEAKS = { "202507": [at(2025, 7, 11, "560,000", 63.87, "O", "25.08.01")], "202602": [at(2026, 2, 4, "165,500", 59.9)] };
    try {
      const { env } = await run("below_peak", { region: "강남구" }), is = () => (env.data as { rows: Array<Record<string, unknown>> }).rows.slice(0, 2).map((r) => r.peak_is);
      expect(env.error).toBeUndefined(); expect(is()).toEqual(["cancelled (해제) 2025-08-01", "of another size: 59.9㎡"]); expect(env.note).toContain("NO real one");
      PEAKS = { "202507": [at(2025, 7, 11, "560,000", 63.87)], "202602": [at(2026, 2, 4, "165,500", 34.5)] };
      const good = (await run("below_peak", { region: "강남구" })).env; expect(JSON.stringify(good.data)).not.toContain("peak_is"); expect(good.note).toContain("the peaks stand at the ministry too");
      // A 시 of several 구: each trade is looked up in the 구 its own row names (these two are of 11680). 수원시 went unmarked on 2026-12-31.
      PEAKS = { "202507": [at(2025, 7, 11, "560,000", 63.87, "O", "25.08.01")], "202602": [at(2026, 2, 4, "165,500", 34.5)] };
      const city = await run("below_peak", { region: "수원시" }); expect(city.held).toEqual(["11680"]); expect((city.env.data as { rows: Array<Record<string, unknown>> }).rows[0]).toMatchObject({ peak_is: "cancelled (해제) 2025-08-01" }); expect(JSON.stringify(city.env.data)).not.toContain('"code"');
    } finally { PEAKS = undefined; }
  });
  it("ranking: a month as a day is its first or its last", async () => {
    const q = (await run("ranking", { region: "강남구", from: "2023-02", to: "2023-04" })).asked.at(-1)!.searchParams; expect([q.get("sM"), q.get("sD"), q.get("eM"), q.get("eD")]).toEqual(["2", "1", "4", "30"]);
  });
  it("ranking: 분양권 among the most traded are marked, by the very name and 동", async () => {
    const sold = (aptNm: string, umdNm: string, dealDay: number, cdealType = " ") => ({ aptNm, umdNm, excluUseAr: 84.9, dealYear: 2023, dealMonth: 11, dealDay, dealAmount: "50,000", floor: 3, cdealType });
    RIGHTS = [sold("은마 아파트", "대치동", 2), sold("은마", "대치동", 3), sold("은마", "대치동", 4, "O"), sold("은마", "역삼동", 5), sold("은마타운", "대치동", 6)];
    try {
      const { env } = await run("ranking", { region: "강남구", days: 20 });
      expect(env, String(env.error)).toMatchObject({ ok: true, data: { rows: [{ name: "은마", trades: 49, presale_rights: 2 }] }, note: expect.stringContaining("not finished homes") });
      expect((await run("ranking", { region: "강남구", days: 20, trade: "jeonse" })).env.note).not.toContain("분양권");
      RIGHTS = []; const none = (await run("ranking", { region: "강남구", days: 20 })).env; expect(none.note).toContain("none of them has 분양권"); expect(JSON.stringify(none.data)).not.toContain("presale_rights");
      RIGHTS = [sold("신현대", "압구정동", 2)]; const moves = (await run("price_moves", { region: "강남구" })).env, shown = (moves.data as { rows: Array<Record<string, unknown>> }).rows;
      expect(shown.filter((r) => r.presale_rights !== undefined).map((r) => [r.name, r.presale_rights])).toEqual([["신현대", 1]]); expect(moves.note).toContain("do not tell it as the rise");
      expect((await run("price_moves", { region: "강남구", trade: "jeonse" })).env.note).not.toContain("분양권");
    } finally { RIGHTS = undefined; }
    expect((await run("ranking", { region: "강남구", days: 20 })).env.note).toContain("unmarked here");
  });
  it("ranking: the dearest that the ministry has and 아실 does not are told", async () => {
    const deal = (aptNm: string, dealAmount: string, dealMonth = 5, umdNm = "청담동") => ({ aptNm, umdNm, excluUseAr: 231.28, dealYear: 2026, dealMonth, dealDay: 15, dealAmount, floor: 10, cdealType: " " });
    SALES = [deal("에테르노청담", "2,180,000"), deal("신현대12차", "1,125,000", 7, "압구정동"), deal("작은집", "90,000")];
    const { env } = await run("ranking", { region: "강남구", by: "highest", from: "2023-11-01", to: "2026-12-30" });
    expect(env.data).not.toHaveProperty("ministry_has"); expect(env.note).toContain("아실 has not every complex");   // too many months to ask
    const year = await run("ranking", { region: "강남구", by: "highest", from: "2026-01-01", to: "2026-12-30" });
    expect(year.env.data).toMatchObject({ rows: [{ "price_만원": 1125000 }], ministry_has: [{ name: "에테르노청담", "price_만원": 2180000, date: "2026-05-15" }] }); expect((year.env.data as { ministry_has: unknown[] }).ministry_has).toHaveLength(1);
    SALES = [deal("아크로서울포레스트", "1,800,000", 5, "성수동1가"), deal("남의동네", "1,900,000", 5, "옥수동")];
    expect((await run("ranking", { region: "성수동", by: "highest", from: "2026-01-01", to: "2026-12-30" })).env.data).toMatchObject({ ministry_has: [{ name: "아크로서울포레스트" }] });
    SALES = [];
  });
  it("a 시 with 구 is asked as a whole where its 구 have no count: 미분양 of 용인시 수지구 was told as none", async () => {
    const one = await run("unsold", { region: "용인시 수지구", from: "2026-01" });
    expect(one.asked.map((u) => u.searchParams.get("area"))).toEqual(["4146"]);
    expect(one.env.note).toContain("the count is of the whole 시, there is none for 수지구 alone");
    expect((await run("unsold", { region: "화성시", from: "2026-01" })).asked.map((u) => u.searchParams.get("area"))).toEqual(["4159"]);
    // The ranking knows only 구: those of the 시 are put together.
    const all = await run("ranking", { region: "수원시" });
    expect(all.asked.map((u) => u.searchParams.get("area"))).toEqual(["41111", "41113", "41115", "41117"]);
    expect(all.env.data).toMatchObject({ rows: [{ rank: 1, name: "영통", trades: 60 }, { rank: 2, trades: 49 }, { rank: 3 }, { rank: 4 }] });
    expect((await run("ranking", { region: "수원시 영통구" })).asked.map((u) => u.searchParams.get("area"))).toEqual(["41117"]);
  });
  it("대구 is the 시 and not 중구, 동구 and the rest; a 월세 has a deposit and a rent", async () => {
    expect((await run("movein", { region: "대구", from: "2026-12" })).asked[0]!.searchParams.get("area")).toBe("27");
    expect(rentOf("3억/4000")).toEqual({ "deposit_만원": 30000, "rent_만원": 4000 });
    expect(rentOf("5000만/80")).toEqual({ "deposit_만원": 5000, "rent_만원": 80 });
    expect(rentOf("112억5천만")).toEqual({ "price_만원": 1125000 });
  });
  it("수도권 is its three 시·도 together, and 광주시 is asked back: two places have the name", async () => {
    expect((await run("unsold", { region: "수도권", from: "2026-01" })).asked.map((u) => u.searchParams.get("area")).sort()).toEqual(["11", "28", "41"]);
    const two = await run("unsold", { region: "광주시" });
    expect(two.env).toMatchObject({ ok: false, cause: "bad_request", next_steps: ['region: "광주"', 'region: "경기도 광주시"'] }); expect(two.asked).toHaveLength(0);
  });
  it("movein: takes from 호갱노노 what 아실 leaves out, all of it though an answer names twenty, and none twice", async () => {
    HOMES = [{ id: 1, name: "청계리버뷰자이", regionCode: "1120012200", totalHousehold: 1700, day: "2027-02-10" }, { id: 90, name: "디에이치방배", regionCode: "1165010100", totalHousehold: 3064, day: "2027-01-03" },
      ...Array.from({ length: 30 }, (_, i) => ({ id: 2 + i, name: `단지${i}호`, regionCode: "1168010100", totalHousehold: 100 + i * 10, day: `2027-${String(3 + (i % 8)).padStart(2, "0")}-15` }))];
    const { env } = await run("movein", { region: "서울", from: "2027-01", to: "2027-12" }), d = env.data as any; expect(env.error).toBeUndefined();
    expect(d.total).toBe(33); expect(d.rows[0]).toEqual({ name: "디에이치방배", area: "서울특별시 서초구", movein: "2027-01", households: 3064 });
    expect(d.rows.filter((r: any) => r.name === "청계리버뷰자이")).toEqual([expect.objectContaining({ households: 1700 })]); expect(env.note).toContain("아실's 2 and 31 more"); expect((await run("movein", { region: "세종", from: "2028-01", to: "2028-02" })).env.note).not.toContain("applyhome");
    HOMES = HOMES.map((h) => ({ ...h, day: h.id === 90 ? "2026-01-03" : `2026-02-${String(1 + (h.id % 27)).padStart(2, "0")}` }));
    const month = (await run("movein", { region: "서울", each: "month", from: "2026-01", to: "2026-02" })).env, sum = HOMES.filter((h) => h.id !== 90).reduce((n, h) => n + h.totalHousehold, 0);
    expect(month.data).toEqual({ total_households: 8659 + sum, rows: [{ date: "2026-01", households: 8659, asil: 8659, hogangnono: 3064 }, { date: "2026-02", households: sum, asil: 761, hogangnono: sum }] }); HOMES = [];
  });
  it("price_moves of a 읍 has those kept by 리 too, from the list of its 군, and a full list is said to be cut", async () => {
    const { env } = await run("price_moves", { region: "2671025600" }); expect((env.data as { rows: Array<{ name: string }> }).rows.map((r) => r.name)).toEqual(["집1", "집2"]); expect(env.note).toContain("the first 100 of a region");
    expect((await run("price_moves", { region: "강남구" })).env.note).not.toContain("NOT all");
  });
  it("price_moves, movein, unsold and ranking", async () => {
    expect((await run("price_moves", { region: "강남구" })).env.data).toMatchObject({ rows: [{ name: "신현대", "before_만원": 580000, "now_만원": 660000, "change_만원": 80000, change_percent: 13.8 }, { "change_만원": 44000 }] });
    expect((await run("movein", { region: "서울", from: "2026-12" })).env.data).toMatchObject({ total: 2, total_households: 2893, rows: [{ name: "청계리버뷰자이", movein: "2027-02", households: 1670 }, { movein: "2027-04" }] });
    expect((await run("movein", { region: "서울", from: "2026-12" })).env.note).toContain('kbland_area_complexes({"region": "서울", "kinds": ["분양권"]})');   // 아실 has not every small complex
    KB_PLANS = [{ 단지명: "청계리버뷰자이", 준공: "2027-02", 세대수: 1670 }, { 단지명: "다른이름", 준공: "2027-05", 세대수: 1222 }, { 단지명: "큰단지", 준공: "2027-07", 세대수: 821, 가까운_동: "서울시 중구 신당동" }, { 단지명: "먼훗날", 준공: "2031-07", 세대수: 500 }];
    const both = (await run("movein", { region: "서울", from: "2026-12", to: "2027-12" })).env;
    expect(both.data).toMatchObject({ total_households: 2893, also_at_kb: [{ name: "큰단지", near: "서울시 중구 신당동", movein: "2027-07", households: 821 }] }); expect(both.note).toContain("3 complexes, 3714 households together"); KB_PLANS = [];
    expect((await run("movein", { region: "서울", each: "month", from: "2026-01", to: "2026-02" })).env.data).toEqual({ total_households: 9420, rows: [{ date: "2026-01", households: 8659, asil: 8659 }, { date: "2026-02", households: 761, asil: 761 }] });
    expect((await run("movein", { region: "전국" })).env).toMatchObject({ ok: false, error: expect.stringContaining("each") });
    expect((await run("unsold", { region: "경기", from: "2026-01" })).env.data).toEqual({ rows: [{ month: "2026-09", homes: 13802 }, { month: "2026-10", homes: 13001 }] });
    expect((await run("ranking", { region: "강남구" })).env.data).toEqual({ rows: [{ rank: 1, name: "은마", area: "서울 강남구 대치동", trades: 49 }] });
    const month = await run("ranking", { region: "강남구", days: 30 }), day = (k: string, u: URL): string => ["Y", "M", "D"].map((p) => u.searchParams.get(`${k}${p}`)!.padStart(2, "0")).join("-");
    expect(Date.parse(day("e", month.asked[0]!)) - Date.parse(day("s", month.asked[0]!))).toBe(30 * 864e5);
    expect((await run("ranking", { region: "강남구", days: 30, from: "2026-01-01" })).env).toMatchObject({ ok: false, error: "give days or from, not both." });
    expect((await run("ranking", { region: "강남구", by: "highest" })).env.data).toMatchObject({ rows: [{ "price_만원": 1125000, month: "2026-07", 평: 59, floor: 11 }] });
  });
});

it("세종, a province without 구, has the number of its one district for the ministry's lists", () => {
  // As 아실 (36), Naver (3600000000, 3611000000) and KB give it; 252 falls of 2026-12 were held against nothing, the first of them from a cancelled contract.
  for (const code of ["36", "3600000000", "3611000000", "3611011000"]) expect(districtCode(code), code).toBe("36110");
  expect(districtCode("4157000000")).toBe("41570"); expect(districtCode("11")).toBe("11");
});
