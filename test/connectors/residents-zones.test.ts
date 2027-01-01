// Two tools for one complex or one 재개발 구역, on a made-up site: what residents say (호갱노노), and what was sold inside a 구역 (아실).
import { describe, expect, it } from "vitest";
import { asil, notCounted, zoneCore } from "../../connectors/asil.js";
import { hogangnono } from "../../connectors/hogangnono.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { ConnectorContext } from "../../src/connectors/api.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

type Asked = { id: string; path: string; params: Record<string, string>; site?: boolean; headers?: Record<string, string> };
function site(answer: (a: Asked) => object, use: (tool: string) => object = () => ({ ok: false })) {
  const asked: Asked[] = [];
  const ctx = { now: () => Date.parse("2026-12-31T03:00:00Z"), usable: () => true, use: async (t: string) => use(t),
    get: async (id: string, path: string, o: Omit<Asked, "id" | "path"> = { params: {} }) => { const a = { ...o, id, path }; asked.push(a); return answer(a); } } as unknown as ConnectorContext;
  return { ctx, asked };
}
const ok = (data: unknown): object => ({ ok: true, data });

describe("hogangnono_residents_say", () => {
  const post = (content: string, more: object = {}) => ({ id: 1, name: "푸른별명", userHash: "aB3", content, countUp: 3, countDown: 0, date: "2026-12-30T10:00:00.000Z", isBlinded: 0, isDeleted: 0, isBlocked: 0, isResident: false, comments: [], ...more });
  const answer = (a: Asked): object => {
    if (a.path.endsWith("/searches/new")) return ok({ data: { matched: { apt: { list: [{ id: "dC7df", name: "아무파크", address: "서울 강동구 둔촌동", household: 100, start_date: "2024-11-01" }] } } } });
    if (a.path.endsWith("/summaries")) return ok({ data: { total: 370, page: 1, categorySummary: "주차가 넉넉합니다.", data: [post("자리가 많아요", { isResident: true, comments: [{ name: "푸른별명", content: "맞아요", isResident: true }] }), post("가려진 글", { isBlinded: 1 })] } });
    return ok({ data: { total: 13083, page: 1, summaryInfo: { categories: ["주차", "소음"] }, data: [post("살기 좋아요")] } });
  };
  it("sums up each topic and gives the newest posts, from the signed-in tab and without who wrote them", async () => {
    const { ctx, asked } = site(answer), env = await hogangnono.tools!.residents_say!.handler({ complex: "아무파크" }, ctx);
    expect(env).toMatchObject({ ok: true, data: { posts: 13083, topics: [{ topic: "주차", posts: 370, summary: "주차가 넉넉합니다." }, { topic: "소음" }], newest: [{ text: "살기 좋아요", resident: false, likes: 3 }] }, note: expect.stringContaining("not facts") });
    expect(JSON.stringify(env)).not.toMatch(/푸른별명|aB3/); expect(asked.slice(1).every((a) => a.site === true)).toBe(true);
  });
  it("the posts of a topic with their answers, and none the site has covered", async () => {
    const { ctx, asked } = site(answer), env = await hogangnono.tools!.residents_say!.handler({ complex: "dC7df", about: ["주차"], page: 2 }, ctx);
    expect(env).toMatchObject({ ok: true, data: { topics: [{ topic: "주차", rows: [{ text: "자리가 많아요", resident: true, answers: [{ text: "맞아요", resident: true }] }] }] } });
    expect(JSON.stringify(env)).not.toContain("가려진 글"); expect(asked[0]!.params).toMatchObject({ category: "주차", page: "2" });
  });
  it("signed out: says so, and names what needs no sign-in", async () => {
    const { ctx } = site((a) => a.path.endsWith("/searches/new") ? answer(a) : { ok: false, cause: "needs_user", error: "Not signed in to https://hogangnono.com in Chrome", next_steps: ["Ask the user to sign in to https://hogangnono.com in their Chrome"] });
    expect(await hogangnono.tools!.residents_say!.handler({ complex: "아무파크" }, ctx)).toMatchObject({ ok: false, cause: "needs_user", next_steps: [expect.stringContaining("Ask the user to sign in"), expect.stringContaining("naverland_what_residents_say")] });
  });
});

describe("asil_redevelopment_trades", () => {
  const zones = '[{"key":"PD000269","title":"재개발 한남3재정비촉진구역","sTitle":"한남3","polygon":"[{"coordinates":[[[126.9,37.5]]]}]"},{"key":"PD000270","title":"재개발 한남2재정비촉진구역"}]';
  let ministry: object[] = [];
  const naver = (tool: string): object => tool === "datagokr_home_deals" ? ok({ rows: ministry }) : ok({ list: [{ name: "한남제3재정비촉진구역", coordinates: { xCoordinate: 127.0, yCoordinate: 37.53 } }] });
  const deals = [{ type: "3", typename: "빌라", money: "22억", m2: "37.45", bldg_m2: "", dealdate: "2024.08.16", addr: "용산구 보광동 9-2" }, { type: "7", typename: "토지", money: "9,500만", m2: "2", bldg_m2: "", dealdate: "2025.05.15", addr: "용산구 한남동 3" }];
  const run = (trades: unknown, args: object = {}) => { const s = site((a) => a.path.includes("data_redevelop.jsp") ? ok(zones) : ok(trades), naver); return { ...s, env: asil.tools!.redevelopment_trades!.handler({ zone: "한남3구역", ...args }, s.ctx) }; };
  it("one 구역 has many names", () => { for (const n of ["한남3구역", "한남제3재정비촉진구역", "재개발 한남3재정비촉진구역", "한남 3 구역 재개발"]) expect(zoneCore(n)).toBe("한남3"); expect(zoneCore("한남2구역")).not.toBe("한남3"); expect(zoneCore("광명제11R구역")).toBe(zoneCore("광명11구역")); });
  it("the floor area of a 빌라 is never told as its share of the land", async () => {
    ministry = [{ date: "2024-08-16", jibun: "19-2", area_m2: 37.45, land_m2: 11, price_man_won: 220000 }];
    const env = await run(deals, { kinds: ["빌라"] }).env;
    expect(env).toMatchObject({ data: { rows: [{ "대지_㎡": null, "대지_평당_만원": null, "전용_㎡": 37.45 }] }, note: expect.stringContaining("was not found") });
  });
  it("gives what was sold inside it, the newest first, with the price a 평 of land", async () => {
    ministry = [{ date: "2024-08-16", jibun: "9-2", area_m2: 37.45, land_m2: 27.62, price_man_won: 220000 }];
    const r = run(deals), env = await r.env;
    expect(env).toMatchObject({ ok: true, data: { zone: "재개발 한남3재정비촉진구역", rows: [{ date: "2025-05-15", kind: "토지", "price_만원": 9500 }, { date: "2024-08-16", kind: "빌라", "대지_㎡": 27.62, "전용_㎡": 37.45, "대지_평당_만원": 26331 }] } });
    expect(r.asked.at(-1)).toMatchObject({ params: { key: "PD000269", min_year: "2024" }, headers: { Referer: expect.stringContaining("key=PD000269") } });
    expect(await run(deals, { kinds: ["빌라"] }).env).toMatchObject({ data: { rows: [{ kind: "빌라" }] } });
  });
  it("lets its requests carry the page they come from, without which the site gives nothing", async () => {
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => { sent = JSON.stringify(r); return { status: 200, json: [] }; } }); let sent = "";
    expect(await c.pipeline.context("asil", undefined, { tool: "asil_redevelopment_trades", session: TEST_SESSION, mode: "get" }).get("asil", "/json/data_price_redevelop_v2.jsp", { params: { key: "K" }, headers: { Referer: "https://asil.kr/redevelop/real_price_new.jsp?os=pc&key=K" } })).toMatchObject({ ok: true });
    expect(sent).toContain("real_price_new.jsp");
  });
  it("knows the same contract by its rounded price and gives the exact one; one the ministry no longer has is marked", async () => {
    ministry = [{ date: "2023-08-12", jibun: "2**", area_m2: 57.55, land_m2: 179, price_man_won: 150500 }];
    const house = { type: "4", typename: "단독", money: "15.1억", m2: "179", bldg_m2: "57.55", dealdate: "2023.08.12", addr: "동작구 노량진동 240-30" };
    const env = await run([house, { ...house, money: "17억", m2: "195", dealdate: "2023.08.02" }], { from: 2023 }).env;
    expect(env).toMatchObject({ data: { rows: [{ "price_만원": 150500, "대지_평당_만원": 2779 }, { "price_만원": 170000, not_in_ministry_list: true }] }, note: expect.stringContaining("cancelled (해제)") });
    expect((env.data as { rows: object[] }).rows[0]).not.toHaveProperty("not_in_ministry_list");
  });
  it("tells a refusal from no trade at all, and names the 구역 near one it lacks", async () => {
    expect(await run([]).env).toMatchObject({ ok: true, data: { rows: [] }, note: expect.stringContaining("has no trade") });
    expect(await run("\r\n[").env).toMatchObject({ ok: false, error: expect.stringContaining("does not mean there were none") });
    const s = site(() => ok(zones), () => ok({ list: [{ name: "한남5구역", coordinates: { xCoordinate: 127, yCoordinate: 37.5 } }] }));
    expect(await asil.tools!.redevelopment_trades!.handler({ zone: "한남5구역" }, s.ctx)).toMatchObject({ ok: false, next_steps: expect.arrayContaining(['zone: "한남2재정비촉진구역"']) });
  });
});

describe("asil_unsold", () => {
  it("a 0 between like months is no count, a 0 after a few or before a new complex is one", () => {
    expect([...notCounted([["2025-06", 906], ["2025-08", 898], ["2025-07", 0]])]).toEqual(["2025-07"]);
    expect([...notCounted([["2022-01", 8], ["2022-02", 0], ["2022-03", 415]])]).toEqual([]);
    expect([...notCounted([["2025-01", 300], ["2025-02", 0], ["2025-03", 0], ["2025-04", 0]])]).toEqual([]);
  });
});
