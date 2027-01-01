// KB numbers the 주택형 of all complexes together and answers for whatever number it gets: "84" for a size brought the
// trades of another complex. The number is looked up among the complex's own types first.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const TYPES = [
  { 면적일련번호: 190446, 공급면적: 84.9, 전용면적: 59.96, 주택형타입내용: "A", 세대수: 746 },
  { 면적일련번호: 225096, 공급면적: 110.5, 전용면적: 84.94, 주택형타입내용: "F", 세대수: 300 },
  { 면적일련번호: 224468, 공급면적: 110.4, 전용면적: 84.98, 주택형타입내용: "D", 세대수: 1480 },
];
/** KB's preSalePrices with 면적그룹여부 1: every trade of the types of one supply area in 평, newest first, each with its number. */
const PYEONG: Record<string, string[]> = { "190446": ["190446"], "225096": ["225096", "224468"], "224468": ["225096", "224468"] };
const grouped = (area: string, trades: Record<string, unknown[]>) => PYEONG[area]!.flatMap((id) => (trades[id] ?? []).map((t, i) => { const r = t as Record<string, unknown>; return { 수집일련번호: `${id}-${i}`, 면적일련번호: id, ...r, 계약년월일: `${String(r.계약년월)}${String(r.계약일).padStart(2, "0")}` }; }))
  .sort((x, y) => y.계약년월일.localeCompare(x.계약년월일));
const TRADES: Record<string, unknown[]> = {
  "224468": [{ 계약년월: "202612", 계약일: "24", 전세실거래금액: 133000 }, { 계약년월: "202612", 계약일: "3", 전세실거래금액: 130000 }],
  "225096": [{ 계약년월: "202612", 계약일: "21", 전세실거래금액: 120000 }],
  "84": [{ 계약년월: "201706", 계약일: "17", 매매실거래금액: 98000 }],
};

async function run(name: string, args: Record<string, unknown>) {
  const seen: string[] = [];
  const c = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
    respond: (r) => {
      const u = r.url, area = u.searchParams.get("면적일련번호") ?? "";
      seen.push(`${u.pathname.split("/").at(-1)} ${area}`.trim());
      const data = u.pathname.endsWith("/mpriByType") ? TYPES : u.pathname.endsWith("/preSalePrices") ? { dataList: grouped(area, TRADES) } : u.pathname.endsWith("/LatestRealTranPrc") ? TRADES[area] ?? [] : u.pathname.endsWith("/pubLandPriceByDong") ? [{ 동명: "1", 최소공급면적: 84.9, 최대공급면적: 84.9, 최소공시가격: 1_000_000_000, 최대공시가격: 1_100_000_000, 공시년월일: "2025-01-01" }, { 동명: "10", 최소공급면적: 110.4, 최대공급면적: 110.4, 최소공시가격: 2_568_000_000, 최대공시가격: 2_702_000_000 }] : { 시세: [{ 면적일련번호: Number(area) }] };
      return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data } } };
    },
  });
  const env = await c.registry.get("kbland")!.module.tools![name]!.handler(args, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));
  return { env, seen };
}

describe("kbland takes the size people say", () => {
  it("trades of 84 are those of every exact area of 전용 84㎡, newest first, and never another complex's", async () => {
    const { env, seen } = await run("trades", { complex: 32148, area: 84, trade: "2" });
    expect(env, String(env.error)).toMatchObject({ ok: true, note: expect.stringMatching(/all of it: 84\.98㎡ \(110D\); 84\.94㎡ \(110F\)/) });
    expect((env.data as Array<Record<string, unknown>>).map((r) => [r.계약일, r.전용면적])).toEqual([["24", 84.98], ["21", 84.94], ["03", 84.98]]);
    expect(seen).toEqual(["mpriByType", "preSalePrices 224468"]);
  });
  it("전세 and 월세 come from KB together: asked for one, only that one is given, read on until there are enough", async () => {
    for (const name of ["trades", "trades_detail"]) {
      const asked: string[] = [];
      const row = (i: number, kind: string) => ({ 계약년월: "202612", 계약일: String(28 - (i % 28)), 계약년월일: "20261201", 물건거래명: kind });
      const pages = [Array.from({ length: 200 }, (_, i) => row(i, i < 3 ? "전세" : "월세")), Array.from({ length: 50 }, (_, i) => row(i, i < 4 ? "전세" : "월세"))];
      const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
        const q = r.url.searchParams; if (r.url.pathname.endsWith("/mpriByType")) return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: TYPES } } };
        asked.push(`${q.get("거래구분")} ${q.get("현재페이지")} ${q.get("페이지갯수")}`); const rows = pages[Number(q.get("현재페이지")) - 1] ?? [];
        return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: name === "trades" ? rows : { dataList: rows } } } };
      } });
      const env = await c.registry.get("kbland")!.module.tools![name]!.handler({ complex: 32148, area: 225096, trade: "전세", size: 5 }, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));
      expect((env.data as Array<Record<string, unknown>>).map((r) => r.물건거래명), String(env.error)).toEqual(["전세", "전세", "전세", "전세", "전세"]);
      expect(asked).toEqual(["2 1 200", "2 2 200"]);
    }
  });
  it("trades without a size are those of the whole complex", async () => {
    const { env, seen } = await run("trades", { complex: 32148, trade: "2" });
    expect(env, String(env.error)).toMatchObject({ ok: true, note: expect.stringContaining("all sizes of the complex: 84.98㎡, 59.96㎡, 84.94㎡") });
    expect(env.data).toHaveLength(3); expect(seen).toEqual(["mpriByType", "preSalePrices 224468", "preSalePrices 190446"]);
    expect(env.note).toMatch(/does not tell a new lease \(신규\) from a renewed one.*isRenew/);
  });
  it("a period gives every trade of it, across pages and sizes; the lets of a further size are read only as far back as needed", async () => {
    // 224468 has 400 lets, two a day back from 2026-12-28; 225096 and 190446 the same.
    const day = (i: number) => new Date(Date.UTC(2026, 11, 28) - Math.floor(i / 2) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "");
    const all = Array.from({ length: 700 }, (_, i) => ({ 계약년월: day(i).slice(0, 6), 계약일: day(i).slice(6), 물건거래명: i % 2 ? "전세" : "월세" })), asked: string[] = [];
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
      const q = r.url.searchParams, page = Number(q.get("현재페이지")), size = Number(q.get("페이지갯수"));
      if (!r.url.pathname.endsWith("/mpriByType")) asked.push(`${q.get("면적일련번호")} ${page}`);
      return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: r.url.pathname.endsWith("/mpriByType") ? TYPES : r.url.pathname.endsWith("/preSalePrices") ? { dataList: all.map((t, i) => ({ ...t, 수집일련번호: `${q.get("면적일련번호")}-${i}`, 면적일련번호: q.get("면적일련번호"), 계약년월일: day(i) })).slice((page - 1) * size, page * size) } : all.slice((page - 1) * size, page * size) } } };
    } });
    const ask = (a: Record<string, unknown>) => c.registry.get("kbland")!.module.tools!.trades!.handler({ complex: 32148, ...a }, c.pipeline.context("kbland", undefined, { tool: "kbland_trades", session: TEST_SESSION, mode: "get" }));
    const half = await ask({ area: 225096, trade: "0", from: "2026-08", to: "2026-11" });
    expect(half.data, String(half.error)).toHaveLength(122 * 2);   // August to November
    expect(asked).toEqual(["225096 1", "225096 2"]);
    asked.length = 0;
    const lets = await ask({ trade: "전세", size: 150 });
    expect(lets.data).toHaveLength(150);
    expect(asked).toEqual(["224468 1", "224468 2", "190446 1"]);   // 150 of 224468 reach back 150 days, 200 rows only 100; the next 평 needs no more than what is newer
    expect(await ask({ from: "2026-12", to: "2026-01" })).toMatchObject({ ok: false, cause: "bad_request" });
  });
  it("public_price names the exclusive area of each building, and takes it", async () => {
    const { env } = await run("public_price", { complex: 32148, area: 84 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ 동명: "10", 전용면적: "84.98", 최대공시가격_read: "27억 200만원" }] });
    expect((await run("public_price", { complex: 32148 })).env).toMatchObject({ data: { length: 2 }, note: expect.stringMatching(/공시가격 of 2025, NOT of 20.*naverland_home/) });
    expect((await run("public_price", { complex: 32148, area: 114 })).env).toMatchObject({ ok: false, error: expect.stringContaining("59.96") });
  });
  it("says so when the trades of several areas together are more than asked for", async () => {
    const { env } = await run("trades", { complex: 32148, area: 84, trade: "2", size: 2 });
    expect(env.data).toHaveLength(2);
    expect(env.note).toContain("the newest 2 of the 3 read");
    expect((await run("trades", { complex: 32148, area: 84, trade: "2" })).env.note).not.toContain("newest");
  });
  it("one type's number is asked as it is; a price of 84 is the type with the most households", async () => {
    expect((await run("trades", { complex: 32148, area: 225096, trade: "2" })).env.data).toEqual(TRADES["225096"]);
    const { env, seen } = await run("price", { complex: 32148, area: 84 });
    expect(env.note).toMatch(/its type 110D \(area 224468\)\. Not included: 110F \(area 225096\), 300 of 1780 households/);
    expect(seen.at(-1)).toBe("BasePrcInfoNew 224468");
  });
  it("without a size a price is of the size with the most homes, which is said with the others", async () => {
    const { env, seen } = await run("price", { complex: 32148 });
    expect(seen.at(-1)).toBe("BasePrcInfoNew 224468");
    expect(env.note).toMatch(/no size was given: this is 전용 84㎡, the size with the most homes here.*The others, by area: 59㎡ \(\d+ homes\)/);
  });
  it("a complex KB does not know is refused: 84 of it was the 시세 of complex 86", async () => {
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { resultCode: 33210, message: "No Data." } } }) });
    for (const name of ["price", "trades", "price_history"]) {
      const env = await c.registry.get("kbland")!.module.tools![name]!.handler({ complex: 99999999, area: 84 }, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));
      expect(env, name).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("KB knows no complex 99999999") });
    }
  });
  it("a number the complex does not have is refused with the sizes it has", async () => {
    const { env, seen } = await run("trades", { complex: 32148, area: 34 });
    expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/전용 59㎡ \(area 190446\); 전용 84㎡ \(area 224468, 225096\)/) });
    expect(seen).toEqual(["mpriByType"]);
  });
});

it("every size of a complex is read, one request for each supply area in 평, and a trade under two of them is one", async () => {
  // 40 types in 20 평: KB gives a trade of types of one exclusive area in the group of each (상계주공9, 45.90㎡ of 60.78 and 64.82㎡).
  const types = Array.from({ length: 40 }, (_, i) => ({ 면적일련번호: 100 + i, 공급면적: 60 + i, 공급면적평N: String(18 + Math.floor(i / 2)), 전용면적: 40 + i, 세대수: 500 - i, 주택형타입내용: "" })), asked: string[] = [];
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => {
    const q = r.url.searchParams, id = Number(q.get("면적일련번호")), both = [id, id + 1];
    if (!r.url.pathname.endsWith("/mpriByType")) asked.push(`${r.url.pathname.split("/").at(-1)} ${q.get("면적그룹여부")}`);
    const row = (n: number, ids: string) => ({ 수집일련번호: n, 면적일련번호: ids, 전용면적: "40", 계약년월일: "20261103", 해당층수: "3", 매매실거래금액: 100, 물건거래명: "매매" });
    return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: r.url.pathname.endsWith("/mpriByType") ? types : { dataList: [...both.map((x) => row(x, String(x))), { ...row(9999, "100,102"), 취소년월일: "2026-12-19" }, row(8888, "777")] } } } };
  } });
  const env = await c.registry.get("kbland")!.module.tools!.trades!.handler({ complex: 988, from: "2026-06", to: "2026-11" }, c.pipeline.context("kbland", undefined, { tool: "kbland_trades", session: TEST_SESSION, mode: "get" }));
  expect(env.data, String(env.error)).toHaveLength(41);
  expect(env.note).toContain("every trade from 2026-06 to 2026-11: 41");
  expect(env.note).toMatch(/^1 of these 41 were cancelled afterwards/);
  expect(asked).toEqual(Array.from({ length: 20 }, () => "preSalePrices 1"));
  expect((env.data as unknown[])[0]).toEqual({ 전용면적: expect.any(Number), 계약일: "03", 매매실거래금액: 100, 조회기간: "20261103~03", 해당층수: "3", 계약년: "2026", 계약년월: "202611", 계약월: "11", 물건거래명: "매매" });
});

describe("kbland_schools", () => {
  // Answers of 헬리오시티 and 은마, 2026-12-30: 배정여부 is 1 on every row.
  const ask = async (rows: Array<[string, string | undefined]>, args: Record<string, unknown> = {}) => {
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: rows.map(([학교명, 배정동]) => ({ 학교명, 배정여부: "1", ...(배정동 === undefined ? {} : { 배정동 }) })) } } }) });
    return c.registry.get("kbland")!.module.tools!.schools!.handler({ complex: 32148, ...args }, c.pipeline.context("kbland", undefined, { tool: "kbland_schools", session: TEST_SESSION, mode: "get" }));
  };
  it("goes by the buildings: a school without any is not called assigned", async () => {
    const env = await ask([["서울가락초등학교", "202,203"], ["서울해누리초등학교", "101"], ["서울중대초등학교", undefined]]);
    expect(env.note).toContain("서울가락초등학교 2 동, 서울해누리초등학교 1 동; 서울중대초등학교: KB names no 동, so do not call it assigned"); expect(env.note).not.toContain("more than one school");
  });
  it("says which buildings stand under two schools, and when no school has any", async () => {
    expect((await ask([["서울대곡초등학교", "1,10,11"], ["서울대현초등학교", "10,11"]])).note).toContain("2 동 stand under more than one school (10, 11)");
    expect((await ask([["가초등학교", undefined]])).note).toContain("none is shown to be the assigned one");
    expect((await ask([["가중학교", undefined]], { level: "04" })).note).toContain("KB marks no assignment for 중학교");
  });
});

it("a type KB has no 시세 for has null, not 0, and the answer says where its price is", async () => {
  const of = (n: number, price: number): Record<string, unknown> => ({ 면적일련번호: n, 공급면적: "116.58", 전용면적: "84.96", 공급면적평N: "35", 세대수: 142, 주택형타입내용: "A", 매매일반거래가: price, 매매상한가: price, 매매하한가: price, 전세일반거래가: price, 월세보증금액: 0, 월임대최저금액: 0, 월임대최고금액: 0, 매매건수: 0 });
  const at = async (types: Array<Record<string, unknown>>) => {
    const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data: types } } }) });
    return await c.registry.get("kbland")!.module.tools!.types!.handler({ complex: 344342 }, c.pipeline.context("kbland", undefined, { op: "get", session: {} } as never)) as unknown as { data: { types: unknown[] }; note?: string };
  };
  const none = await at([of(1, 0), of(2, 0)]); expect(none.data.types[0]).toMatchObject({ 매매일반거래가: null, 전세일반거래가: null, 월세보증금액: null, 매매건수: 0 }); expect(none.note).toContain("KB has no 매매 시세 for any type here");
  expect((await at([of(1, 0), of(2, 60000)])).note).toContain("for 1 of the 2 types"); expect((await at([of(2, 60000)])).note ?? "").not.toContain("no 매매 시세");
});
