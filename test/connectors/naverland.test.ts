// 네이버페이 부동산 (naverland): every tool goes through the user's fin.land.naver.com tab (design 2026-12-18-naverland).
// Shapes were confirmed by hand in a signed-in Chrome on 2026-12-18/19; here a stand-in tab checks what is sent and how
// the answers read.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { SiteAnswer, SiteRequest } from "../../src/core/site-request.js";
import { needsSignIn } from "../../src/core/site-request.js";
import { articleFromPage } from "../../connectors/naverland/index.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const answer = (o: unknown, type = "application/json; charset=utf-8"): SiteAnswer => ({
  status: 200, headers: { "content-type": type }, body_base64: Buffer.from(typeof o === "string" ? o : JSON.stringify(o)).toString("base64"),
  final_url: "https://fin.land.naver.com/", elapsed_ms: 30,
});
const ok = (result: unknown): SiteAnswer => answer({ isSuccess: true, detailCode: "success", message: "", result });

async function core(reply: (r: SiteRequest) => SiteAnswer | Promise<SiteAnswer>) {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES });
  const seen: SiteRequest[] = [];
  c.siteSender = { send: async (r) => { seen.push(r); return reply(r); } };
  return Object.assign(c, { seen });
}
const tool = (c: Awaited<ReturnType<typeof core>>, name: string, args: Record<string, unknown>) =>
  c.registry.get("naverland")!.module.tools![name]!.handler(args, c.pipeline.context("naverland", undefined, { tool: `naverland_${name}`, session: TEST_SESSION, mode: "get" }));
const url = (r: SiteRequest) => new URL(r.url);

describe("naverland", () => {
  it("get and send go from the site's tab by default (fin.land answers 429 to anything but a browser page)", async () => {
    const c = await core(() => { throw new Error("nothing is sent here"); });
    expect(c.registry.get("naverland")!.def.session).toMatchObject({ site: "https://fin.land.naver.com", default: true });
  });

  it("a complex name with 아파트 after it is searched without it when it finds nothing", async () => {
    const c = await core((r) => ok(url(r).searchParams.get("keyword") === "은마" ? { hasNextPage: false, totalCount: 1, list: [{ complexNumber: 236 }] } : { hasNextPage: false, totalCount: 0, list: [] }));
    const env = await tool(c, "search", { keyword: "은마아파트" });
    expect(env).toMatchObject({ ok: true, data: { totalCount: 1 }, note: expect.stringContaining('"은마"') });
    const none = await tool(c, "search", { keyword: "없는단지" });
    expect(none).toMatchObject({ ok: true, data: { totalCount: 0 }, note: expect.stringContaining("kbland_search") });
    expect(c.seen).toHaveLength(3);
  });

  it("search is a GET from the site's tab and the answer is the result", async () => {
    const c = await core(() => ok({ hasNextPage: false, totalCount: 1, list: [{ complexNumber: 236, complexName: "은마", type: "A04" }] }));
    const env = await tool(c, "search", { keyword: "은마" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { totalCount: 1, list: [{ complexNumber: 236 }] } });
    const r = c.seen[0]!;
    expect(r).toMatchObject({ site: "https://fin.land.naver.com", method: "GET" });
    expect(url(r).pathname).toBe("/front-api/v1/search/autocomplete/complexes");
    expect(Object.fromEntries(url(r).searchParams)).toEqual({ keyword: "은마", page: "0" });
    expect(c.requests).toHaveLength(0);
  });

  it("listings posts the site's body and turns lastInfo into a cursor that the next call sends back", async () => {
    const c = await core(() => ok({ lastInfo: [1, 720.9, "2668992390"], seed: "s-1", hasNextPage: true, totalCount: 449, list: [{ representativeArticleInfo: { articleNumber: "2668726280" } }] }));
    const env = await tool(c, "listings", { complex: 236, trade: ["A1"], size: 10 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 449, has_next: true, cursor: "{\"lastInfo\":[1,720.9,\"2668992390\"],\"seed\":\"s-1\"}" } });
    expect(c.seen[0]).toMatchObject({ method: "POST", headers: { "content-type": "application/json" } });
    expect(JSON.parse(c.seen[0]!.body!)).toEqual({ size: 10, complexNumber: 236, tradeTypes: ["A1"], pyeongTypes: [], dongNumbers: [], userChannelType: "PC", articleSortType: "RANKING_DESC", lastInfo: [] });
    await tool(c, "listings", { complex: 236, cursor: (env.data as { cursor: string }).cursor });
    expect(JSON.parse(c.seen[1]!.body!)).toMatchObject({ lastInfo: [1, 720.9, "2668992390"], seed: "s-1" });
    expect(await tool(c, "listings", { complex: 236, size: 31 })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await tool(c, "listings", { complex: 236, cursor: "x" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.seen).toHaveLength(2);
  });

  it("area_listings asks for the 매물 list in the box (not only the count) and pages with the seed", async () => {
    const c = await core(() => ok({ seed: "s-9", lastInfo: [1, 1060.8, "2669022623"], hasNextPage: true, totalCount: 789, list: [{ representativeArticleInfo: { articleNumber: "2668996506" } }] }));
    const env = await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, size: 3 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 789, has_next: true, rows: [{ representativeArticleInfo: { articleNumber: "2668996506" } }] } });
    expect(url(c.seen[0]!).pathname).toBe("/front-api/v1/article/boundedArticles");
    const body = JSON.parse(c.seen[0]!.body!);
    expect(body).toMatchObject({ boundingBox: { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 }, precision: 16, articlePagingRequest: { size: 3, articleSortType: "RANKING_DESC", lastInfo: [] } });
    await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, cursor: (env.data as { cursor: string }).cursor });
    expect(JSON.parse(c.seen[1]!.body!).articlePagingRequest).toMatchObject({ lastInfo: [1, 1060.8, "2669022623"], seed: "s-9" });
    expect(await tool(c, "area_listings", { left: 127.07, right: 127.05, top: 37.51, bottom: 37.49 })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("prices read the complex's type first when none is given, and send cpList[] three times", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/mapComplexSummaryInfo") ? ok({ complexInfo: { type: "A04" } }) : ok([{ cp: "kab" }])));
    const env = await tool(c, "price_now", { complex: 236, pyeong: 1 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ cp: "kab" }] });
    const q = url(c.seen[1]!).searchParams;
    expect(url(c.seen[1]!).pathname).toBe("/front-api/v1/complex/marketPrice/recent");
    expect(q.get("realEstateType")).toBe("A04");
    expect(q.getAll("cpList[]")).toEqual(["kab", "kbstar", "neonet"]);
    await tool(c, "trades", { complex: 236, pyeong: 1, type: "A01", from: "2026-01-01", to: "2026-06-30" });
    const t = url(c.seen[2]!).searchParams;
    expect(Object.fromEntries(t)).toEqual({ complexNumber: "236", pyeongTypeNumber: "1", startDate: "2026-01-01", endDate: "2026-06-30", tradeType: "A1", realEstateType: "A01" });
  });

  it("a size people say (84) is every type of that size, and a number the complex does not have lists what it has", async () => {
    const LIST = [{ number: 7, name: "84A", exclusiveArea: 59.96, householdCount: 746 }, { number: 8, name: "107I", exclusiveArea: 84.94, householdCount: 26 }, { number: 12, name: "108K", exclusiveArea: 84.98, householdCount: 5 }, { number: 11, name: "107A", exclusiveArea: 84.98, householdCount: 731 }];
    const trades: Record<string, unknown[]> = { 12: [{ tradeDate: "2026-12-18", deposit: 1 }], 11: [{ tradeDate: "2026-12-18", deposit: 1 }, { tradeDate: "2026-12-01", deposit: 2 }], 8: [{ tradeDate: "2026-12-10", deposit: 3 }] };
    const c = await core((r) => {
      const u = url(r), p = u.pathname;
      if (p.endsWith("/pyeongList")) return ok(LIST);
      if (p.endsWith("/realPrice/list")) return ok(trades[u.searchParams.get("pyeongTypeNumber")!] ?? []);
      if (p.endsWith("/marketPrice/recent")) return ok(u.searchParams.get("pyeongTypeNumber") === "11" ? [{ cp: "kab" }] : []);
      const types = (JSON.parse(r.body!) as { pyeongTypes: number[] }).pyeongTypes;
      return ok(types.includes(11) ? { totalCount: 2, hasNextPage: false, list: [{ n: 1 }] } : { totalCount: 0, hasNextPage: false, list: [] });
    });
    const t = await tool(c, "trades", { complex: 1, pyeong: 84, trade: "B1", type: "A01" });
    expect(t.data).toEqual([{ tradeDate: "2026-12-18", deposit: 1, exclusiveArea: 84.98 }, { tradeDate: "2026-12-10", deposit: 3, exclusiveArea: 84.94 }, { tradeDate: "2026-12-01", deposit: 2, exclusiveArea: 84.98 }]);
    expect(t.note).toMatch(/전용 84㎡, all of it: 84\.98㎡ \(107A, 108K\); 84\.94㎡ \(107I\)\./);
    const now = await tool(c, "price_now", { complex: 1, pyeong: 84, type: "A01" });
    expect(now).toMatchObject({ ok: true, data: [{ cp: "kab" }], note: expect.stringMatching(/its type 107A.*Not included: 107I \(pyeong 8\), 108K \(pyeong 12\), 31 of 762 households/) });
    expect(await tool(c, "listings", { complex: 1, pyeong: [84] })).toMatchObject({ ok: true, data: { total: 2 }, note: expect.stringContaining("next page") });
    // One of its types without a trade has none: nothing is put in its place.
    expect(await tool(c, "trades", { complex: 1, pyeong: 7, type: "A01" })).toMatchObject({ ok: true, data: [] });
    expect(await tool(c, "trades", { complex: 1, pyeong: 34, type: "A01" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/전용 59㎡ \(pyeong 7\); 전용 84㎡ \(pyeong 11, 8, 12\).*33~34평: 84/) });
  });

  it("the site's own failure is the error; not signed in is needs_user", async () => {
    const c = await core(() => answer({ detailCode: "FST_ERR_VALIDATION", message: "" }));
    const env = await tool(c, "listing_stats", { complex: 1 });
    expect(env).toMatchObject({ ok: false });
    expect(env.error).toMatch(/FST_ERR_VALIDATION/);
    const out = await core(() => { throw needsSignIn("https://fin.land.naver.com", "not signed in"); });
    expect(await tool(out, "listing_stats", { complex: 236 })).toMatchObject({ ok: false, cause: "needs_user" });
  });

  it("article reads the 매물 from the page's React Query state and adds fees and tax", async () => {
    const state = JSON.stringify([{ queryKey: ["x"] }, { state: { data: { isSuccess: true, result: { priceInfo: { price: 3100000000 }, detailInfo: { articleDetailInfo: { articleNumber: "2668726280", articleDescription: "남향 {수리}" } } } } } }]);
    const html = `<html><script>self.__next_f.push([1,${JSON.stringify(state)}])</script></html>`;
    expect(articleFromPage(html)).toMatchObject({ priceInfo: { price: 3100000000 }, detailInfo: { articleDetailInfo: { articleDescription: "남향 {수리}" } } });
    const c = await core((r) => (url(r).pathname.startsWith("/articles/") ? answer(html, "text/html") : ok({ fee: 1 })));
    const env = await tool(c, "article", { article: "2668726280" });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { priceInfo: { price: 3100000000 }, agent_fee: { fee: 1 }, tax: { fee: 1 } } });
    expect(await tool(c, "article", { article: "../x" })).toMatchObject({ ok: false, cause: "bad_request" });
  });
});
