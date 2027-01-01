// datagokr_apt_moves: "which 34평 fell most this year" from the contracts of the first months and of the last.
import { describe, expect, it } from "vitest";
import { fullMonths, threeBack } from "../../connectors/datagokr-moves.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const sale = (aptNm: string, dealAmount: string, more = {}) => ({ aptNm, umdNm: "무거동", jibun: "1", excluUseAr: 84.9, dealAmount, dealingGbn: "중개거래", cdealType: " ", buildYear: 2015, ...more });
async function moves(byMonth: Record<string, unknown[]>, args: Record<string, unknown>) {
  const seen: URL[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" },
    respond: (req) => { const u = new URL(req.url); seen.push(u); const item = byMonth[u.searchParams.get("DEAL_YMD")!] ?? []; return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item }, totalCount: item.length } } } }; } });
  const env = await core.registry.get("datagokr")!.module.tools!.apt_moves!.handler({ region: "울산 남구", from: "202201", to: "202212", ...args }, core.pipeline.context("datagokr", undefined, GET));
  return { env, seen, rows: (env.data as { rows: Array<Record<string, unknown>> } | undefined)?.rows };
}

describe("datagokr_apt_moves", () => {
  const YEAR = {
    "202201": [sale("가", "60,000"), sale("나", "50,000"), sale("다", "40,000"), sale("가", "10,000", { dealingGbn: "직거래" }), sale("가", "99,000", { cdealType: "O" })], "202203": [sale("가", "64,000", { excluUseAr: 84.5 }), sale("나", "50,000")],
    "202206": [sale("가", "1,000")], "202210": [sale("가", "55,800"), sale("나", "55,000")], "202212": [sale("가", "55,800"), sale("나", "55,000"), sale("다", "10,000")],
  };
  it("sets the median of the first months against the last, and reads no month between", async () => {
    const { env, seen, rows } = await moves(YEAR, { by: "fallen" });
    expect(rows, String(env.error)).toEqual([{ name: "가", dong: "무거동", area_m2: 84, built: "2015", before_man_won: 62000, before_contracts: 2, now_man_won: 55800, now_contracts: 2, change_man_won: -6200, change_percent: -10 }]);
    expect(seen.map((u) => u.searchParams.get("DEAL_YMD")).sort()).toEqual(["202201", "202202", "202203", "202210", "202211", "202212"]);
    expect(env.note).toContain("1 직거래"); expect(env.note).toContain("1 sizes with fewer are left out");
    expect((await moves(YEAR, {})).rows).toMatchObject([{ name: "나", change_percent: 10 }]);
    expect((await moves(YEAR, { by: "fallen", min_trades: 1 })).rows).toMatchObject([{ name: "다", change_percent: -75 }, { name: "가" }]);
    expect((await moves(YEAR, { area_to: 60 })).rows).toEqual([]);
  });
  it("reads one 동 of a district, written after it or apart", async () => {
    const two = { "202201": [sale("가", "60,000"), sale("가", "60,000"), sale("라", "10,000", { umdNm: "달동" }), sale("라", "10,000", { umdNm: "달동" })], "202212": [sale("가", "66,000"), sale("가", "66,000"), sale("라", "20,000", { umdNm: "달동" }), sale("라", "20,000", { umdNm: "달동" })] };
    expect((await moves(two, { region: "울산 남구 무거동" })).rows).toMatchObject([{ name: "가", change_percent: 10 }]); expect((await moves(two, { dong: "달동" })).rows).toMatchObject([{ name: "라", change_percent: 100 }]);
    const none = await moves(two, { region: "울산 남구 삼산동" }); expect(none.rows).toEqual([]); expect(none.env.note).toContain('no such contract in "삼산동"; there are contracts in: 달동, 무거동');
  });
  it("전세 goes by new contracts: a renewal rises 5% at most", async () => {
    let floor = 0; const let_ = (deposit: string, contractType: string, monthlyRent = "0") => ({ floor: ++floor, aptNm: "가", umdNm: "무거동", jibun: "1", excluUseAr: 59.9, deposit, monthlyRent, contractType });
    const { env, rows, seen } = await moves({ "202201": [let_("30,000", "신규"), let_("30,000", " "), let_("5,000", "신규", "90")], "202212": [let_("36,000", "신규"), let_("36,000", "신규"), let_("31,500", "갱신")] }, { kind: "jeonse" });
    expect(rows).toMatchObject([{ area_m2: 59, before_man_won: 30000, now_man_won: 36000, change_percent: 20 }]); expect(env.note).toContain("1 renewals"); expect(seen[0]!.pathname).toContain("RTMSDataSvcAptRent");
  });
  it("전세: a let filed twice counts once, and one far under the others is no market price", async () => {
    const jeonse = (deposit: string, floor: number, contractType = "신규") => ({ aptNm: "인왕산현대", umdNm: "홍제동", jibun: "1", excluUseAr: 84.9, floor, deposit, monthlyRent: "0", contractType });
    const { env, rows } = await moves({ "202203": [jeonse("14,500", 9, " "), jeonse("14,500", 9), jeonse("57,000", 16), jeonse("57,000", 16, " "), jeonse("57,000", 3), jeonse("50,076", 7)], "202212": [jeonse("60,000", 11), jeonse("60,000", 14)] }, { kind: "jeonse" });
    expect(rows).toMatchObject([{ before_man_won: 57000, before_contracts: 2, now_man_won: 60000, change_percent: 5.3 }]);
    expect(env.note).toContain("2 filed again"); expect(env.note).toContain("1 with a deposit under 60%"); expect(env.note).toContain("1 with a deposit not in whole 100만원");
  });
  it("refuses a period too short and more districts than one call reads", async () => {
    expect((await moves({}, { from: "202211" })).env).toMatchObject({ ok: false, next_steps: [expect.stringContaining("months: 1"), expect.stringContaining("asil_price_moves")] });
    expect((await moves({}, { region: "전국" })).env.ok).toBe(false);
  });
});

it("a month that has just begun does not take the place of a full one", async () => {
  const day = (m: number, d: number): number => Date.UTC(2026, m - 1, d, 3);
  expect(threeBack("202701", day(13, 1))).toBe("202610"); expect(threeBack("202612", day(12, 16))).toBe("202610"); expect(threeBack("202612", day(12, 15))).toBe("202609"); expect(threeBack("202606", day(13, 1))).toBe("202604");
  expect(fullMonths(day(13, 1), 6)).toEqual(["202607", "202608", "202609", "202610", "202611", "202612", "202701"]); expect(fullMonths(day(12, 16), 6)).toHaveLength(6);
  // The clock of the tests stands in November 2023.
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" }, respond: () => ({ status: 200, json: { response: { header: { resultCode: "000" }, body: { items: "", totalCount: 0 } } } }) });
  const ask = async (tool: string, month: string) => await core.registry.get("datagokr")!.module.tools![tool]!.handler({ region: "11710", month }, core.pipeline.context("datagokr", undefined, GET));
  for (const tool of ["apt_trades", "apt_rents"]) { expect((await ask(tool, "202311")).note, tool).toContain("none is reported for this month yet"); expect((await ask(tool, "202310")).note ?? "").not.toContain("none is reported"); }
});
