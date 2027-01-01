// KB부동산 매물 (kbland_listings) through the user's signed-in kbland.kr tab, and 호가 차트 (kbland_asking_chart) directly
// (design 2026-12-18-browser-session-requests). The request shapes were confirmed by hand in a signed-in Chrome on
// 2026-12-18; here a stand-in site sender (the tab) and the fake fetch check what is sent and how the answer reads.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { SiteAnswer, SiteRequest } from "../../src/core/site-request.js";
import { needsSignIn } from "../../src/core/site-request.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const page = (o: unknown): SiteAnswer => ({
  status: 200, headers: { "content-type": "application/json;charset=UTF-8" }, body_base64: Buffer.from(JSON.stringify(o)).toString("base64"),
  final_url: "https://api.kbland.kr/land-property/propList/main", elapsed_ms: 40,
});
const ROW = { 매물일련번호: 1, 매물거래구분명: "매매", 매매가: 245000, 해당층수: "7", 건물동명: "31", 전용면적: "76.79", 확인년월일: "20261217", 중개업소명: "A공인" };

async function core(reply: (r: SiteRequest) => SiteAnswer | Promise<SiteAnswer> = () => page({ dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { data: { 페이지번호: 1, 페이지개수: 24, propertyList: [ROW] } } })) {
  const c = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => (r.url.pathname.endsWith("/preSaleChart") ? { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: { 차트: [] } } } } : r.url.pathname.endsWith("/mpriByType") ? { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: [52511, 182].map((id) => ({ 면적일련번호: id, 공급면적: 112, 전용면적: 84.4, 세대수: 9 })) } } } : undefined),
  });
  const seen: SiteRequest[] = [];
  c.siteSender = { send: async (r) => { seen.push(r); return reply(r); } };
  return Object.assign(c, { seen });
}
const tool = (c: Awaited<ReturnType<typeof core>>, name: string, args: Record<string, unknown>) =>
  c.registry.get("kbland")!.module.tools![name]!.handler(args, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));

describe("kbland_listings", () => {
  it("sends the site's own request from the kbland.kr tab: the body with 중복타입, the bearer template and webservice", async () => {
    const c = await core();
    const env = await tool(c, "listings", { complex: 186 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { page: 1, pages: 24, rows: [ROW] }, endpoint: "POST https://api.kbland.kr/land-property/propList/main" });
    const r = c.seen[0]!;
    expect(r).toMatchObject({ site: "https://kbland.kr", method: "POST", url: "https://api.kbland.kr/land-property/propList/main" });
    expect(r.templates).toEqual({ authorization: "bearer {{cookie:accessToken_}}", webservice: "1" });
    expect(r.headers).toMatchObject({ "content-type": "application/json", webservice: "1" });
    expect(JSON.parse(r.body!)).toEqual({
      단지기본일련번호: 186, 매물종별구분: "01", 매물거래구분: "1", 면적일련번호: "", 페이지번호: 1, 페이지목록수: 20, 정렬타입: "date", 중복타입: "01",
    });
    expect(c.requests).toHaveLength(0);
  });

  it("kind, area, page and size go into the body; size is at most 50 and kind one of 1, 2, 3", async () => {
    const c = await core();
    await tool(c, "listings", { complex: 186, trade: "3", area: 52511, page: 2, size: 50 });
    expect(JSON.parse(c.seen[0]!.body!)).toMatchObject({ 단지기본일련번호: 186, 매물거래구분: "3", 면적일련번호: "52511", 페이지번호: 2, 페이지목록수: 50 });
    expect(await tool(c, "listings", { complex: 186, size: 51 })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await tool(c, "listings", { complex: 186, trade: "4" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.seen).toHaveLength(1);
  });

  it("KB's own error code is the answer's error; not signed in is needs_user", async () => {
    const c = await core(() => page({ dataHeader: { resultCode: "30500", message: "throw error." } }));
    expect(await tool(c, "listings", { complex: 186 })).toMatchObject({ ok: false, cause: "upstream_error", error: "KB부동산 30500: throw error." });
    const out = await core(() => { throw needsSignIn("https://kbland.kr", "cookie:accessToken_ is empty"); });
    const env = await tool(out, "listings", { complex: 186 });
    expect(env).toMatchObject({ ok: false, cause: "needs_user" });
    expect(env.error).toMatch(/kbland\.kr/);
  });
});

describe("kbland_asking_chart", () => {
  it("reads preSaleChart directly with the site's webservice header and the 호가 query", async () => {
    const c = await core();
    const env = await tool(c, "asking_chart", { complex: 186, area: 182, from: "20250101", to: "20261218" });
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(c.seen).toHaveLength(0);
    const r = c.requests.at(-1)!;   // after the complex's own types
    expect(r.url.pathname).toBe("/land-price/price/complex/preSaleChart");
    expect(Object.fromEntries(r.url.searchParams)).toEqual({
      단지기본일련번호: "186", 거래구분: "0", 조회구분: "0", 면적그룹여부: "0", 면적일련번호: "182", 조회시작일: "20250101", 조회종료일: "20261218",
    });
    expect(r.headers.webservice).toBe("1");
    const main = await tool(c, "asking_chart", { complex: 186, from: "20250101", to: "20261218" });
    expect(main).toMatchObject({ ok: true, note: expect.stringContaining("no size was given") });
  });
});

it("sort rentA reads the pages and puts the lowest 월세 first; it is for 월세 alone", async () => {
  const RENTS = [[60, 70], [250, 40], [300, 90]];
  const c = await core((r) => { const b = JSON.parse(r.body!) as Record<string, number>; return page({ dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { data: { 총조회수: 6, 페이지번호: b.페이지번호, 페이지개수: 3, propertyList: RENTS[b.페이지번호! - 1]!.map((월세가) => ({ 월세가 })) } } }); });
  const env = await tool(c, "listings", { complex: 1, trade: "3", sort: "rentA", size: 3 });
  expect((env.data as { rows: Array<{ 월세가: number }> }).rows.map((r) => r.월세가)).toEqual([40, 60, 70]);
  expect(env.note).toContain("lowest 월세 first of all 6"); expect(c.seen).toHaveLength(3);
  expect(await tool(c, "listings", { complex: 1, trade: "1", sort: "rentA" })).toMatchObject({ ok: false, cause: "bad_request" });
});
