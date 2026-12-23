import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { connect, text } from "../helpers/mcp.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const income = { reprt_code: "11014", sj_nm: "손익계산서", account_nm: "당기순이익(손실)", thstrm_dt: "2026.01.01 ~ 2026.09.30", thstrm_amount: "141,734,000,000", frmtrm_amount: "-111,400,000,000", thstrm_add_amount: "469,782,000,000", frmtrm_add_amount: "375,073,000,000", currency: "KRW" };
const accounts = async (list: unknown[] | undefined, json: Record<string, unknown> = { status: "000", message: "ok", list }, more: Record<string, unknown> = {}) => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "opendart.default.api_key": "k" }, respond: () => ({ status: 200, json }) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return await core.registry.get("opendart")!.module.tools!.key_accounts!.handler({ corp_code: "01133217", year: "2026", report: "11014", ...more }, core.pipeline.context("opendart", undefined, GET)) as any;
};

describe("opendart_key_accounts", () => {
  it("names the quarter alone and the year so far, which DART dates alike", async () => {
    const [row] = (await accounts([income])).data;
    expect(row).toMatchObject({ ...income, three_months: "1,417억 3,400만원 (month 7 to 9 only)", three_months_a_year_before: "-1,114억원", year_so_far: "4,697억 8,200만원", year_so_far_a_year_before: "3,750억 7,300만원" });
    const [half, year, sheet, dollars] = (await accounts([
      { ...income, reprt_code: "11012", thstrm_dt: "2026.01.01 ~ 2026.06.30" }, { ...income, reprt_code: "11011", thstrm_dt: "2026.01.01 ~ 2026.12.31" },
      { ...income, thstrm_dt: "2026.09.30 현재", thstrm_add_amount: undefined, frmtrm_add_amount: undefined }, { ...income, currency: "USD" }])).data;
    expect(half.three_months).toContain("month 4 to 6");
    expect(year).toMatchObject({ whole_year: "1,417억 3,400만원", year_before: "-1,114억원" });
    expect(sheet).toMatchObject({ at_period_end: "1,417억 3,400만원" });
    expect(sheet).not.toHaveProperty("three_months");
    expect(dollars.year_so_far).toBe("469,782,000,000 USD");
  });

  it("keeps the rows of the item asked for, and says when there is none", async () => {
    const list = [income, { ...income, account_nm: "영업이익" }];
    expect((await accounts(list, undefined, { item: "당기 순이익" })).data.map((r: { account_nm: string }) => r.account_nm)).toEqual(["당기순이익(손실)"]);
    const none = await accounts(list, undefined, { item: "재고자산" });
    expect(none.data).toHaveLength(2);
    expect(none.note).toContain("재고자산");
  });

  it("passes on that there is no such report yet", async () => {
    const env = await accounts(undefined, { status: "013", message: "조회된 데이타가 없습니다." });
    expect(JSON.stringify(env)).toContain("013");
    expect(JSON.stringify(env)).not.toContain("three_months");
  });

  it("takes 영업이익 put in account, which names a saved key, for the item asked for", async () => {
    const seen: string[] = [];
    const c = await connect({ core: { builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "opendart.default.api_key": "k" }, respond: (r) => { seen.push(String(r.url)); return { status: 200, json: { status: "000", message: "ok", list: [income, { ...income, account_nm: "영업이익" }] } }; } } });
    const r = JSON.parse(text(await c.call("opendart_key_accounts", { corp_code: "01133217", year: "2026", report: "11014", account: "영업이익" })));
    expect(r.error ?? "").toBe("");
    expect(r.data).toHaveLength(1);
    expect(seen).toHaveLength(1);
    const wrong = JSON.parse(text(await c.call("opendart_key_accounts", { corp_code: "01133217", year: "2026", account: "nobody" })));
    expect(wrong.error).toContain("Unknown account");
  });
});
