// 네이버페이 부동산 (naverland): every tool goes through the user's fin.land.naver.com tab (design 2026-12-18-naverland).
// Shapes were confirmed by hand in a signed-in Chrome on 2026-12-18/19; here a stand-in tab checks what is sent and how
// the answers read.
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { SiteAnswer, SiteRequest } from "../../src/core/site-request.js";
import { needsSignIn } from "../../src/core/site-request.js";
import { LEASES_SEEN, articleFromPage, naverland } from "../../connectors/naverland/index.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const answer = (o: unknown, type = "application/json; charset=utf-8"): SiteAnswer => ({
  status: 200, headers: { "content-type": type }, body_base64: Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64"),
  final_url: "https://fin.land.naver.com/", elapsed_ms: 30,
});
const ok = (result: unknown): SiteAnswer => answer({ isSuccess: true, detailCode: "success", message: "", result });

async function core(reply: (r: SiteRequest) => SiteAnswer | Promise<SiteAnswer>, o: Partial<Parameters<typeof testCore>[0]> = {}) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...o });
  const seen: SiteRequest[] = [];
  c.siteSender = { send: async (r) => { seen.push(r); return reply(r); } };
  return Object.assign(c, { seen });
}
const tool = (c: Awaited<ReturnType<typeof core>>, name: string, args: Record<string, unknown>) =>
  c.registry.get("naverland")!.module.tools![name]!.handler(args, c.pipeline.context("naverland", undefined, { tool: `naverland_${name}`, session: TEST_SESSION, mode: "get" }));
const url = (r: SiteRequest) => new URL(r.url);

describe("naverland", () => {
  it("get and send go from the site's tab by default (fin.land answers 429 to anything but a browser page)", async () => {
    const c = await core(() => { throw new Error("nothing is sent here"); });
    expect(c.registry.get("naverland")!.def.session).toMatchObject({ site: "https://fin.land.naver.com", default: true });
  });

  it("a complex name with 아파트 after it is searched without it when it finds nothing", async () => {
    const c = await core((r) => ok(url(r).searchParams.get("keyword") === "은마" ? { hasNextPage: false, totalCount: 1, list: [{ complexNumber: 236, complexName: "은마", legalDivisionName: "서울시 강남구 대치동" }] } : { hasNextPage: false, totalCount: 0, list: [] }));
    const env = await tool(c, "search", { keyword: "은마아파트" });
    expect(env).toMatchObject({ ok: true, data: { totalCount: 1 }, note: expect.stringContaining('"은마"') });
    const none = await tool(c, "search", { keyword: "없는단지" });
    expect(none).toMatchObject({ ok: true, data: { totalCount: 0 }, note: expect.stringContaining("kbland_search") });
    expect(c.seen).toHaveLength(3);
    const placed = await tool(c, "search", { keyword: "강남 은마 아파트" });
    expect(placed).toMatchObject({ ok: true, data: { totalCount: 1 }, note: expect.stringContaining('searched "은마", without "강남"') });
    expect(c.seen.slice(3).map((r) => url(r).searchParams.get("keyword"))).toEqual(["강남 은마 아파트", "강남 은마"]);   // 은마 is still known from before
  });

  it("a 빌라 in the search says which tool opens its number", async () => {
    const c = await core((r) => (url(r).pathname.includes("autocomplete") ? ok({ hasNextPage: false, totalCount: 1, list: [{ complexNumber: 582032, complexName: "동광탑스빌", type: "A06" }] }) : { json: { isSuccess: true } } as never));
    expect((await tool(c, "search", { keyword: "망원동 동광탑스빌" })).note).toMatch(/naverland_villa\(\{complex.*naverland_area_listings/);
    const plain = await core(() => ok({ hasNextPage: false, totalCount: 1, list: [{ complexNumber: 236, complexName: "은마", type: "A01" }] }));
    expect((await tool(plain, "search", { keyword: "은마" })).note).toBeUndefined();
  });
  it("search is a GET from the site's tab and the answer is the result", async () => {
    const c = await core(() => ok({ hasNextPage: false, totalCount: 1, list: [{ complexNumber: 236, complexName: "은마", type: "A04" }] }));
    const env = await tool(c, "search", { keyword: "은마" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { totalCount: 1, list: [{ complexNumber: 236 }] } });
    const r = c.seen[0]!;
    expect(r).toMatchObject({ site: "https://fin.land.naver.com", method: "GET" });
    expect(url(r).pathname).toBe("/front-api/v1/search/autocomplete/complexes");
    expect(Object.fromEntries(url(r).searchParams)).toEqual({ keyword: "은마", page: "0" });
    expect(c.requests).toHaveLength(0);
  });

  it("listings posts the site's body and turns lastInfo into a cursor that the next call sends back", async () => {
    const c = await core(() => ok({ lastInfo: [1, 720.9, "2668992390"], seed: "s-1", hasNextPage: true, totalCount: 449, list: [{ representativeArticleInfo: { articleNumber: "2668726280" } }] }));
    const env = await tool(c, "listings", { complex: 236, trade: ["A1"], size: 10 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 449, has_next: true, cursor: "{\"lastInfo\":[1,720.9,\"2668992390\"],\"seed\":\"s-1\"}" } });
    expect(c.seen[0]).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(JSON.parse(c.seen[0]!.body!)).toEqual({ size: 10, complexNumber: 236, tradeTypes: ["A1"], pyeongTypes: [], dongNumbers: [], userChannelType: "PC", articleSortType: "RANKING_DESC", lastInfo: [] });
    await tool(c, "listings", { complex: 236, cursor: (env.data as { cursor: string }).cursor });
    expect(JSON.parse(c.seen[1]!.body!)).toMatchObject({ lastInfo: [1, 720.9, "2668992390"], seed: "s-1" });
    expect(await tool(c, "listings", { complex: 236, size: 121 })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await tool(c, "listings", { complex: 236, cursor: "x" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.seen).toHaveLength(2);
  });

  it("listings within the money asked for: the site's list of a complex takes no price", async () => {
    const row = (articleNumber: string, tradeType: string, priceInfo: object) => ({ representativeArticleInfo: { articleNumber, tradeType, priceInfo, spaceInfo: { supplySpace: 84.75, exclusiveSpace: 59.96, supplySpaceName: "84" } } });
    const c = await core(() => ok({ hasNextPage: false, totalCount: 3, list: [row("1", "B2", { warrantyPrice: 100_000_000, rentPrice: 3_000_000 }), row("2", "B2", { warrantyPrice: 500_000_000, rentPrice: 1_000_000 }), row("3", "B1", { warrantyPrice: 90_000_000, rentPrice: 0 })] }));
    const env = await tool(c, "listings", { complex: 22627, deposit_max: 100_000_000, rent_max: 3_500_000, sort: "RANKING_DESC", brief: true });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { rows: [{ representativeArticleInfo: { articleNumber: "1", size_read: "전용 59.96㎡ (공급 84.75㎡, 26평)", price_read: "월세 보증금 1억원, 월 300만원" } }] }, note: expect.stringContaining("1 of the 3 매물 read") });
    expect((env.data as { rows: unknown[] }).rows).toHaveLength(1);
    expect(JSON.parse(String(c.seen[0]!.body))).toMatchObject({ tradeTypes: ["B2"], articleSortType: "PRICE_ASC", size: 30 });
    const dear = await core(() => ok({ hasNextPage: true, lastInfo: [1], seed: "s", totalCount: 479, list: [row("1", "A1", { dealPrice: 2_600_000_000 }), row("2", "A1", { dealPrice: 2_800_000_000 })] }));
    expect((await tool(dear, "listings", { complex: 22627, price_max: 2_700_000_000 })).note).toContain("no cheaper one is left");
    expect(await tool(c, "listings", { complex: 22627, deposit_max: 10_000 - 1 })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("prices of a complex and its 시세 are in words beside the numbers; the 전세가율 is no amount", async () => {
    const c = await core((r) => ok(url(r).pathname.endsWith("/stats") ? { price: { dealMinPrice: 3_200_000_000 } } : [{ cp: "kab", dealAveragePrice: 3_150_000_000, dealPriceRange: { ceiling: 3_300_000_000, floor: 3_000_000_000 }, leasePerDealRate: { ceiling: 45, floor: 41 } }]));
    expect(JSON.stringify((await tool(c, "price_now", { complex: 1, pyeong: 2, type: "A01" })).data)).toContain('"dealAveragePrice_read":"31억 5,000만원","dealPriceRange":{"ceiling":3300000000,"ceiling_read":"33억원","floor":3000000000,"floor_read":"30억원"},"leasePerDealRate":{"ceiling":45,"floor":41}');
  });
  it("area_listings sends the floor, direction, size of the complex and age as the site does", async () => {
    const c = await core(() => ok({ totalCount: 0, list: [] }));
    await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, floor: ["FLF01"], direction: ["SS"], households_min: 1000, built_within: 5, move_in_now: true });
    expect(JSON.parse(c.seen[0]!.body!).filter).toMatchObject({ floorTypes: ["FLF01"], directionTypes: ["SS"], householdNumber: { min: 1000 }, approvalElapsedYear: { max: 6 }, moveInTypes: ["MVF01"] });
    const plain = await core(() => ok({ totalCount: 0, list: [] })), where = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 };
    await tool(plain, "area_listings", { ...where, parking_min: 1.5, ev_charger: true, entrance: ["10"], built_over: 20 }); expect(JSON.parse(plain.seen[0]!.body!).filter).toMatchObject({ parkingTypes: ["PKF02", "PKF03"], entranceTypes: ["10"], approvalElapsedYear: { min: 21 } });
    await tool(plain, "area_listings", { ...where, parking_min: 1 }).then((env) => expect(env.note).toContain("the 중개사 typed")); expect(JSON.parse(plain.seen[1]!.body!).filter).toMatchObject({ parkingTypes: ["PKF01"], entranceTypes: [] });
    expect((await tool(plain, "area_listings", { ...where, parking_min: 2 })).error).toContain("1 or 1.5"); expect(plain.seen).toHaveLength(2);
    expect((await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, rooms_min: 2, fee_max: 100_000, no_loan: true, options: ["OPF01", "OPF02"] })).note).toContain("융무");
    expect(JSON.parse(c.seen[1]!.body!).filter).toMatchObject({ roomCount: ["RCF02", "RCF03", "RCF04"], managementFee: { max: 100_000 }, loanRatioType: "00", optionTypes: ["OPF01", "OPF02"] });
    expect(JSON.parse(c.seen[0]!.body!).filter).toMatchObject({ roomCount: [], optionTypes: [] }); expect(JSON.parse(c.seen[0]!.body!).filter).not.toHaveProperty("loanRatioType");
    expect((await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, fee_max: 10 })).error).toContain("100000");
  });
  it("0 매물 of a number that is no complex is an error, of a complex it is 0", async () => {
    for (const real of [false, true]) {
      const c = await core((r) => (url(r).pathname.endsWith("/mapComplexSummaryInfo") ? ok(real ? { complexInfo: { type: "A01" } } : undefined) : url(r).pathname.endsWith("/stats") ? ok({ count: { dealCount: 0 }, price: {} }) : ok(url(r).pathname.endsWith("/realtor/list") ? [] : { totalCount: 0, list: [] })));
      for (const name of ["listings", "listing_stats", "realtors"]) expect((await tool(c, name, { complex: 999999999 })).ok, `${name} ${real}`).toBe(real);
    }
  });
  const REGIONS: Record<string, Array<[string, string]>> = { 강남: [["서울시 강남구", "1168000000"], ["서울시 강남구 역삼동", "1168010100"]], 서울: [["서울시 종로구", "1111000000"]], 성남시: [["경기도 성남시 수정구", "4113100000"], ["경기도 성남시 분당구", "4113500000"], ["경기도 성남시 수정구 신흥동", "4113110100"]], 반포동: [["서울시 서초구 반포동", "1165010700"]], 중구: [["서울시 중구", "1114000000"], ["부산시 중구", "2611000000"]] };
  const regions = (rest: (u: URL) => unknown) => core((r) => { const u = url(r); if (!u.pathname.includes("/autocomplete/")) return ok(rest(u)); const list = (REGIONS[u.searchParams.get("keyword")!] ?? []).map(([legalDivisionName, legalDivisionNumber]) => ({ legalDivisionName, legalDivisionNumber })); return ok({ totalCount: list.length, list }); });
  it("ranking: of a 구 or 시·도, what a rise is told, and a 동 or a 시 of several 구 sent on", async () => {
    const c = await regions((u) => (u.searchParams.get("legalDivisionNumber") === "1100000000" ? [] : Array(2).fill({ complexRankingBaseInfo: { complexName: "신현대", complexNumber: 1, city: "서울시", division: "강남구", sector: "압구정동", rank: 1 }, exclusiveArea: 111.38, beforePrice: 5800000000, currentPrice: 6600000000, tradeQuantity: 47 })));   // the same row came twice for two types of one size
    const env = await tool(c, "ranking", { region: "강남", by: "risen", months: 3, trade: "A1" });
    expect(env.data).toHaveLength(1);
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ rank: 1, complexName: "신현대", where: "서울시 강남구 압구정동", before_read: "58억원", now_read: "66억원", change_percent: 13.8 }], note: expect.stringContaining("the last trade of one size against the one before it") });
    expect(url(c.seen.at(-1)!).search).toContain("rankingMonthType=3&rankingSortType=INCREASE_RATE&rankingTradeType=A1&legalDivisionNumber=1168000000");
    expect((await tool(c, "ranking", { region: "강남", by: "traded", months: 3, trade: "A1" })).data).toMatchObject([{ trades: 47 }]);
    expect((await tool(c, "ranking", { region: "강남", by: "risen", months: 3, trade: "B1" })).note).toContain("NOT a rise of 전세 prices");
    for (const by of ["traded", "risen"]) expect((await tool(c, "ranking", { region: "강남", by, months: 3, trade: "A1" })).note, by).toMatch(/분양권 and 입주권.*unmarked here.*datagokr_home_deals/);
    expect((await tool(c, "ranking", { region: "강남", by: "risen", months: 3, trade: "B1" })).note).not.toContain("입주권");
    expect((await tool(c, "ranking", { region: "서울", by: "fallen", months: 1, trade: "A1" })).note).toContain("too few trades");
    // The site knows the provinces by its own names only.
    for (const [region, keyword] of [["강원특별자치도 원주시", "강원도 원주시"], ["전북특별자치도 군산시", "전북도 군산시"], ["전북 군산시", "전북도 군산시"], ["전라남도 여수시", "전남광주시 여수시"], ["경남 김해시", "경상남도 김해시"], ["경남 아너스빌", "경남 아너스빌"]] as const) {
      await tool(c, "ranking", { region, by: "risen", months: 3, trade: "A1" }); expect(c.seen.some((r) => url(r).searchParams.get("keyword") === keyword), region).toBe(true);
    }
    expect(await tool(c, "ranking", { region: "반포동", by: "risen", months: 3, trade: "A1" })).toMatchObject({ ok: false, next_steps: [expect.stringContaining('"서울시 서초구"'), expect.stringContaining("kbland_area_complexes")] });
    // A 시 of several 구: each 구 asked, one list in one order, ranked anew.
    const two = await regions((u) => { const bundang = u.searchParams.get("legalDivisionNumber") === "4113500000"; return [{ complexRankingBaseInfo: { complexName: bundang ? "분당집" : "수정집", rank: 1 }, exclusiveArea: 84, beforePrice: 100, currentPrice: bundang ? 130 : 110, tradeQuantity: bundang ? 5 : 9 }]; });
    REGIONS["경기도 성남시 수정구"] = [["경기도 성남시 수정구", "4113100000"]]; REGIONS["경기도 성남시 분당구"] = [["경기도 성남시 분당구", "4113500000"]];
    try {
      expect(await tool(two, "ranking", { region: "성남시", by: "risen", months: 3, trade: "A1" })).toMatchObject({ ok: true, data: [{ rank: 1, complexName: "분당집" }, { rank: 2, complexName: "수정집" }], note: expect.stringContaining("its 2 구 put together") });
      expect((await tool(two, "ranking", { region: "성남시", by: "traded", months: 3, trade: "A1" })).data).toMatchObject([{ complexName: "수정집" }, { complexName: "분당집" }]);
    } finally { delete REGIONS["경기도 성남시 수정구"]; delete REGIONS["경기도 성남시 분당구"]; }
    expect(await tool(c, "ranking", { region: "광주광역시", by: "risen", months: 3, trade: "A1" })).toMatchObject({ ok: false, next_steps: expect.arrayContaining(['naverland_ranking({"region": "전남광주시 서구"})']) });
    expect(await tool(c, "region_trend", { region: "광주시" })).toMatchObject({ ok: false, error: expect.stringContaining("two places") });
    expect((await tool(c, "loan_limit", { near: "경기도" })).error).toContain("one 시, 군 or 구");
    expect(await tool(c, "ranking", { region: "중구", by: "risen", months: 3, trade: "A1" })).toMatchObject({ ok: false, error: expect.stringContaining("부산시 중구") });
  });
  it("knows a 동 after the full name of its 광역시, which its search answers with nothing", async () => {
    const c = await core((r) => { const u = url(r); return u.pathname.endsWith("/legalDivisions") ? ok({ list: u.searchParams.get("keyword") === "당하동" ? [{ legalDivisionNumber: "2829010400", legalDivisionName: "인천시 검단구 당하동" }, { legalDivisionNumber: "4148010100", legalDivisionName: "경기도 파주시 당하동" }] : [] }) : ok([]); });
    expect(String((await tool(c, "region_trend", { region: "인천광역시 검단구 당하동" })).error ?? "")).not.toContain("knows no"); expect((await tool(c, "region_trend", { region: "부산광역시 검단구 당하동" })).error).toContain("knows no");
  });
  it("region_trend joins the asking prices and the trades by week, or by month", async () => {
    const week = (d: string, averagePyeongPrice: number | null, tradeCount = 0) => ({ firstDayOfWeek: d, averagePyeongPrice, tradeCount });
    const c = await regions((u) => (u.pathname.endsWith("/realTradeCountWeeklyList") ? { weeklyCounts: [week("2026-11-23", null, 4), week("2026-11-30", null, 5), week("2026-12-07", null, 7)] } : [week("2016-01-04", null), week("2026-11-23", u.searchParams.get("tradeType") === "A1" ? 50004999 : 25000000), week("2026-11-30", 51000000), week("2026-12-07", null)]));
    const env = await tool(c, "region_trend", { region: "반포동", years: 1 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ week: "2026-11-23", sale: 5000, lease: 2500, trades: 4 }, { week: "2026-11-30", sale: 5100, trades: 5 }, { week: "2026-12-07", sale: null, trades: 7 }], note: expect.stringContaining("not trades nor 시세") });
    // The average leapt from 1,915 to 1,460 in a week: other 매물, not other prices.
    const leap = await regions((u) => (u.pathname.endsWith("/realTradeCountWeeklyList") ? { weeklyCounts: [] } : u.searchParams.get("tradeType") === "A1" ? [week("2026-10-05", 19150000), week("2026-10-12", 14600000), week("2026-10-19", 14190000)] : []));
    expect((await tool(leap, "region_trend", { region: "반포동", years: 1 })).note).toContain("매매 1915 to 1460 in the week of 2026-10-12: so much"); expect((await tool(leap, "region_trend", { region: "강남", years: 1 })).note).toContain('"by": "시군구"');
    expect((await tool(c, "region_trend", { region: "전국", years: 3 })).data).toEqual([{ month: "2026-11", sale: 5100, lease: 5100, trades: 9 }, { month: "2026-12", sale: null, lease: null, trades: 7 }]);
    expect(url(c.seen.at(-1)!).searchParams.get("legalDivisionNumber")).toBe("0000000000"); expect(url(c.seen.at(-1)!).searchParams.get("offset")).toBe("P-3Y");
  });
  it("villa gives the sizes and every trade of a building; an 아파트 is sent to its own tools", async () => {
    const c = await core((r) => { const u = url(r), p = u.pathname, t = u.searchParams.get("tradeType");
      if (u.searchParams.get("complexNumber") !== "584376") return answer({ isSuccess: true });
      if (p.endsWith("/realPricePage")) return ok({ totalCount: t === "A1" ? 140 : 1, realPriceList: [{ tradeDate: "2026-10-04", exclusiveSpace: 29.89, floor: 3, tradeCategory: "중개거래", isCanceled: t === "A1", isRenewRequestRight: false, dealPrice: t === "A1" ? 410000000 : 0, deposit: 30000000, monthlyRent: 1480000, contractTerm: "26.10~27.10" }] });
      return ok(p.endsWith("/villa/pyeongList") ? [{ number: 1, exclusiveArea: 29.81 }] : { villaInfo: { name: "아펠리움" } }); });
    const env = await tool(c, "villa", { complex: 584376 }); expect(env, String(env.error)).toMatchObject({ ok: true, data: { summary: { villaInfo: { name: "아펠리움" } }, types: [{ number: 1 }], trades: { 매매: [{ price: 410000000, floor: 3, canceled: true }], 월세: [{ deposit: 30000000, rent: 1480000, term: "26.10~27.10" }] } }, note: expect.stringContaining("the newest 1 of 140 매매") });
    expect((env.data as { trades: { 전세: object[] } }).trades.전세[0]).not.toHaveProperty("rent");
    expect(await tool(c, "villa", { complex: 236 })).toMatchObject({ ok: false, error: expect.stringContaining("naverland_trades") });
  });
  it("near a district by name keeps to the district, 성수동 as its two 가; within_m looks around it instead", async () => {
    const at = (legalDivisionName: string, legalDivisionNumber: string, legalDivisionLevelType: string) => ({ legalDivisionName, legalDivisionNumber, legalDivisionLevelType, coordinates: { xCoordinate: 127.05, yCoordinate: 37.54 } });
    const known: Record<string, object[]> = { 성수동: [at("서울시 성동구 성수동1가", "1120011400", "EUP"), at("서울시 성동구 성수동2가", "1120011500", "EUP")], 성수동2가: [at("서울시 성동구 성수동2가", "1120011500", "EUP")], 영등포동: [at("서울시 영등포구 영등포동", "1156010100", "EUP"), ...[1, 2, 3, 4].map((n) => at(`서울시 영등포구 영등포동${n}가`, `115601${n}0`, "EUP"))], 영등포동_1: [at("서울시 영등포구 영등포동5가", "11560150", "EUP"), at("서울시 영등포구 영등포동본동", "1", "EUP")], 양평군: [at("경기도 양평군", "4183000000", "GUN")] };
    const c = await core((r) => { const u = url(r); if (u.pathname.includes("/autocomplete/")) { const list = u.pathname.endsWith("/legalDivisions") ? known[u.searchParams.get("keyword")! + (u.searchParams.get("page") === "0" ? "" : `_${u.searchParams.get("page")}`)] ?? [] : []; return ok({ totalCount: u.searchParams.get("keyword") === "영등포동" ? 7 : list.length, list }); } return ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] }); });
    const ask = async (a: Record<string, unknown>) => { const env = await tool(c, "area_listings", { kinds: ["D02"], trade: ["B2"], ...a }), b = JSON.parse(c.seen.at(-1)!.body!) as { filter: Record<string, unknown>; boundingBox?: { top: number; bottom: number } }; return { by: url(c.seen.at(-1)!).pathname.split("/").at(-1), note: String(env.note ?? env.error), numbers: b.filter.legalDivisionNumbers, type: b.filter.legalDivisionType, km: b.boundingBox && Math.round((b.boundingBox.top - b.boundingBox.bottom) * 111.32) }; };
    expect(await ask({ near: "성수동" })).toMatchObject({ by: "boundedArticles", numbers: ["1120011400", "1120011500"], type: "EUP", km: 16, note: expect.stringContaining("only 매물 in 서울시 성동구 성수동1가 and 서울시 성동구 성수동2가") });
    expect(await ask({ near: "성수동2가" })).toMatchObject({ by: "legalDivisionArticleList", numbers: ["1120011500"], km: undefined });
    // 분양권 alone: where their sales and their 분양가 are; asking prices do not tell a 마이너스피.
    expect((await ask({ near: "성수동2가", kinds: ["B01"], trade: ["A1"] })).note).toMatch(/마이너스피.*datagokr_home_deals\(\{"region": "서울시 성동구 성수동2가", "home": "presale_right", "from": "\d{4}-\d\d"\}\).*applyhome_results/);
    expect((await ask({ near: "성수동2가", kinds: ["B01", "F01"], trade: ["A1"] })).note).toMatch(/입주권 were sold for.*"home": "presale_right"/);
    for (const other of [{ kinds: ["A01", "B01"], trade: ["A1"] }, { kinds: ["B01"], trade: ["B1"] }, { kinds: ["F01"], trade: ["A1"] }]) expect((await ask({ near: "성수동2가", ...other })).note).not.toContain("마이너스피");
    expect(await ask({ near: "영등포동" })).toMatchObject({ numbers: ["1156010100", "11560110", "11560120", "11560130", "11560140", "11560150"], note: expect.not.stringContaining("more of the") });
    // A 군 of 45 km from side to side: a map box, or four around its middle, lost what lies at its edge (둔내면 of 횡성군).
    for (const more of [{}, { size: 60 }, { says: ["전원"], size: 60 }]) expect(await ask({ near: "양평군", ...more })).toMatchObject({ by: "legalDivisionArticleList", type: "GUN", km: undefined, note: expect.stringMatching(/only 매물 in [^;]*양평군/) });
    expect(await ask({ near: "양평군", within_m: 8000 })).toMatchObject({ by: "legalDivisionArticleList", type: "GUN", note: expect.stringMatching(/within_m was left out.*양평군/) });
    expect(await ask({ near: "성수동", within_m: 500 })).toMatchObject({ numbers: undefined, km: 1, note: expect.stringContaining("within 500 m") });
  });
  it("search finds a numbered complex of a 마을 without that word too, by the place said", async () => {
    const at = (complexNumber: number, complexName: string, legalDivisionName: string) => ({ complexNumber, complexName, legalDivisionName }), known: Record<string, object[]> = { "후곡 4단지": [at(1, "후곡4단지금호한양", "경기도 고양시 일산서구 일산동"), at(2, "후곡14단지청구", "경기도 고양시 일산서구 일산동")], "후곡마을 4단지": [at(3, "후곡마을뜨란채4단지", "경기도 파주시 금촌동")] };
    const c = await core((r) => { const list = known[url(r).searchParams.get("keyword")!] ?? []; return ok({ hasNextPage: false, totalCount: list.length, list }); });
    const ids = async (keyword: string) => ((await tool(c, "search", { keyword, kind: "complexes", page: 0 })).data as { list: Array<{ complexNumber: number }> }).list.map((r) => r.complexNumber);
    expect(await ids("후곡마을 4단지")).toEqual([1, 3]); expect(await ids("일산 후곡마을4단지")).toEqual([1]);
    expect((await tool(c, "search", { keyword: "후곡마을 4단지", kind: "complexes", page: 0 })).note).toContain("different places");
  });
  it("a whole city is its 구 in parts the map takes, as one list in the order asked for; a province is refused", async () => {
    let n = 0;
    const row = (won: number, id: string) => ({ representativeArticleInfo: { articleNumber: id, tradeType: "B2", priceInfo: { warrantyPrice: won, rentPrice: 500_000 }, spaceInfo: {} } });
    const at = { legalDivisionName: "경기도 수원시 장안구", legalDivisionNumber: "4111100000", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 127, yCoordinate: 37.3 } };
    const c = await core((r) => { if (url(r).pathname.includes("/autocomplete/")) return ok({ totalCount: 1, list: url(r).pathname.endsWith("/legalDivisions") ? [at] : [] }); n++; return ok({ seed: "s", lastInfo: [1], hasNextPage: true, totalCount: 10, list: [row(n % 2 === 0 ? 1_000_000 * n : 50_000_000, `a${n}`), row(90_000_000, "same")] }); });
    const env = await tool(c, "area_listings", { near: "서울", kinds: ["A02"], trade: ["B2"], sort: "PRICE_ASC", size: 5 });
    const sent = c.seen.map((r) => JSON.parse(r.body!) as { filter: { legalDivisionNumbers: string[]; legalDivisionType: string }; boundingBox: { left: number; right: number } });
    expect(sent.length).toBeGreaterThan(4); expect(sent[0]!.filter.legalDivisionNumbers).toHaveLength(25); expect(sent[0]!.filter).toMatchObject({ legalDivisionType: "GUN" }); expect(sent[0]!.filter.legalDivisionNumbers).toContain("1168000000");
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: sent.length * 10, has_next: true, cursor: null }, note: expect.stringContaining("at most") });
    expect((env.data as { rows: Array<{ representativeArticleInfo: { articleNumber: string } }> }).rows.map((r) => r.representativeArticleInfo.articleNumber).slice(0, 2)).toEqual(["a2", "a4"]);
    const few = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 1, list: [row(90_000_000, "same")] }));
    expect((await tool(few, "area_listings", { near: "서울", kinds: ["A02"], trade: ["B2"] })).data).toMatchObject({ total: 1, has_next: false, rows: [{}] });   // each part counts it
    const before = c.seen.length;
    for (const near of ["경기도", "수도권", "전국", "전라남도"]) expect((await tool(c, "area_listings", { near })).error).toContain("too wide");
    expect((await tool(c, "area_listings", { near: "서울", says: ["테라스"] })).error).toContain("one 구 at a time");
    expect(c.seen).toHaveLength(before);
    expect((await tool(c, "area_listings", { near: "세종시", within_m: 8000 })).note).toContain("within_m was left out");
    expect((await tool(c, "area_listings", { near: "수원시", kinds: ["A02"] })).note).toContain("수원시 whole (4 구");
    // Each 구 by its number, one at a time as the site takes them, and their counts added up.
    const gus = c.seen.slice(-4).map((r) => (JSON.parse(r.body!) as { filter: { legalDivisionNumbers: string[] } }).filter.legalDivisionNumbers); expect(gus.every((l) => l.length === 1)).toBe(true); expect(new Set(gus.flat()).size).toBe(4);
    expect((await tool(c, "area_listings", { near: "수원시", kinds: ["B01"] })).data).toMatchObject({ total: 40, has_next: true });
    expect((await tool(c, "area_listings", { near: "수원시", kinds: ["D02"], says: ["월세"] })).note).toContain("NOT the whole of 수원시: ask again for near: \"수원시 권선구\"");
    // 인천 by the boxes of its 구 lost 강화군, and called itself whole.
    const at0 = c.seen.length; expect((await tool(c, "area_listings", { near: "인천", kinds: ["C03"] })).data).toMatchObject({ total: 110 });
    const asked0 = c.seen.slice(at0).map((r) => [url(r).pathname.split("/").at(-1), ...(JSON.parse(r.body!) as { filter: { legalDivisionNumbers: string[] } }).filter.legalDivisionNumbers]); expect(asked0).toHaveLength(11); expect(asked0).toContainEqual(["legalDivisionArticleList", "2871000000"]);
    // Two of 대구's districts answered, then no more: their sum is not told as the number of 대구.
    let m = 0; const some = await core(() => (++m === 3 ? { ...answer({ message: "slow down" }), status: 429 } : ok({ seed: "s", lastInfo: [1], hasNextPage: true, totalCount: 10, list: [row(1, `d${m}`)] }))), cut = await tool(some, "area_listings", { near: "대구", kinds: ["D02"], trade: ["B2"] });
    expect(cut).toMatchObject({ ok: true, data: { total: 20, total_is_of: [expect.stringMatching(/^대구 .+구$/), expect.any(String)], not_read: expect.arrayContaining([expect.stringMatching(/^대구 /)]) }, note: expect.stringMatching(/^ONLY 2 of the 9 구 and 군 of 대구 were read/) }); expect(cut.note).not.toContain("대구 whole");
    // A 시 without 구 is one list, and more rows than a page go by the cursor.
    const paju = await core((r) => (url(r).pathname.includes("/autocomplete/") ? ok({ totalCount: 1, list: url(r).pathname.endsWith("/legalDivisions") ? [{ ...at, legalDivisionName: `경기도 ${url(r).searchParams.get("keyword")!}`, legalDivisionNumber: "4148000000" }] : [] }) : ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 1, list: [row(1, "p")] })));
    const lists = () => paju.seen.filter((r) => url(r).pathname.endsWith("/legalDivisionArticleList")).length;
    expect((await tool(paju, "area_listings", { near: "파주시", kinds: ["E02"] })).note).toContain("only 매물 in 경기도 파주시"); expect(lists()).toBe(1);
    let part = 0; const deep = await core((r) => { if (url(r).pathname.includes("/autocomplete/")) return ok({ totalCount: 1, list: url(r).pathname.endsWith("/legalDivisions") ? [{ ...at, legalDivisionName: "경기도 파주시", legalDivisionNumber: "4148000000" }] : [] }); const b = JSON.parse(r.body!) as { articlePagingRequest: { size: number; lastInfo?: number[] } }, from = b.articlePagingRequest.lastInfo?.[0] ?? 0, id = part++; return ok({ seed: "s", lastInfo: [from + 1], hasNextPage: from < 1, totalCount: 60, list: Array.from({ length: 30 }, (_, i) => row(1_000_000 * (from * 30 + i), `d${id}-${i}`)) }); });
    const many = await tool(deep, "area_listings", { near: "파주시", size: 100, sort: "PRICE_ASC", kinds: ["D02"], trade: ["B2"] }), asked = deep.seen.filter((r) => url(r).pathname.endsWith("/legalDivisionArticleList")).map((r) => JSON.parse(r.body!) as { articlePagingRequest: { size: number; lastInfo?: number[]; seed?: string } });
    expect(many.data).toMatchObject({ total: 60, has_next: false }); expect((many.data as { rows: unknown[] }).rows).toHaveLength(60); expect(asked).toHaveLength(2); expect(asked[1]!.articlePagingRequest).toMatchObject({ lastInfo: [1], seed: "s" });
  });
  it("lines gives each 매물 in one line, with what one chooses by, the range of its 중개사 and what they wrote", async () => {
    const row = { representativeArticleInfo: { articleNumber: "7", complexName: "미사역파라곤", dongName: "104", tradeType: "A1", spaceInfo: { supplySpace: 129.28, exclusiveSpace: 102.86 }, buildingInfo: { buildingConjunctionDate: "20210729" }, landInfo: {}, verificationInfo: { articleConfirmDate: "2026-12-29" }, brokerInfo: { brokerageName: "x" }, articleDetail: { direction: "WS", articleFeatureDescription: " 고층 ", floorInfo: "27/30" }, address: { sector: "망월동" }, priceInfo: { dealPrice: 1700000000, warrantyPrice: 0, managementFeeAmount: 350000 } }, duplicatedArticleInfo: { representativePriceInfo: { dealPrice: { minPrice: 1650000000, maxPrice: 1700000000 } }, realtorCount: 26 } };
    const land = { representativeArticleInfo: { articleNumber: "8", articleName: "임야", tradeType: "A1", spaceInfo: { landSpace: 785 }, landInfo: { areaUsage: "보전관리지역" }, articleDetail: { floorInfo: "-" }, address: { sector: "서종면" }, priceInfo: { dealPrice: 300000000 } } };
    const c = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 2, list: [row, land] })), box = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 };
    const env = await tool(c, "area_listings", { ...box, lines: true });
    expect((env.data as { rows: unknown[] }).rows, String(env.error)).toEqual([
      { no: "7", name: "미사역파라곤", dong: "104동", where: "망월동", price: "매매 17억원", won: 1700000000, asked: "16억 5,000만원~17억원 by 중개사", size: expect.stringContaining("전용 102.86㎡"), floor: "27/30", faces: "남서향", built: "2021", fee: "관리비 35만원", agents: 26, says: "고층", checked: "2026-12-29" },
      { no: "8", name: "임야", where: "서종면", price: "매매 3억원", won: 300000000, size: expect.stringContaining("785㎡"), per_land_pyeong_man_won: 126, zone: "보전관리지역" }]);
    expect(env.note).toContain("naverland_article"); expect(env.note).not.toContain("median");
    const plots = [1, 2, 3, 4].map((n) => ({ representativeArticleInfo: { ...land.representativeArticleInfo, priceInfo: { dealPrice: n * 100000000 }, spaceInfo: { landSpace: 330.58 } } })), four = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 4, list: plots }));
    expect((await tool(four, "area_listings", { ...box, lines: true })).note).toContain("these 4 rows: median 300, the middle half 200 to 400");
    const homes = [[1, 84.9], [2, 84.9], [3, 84.9], [9, 84.9], [5, 59.8]].map(([n, m]) => ({ representativeArticleInfo: { ...row.representativeArticleInfo, spaceInfo: { supplySpace: m! + 25, exclusiveSpace: m }, priceInfo: { dealPrice: n! * 100000000 } } })), one = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 5, list: homes }));
    const sized = await tool(one, "area_listings", { ...box, lines: true });
    expect((sized.data as { asked_by_size: unknown }).asked_by_size).toEqual([{ trade: "매매", size: "전용 84.9㎡", count: 4, lowest_man_won: 10000, median_man_won: 25000, highest_man_won: 90000 }, { trade: "매매", size: "전용 59.8㎡", count: 1, lowest_man_won: 50000, median_man_won: 50000, highest_man_won: 50000 }]);
    // Five posts of one unit and three others: one price counts once, and the copies say whose they are.
    const unit = (n: number, won: number, floorInfo: string) => ({ representativeArticleInfo: { ...row.representativeArticleInfo, articleNumber: String(n), articleDetail: { floorInfo }, priceInfo: { dealPrice: won * 100000000 } } });
    const posts = await tool(await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 8, list: [unit(1, 9, "8/15"), unit(2, 9, "8/15"), unit(3, 9, "8/15"), unit(4, 1, "3/15"), unit(5, 2, "4/15"), unit(6, 3, "5/15"), unit(7, 3, "고/15"), unit(8, 3, "고/15")] })), "area_listings", { ...box, lines: true });
    expect((posts.data as { rows: Array<{ same_as?: string }> }).rows.map((r) => r.same_as)).toEqual([undefined, "1", "1", undefined, undefined, undefined, undefined, undefined]);
    expect(posts.note).toContain("2 of these 8 rows are the same floor"); expect(posts.note).toContain("over the 6 매매 rows"); expect((posts.data as { asked_by_size: unknown[] }).asked_by_size).toMatchObject([{ count: 6, median_man_won: 30000 }]);
    const part = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: true, totalCount: 9, list: homes }));
    expect((await tool(part, "listings", { complex: 1, lines: true, size: 5, sort: "PRICE_ASC" })).note).toContain("so these medians are too low");
    expect(sized.note).toContain("over the 5 매매 rows here: of 전용면적 median 1168");
    expect(sized.note).toContain("counts the 5 rows"); expect(env.data).not.toHaveProperty("asked_by_size");
    expect((await tool(c, "area_listings", { ...box, brief: true })).data).toMatchObject({ rows: [{ representativeArticleInfo: { articleNumber: "7" } }, {}] });
  });
  it("villa with nearby gives the trades of like buildings around it, by the size asked for", async () => {
    const c = await core((r) => { const p = url(r).pathname;
      if (p.endsWith("/villa/pyeongList")) return ok([{ number: 1, exclusiveArea: 29.81, householdCount: 4 }, { number: 5, exclusiveArea: 58.81, householdCount: 2 }]);
      if (p.endsWith("/realPriceAround")) return ok({ aroundRealPriceList: [[126.9, "2026-01-31", 410000000], [126.91, "2026-09-15", 540000000]].map(([x, contractDate, dealPrice]) => ({ complexInfo: { coordinatesDto: { xCoordinate: x, yCoordinate: 37.55 } }, realPriceList: [{ contractDate, exclusiveArea: 29, completionYearMonth: "20200421", floor: "2", price: { dealPrice, deposit: 7, monthlyRent: 3 } }] })) });
      return ok({ villaInfo: { name: "아펠리움", useApprovalDate: "20200421", address: { coordinates: { xCoordinate: 126.9, yCoordinate: 37.55 } } } }); });
    const env = await tool(c, "villa", { complex: 584376, nearby: "A1", within_m: 500 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { compared: { exclusive: 29.81, built: "2020" }, rows: [{ date: "2026-09-15", distance_m: 880, price_read: "5억 4,000만원", built: "2020" }, { distance_m: 0, price: 410000000 }] }, note: expect.stringContaining("at most ten") });
    const q = url(c.seen.at(-1)!).searchParams; expect([q.get("pyeongTypeNumber"), q.get("tradeType")]).toEqual(["1", "A1"]); expect(Number(q.get("top")) - 37.55).toBeCloseTo(0.0045, 3);
    expect(await tool(c, "villa", { complex: 584376, nearby: "B2", area: 59, within_m: 1000 })).toMatchObject({ ok: true, data: { rows: [{ deposit: 7, rent: 3 }, {}] } });
    expect(url(c.seen.at(-1)!).searchParams.get("pyeongTypeNumber")).toBe("5");
  });
  it("around gives the school, stations and planned lines, of a 빌라 too", async () => {
    const c = await core((r) => { const u = url(r), p = u.pathname; if (p.endsWith("/mapComplexSummaryInfo")) return u.searchParams.get("complexNumber") === "1" ? ok({ complexInfo: { name: "가" } }) : answer({ isSuccess: true });
      return ok(p.endsWith("/mapVillaComplexSummaryInfo") ? { villaInfo: { name: "나" } } : p.endsWith("/allocation-dongs") ? { isAllBuildingAssigned: false, convertedBuildingNameGroups: [["101", "102"], ["103"]] } : p.endsWith("/school") ? [{ code: "B1", name: "서울원촌초등학교", distance: 555, walkingMinute: 7, studentsPerClassroom: 19.7 }] : p.endsWith("/transport") ? { busList: [{ typeName: "마을", list: ["서초01", "서초02"] }], subwayList: [{ stationName: "반포역", typeList: [{ name: "7호선", walkingDistance: 71, walkingDuration: 2 }] }] } : { railList: [{ stationName: "신사역(2027년예정)", railName: "위례신사선(예정)", openDate: "2027", distance: 1221, walkingTime: 18 }], jiguList: [] }); });
    const env = await tool(c, "around", { complex: 1 }); expect(env, String(env.error)).toMatchObject({ ok: true, data: { name: "가", elementary_school: [{ name: "서울원촌초등학교", buildings: "101동, 102동, 103동", walking_min: 7 }], subway: [{ station: "반포역", lines: ["7호선"], walking_min: 2 }], bus: { 마을: "서초01, 서초02" }, planned_rail: [{ line: "위례신사선(예정)", opens: "2027" }], planned_areas: [] } });
    expect(env.note).toContain("위례신사선(예정): marked (예정)"); expect(env.note).toContain("in `buildings` ONLY");
    expect(await tool(c, "around", { complex: 2 })).toMatchObject({ ok: true, data: { name: "나" } }); expect(c.seen.map((r) => url(r)).some((u) => u.pathname.endsWith("/development/villa") || u.searchParams.get("itemType") === "villa")).toBe(true);
  });
  it("tax adds up the 재산세 and 종합부동산세 of the size asked for", async () => {
    const part = (n: number) => ({ propertyTax: { propertyTax: n, localEducationTax: 10, urbanAreaSegmentTax: 5 }, totalRealEstateTax: { totalRealEstateTax: 100, ruralSpecialTax: 20 } });
    const c = await core((r) => { const u = url(r), p = u.pathname, known = u.searchParams.get("pyeongTypeNumber") === "4"; return ok(p.endsWith("/pyeongList") ? [{ number: 4, name: "116A", exclusiveArea: 84.99, householdCount: 9 }] : p.endsWith("/holdingTax") ? (known ? { min: part(1000), max: part(2000) } : {}) : { baseDate: "2026-01-01", priceList: known ? [2860000000, 3491000000] : [], ...(known ? { minPrice: 2860000000, maxPrice: 3491000000 } : {}) }); });
    expect(await tool(c, "tax", { complex: 1, pyeong: 84 })).toMatchObject({ ok: true, data: { minPrice: 2860000000, different_prices: 2, holding_tax: { lowest: { 재산세: 1015, 종합부동산세: 120, 보유세: 1135 }, highest: { 보유세: 2135 } } } });
  });
  it("home gives the 공시가격 and tax of one home, by 동 and 호 as people say them, of a complex and of a 빌라", async () => {
    const value = (hoName: string, price: number, lastYearPrice: number) => ({ hoName, declaredValue: { hoName, baseDate: "2026-01-01", price, lastYearPrice } });
    const c = await core((r) => {
      const u = url(r), p = u.pathname, id = u.searchParams.get("complexNumber"), b = u.searchParams.get("buildingNumber");
      if (p.endsWith("/villa/buildingList")) return ok(id === "9" ? [{ number: 70, name: "1" }] : []);
      if (p.endsWith("/buildingList")) return ok(id === "3" ? [{ number: 31, name: "동관" }, { number: 32, name: "서관" }] : id === "1" ? [{ number: 11, name: "101" }, { number: 12, name: "102" }] : []);
      if (p.endsWith("/villa/buildingHo")) return ok([[{ areaType: "03", areaName: "필로티" }], [{ areaName: "201", hoNumber: 5, exclusiveSpace: 29.81, averageMarketPrice: 485110000, ...value("201", 275000000, 253000000), hoName: undefined }]]);
      if (p.endsWith("/buildingHoList") && id === "3") return ok({});
      if (p.endsWith("/buildingHoList")) return ok({ 1: [{ hoNumber: 1, ...value("1503", b === "12" ? 1000000000 : 1, b === "12" ? 800000000 : 0) }], 2: [{ hoNumber: 2, hoName: "1504", declaredValue: null }] });
      if (p.endsWith("/holdingTaxByHoName")) return ok(id === "1" && u.searchParams.get("hoName") === "1503" ? { propertyTax: { propertyTax: 100, localEducationTax: 20, urbanAreaSegmentTax: 3 }, totalRealEstateTax: { totalRealEstateTax: 10, ruralSpecialTax: 2 } } : {});
      return answer({ isSuccess: true });
    });
    for (const home of ["102동 1503호", "102동1503호", "102-1503", "102 1503"]) expect(await tool(c, "home", { complex: 1, home }), home).toMatchObject({ ok: true, data: { home: "102동 1503호", 공시가격: 1000000000, 공시가격_read: "10억원", last_year: 800000000, change_percent: 25, holding_tax: { 재산세: 123, 종합부동산세: 12, 보유세: 135 } } });
    expect((await tool(c, "home", { complex: 1, home: "102동 1503호" })).note).toContain("제110조 제3항");   // Naver's tax has no limit on the rise of the base
    // Last year's is missing for one home, or for the whole 동: only then are the others not worth trying.
    expect((await tool(c, "home", { complex: 1, home: "102동 1504호" })).note).not.toContain("no home of"); expect(await tool(c, "home", { complex: 1, home: "101동 1503호" })).toMatchObject({ data: { last_year: null }, note: expect.stringContaining("no home of 101동") });
    expect(await tool(c, "home", { complex: 1, home: "102동 1504호" })).toMatchObject({ ok: true, data: { 공시가격: null, holding_tax: null } });
    expect(await tool(c, "home", { complex: 1, home: "1503호" })).toMatchObject({ ok: false, error: expect.stringContaining("101동, 102동") });
    expect(await tool(c, "home", { complex: 1 })).toMatchObject({ ok: false, error: expect.stringContaining("give home") });
    expect(await tool(c, "home", { complex: 1, home: "103동 1503호" })).toMatchObject({ ok: false, error: expect.stringContaining('no 동 "103"') });
    expect(await tool(c, "home", { complex: 1, home: "102동 9호" })).toMatchObject({ ok: false, error: expect.stringContaining("1503, 1504") });
    expect(await tool(c, "home", { complex: 3, home: "501호" })).toMatchObject({ ok: false, error: expect.stringContaining("one of 동관, 서관.") });
    expect(await tool(c, "home", { complex: 3, home: "동관 501호" })).toMatchObject({ ok: false, error: expect.stringContaining("기준시가") });
    expect(await tool(c, "home", { complex: 9 })).toMatchObject({ ok: true, data: [{ home: "1동 201호", exclusive: 29.81, 공시가격: 275000000, market_estimate: 485110000 }] });
    expect(await tool(c, "home", { complex: 9, home: "201호" })).toMatchObject({ ok: true, data: { home: "1동 201호", holding_tax: null } });
  });
  it("maintenance gives the 관리비 of a size, and says so where the site has none", async () => {
    const c = await core((r) => { const u = url(r); return ok(u.pathname.endsWith("/pyeongList") ? [{ number: 1, name: "84A", exclusiveArea: 59.98, householdCount: 5 }, { number: 4, name: "116A", exclusiveArea: 84.99, householdCount: 9 }] : u.pathname.endsWith("/maintenanceFee") ? (u.searchParams.get("complexNumber") === "1" && u.searchParams.get("pyeongTypeNumber") !== "84" ? { yearMonth: "2026-08", yearMonthFee: 374986, asked: u.searchParams.get("pyeongTypeNumber") } : {}) : { complexInfo: { type: "A01" } }); });
    expect(await tool(c, "maintenance", { complex: 1, pyeong: 84 })).toMatchObject({ ok: true, data: { yearMonthFee: 374986, asked: "4" }, note: expect.stringContaining("not the bill of one home") });
    expect(await tool(c, "maintenance", { complex: 2, pyeong: 84 })).toMatchObject({ ok: true, note: expect.stringContaining("has no 관리비 of this complex") });
  });
  it("what_residents_say gives posts without who wrote them, looks for words over the pages, and reads the answers", async () => {
    const post = (id: number, text: string, more: object = {}) => ({ id, title: `글 ${id}`, plainContent: text, topic: "LIVING", registrationDateTime: "2026-12-30T10:00:00", likeCount: 2, dislikeCount: 0, replyCount: 1, viewCount: 9, writerProfile: { id: 77, nickname: "푸른별명" }, myHouseAuths: [], ...more });
    const seen: string[] = [];
    const c = await core((r) => { const u = url(r); seen.push(u.pathname + u.search); const q = u.searchParams;
      if (u.pathname.endsWith("/replies")) return ok({ hasNextPage: false, list: [{ id: 5, plainContent: "맞아요", registrationDateTime: "2026-12-31T01:00:00", writerProfile: { nickname: "푸른별명" } }] });
      if (u.pathname.endsWith("/by-complex")) return ok(q.get("complexNumber") === "2" ? { hasNextPage: false, list: [] } : q.get("pageToken") === "T1" ? { hasNextPage: false, list: [post(3, "밤에 주차 자리가 없어요", { myHouseAuths: [{ complexNumber: 1, authType: "RESIDENT" }] })] } : { hasNextPage: true, nextPageToken: "T1", list: [post(1, "주차 편해요"), post(2, "산책로가 좋아요")] });
      return ok({ complexInfo: { type: "A01", name: "아무단지" } }); });
    const all = await tool(c, "what_residents_say", { complex: 1 });
    expect(all).toMatchObject({ ok: true, data: { posts_read: 2, next_cursor: "T1", rows: [{ id: 1, date: "2026-12-30", topic: "생활", text: "주차 편해요" }, { id: 2 }] }, note: expect.stringContaining("not facts") });
    expect(JSON.stringify(all)).not.toContain("푸른별명");
    const parking = await tool(c, "what_residents_say", { complex: 1, about: ["주차"] });
    expect(parking).toMatchObject({ ok: true, data: { posts_read: 3, rows: [{ id: 1 }, { id: 3, checked_by_naver: "lives there" }] }, note: expect.stringContaining("these were all posts there are") });
    expect(await tool(c, "what_residents_say", { complex: 1, replies_of: 1 })).toMatchObject({ ok: true, data: { replies_of: 1, rows: [{ id: 5, text: "맞아요" }] } });
    expect(await tool(c, "what_residents_say", { complex: 2, residents_only: true, sort: "POPULAR" })).toMatchObject({ ok: true, data: { rows: [] }, note: expect.stringContaining("residents_only: false") });
    expect(seen.some((x) => x.includes("sort=POPULAR") && x.includes("authenticatedOnly=true"))).toBe(true);
  });
  it("says gives the 매물 whose 중개사 wrote the word, whichever of them, from all pages", async () => {
    const d = (articleFeatureDescription: string | null) => ({ articleDetail: { articleFeatureDescription } }), row = (n: number, text: string | null, copies: string[] = []) => ({ representativeArticleInfo: { articleNumber: String(n), ...d(text) }, duplicatedArticleInfo: { articleInfoList: copies.map(d) } });
    const pages = [[row(0, "풀옵션 연세"), row(1, "남향"), row(2, null, ["조용함", "년세 1400"])], [row(3, "연세 가능")]];
    const c = await core((r) => { const at = (JSON.parse(r.body!) as { articlePagingRequest: { lastInfo: unknown[] } }).articlePagingRequest.lastInfo.length > 0 ? 1 : 0; return ok({ seed: "s", lastInfo: [1], hasNextPage: at === 0, totalCount: 4, list: pages[at] }); });
    const box = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 };
    for (const brief of [true, false]) {
      const env = await tool(c, "area_listings", { ...box, says: ["연세", "년세"], size: 2, brief });
      expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 3, rows: [{ said: ["풀옵션 연세"], representativeArticleInfo: { articleNumber: "0" } }, { said: ["년세 1400"], representativeArticleInfo: { articleNumber: "2" } }] } });
      expect(env.note).toContain('3 of the 4 매물 there have "연세" or "년세"'); expect(env.note).toContain("the first 2 are given");
    }
    expect(await tool(c, "area_listings", { ...box, says: ["연세"], step: ["관리처분인가"] })).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("building_min and building_max choose by the 연면적, which the site has no condition for", async () => {
    const row = (n: number, floorSpace: number, exclusiveSpace = 0, text = "") => ({ representativeArticleInfo: { articleNumber: String(n), spaceInfo: { landSpace: 1500, floorSpace, exclusiveSpace }, articleDetail: { articleFeatureDescription: text } } });
    const c = await core(() => ok({ hasNextPage: false, totalCount: 5, list: [row(1, 222), row(2, 660, 0, "층고 10m"), row(3, 0, 600), row(4, 2000, 0, "층고 9m"), row(5, 0), row(6, 700, 233)] })), box = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, kinds: ["E02"], trade: ["B2"] };
    const env = await tool(c, "area_listings", { ...box, building_min: 560, building_max: 760 });
    expect(env.data).toMatchObject({ total: 2, rows: [{ representativeArticleInfo: { articleNumber: "2" } }, { representativeArticleInfo: { articleNumber: "3" } }] });
    expect(env.note).toContain("2 of the 6 매물 there have a building of 560㎡ (169평) to 760㎡ (230평)"); expect(env.note).toContain("1 say no size of the building");
    expect((await tool(c, "area_listings", { ...box, building_min: 560, says: ["층고"] })).data).toMatchObject({ total: 2 });
    expect((await tool(c, "area_listings", { ...box, building_min: 900, building_max: 760 })).error).toContain("is more than building_max");
    expect((await tool(c, "area_listings", { near: "서울", building_min: 560 })).error).toContain("one 구 at a time");
  });
  it("a complex searched with its town before the name leads the list", async () => {
    const list = ["에코시티더샵4차", "에코시티더샵2차", "에코시티더샵3차"].map((complexName, i) => ({ complexNumber: i, complexName, legalDivisionName: "전북도 전주시 덕진구 송천동2가" }));
    const c = await core(() => ok({ hasNextPage: false, totalCount: 3, list })), names = async (keyword: string) => ((await tool(c, "search", { keyword })).data as { list: Array<{ complexName: string }> }).list.map((r) => r.complexName.slice(-2));
    expect(await names("전주 에코시티더샵2차")).toEqual(["2차", "4차", "3차"]); expect(await names("전주 에코시티 더샵3차")).toEqual(["3차", "4차", "2차"]); expect(await names("전주 에코시티")).toEqual(["4차", "2차", "3차"]);
  });
  it("step gives the 매물 of the 재개발 구역 at a stage, from all pages, with how many there are at each", async () => {
    const row = (n: number, businessStep: string | null) => ({ representativeArticleInfo: { articleNumber: String(n), articleDetail: { businessStep } } });
    const pages = [Array.from({ length: 30 }, (_, i) => row(i, i === 3 ? "관리처분계획인가" : "조합설립인가")), [row(30, "관리처분인가"), row(31, null)]];
    const c = await core((r) => { const at = (JSON.parse(r.body!) as { articlePagingRequest: { lastInfo: unknown[] } }).articlePagingRequest.lastInfo.length > 0 ? 1 : 0; return ok({ seed: "s", lastInfo: [1], hasNextPage: at === 0, totalCount: 32, list: pages[at] }); });
    const box = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 }, env = await tool(c, "area_listings", { ...box, step: ["관리처분인가"], brief: true });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 2, has_next: false } });
    expect((env.data as { rows: Array<{ representativeArticleInfo: { articleNumber: string } }> }).rows.map((r) => r.representativeArticleInfo.articleNumber)).toEqual(["3", "30"]);
    expect(env.note).toContain("조합설립인가 29, 관리처분인가 2, no stage given 1"); expect(JSON.parse(c.seen[0]!.body!).filter.realEstateTypes).toEqual(["F01"]);
    expect(await tool(c, "area_listings", { ...box, step: ["관리처분인가"], kinds: ["A01", "A04", "B01"], brief: true })).toMatchObject({ ok: true });   // as the product sends it: the default filled in
    expect(await tool(c, "area_listings", { ...box, step: ["관리처분인가"], kinds: ["A01"] })).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("redevelopment_areas lists the 구역 of a 구 by stage, and a city from all parts of its map", async () => {
    const pin = (n: number, legalDivisionName: string, businessStep: string | undefined, x: number, y: number, min?: number) => ({ redevelopmentAreaNumber: n, name: `구역${n}`, legalDivisionName, businessStep, totalHouseholdNumber: n * 10, coordinates: { xCoordinate: x, yCoordinate: y }, articlePriceByTradeType: min === undefined ? {} : { A1: { dealPrice: { min, median: min, max: min } } } });
    const pins = [pin(1, "부산시 동구 수정동", "조합설립인가", 129.05, 35.13, 145_000_000), pin(2, "부산시 동구 초량동", "관리처분인가", 129.04, 35.12), pin(3, "부산시 남구 우암동", "관리처분인가", 129.07, 35.12), pin(4, "부산시 금정구 부곡동", "", 129.09, 35.23), pin(5, "경상남도 양산시 북부동", "관리처분인가", 129.04, 35.35)];
    const c = await core((r) => url(r).pathname.includes("legalDivisions") ? ok({ totalCount: 1, list: [{ legalDivisionNumber: "2617000000", legalDivisionName: "부산시 동구", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 129.045, yCoordinate: 35.13 } }] }) : ok({ totalCount: pins.length, pins }));
    const gu = await tool(c, "redevelopment_areas", { near: "부산 동구" }), sent = JSON.parse(c.seen.at(-1)!.body!);
    expect(gu, String(gu.error)).toMatchObject({ ok: true, data: { total: 2, by_step: { 조합설립인가: 1, 관리처분인가: 1 }, rows: [{ area: 2, step: "관리처분인가", households: 20, cheapest_sale_won: null }, { area: 1, cheapest_sale_won: 145_000_000 }] } });
    expect(sent).toMatchObject({ precision: 13, filter: { realEstateTypes: ["F01"], tradeTypes: ["A1", "B1", "B2"] } });
    const before = c.seen.length, city = await tool(c, "redevelopment_areas", { near: "부산", step: ["관리처분인가"] });
    expect(city).toMatchObject({ ok: true, data: { total: 2, by_step: { 관리처분인가: 2, 조합설립인가: 1, "not given": 1 } }, note: expect.stringContaining("2 of 4 are at 관리처분인가") });   // 양산 is no part of 부산
    pins.push(pin(6, "부산시 동구 초량동", "이주및철거", 129.045, 35.12)); pins[5]!.name = "구역1"; expect((await tool(c, "redevelopment_areas", { near: "부산 동구", within_m: 5000 })).note).toContain("the site has 1 twice, by name or by the same households, so count each once and go by its later stage: 구역1 (조합설립인가, 이주및철거)"); c.seen.splice(before + 9);
    const parts = c.seen.slice(before).map((r) => JSON.parse(r.body!).boundingBox as { left: number; right: number; top: number; bottom: number });
    expect(parts).toHaveLength(9); for (const b of parts) expect(Math.max((b.top - b.bottom) * 111.32, (b.right - b.left) * 91)).toBeLessThanOrEqual(16.1);
    const sentSoFar = c.seen.length;
    for (const near of ["경기", "경기도", "수도권", "전라남도"]) expect(await tool(c, "redevelopment_areas", { near })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("성남시") });
    expect(c.seen).toHaveLength(sentSoFar);
  });
  it("redevelopment_areas of Seoul names the city's own list, which is newer", async () => {
    const c = await core((r) => url(r).pathname.includes("legalDivisions") ? ok({ totalCount: 1, list: [{ legalDivisionNumber: "1123000000", legalDivisionName: "서울시 동대문구", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 127.05, yCoordinate: 37.58 } }] })
      : ok({ totalCount: 1, pins: [{ redevelopmentAreaNumber: 1, name: "이문4재정비촉진구역", legalDivisionName: "서울시 동대문구 이문동", businessStep: "조합설립인가", coordinates: { xCoordinate: 127.06, yCoordinate: 37.59 } }] }));
    expect((await tool(c, "redevelopment_areas", { near: "동대문구" })).note).toContain("lscrMainIndx.do?scupBsnsSttus.signguCode=11230&pageSize=300");
    expect((await tool(c, "redevelopment_areas", { near: "동대문구", step: ["관리처분인가"] })).note).toContain("signguCode=11230&scupBsnsSttus.bsnsProgrsSttusCode=170&pageSize=300");
  });
  it("redevelopment_areas of 부산 names the city's list, for the 구 where one is asked", async () => {
    const c = await core((r) => url(r).pathname.includes("legalDivisions") ? ok({ totalCount: 1, list: [{ legalDivisionNumber: "2635000000", legalDivisionName: "부산시 해운대구", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 129.16, yCoordinate: 35.16 } }] })
      : ok({ totalCount: 1, pins: [{ redevelopmentAreaNumber: 1, name: "우동제3구역", legalDivisionName: "부산시 해운대구 우동", businessStep: "사업시행인가", coordinates: { xCoordinate: 129.16, yCoordinate: 35.16 } }] }));
    expect((await tool(c, "redevelopment_areas", { near: "해운대구" })).note).toContain("view.do?no=273&sigun_gbn_id=CMCD_0000000000271&pageIndex=1");
    expect((await tool(c, "redevelopment_areas", { near: "해운대구" })).note).not.toContain("NOT ALL of them");
  });
  it("redevelopment_areas of a city without a list of its own says that it is only a part, and where the rest is", async () => {
    const c = await core((r) => url(r).pathname.includes("legalDivisions") ? ok({ totalCount: 1, list: [{ legalDivisionNumber: "2726000000", legalDivisionName: "대구시 수성구", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 128.63, yCoordinate: 35.858 } }] })
      : ok({ totalCount: 1, pins: [{ redevelopmentAreaNumber: 1, name: "수성1지구", legalDivisionName: "대구시 수성구 수성동1가", businessStep: "조합설립인가", coordinates: { xCoordinate: 128.62, yCoordinate: 35.857 } }] }));
    const note = (await tool(c, "redevelopment_areas", { near: "대구 수성구" })).note;
    expect(note).toContain("NOT ALL of them"); expect(note).toContain('kbland_area_complexes({"region": "대구 수성구", "rebuilding": true})');
  });
  it("redevelopment_areas of 인천 names the city's list, for the 구 and the stage asked", async () => {
    const c = await core((r) => url(r).pathname.includes("legalDivisions") ? ok({ totalCount: 1, list: [{ legalDivisionNumber: "2823700000", legalDivisionName: "인천시 부평구", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 126.72, yCoordinate: 37.5 } }] })
      : ok({ totalCount: 1, pins: [{ redevelopmentAreaNumber: 1, name: "산곡제6구역", legalDivisionName: "인천시 부평구 산곡동", businessStep: "관리처분인가", coordinates: { xCoordinate: 126.71, yCoordinate: 37.5 } }] }));
    expect((await tool(c, "redevelopment_areas", { near: "부평구" })).note).toContain("search.do?sigun_gbn_id=CMCD_0000000000157&page=1");
    expect((await tool(c, "redevelopment_areas", { near: "부평구", step: ["착공및분양"] })).note).toContain("sigun_gbn_id=CMCD_0000000000157&busi_proc_step=CMCD_0000000000032&page=1");
  });
  it("redevelopment_areas of a 시 in 경기도 names the province's list, also where Naver has none", async () => {
    const c = await core((r) => url(r).pathname.includes("legalDivisions") ? ok({ totalCount: 1, list: [{ legalDivisionNumber: "4119000000", legalDivisionName: "경기도 부천시", legalDivisionLevelType: "GUN", coordinates: { xCoordinate: 126.78, yCoordinate: 37.5 } }] }) : ok({ totalCount: 0, pins: [] }), { secrets: { "gyeonggi.default.api_key": "fakeGyeonggiKey123456" } });
    expect((await tool(c, "redevelopment_areas", { near: "부천시", step: ["관리처분인가"] })).note).toContain('"service": "GenrlimprvBizpropls", "sigun": "부천시", "rows": 1000, "where": {"BIZ_STEP_NM": "관리처분"}');
  });
  it("redevelopment_areas says so when a part of the city could not be read", async () => {
    let n = 0; const c = await core(() => (++n === 3 ? { ...answer({ message: "slow down" }), status: 429 } : ok({ totalCount: 0, pins: [] })));
    expect(await tool(c, "redevelopment_areas", { near: "서울" })).toMatchObject({ ok: true, note: expect.stringMatching(/"rebuilding": true.*NOT WHOLE: 2 of 9 parts/) });
  });
  it("loan_limit gives the LTV of three buyers and the most in 원, with the ceiling of 수도권", async () => {
    const zones: Record<string, [string, string, number[]]> = { "4146500000": ["OVERHEATED_SPECULATION_ZONE", "투기과열", [0.4, 0.7, 0]], "2818510600": ["METROPOLITAN_REGION", "수도권", [0.7, 0.7, 0]], "2635010500": ["NONE", "기타지역", [0.7, 0.8, 0.6]] };
    const spots: Record<string, [string, string, string]> = { 수지구: ["4146500000", "경기도 용인시 수지구", "GUN"], 송도동: ["2818510600", "인천시 연수구 송도동", "EUP"], 우동: ["2635010500", "부산시 해운대구 우동", "EUP"] };
    const c = await core((r) => { const u = url(r), k = u.searchParams.get("keyword");
      if (u.pathname.endsWith("/ltvInfo")) { const [regulateType, regulateTypeName, l] = zones[u.searchParams.get("legalDivisionNumber")!]!; return ok({ ltv: l[["ZERO_WITHOUT_FIRST_PURCHASE", "ZERO_WITH_FIRST_PURCHASE", "ONE"].indexOf(u.searchParams.get("consumerCategory")!)], regulateType, regulateTypeName }); }
      const s = u.pathname.endsWith("/legalDivisions") ? spots[k!] : undefined; return ok({ totalCount: s ? 1 : 0, list: s ? [{ legalDivisionNumber: s[0], legalDivisionName: s[1], legalDivisionLevelType: s[2], coordinates: { xCoordinate: 127, yCoordinate: 37 } }] : [] }); });
    expect(await tool(c, "loan_limit", { near: "용인시 수지구" })).not.toMatchObject({ error: expect.stringContaining('"용인시 수"') });
    const most = async (near: string, price: number) => { const e = await tool(c, "loan_limit", { near, price }); expect(e.ok, String(e.error)).toBe(true); return Object.values((e.data as { buyers: Record<string, { most_won: number }> }).buyers).map((b) => b.most_won); };
    expect(await most("수지구", 800_000_000)).toEqual([320_000_000, 560_000_000, 0]);
    expect(await most("송도동", 1_145_000_000)).toEqual([600_000_000, 600_000_000, 0]);
    expect(await most("송도동", 1_600_000_000)).toEqual([400_000_000, 400_000_000, 0]);
    expect(await most("우동", 1_110_000_000)).toEqual([777_000_000, 888_000_000, 666_000_000]);   // the site's page: 최대 7억 7,700만원
    expect(await tool(c, "loan_limit", { near: "수지구" })).toMatchObject({ data: { zone: "투기과열지구", buyers: { 무주택: { ltv_pct: 40 } } }, note: expect.stringContaining("토지거래허가구역") });
    expect(await tool(c, "loan_limit", { near: "수지구", price: 80000 })).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("of 상가 and 사무실 it says that the total counts each 중개사's posting; not of 아파트", async () => {
    const c = await core(() => ok({ totalCount: 0, list: [] })), box = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 };
    expect((await tool(c, "area_listings", { ...box, kinds: ["D02"], trade: ["B2"] })).note).toContain('once for every 중개사 that posted them'); expect((await tool(c, "area_listings", { ...box, kinds: ["D01", "D02"], trade: ["B2"] })).note).toContain('"kinds": ["상가", "사무실"]');
    expect((await tool(c, "area_listings", { ...box, kinds: ["A01"], trade: ["B2"] })).note ?? "").not.toContain("posted them");
  });
  it("an area of 토지 and 단독 is that of the land: by 전용면적 no plot of land comes", async () => {
    const c = await core(() => ok({ totalCount: 0, list: [] })), box = { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 };
    const land = await tool(c, "area_listings", { ...box, kinds: ["E03", "C03"], area_min: 330 });
    expect(JSON.parse(c.seen[0]!.body!).filter).toMatchObject({ space: { min: 330 }, filtersExclusiveSpace: false }); expect(land.note).toContain("대지면적");
    await tool(c, "area_listings", { ...box, kinds: ["C02"], area_min: 40 });
    expect(JSON.parse(c.seen[1]!.body!).filter).toMatchObject({ space: { min: 40 }, filtersExclusiveSpace: true });
    expect(await tool(c, "area_listings", { ...box, kinds: ["C02", "C03"], area_min: 40 })).toMatchObject({ ok: false, cause: "bad_request" }); expect(c.seen).toHaveLength(2);
  });
  it("area_listings asks for the 매물 list in the box (not only the count) and pages with the seed", async () => {
    const c = await core(() => ok({ seed: "s-9", lastInfo: [1, 1060.8, "2669022623"], hasNextPage: true, totalCount: 789, list: [{ representativeArticleInfo: { articleNumber: "2668996506" } }] }));
    const env = await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, size: 3 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 789, has_next: true, rows: [{ representativeArticleInfo: { articleNumber: "2668996506" } }] } });
    expect(url(c.seen[0]!).pathname).toBe("/front-api/v1/article/boundedArticles");
    const body = JSON.parse(c.seen[0]!.body!);
    expect(body).toMatchObject({ boundingBox: { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 }, precision: 15, articlePagingRequest: { size: 3, articleSortType: "RANKING_DESC", lastInfo: [] } });
    await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, cursor: (env.data as { cursor: string }).cursor });
    expect(JSON.parse(c.seen[1]!.body!).articlePagingRequest).toMatchObject({ lastInfo: [1, 1060.8, "2669022623"], seed: "s-9" });
    expect(await tool(c, "area_listings", { left: 127.07, right: 127.05, top: 37.51, bottom: 37.49 })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("prices read the complex's type first when none is given, and send cpList[] three times", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/mapComplexSummaryInfo") ? ok({ complexInfo: { type: "A04" } }) : ok([{ cp: "kab" }])));
    const env = await tool(c, "price_now", { complex: 236, pyeong: 1 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ cp: "kab" }] });
    const q = url(c.seen[1]!).searchParams;
    expect(url(c.seen[1]!).pathname).toBe("/front-api/v1/complex/marketPrice/recent");
    expect(q.get("realEstateType")).toBe("A04");
    expect(q.getAll("cpList[]")).toEqual(["kab", "kbstar", "neonet"]);
    await tool(c, "trades", { complex: 236, pyeong: 1, type: "A01", from: "2026-01-01", to: "2026-06-30" });
    const t = url(c.seen[2]!).searchParams;
    expect(Object.fromEntries(t)).toEqual({ complexNumber: "236", pyeongTypeNumber: "1", startDate: "2026-01-01", endDate: "2026-06-30", tradeType: "A1", realEstateType: "A01" });
    const seen = c.seen.length; await tool(c, "trades", { complex: 236, pyeong: 1, type: "A01", from: "2026-02", to: "2026-02" });   // months are their first and last day
    expect(Object.fromEntries(url(c.seen[seen]!).searchParams)).toMatchObject({ startDate: "2026-02-01", endDate: "2026-02-28" });
  });

  it("a size people say (84) is every type of that size, and a number the complex does not have lists what it has", async () => {
    const LIST = [{ number: 7, name: "84A", exclusiveArea: 59.96, householdCount: 746 }, { number: 8, name: "107I", exclusiveArea: 84.94, householdCount: 26 }, { number: 12, name: "108K", exclusiveArea: 84.98, householdCount: 5 }, { number: 11, name: "107A", exclusiveArea: 84.98, householdCount: 731 }];
    const trades: Record<string, unknown[]> = { 12: [{ tradeDate: "2026-12-18", deposit: 1 }], 11: [{ tradeDate: "2026-12-18", deposit: 1 }, { tradeDate: "2026-12-01", deposit: 2 }], 8: [{ tradeDate: "2026-12-10", deposit: 3 }] };
    const c = await core((r) => {
      const u = url(r), p = u.pathname;
      if (p.endsWith("/pyeongList")) return ok(LIST);
      if (p.endsWith("/realPrice/list")) return ok(trades[u.searchParams.get("pyeongTypeNumber")!] ?? []);
      if (p.endsWith("/marketPrice/recent")) return ok(u.searchParams.get("pyeongTypeNumber") === "11" ? [{ cp: "kab" }] : []);
      const types = (JSON.parse(r.body!) as { pyeongTypes: number[] }).pyeongTypes;
      return ok(types.includes(11) ? { totalCount: 2, hasNextPage: false, list: [{ n: 1 }] } : { totalCount: 0, hasNextPage: false, list: [] });
    });
    const t = await tool(c, "trades", { complex: 1, pyeong: 84, trade: "B1", type: "A01" });
    expect(t.data).toEqual([{ tradeDate: "2026-12-18", deposit: 1, exclusiveArea: 84.98 }, { tradeDate: "2026-12-10", deposit: 3, exclusiveArea: 84.94 }, { tradeDate: "2026-12-01", deposit: 2, exclusiveArea: 84.98 }]);
    expect(t.note).toMatch(/전용 84㎡, all of it: 84\.98㎡ \(107A, 108K\); 84\.94㎡ \(107I\)\./);
    const now = await tool(c, "price_now", { complex: 1, pyeong: 84, type: "A01" });
    expect(now).toMatchObject({ ok: true, data: [{ cp: "kab" }], note: expect.stringMatching(/its type 107A.*Not included: 107I \(pyeong 8\), 108K \(pyeong 12\), 31 of 762 households/) });
    expect(await tool(c, "listings", { complex: 1, pyeong: [84] })).toMatchObject({ ok: true, data: { total: 2 }, note: expect.stringContaining("next page") });
    // The size is looked up first: nothing is asked of a type no. 84, which the complex does not have.
    expect(c.requests.some((r) => r.url.searchParams.get("pyeongTypeNumber") === "84" || String(r.body ?? "").includes('"pyeongTypes":[84]'))).toBe(false);
    // One of its types without a trade has none: nothing is put in its place.
    expect(await tool(c, "trades", { complex: 1, pyeong: 7, type: "A01" })).toMatchObject({ ok: true, data: [] });
    expect(await tool(c, "trades", { complex: 1, pyeong: 34, type: "A01" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/전용 59㎡ \(pyeong 7\); 전용 84㎡ \(pyeong 11, 8, 12\).*33~34평: 84/) });
  });

  it("sends one who looks for a 분양권 to the ministry's list of the whole 구", async () => {
    const c = await core(() => ok({ totalCount: 1, hasNextPage: false, list: [{ complexNumber: 170341, complexName: "송도자이풍경채그라노블3단지", type: "B01", legalDivisionName: "인천시 연수구 송도동" }] }), { secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" } });
    expect((await tool(c, "search", { keyword: "송도자이풍경채 그라노블" })).note).toContain('datagokr_home_deals({"region": "인천시 연수구", "home": "presale_right"})');
  });

  it("the site's own failure is the error; not signed in is needs_user", async () => {
    const c = await core(() => answer({ detailCode: "FST_ERR_VALIDATION", message: "" }));
    const env = await tool(c, "listing_stats", { complex: 1 });
    expect(env).toMatchObject({ ok: false });
    expect(env.error).toMatch(/FST_ERR_VALIDATION/);
    const out = await core(() => { throw needsSignIn("https://fin.land.naver.com", "not signed in"); });
    expect(await tool(out, "listing_stats", { complex: 236 })).toMatchObject({ ok: false, cause: "needs_user" });
  });

  it("with_lease: the 보증금 and 월세 each 매물 for sale has now, with the 수익률, best first", async () => {
    const page = (priceInfo: unknown): string => `<html><script>self.__next_f.push([1,${JSON.stringify(JSON.stringify([{ state: { data: { isSuccess: true, result: { priceInfo, detailInfo: {} } } } }]))}])</script></html>`;
    const of: Record<string, unknown> = { 1: { price: 700_000_000, previousDeposit: 0, previousMonthlyRent: 0 }, 2: { price: 650_000_000, previousDeposit: 400_000_000, previousMonthlyRent: 0 }, 3: { price: 2_350_000_000, previousDeposit: 250_000_000, previousMonthlyRent: 9_800_000 } };
    const row = (n: string) => ({ representativeArticleInfo: { articleNumber: n, tradeType: "A1", realEstateType: "D02", priceInfo: { dealPrice: (of[n] as { price: number } | undefined)?.price ?? 1 } } }), box = { left: 126.6, right: 126.65, top: 37.4, bottom: 37.37, kinds: ["D02"] };
    const core4 = (): ReturnType<typeof core> => core((r) => { const n = /^\/articles\/(\d)$/.exec(url(r).pathname)?.[1]; return n === undefined ? ok({ totalCount: 4, hasNextPage: false, list: ["1", "2", "3", "4"].map(row) }) : of[n] === undefined ? answer("<html></html>", "text/html") : answer(page(of[n]), "text/html"); });
    LEASES_SEEN.clear();
    const c = await core4(), env = await tool(c, "area_listings", { ...box, with_lease: true }); expect(env.error).toBeUndefined(); const rows = (env.data as { rows: Array<Record<string, unknown>> }).rows;
    expect(env.error).toBeUndefined(); expect(rows.map((r) => r.no)).toEqual(["3", "2", "1", "4"]);
    expect(rows[0]).toMatchObject({ deposit_now_won: 250_000_000, rent_now_won: 9_800_000, cash_needed_won: 2_100_000_000, yield_percent: 5.6 }); expect(rows[1]).toMatchObject({ deposit_now_won: 400_000_000, cash_needed_won: 250_000_000 }); expect(rows[1]).not.toHaveProperty("yield_percent"); expect(rows[2]).not.toHaveProperty("deposit_now_won");
    expect(env.note).toContain("2 of these 4 say what lease"); expect(env.note).toContain("the pages of 1 could not be read");
    // Asked again within half an hour: only the page that could not be read is opened, and the answer is the same.
    const again = await core4(), same = await tool(again, "area_listings", { ...box, with_lease: true }); expect(same.data).toEqual(env.data); expect(again.seen.map((r) => url(r).pathname).filter((p) => p.startsWith("/articles/"))).toEqual(["/articles/4"]); LEASES_SEEN.clear();
    expect((await tool(await core4(), "area_listings", { ...box, trade: ["B2"], with_lease: true })).error).toContain("for sale");
    of[4] = { price: 129_000_000, previousDeposit: 124_000_000, previousMonthlyRent: 200_000 };
    const near = await tool(await core4(), "area_listings", { ...box, with_lease: true }), last = (near.data as { rows: Array<Record<string, unknown>> }).rows; expect(last.map((r) => r.no)).toEqual(["3", "4", "2", "1"]); expect(last[1]).toMatchObject({ yield_percent: 48, deposit_near_price: true }); expect(near.note).toContain("no good yields"); expect(env.note).not.toContain("no good yields"); delete of[4];
    const flats = await core4(), told = await tool(flats, "area_listings", { near: "노원구", kinds: ["A01"], with_lease: true }); expect(told).toMatchObject({ ok: false, next_steps: [expect.stringContaining('kbland_area_complexes({"region": "노원구", "sort": "gap"'), expect.stringContaining("with_lease"), expect.stringContaining("토지거래허가구역")] }); expect(flats.seen).toHaveLength(0);
    expect((await tool(await core4(), "article", { article: "3" })).data).toMatchObject({ in_words: { lease_now: expect.stringMatching(/^기보증금 2억 5,000만원, 월세 980만원: 21억원 beside the deposit buys it, 5\.6% a year/) } });
  });
  it("the 프리미엄 of a 분양권 is said beside its price, and where it is when the list has none", async () => {
    const right = (articleNumber: string, more = {}) => ({ representativeArticleInfo: { articleNumber, tradeType: "A1", realEstateType: "B01", priceInfo: { dealPrice: 1_219_050_000 } }, ...more }), sums = (minPrice: number, maxPrice: number) => ({ duplicatedArticleInfo: { representativePriceInfo: { premiumPrice: { minPrice, maxPrice } }, realtorCount: 2 } });
    const c = await core(() => ok({ totalCount: 3, hasNextPage: false, list: [right("1", sums(825_000_000, 855_000_000)), right("2", sums(270_000_000, 270_000_000)), right("3")] }));
    const env = await tool(c, "listings", { complex: 1, brief: true }), said = (env.data as { rows: Array<{ representativeArticleInfo: { price_read: string } }> }).rows.map((r) => r.representativeArticleInfo.price_read);
    expect(said).toEqual(["매매 12억 1,905만원 (프리미엄 8억 2,500만원 ~ 8억 5,500만원)", "매매 12억 1,905만원 (프리미엄 2억 7,000만원)", "매매 12억 1,905만원"]);
    expect(env.note).toContain("the 프리미엄 of 1 of the 3 분양권 is not in the site's list");
    const html = `<html><script>self.__next_f.push([1,${JSON.stringify(JSON.stringify([{ state: { data: { isSuccess: true, result: { priceInfo: { price: 1_219_050_000, presalePrice: 391_750_000, premium: 825_000_000, optionPrice: 2_300_000 }, detailInfo: { articleDetailInfo: { articleNumber: "1" } } } } } }]))}])</script></html>`;
    const one = await tool(await core((r) => (url(r).pathname.startsWith("/articles/") ? answer(html, "text/html") : ok({}))), "article", { article: "1" });
    const shop = async (right: number) => { const page = `<html><script>self.__next_f.push([1,${JSON.stringify(JSON.stringify([{ state: { data: { isSuccess: true, result: { priceInfo: { tradeType: "B2", right }, detailInfo: { articleDetailInfo: { articleNumber: "1" } } } } } }]))}])</script></html>`;
      const c = await core((r) => (url(r).pathname.startsWith("/articles/") ? answer(page, "text/html") : ok({}))), env = await tool(c, "article", { article: "1" });
      expect(c.seen.map((r) => url(r).pathname).some((p) => p.endsWith("/tax"))).toBe(false);   // a 월세 has none
      return (env.data as { in_words: { key_money: string } }).in_words.key_money; };
    expect(await shop(50_000_000)).toBe("권리금 5,000만원"); expect(await shop(0)).toContain("does not mean there is none");
    expect(one.data).toMatchObject({ in_words: { premium: "프리미엄 8억 2,500만원 over the 분양가 of 3억 9,175만원, options 230만원" } });
  });
  it("article says where the 매물 is, and what the 건축물대장 has of a 단독 or 상가", async () => {
    const html = (key: unknown, address: unknown, realEstateType: string, detail: unknown = {}) => `<html><script>self.__next_f.push([1,${JSON.stringify(JSON.stringify([{ state: { data: { isSuccess: true, result: { key, type: { realEstateType, tradeType: "A1" }, address } } } }, { state: { data: { isSuccess: true, result: { priceInfo: { tradeType: "A1", price: 1 }, detailInfo: detail } } } }]))}])</script></html>`;
    const ledger = { roadNameAddress: "서울특별시 강서구 곰달래로18길 15-3 (화곡동)", buildingUse: "공동주택", structure: "철근콘크리트구조", useApprovalDate: "20140519", householdNumber: 24, familyNumber: 0, hoNumber: 12, elevatorCount: 1, buildingRatioInfo: { floorAreaRatio: 413.98, buildingCoverageRatio: 55.31 }, parkingInfo: { totalParkingCount: 12 }, specialPurposeInfo: { area: { purpose: "도시지역" }, zone: { purpose: "제1종지구단위계획구역" } } };
    const run = async (page: string, building: unknown = ledger, args = {}) => { const c = await core((r) => (url(r).pathname.startsWith("/articles/") ? answer(page, "text/html") : ok(url(r).pathname.endsWith("/buildingRegistration") ? building : {}))); return { c, env: await tool(c, "article", { article: "1", ...args }) }; };
    const house = await run(html({ pnu: "1150010300109240010" }, { legalDivisionNumber: "1150010300", jibun: "924-10" }, "C03", { articleDetailInfo: { isIllegalBuilding: true } }));
    expect(house.env.data).toMatchObject({ where: { pnu: "1150010300109240010", jibun: "924-10" }, building: { buildingUse: "공동주택" }, in_words: { illegal_building: expect.stringContaining("위반건축물"),
      building: "서울특별시 강서구 곰달래로18길 15-3 (화곡동), 공동주택, 철근콘크리트구조, 사용승인 2014-05-19, 24세대, 12호, 용적률 413.98%, 건폐율 55.31%, 주차 12대, 승강기 1대, 도시지역, 제1종지구단위계획구역" } });
    expect(url(house.c.seen.at(-1)!).searchParams.get("realEstateType")).toBe("C03");
    const quick = await run(html({ pnu: "1150010300109240010" }, { jibun: "924-10" }, "C03"), ledger, { costs: false }); expect(quick.c.seen).toHaveLength(2); expect(quick.env.data).toHaveProperty("building"); expect(quick.env.data).not.toHaveProperty("tax");
    const shop = await run(html({ pnu: "1150010300111760000" }, { legalDivisionNumber: "1150010300" }, "D02", { articleDetailInfo: { isIllegalBuilding: false } }), {});
    expect(shop.env.note).toContain("did not write the 지번"); expect(shop.env.data).not.toHaveProperty("building"); expect((shop.env.data as { in_words: { illegal_building: string } }).in_words.illegal_building).toContain("does not mark it");
    const villa = await run(html({ complexNumber: 475022, pyeongTypeNumber: 1, buildingNumber: 9 }, { jibun: "367-50" }, "A06"));
    expect(villa.env.data).toMatchObject({ where: { complex: 475022, pyeong: 1, trades: 'naverland_villa({"complex": 475022})', jibun: "367-50" } }); expect(villa.c.seen.some((r) => r.url.includes("buildingRegistration"))).toBe(false);
    expect((await run(html({ pnu: "4157025624106770002" }, { li: "구래리" }, "E03"))).c.seen.some((r) => r.url.includes("buildingRegistration"))).toBe(false);
  });
  it("article reads the 매물 from the page's React Query state and adds fees and tax", async () => {
    const state = JSON.stringify([{ queryKey: ["x"] }, { state: { data: { isSuccess: true, result: { priceInfo: { price: 3100000000 }, detailInfo: { articleDetailInfo: { articleNumber: "2668726280", articleDescription: "남향 {수리}" }, movingInInfo: { movingInType: "MV001", movingInNegotiation: true }, spaceInfo: { direction: "ES", directionStandard: "거실 기준" }, sizeInfo: { landSpace: 298 }, facilityInfo: { heatingAndCoolingSystemType: "HT001", heatingEnergyType: "HF001" }, verificationInfo: { verificationType: "S_VR" } } } } } }]);
    const html = `<html><script>self.__next_f.push([1,${JSON.stringify(state)}])</script></html>`;
    expect(articleFromPage(html)).toMatchObject({ priceInfo: { price: 3100000000 }, detailInfo: { articleDetailInfo: { articleDescription: "남향 {수리}" } } });
    const c = await core((r) => (url(r).pathname.startsWith("/articles/") ? answer(html, "text/html") : ok({ fee: 1 })));
    const env = await tool(c, "article", { article: "2668726280" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { priceInfo: { price: 3100000000 }, agent_fee: { fee: 1 }, tax: { fee: 1 } } });
    expect((env.data as { in_words: { loan: string } }).in_words.loan).toContain("not said");   // loan 0 of one that says nothing was told as 융자 없음
    // The page's words for its codes: nobody could tell MV001.
    expect(env.data).toMatchObject({ in_words: { size: "대지 298㎡ (90평)", move_in: "즉시입주, 협의 가능", direction: "남동향 (거실 기준)", heating: "개별난방, 도시가스", checked: "현장확인" } });
    expect(env.note).toContain("as the only one of the household"); expect(env.note).toContain("8%");   // 3% was told to one who has a home in 서울 already
    const before = c.seen.length, alone = await tool(c, "article", { article: "2668726281", costs: false });
    expect(c.seen.length - before).toBe(1); expect(alone.data).not.toHaveProperty("tax"); expect(alone.data).toHaveProperty("in_words"); expect(alone.note ?? "").not.toContain("household");
    expect(await tool(c, "article", { article: "../x" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("more 매물 than the site gives at once come page after page, and a page that fails leaves the others and where to go on", async () => {
    let fail = false;
    const c = await core((r) => {
      const b = JSON.parse(r.body!) as { size: number; lastInfo: number[] }, at = b.lastInfo[0] ?? 0;
      if (fail && at >= 30) return answer({ isSuccess: false, detailCode: "X", message: "no" });
      return ok({ seed: "s", lastInfo: [at + b.size], hasNextPage: at + b.size < 70, totalCount: 70, list: Array.from({ length: Math.min(b.size, 70 - at) }, (_, i) => ({ n: at + i })) });
    });
    const n = (e: object) => ((e as { data?: unknown }).data as { rows: { n: number }[] }).rows.map((r) => r.n);
    const fifty = await tool(c, "listings", { complex: 1, size: 50 });
    expect([n(fifty).length, new Set(n(fifty)).size, c.seen.map((r) => (JSON.parse(r.body!) as { size: number }).size)]).toEqual([50, 50, [30, 20]]);
    expect(fifty.data).toMatchObject({ total: 70, has_next: true, cursor: JSON.stringify({ lastInfo: [50], seed: "s" }) });
    const all = await tool(c, "listings", { complex: 2, size: 120 });
    expect(n(all)).toHaveLength(70); expect(all.data).toMatchObject({ has_next: false, cursor: null });
    fail = true;
    const part = await tool(c, "listings", { complex: 3, size: 60 });
    expect(part).toMatchObject({ ok: true, note: expect.stringContaining("only 30 of the 60"), data: { cursor: JSON.stringify({ lastInfo: [30], seed: "s" }) } });
  });

  it("brief leaves out the copies other 중개사 posted, not how many there are; the whole answer says when they fill it", async () => {
    const photos = Array.from({ length: 14 }, (_, i) => ({ imagePath: `https://img.example/${i}${"p".repeat(120)}` })), one = { articleNumber: "1", priceInfo: { dealPrice: 5 }, articleMedia: { imageCount: 14, photos }, articleMediaDto: { imageCount: 14, photos } };
    const c = await core(() => ok({ hasNextPage: false, totalCount: 1, list: [{ representativeArticleInfo: one, duplicatedArticleInfo: { realtorCount: 9, representativePriceInfo: { dealPrice: { min: 4 } }, articleInfoList: Array(9).fill(one) } }, { representativeArticleInfo: { articleNumber: "2" } }] }));
    const brief = await tool(c, "listings", { complex: 1, brief: true });
    expect((brief.data as { rows: unknown }).rows).toEqual([
      { representativeArticleInfo: { articleNumber: "1", priceInfo: { dealPrice: 5 }, imageCount: 14 }, duplicatedArticleInfo: { realtorCount: 9, representativePriceInfo: { dealPrice: { min: 4 } } } },
      { representativeArticleInfo: { articleNumber: "2" } }]);
    expect(brief.note).toBeUndefined();
    const whole = await tool(c, "listings", { complex: 1 });
    expect((whole.data as { rows: { duplicatedArticleInfo?: { articleInfoList: unknown[] } }[] }).rows[0]!.duplicatedArticleInfo!.articleInfoList).toHaveLength(9);
    expect(whole.note).toContain("brief: true");
    expect((await tool(c, "listings", { complex: 1, brief: true, sort: "PRICE_ASC" })).note).toMatch(/lowest price any 중개사 posted.*minPrice/);
    expect((await tool(c, "listings", { complex: 1, brief: true, sort: "SPACE_DESC" })).note).toContain("goes by the 공급면적");
  });

  it("시세 of many years are asked for five at a time and come together, as rows when asked for", async () => {
    const c = await core((r) => { const d = url(r).searchParams.get("startDate")!; return ok([{ cp: "kab", dealPrices: { [d]: 100 }, dealPriceRanges: { [d]: { ceiling: 110, floor: 90 } } }, ...(d > "2020" ? [{ cp: "kbstar", dealPrices: { [d]: 105 } }] : [])]); });
    const q = { complex: 1, pyeong: 2, type: "A01", from: "2015-01-01", to: "2026-12-28" };
    const env = await tool(c, "prices", q);
    expect(c.seen.map((r) => [url(r).searchParams.get("startDate"), url(r).searchParams.get("endDate")])).toEqual([["2015-01-01", "2019-12-31"], ["2020-01-01", "2024-12-31"], ["2025-01-01", "2026-12-28"]]);
    expect(env.data).toMatchObject([{ cp: "kab", dealPrices: { "2015-01-01": 100, "2020-01-01": 100, "2025-01-01": 100 } }, { cp: "kbstar", dealPrices: { "2020-01-01": 105, "2025-01-01": 105 } }]);
    expect(env.params).toMatchObject({ startDate: "2015-01-01", endDate: "2026-12-28" });   // the whole time, not its last part
    const rows = (await tool(c, "prices", { ...q, by_date: true })).data as unknown[];
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual({ date: "2015-01-01", cp: "kab", deal: 100, deal_low: 90, deal_high: 110, deposit: null, deposit_low: null, deposit_high: null, rate_low: null, rate_high: null });
    const yearly = await tool(c, "prices", { ...q, each: "year" });
    expect((yearly.data as Array<{ date: string; cp: string }>).map((r) => `${r.date} ${r.cp}`)).toEqual(["2015-01-01 kab", "2020-01-01 kab", "2020-01-01 kbstar", "2025-01-01 kab", "2025-01-01 kbstar"]);
    expect(yearly.note).toContain("not an average");
    expect(await tool(c, "prices", { ...q, from: "2027-01-01" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a redevelopment area's 매물 are asked for 30 at most, and the next page with the cursor", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/articleList") ? ok({ seed: "s", lastInfo: [3], hasNextPage: true, totalCount: 48, list: [{ n: 1 }] }) : ok({ name: "A" })));
    expect(await tool(c, "redevelopment", { area: 1, size: 31 })).toMatchObject({ ok: false, cause: "bad_request" });
    const first = await tool(c, "redevelopment", { area: 1 }), l = (first.data as { listings: { cursor: string } }).listings;
    expect(l).toMatchObject({ totalCount: 48, list: [{ n: 1 }] });
    await tool(c, "redevelopment", { area: 1, cursor: l.cursor });
    expect(JSON.parse(c.seen.at(-1)!.body!)).toMatchObject({ size: 30, lastInfo: [3], seed: "s" });
  });

  it("a number with nothing behind it is told as that, not as a changed site; a 매물 taken down without its page", async () => {
    const c = await core((r) => (r.method === "GET" && url(r).pathname.startsWith("/articles/") ? answer(`<html>${"x".repeat(9000)}</html>`, "text/html") : answer({ isSuccess: true, detailCode: "success", message: "" })));
    const none = await tool(c, "complex", { complex: 999 });
    expect(none).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/nothing under .*999/) });
    const gone = await tool(c, "article", { article: "111" });
    expect(gone).toMatchObject({ ok: false, error: expect.stringContaining("taken down") }); expect(gone).not.toHaveProperty("data");
  });

  it("no trades is only said of an answer: a list of sizes that failed is the failure", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/pyeongList") ? { ...answer({}), status: 429 } : ok([])));
    expect(await tool(c, "trades", { complex: 1, pyeong: 84, type: "A01" })).toMatchObject({ ok: false });
  });

  it("a number that is a type's and a size's too is the size, in the 매물 too", async () => {
    const LIST = [{ number: 59, name: "150B", exclusiveArea: 130.1, householdCount: 5 }, { number: 3, name: "80A", exclusiveArea: 59.9, householdCount: 900 }];
    const c = await core((r) => (url(r).pathname.endsWith("/pyeongList") ? ok(LIST) : ok([{ tradeDate: "2026-12-01" }])));
    expect((await tool(c, "trades", { complex: 1, pyeong: 59, type: "A01" })).note).toContain("59 was taken as 전용 59㎡, all of it: 59.9㎡ (80A)");
    expect(c.seen.filter((r) => url(r).pathname.endsWith("/realPrice/list")).map((r) => url(r).searchParams.get("pyeongTypeNumber"))).toEqual(["3"]);
    await tool(c, "listings", { complex: 1, pyeong: [59] }); expect(JSON.parse(c.seen.at(-1)!.body!)).toMatchObject({ pyeongTypes: [3] });
    expect((await tool(c, "trades", { complex: 1, pyeong: 3, type: "A01" })).note).toBeUndefined();
  });

  it("price_now with no 시세 at all says that it is none, not 0, and where prices are", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/pyeongList") ? ok([{ number: 5, name: "116A", exclusiveArea: 84.96, householdCount: 142 }]) : ok([])));
    expect(await tool(c, "price_now", { complex: 1, pyeong: 84, type: "A01" })).toMatchObject({ ok: true, data: [], note: expect.stringMatching(/its type 116A.*Naver shows no 시세.*naverland_trades/) });
  });

  it("a number that is only a type's, with sizes close to it, says so, with an answer or an empty one", async () => {
    const LIST = [{ number: 84, name: "184G-1", exclusiveArea: 120.99, householdCount: 5 }, { number: 3, name: "121B", exclusiveArea: 83.01, householdCount: 56 }];
    for (const rows of [[], [{ tradeDate: "2026-12-01" }]]) {
      const c = await core((r) => (url(r).pathname.endsWith("/pyeongList") ? ok(LIST) : ok(rows)));
      for (const name of ["trades", "price_now"]) expect((await tool(c, name, { complex: 1, pyeong: 84, type: "A01" })).note, name).toMatch(/type of that number: 184G-1, 전용 120\.99㎡.*pyeong 3 \(121B, 전용 83\.01㎡\)/);
    }
  });

  it("the days are Korea's: at 8 in the morning there, today is not yesterday", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T23:00:00Z") });
    try {
      const c = await core(() => ok([{ tradeDate: "x" }]));
      await tool(c, "trades", { complex: 1, pyeong: 3, type: "A01" });
      expect(Object.fromEntries(url(c.seen[0]!).searchParams)).toMatchObject({ startDate: "2025-12-29", endDate: "2026-12-29" });
    } finally { vi.useRealTimers(); }
  });
});

describe("시세 of each month", () => {
  it("keeps the last row of each month and source", async () => {
    const c = await core(() => ok([{ cp: "kab", dealPrices: { "2026-01-05": 1, "2026-01-26": 2, "2026-02-02": 3 } }, { cp: "kbstar", dealPrices: { "2026-01-26": 9 } }]));
    const env = await tool(c, "prices", { complex: 1, pyeong: 3, type: "A01", from: "2026-01-01", to: "2026-02-28", each: "month" });
    expect((env.data as Array<{ date: string; cp: string; deal: number }>).map((r) => [r.date, r.cp, r.deal])).toEqual([["2026-01-26", "kab", 2], ["2026-01-26", "kbstar", 9], ["2026-02-02", "kab", 3]]);
  });
});

describe("재개발 구역", () => {
  it("says when one name stands under two numbers, and when a number is none", async () => {
    const area = (n: number, name: string) => ({ redevelopmentAreaNumber: n, name });
    const two = await core(() => ok({ totalCount: 3, list: [area(11, "가구역"), area(12, "가구역"), area(13, "나구역")] }));
    const note = (await tool(two, "search", { keyword: "가", kind: "redevelopmentAreas" })).note as string;
    expect(note).toContain("가구역 is listed under 2 numbers (11, 12)"); expect(note).not.toContain("나구역");
    const none = await core(() => ok({}));
    expect(await tool(none, "redevelopment", { area: 1 })).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe("매물 near a place", () => {
  it("a 신도시 is the middle of the complexes named so, not the first of them; 분당신도시 is 분당구", async () => {
    const at = (complexName: string, yCoordinate: number, xCoordinate: number) => ({ complexName, legalDivisionName: "경기도 화성시 동탄구", coordinates: { xCoordinate, yCoordinate } });
    const list = [at("동탄2신도시하우스디더레이크", 37.174, 127.104), at("동탄2신도시베라체", 37.191, 127.124), at("동탄2신도시호반", 37.157, 127.112), at("동탄2신도시로얄듀크", 37.216, 127.105), at("동탄2신도시퍼스티지", 37.199, 127.092)];
    const gu = { legalDivisionName: "경기도 성남시 분당구", coordinates: { xCoordinate: 127.119, yCoordinate: 37.383 } };
    const c = await core((r) => { const u = url(r), k = u.searchParams.get("keyword") ?? ""; return u.pathname.includes("/autocomplete/") ? ok({ totalCount: 1, list: u.pathname.endsWith("/complexes") && k.includes("동탄") ? list : u.pathname.endsWith("/legalDivisions") && k.includes("분당") ? [gu] : [] }) : ok({ totalCount: 0, list: [] }); });
    const env = await tool(c, "area_listings", { near: "동탄2신도시" });
    expect(env.note, String(env.error)).toContain("the middle of the complexes named so");
    const box = JSON.parse(c.seen.at(-1)!.body!).boundingBox as Record<string, number>;
    expect((box.top! + box.bottom!) / 2).toBeCloseTo(37.191, 2); expect((box.top! - box.bottom!) * 111).toBeGreaterThan(5);
    expect((await tool(c, "area_listings", { near: "분당신도시" })).note).toContain("경기도 성남시 분당구");
    for (const near of ["분당 신시가지", "분당지구", "분당국제도시", "분당국제신도시"]) expect((await tool(c, "area_listings", { near })).note, near).toContain("경기도 성남시 분당구");
  });
  const station = { stationName: "강남역", coordinates: { xCoordinate: 127.027619, yCoordinate: 37.497952 } };
  it("finds the place by name and sends the conditions as the map does", async () => {
    const c = await core((r) => (url(r).pathname.includes("/autocomplete/subwayStations") ? ok({ totalCount: 1, list: [station] }) : ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 1, list: [{ representativeArticleInfo: { articleNumber: "1" } }] })));
    const env = await tool(c, "area_listings", { near: "강남역 근처", kinds: ["A02"], trade: ["B2"], deposit_max: 10_000_000, rent_max: 1_000_000, area_min: 20, walk_max: 5 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 1 } }); expect(env.note).toContain("of 강남역");
    const body = JSON.parse(c.seen.at(-1)!.body!);
    expect(body.filter).toMatchObject({ tradeTypes: ["B2"], realEstateTypes: ["A02"], warrantyPrice: { max: 10_000_000 }, rentPrice: { max: 1_000_000 }, space: { min: 20 }, filtersExclusiveSpace: true, walkingMinuteToSubwayStation: { max: 5 } });
    expect(body.filter.dealPrice).toBeUndefined();
    const b = body.boundingBox; expect((b.top - b.bottom) * 111_320).toBeCloseTo(1600, 0); expect((b.right + b.left) / 2).toBeCloseTo(127.027619, 6);
  });
  it("a station with its region before it: 마포구 공덕역, and 부산 시청역 is not the one in Seoul", async () => {
    const at = (x: number, y: number) => ({ coordinates: { xCoordinate: x, yCoordinate: y } });
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"), kind = u.pathname.split("/").at(-1);
      if (!u.pathname.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      const list = kind === "subwayStations" ? (q === "공덕역" ? [{ stationName: "공덕역", ...at(126.9515, 37.5446) }] : q === "시청역" ? [{ stationName: "시청역", ...at(126.9753, 37.5635) }, { stationName: "시청역", ...at(127.3867, 36.3517) }, { stationName: "시청역", ...at(129.0767, 35.1798) }] : q === "부산역" ? [{ stationName: "부산역", ...at(129.0393, 35.1145) }] : q === "해운대역" ? [{ stationName: "해운대역", ...at(129.1588, 35.1636) }] : [])
        : kind === "legalDivisions" ? (q === "마포구" ? [{ legalDivisionName: "서울시 마포구", ...at(126.9084, 37.5663) }] : q === "부산" ? [{ legalDivisionName: "부산시 중구", ...at(129.0323, 35.1062) }] : q === "강릉시" ? [{ legalDivisionName: "강원도 강릉시", ...at(128.876, 37.7519) }] : [])
          : kind === "complexes" && q?.startsWith("부산 ") === true ? [{ complexName: "시청역푸르지오", legalDivisionName: "부산시", ...at(129, 35) }] : [];
      return ok({ totalCount: list.length, list }); });
    const box = () => JSON.parse(c.seen.at(-1)!.body!).boundingBox as { left: number; right: number };
    expect((await tool(c, "area_listings", { near: "마포구 공덕역" })).note).toContain("of 공덕역");
    expect((await tool(c, "area_listings", { near: "부산 시청역" })).note).toContain("of 시청역"); expect((box().left + box().right) / 2).toBeCloseTo(129.0767, 3);
    expect((await tool(c, "area_listings", { near: "부산 해운대역" })).note).toContain("of 해운대역");
    const bare = await tool(c, "area_listings", { near: "시청역" }); expect(bare.note).toContain("2 more stations named 시청역"); expect((box().left + box().right) / 2).toBeCloseTo(126.9753, 3);
    expect(await tool(c, "area_listings", { near: "강릉시 시청역" })).toMatchObject({ ok: false });
  });
  it("tells the district of a station, the city another of its name is in, and takes the city after the name too", async () => {
    const at = (x: number, y: number) => ({ coordinates: { xCoordinate: x, yCoordinate: y } });
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"), kind = u.pathname.split("/").at(-1);
      if (kind === "searchByCoordinate") return ok(u.searchParams.get("longitude") === "126.886205" ? { legalDivisionName: "서울시 영등포구 양평동3가", cityFullName: "서울특별시" } : { legalDivisionName: "경기도 김포시 마산동", cityFullName: "경기도" });
      if (!u.pathname.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      const list = kind === "subwayStations" ? (q === "양평역" ? [{ stationName: "양평역", ...at(126.886205, 37.52562) }] : q === "마산역" ? [{ stationName: "마산역", ...at(126.644507, 37.640814) }] : [])
        : kind === "legalDivisions" ? (q === "김포" ? [{ legalDivisionName: "경기도 김포시", ...at(126.7156, 37.6152) }] : q === "양평군" ? [{ legalDivisionName: "경기도 양평군", legalDivisionNumber: "4183000000", legalDivisionLevelType: "GUN", ...at(127.4876, 37.4917) }] : [])
          : kind === "elementarySchool" && q === "마산역 김포" ? [{ schoolName: "김포금빛초등학교", ...at(126.67, 37.64) }] : [];
      return ok({ totalCount: list.length, list }); });
    const seoul = String((await tool(c, "area_listings", { near: "양평역" })).note);
    expect(seoul).toContain("of 양평역 (서울시 영등포구 양평동3가)"); expect(seoul).toContain('near: "양평군 양평역"');
    // The one the site has is 53 km away, in another city.
    expect(String((await tool(c, "area_listings", { near: "양평군 양평역" })).note)).not.toContain("영등포구");
    const gimpo = String((await tool(c, "area_listings", { near: "마산역 김포" })).note);
    expect(gimpo).toContain("of 마산역 (경기도 김포시 마산동)"); expect(gimpo).not.toContain("금빛초");
  });
  it("a 구 that was divided is answered with those of today, no 구 is a complex with the word in its name, and a 동 of many cities says how many", async () => {
    const at = (x: number) => ({ coordinates: { xCoordinate: x, yCoordinate: 37.5 } });
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"), kind = u.pathname.split("/").at(-1);
      if (kind === "legalDivisions" && q === "중동") return ok({ hasNextPage: true, totalCount: 16, list: ["서울시 마포구 중동", "전남광주시 목포시 중동1가", "전남광주시 광양시 중동", "부산시 해운대구 중동"].map((legalDivisionName, i) => ({ legalDivisionName, ...at(126.9 + i) })) });
      return ok(kind === "complexes" ? { totalCount: 1, list: [{ complexName: "서구스토리움", legalDivisionName: "인천시 서해구 석남동", ...at(126.6) }] } : { totalCount: 0, list: [] }); });
    const divided = await tool(c, "area_listings", { near: "인천 서구" });
    expect(divided).toMatchObject({ ok: false, error: expect.stringContaining("인천광역시 서해구 and 인천광역시 검단구 took its place"), next_steps: [expect.stringContaining('near: "인천광역시 서해구", then "인천광역시 검단구"')] });
    expect(c.seen).toHaveLength(0);
    expect(await tool(c, "area_listings", { near: "없는서구" })).toMatchObject({ ok: false });
    expect((await tool(c, "area_listings", { near: "중동" })).note).toMatch(/other places of this name: 전남광주시 광양시 중동, 부산시 해운대구 중동, more of the 16 places with 중동 in their name/);
  });
  it("코엑스 is not the complex 코엑스파크서울역: nothing is looked up, and the way to its coordinates is told", async () => {
    const c = await core((r) => ok(url(r).pathname.endsWith("complexes") ? { totalCount: 1, list: [{ complexName: "코엑스파크서울역(54-4,도시형)", legalDivisionName: "서울시 중구 만리동1가", coordinates: { xCoordinate: 126.96, yCoordinate: 37.55 } }] } : { totalCount: 0, list: [] }));
    const env = await tool(c, "area_listings", { near: "코엑스" });
    expect(env).toMatchObject({ ok: false, error: expect.stringContaining("코엑스파크서울역"), next_steps: expect.arrayContaining([expect.stringContaining('kakao_places({"query": "코엑스"})')]) });
    expect((await tool(c, "area_listings", { near: "코엑스파크서울역" })).note).toContain("of 코엑스파크서울역");
    // With a Kakao key the place itself is looked up there.
    const k = await core(() => ok({ totalCount: 0, list: [] }), { secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: () => ({ status: 200, json: { documents: [{ place_name: "코엑스", address_name: "서울 강남구 삼성동 159", y: "37.5118", x: "127.0591" }] } }) });
    expect((await tool(k, "area_listings", { near: "코엑스" })).note).toContain("of 코엑스 (서울 강남구 삼성동 159, by Kakao Map)");
  });
  it("광주 북구 is found as 전남광주시 북구, not as a complex near it", async () => {
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"); if (!u.pathname.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      return ok(u.pathname.endsWith("legalDivisions") && q === "북구" ? { totalCount: 2, list: ["부산시 북구", "전남광주시 북구"].map((legalDivisionName, i) => ({ legalDivisionName, coordinates: { xCoordinate: 127 + i, yCoordinate: 35 } })) } : u.pathname.endsWith("complexes") ? { totalCount: 1, list: [{ complexName: "운암", coordinates: { xCoordinate: 126, yCoordinate: 35 } }] } : { totalCount: 0, list: [] }); });
    expect((await tool(c, "area_listings", { near: "광주 북구" })).note).toContain("of 전남광주시 북구");
  });
  it("일산동 is the 동 of that name, not 일산동구 that comes first; 일산 후곡마을 is found without the town before it", async () => {
    const at = { coordinates: { xCoordinate: 126.7, yCoordinate: 37.6 } }, pages = [["경기도 고양시 일산동구", "울산시 동구 일산동"], ["경기도 고양시 일산동구 식사동"], ["경기도 고양시 일산서구 일산동"]];
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"), p = u.pathname; if (!p.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      if (p.endsWith("legalDivisions") && q === "일산동") return ok({ totalCount: 6, list: (pages[Number(u.searchParams.get("page"))] ?? []).map((legalDivisionName) => ({ legalDivisionName, ...at })) });
      if (p.endsWith("legalDivisions") && q!.endsWith("강동구")) return ok({ totalCount: 1, list: [{ legalDivisionName: "서울시 강동구", ...at }] });
      const list = p.endsWith("complexes") && q === "후곡마을" ? [["후곡마을뜨란채4단지", "경기도 파주시 금촌동"], ["후곡9단지LG롯데", "경기도 고양시 일산서구 일산동"]].map(([complexName, legalDivisionName]) => ({ complexName, legalDivisionName, ...at })) : [];
      return ok({ totalCount: list.length, list }); });
    const note = (await tool(c, "area_listings", { near: "일산동" })).note; expect(note).toContain("of 경기도 고양시 일산서구 일산동"); expect(note).toContain("경기도 고양시 일산동구");
    expect((await tool(c, "area_listings", { near: "일산 후곡마을" })).note).toContain("of 후곡9단지LG롯데");
    expect((await tool(c, "area_listings", { near: "강동" })).note).toContain("of 서울시 강동구");
    expect(await tool(c, "area_listings", { near: "부산 후곡마을" })).toMatchObject({ ok: false });
  });
  it("평택 고덕 is the 동 of that name, not a complex with it in its name; 대치 은마 stays the complex", async () => {
    const at = { coordinates: { xCoordinate: 127, yCoordinate: 37 } }, c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"), p = u.pathname; if (!p.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      const list = p.endsWith("legalDivisions") && q === "고덕" ? ["서울시 강동구 고덕동", "경기도 평택시 고덕동", "경기도 평택시 고덕면"].map((legalDivisionName) => ({ legalDivisionName, ...at })) : p.endsWith("complexes") ? [{ complexName: q!.includes("은마") ? "은마" : "고덕국제신도시파라곤", legalDivisionName: "어느 동", ...at }] : [];
      return ok({ totalCount: list.length, list }); });
    const note = (await tool(c, "area_listings", { near: "평택 고덕" })).note; expect(note).toContain("of 경기도 평택시 고덕동"); expect(note).toContain("경기도 평택시 고덕면");
    expect((await tool(c, "area_listings", { near: "대치 은마" })).note).toContain("of 은마");
  });
  it("refuses 만원 for 원, no place at all, and a name nothing has", async () => {
    const c = await core(() => ok({ totalCount: 0, list: [] }));
    expect(await tool(c, "area_listings", { near: "강남역", deposit_max: 1000 })).toMatchObject({ ok: false, cause: "bad_request" });
    expect((await tool(c, "area_listings", { near: "강남역", trade: ["B1"], deposit_max: 30_000 })).error).toContain("give 300000000");
    expect((await tool(c, "area_listings", { near: "강남역", trade: ["A1"], deposit_max: 300_000_000 })).error).toContain("deposit_max says nothing of 매매");
    const turned = await tool(c, "area_listings", { near: "강남역", price_min: 900_000_000, price_max: 500_000_000 }); expect(turned.error).toContain("is more than price_max");
    expect(await tool(c, "area_listings", {})).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.seen).toHaveLength(0);
    expect(await tool(c, "area_listings", { near: "없는곳" })).toMatchObject({ ok: false, cause: "bad_request" }); expect(c.seen).toHaveLength(4);
  });
});

it("a search for a station's complexes points to the 매물 around it, one complex's name does not", async () => {
  const c = await core(() => ok({ totalCount: 32, list: [{ complexNumber: 1, complexName: "강남역가" }] }));
  expect((await tool(c, "search", { keyword: "강남역 오피스텔" })).note).toContain('naverland_area_listings({"near": "강남역"');
  expect((await tool(c, "search", { keyword: "헬리오시티" })).note).toBeUndefined();
  const few = await core(() => ok({ totalCount: 1, list: [{ complexNumber: 1, complexName: "가" }] }));
  expect((await tool(few, "search", { keyword: "홍대입구역 근처 오피스텔" })).note).toContain('"near": "홍대입구역"');
  expect((await tool(few, "search", { keyword: "대치동 은마" })).note).toBeUndefined();
});

describe("the kinds and the place of a map search", () => {
  const list = { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] };
  it("asks for 빌라 with its three sibling kinds, and 토지 is E03", async () => {
    const c = await core(() => ok(list)), box = { left: 127, right: 127.1, top: 37.58, bottom: 37.5 };
    await tool(c, "area_listings", { ...box, kinds: ["C02"] });
    expect(JSON.parse(c.seen[0]!.body!).filter.realEstateTypes).toEqual(["C02", "A05", "A06", "A07"]);
    const words = naverland.tools!.area_listings!.input!.kinds!.words as Record<string, string>;
    expect(words).toMatchObject({ 토지: "E03", 사무실: "D01", 지식산업센터: "E04" });
    expect(await tool(c, "area_listings", { ...box, kinds: ["X1"] })).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("takes a bare name as the station first, and a complex without the word 아파트", async () => {
    const at = { coordinates: { xCoordinate: 127, yCoordinate: 37.5 } };
    const c = await core((r) => { const u = url(r), k = u.searchParams.get("keyword"); return ok(k === "판교역" ? { list: [{ stationName: "판교역", ...at }] } : k === "은마" && u.pathname.endsWith("/complexes") ? { list: [{ complexName: "은마", legalDivisionName: "대치동", ...at }] } : { ...list }); });
    expect((await tool(c, "area_listings", { near: "판교" })).note).toContain("of 판교역");
    expect((await tool(c, "area_listings", { near: "은마아파트" })).note).toContain("of 은마 (대치동)");
    expect((await tool(c, "area_listings", { near: "은마" })).note).toContain("of 은마 (대치동)");
  });
});

it("trades refuses a day that is none before it asks the site", async () => {
  const c = await core(() => ok([]));
  expect(await tool(c, "trades", { complex: 1, pyeong: 84, type: "A01", from: "2026-13-01" })).toMatchObject({ ok: false, cause: "bad_request" });
  expect(c.seen).toHaveLength(0);
});

describe("how far a map search reaches", () => {
  const list = { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] };
  it("asks at the zoom that covers the box, and refuses one the site would cut", async () => {
    const at = (name: string) => ({ legalDivisionName: name, coordinates: { xCoordinate: 127.5, yCoordinate: 37.5 } });
    const c = await core((r) => { const u = url(r), k = u.searchParams.get("keyword"); return ok(k !== null && u.pathname.endsWith("/legalDivisions") ? { list: [at(k)] } : list); });
    const zoom = async (a: Record<string, unknown>): Promise<unknown> => { const e = await tool(c, "area_listings", a); return e.ok ? JSON.parse(c.seen.at(-1)!.body!).precision : e.cause; };
    expect(await zoom({ near: "망원동", within_m: 800 })).toBe(16); expect(await zoom({ near: "망원동", within_m: 2000 })).toBe(15);
    expect(await zoom({ near: "마포구" })).toBe(14); expect(await zoom({ near: "양평군" })).toBeUndefined();
    expect(await zoom({ left: 127, right: 127.4, top: 37.6, bottom: 37.5 })).toBe("bad_request");
  });
});

it("near takes a point for a place the site does not know", async () => {
  const c = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] }));
  await tool(c, "area_listings", { near: "37.8055, 128.9080", within_m: 1000 });
  expect(c.seen).toHaveLength(1);
  const b = JSON.parse(c.seen[0]!.body!).boundingBox; expect((b.top + b.bottom) / 2).toBeCloseTo(37.8055, 6); expect((b.left + b.right) / 2).toBeCloseTo(128.908, 6);
});

it("a region with a kind that is no complex, or a region alone, points to the map search too", async () => {
  const none = await core(() => ok({ totalCount: 0, list: [] })), some = await core(() => ok({ totalCount: 48, list: [{ legalDivisionName: "강원도 강릉시" }] }));
  const note = (await tool(none, "search", { keyword: "강릉 전원주택" })).note as string;
  expect(note).toContain('"near": "강릉"'); expect(note).toContain('"kinds": ["전원주택"]'); expect(none.seen).toHaveLength(1);
  expect((await tool(some, "search", { keyword: "강릉", kind: "legalDivisions" })).note).toContain('"near": "강릉"');
  expect((await tool(some, "search", { keyword: "래미안 아파트" })).note).toBeUndefined();
});

it("a bare name is the 시 or 군 of that name before the station", async () => {
  const at = (n: string) => ({ legalDivisionName: n, coordinates: { xCoordinate: 128.9, yCoordinate: 37.75 } });
  const c = await core((r) => { const u = url(r); return ok(u.pathname.endsWith("/legalDivisions") ? { list: u.searchParams.get("keyword") === "강릉" ? [at("강원도 강릉시"), at("강원도 강릉시 홍제동")] : [at("서울시 강남구")] } : u.pathname.endsWith("/subwayStations") ? { list: [{ stationName: u.searchParams.get("keyword"), coordinates: { xCoordinate: 127, yCoordinate: 37.5 } }] } : { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] }); });
  const gangneung = (await tool(c, "area_listings", { near: "강릉" })).note as string;
  expect(gangneung).toContain("within 8000 m"); expect(gangneung).toContain("of 강원도 강릉시"); expect(gangneung).not.toContain("홍제동");
  expect((await tool(c, "area_listings", { near: "강남" })).note).toContain("of 강남역");
});

it("listings take a building by the name people say, and name the ones there are", async () => {
  const c = await core((r) => ok(url(r).pathname.endsWith("/buildingList") ? [{ number: 1091516, name: "101" }, { number: 7, name: "A동" }] : { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 1, list: [{ n: 1 }] }));
  await tool(c, "listings", { complex: 1, dong: [101, "a동"] });
  expect(JSON.parse(c.seen.at(-1)!.body!).dongNumbers).toEqual([1091516, 7]);
  const none = await tool(c, "listings", { complex: 1, dong: ["158동"] });
  expect(none).toMatchObject({ ok: false, cause: "bad_request" }); expect(none.error).toContain("101, A");
});

it("realtors: a full page may not be all of them, as the site gives no count", async () => {
  const c = await core((r) => ok(Array.from({ length: url(r).searchParams.get("pageNumber") === "0" ? 20 : 17 }, (_, i) => ({ realtorId: `r${i}` }))));
  expect((await tool(c, "realtors", { complex: 22627 })).note).toMatch(/20 중개사, as many as were asked for: there may be more, page: 1/);
  expect((await tool(c, "realtors", { complex: 22627, page: 1 })).note).not.toMatch(/there may be more/);
});

it("search redevelopmentAreas: every page, with the stage of each; one that fails is told", async () => {
  const c = await core((r) => {
    const u = url(r), p = Number(u.searchParams.get("page"));
    if (u.pathname.endsWith("/summary")) { const n = Number(u.searchParams.get("redevelopmentAreaNumber")); return n === 7 ? answer({ isSuccess: false, detailCode: "X", message: "no" }) : ok({ redevelopmentAreaInfoDto: { redevelopmentAreaNumber: n, businessStep: "조합설립인가", totalHouseholdNumber: 0 } }); }
    return ok({ hasNextPage: p === 0, totalCount: 7, list: Array.from({ length: p === 0 ? 5 : 2 }, (_, i) => ({ redevelopmentAreaNumber: p * 5 + i + 1, name: `구역${p * 5 + i + 1}` })) });
  });
  const env = await tool(c, "search", { keyword: "용산구", kind: "redevelopmentAreas" }), d = env.data as { list: Array<Record<string, unknown>>; hasNextPage: boolean };
  expect(d.list).toHaveLength(7); expect(d.hasNextPage).toBe(false);
  expect(d.list[5]).toMatchObject({ businessStep: "조합설립인가", totalHouseholdNumber: null });
  expect(env.note).toMatch(/not read for the last 1 of the 7 \(the stage of 구역7 failed/);
});

it("listings: floor and direction go to the site in its own codes", async () => {
  const c = await core(() => ok({ totalCount: 0, hasNextPage: false, list: [] }));
  const env = await tool(c, "listings", { complex: 1, floor: ["FLF04"], direction: ["SS"] }); expect(env.error).toBeUndefined();
  expect(JSON.parse(c.seen[0]!.body!)).toMatchObject({ floorTypes: ["FLF04"], directionTypes: ["SS"] });
});
