// 네이버페이 부동산 (naverland): every tool goes through the user's fin.land.naver.com tab (design 2026-12-18-naverland).
// Shapes were confirmed by hand in a signed-in Chrome on 2026-12-18/19; here a stand-in tab checks what is sent and how
// the answers read.
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { SiteAnswer, SiteRequest } from "../../src/core/site-request.js";
import { needsSignIn } from "../../src/core/site-request.js";
import { articleFromPage, naverland } from "../../connectors/naverland/index.js";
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
    const placed = await tool(c, "search", { keyword: "강남 은마 아파트" });
    expect(placed).toMatchObject({ ok: true, data: { totalCount: 1 }, note: expect.stringMatching(/"은마", without the place/) });
    expect(c.seen.slice(3).map((r) => url(r).searchParams.get("keyword"))).toEqual(["강남 은마 아파트", "강남 은마"]);   // 은마 is still known from before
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
    expect(await tool(c, "listings", { complex: 236, size: 121 })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await tool(c, "listings", { complex: 236, cursor: "x" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.seen).toHaveLength(2);
  });

  it("listings within the money asked for: the site's list of a complex takes no price", async () => {
    const row = (articleNumber: string, tradeType: string, priceInfo: object) => ({ representativeArticleInfo: { articleNumber, tradeType, priceInfo, spaceInfo: { supplySpace: 84.75, exclusiveSpace: 59.96, supplySpaceName: "84" } } });
    const c = await core(() => ok({ hasNextPage: false, totalCount: 3, list: [row("1", "B2", { warrantyPrice: 100_000_000, rentPrice: 3_000_000 }), row("2", "B2", { warrantyPrice: 500_000_000, rentPrice: 1_000_000 }), row("3", "B1", { warrantyPrice: 90_000_000, rentPrice: 0 })] }));
    const env = await tool(c, "listings", { complex: 22627, deposit_max: 100_000_000, rent_max: 3_500_000, sort: "RANKING_DESC", brief: true });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { rows: [{ representativeArticleInfo: { articleNumber: "1", size_read: "전용 59.96㎡ (공급 84.75㎡, 26평)", price_read: "월세 보증금 1억원, 월 300만원" } }] }, note: expect.stringContaining("1 of the 3 매물 read") });
    expect((env.data as { rows: unknown[] }).rows).toHaveLength(1);
    expect(JSON.parse(String(c.seen[0]!.body))).toMatchObject({ tradeTypes: ["B2"], articleSortType: "PRICE_ASC", size: 30 });
    const dear = await core(() => ok({ hasNextPage: true, lastInfo: [1], seed: "s", totalCount: 479, list: [row("1", "A1", { dealPrice: 2_600_000_000 }), row("2", "A1", { dealPrice: 2_800_000_000 })] }));
    expect((await tool(dear, "listings", { complex: 22627, price_max: 2_700_000_000 })).note).toContain("no cheaper one is left");
    expect(await tool(c, "listings", { complex: 22627, deposit_max: 10_000 - 1 })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("prices of a complex and its 시세 are in words beside the numbers; the 전세가율 is no amount", async () => {
    const c = await core((r) => ok(url(r).pathname.endsWith("/stats") ? { price: { dealMinPrice: 3_200_000_000 } } : [{ cp: "kab", dealAveragePrice: 3_150_000_000, dealPriceRange: { ceiling: 3_300_000_000, floor: 3_000_000_000 }, leasePerDealRate: { ceiling: 45, floor: 41 } }]));
    expect(JSON.stringify((await tool(c, "price_now", { complex: 1, pyeong: 2, type: "A01" })).data)).toContain('"dealAveragePrice_read":"31억 5,000만원","dealPriceRange":{"ceiling":3300000000,"ceiling_read":"33억원","floor":3000000000,"floor_read":"30억원"},"leasePerDealRate":{"ceiling":45,"floor":41}');
  });
  it("area_listings sends the floor, direction, size of the complex and age as the site does", async () => {
    const c = await core(() => ok({ totalCount: 0, list: [] }));
    await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, floor: ["FLF01"], direction: ["SS"], households_min: 1000, built_within: 5, move_in_now: true });
    expect(JSON.parse(c.seen[0]!.body!).filter).toMatchObject({ floorTypes: ["FLF01"], directionTypes: ["SS"], householdNumber: { min: 1000 }, approvalElapsedYear: { max: 6 }, moveInTypes: ["MVF01"] });
  });
  it("area_listings asks for the 매물 list in the box (not only the count) and pages with the seed", async () => {
    const c = await core(() => ok({ seed: "s-9", lastInfo: [1, 1060.8, "2669022623"], hasNextPage: true, totalCount: 789, list: [{ representativeArticleInfo: { articleNumber: "2668996506" } }] }));
    const env = await tool(c, "area_listings", { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49, size: 3 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 789, has_next: true, rows: [{ representativeArticleInfo: { articleNumber: "2668996506" } }] } });
    expect(url(c.seen[0]!).pathname).toBe("/front-api/v1/article/boundedArticles");
    const body = JSON.parse(c.seen[0]!.body!);
    expect(body).toMatchObject({ boundingBox: { left: 127.05, right: 127.07, top: 37.51, bottom: 37.49 }, precision: 15, articlePagingRequest: { size: 3, articleSortType: "RANKING_DESC", lastInfo: [] } });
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

  it("more 매물 than the site gives at once come page after page, and a page that fails leaves the others and where to go on", async () => {
    let fail = false;
    const c = await core((r) => {
      const b = JSON.parse(r.body!) as { size: number; lastInfo: number[] }, at = b.lastInfo[0] ?? 0;
      if (fail && at >= 30) return answer({ isSuccess: false, detailCode: "X", message: "no" });
      return ok({ seed: "s", lastInfo: [at + b.size], hasNextPage: at + b.size < 70, totalCount: 70, list: Array.from({ length: Math.min(b.size, 70 - at) }, (_, i) => ({ n: at + i })) });
    });
    const n = (e: object) => ((e as { data?: unknown }).data as { rows: { n: number }[] }).rows.map((r) => r.n);
    const fifty = await tool(c, "listings", { complex: 1, size: 50 });
    expect([n(fifty).length, new Set(n(fifty)).size, c.seen.map((r) => (JSON.parse(r.body!) as { size: number }).size)]).toEqual([50, 50, [30, 20]]);
    expect(fifty.data).toMatchObject({ total: 70, has_next: true, cursor: JSON.stringify({ lastInfo: [50], seed: "s" }) });
    const all = await tool(c, "listings", { complex: 2, size: 120 });
    expect(n(all)).toHaveLength(70); expect(all.data).toMatchObject({ has_next: false, cursor: null });
    fail = true;
    const part = await tool(c, "listings", { complex: 3, size: 60 });
    expect(part).toMatchObject({ ok: true, note: expect.stringContaining("only 30 of the 60"), data: { cursor: JSON.stringify({ lastInfo: [30], seed: "s" }) } });
  });

  it("brief leaves out the copies other 중개사 posted, not how many there are; the whole answer says when they fill it", async () => {
    const photos = Array.from({ length: 14 }, (_, i) => ({ imagePath: `https://img.example/${i}${"p".repeat(120)}` })), one = { articleNumber: "1", priceInfo: { dealPrice: 5 }, articleMedia: { imageCount: 14, photos }, articleMediaDto: { imageCount: 14, photos } };
    const c = await core(() => ok({ hasNextPage: false, totalCount: 1, list: [{ representativeArticleInfo: one, duplicatedArticleInfo: { realtorCount: 9, representativePriceInfo: { dealPrice: { min: 4 } }, articleInfoList: Array(9).fill(one) } }, { representativeArticleInfo: { articleNumber: "2" } }] }));
    const brief = await tool(c, "listings", { complex: 1, brief: true });
    expect((brief.data as { rows: unknown }).rows).toEqual([
      { representativeArticleInfo: { articleNumber: "1", priceInfo: { dealPrice: 5 }, imageCount: 14 }, duplicatedArticleInfo: { realtorCount: 9, representativePriceInfo: { dealPrice: { min: 4 } } } },
      { representativeArticleInfo: { articleNumber: "2" } }]);
    expect(brief.note).toBeUndefined();
    const whole = await tool(c, "listings", { complex: 1 });
    expect((whole.data as { rows: { duplicatedArticleInfo?: { articleInfoList: unknown[] } }[] }).rows[0]!.duplicatedArticleInfo!.articleInfoList).toHaveLength(9);
    expect(whole.note).toContain("brief: true");
    expect((await tool(c, "listings", { complex: 1, brief: true, sort: "PRICE_ASC" })).note).toMatch(/lowest price any 중개사 posted.*minPrice/);
  });

  it("시세 of many years are asked for five at a time and come together, as rows when asked for", async () => {
    const c = await core((r) => { const d = url(r).searchParams.get("startDate")!; return ok([{ cp: "kab", dealPrices: { [d]: 100 }, dealPriceRanges: { [d]: { ceiling: 110, floor: 90 } } }, ...(d > "2020" ? [{ cp: "kbstar", dealPrices: { [d]: 105 } }] : [])]); });
    const q = { complex: 1, pyeong: 2, type: "A01", from: "2015-01-01", to: "2026-12-28" };
    const env = await tool(c, "prices", q);
    expect(c.seen.map((r) => [url(r).searchParams.get("startDate"), url(r).searchParams.get("endDate")])).toEqual([["2015-01-01", "2019-12-31"], ["2020-01-01", "2024-12-31"], ["2025-01-01", "2026-12-28"]]);
    expect(env.data).toMatchObject([{ cp: "kab", dealPrices: { "2015-01-01": 100, "2020-01-01": 100, "2025-01-01": 100 } }, { cp: "kbstar", dealPrices: { "2020-01-01": 105, "2025-01-01": 105 } }]);
    expect(env.params).toMatchObject({ startDate: "2015-01-01", endDate: "2026-12-28" });   // the whole time, not its last part
    const rows = (await tool(c, "prices", { ...q, by_date: true })).data as unknown[];
    expect(rows).toHaveLength(5);
    expect(rows[0]).toEqual({ date: "2015-01-01", cp: "kab", deal: 100, deal_low: 90, deal_high: 110, deposit: null, deposit_low: null, deposit_high: null, rate_low: null, rate_high: null });
    const yearly = await tool(c, "prices", { ...q, each: "year" });
    expect((yearly.data as Array<{ date: string; cp: string }>).map((r) => `${r.date} ${r.cp}`)).toEqual(["2015-01-01 kab", "2020-01-01 kab", "2020-01-01 kbstar", "2025-01-01 kab", "2025-01-01 kbstar"]);
    expect(yearly.note).toContain("not an average");
    expect(await tool(c, "prices", { ...q, from: "2027-01-01" })).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("a redevelopment area's 매물 are asked for 30 at most, and the next page with the cursor", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/articleList") ? ok({ seed: "s", lastInfo: [3], hasNextPage: true, totalCount: 48, list: [{ n: 1 }] }) : ok({ name: "A" })));
    expect(await tool(c, "redevelopment", { area: 1, size: 31 })).toMatchObject({ ok: false, cause: "bad_request" });
    const first = await tool(c, "redevelopment", { area: 1 }), l = (first.data as { listings: { cursor: string } }).listings;
    expect(l).toMatchObject({ totalCount: 48, list: [{ n: 1 }] });
    await tool(c, "redevelopment", { area: 1, cursor: l.cursor });
    expect(JSON.parse(c.seen.at(-1)!.body!)).toMatchObject({ size: 30, lastInfo: [3], seed: "s" });
  });

  it("a number with nothing behind it is told as that, not as a changed site; a 매물 taken down without its page", async () => {
    const c = await core((r) => (r.method === "GET" && url(r).pathname.startsWith("/articles/") ? answer(`<html>${"x".repeat(9000)}</html>`, "text/html") : answer({ isSuccess: true, detailCode: "success", message: "" })));
    const none = await tool(c, "complex", { complex: 999 });
    expect(none).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/nothing under .*999/) });
    const gone = await tool(c, "article", { article: "111" });
    expect(gone).toMatchObject({ ok: false, error: expect.stringContaining("taken down") }); expect(gone).not.toHaveProperty("data");
  });

  it("no trades is only said of an answer: a list of sizes that failed is the failure", async () => {
    const c = await core((r) => (url(r).pathname.endsWith("/pyeongList") ? { ...answer({}), status: 429 } : ok([])));
    expect(await tool(c, "trades", { complex: 1, pyeong: 84, type: "A01" })).toMatchObject({ ok: false });
  });

  it("a number that is a type's and a size's too says which it was taken as", async () => {
    const LIST = [{ number: 59, name: "150B", exclusiveArea: 130.1, householdCount: 5 }, { number: 3, name: "80A", exclusiveArea: 59.9, householdCount: 900 }];
    const c = await core((r) => (url(r).pathname.endsWith("/pyeongList") ? ok(LIST) : ok([{ tradeDate: "2026-12-01" }])));
    expect((await tool(c, "trades", { complex: 1, pyeong: 59, type: "A01" })).note).toMatch(/type of that number: 150B, 전용 130\.1㎡.*pyeong 3 \(80A\)/);
    expect((await tool(c, "trades", { complex: 1, pyeong: 3, type: "A01" })).note).toBeUndefined();
  });

  it("the days are Korea's: at 8 in the morning there, today is not yesterday", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T23:00:00Z") });
    try {
      const c = await core(() => ok([{ tradeDate: "x" }]));
      await tool(c, "trades", { complex: 1, pyeong: 3, type: "A01" });
      expect(Object.fromEntries(url(c.seen[0]!).searchParams)).toMatchObject({ startDate: "2025-12-29", endDate: "2026-12-29" });
    } finally { vi.useRealTimers(); }
  });
});

describe("시세 of each month", () => {
  it("keeps the last row of each month and source", async () => {
    const c = await core(() => ok([{ cp: "kab", dealPrices: { "2026-01-05": 1, "2026-01-26": 2, "2026-02-02": 3 } }, { cp: "kbstar", dealPrices: { "2026-01-26": 9 } }]));
    const env = await tool(c, "prices", { complex: 1, pyeong: 3, type: "A01", from: "2026-01-01", to: "2026-02-28", each: "month" });
    expect((env.data as Array<{ date: string; cp: string; deal: number }>).map((r) => [r.date, r.cp, r.deal])).toEqual([["2026-01-26", "kab", 2], ["2026-01-26", "kbstar", 9], ["2026-02-02", "kab", 3]]);
  });
});

describe("재개발 구역", () => {
  it("says when one name stands under two numbers, and when a number is none", async () => {
    const area = (n: number, name: string) => ({ redevelopmentAreaNumber: n, name });
    const two = await core(() => ok({ totalCount: 3, list: [area(11, "가구역"), area(12, "가구역"), area(13, "나구역")] }));
    const note = (await tool(two, "search", { keyword: "가", kind: "redevelopmentAreas" })).note as string;
    expect(note).toContain("가구역 is listed under 2 numbers (11, 12)"); expect(note).not.toContain("나구역");
    const none = await core(() => ok({}));
    expect(await tool(none, "redevelopment", { area: 1 })).toMatchObject({ ok: false, cause: "bad_request" });
  });
});

describe("매물 near a place", () => {
  const station = { stationName: "강남역", coordinates: { xCoordinate: 127.027619, yCoordinate: 37.497952 } };
  it("finds the place by name and sends the conditions as the map does", async () => {
    const c = await core((r) => (url(r).pathname.includes("/autocomplete/subwayStations") ? ok({ totalCount: 1, list: [station] }) : ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 1, list: [{ representativeArticleInfo: { articleNumber: "1" } }] })));
    const env = await tool(c, "area_listings", { near: "강남역 근처", kinds: ["A02"], trade: ["B2"], deposit_max: 10_000_000, rent_max: 1_000_000, area_min: 20, walk_max: 5 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: { total: 1 } }); expect(env.note).toContain("of 강남역");
    const body = JSON.parse(c.seen.at(-1)!.body!);
    expect(body.filter).toMatchObject({ tradeTypes: ["B2"], realEstateTypes: ["A02"], warrantyPrice: { max: 10_000_000 }, rentPrice: { max: 1_000_000 }, space: { min: 20 }, filtersExclusiveSpace: true, walkingMinuteToSubwayStation: { max: 5 } });
    expect(body.filter.dealPrice).toBeUndefined();
    const b = body.boundingBox; expect((b.top - b.bottom) * 111_320).toBeCloseTo(1600, 0); expect((b.right + b.left) / 2).toBeCloseTo(127.027619, 6);
  });
  it("a station with its region before it: 마포구 공덕역, and 부산 시청역 is not the one in Seoul", async () => {
    const at = (x: number, y: number) => ({ coordinates: { xCoordinate: x, yCoordinate: y } });
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"), kind = u.pathname.split("/").at(-1);
      if (!u.pathname.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      const list = kind === "subwayStations" ? (q === "공덕역" ? [{ stationName: "공덕역", ...at(126.9515, 37.5446) }] : q === "시청역" ? [{ stationName: "시청역", ...at(126.9753, 37.5635) }, { stationName: "시청역", ...at(127.3867, 36.3517) }, { stationName: "시청역", ...at(129.0767, 35.1798) }] : q === "부산역" ? [{ stationName: "부산역", ...at(129.0393, 35.1145) }] : q === "해운대역" ? [{ stationName: "해운대역", ...at(129.1588, 35.1636) }] : [])
        : kind === "legalDivisions" ? (q === "마포구" ? [{ legalDivisionName: "서울시 마포구", ...at(126.9084, 37.5663) }] : q === "부산" ? [{ legalDivisionName: "부산시 중구", ...at(129.0323, 35.1062) }] : q === "강릉시" ? [{ legalDivisionName: "강원도 강릉시", ...at(128.876, 37.7519) }] : [])
          : kind === "complexes" && q?.startsWith("부산 ") === true ? [{ complexName: "시청역푸르지오", legalDivisionName: "부산시", ...at(129, 35) }] : [];
      return ok({ totalCount: list.length, list }); });
    const box = () => JSON.parse(c.seen.at(-1)!.body!).boundingBox as { left: number; right: number };
    expect((await tool(c, "area_listings", { near: "마포구 공덕역" })).note).toContain("of 공덕역");
    expect((await tool(c, "area_listings", { near: "부산 시청역" })).note).toContain("of 시청역"); expect((box().left + box().right) / 2).toBeCloseTo(129.0767, 3);
    expect((await tool(c, "area_listings", { near: "부산 해운대역" })).note).toContain("of 해운대역");
    const bare = await tool(c, "area_listings", { near: "시청역" }); expect(bare.note).toContain("2 more stations named 시청역"); expect((box().left + box().right) / 2).toBeCloseTo(126.9753, 3);
    expect(await tool(c, "area_listings", { near: "강릉시 시청역" })).toMatchObject({ ok: false });
  });
  it("광주 북구 is found as 전남광주시 북구, not as a complex near it", async () => {
    const c = await core((r) => { const u = url(r), q = u.searchParams.get("keyword"); if (!u.pathname.includes("/autocomplete/")) return ok({ totalCount: 0, list: [] });
      return ok(u.pathname.endsWith("legalDivisions") && q === "북구" ? { totalCount: 2, list: ["부산시 북구", "전남광주시 북구"].map((legalDivisionName, i) => ({ legalDivisionName, coordinates: { xCoordinate: 127 + i, yCoordinate: 35 } })) } : u.pathname.endsWith("complexes") ? { totalCount: 1, list: [{ complexName: "운암", coordinates: { xCoordinate: 126, yCoordinate: 35 } }] } : { totalCount: 0, list: [] }); });
    expect((await tool(c, "area_listings", { near: "광주 북구" })).note).toContain("of 전남광주시 북구");
  });
  it("refuses 만원 for 원, no place at all, and a name nothing has", async () => {
    const c = await core(() => ok({ totalCount: 0, list: [] }));
    expect(await tool(c, "area_listings", { near: "강남역", deposit_max: 1000 })).toMatchObject({ ok: false, cause: "bad_request" });
    const turned = await tool(c, "area_listings", { near: "강남역", price_min: 900_000_000, price_max: 500_000_000 }); expect(turned.error).toContain("is more than price_max");
    expect(await tool(c, "area_listings", {})).toMatchObject({ ok: false, cause: "bad_request" });
    expect(c.seen).toHaveLength(0);
    expect(await tool(c, "area_listings", { near: "없는곳" })).toMatchObject({ ok: false, cause: "bad_request" }); expect(c.seen).toHaveLength(4);
  });
});

it("a search for a station's complexes points to the 매물 around it, one complex's name does not", async () => {
  const c = await core(() => ok({ totalCount: 32, list: [{ complexNumber: 1, complexName: "강남역가" }] }));
  expect((await tool(c, "search", { keyword: "강남역 오피스텔" })).note).toContain('naverland_area_listings({"near": "강남역"');
  expect((await tool(c, "search", { keyword: "헬리오시티" })).note).toBeUndefined();
  const few = await core(() => ok({ totalCount: 1, list: [{ complexNumber: 1, complexName: "가" }] }));
  expect((await tool(few, "search", { keyword: "홍대입구역 근처 오피스텔" })).note).toContain('"near": "홍대입구역"');
  expect((await tool(few, "search", { keyword: "대치동 은마" })).note).toBeUndefined();
});

describe("the kinds and the place of a map search", () => {
  const list = { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] };
  it("asks for 빌라 with its three sibling kinds, and 토지 is E03", async () => {
    const c = await core(() => ok(list)), box = { left: 127, right: 127.1, top: 37.58, bottom: 37.5 };
    await tool(c, "area_listings", { ...box, kinds: ["C02"] });
    expect(JSON.parse(c.seen[0]!.body!).filter.realEstateTypes).toEqual(["C02", "A05", "A06", "A07"]);
    const words = naverland.tools!.area_listings!.input!.kinds!.words as Record<string, string>;
    expect(words).toMatchObject({ 토지: "E03", 사무실: "D01", 지식산업센터: "E04" });
    expect(await tool(c, "area_listings", { ...box, kinds: ["X1"] })).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("takes a bare name as the station first, and a complex without the word 아파트", async () => {
    const at = { coordinates: { xCoordinate: 127, yCoordinate: 37.5 } };
    const c = await core((r) => { const u = url(r), k = u.searchParams.get("keyword"); return ok(k === "판교역" ? { list: [{ stationName: "판교역", ...at }] } : k === "은마" && u.pathname.endsWith("/complexes") ? { list: [{ complexName: "은마", legalDivisionName: "대치동", ...at }] } : { ...list }); });
    expect((await tool(c, "area_listings", { near: "판교" })).note).toContain("of 판교역");
    expect((await tool(c, "area_listings", { near: "은마아파트" })).note).toContain("of 은마 (대치동)");
    expect((await tool(c, "area_listings", { near: "은마" })).note).toContain("of 은마 (대치동)");
  });
});

it("trades refuses a day that is none before it asks the site", async () => {
  const c = await core(() => ok([]));
  expect(await tool(c, "trades", { complex: 1, pyeong: 84, type: "A01", from: "2026-13-01" })).toMatchObject({ ok: false, cause: "bad_request" });
  expect(c.seen).toHaveLength(0);
});

describe("how far a map search reaches", () => {
  const list = { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] };
  it("asks at the zoom that covers the box, and refuses one the site would cut", async () => {
    const at = (name: string) => ({ legalDivisionName: name, coordinates: { xCoordinate: 127.5, yCoordinate: 37.5 } });
    const c = await core((r) => { const u = url(r), k = u.searchParams.get("keyword"); return ok(k !== null && u.pathname.endsWith("/legalDivisions") ? { list: [at(k)] } : list); });
    const zoom = async (a: Record<string, unknown>): Promise<unknown> => { const e = await tool(c, "area_listings", a); return e.ok ? JSON.parse(c.seen.at(-1)!.body!).precision : e.cause; };
    expect(await zoom({ near: "망원동", within_m: 800 })).toBe(16); expect(await zoom({ near: "망원동", within_m: 2000 })).toBe(15);
    expect(await zoom({ near: "마포구" })).toBe(14); expect(await zoom({ near: "양평군" })).toBe(13);
    expect(await zoom({ left: 127, right: 127.4, top: 37.6, bottom: 37.5 })).toBe("bad_request");
  });
});

it("near takes a point for a place the site does not know", async () => {
  const c = await core(() => ok({ seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] }));
  await tool(c, "area_listings", { near: "37.8055, 128.9080", within_m: 1000 });
  expect(c.seen).toHaveLength(1);
  const b = JSON.parse(c.seen[0]!.body!).boundingBox; expect((b.top + b.bottom) / 2).toBeCloseTo(37.8055, 6); expect((b.left + b.right) / 2).toBeCloseTo(128.908, 6);
});

it("a region with a kind that is no complex, or a region alone, points to the map search too", async () => {
  const none = await core(() => ok({ totalCount: 0, list: [] })), some = await core(() => ok({ totalCount: 48, list: [{ legalDivisionName: "강원도 강릉시" }] }));
  const note = (await tool(none, "search", { keyword: "강릉 전원주택" })).note as string;
  expect(note).toContain('"near": "강릉"'); expect(note).toContain('"kinds": ["전원주택"]'); expect(none.seen).toHaveLength(1);
  expect((await tool(some, "search", { keyword: "강릉", kind: "legalDivisions" })).note).toContain('"near": "강릉"');
  expect((await tool(some, "search", { keyword: "래미안 아파트" })).note).toBeUndefined();
});

it("a bare name is the 시 or 군 of that name before the station", async () => {
  const at = (n: string) => ({ legalDivisionName: n, coordinates: { xCoordinate: 128.9, yCoordinate: 37.75 } });
  const c = await core((r) => { const u = url(r); return ok(u.pathname.endsWith("/legalDivisions") ? { list: u.searchParams.get("keyword") === "강릉" ? [at("강원도 강릉시"), at("강원도 강릉시 홍제동")] : [at("서울시 강남구")] } : u.pathname.endsWith("/subwayStations") ? { list: [{ stationName: u.searchParams.get("keyword"), coordinates: { xCoordinate: 127, yCoordinate: 37.5 } }] } : { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 0, list: [] }); });
  const gangneung = (await tool(c, "area_listings", { near: "강릉" })).note as string;
  expect(gangneung).toContain("within 8000 m"); expect(gangneung).toContain("of 강원도 강릉시"); expect(gangneung).not.toContain("홍제동");
  expect((await tool(c, "area_listings", { near: "강남" })).note).toContain("of 강남역");
});

it("listings take a building by the name people say, and name the ones there are", async () => {
  const c = await core((r) => ok(url(r).pathname.endsWith("/buildingList") ? [{ number: 1091516, name: "101" }, { number: 7, name: "A동" }] : { seed: "s", lastInfo: [1], hasNextPage: false, totalCount: 1, list: [{ n: 1 }] }));
  await tool(c, "listings", { complex: 1, dong: [101, "a동"] });
  expect(JSON.parse(c.seen.at(-1)!.body!).dongNumbers).toEqual([1091516, 7]);
  const none = await tool(c, "listings", { complex: 1, dong: ["158동"] });
  expect(none).toMatchObject({ ok: false, cause: "bad_request" }); expect(none.error).toContain("101, A");
});

it("realtors: a full page may not be all of them, as the site gives no count", async () => {
  const c = await core((r) => ok(Array.from({ length: url(r).searchParams.get("pageNumber") === "0" ? 20 : 17 }, (_, i) => ({ realtorId: `r${i}` }))));
  expect((await tool(c, "realtors", { complex: 22627 })).note).toMatch(/20 중개사, as many as were asked for: there may be more, page: 1/);
  expect((await tool(c, "realtors", { complex: 22627, page: 1 })).note).not.toMatch(/there may be more/);
});
