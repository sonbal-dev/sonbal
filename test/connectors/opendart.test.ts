import { strToU8, zipSync } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { forget } from "../../connectors/opendart/companies.js";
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

describe("a company by its stock code or name", () => {
  beforeEach(forget);
  const one = (code: string, name: string, stock = " "): string => `<list>\n<corp_code>${code}</corp_code>\n<corp_name>${name}</corp_name>\n<corp_eng_name>X</corp_eng_name>\n<stock_code>${stock}</stock_code>\n<modify_date>20260101</modify_date>\n</list>`;
  const zip = zipSync({ "CORPCODE.xml": strToU8(`<?xml version="1.0"?><result>${[
    one("00126380", "삼성전자", "005930"), one("00164742", "현대자동차", "005380"), one("00111111", "현대차증권", "001500"), one("00222222", "에이&amp;비"),
    one("00333333", "동명"), one("00444444", "동명"), one("00555555", "삼성전자", " "), one("00666666", "새코드", "0001A0"), one("00126229", "삼성물산", "000830"), one("00149655", "삼성물산", "028260"),
    one("00777771", "겹친이름", "111111"), one("00777772", "겹친이름", "222222"), one("00888881", "둘다상장", "333333"), one("00888882", "둘다상장", "444444"),
  ].join("")}</result>`) });
  async function open(broken = false) {
    const seen: string[] = [];
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "opendart.default.api_key": "k-secret-1" },
      respond: (r) => {
        seen.push(`${r.url.pathname} ${r.url.searchParams.get("corp_code") ?? ""}`);
        return r.url.pathname.endsWith("corpCode.xml") ? (broken ? { status: 200, json: { status: "020", message: "요청 제한" } } : { status: 200, bytes: zip } as never) : { status: 200, json: { status: "000", corp_name: "ok", corp_cls: r.url.searchParams.get("corp_code") === "00777771" ? "E" : "K" } };
      },
    });
    const get = (corp_code: string, path = "/api/company.json") => core.pipeline.call({ connector: "opendart", method: "GET", path, params: { corp_code } }, GET);
    return { get, seen };
  }
  it("a stock code, a name (also with (주) and spaces) and a listed one before another of the same name; the list is read once", async () => {
    const { get, seen } = await open();
    for (const [given, code] of [["005930", "00126380"], ["(주) 삼성 전자", "00126380"], ["현대자동차", "00164742"], ["현대차", "00164742"], ["삼성물산", "00149655"], ["에이&비", "00222222"], ["0001a0", "00666666"], ["005930,현대자동차", "00126380,00164742"]] as const) {
      expect(await get(given), given).toMatchObject({ ok: true });
      expect(seen.at(-1)).toBe(`/api/company.json ${code}`);
    }
    expect(seen.filter((x) => x.includes("corpCode"))).toHaveLength(1);
  });
  it("of two companies of one name the one still on a market is meant; two that both are stay a question", async () => {
    const { get, seen } = await open();
    expect(await get("겹친이름", "/api/list.json")).toMatchObject({ ok: true });
    expect(seen.at(-1)).toBe("/api/list.json 00777772");
    expect(await get("둘다상장", "/api/list.json")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("333333") });
    expect(seen.filter((x) => x.startsWith("/api/list.json"))).toHaveLength(1);
  });
  it("an 8-digit code goes as it is, without the list", async () => {
    const { get, seen } = await open();
    await get("00126380");
    expect(seen).toEqual(["/api/company.json 00126380"]);
  });
  it("a name that is not one company is refused with the ones it may be, and nothing is sent", async () => {
    const { get, seen } = await open();
    const near = await get("현대자"), two = await get("동명"), none = await get("없는회사"), stock = await get("999999");
    expect(near).toMatchObject({ ok: false, cause: "bad_request" });
    expect(near.error).toContain("현대자동차 00164742 (stock 005380)");
    expect(two.error).toContain("00333333");
    expect(two.error).toContain("00444444");
    expect(none.error).toContain("no company named 없는회사");
    expect(stock.error).toContain("999999");
    expect(seen.filter((x) => !x.includes("corpCode"))).toEqual([]);
  });
  it("a list that cannot be read says so, without the key", async () => {
    const { get } = await open(true);
    const e = await get("삼성전자");
    expect(e.ok).toBe(false);
    expect(e.error).toContain("list of company codes");
    expect(JSON.stringify(e)).not.toContain("k-secret-1");
  });
});

it("key_accounts takes DART's own names for the year and the report", async () => {
  const { underNearName } = await import("../../src/connectors/input.js"), { REPO_CONNECTORS: dir, testCore: make } = await import("../helpers/test-core.js"), { BUILTIN_MODULES: mods } = await import("../../src/connectors/builtin.js");
  const core = await make({ builtinDir: dir, builtinModules: mods }), input = core.registry.get("opendart")!.module.tools!.key_accounts!.input!;
  expect(underNearName({ corp_code: "005930", bsns_year: "2025", reprt_code: "11014" }, input)).toEqual({ corp_code: "005930", year: "2025", report: "11014" });
  expect(underNearName({ corp_code: "005930", bsns_year: "2025" }, input)).toEqual({ corp_code: "005930", year: "2025" });
});
