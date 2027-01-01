// datagokr_home_deals: villas, officetels and houses, whose official records had no tool (only apartments had).
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const rent = (umdNm: string, deposit: string | number, monthlyRent: number, more = {}) => ({ umdNm, deposit, monthlyRent, excluUseAr: 30, mhouseNm: "Villa", dealYear: 2026, dealMonth: 10, dealDay: 3, floor: 2, buildYear: 2018, ...more });
async function homes(items: unknown, total?: number) {
  const seen: URL[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" },
    respond: (req) => { seen.push(new URL(req.url)); const list = Array.isArray(items) ? items : items === undefined ? [] : [items];
      return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item: items }, totalCount: total ?? list.length } } } }; } });
  return { seen, ask: (args: Record<string, unknown>) => core.registry.get("datagokr")!.module.tools!.home_deals!.handler({ from: "202610", to: "202610", ...args }, core.pipeline.context("datagokr", undefined, GET)) };
}

describe("datagokr_home_deals", () => {
  it("without the approval for 빌라 매매 it names what has one building's trades", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" }, respond: () => ({ status: 403, text: "<OpenAPI_ServiceResponse><cmmMsgHeader><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>" }) });
    const env = await core.registry.get("datagokr")!.module.tools!.home_deals!.handler({ region: "서울 마포구", dong: "망원동", home: "villa", kind: "sale", from: "202610", to: "202610" }, core.pipeline.context("datagokr", undefined, GET));
    expect(env).toMatchObject({ ok: false, error: expect.stringContaining("활용신청"), next_steps: [expect.stringContaining('disco_sales({"region": "서울 마포구 망원동"'), expect.stringContaining("naverland_villa"), expect.stringContaining('"near": "망원동"')] });
  });
  it("gives the mean and the median jeonse of a dong, apart from monthly rents", async () => {
    const { ask, seen } = await homes([rent("화곡동", "20,000", 0), rent("화곡동", "30,000", 0), rent("화곡동", 10000, 0), rent("화곡동", "2,000", 90), rent("등촌동", "99,000", 0)]);
    const env = await ask({ region: "서울 강서구", home: "villa", kind: "rent", dong: "화곡동" }), d = env.data as any;
    expect(env.error).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.pathname).toBe("/1613000/RTMSDataSvcRHRent/getRTMSDataSvcRHRent");
    expect(seen[0]!.searchParams.get("LAWD_CD")).toBe("11500");
    expect(d.jeonse).toMatchObject({ contracts: 3, mean_man_won: 20000, median_man_won: 20000, lowest_man_won: 10000, highest_man_won: 30000 });
    expect(d.monthly_rent).toMatchObject({ contracts: 1, mean_deposit_man_won: 2000, mean_rent_man_won: 90 });
    expect(d.rows).toHaveLength(4);
  });
  it("takes a 읍 with its 리 and a 동 with its 가, and nothing beside them", async () => {
    const { ask } = await homes(["기장읍 교리", "기장읍 대라리", "일광읍 삼성리", "효자동1가", "효자동3가", "효자동", "성수동2가"].map((d) => rent(d, "10,000", 0)));
    const of = async (dong: string): Promise<string[]> => ((await ask({ region: "11500", dong })).data as { rows: Array<{ dong: string }> }).rows.map((r) => r.dong).sort();
    expect(await of("기장읍")).toEqual(["기장읍 교리", "기장읍 대라리"]); expect(await of("교리")).toEqual(["기장읍 교리"]);
    expect(await of("효자동")).toEqual(["효자동", "효자동1가", "효자동3가"]); expect(await of("성수동2가")).toEqual(["성수동2가"]); expect(await of("성수")).toEqual([]);
  });
  it("asks for the sales of villas at the address the portal gives now", async () => {
    const { ask, seen } = await homes([]); await ask({ region: "11500", home: "villa", kind: "sale" }); expect(seen[0]!.pathname).toBe("/1613000/RTMSDataSvcRHTrade2/getRTMSDataSvcRHTrade2");
  });
  it("leaves cancelled sales out and reads officetels and houses from their own records", async () => {
    const { ask, seen } = await homes([{ umdNm: "화곡동", dealAmount: "28,000", offiNm: "O", cdealType: " " }, { umdNm: "화곡동", dealAmount: "90,000", offiNm: "O", cdealType: "O" }]);
    const env = await ask({ region: "11500", home: "officetel", kind: "sale" });
    expect((env.data as any).sale).toMatchObject({ contracts: 1, mean_man_won: 28000 });
    expect(env.note).toMatch(/1 cancelled/);
    await ask({ region: "11500", home: "house", kind: "sale" });
    expect(seen.map((u) => u.pathname.split("/")[2])).toEqual(["RTMSDataSvcOffiTrade", "RTMSDataSvcSHTrade"]);
  });
  it("reads 분양권 by complex and size, says which are 직거래, and never as a let", async () => {
    // 송도자이풍경채 그라노블 2단지 in December 2026, as the ministry has it; the second price is made up.
    const right = (dealAmount: string, more = {}) => ({ umdNm: "송도동", aptNm: "송도자이풍경채 그라노블 2단지", dealAmount, excluUseAr: 84.9885, floor: 6, dealYear: 2026, dealMonth: 12, dealDay: 4, cdealType: " ", dealingGbn: "중개거래", ownershipGbn: " ", ...more });
    const { ask, seen } = await homes([right("85,613"), right("80,000", { dealingGbn: "직거래" }), right("99,000", { cdealType: "O" })]);
    const env = await ask({ region: "28185", home: "presale_right" }), d = env.data as any; expect(env.error).toBeUndefined();
    expect(seen[0]!.pathname).toBe("/1613000/RTMSDataSvcSilvTrade/getRTMSDataSvcSilvTrade");
    expect(d.by_complex).toEqual([{ name: "송도자이풍경채 그라노블 2단지", "exclusive_㎡": 84, contracts: 2, median_man_won: 82807, lowest_man_won: 80000, highest_man_won: 85613 }]);
    expect(d.rows.map((r: any) => [r.price_man_won, r.direct])).toEqual([[85613, false], [80000, true]]); expect(env.note).toMatch(/1 cancelled/);
    // kind left out arrives as its default, rent: it must not be refused for that.
    const same = await ask({ region: "28185", home: "presale_right", kind: "rent" }); expect(same).toMatchObject({ ok: true, data: { sale: { contracts: 2 } } }); expect(same.note).toContain("never let");
  });
  it("gives the plot of a 단독주택 and the price for each 평 of it: they are bought for the land", async () => {
    const sale = (dealAmount: string, plottageAr: number) => ({ umdNm: "연희동", houseType: "단독", dealAmount, plottageAr, totalFloorAr: 209.16, dealYear: 2026, dealMonth: 10, dealDay: 5, buildYear: 1973, cdealType: " " });
    const env = await (await homes([sale("100,000", 330.5785), sale("90,000", 100), sale("120,000", 0)])).ask({ region: "11410", home: "house", kind: "sale" }), d = env.data as any;
    expect(d.rows[0]).toMatchObject({ area_m2: 209.16, land_m2: 330.5785, price_man_won: 100000, per_land_pyeong_man_won: 1000 });
    expect(d.rows[2].per_land_pyeong_man_won).toBeUndefined();
    expect(d.sale).toMatchObject({ contracts: 3, median_per_land_pyeong_man_won: Math.round((1000 + 2975) / 2) });
    expect(env.note).toContain("대지면적");
    const villa = (await (await homes([{ ...sale("28,000", 0), plottageAr: undefined, mhouseNm: "V", excluUseAr: 40, landAr: 20.5 }])).ask({ region: "11500", home: "villa", kind: "sale" })).data as any;
    expect(villa.rows[0]).toMatchObject({ area_m2: 40, land_m2: 20.5 });
    expect(villa.rows[0].per_land_pyeong_man_won).toBeUndefined();
  });
  it("keeps to a size, and gives the usual rent apart from lets with a large deposit", async () => {
    const { ask } = await homes([rent("A", 1000, 60), rent("A", 500, 50), rent("A", 1000, 70), rent("A", "25,000", 5), rent("A", 1000, 200, { excluUseAr: 80 })]);
    const d = (await ask({ region: "11500", area_to: 33 })).data as any;
    expect(d.rows).toHaveLength(4);
    expect(d.monthly_rent).toMatchObject({ contracts: 4, median_deposit_man_won: 1000, median_rent_man_won: 55 });
    expect(d.monthly_rent.small_deposit).toEqual({ contracts: 3, median_deposit_man_won: 1000, median_rent_man_won: 60 });
  });
  it("names the dongs there are when the asked one has no contract", async () => {
    const env = await (await homes(rent("등촌동", "10,000", 0))).ask({ region: "서울 강서구", dong: "없는동" });
    expect(env.ok).toBe(true);
    expect((env.data as any).rows).toEqual([]);
    expect(env.note).toContain("등촌동");
  });
  it("refuses a city of several districts and a month that is none", async () => {
    const { ask, seen } = await homes([]);
    expect((await ask({ region: "서울" })).cause).toBe("bad_request");
    expect((await ask({ region: "11500", from: "202613" })).cause).toBe("bad_request");
    expect(seen).toHaveLength(0);
  });
});
