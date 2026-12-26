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
  it("leaves cancelled sales out and reads officetels and houses from their own records", async () => {
    const { ask, seen } = await homes([{ umdNm: "화곡동", dealAmount: "28,000", offiNm: "O", cdealType: " " }, { umdNm: "화곡동", dealAmount: "90,000", offiNm: "O", cdealType: "O" }]);
    const env = await ask({ region: "11500", home: "officetel", kind: "sale" });
    expect((env.data as any).sale).toMatchObject({ contracts: 1, mean_man_won: 28000 });
    expect(env.note).toMatch(/1 cancelled/);
    await ask({ region: "11500", home: "house", kind: "sale" });
    expect(seen.map((u) => u.pathname.split("/")[2])).toEqual(["RTMSDataSvcOffiTrade", "RTMSDataSvcSHTrade"]);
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
