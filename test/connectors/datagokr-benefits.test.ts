// datagokr_benefits: who gets what, chosen from the two whole lists.
import { beforeEach, describe, expect, it } from "vitest";
import { forgetBenefits, servesRegion } from "../../connectors/datagokr-benefits.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const S = (id: string, name: string, o = {}) => ({ 서비스ID: id, 서비스명: name, 소관기관유형: "중앙행정기관", 소관기관명: "국토교통부", 조회수: 1, ...o });
const LIST = [S("1", "청년 월세"), S("2", "모두의 혜택", { 조회수: 99 }), S("3", "임산부 지원"), S("4", "강서구 청년 수당", { 소관기관유형: "지방자치단체", 소관기관명: "서울특별시 강서구" }), S("5", "노인 지원"), S("6", "조건 없음")];
const COND = [{ 서비스ID: "1", JA0110: 19, JA0111: 34, JA0412: "Y", JA0201: "Y" }, { 서비스ID: "2" }, { 서비스ID: "3", JA0302: "Y" }, { 서비스ID: "4", JA0110: 19, JA0111: 39 }, { 서비스ID: "5", JA0110: 65 }];
beforeEach(() => forgetBenefits());
async function setup(perPage = 1000) {
  const urls: URL[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" }, respond: (r) => {
    urls.push(r.url); const all = r.url.pathname.endsWith("serviceList") ? LIST : COND, n = Math.min(perPage, Number(r.url.searchParams.get("perPage"))), p = Number(r.url.searchParams.get("page"));
    return { status: 200, json: { page: p, perPage: n, totalCount: all.length, data: all.slice((p - 1) * n, p * n) } };
  } });
  const ask = async (args: Record<string, unknown>) => { const env = await core.registry.get("datagokr")!.module.tools!.benefits!.handler(args, core.pipeline.context("datagokr", undefined, GET)); return { env, names: ((env.data as any)?.list ?? []).map((x: { name: string }) => x.name) }; };
  return { urls, ask };
}

describe("datagokr_benefits", () => {
  it("keeps what fits the person, those meant for them first", async () => {
    const { ask, urls } = await setup();
    const r = await ask({ age: 30, who: ["직장인", "무주택"] });
    expect(r.env.error).toBeUndefined();
    expect(r.names).toEqual(["청년 월세", "모두의 혜택"]);
    expect(urls[0]!.href).toMatch(/^https:\/\/api\.odcloud\.kr\/api\/gov24\/v3\/serviceList\?/);
    expect((await ask({ age: 30, who: ["직장인"] })).names).toEqual(["모두의 혜택"]);
    expect((await ask({ age: 30, who: ["무주택"], income: "101-200" })).names).toEqual(["모두의 혜택"]);
    expect((await ask({ age: 70 })).names).toEqual(["모두의 혜택", "노인 지원"]);
    expect(urls).toHaveLength(2);
  });
  it("gives who gets it and what it gives in full: an exception stands at the end", async () => {
    const who = `${"만 19세 이상 34세 이하 무주택 청년. ".repeat(40)}단, 주택 소유자는 제외`, gives = `${"월 최대 20만 원. ".repeat(60)}단, 최대 12개월`;
    LIST.push(S("10", "긴 조건", { 지원대상: who, 지원내용: gives, 신청기한: `${"상시 ".repeat(80)}예산 소진 시 마감` }));
    try {
      const { ask } = await setup();
      const row = ((await ask({ words: "긴 조건" })).env.data as { list: Array<Record<string, string>> }).list[0]!;
      expect(row.who).toBe(who);
      expect(row.gives).toBe(gives);
      expect(row.apply_by).toMatch(/예산 소진 시 마감$/);
    } finally { LIST.length -= 1; }
  });
  it("adds a district's own when it is named, and finds unmarked ones by words", async () => {
    const { ask } = await setup();
    expect((await ask({ age: 30, region: "강서구" })).names).toContain("강서구 청년 수당");
    expect((await ask({ words: "조건" })).names).toEqual(["조건 없음"]);
  });
  it("leaves companies' benefits out, and one open to everybody is not put first as if meant for the person", async () => {
    LIST.push(S("7", "법인 지원", { 사용자구분: "법인/시설/단체" }), S("8", "가게 지원", { 사용자구분: "소상공인" }), S("9", "모두 표시", { 사용자구분: "개인" }));
    COND.push({ 서비스ID: "7" }, { 서비스ID: "8", JA1102: "Y" } as never, { 서비스ID: "9", JA0322: "Y", JA0326: "Y", JA0412: "Y" } as never);
    try {
      const { ask } = await setup();
      expect((await ask({ age: 30, who: ["무주택"] })).names).toEqual(["청년 월세", "모두의 혜택", "모두 표시"]);
      expect((await ask({ age: 30, who: ["자영업자"] })).names).toContain("가게 지원");
    } finally { LIST.length -= 3; COND.length -= 3; }
  });
  it("a district's own are its people's, not those of every district of the city", () => {
    expect(servesRegion("서울특별시 강서구", "서울 강서구")).toBe(true);
    expect(servesRegion("서울특별시", "서울 강서구")).toBe(true);
    expect(servesRegion("서울특별시 마포구", "서울 강서구")).toBe(false);
    expect(servesRegion("서울특별시 마포구", "서울")).toBe(false);
    expect(servesRegion("충청남도 천안시", "충남 천안시")).toBe(true);
  });
  it("reads every page, however few the provider gives, and names the words it knows", async () => {
    const { ask, urls } = await setup(2);
    expect((await ask({ age: 30 })).env.data).toMatchObject({ of: 6 });
    expect(urls).toHaveLength(6);
    expect((await ask({ who: ["외계인"] })).env).toMatchObject({ ok: false, error: expect.stringContaining("1인가구") });
  });
});
