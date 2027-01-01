// A 동 without its 구 for the ministry's lists, which go by districts: found by Kakao's addresses, or by KB's list where there is no key for them.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const DONGS = [["범어동", "2726010100", "대구 수성구"], ["범어동", "4723011400", "경북 영천시"], ["화곡동", "1150010300", "서울 강서구"], ["정자동", "4113510300", "경기 성남시 분당구"], ["정자동", "4111112900", "경기 수원시 장안구"], ["청라동", "2827511100", "인천 서해구"], ["당하동", "2829010400", "인천 검단구"]] as const;
async function ask(tool: string, args: Record<string, unknown>, kakao = true) {
  const seen: URL[] = [];
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456", ...(kakao ? { "kakao.default.rest_api_key": "fakeKakaoKey1234567890" } : {}) },
    respond: (req) => {
      const u = new URL(req.url); seen.push(u);
      if (u.pathname.endsWith("/address.json")) { const last = u.searchParams.get("query")!.split(" ").at(-1); return { status: 200, json: { documents: DONGS.filter(([d]) => d === last).map(([d, b_code, at]) => ({ address: { b_code, address_name: `${at} ${d}` } })) } }; }
      if (u.pathname.endsWith("/regionPrice")) return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { resultCode: 11000, data: DONGS.map(([d, 법정동코드]) => ({ 법정동코드, 지역명: d })) } } };
      return { status: 200, json: { response: { header: { resultCode: "000" }, body: { items: { item: [] }, totalCount: 0 } } } };
    } });
  const env = await core.registry.get("datagokr")!.module.tools![tool]!.handler(args, core.pipeline.context("datagokr", undefined, GET));
  return { env, codes: [...new Set(seen.map((u) => u.searchParams.get("LAWD_CD")).filter(Boolean))] };
}

describe("a 동 without its 구", () => {
  it("is found where one district has it, with a key for Kakao and without", async () => {
    for (const kakao of [true, false]) for (const [tool, args] of [["home_deals", {}], ["land_trades", {}], ["shop_trades", {}], ["apt_moves", {}]] as const) { const { env, codes } = await ask(tool, { region: "화곡동", ...args }, kakao); expect(env.ok, `${tool}: ${String(env.error)}`).toBe(true); expect(codes, tool).toEqual(["11500"]); expect(env.params).toMatchObject({ dong: "화곡동" }); }
  });
  it("has to be chosen where several have it, and nothing is read before", async () => {
    const { env, codes } = await ask("apt_moves", { region: "범어동" });
    expect(env).toMatchObject({ ok: false, cause: "bad_request", next_steps: ['region: "대구광역시 수성구 범어동"', 'region: "경상북도 영천시 범어동"'] }); expect(codes).toEqual([]);
  });
  it("is found without its ending, and only where there is such a 동", async () => {
    expect((await ask("home_deals", { region: "화곡" })).codes).toEqual(["11500"]); expect((await ask("home_deals", { region: "성남시 정자" })).codes).toEqual(["41135"]); expect((await ask("apt_moves", { region: "범어" })).env.error).toContain("in 2 places");
    expect((await ask("home_deals", { region: "은마" })).env.ok).toBe(false); expect((await ask("home_deals", { region: "강서구 은마" })).env.ok).toBe(false);
    const town = await ask("home_deals", { region: "위례" }); expect(town.env).toMatchObject({ ok: false, next_steps: ['region: "서울특별시 송파구", dong: "거여동, 장지동"', 'region: "경기도 성남시 수정구", dong: "창곡동"', 'region: "경기도 하남시", dong: "학암동"'] });
    const whole = await ask("home_deals", { region: "판교" }); expect(whole.codes).toEqual(["41135"]); expect(whole.env.params).toMatchObject({ dong: "판교동, 삼평동, 백현동, 운중동" }); expect(String((await ask("apt_volume", { region: "판교" })).env.next_steps)).toContain('"umdNm": ["판교동","삼평동","백현동","운중동"]'); expect((await ask("home_deals", { region: "하남 위례" })).codes).toEqual(["41450"]);
  });
  it("under a 구 that was divided is found in the one of today, said together or apart", async () => {
    for (const args of [{ region: "인천 서구 청라동" }, { region: "인천 서구", dong: "청라동" }, { region: "인천시 서구 청라" }]) for (const kakao of [true, false]) { const { env, codes } = await ask("home_deals", args, kakao); expect(codes, JSON.stringify(args)).toEqual(["28275"]); expect(env.params).toMatchObject({ dong: "청라동" }); }
    expect((await ask("home_deals", { region: "인천 서구 당하동" })).codes).toEqual(["28290"]);
    for (const args of [{ region: "인천 서구" }, { region: "인천 서구 없는동" }, { region: "인천 서구", dong: "없는동" }]) expect((await ask("home_deals", args)).env.ok, JSON.stringify(args)).toBe(false);
  });
  it("of a 시 of several 구 is looked for in these", async () => { expect((await ask("home_deals", { region: "성남시 정자동" })).codes).toEqual(["41135"]); });
  it("tells a district by its 동 where several have its name", async () => {
    expect((await ask("home_deals", { region: "강서구", dong: "화곡동" })).codes).toEqual(["11500"]); expect((await ask("home_deals", { region: "강서구 화곡동" })).codes).toEqual(["11500"]);
    expect((await ask("home_deals", { region: "강서구", dong: "없는동" })).env.ok).toBe(false); expect((await ask("home_deals", { region: "서울 강서구", dong: "화곡동" })).codes).toEqual(["11500"]);
  });
  it("goes nowhere for a district, and is said where the count is of districts", async () => {
    expect((await ask("home_deals", { region: "서울 강서구" })).codes).toEqual(["11500"]);
    const { env } = await ask("apt_volume", { region: "화곡동" }); expect(env.ok).toBe(false); expect(String(env.next_steps)).toContain('"umdNm": "화곡동"');
  });
});

it("a period too long is refused with the months that fit, and those are taken", async () => {
  for (const tool of ["home_deals", "land_trades", "shop_trades"]) {
    const { env, codes } = await ask(tool, { region: "서울 강서구", from: "201708", to: "202309" });
    expect(env, tool).toMatchObject({ ok: false, cause: "bad_request", error: "74 months are asked; one call reads at most 60.", next_steps: [expect.stringContaining('from: "201810", to: "202309"'), expect.stringContaining('from: "201708", to: "201809"')] }); expect(codes).toEqual([]);
    expect((await ask(tool, { region: "서울 강서구", from: "201810", to: "202309" })).env.ok, tool).toBe(true);
  }
});

it("the 청약홈 statistics are on the other host of data.go.kr, and the withdrawn 빌라 list names the one of today", async () => {
  const at: string[] = [], xml = (code: string) => `<?xml version="1.0"?><OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>X</errMsg><returnAuthMsg>Y</returnAuthMsg><returnReasonCode>${code}</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`;
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "fakeDataGoKey123456" },
    respond: (req) => { const u = new URL(req.url); at.push(u.host + u.pathname); return u.pathname.includes("RHTrade/") ? { status: 403, text: xml("30") } : u.pathname.includes("Service3") ? { status: 400, text: xml("12") } : { status: 200, json: { data: [] } }; } });
  const get = (path: string) => core.pipeline.context("datagokr", undefined, GET).get("datagokr", path, { params: { page: "1" } });
  expect((await get("/api/ApplyhomeInfoDetailSvc/v1/getAPTLttotPblancDetail")).ok).toBe(true); expect((await get("/api/gov24/v3/serviceList")).ok).toBe(true);
  expect(at).toEqual(["api.odcloud.kr/api/ApplyhomeInfoDetailSvc/v1/getAPTLttotPblancDetail", "api.odcloud.kr/api/gov24/v3/serviceList"]);
  const old = await get("/1613000/RTMSDataSvcRHTrade/getRTMSDataSvcRHTrade"); expect(old.ok).toBe(false); expect(JSON.stringify(old.next_steps)).toContain("RTMSDataSvcRHTrade2");
  expect(String((await get("/1613000/AptListService3/getSigunguAptList3")).error)).toContain("next number");
});

it("a service whose requests of the day are used up is not asked again before midnight, and the others go on", async () => {
  const used = { OpenAPI_ServiceResponse: { cmmMsgHeader: { errMsg: "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR", returnAuthMsg: "일일 서비스 요청제한 횟수 초과 에러", returnReasonCode: "22" } } };
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "k" },
    respond: (r) => (r.url.pathname.includes("LandTrade") ? { status: 429, json: used } : { status: 200, json: { response: { header: { resultCode: "000" }, body: { totalCount: 0, items: "" } } } }) });
  const get = (path: string) => core.pipeline.call({ connector: "datagokr", method: "GET", path, params: { LAWD_CD: "47940", DEAL_YMD: "202301" } }, GET);
  const env = await get("/1613000/RTMSDataSvcLandTrade/getRTMSDataSvcLandTrade");
  expect(env).toMatchObject({ ok: false, cause: "rate_limited", error: expect.stringContaining("used up"), next_steps: [expect.stringContaining("before midnight"), expect.stringContaining("활용신청")] });
  const left = 86_400 - Math.floor((Date.now() / 1000 + 9 * 3600) % 86_400);
  expect(Math.abs(Number(env.retry_in_s) - left - 60)).toBeLessThan(5);
  // The next call is not sent, and hears the same: why, and the wait until midnight, not the hour this group rests.
  const again = await get("/1613000/RTMSDataSvcLandTrade/getRTMSDataSvcLandTrade");
  expect(again).toMatchObject({ ok: false, cause: "rate_limited", error: expect.stringMatching(/used up.*after 00:00 Korean time.*nothing was sent/) });
  expect(Math.abs(Number(again.retry_in_s) - left - 60)).toBeLessThan(5);
  expect((await get("/1613000/RTMSDataSvcSHTrade/getRTMSDataSvcSHTrade")).ok).toBe(true);
  expect(core.requests.filter((r) => r.url.pathname.includes("LandTrade"))).toHaveLength(1);
  await core.close();
  // The same as an ordinary answer (HTTP 200): told at once, not slept through until midnight.
  const plain = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "datagokr.default.service_key": "k" }, respond: () => ({ status: 200, json: { response: { header: { resultCode: "22", resultMsg: "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR" } } } }) });
  expect(await plain.pipeline.call({ connector: "datagokr", method: "GET", path: "/1160100/x", params: {} }, GET)).toMatchObject({ ok: false, cause: "rate_limited" });
  expect(plain.requests).toHaveLength(1);
  await plain.close();
});
