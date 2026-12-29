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
      const data = u.pathname.endsWith("/mpriByType") ? TYPES : u.pathname.endsWith("/LatestRealTranPrc") ? TRADES[area] ?? [] : u.pathname.endsWith("/pubLandPriceByDong") ? [{ 동명: "1", 최소공급면적: 84.9, 최대공급면적: 84.9, 최소공시가격: 1_000_000_000, 최대공시가격: 1_100_000_000 }, { 동명: "10", 최소공급면적: 110.4, 최대공급면적: 110.4, 최소공시가격: 2_568_000_000, 최대공시가격: 2_702_000_000 }] : { 시세: [{ 면적일련번호: Number(area) }] };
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
    expect((env.data as Array<Record<string, unknown>>).map((r) => [r.계약일, r.전용면적])).toEqual([["24", 84.98], ["21", 84.94], ["3", 84.98]]);
    expect(seen).toEqual(["mpriByType", "LatestRealTranPrc 224468", "LatestRealTranPrc 225096"]);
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
    expect(env.data).toHaveLength(3); expect(seen).toHaveLength(4);
  });
  it("public_price names the exclusive area of each building, and takes it", async () => {
    const { env } = await run("public_price", { complex: 32148, area: 84 });
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ 동명: "10", 전용면적: "84.98", 최대공시가격_read: "27억 200만원" }] });
    expect((await run("public_price", { complex: 32148 })).env.data).toHaveLength(2);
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
  it("a number the complex does not have is refused with the sizes it has", async () => {
    const { env, seen } = await run("trades", { complex: 32148, area: 34 });
    expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/전용 59㎡ \(area 190446\); 전용 84㎡ \(area 224468, 225096\)/) });
    expect(seen).toEqual(["mpriByType"]);
  });
});
