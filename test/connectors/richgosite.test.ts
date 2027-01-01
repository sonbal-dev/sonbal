// richgosite: what 리치고 shows on its site and its MCP server does not give. The shapes were read from the site on 2026-12-30.
import { describe, expect, it } from "vitest";
import { siteCode } from "../../connectors/richgosite.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { inTheirCase } from "../../src/connectors/input.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const wrap = (result: unknown) => ({ version: null, statusCode: 200, message: null, responseException: null, result });
const dong = (districtCode: string, district: string) => ({ districtCode, district, latitude: 37.6, longitude: 126.6 });
const DISTRICTS: Record<string, unknown[]> = { "4157000000": [dong("4157010900", "구래동")], "4183000000": [dong("4183025021", "양평읍 양근리"), dong("4183025026", "양평읍 백안리")] };
const auction = (id: string, address: string, more = {}) => ({ id, caseSite: "부천지원", caseName: "2026타경31191", itemNumber: 1, itemType: "근린", address, keyword: "", biddingDate: "2023-12-05", appraisedPrice: 400_000_000, lowestSellingPrice: 196_000_000, sellingPrice: null, buyer: "홍길동", bidders: null, numberOfFailures: 2, buildingTotalArea: 54.6, groundTotalArea: 11.6, ...more });
const race = (name: string, dropPct: number, dropAmount: number, households = 900) => ({ danjiId: name, name, emd: "잠실동", households, pyeongType: 33, peakPrice: 370_000, peakDate: "2023-02-20", lastPrice: 370_000 - dropAmount, lastDate: "2023-10-12", lastFloor: 9, dropAmount, dropPct, backToDate: "2022-10-21", recentCount: 21, points: [] });
async function run(tool: string, args: Record<string, unknown>, items?: (body: any) => { totalCount: number; items: unknown[] }) {
  const bodies: any[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" }, respond: (r) => {
    const p = decodeURIComponent(r.url.pathname), q = r.url.searchParams;
    if (p === "/api/properties/districts") return { status: 200, json: DISTRICTS[q.get("parentDistrictCode")!] ?? [] };
    if (p === "/api/data/auction/search") { const b = JSON.parse(String(r.body)); bodies.push(b); return { status: 200, json: wrap(items?.(b) ?? { totalCount: 1, items: [auction("C1", "경기도 김포시 구래동 6881-3  2층209호")] }) }; }
    if (p.includes("RTMSDataSvcAptTrade")) { const d = (jibun: string, aptNm: string, excluUseAr: number, dealAmount: string, more = {}) => ({ umdNm: "상계동", jibun, aptNm, excluUseAr, dealAmount, floor: 5, dealYear: 2023, dealMonth: 11, dealDay: 2, cdealType: " ", dealingGbn: "중개거래", ...more }); const item = q.get("DEAL_YMD") !== "202311" ? [] : [d("1128", "극동늘푸른", 84.51, "74,000"), d("1128", "극동늘푸른", 84.51, "70,000", { dealDay: 9 }), d("1128", "극동늘푸른", 59.9, "50,000"), d("1128", "극동늘푸른", 84.51, "30,000", { dealingGbn: "직거래" }), d("730", "상계주공7", 41.3, "40,000")]; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; }
    if (p.includes("RTMSDataSvcRHTrade2") || p.includes("RTMSDataSvcOffiTrade")) { const item = q.get("DEAL_YMD") !== "202212" ? [] : [{ umdNm: "상계동", jibun: "12-3", [p.includes("Offi") ? "offiNm" : "mhouseNm"]: "가", excluUseAr: 29.9, dealAmount: p.includes("Offi") ? "15,000" : "20,000", floor: 3, dealYear: 2022, dealMonth: 12, dealDay: 5, dealingGbn: "중개거래" }]; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; }
    if (p.startsWith("/api/data/bjd/family/")) { const code = p.split("/").at(-1)!, of: Record<string, unknown> = { "1171000000": { sd: "서울", sgg: "송파구", emd: null }, "4157010900": { sd: "경기", sgg: "김포시", emd: "구래동" }, "4211000000": { sd: "강원", sgg: "춘천시", emd: null } }; return { status: 200, json: wrap({ myself: of[code] ?? { sd: "경기", sgg: `성남시 ${code}`, emd: null } }) }; }
    if (p.startsWith("/api/data/ranking/")) { const b = JSON.parse(String(r.body)); bodies.push(b); return { status: 200, json: wrap({ basicDate: "2026-12-27", isFinal: true, [p.endsWith("/school") ? "dataList" : "rankingList"]: items?.(b).items ?? [] }) }; }
    if (p === "/api/data/search") return { status: 200, json: wrap({ apartList: q.get("s")!.includes("리센츠") ? [{ danjiId: "a0gasRS", danji: "리센츠", bjdAddress: "서울시 송파구 잠실동 22" }] : [{ danjiId: "a1XtWXM", danji: "잠실엘스", bjdAddress: "서울시 송파구 잠실동 19" }], regionList: null }) };
    if (p.startsWith("/v2/DeclineRace/")) return { status: 200, json: { sggName: "송파구", total: 93, items: [race("엘스", -21.6, 80_000), race("작은집", -28.1, 8_000, 57)] } };
    if (p.endsWith("/decline-race")) return { status: 200, json: { scopeLabel: "리센츠 주변 1km", total: 1, me: race("리센츠", -14.7, 54_500), items: [race("엘스", -21.6, 80_000)] } };
    if (/^\/api\/data\/signal\/offer-price-trend\/(?:1171|4812)\d{6}\/Meme$/.test(p)) return { status: 200, json: wrap({ upCount1Month: 71, downCount1Month: 736, steadyCount1Month: 356, upCount2Month: 138, downCount2Month: 818, totalCount: 2323 }) };
    if (p.startsWith("/api/data/signal/")) return { status: 200, json: wrap(null) };
    if (p.endsWith("/buildings")) return { status: 200, json: { royalReason: "한강 조망", dongs: [{ dong: "201", floors: 29, types: [{ pyeongType: 33, units: 58 }], listings: 0, env: { facing: "남서향", frontMeters: 94, frontFloors: 28, frontOpen: false, roadMeters: 76, roadName: "올림픽대로", railMeters: null, views: [{ kind: "river", name: "한강", meters: 282, fromFloor: 1 }] } }, { dong: "231동", floors: 26, types: [{ pyeongType: 33, units: 96 }], listings: 2, env: { facing: null, frontMeters: null, frontFloors: null, frontOpen: false } }] } };
    if (p.endsWith("/royal")) return { status: 200, json: { royalDongs: [{ dong: "231동", rank: 1 }, { dong: "105동", rank: 2 }], dongs: [{ dong: "105동", top: 12 }], premMinPct: 1.84, premMaxPct: 4.12, floor: { from: 18, to: 28 } } };
    if (p.includes("/goodnews/aroundDanji/")) return { status: 200, json: wrap({ subTypeInfos: [{ distance: 831, type: "주택", subType: "재건축", leafType: null, name: "잠실주공5단지", id: "r5" }, { distance: 780.6, type: "택지", subType: "도시", name: "국제교류 복합지구", id: "j1" }, { distance: 300, type: "택지", subType: "도시", name: "강일 도시개발", id: "j2" }, { distance: 482, type: "교통", subType: "지하철", leafType: "9호선", name: "미사", id: "t1", subId: "s3" }, { distance: 860, type: "교통", subType: "지하철", leafType: "9호선", name: "강일지구", id: "t2", subId: "s3" }, { distance: 900, type: "주택", subType: "리모델링", name: "한남타워", id: "rm1" }] }) };
    const code = p.split("/").at(-1)!, table = (l: object[]) => l;
    if (p.startsWith("/api/data/area-detail/root/")) return { status: 200, json: wrap({ bjdInfo: { sd: "서울", sgg: code === "1100000000" ? null : "강남구", bjdCode: code }, priceInfo: { pricePerPyeong: 9384.73, ranking: 1, totalCount: 25 }, jeonseInfo: { gapRate: 36.43, ranking: 26, totalCount: 25 }, overviewInfo: { predictInfo: { score: 41.3, rank: 8 } }, populationMoveInfos: { intoAreaInfos: { "서울 서초구": 10986 }, outOfAreaInfos: { "서울 송파구": 11947 } } }) };
    if (p.startsWith("/api/data/area-detail/children/")) return { status: 200, json: wrap({ childAreaInfos: table([{ name: "충남", predictInfo: { bjdCode: "4400000000", score: 76.8 } }, { name: "서울", predictInfo: { bjdCode: "1100000000", score: 38.2 } }, { name: "영종구", predictInfo: { bjdCode: "2815500000", score: 27.81, changeRate1m: 0, changeRate6m: 0, changeRate12m: 0 } }]) }) };
    if (p.startsWith("/api/data/checklist/region/time-series/invest-score/")) return { status: 200, json: wrap([{ date: "2022-10-01T00:00:00", investScore: 54.2, grade: 3 }, { date: "2023-10-01T00:00:00", investScore: code.startsWith("44") ? 60 : 49.6, grade: 2 }]) };
    if (p === "/api/data/analyze/region/priceRate") { bodies.push(JSON.parse(String(r.body))); return { status: 200, json: wrap({ dataList: [["2022.11", 100], ["2023.10", 110], ["2023.11", 121]].flatMap(([yyyymm, memeIndex]) => [{ bjdInfo: { bjdCode: "1168000000" }, yyyymm, richgo: { memeIndex, jeonseIndex: 50 }, reb: { memeIndex: null, jeonseIndex: null } }, { bjdInfo: { bjdCode: "1100000000" }, yyyymm, richgo: { memeIndex: 1, jeonseIndex: 1 }, reb: null }]) }) }; }
    if (p.startsWith("/api/data/area-detail/chart/")) { const t = p.split("/")[5]!, months = ["2022-07", "2022-08", "2022-09", "2023-07", "2023-08", "2023-09", "2023-10", "2023-11", "2023-12", "2024-11", "2024-12"], one: Record<string, object> = { Housing: { housing: 100 }, Transaction: { memeTransactionVolume: 10, jeonseTransactionVolume: 20 }, Population: { population: 1000, households: 400 }, OpenGoods: { memeOpenGoods: 12087, jeonseOpenGoods: 9206 }, Unsold: { unsold: 0 }, JobCount: { jobCount: 5 }, Salary: { salary: 52_170_000 }, GapRate: { gapRate: 0.35 }, AreaPrice: { avgMemePricePerPyeong: 1 } }; return t === "Unsold" ? { status: 500, json: {} } : { status: 200, json: wrap({ list: months.filter((m) => t === "Housing" || m <= "2023-11").map((m) => ({ ...one[t], date: `${m}-01` })) }) }; }
    if (p === "/v2/Onbid/items") { const b = JSON.parse(String(r.body)); bodies.push(b); const sale = (id: string, addr: string | null, usageType: string, lowRatioPct: number, end = "2030-01-06T17:00:00", cltrNm = addr) => ({ cltrMngNo: id, cltrNm, addr, sido: b.sido, sigungu: "송파구", usageType, appraisedPrice: 200_000_000, lowestBidPrice: 2_000_000 * lowRatioPct, lowRatioPct, failCount: 0, bidEndAt: end });
      return { status: 200, json: { total: 5, page: b.page, size: 100, items: [sale("2026-00001-001", "서울특별시 송파구 잠실동 1 가 제2층", "다세대주택", 50), sale("2026-00002-001", null, "임야", 100, undefined, "서울특별시 송파구 거여동 산1 지분"), sale("2026-00003-001", "서울특별시 송파구 잠실동 2", "아파트", 10, undefined, "서울특별시 송파구 ************"), sale("2026-00004-001", null, "유가증권(주식, 채권 등)", 100, undefined, "송파구 주식"), sale("2026-00005-001", "서울특별시 송파구 잠실동 3", "아파트", 10, "2023-01-04T17:00:00")] } }; }
    if (p.startsWith("/v2/Onbid/items/")) return { status: 200, json: { cltrMngNo: p.split("/").at(-1), addr: "서울특별시 송파구 잠실동 1 가 제2층", usageType: "다세대주택", statusName: "입찰예정", appraisedPrice: 200_000_000, lowestBidPrice: 100_000_000, lowRatioPct: 50, failCount: 0, bidEndAt: "2030-01-06T17:00:00", buildingAreaText: "29.9㎡", landAreaText: "15㎡", specialConditions: "- 임차권 인수조건변경부", bidTerms: { propertyDivision: null }, rounds: [{ round: "001", bidEndAt: "2030-01-06T17:00:00", lowestBidPrice: 100_000_000, lowRatioPct: 50, status: "입찰예정" }, ...[100, 90, 80, 70, 60].map((n) => ({ round: "04", bidEndAt: null, lowestBidPrice: n * 2_000_000, lowRatioPct: n, status: "유찰" })), { round: "030", lowRatioPct: 100, status: "취소" }] } };
    if (p.includes("/goodnews/rebuilding/r5")) return { status: 200, json: wrap({ constructInfo: { totalHouseholds: 6815, constructor: "삼성물산" }, currentState: { businessStep: 7 }, lastStepInfo: "사업시행인가 (26.07.01)" }) };
    if (p.includes("/goodnews/jigu/")) return { status: 200, json: wrap({ constructionInfo: p.endsWith("j2") ? { businessStep: "최신준공", businessStartDate: "2003-11-10", businessEndDate: "2023-01-31", comments: "완공" } : { businessStep: "부분준공", businessStartDate: null, businessEndDate: null } }) };
    if (p.includes("/goodnews/subway/s3")) return { status: 200, json: wrap({ lineInfo: { laneName: "9호선" }, constructInfo: { name: "서울 지하철 9호선(샘터공원-풍양)" }, currentState: { businessStep: 4, recentStepEndDate: "2023.10.24" } }) };
    if (p.includes("/danji/income/")) return { status: 200, json: wrap({ income: 12750, incomeSdRank: 16, incomeSggRank: 16, expend: 6650, memeLoan: 417200, memeLoanSdRank: 9, memeLoanSggRank: 7, age40Rate: 27.13, jobTop3: ["자영업"] }) };
    return undefined;
  } });
  const name = tool.slice("richgosite_".length), t = c.registry.get("richgosite")!.module.tools![name]!;
  const env = await t.handler(inTheirCase(args, t.input ?? {}) as Record<string, unknown>, c.pipeline.context("richgosite", undefined, { tool, session: TEST_SESSION, mode: "get" }));
  return { env, data: env.data as any, bodies, asked: c.requests.map((r) => r.url) };
}

describe("richgosite_auctions", () => {
  it("asks for a 동 with the kinds people say and only days to come, and names no buyer", async () => {
    const { env, data, bodies } = await run("richgosite_auctions", { region: "김포시 구래동", kinds: ["상가"], price_max: 200_000_000, failures_min: 2 });
    expect(env.error).toBeUndefined();
    expect(bodies[0]).toMatchObject({ bjdCodes: ["4157010900"], orderType: "입찰일빠른순", filter: { statusTypes: ["진행중"], itemTypeDetails: ["근린시설", "상가", "아파트상가", "주상복합상가", "판매시설"], lowestPriceRange: { min: 0, max: 200_000_000 }, numberOfFailuresRange: { min: 2 }, biddingDateRange: { min: expect.stringMatching(/^2023-11-\d\dT/), max: "9999-12-31T00:00:00Z" } } });
    expect(data).toMatchObject({ total: 1, rows: [{ bidding: "2023-12-05", address: "경기도 김포시 구래동 6881-3 2층209호", lowest_bid: 196_000_000, percent_of_appraised: 49, case: "부천지원 2026타경31191 (1)", remarks: null }] });
    expect(JSON.stringify(data)).not.toContain("홍길동");
  });
  it("reads part after part to the end", async () => {
    const { data, bodies } = await run("richgosite_auctions", { region: "서울", size: 150 }, (b) => ({ totalCount: 130, items: Array.from({ length: Math.min(b.limit, 130 - b.offset) }, (_, i) => auction(`C${b.offset + i}`, "서울 어디")) }));
    expect(bodies.map((b) => [b.offset, b.limit])).toEqual([[0, 100], [100, 50]]); expect(bodies[0].bjdCodes).toHaveLength(25); expect(data).toMatchObject({ total: 130 }); expect(data.rows).toHaveLength(130);
  });
  it("counts the sales paid for (종료) with the fresh ones (매각), without withdrawn cases and older ones", async () => {
    const won = (id: string, sellingDate: string, sellingPrice: number | null) => auction(id, "서울 어디", { sellingDate, sellingPrice, bidders: 9 });
    const { data, bodies } = await run("richgosite_auctions", { region: "노원구", state: "낙찰", size: 2 }, (b) => (b.filter.statusTypes[0] === "매각" ? { totalCount: 1, items: [won("A", "2023-10-22", 340_000_000)] } : { totalCount: 456, items: [won("B", "2023-11-02", 440_000_000), won("C", "2023-01-05", 300_000_000), won("D", "2021-01-05", 100_000_000), won("E", "", null)] }));
    expect(bodies.map((b) => b.filter.statusTypes)).toEqual([["매각"], ["종료"]]); expect(bodies[0].filter.biddingDateRange).toBeUndefined(); expect(bodies[0].orderType).toBe("낙찰일최근순");
    expect(data).toMatchObject({ total: 3, sold_for_percent_of_appraised: 90, rows: [{ id: "B", sold_on: "2023-11-02", percent_of_appraised: 110 }, { id: "A", bidders: 9 }] }); expect(data.rows).toHaveLength(2);
  });
  it("leaves out a sale of the price 0, and knows every kind of the site by its own name and by what people say", async () => {
    const won = (id: string, sellingPrice: number) => auction(id, "서울 어디", { sellingDate: "2023-10-22", sellingPrice, bidders: 4 });
    const { env, data, bodies } = await run("richgosite_auctions", { region: "노원구", state: "sold", kinds: ["아파트", "모텔", "잡종지"] }, (b) => (b.filter.statusTypes[0] === "매각" ? { totalCount: 2, items: [won("A", 400_000_000), won("Z", 0)] } : { totalCount: 0, items: [] }));
    expect(bodies[0].filter.itemTypeDetails).toEqual(["아파트", "주상복합아파트", "숙박", "잡종지"]);
    expect(data).toMatchObject({ total: 1, sold_for_percent_of_appraised: 100, rows: [{ id: "A" }] }); expect(env.note).toContain("1 more had a buyer and no price");
  });
  it("puts the cheapest first and keeps to a size, which the site cannot, after reading every case", async () => {
    const lot = (id: string, lowestSellingPrice: number, buildingTotalArea: number | null) => auction(id, "서울 어디", { lowestSellingPrice, buildingTotalArea }), of = (b: any) => ({ totalCount: 103, items: Array.from({ length: Math.min(b.limit, 103 - b.offset) }, (_, i) => { const n = b.offset + i; return n === 102 ? lot("LAST", 1_000_000, 500) : n === 101 ? lot("NOSIZE", 2_000_000, null) : lot(`C${n}`, 900_000_000 - n, 40); }) });
    const cheap = await run("richgosite_auctions", { region: "노원구", sort: "싼순", size: 2 }, of); expect(cheap.data).toMatchObject({ total: 103, rows: [{ id: "LAST" }, { id: "NOSIZE" }] }); expect(cheap.bodies.map((b) => [b.offset, b.limit, b.orderType])).toEqual([[0, 100, "입찰일빠른순"], [100, 100, "입찰일빠른순"]]);
    expect((await run("richgosite_auctions", { region: "노원구", building_m2_min: 300 }, of)).data).toMatchObject({ total: 1, rows: [{ id: "LAST" }] });
    expect((await run("richgosite_auctions", { region: "노원구", building_m2_max: 45, sort: "dearest", size: 1 }, of)).data).toMatchObject({ total: 101, rows: [{ id: "C0" }] });
  });
  it("leaves out cases by their marks or keeps to them, and says how many of those HUG lets go", async () => {
    const of = () => ({ totalCount: 5, items: [["A", null], ["B", "대항력있는임차인,HUG인수조건변경"], ["C", "지분매각,맹지"], ["D", "토지거래허가구역"], ["E", "대항력있는임차인"]].map(([id, keyword]) => auction(id as string, "서울 어디", { keyword })) });
    const clean = await run("richgosite_auctions", { region: "노원구", without: ["위험"], size: 1 }, of); expect(clean.data).toMatchObject({ total: 2, rows: [{ id: "A" }] }); expect(clean.env.note).toContain("3 with a mark that can cost a buyer more are left out, 1 of them with HUG인수조건변경");
    expect((await run("richgosite_auctions", { region: "노원구", without: ["지분"] }, of)).data).toMatchObject({ total: 4 });
    expect((await run("richgosite_auctions", { region: "노원구", marks: ["HUG"] }, of)).data).toMatchObject({ total: 1, rows: [{ id: "B" }] });
    expect((await run("richgosite_auctions", { region: "노원구", without: ["귀신"] }, of)).env).toMatchObject({ ok: false, error: expect.stringContaining("유치권에의한경매") });
  });
  it("sets what the same size on the same lot was sold for beside an 아파트, and puts the cheapest against it first", async () => {
    const apt = (id: string, pnu: string, buildingTotalArea: number, lowestSellingPrice: number, keyword: string | null, name: string) => auction(id, `서울 노원구 ${name}`, { itemType: "아파트", pnu, buildingTotalArea, lowestSellingPrice, keyword, danjiInfo: { name }, bjdInfo: { emd: "상계동", bjdCode: "1135010500" } });
    const of = () => ({ totalCount: 4, items: [apt("A", "1135010500111280000", 84.5, 648_000_000, null, "극동늘푸른"), apt("B", "1135010500107300001", 41.3, 200_000_000, null, "상계주공7(고층)"), apt("C", "1135010500111280000", 84.5, 100_000_000, "지분매각", "극동늘푸른"), auction("D", "상가")] });
    const { data, env } = await run("richgosite_auctions", { region: "노원구", sort: "시세대비싼순" }, of);
    expect(data.rows.map((r: any) => [r.id, r.sales, r.sales_median, r.lowest_bid_percent_of_sales])).toEqual([["B", 1, 400_000_000, 50], ["A", 2, 720_000_000, 90], ["C", 2, 720_000_000, null], ["D", null, null, null]]);
    expect(data.rows[1].last_sale).toBe("2023-11-09 70,000만원 5층"); expect(env.note).toContain("on the same lot");
    expect((await run("richgosite_auctions", { region: "노원구" }, of)).data.rows[0]).toMatchObject({ id: "A", lowest_bid_percent_of_sales: 90 });
    expect((await run("richgosite_auctions", { region: "노원구" })).data.rows[0]).not.toHaveProperty("sales_median");
  });
  it("holds 빌라 and 오피스텔 against their own lists of 12 months, and reads none where they are too many", async () => {
    const home = (id: string, itemType: string, code = "1135010500") => auction(id, "서울 노원구", { itemType, pnu: "1135010500100120003", buildingTotalArea: 29.94, lowestSellingPrice: 120_000_000, bjdInfo: { emd: "상계동", bjdCode: code } });
    const { data } = await run("richgosite_auctions", { region: "노원구", size: 9 }, () => ({ totalCount: 3, items: [home("V", "연립주택,다세대/빌라"), home("O", "상가,오피스텔,근린"), auction("S", "상가")] }));
    expect(data.rows.map((r: any) => [r.id, r.sales, r.sales_median, r.lowest_bid_percent_of_sales])).toEqual([["V", 1, 200_000_000, 60], ["O", 1, 150_000_000, 80], ["S", null, null, null]]);
    const wide = await run("richgosite_auctions", { region: "서울", size: 9 }, () => ({ totalCount: 6, items: ["11110", "11140", "11170", "11200", "11215", "11230"].map((c) => home(c, "다세대/빌라", `${c}10100`)) }));
    const codes = ["11110", "11140", "11170", "11200", "11215", "11230", "11260", "11290"], mixed = await run("richgosite_auctions", { region: "서울", size: 30, sort: "below_sales" }, () => ({ totalCount: 24, items: [...codes.flatMap((c) => [home(`A${c}`, "아파트", `${c}10100`), home(`B${c}`, "아파트", `${c}10100`)]), ...codes.map((c) => home(`O${c}`, "오피스텔", `${c}10100`))] }));
    expect(mixed.env.ok).toBe(true); expect(mixed.env.note).toContain("the sales for 8 filed as 오피스텔 were not read"); expect(mixed.asked.filter((u) => u.pathname.includes("RTMS")).every((u) => u.pathname.includes("AptTrade"))).toBe(true);
    expect(wide.data.rows[0]).not.toHaveProperty("sales"); expect(wide.env.note).toContain("sort: below_sales here"); expect(wide.asked.some((u) => u.pathname.includes("RTMS"))).toBe(false);
  });
  it("goes on past a sale that fell through, which has a day and no price", async () => {
    const { data, bodies } = await run("richgosite_auctions", { region: "노원구", state: "sold", size: 400 }, (b) => (b.filter.statusTypes[0] === "매각" ? { totalCount: 0, items: [] } : { totalCount: 900, items: Array.from({ length: 100 }, (_, i) => auction(`C${b.offset + i}`, "서울 어디", { sellingDate: b.offset < 200 ? "2023-06-01" : "2020-06-01", sellingPrice: i === 50 ? null : 300_000_000 })) }));
    expect(bodies.map((b) => b.offset)).toEqual([0, 0, 100, 200]); expect(data.total).toBe(198);
  });
  it("reads a 읍 as the site has it, a 리 out of its 읍, and 강원 and 전북 under their older codes", async () => {
    expect((await run("richgosite_auctions", { region: "양평군 양평읍" })).bodies[0].bjdCodes).toEqual(["4183025000"]);
    const { data } = await run("richgosite_auctions", { region: "양평군 양평읍 백안리" }, () => ({ totalCount: 2, items: [auction("C1", "경기도 양평군 양평읍 양근리 653"), auction("C2", "경기도 양평군 양평읍 백안리 12")] }));
    expect(data).toMatchObject({ total: 1, rows: [{ id: "C2" }] });
    expect([siteCode("5113000000"), siteCode("5211100000"), siteCode("4157010900")]).toEqual(["4213000000", "4511100000", "4157010900"]);
  });
  it("gives the rate without a whole block sold in one case", async () => {
    const sold = (id: string, appraisedPrice: number, sellingPrice: number, more = {}) => auction(id, `평택시 ${id}`, { itemType: "아파트", sellingDate: "2023-10-02", appraisedPrice, sellingPrice, ...more }), five = ["A", "B", "C", "D", "E"].map((id) => sold(id, 200_000_000, 160_000_000));
    const block = await run("richgosite_auctions", { region: "평택시", kinds: ["아파트"], state: "sold" }, () => ({ totalCount: 6, items: [...five, sold("BLOCK", 1_000_000_000, 400_000_000, { buildingTotalArea: 16_873 })] }));
    expect(block.env.error).toBeUndefined(); expect(block.data.sold_for_percent_of_appraised).toBe(60); expect(block.env.note).toContain("(감정가 10억, sold for 40%, a whole building) it is 80%");
    expect((await run("richgosite_auctions", { region: "평택시", state: "sold" }, () => ({ totalCount: 5, items: five }))).env.note).not.toContain("one case alone");
  });
  it("tells of units filed as 아파트 whose case is labelled otherwise", async () => {
    const two = () => ({ totalCount: 2, items: [auction("A", "서울 노원구 1", { itemType: "아파트" }), auction("B", "서울 노원구 2", { itemType: "상가,오피스텔,근린" })] });
    expect((await run("richgosite_auctions", { region: "노원구", kinds: ["아파트"] }, two)).env.note).toContain("1 of the 2 rows carry another word in kind");
    expect((await run("richgosite_auctions", { region: "노원구" }, two)).env.note).not.toContain("another word in kind");
  });
  it("names the kinds there are when it knows none by the word", async () => { expect((await run("richgosite_auctions", { region: "김포시", kinds: ["우주선"] })).env).toMatchObject({ ok: false, error: expect.stringContaining("근린시설") }); });
});

describe("richgosite, apartments", () => {
  it("lists the falls of a 구 by percent or money, and of one complex with those near", async () => {
    expect((await run("richgosite_fallen", { region: "서울 송파구" })).data).toMatchObject({ total: 93, rows: [{ name: "작은집", percent: -28.1 }, { name: "엘스", "last_만원": 290_000, as_cheap_as: "2022-10-21" }] });
    expect((await run("richgosite_fallen", { region: "송파구", by: "하락액", households_min: 100 })).data.rows.map((r: any) => r.name)).toEqual(["엘스"]);
    expect((await run("richgosite_fallen", { region: "창원시" })).asked.filter((x: any) => String(x.pathname ?? x).includes("DeclineRace"))).toHaveLength(5);
    expect((await run("richgosite_fallen", { region: "경기도" })).env).toMatchObject({ ok: false, error: expect.stringContaining("this reads one") });
    const { data, asked } = await run("richgosite_fallen", { complex: "잠실동 리센츠", pyeong: 33 });
    expect(data).toMatchObject({ complex: { name: "리센츠", percent: -14.7 }, rows: [{ name: "엘스" }] }); expect(asked.at(-1)!.search).toBe("?scope=near&pyeongType=33");
    expect((await run("richgosite_fallen", {})).env).toMatchObject({ ok: false, error: expect.stringContaining("one of the two") });
  });
  it("counts asking prices raised and cut, and says where none are given", async () => {
    const { env, data } = await run("richgosite_asking_moves", { regions: ["송파구"] });
    // The counts of the five 구 of 창원시 added up: one row a deal, five times that of one 구.
    const city = await run("richgosite_asking_moves", { regions: ["창원시"] }); expect(city.data.rows).toHaveLength(data.rows.length); expect(city.data.rows[0]).toMatchObject({ region: "창원시", raised: data.rows[0].raised * 5 });
    expect(data.rows).toEqual([expect.objectContaining({ deal: "매매", raised: 71, cut: 736, cut_percent: 63.3 })]); expect(env.note).toContain("none given for 서울특별시 송파구 전세");
  });
  it("puts the best buildings first, with view and road", async () => {
    expect((await run("richgosite_best_buildings", { complex: "리센츠" })).data).toMatchObject({ best_floors: "18-28", why_best: "한강 조망", rows: [{ building: "231", best_rank: 1, listings: 2, facing: null, open_in_front: null }, { building: "105", best_rank: 2, floors: 12 }, { building: "201", best_rank: null, facing: "남서향", views: "한강 282 m", big_road: "올림픽대로 76 m" }] });
    expect((await run("richgosite_best_buildings", { complex: "리센츠", pyeong: 50 })).env).toMatchObject({ ok: false, error: expect.stringContaining("33") });
  });
  it("tells of a region in one call, with changes and what could not be read", async () => {
    const { data, env, bodies } = await run("richgosite_region_report", { region: "강남구", months: 2 }); expect(bodies[0]).toEqual({ sd: "서울", sgg: "강남구" });
    expect(data).toMatchObject({ region: "서울 강남구", price: { per_pyeong_man_won: 9384.73, rank: "1 of 25", sale_change_percent: { as_of: "2023-11", m1: 10, y1: 21 } }, invest_score: { points: 49.6, grade: 2, as_of: "2023-10", a_year_before: 54.2 }, forecast_score: { points: 41.3, rank: 8 }, unsold: null, trades: { sales: 30, jeonse: 60, months: "2023-07 to 2023-09", sales_change_percent_on_year: 0 }, move_in: { next_12_months: 200, usual_need_a_year: 5 }, moved_in_from: [{ where: "서울 서초구", people: 10986 }] });
    expect(data.jeonse_ratio.rank).toBeUndefined(); expect(data.series.map((r: any) => r.month)).toEqual(["2023-10", "2023-11", "2023-12", "2024-11", "2024-12"]); expect(env.note).toContain("not read this time: Unsold");
    expect((await run("richgosite_region_report", { region: "서울" })).data.region).toBe("서울"); expect((await run("richgosite_region_report", { region: "고양시" })).env).toMatchObject({ ok: false, error: expect.stringContaining("3 구") });
  }, 20_000);
  it("ranks regions by the scores of 리치고 Pro", async () => {
    expect((await run("richgosite_ranking", { of: "지역", by: "투자점수" })).data.rows.filter((r: any) => r.region !== "영종구")).toEqual([{ region: "충남", invest_score: 60, grade: 2, a_year_before: null, as_of: "2023-10" }, { region: "서울", invest_score: 49.6, grade: 2, a_year_before: null, as_of: "2023-10" }]);
    const low = await run("richgosite_ranking", { of: "regions", by: "forecast_score", lowest_first: true }); expect(low.data.rows[0]).toEqual({ region: "서울", forecast_score: 38.2 }); expect(low.env.note).toContain("opinion");
    expect(low.data.rows.at(-1)).toEqual({ region: "영종구", forecast_score: null }); expect(low.env.note).toContain("1 have no forecast at 리치고");   // 27.81 without any change stands for none
    expect((await run("richgosite_ranking", { of: "regions", by: "invest_score", level: "시군구" })).env.ok).toBe(false);
  });
  it("gives 공매 with bids to come, without those that are gone, and counts failures in the rounds", async () => {
    const all = await run("richgosite_onbid_public_sales", { region: "송파구" }); expect(all.bodies[0]).toMatchObject({ sido: "서울특별시", sigungu: "송파구", onlyAnalyzed: false });
    expect(all.data.total).toBe(2); expect(all.data.rows.map((r: any) => r.item)).toEqual(["2026-00001-001", "2026-00002-001"]); expect(all.data.rows[0]).toMatchObject({ percent_of_appraised: 50, lowest_bid: 100_000_000, failures: 5, building: "29.9㎡", lease_given_up: expect.any(String) }); expect(all.env.note).toContain("인도명령");
    expect((await run("richgosite_onbid_public_sales", { region: "송파구", kinds: ["빌라"] })).data.total).toBe(1); expect((await run("richgosite_onbid_public_sales", { region: "송파구", kinds: ["토지"] })).data.by_kind).toEqual({ 임야: 1 });
    const sejong = await run("richgosite_onbid_public_sales", { region: "세종" }); expect(sejong.bodies[0]).toMatchObject({ sido: "세종특별자치시" }); expect(sejong.bodies[0].sigungu).toBeUndefined(); expect(sejong.data.total).toBe(2);
    const one = await run("richgosite_onbid_public_sales", { item: "2026-00001-001" }); expect(one.data).toMatchObject({ state: "입찰예정", failures: 5 }); expect(one.data.rounds).toHaveLength(7);
    expect((await run("richgosite_onbid_public_sales", { item: "1" })).env.ok).toBe(false); expect((await run("richgosite_onbid_public_sales", {})).env).toMatchObject({ ok: false, error: expect.stringContaining("region") });
  });
  it("gives plans near a complex, and of its people only what the page shows", async () => {
    const plans = await run("richgosite_new_stations_and_projects", { complex: "리센츠" }), rail = { kind: "교통 지하철 9호선", line: "서울 지하철 9호선(샘터공원-풍양)", stage: "착공 준비 (no ground broken yet)", last_step_done: "2023-10-24" };
    expect(plans.data.rows).toEqual([{ what: "미사", metres: 482, ...rail }, { what: "국제교류 복합지구", kind: "택지 도시", metres: 781, stage: "부분준공" }, { what: "잠실주공5단지", kind: "주택 재건축", metres: 831, stage: "관리처분 인가 단계", last_step_done: "사업시행인가 (26.07.01)", homes: 6815, builder: "삼성물산" }, { what: "강일지구", metres: 860, ...rail }, { what: "한남타워", kind: "주택 리모델링", metres: 900 }]);
    expect(plans.data.finished).toEqual([{ what: "강일 도시개발", kind: "택지 도시", metres: 300, stage: "준공", from: "2003-11-10", to: "2023-01-31" }]); expect(plans.env.note).toContain("tell them as no plan");
    expect(plans.asked.filter((u) => u.pathname.includes("/goodnews/subway/"))).toHaveLength(1);
    const { data } = await run("richgosite_residents", { complex: "리센츠" });
    expect(data.rows).toEqual([{ what: "가구 소득", "만원": null, top_percent_sido: 16, top_percent_sigungu: 16 }, { what: "주택담보대출", "만원": 41_720, top_percent_sido: 9, top_percent_sigungu: 7 }]); expect(JSON.stringify(data)).not.toMatch(/12750|6650/);
    expect((await run("richgosite_new_stations_and_projects", { complex: "없는단지이름" })).env).toMatchObject({ ok: false, error: expect.stringContaining("잠실엘스") });
  });
});

describe("richgosite_ranking", () => {
  const place = (sgg: string, value: string, subValue: string | null = null, bjdCode = "1129000000") => ({ sd: "서울", sgg, emd: `${sgg}전체`, value, subValue, bjdCode, memeSiseChart: [{ yyyymm: "2024.01", memeSise: 1 }] });
  it("months_of_supply sets the 매물 against the sales of a month, and leaves out a place without a sale", async () => {
    const { env, data, bodies } = await run("richgosite_ranking", { of: "regions", by: "months_of_supply", region: "서울", months: 3 }, (b) => ({ totalCount: 3, items: b.rankingCategory === "OPENGOODS_VOLUME" ? [place("서초구", "9000"), place("노원구", "5000"), place("중구", "40")] : [place("노원구", "1500"), place("서초구", "300"), place("중구", "0")] }));
    expect(env).toMatchObject({ ok: true, note: expect.stringContaining("not ranked: 서울 중구") }); expect(bodies.map((b) => [b.rankingCategory, b.period])).toEqual([["OPENGOODS_VOLUME", "MONTH_3"], ["TRANSACTION_VOLUME", "MONTH_3"]]);
    expect(data.rows).toEqual([{ region: "서울 서초구", months_of_supply: 90, listings: 9000, trades: 300 }, { region: "서울 노원구", months_of_supply: 10, listings: 5000, trades: 1500 }]);
    expect((await run("richgosite_ranking", { of: "complexes", by: "months_of_supply", region: "서울" })).env).toMatchObject({ ok: false });
  });
  it("the districts of a 시·도 by how their 매물 grew, with the count beside it, and no chart", async () => {
    const { env, data, bodies } = await run("richgosite_ranking", { of: "지역", by: "매물증감", region: "서울", months: 3, size: 5 }, () => ({ totalCount: 1, items: [place("성북구", "46.89", "2382")] }));
    expect(env.error).toBeUndefined();
    expect(bodies[0]).toMatchObject({ rankingType: "region", rankingCategory: "OPENGOODS_VOLUME_RATE", viewLevel: "SGG", period: "MONTH_3", sd: "서울", sgg: "", sort: "DESC", limit: 5, population: { min: 0 } });
    expect(data.rows).toEqual([{ region: "서울 성북구", listings_change: 46.89, listings: 2382 }]);
    expect(env.note).toContain("as of 2026-12-27");
  });
  it("the 동 of a 구 when a 구 is said; a 시·도 has no name of its own in the answer", async () => {
    expect((await run("richgosite_ranking", { of: "regions", by: "trades", region: "송파구" }, () => ({ totalCount: 0, items: [] }))).bodies[0]).toMatchObject({ viewLevel: "EMD", sd: "서울", sgg: "송파구", rankingCategory: "TRANSACTION_VOLUME" });
    const { data, bodies } = await run("richgosite_ranking", { of: "regions", by: "미분양", level: "시도" }, () => ({ totalCount: 1, items: [{ sd: null, sgg: null, emd: null, value: "13001", bjdCode: "4100000000" }, { sd: null, value: "9", bjdCode: "1200000000" }] }));
    expect(bodies[0]).toMatchObject({ viewLevel: "SD", sd: "" }); expect(data.rows).toEqual([{ region: "경기", unsold: 13001 }, { region: "전남광주", unsold: 9 }]);
    const wards = await run("richgosite_ranking", { of: "regions", by: "미분양", region: "충남" }, () => ({ totalCount: 1, items: [{ sd: "충남", sgg: "천안시 서북구", emd: null, value: "6847", bjdCode: "4413300000" }] })); expect(wards.env.note).toContain("WHOLE 시");
    expect((await run("richgosite_ranking", { of: "regions", by: "미분양", region: "서울" }, () => ({ totalCount: 1, items: [{ sd: "서울", sgg: "강남구", emd: null, value: "0", bjdCode: "1168000000" }] }))).env.note).not.toContain("WHOLE 시");
  });
  it("complexes of a city of several 구, put in order together; age in years; 강원 under its older code", async () => {
    const home = (danji: string, value: string) => ({ danjiId: danji, danji, sd: "경기", sgg: "성남시", emd: "정자동", value, houseHolds: 1200 });
    const { data, bodies } = await run("richgosite_ranking", { of: "complexes", by: "전세가율", region: "성남시", households_min: 1000, pyeong: 34, size: 2 }, (b) => ({ totalCount: 1, items: [home(`${b.sgg}`, b.sgg.includes("41135") ? "60" : "50")] }));
    expect(bodies).toHaveLength(3); expect(bodies[0]).toMatchObject({ pyeong: ["RANGE_30"], households: { min: 1000 } }); expect(bodies[0].population).toBeUndefined();
    expect(data.rows.map((r: any) => r.jeonse_ratio)).toEqual([60, 50]);
    const old = await run("richgosite_ranking", { of: "단지", by: "연식", region: "춘천시" }, () => ({ totalCount: 1, items: [home("오래된집", "585")] }));
    expect(old.bodies[0]).toMatchObject({ sd: "강원", sgg: "춘천시", rankingCategory: "CONSTRUCT_YEAR" }); expect(old.data.rows[0].age).toBe(48.8);
  });
  it("says what it can rank by, and where a 동 has nothing smaller", async () => {
    const power = await run("richgosite_ranking", { of: "regions", by: "가격상승힘", level: "시도" }, () => ({ totalCount: 1, items: [{ sd: "경북", sgg: null, emd: "", value: "94", bjdCode: "4700000000" }] })); expect(power.bodies[0]).toMatchObject({ rankingCategory: "PRICE_RISE_POWER", viewLevel: "SD" }); expect(power.data.rows).toEqual([{ region: "경북", price_power: 94 }]); expect(power.env.note).toContain("not a fact");
    const cheap = await run("richgosite_ranking", { of: "regions", by: "cheap_to_jeonse", level: "시도" }, () => ({ totalCount: 1, items: [{ sd: "부산", sgg: "부산전체", emd: null, value: "8.32", bjdCode: "2600000000" }] })); expect(cheap.bodies[0]).toMatchObject({ rankingCategory: "UNDERVALUED_SCORE_JEONSE", period: "YEAR_5" }); expect(cheap.data.rows[0].region).toBe("부산");
    expect((await run("richgosite_ranking", { of: "regions", by: "affordability" }, () => ({ totalCount: 0, items: [] }))).bodies[0]).toMatchObject({ viewLevel: "SD" }); expect((await run("richgosite_ranking", { of: "regions", by: "affordability", level: "시군구" })).env).toMatchObject({ ok: false, error: expect.stringContaining("시도 only") });
    expect((await run("richgosite_ranking", { of: "complexes", by: "unsold" })).env).toMatchObject({ ok: false, error: expect.stringContaining("ranks complexes by listings") });
    expect((await run("richgosite_ranking", { of: "regions", by: "trades", region: "김포시 구래동" })).env).toMatchObject({ ok: false, error: expect.stringContaining("is a 동") });
  });
});

describe("richgosite_schools", () => {
  it("the 중학교 of a 구 by a kind of 고등학교, and the 고등학교 of a 시·도 by university", async () => {
    const one = (schoolName: string, value: number) => ({ schoolId: "S1", schoolName, value, bjdInfoDto: { sd: "서울", sgg: "송파구", emd: "잠실동" } });
    const { env, data, bodies } = await run("richgosite_schools", { region: "송파구", by: "과학고", size: 2 }, () => ({ totalCount: 2, items: [one("가중학교", 1.94), one("나중학교", 4.9)] }));
    expect(env.error).toBeUndefined(); expect(bodies[0]).toMatchObject({ rankingSchoolType: "MIDDLE_SCIENCE_GRADUATION_RATE", schoolType: "Middle", sd: "서울", sgg: "송파구", limit: 2 });
    expect(data.rows).toEqual([{ school: "나중학교", where: "서울 송파구 잠실동", percent: 4.9 }, { school: "가중학교", where: "서울 송파구 잠실동", percent: 1.9 }]);
    expect((await run("richgosite_schools", { region: "서울", by: "대학진학률" }, () => ({ totalCount: 0, items: [] }))).bodies[0]).toMatchObject({ schoolType: "High", sd: "서울", sgg: "" });
  });
});
