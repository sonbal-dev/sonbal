// valuemap, disco, hogangnono and datagokr_land_trades: land, buildings, 빌라 and what only 호갱노노 counts. The shapes were read from the sites on 2026-12-30.
import { describe, expect, it } from "vitest";
import { listedTwice } from "../../connectors/datagokr.js";
import { boxesOver, depositOf, lotOf, partsNamed , registerCall } from "../../connectors/valuemap.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { inTheirCase } from "../../src/connectors/input.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const dong = (districtCode: string, district: string, latitude: number, longitude: number) => ({ id: "x", districtCode, parentDistrictCode: `${districtCode.slice(0, 5)}00000`, district, address: `어디 ${district}`, depth: 3, latitude, longitude });
const GU: Record<string, unknown[]> = {
  "1111000000": Array.from({ length: 21 }, (_, i) => dong(`11110${String(101 + i)}00`, `종로${i + 1}동`, 37.57, 126.98)),
  "1168000000": [dong("1168010100", "역삼동", 37.4954, 127.0333), dong("1168010600", "대치동", 37.4992, 127.0634)],
  "1144000000": [dong("1144012300", "망원동", 37.556, 126.9019)],
  "4183000000": [dong("4183025021", "양평읍 양근리", 37.4917, 127.4876), dong("4183025026", "양평읍 백안리", 37.4958, 127.52), ...Array.from({ length: 20 }, (_, i) => dong(`41830310${30 + i}`, `먼면 ${i}리`, 37.2 + i * 0.08, 127.3 + (i % 5) * 0.12))],
};
const sale = (pnu: string, code: string, label: string, tradeDate: string, price: number, landPricePerSquareMeter: number, more = {}) => ({ targetId: pnu.slice(-6), type: { code: "TRADE", label: "실거래" }, propertyType: { code, label }, propertyTitle: label, pnu, latitude: 37.4954, longitude: 127.0333, priceVisible: true, price, landPricePerSquareMeter, buildingPricePerSquareMeter: null, landArea: 100, buildingTotalArea: null, partitionArea: null, partitionTradeCount: 0, tradeDate, ...more });
const villa = (pnu: string, p: number, y: string, more = {}) => ({ pnu, t: 2, p, d: 0, m: 0, ea: 40, sa: 45, la: "160.5", y, lur: `${y.slice(0, 4)}.${y.slice(4)}.18 00:00:00`, lat: 37.556, lng: 126.9019, cert_owner: "홍길동", ...more });
async function run(tool: string, args: Record<string, unknown>, o: { villas?: (q: URLSearchParams) => unknown[]; land?: unknown[]; leases?: unknown[] } = {}) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" }, respond: (r) => {
    const p = r.url.pathname, q = r.url.searchParams;
    if (p === "/api/properties/districts") return { status: 200, json: GU[q.get("parentDistrictCode")!] ?? [] };
    if (p.endsWith("/districts/polygons")) return { status: 200, json: { polygons: [[[[127.02, 37.49], [127.05, 37.49], [127.05, 37.51], [127.02, 37.51]]]] } };
    if (p === "/api/plus/item-groups" && q.get("districtCode") === "4183000000") return { status: 200, json: { count: 3, contents: [["양평군 양평읍 백안리", 300_000_000], ["양평군 서종면 수능리", 50_000_000], ["양평군 양평읍 양근리", 100_000_000]].map(([shortAddress, price], id) => ({ id, shortAddress, price, propertyType1: { label: "토지" } })) } };
    if (p === "/api/plus/item-groups") return { status: 200, json: { count: 34, contents: [{ id: 1, propertyType3: { label: "일반사무실" }, shortAddress: "강남구 대치동", price: 4_800_000, dealPartitionArea: 145.19, summaryAttributes: [{ title: "보증금", content: "6천" }, { title: "해당층", content: "4F" }], createDateTime: "2023-11-01 09:55:24" }] } };
    if (p === "/api/lots/markers") return { status: 200, json: [sale("1168010100108190008", "CB", "상업업무", "2023-10-03", 25_100_000_000, 77_325_940), sale("1168010100206020009", "LD", "토지", "2023-11-01", 900_000_000, 9_000_000), sale("1168010100100010000", "LD", "토지", "2022-01-05", 1, 1), sale("1165010800100010000", "LD", "토지", "2023-11-02", 1, 1)] };
    if (p.startsWith("/api/properties/lands/")) return { status: 200, json: { pnu: "1168010100108190008", address: "서울특별시 강남구 역삼동 819-8", roadAddress: "강남대로92길 15", land: { landArea: 324.6, landCategory: { code: "C08", label: "대" }, useDistrict: { code: "C22", label: "일반상업" }, officialPrice: 39540000, landUsePlans: [{ conflictStatus: "포함", useDistrictAreas: ["도시지역"] }] }, buildings: [{ buildingName: "가나빌딩", buildingTotalArea: 2953.32, floorCount: 15, purpose: { code: "C1", label: "교육연구", labelDetail: "교육연구시설" }, usingApprovalDate: "2025-11-10" }], tradeCases: [{ agent: { name: "홍길동", securePhone: "0504" } }] } };
    if (p.includes("/partitions/")) return { status: 200, json: { count: 0, contents: [] } };
    if (p.endsWith("/histories")) return { status: 200, json: { count: 1, contents: [{ tradePrice: 25_100_000_000, landArea: 324.6, landPricePerSquareMeter: 77_325_940, tradeDate: "2023-03-03", propertyTypeDetail: { code: "AF", label: "숙박" }, brokerageAgentType: { code: "AGENT", label: "중개거래" } }] } };
    if (p === "/home/hello/") return { status: 200, json: (o.villas ?? (() => [villa("1144012300104210016", 18000, "202310"), villa("1144012300104670025", 0, "202310"), villa("1144010100100010000", 9000, "202310")]))(q) };
    if (p === "/detail/get_recent_real_price/") return { status: 200, json: { status: "success", data: [{ pnu: "1144012300104210016", address: "서울특별시 마포구 망원동 421-16", price: 18000, deposit: 0, monthly: 0, type: 2, name: "아성", floor: "2", deal_type: "직거래", gbn: 1, full_date: "2023-10-18" }, { pnu: "1144012300103760013", address: "서울특별시 마포구 망원동 376-13", price: 0, deposit: 16000, monthly: 21, type: 2, name: "호호", floor: "2", gbn: 3, full_date: "2023-10-23" }] } };
    // The same clusters whatever the box: 역삼동 of 강남구, 수내동 of another city, and a village by its own name.
    if (p === "/api/map/academy/bounding") return { status: 200, json: { status: "success", data: [["역삼동", 367, 37.5, 127.035], ["수내동", 900, 37.5, 127.036], ["백안리", 8, 37.49, 127.49]].map(([regionName, academies_count, y, x], id) => ({ id, regionName, academies_count, sidoRank: 1, sigunguRank: 1, center: { x, y } })) } };
    if (p === "/api/v2/incomes/bounding") return { status: 200, json: { status: "success", data: { incomeClusters: [["11680101", "역삼동", 50], ["41135103", "수내동", 90]].map(([regionCode, shortName, m], id) => ({ id, regionCode, lat: 37.5, lng: 127.035, workers: 10, averageYearlyIncome: Number(m) * 1_000_000, content: { shortName } })) } } };
    if (p === "/api/v2/housing-fluctuations") return { status: 200, json: { status: "success", data: { records: [{ aptName: "처음", currentPrice: 12000, prevPrice: null, dateTrade: "2023-11-01T15:00:00.000Z" }, { aptName: "큰", currentPrice: 30000, prevPrice: 20000, dateTrade: "2023-11-01T15:00:00.000Z", prevDateTrade: "2023-10-01T15:00:00.000Z" }], isEnd: true } } };
    if (p === "/api/v2/housing-fluctuations/summary") {
      const none = q.get("from")! >= "2023-11-14", day = (d: string) => `2023-${d}T15:00:00.000Z`, rec = (aptName: string, currentPrice: number, prevPrice: number) => ({ aptName, dongName: "잠실동", privateArea: 84.9, currentPrice, prevPrice, priceDiff: Math.abs(currentPrice - prevPrice), dateTrade: day("11-01"), prevDateTrade: day("10-01") });
      return { status: 200, json: { status: "success", data: none ? { ascCount: 0, descCount: 0, unchangedCount: 0, totalCount: 0, asc: { records: [] }, desc: { records: [] }, top: { records: [] } } : { ascCount: 3, descCount: 1, unchangedCount: 2, totalCount: q.get("from") === "2023-01-01" ? 700 : 7, asc: { records: [rec("작은", 11000, 10000), rec("큰", 30000, 20000)] }, desc: { records: [rec("내린", 9000, 10000)] }, top: { records: [rec("큰", 30000, 20000)] } } } };
    }
    if (p === "/api/v2/negative-rents") return { status: 200, json: { status: "success", data: { list: q.get("page") === "1" ? [{ aptHash: "a", aptName: "샛별마을동성", deposit: 74000, depositDiff: 8000, py: 47, mergedNo: 4, floor: 12, date: "2023-10-03T15:00:00.000Z" }, { aptHash: "b", aptName: "시범우성", deposit: 55000, depositDiff: 52500, py: 72, mergedNo: 1, floor: 2, date: "2023-10-08T15:00:00.000Z" }, ...(o.leases ?? [])] : [] } } };
    if (p.includes("RTMSDataSvcRHRent")) return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item: [{ mhouseNm: "벽산", dealYear: 2023, dealMonth: 10, dealDay: 23, deposit: "9,000", floor: 3, monthlyRent: 0, contractType: "신규", preDeposit: " " }] }, totalCount: 1 } } } };
    if (p === "/api/v2/searches/new") return { status: 200, json: { data: { matched: { apt: { list: [{ id: "bbbbb", name: "파크리오", address: "송파구 신천동" }, { id: "aAh37", name: "헬리오시티", address: "송파구 가락동 913", household: 9510, start_date: "2018-12-27T15:00:00.000Z" }] } } } } };
    if (p.endsWith("/visitor")) return { status: 200, json: { data: { list: Array.from({ length: 14 }, (_, i) => ({ date: `2023-10-${String(i + 1).padStart(2, "0")}T15:00:00.000Z`, total: i < 7 ? 10 : 20 })) } } };
    if (p === "/api/v2/ranks/popular") return { status: 200, json: { data: { overall: [{ rank: 1, visitor: 7215, hash: "1T2af", regionName: "서울특별시 강남구 대치동", name: "은마" }, ...(q.get("regionCode") === "1168010600" ? [] : [{ rank: 2, visitor: Number(q.get("regionCode")!.slice(5, 8)) * 100, hash: `h${q.get("regionCode")}`, regionName: "서울특별시 강남구", name: `동 ${q.get("regionCode")}` }])], period: { startDate: "2023-10-01T15:00:00.000Z", endDate: "2023-10-08T14:59:59.999Z" } } } };
    if (p.includes("RTMSDataSvcAptRent")) { const item = [{ aptNm: "시범우성", dealYear: 2023, dealMonth: 10, dealDay: 9, deposit: "55,000", floor: 2, monthlyRent: 0, contractType: "갱신", preDeposit: "52,000" }, { aptNm: "이매촌(한신)", dealYear: 2023, dealMonth: 10, dealDay: 9, deposit: "55,000", floor: 2, monthlyRent: 0, contractType: "신규", preDeposit: " " }, { aptNm: "샛별동성", dealYear: 2023, dealMonth: 10, dealDay: 4, deposit: "74,000", floor: 12, monthlyRent: 0, contractType: "신규", preDeposit: " " }, { aptNm: "샛별동성", dealYear: 2023, dealMonth: 10, dealDay: 4, deposit: "74,000", floor: 12, monthlyRent: 30, contractType: "갱신", preDeposit: "1" }]; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: 4 } } } }; }
    if ((p.includes("RTMSDataSvcNrgTrade") && o.land === undefined) || p.includes("RTMSDataSvcSHTrade")) return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: "", totalCount: 0 } } } };
    if (p.includes("RTMSDataSvcLandTrade") || p.includes("RTMSDataSvcAptTrade") || p.includes("RTMSDataSvcNrgTrade")) { const item = o.land ?? []; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; }
    return undefined;
  } });
  const [id, name] = [tool.slice(0, tool.indexOf("_")), tool.slice(tool.indexOf("_") + 1)], t = c.registry.get(id)!.module.tools![name]!;
  const env = await t.handler(inTheirCase(args, t.input ?? {}) as Record<string, unknown>, c.pipeline.context(id, undefined, { tool, session: TEST_SESSION, mode: "get" }));
  return { env, data: env.data as any, asked: c.requests.map((r) => r.url) };
}

describe("valuemap", () => {
  it("reads a lot's number out of its pnu, 산 too, and covers an area with maps the site accepts", () => {
    expect([lotOf("1168010100108190008"), lotOf("4183025028200120000")]).toEqual(["819-8", "산 12"]);
    const boxes = boxesOver([{ y: 37.4, x: 127 }, { y: 37.41, x: 127.01 }, { y: 37.8, x: 127 }]);
    expect(boxes).toHaveLength(2);
    for (const b of boxes) { expect((b.north - b.south) * 111).toBeLessThan(8); expect((b.east - b.west) * 88).toBeLessThan(8); }
  });
  it("gives the sales of a 동 by the words people use, with address, without its neighbours and days not asked", async () => {
    const { env, data, asked } = await run("valuemap_trades", { region: "강남구 역삼동", kinds: ["땅", "꼬마빌딩"], zone: ["계획관리지역"], jimok: ["밭"], from: "2023-01-01", price_min: 100_000_000 });
    expect(env.error).toBeUndefined();
    expect(data).toMatchObject({ total: 2, rows: [{ date: "2023-11-01", address: "역삼동 산 602-9", kind: "토지", price: 900_000_000, per_land_pyeong: 29_752_065 }, { address: "역삼동 819-8", kind: "상업업무" }] });
    const q = asked.find((u) => u.pathname === "/api/lots/markers")!.searchParams;
    expect([q.get("propertyTypes"), q.get("useDistricts"), q.get("landCategories"), q.get("tradeYears"), q.get("startTradePrice"), q.get("leftBottomPointX")]).toEqual(["LAND,BUILDING", "C64", "C01", "2023", "100000000", "127.020000"]);
  });
  it("understands a 동 of several 가, a 읍 without the word, a 리, and none for a name that is not there", () => {
    const every = ["성수동1가", "성수동2가", "송정동", "을지로1가", "을지로2가", "명륜1가", "애월읍 고내리", "애월읍 곽지리", "역삼동"].map((name, i) => ({ code: String(i), name, y: 0, x: 0 }));
    const said = (s: string): string[] => partsNamed(every, s).map((d) => d.name);
    expect(said("성수동")).toEqual(["성수동1가", "성수동2가"]); expect(said("성수동2가")).toEqual(["성수동2가"]); expect(said("을지로")).toEqual(["을지로1가", "을지로2가"]);
    expect(said("명륜")).toEqual(["명륜1가"]); expect(said("애월")).toEqual(["애월읍 고내리", "애월읍 곽지리"]); expect(said("곽지리")).toEqual(["애월읍 곽지리"]); expect(said("역삼")).toEqual(["역삼동"]); expect(said("없는동")).toEqual([]);
  });
  it("marks a sale that the ministry has as cancelled, and leaves it out of the medians; one signed again the same day stands", async () => {
    const undone = { dealYear: 2023, dealMonth: 11, dealDay: 1, dealAmount: "90,000", cdealType: "O", cdealDay: "23.11.20" };
    const { env, data } = await run("valuemap_trades", { region: "강남구 역삼동", kinds: ["토지"], from: "2023-01-01" }, { land: [undone] });
    expect(env.error).toBeUndefined(); const row = data.rows.find((r: { date: string }) => r.date === "2023-11-01");
    expect(row).toMatchObject({ cancelled: "2023-11-20", price: 900_000_000 }); expect(env.note).toContain("1 of them CANCELLED"); expect(data.by_kind.find((k: { kind: string }) => k.kind === "토지")?.sales ?? 0).toBe(0);
    const again = await run("valuemap_trades", { region: "강남구 역삼동", kinds: ["토지"], from: "2023-01-01" }, { land: [undone, { ...undone, cdealType: " ", cdealDay: " " }] });
    expect(again.env.note).not.toContain("CANCELLED"); expect(JSON.stringify(again.data)).not.toContain("cancelled");
  });
  it("disco: says first that shops are sold unit by unit and where every one is, and nothing of it for land", async () => {
    const shops = await run("disco_sales", { region: "마포구 망원동", kinds: ["상가"], from_year: 2022 }, { villas: () => [] });
    expect(shops.env.note).toMatch(/^NOT the sales of 상가 and 사무실/); expect(shops.env.note).toMatch(/datagokr_shop_trades\(\{"region":"[^"]*마포구","dong":"망원동","part":"unit","from":"202201","to":"202311"\}\)/);
    expect((await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"] }, { villas: () => [] })).env.note).not.toContain("NOT the sales of");
    const there = await run("valuemap_trades", { region: "강남구 역삼동", kinds: ["상가"], from: "2023-01-01" }); expect(there.env.note).toMatch(/^NOT the sales of 상가.*datagokr_shop_trades\(\{"region":"[^"]*강남구","dong":"역삼동","part":"unit","from":"202301","to":"2023\d\d"\}\)/); expect(there.env.note).not.toContain("disco_sales({kinds");
  });
  it("disco: marks a sale cancelled afterwards by its month, price and size, and keeps it out of the medians", async () => {
    const lots = () => [villa("1144012300104210016", 15966, "202310", { t: 1, la: 1349 }), villa("1144012300104220000", 20000, "202310", { t: 1, la: 500 })];
    const undone = { dealYear: 2023, dealMonth: 10, dealDay: 24, dealAmount: "15,966", dealArea: 1349, cdealType: "O", cdealDay: "23.11.10" };
    const { env, data } = await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"] }, { villas: lots, land: [undone] });
    expect(data.rows.map((r: any) => [r.price, r.cancelled]).sort()).toEqual([[159_660_000, "2023-11-10"], [200_000_000, undefined]]);
    expect(data.by_kind).toMatchObject([{ kind: "토지", lots: 1, median_price: 200_000_000 }]); expect(env.note).toContain("1 of them CANCELLED");
    const again = await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"] }, { villas: lots, land: [undone, { ...undone, cdealType: " ", cdealDay: " " }] }); expect(again.env.note).not.toContain("CANCELLED");
  });
  it("disco: an 아파트 has its name and its cancelled sale from the ministry too", async () => {
    const lots = () => [villa("1144012300104210000", 90000, "202310", { t: 3, ea: 84.9 }), villa("1144012300104220000", 80000, "202310", { t: 6, ea: 59.9 })];
    const land = [{ dealYear: 2023, dealMonth: 10, dealDay: 24, dealAmount: "90,000", excluUseAr: 84.9, aptNm: "성원", cdealType: "O", cdealDay: "23.11.10" }, { dealYear: 2023, dealMonth: 10, dealDay: 2, dealAmount: "80,000", excluUseAr: 59.9, aptNm: "메세나폴리스", cdealType: " ", cdealDay: " " }];
    const { env, data } = await run("disco_sales", { region: "마포구 망원동", kinds: ["아파트"], sort: "dearest" }, { villas: lots, land });
    expect(data.rows).toMatchObject([{ name: "성원", kind: "아파트", cancelled: "2023-11-10" }, { name: "메세나폴리스", kind: "주상복합", date: "2023-10-02" }]); expect(data.by_kind).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "아파트", lots: 0 })])); expect(env.note).toContain("1 of them CANCELLED");
  });
  it("disco: of several complexes with one price and size in a month, the ministry's sale of the same lot is meant", async () => {
    const lots = () => [villa("1144012300103780001", 90000, "202310", { t: 3, ea: 84.9 }), villa("1144012300102260000", 15966, "202310", { t: 1, la: 1349 })];
    const sale = (more: object) => ({ dealYear: 2023, dealMonth: 10, dealDay: 24, dealAmount: "90,000", excluUseAr: 84.9, dealArea: 1349, cdealType: " ", cdealDay: " ", umdNm: "망원동", ...more }), gone = { cdealType: "O", cdealDay: "23.11.10" };
    const other = sale({ aptNm: "다른단지", jibun: 500, dealDay: 3, umdNm: "성산동" }), beside = sale({ aptNm: "옆단지", jibun: "378", dealDay: 5 });
    const of = async (kind: string, land: object[]) => (await run("disco_sales", { region: "마포구 망원동", kinds: [kind] }, { villas: lots, land })).data.rows.find((r: any) => r.kind === kind);
    expect(await of("아파트", [other, beside, sale({ aptNm: "성원", jibun: "378-1" })])).toMatchObject({ name: "성원", date: "2023-10-24" });
    // One cancelled does not stand because another complex was sold at that price.
    expect(await of("아파트", [other, sale({ aptNm: "성원", jibun: "378-1", ...gone })])).toMatchObject({ name: "성원", cancelled: "2023-11-10" });
    expect(await of("아파트", [other])).not.toHaveProperty("name");
    // Land is told with its lot half hidden.
    const plot = (jibun: string, jimok: string, dealDay: number) => sale({ dealAmount: "15,966", jibun, jimok, dealDay });
    expect(await of("토지", [plot("2**", "답", 7), plot("3**", "대", 8), plot("2*", "전", 9), plot("산2**", "임야", 10)])).toMatchObject({ jimok: "답", date: "2023-10-07" });
  });
  it("disco: takes 지목, 용도지역 and the day from the ministry's contract, and keeps a 지목", async () => {
    const lots = () => [villa("1144012300104210016", 15966, "202310", { t: 1, la: 1349 }), villa("1144012300104220000", 20000, "202310", { t: 1, la: 500 })];
    const deal = (dealAmount: string, dealArea: number, more = {}) => ({ dealYear: 2023, dealMonth: 10, dealDay: 24, dealAmount, dealArea, cdealType: " ", dealingGbn: "직거래", landUse: "계획관리지역", jimok: "전", shareDealingType: " ", ...more });
    // Two contracts of one month, price and size that differ in the 지목: it is not told.
    const land = [deal("15,966", 1349), deal("20,000", 500, { jimok: "대", shareDealingType: "지분" }), deal("20,000", 500, { jimok: "임야", shareDealingType: "지분" })];
    const { data } = await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"], sort: "cheapest" }, { villas: lots, land });
    expect(data.rows[0]).toMatchObject({ date: "2023-10-24", jimok: "전", zone: "계획관리지역", direct: true }); expect(data.rows[1]).toMatchObject({ share: true }); expect(data.rows[1].jimok).toBeUndefined();
    expect((await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"], jimok: ["밭"] }, { villas: lots, land })).data).toMatchObject({ total: 1, rows: [{ price: 159_660_000 }] });
    // A cancelled one that the 지목 leaves out is not counted among those told.
    const gone = await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"], jimok: ["전"] }, { villas: lots, land: [land[0], deal("20,000", 500, { jimok: "대", cdealType: "O", cdealDay: "23.11.10" })] }); expect(gone.env.note).not.toContain("CANCELLED");
    expect((await run("disco_sales", { region: "마포구 망원동", kinds: ["토지"], jimok: ["과수원"] }, { villas: lots, land })).env.note).toContain("there are: 전");
  });
  it("disco: a whole district is one map, and 430 lots are not a full one", async () => {
    const many = Array.from({ length: 430 }, (_, i) => villa(`11110101001${String(i).padStart(4, "0")}0000`, 100, "202310"));
    const { env, data, asked } = await run("disco_sales", { region: "종로구" }, { villas: () => many }); expect(env.error).toBeUndefined();
    const maps = asked.filter((u) => u.pathname === "/home/hello/"); expect(maps).toHaveLength(1); expect(maps[0]!.searchParams.get("h")).toBe("3000"); expect(data.total).toBe(430);
  });
  it("refuses what it cannot do: a price in 만원, a county too wide, region and near together", async () => {
    expect((await run("valuemap_trades", { region: "강남구 역삼동", price_max: 50000 })).env).toMatchObject({ ok: false, error: expect.stringContaining("500000000") });
    expect((await run("valuemap_trades", { region: "양평군" })).env).toMatchObject({ ok: false, error: expect.stringContaining("양평읍"), next_steps: [expect.stringContaining('disco_sales({"region": "경기도 양평군"'), expect.stringContaining("datagokr_land_trades")] });
    expect((await run("valuemap_trades", { region: "강남구 역삼동", near: "강남역" })).env.ok).toBe(false);
    expect((await run("valuemap_trades", { region: "강남구 없는동" })).env).toMatchObject({ ok: false, error: expect.stringContaining("대치동") });
  });
  it("매물 to let: the rent and the deposit, under the names the site has for 매물", async () => {
    expect(["1.3억", "5천", "1억 5천", "800만", "-"].map((content) => depositOf([{ title: "보증금", content }]))).toEqual([130_000_000, 50_000_000, 150_000_000, 8_000_000, null]);
    const { data, asked } = await run("valuemap_listings", { region: "서울", trade: "월세", kinds: ["상가", "창고"] });
    expect(data).toMatchObject({ total: 34, rows: [{ deposit: 60_000_000, rent: 4_800_000, unit_m2: 145.19 }] }); expect(data.rows[0]).not.toHaveProperty("price");
    const q = asked.at(-1)!.searchParams; expect(q.has("propertyTypes")).toBe(false); expect([q.get("leasePropertyTypes"), q.get("dealTypes"), q.get("districtCode")]).toEqual(["COMMERCIAL_BUILDING,FACTORY,WAREHOUSE", "MONTHLY_RENT", "1100000000"]);
  });
  it("매물 of a 읍, which the site has no code for, are those of its 군 with that 읍 in the address", async () => {
    const { env, data, asked } = await run("valuemap_listings", { region: "양평군 양평읍", trade: "매매", sort: "cheapest" });
    expect(asked.at(-1)!.searchParams.get("districtCode")).toBe("4183000000"); expect(env.error).toBeUndefined();
    expect(data.rows.map((r: { price: number }) => r.price)).toEqual([100_000_000, 300_000_000]); expect(data.total).toBe(2);
  });
  it("tells all of one lot without the agents", async () => {
    const { data, asked } = await run("valuemap_lot", { address: "강남구 역삼동 819-8" });
    expect(data).toMatchObject({ pnu: "1168010100108190008", land: { area_m2: 324.6, zone: "일반상업" }, buildings: [{ name: "가나빌딩", floors: 15, use: "교육연구시설", approved: "2025-11-10" }], sales: [{ date: "2023-03-03", price: 25_100_000_000 }] });
    expect(JSON.stringify(data)).not.toMatch(/홍길동|0504/);
    expect(asked.some((u) => u.pathname === "/api/properties/lands/1168010100108190008")).toBe(true);
  });
});

describe("disco", () => {
  it("gives what 빌라 were sold for: 만원 become 원, lets and other 동 are left out, no owner is named", async () => {
    const { env, data, asked } = await run("disco_sales", { region: "마포구 망원동", kinds: ["다세대"], price_max: 300_000_000 });
    expect(env.error).toBeUndefined();
    expect(data).toMatchObject({ total: 1, rows: [{ month: "2023-10", address: "망원동 421-16", kind: "빌라", price: 180_000_000, area_m2: 40, lot_m2: 160.5, per_pyeong: 14_876_033 }] });
    expect(JSON.stringify(data)).not.toContain("홍길동");
    const q = asked.find((u) => u.pathname === "/home/hello/")!.searchParams; expect([q.get("i"), q.get("m"), q.get("n"), q.get("k"), q.get("l")]).toEqual(["2", "1", "30000", "2022", "2023"]);
  });
  it("a house has its price for a 평 of the plot too", async () => {
    const { env, data } = await run("disco_sales", { region: "마포구 망원동", kinds: ["단독"] }, { villas: () => [villa("1144012300104210016", 200000, "202301", { t: 0, ea: 164.26, la: 330.5785 })] });
    expect(data).toMatchObject({ rows: [{ kind: "단독", per_land_pyeong: 20_000_000 }], by_kind: [{ median_per_land_pyeong: 20_000_000 }] }); expect(env.note).toContain("연면적");
  });
  it("단독 and 다가구, 아파트 and 주상복합 have numbers of their own at the site: 단독다가구 and 아파트 ask for both, and an answer names each", async () => {
    const lots = [villa("1144012300104210016", 200000, "202301", { t: 0, ea: 164.26, la: 330.5785 }), villa("1144012300104220000", 300000, "202302", { t: 10, ea: 300, la: 330.5785 }), villa("1144012300104230000", 90000, "202303", { t: 6, ea: 84 })];
    const { env, data, asked } = await run("disco_sales", { region: "마포구 망원동", kinds: ["단독다가구", "아파트"] }, { villas: () => lots }); expect(env.error).toBeUndefined();
    expect(asked.find((u) => u.pathname === "/home/hello/")!.searchParams.get("i")).toBe("0,10,3,6"); const one = await run("disco_sales", { region: "마포구 망원동", kinds: ["다가구주택", "주상복합"] }, { villas: () => lots }); expect(one.asked.find((u) => u.pathname === "/home/hello/")!.searchParams.get("i")).toBe("10,6");
    expect(data.by_kind).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "단독", lots: 1, median_per_land_pyeong: 20_000_000 }), expect.objectContaining({ kind: "다가구", lots: 1, median_per_land_pyeong: 30_000_000 }), expect.objectContaining({ kind: "주상복합", lots: 1 })]));
    expect(data.rows.map((r: { kind: string; per_land_pyeong?: number }) => [r.kind, r.per_land_pyeong])).toEqual(expect.arrayContaining([["다가구", 30_000_000], ["단독", 20_000_000], ["주상복합", undefined]]));
    expect((await run("disco_recent", { region: "마포구 망원동", kinds: ["다가구"] })).env.note).toContain("never a 다가구");
  });
  it("cuts a full map in four, as the site does not say that it left some out", async () => {
    let n = 0;
    const { data, asked } = await run("disco_sales", { region: "마포구 망원동" }, { villas: () => (n++ === 0 ? Array.from({ length: 3000 }, (_, i) => villa(`11440123001${String(i).padStart(4, "0")}0000`, 100, "202310")) : [villa(`114401230019${n}000000`.padEnd(19, "0"), 100, "202310")]) });
    expect(asked.filter((u) => u.pathname === "/home/hello/")).toHaveLength(5);
    expect(data.total).toBe(3004);
  });
  it("gives the newest contracts of a 동 one by one", async () => {
    expect((await run("disco_recent", { region: "마포구 망원동", trade: "월세" })).data).toMatchObject({ rows: [{ trade: "monthly", deposit: 160_000_000, rent: 210_000, name: "호호" }] });
    expect((await run("disco_recent", { region: "마포구 망원동", trade: "매매" })).data).toMatchObject({ rows: [{ trade: "sale", price: 180_000_000 }] });
    // More 동 than one are read one after another, each by its own address; too many are refused with what has them all.
    const two = await run("disco_recent", { region: "강남구", kinds: ["토지"] }), lists = two.asked.filter((u) => u.pathname === "/detail/get_recent_real_price/");
    expect(lists.map((u) => u.searchParams.get("address"))).toEqual(["서울특별시 강남구 역삼동", "서울특별시 강남구 대치동"]);
    expect((await run("disco_recent", { region: "종로구" })).env).toMatchObject({ ok: false, next_steps: [expect.stringContaining('disco_sales({"region": "서울특별시 종로구"')] });
  });
});

describe("hogangnono", () => {
  it("new_trades: the newest day that has any, up of up and down, the largest rise first", async () => {
    const { env, asked } = await run("hogangnono_new_trades", {}), q = asked.filter((r) => r.pathname.endsWith("/summary")).map((r) => r.searchParams); expect(env.error).toBeUndefined();
    expect(q.at(-1)!.get("to")).toBe("2023-11-13"); expect(q.at(-1)!.has("regionCode")).toBe(false);
    expect(env.data).toMatchObject({ trades: 7, up: 3, down: 1, same: 2, up_percent: 75, rows: [{ name: "큰", change_percent: 50, traded: "2023-11-02" }, { name: "처음", "before_만원": null, change_percent: null }] }); expect(env.note).toContain("2 of the 7");
    const many = (await run("hogangnono_new_trades", { region: "서울", from: "2023-01-01", to: "2023-09-30" })).env.data; expect(many).toMatchObject({ trades: 700, rises: [{ name: "큰" }, { name: "작은" }], falls: [{ name: "내린", change_percent: -10 }] });
  });
  it("new_trades: a 시·도, a 시 of several 구 and 광주's five 구 by their codes; months one by one, and not too many", async () => {
    const codes = async (region: string) => [...new Set((await run("hogangnono_new_trades", { region, from: "2023-09-01", to: "2023-09-30" })).asked.map((r) => r.searchParams.get("regionCode")).filter(Boolean))];
    expect(await codes("서울")).toEqual(["11"]); expect(await codes("성남시")).toEqual(["4113"]); expect(await codes("송파구")).toEqual(["11710"]); expect(await codes("광주")).toHaveLength(5);
    const { env } = await run("hogangnono_new_trades", { from: "2023-08-15", to: "2023-10-03", by: "month" }); expect((env.data as { periods: unknown[] }).periods).toMatchObject([{ from: "2023-08-15", to: "2023-08-31" }, { from: "2023-09-01", to: "2023-09-30" }, { from: "2023-10-01", to: "2023-10-03" }]);
    expect((await run("hogangnono_new_trades", { from: "2023-08-15", to: "2023-10-03", by: "day" })).env.error).toContain("at most 14");
  });
  it("학원가 and 연봉 of a 구 or 군 are of the whole of it and of nothing beside it, a wide one in parts", async () => {
    const gu = await run("hogangnono_academies", { near: "강남구" }); expect(gu.env.error).toBeUndefined(); expect(gu.data.rows).toMatchObject([{ dong: "역삼동", academies: 367 }]); expect(gu.data.rows).toHaveLength(1); expect(gu.env.note).toContain("강남구, the whole of it"); expect(gu.data.rows[0]).not.toHaveProperty("metres");
    expect((await run("hogangnono_incomes", { near: "강남구" })).data.rows).toEqual([{ dong: "역삼동", average_yearly_pay: 50_000_000, workers: 10 }]);
    const near = await run("hogangnono_academies", { near: "37.5,127.035", within_m: 1000 }); expect(near.data.rows).toMatchObject([{ dong: "수내동", metres: 88 }, { dong: "역삼동", metres: 0 }]);
    expect((await run("hogangnono_academies", { near: "중구" })).env).toMatchObject({ ok: false, error: expect.stringContaining("stands for") });
  });
  it("valuemap_trades of a 군 too wide points to the kinds asked for", async () => {
    const env = (await run("valuemap_trades", { region: "양평군", kinds: ["공장창고", "상가"] })).env, all = JSON.stringify(env);
    if (env.ok) throw new Error("양평군 fits"); expect((env.next_steps as string[]).join()).toContain('"kinds": ["공장창고","상가사무실"]'); expect(all).not.toContain("datagokr_land_trades");
    expect(JSON.stringify((await run("valuemap_trades", { region: "양평군" })).env)).toContain("datagokr_land_trades");
  });
  it("역전세: the largest fall first, with the deposit before, on Korean days", async () => {
    const { data, asked } = await run("hogangnono_reversed_leases", { region: "성남시 분당구" });
    expect(data).toMatchObject({ total: 2, rows: [{ name: "시범우성", date: "2023-10-09", "deposit_만원": 55000, "before_만원": 107500, contract: "갱신", "renewed_from_만원": 52000 }, { name: "샛별마을동성", contract: "신규", "renewed_from_만원": null }], contracts: { new: 1, renewed: 1, renewed_for_more: 1, renewed_for_less: 0, not_known: 0 } });
    expect(asked[0]!.searchParams.get("regionCode")).toBe("4113500000");
    expect((await run("hogangnono_reversed_leases", { region: "성남시" })).env.ok).toBe(false);
    // The ministry has the lease of 샛별동성 a second time, with 30만 a month.
    const half = await run("hogangnono_reversed_leases", { region: "성남시 분당구" }), marked = half.data.rows.filter((r: Record<string, unknown>) => "with_monthly_rent_만원" in r); expect(marked).toMatchObject([{ "deposit_만원": 74000, "with_monthly_rent_만원": 30, contract: "신규" }]); expect(half.env.note).toContain("do not name it as a 역전세");
    // The leases of 연립 are asked for only where one is not among those of 아파트.
    expect(asked.some((u) => u.pathname.includes("RTMSDataSvcRHRent"))).toBe(false);
    const villa = await run("hogangnono_reversed_leases", { region: "성남시 분당구" }, { leases: [{ aptHash: "v", aptName: "벽산빌리지", deposit: 9000, depositDiff: 850, py: 24, mergedNo: 1, floor: 3, date: "2023-10-22T15:00:00.000Z" }] });
    expect(villa.data.rows.find((r: any) => r.name === "벽산빌리지")).toMatchObject({ contract: "신규" });
    // A lease the ministry lists twice is one lease.
    const lot = { aptHash: "v", aptName: "벽산빌리지", deposit: 9000, depositDiff: 850, py: 24, mergedNo: 1, floor: 3, date: "2023-10-22T15:00:00.000Z" }, two = await run("hogangnono_reversed_leases", { region: "성남시 분당구" }, { leases: [lot, { ...lot }] });
    expect(two.data.rows.filter((r: any) => r.name === "벽산빌리지")).toHaveLength(1); expect(two.env.note).toContain("1 listed twice");
  });
  it("visitors: the complex of the very name, and the week against the one before", async () => {
    expect((await run("hogangnono_visitors", { complex: "헬리오시티" })).data).toMatchObject({ complex: { id: "aAh37", built: "2018-12" }, last_7_days: 140, the_7_before: 70, days: expect.arrayContaining([{ date: "2023-10-02", visitors: 10 }]) });
    // The site offers complexes that share a syllable when it has none of the name.
    expect((await run("hogangnono_visitors", { complex: "없는단지이름" })).env).toMatchObject({ ok: false, error: expect.stringContaining("파크리오") });
  });
  it("outside_buyers: the official share of the sales beside each district, and the official order of the newest month", async () => {
    const counts = (at: string, all: number, seoul: number, other: number) => [["500001", all], ["500004", seoul], ["500005", other]].map(([CLS_ID, DTA_VAL]) => ({ GRP_FULLNM: at, CLS_ID: Number(CLS_ID), DTA_VAL }));
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "rone.default.api_key": "fakeRoneKey1234567890" }, respond: (r) => {
      if (r.url.pathname.endsWith("/region-ranks")) return { status: 200, json: { status: "success", data: [["인천광역시 강화군", 40.35, 57], ["충청북도 청주시 상당구", 30, 100], ["없는도 없는군", 9, 9]].map(([region, percent, total]) => ({ region, percent, total, seoul: 7, etc: 16, diffPercent: 1, date: "2023-09-01" })) } };
      const row = r.url.searchParams.get("WRTTIME_IDTFR_ID") === "202309" ? [...counts("인천>강화군", 13, 0, 0), ...counts("충북>청주시", 90, 9, 9), ...counts("충북>청주시>상당구", 40, 2, 8)] : [...counts("인천", 900, 90, 90), ...counts("인천>강화군", 13, 13, 0), ...counts("충북>청주시>상당구", 50, 5, 5), ...counts("서울>송파구", 200, 0, 50)];
      return { status: 200, json: { SttsApiTblData: [{ head: [{ list_total_count: row.length }] }, { row }] } };
    } });
    const ctx = c.pipeline.context("hogangnono", undefined, { tool: "hogangnono_outside_buyers", session: TEST_SESSION, mode: "get" }), env = await c.registry.get("hogangnono")!.module.tools!.outside_buyers!.handler({}, ctx); expect(env.error).toBeUndefined();
    expect(env.data).toMatchObject({ official: { source: expect.stringContaining("한국부동산원"), month: "2023-10", rows: [{ region: "서울 송파구", percent: 25, from_seoul: 0, from_elsewhere: 50, sales: 200 }, { region: "충북 청주시 상당구", percent: 20 }] }, rows: [{ percent: 40.35, official_percent: 0, official_sales: 13 }, { official_percent: 25, official_sales: 40 }, { official_percent: null }] });
    expect((env.data as { official: { rows: unknown[] } }).official.rows).toHaveLength(2); expect(env.note).toContain("Answer from official");
  });
  it("popular: the country, one 동, or a 구 with its 동 put together by visitors", async () => {
    expect((await run("hogangnono_popular", { region: "강남구 대치동", when: "지난주" })).asked.at(-1)!.search).toBe("?rankDateType=4&regionCode=1168010600");
    const gu = await run("hogangnono_popular", { region: "강남구" }), list = (gu.env.data as { rows: Array<{ rank: number; visitors: number; id: string }> }).rows;
    expect(gu.env.note).toMatch(/its \d+ 동 are put together/); expect(list.filter((r) => r.id === "1T2af")).toHaveLength(1);
    expect(list.map((r) => r.visitors)).toEqual(list.map((r) => r.visitors).sort((x, y) => y - x)); expect(list.map((r) => r.rank)).toEqual(list.map((_, i) => i + 1));
    // Too many 동 for one call: what to ask instead, never an empty list.
    expect((await run("hogangnono_popular", { region: "종로구" })).env).toMatchObject({ ok: false, error: expect.stringContaining("too many for one call"), next_steps: expect.arrayContaining([expect.stringContaining('"where": {"region": "~종로구"}')]) });
  });
});

describe("datagokr_shop_trades", () => {
  const shop = (dealAmount: string, more = {}) => ({ umdNm: "성수동2가", dealAmount, jibun: "273-55", buildingType: "집합", buildingUse: "제2종근린생활", buildingAr: 33.05785, plottageAr: " ", floor: 1, buildYear: 2020, landUse: "준공업", shareDealingType: " ", cdealType: " ", dealYear: 2023, dealMonth: 10, dealDay: 26, dealingGbn: "중개거래", ...more });
  const list = [shop("85,000"), shop("40,000", { floor: 3 }), shop("30,000", { floor: " " }), shop("99,000", { cdealType: "O" }), shop("2,700,000", { buildingType: "일반", floor: " ", jibun: "3**", buildingAr: 330.5785, plottageAr: 165.28925, dealDay: 28 })];
  it("tells units and whole buildings apart, with the price for a 평 of floor and of land", async () => {
    const { env, data, asked } = await run("datagokr_shop_trades", { region: "성동구", dong: "성수동2가", from: "202310", to: "202310" }, { land: list });
    expect(asked[0]!.pathname).toContain("RTMSDataSvcNrgTrade"); expect(asked[0]!.searchParams.get("LAWD_CD")).toBe("11200");
    expect(data.summary).toEqual({ contracts: 4, unit: { contracts: 3, median_man_won: 40_000, median_per_pyeong_man_won: 4000 }, whole: { contracts: 1, median_man_won: 2_700_000, median_per_pyeong_man_won: 27_000, median_per_land_pyeong_man_won: 54_000 } });
    expect(data.rows[0]).toMatchObject({ date: "2023-10-28", part: "whole", land_m2: 165.28925 }); expect(env.note).toMatch(/1 cancelled/); expect(env.note).toContain("valuemap_trades has it");
  });
  it("one floor of the units, and says how many have none told", async () => {
    const { env, data } = await run("datagokr_shop_trades", { region: "성동구", from: "202310", to: "202310", part: "unit", floor: 1 }, { land: list });
    expect(data.rows).toHaveLength(1); expect(data.rows[0]).toMatchObject({ price_man_won: 85_000, floor: 1 }); expect(env.note).toContain("1 units have no floor");
  });
});
describe("datagokr_land_trades", () => {
  const land = (umdNm: string, dealArea: number, dealAmount: string, more = {}) => ({ umdNm, dealArea, dealAmount, jibun: "2*", jimok: "임야", landUse: "계획관리지역", shareDealingType: " ", cdealType: " ", dealYear: 2023, dealMonth: 10, dealDay: 15, dealingGbn: "직거래", ...more });
  const list = [land("양평읍 백안리", 364, "6,500"), land("양평읍 양근리", 362, "40,000", { jimok: "대", landUse: "자연녹지지역" }), land("양평읍 백안리", 3, "100", { shareDealingType: "지분" }), land("양평읍 백안리", 500, "9,000", { cdealType: "O" })];
  it("keeps to a 읍, 지목 and 용도지역, without shares and cancelled sales, and says so", async () => {
    const { env, data, asked } = await run("datagokr_land_trades", { region: "양평군", dong: "양평읍", zone: "계획관리지역", jimok: "산", from: "202310", to: "202310" }, { land: list });
    expect(data).toMatchObject({ summary: { contracts: 1, median_per_pyeong_man_won: 59 }, rows: [{ date: "2023-10-15", dong: "양평읍 백안리", area_m2: 364, price_man_won: 6500 }] });
    expect(env.note).toMatch(/1 sales of a share/); expect(env.note).toMatch(/1 cancelled/);
    expect(asked[0]!.searchParams.get("LAWD_CD")).toBe("41830");
    expect((await run("datagokr_land_trades", { region: "양평군", dong: "양근리", from: "202310", to: "202310", shares: true }, { land: list })).data.rows).toHaveLength(1);
    const own = await run("datagokr_land_trades", { region: "양평군", from: "202310", to: "202310" }, { land: [...list, land("양평읍 백안리", 330.5785, "9,000", { dealingGbn: "중개거래" })] });
    expect(own.data.summary.by_zone).toEqual([{ zone: "계획관리지역", contracts: 2, median_per_pyeong_man_won: 75, by_agent: 1, median_by_agent: 90 }, { zone: "자연녹지지역", contracts: 1, median_per_pyeong_man_won: expect.any(Number), by_agent: 0 }]);
  });
});

describe("datagokr_apt_rents", () => {
  it("says how many rows are a lease listed twice", () => {
    const row = { aptSeq: "1", aptNm: "매화마을", dealDay: 12, floor: 7, excluUseAr: 58.71, deposit: "25,000", monthlyRent: 0 }, of = (item: unknown): any => ({ ok: true, data: { response: { body: { items: { item } } } }, note: "n" });
    expect(listedTwice(of([{ ...row, contractType: " " }, { ...row, contractType: "신규" }, { ...row, floor: 8 }])).note).toContain("1 of these 3 rows");
    expect(listedTwice(of([row, { ...row, monthlyRent: 10 }])).note).toBe("n"); expect(listedTwice(of(row)).note).toBe("n");
  });
});

it("a 동 of several cities is refused with every one of them, in one request", async () => {
  const at = (address_name: string, b_code: string) => ({ address_name, address: { address_name, b_code } });
  // The order Kakao gives them in: 해운대구 comes fifteenth, and an 행정동 has no code.
  const places = [at("서울 성동구 송정동", "1120011800"), at("충북 청주시 흥덕구 송정동", "4311311600"), at("충북 청주시 흥덕구 봉명2.송정동", ""), ...Array.from({ length: 9 }, (_, i) => at(`경기 어떤${i}시 송정동`, `4${150 + i}011000`)), at("부산 해운대구 송정동", "2635010800")];
  const sent: string[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" }, respond: (r) => { sent.push(r.url.pathname); return { status: 200, json: r.url.pathname.endsWith("/address.json") ? { meta: {}, documents: places.slice(0, Number(r.url.searchParams.get("size"))) } : [] }; } });
  const env = await c.registry.get("valuemap")!.module!.tools!.trades!.handler({ region: "송정동", kinds: ["토지"], size: 5, skip: 0 }, c.pipeline.context("valuemap", undefined, { tool: "valuemap_trades", session: TEST_SESSION, mode: "get" }));
  expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(env.error).toContain("송정동 is in 12 places"); expect(env.error).toContain("부산 해운대구 송정동"); expect(env.error).not.toContain("봉명2");
  expect(env.next_steps).toContain('region: "충북 청주시 흥덕구 송정동"'); expect(sent).toHaveLength(1);
});

it("the register's call is filled in from the lot number, a mountain lot too", () => {
  expect(registerCall("3014010100101450001")).toContain('"sigunguCd": "30140", "bjdongCd": "10100", "platGbCd": "0", "bun": "0145", "ji": "0001"');
  expect(registerCall("4183025021200120000")).toContain('"platGbCd": "1", "bun": "0012", "ji": "0000"');
});
