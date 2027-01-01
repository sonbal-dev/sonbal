// datagokr_rent_yield: a year's rent over the price less the deposit, from sales and new 월세 contracts of the same size.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const at = { offiNm: "하나텔", umdNm: "봉천동", jibun: "1", excluUseAr: 20.5, buildYear: 2010, cdealType: " " };
const sale = (dealAmount: string, more = {}) => ({ ...at, dealAmount, dealingGbn: "중개거래", ...more }), rent = (deposit: string, monthlyRent: number, more = {}) => ({ ...at, deposit, monthlyRent, floor: 3, contractType: "신규", ...more });
async function run(sales: unknown[], rents: unknown[], args: Record<string, unknown> = {}) {
  const seen: URL[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" },
    respond: (req) => { const u = new URL(req.url); seen.push(u); const item = u.pathname.includes("Trade") ? sales : rents; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; } });
  const env = await core.registry.get("datagokr")!.module.tools!.rent_yield!.handler({ region: "서울 관악구", months: 1, ...args }, core.pipeline.context("datagokr", undefined, GET));
  return { env, seen, data: env.data as { total: number; rows: Array<Record<string, unknown>> } };
}

describe("datagokr_rent_yield", () => {
  const SALES = [sale("10,000"), sale("11,000"), sale("12,000"), sale("5,000", { dealingGbn: "직거래" }), sale("90,000", { cdealType: "O" }), sale("20,000", { offiNm: "둘텔" }), sale("20,000", { offiNm: "둘텔" }), sale("9,000", { offiNm: "셋텔", umdNm: "신림동" })];
  const RENTS = [rent("1,000", 50), rent("1,000", 60, { floor: 4 }), rent("1,000", 60, { floor: 4 }), rent("500", 40, { contractType: "갱신" }), rent("1,234", 20), rent("9,000", 5), rent("10,000", 0), rent("1,000", 50, { offiNm: "둘텔" }), rent("1,000", 60, { offiNm: "둘텔", floor: 5 })];
  it("takes the median price and the new 월세 contracts of the same building and size, the highest yield first", async () => {
    const { env, data, seen } = await run(SALES, RENTS); expect(env.error).toBeUndefined();
    expect(data.rows).toEqual([
      { name: "하나텔", dong: "봉천동", area_m2: 20, built: "2010", yield_percent: 6.6, "price_만원": 11000, "deposit_만원": 1000, "rent_만원": 55, sales: 3, lets: 2 },
      { name: "둘텔", dong: "봉천동", area_m2: 20, built: "2010", yield_percent: 3.47, "price_만원": 20000, "deposit_만원": 1000, "rent_만원": 55, sales: 2, lets: 2 },
    ]);
    expect(seen.map((u) => u.pathname.split("/")[2]).sort()).toEqual(["RTMSDataSvcOffiRent", "RTMSDataSvcOffiTrade"]); expect(env.note).toContain("1 직거래, 1 renewals, 1 with an odd deposit (public rental), 1 with a deposit over half");
  });
  it("takes several districts with commas, the later ones in the 시·도 of the first; too many or an unknown one are refused before anything is sent", async () => {
    const codes = (seen: URL[]) => [...new Set(seen.map((u) => u.searchParams.get("LAWD_CD")))].sort();
    for (const region of ["서울 종로구, 서울 중구, 서울 용산구", "서울 종로구, 중구, 용산구", "서울 종로구、중구,용산구"]) { const { env, seen, data } = await run(SALES, RENTS, { region }); expect(env.ok, region).toBe(true); expect(codes(seen), region).toEqual(["11110", "11140", "11170"]); expect(new Set(data.rows.map((r) => r.district)).size).toBe(3); }
    const many = await run([], [], { region: "서울 종로구, 중구, 용산구, 성동구, 광진구, 마포구" }); expect(many.env.error).toContain("6 districts; one call reads at most 5"); expect(many.seen).toEqual([]);
    const wrong = await run([], [], { region: "서울 종로구, 없는구" }); expect(wrong.env).toMatchObject({ ok: false, error: 'No place is called "없는구".' }); expect(wrong.seen).toEqual([]);
  });
  it("keeps to a price, a dong or a name", async () => {
    expect((await run(SALES, RENTS, { price_max: 15_000 })).data.rows.map((r) => r.name)).toEqual(["하나텔"]); expect((await run(SALES, RENTS, { name: "둘" })).data.rows.map((r) => r.name)).toEqual(["둘텔"]);
    expect((await run(SALES, RENTS, { dong: "신림동" })).data.total).toBe(0);
    const inWon = await run(SALES, RENTS, { price_max: 150_000_000 }); expect(inWon.env).toMatchObject({ ok: false, error: expect.stringContaining("give 15000") }); expect(inWon.seen).toHaveLength(0);
  });
  it("more districts than one call reads are refused before anything is sent", async () => { const { env, seen } = await run([], [], { region: "서울" }); expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(seen).toHaveLength(0); });
});
