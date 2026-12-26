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
      const data = u.pathname.endsWith("/mpriByType") ? TYPES : u.pathname.endsWith("/LatestRealTranPrc") ? TRADES[area] ?? [] : { 시세: [{ 면적일련번호: Number(area) }] };
      return { status: 200, json: { dataHeader: { resultCode: "10000" }, dataBody: { data } } };
    },
  });
  const env = await c.registry.get("kbland")!.module.tools![name]!.handler(args, c.pipeline.context("kbland", undefined, { tool: `kbland_${name}`, session: TEST_SESSION, mode: "get" }));
  return { env, seen };
}

describe("kbland takes the size people say", () => {
  it("trades of 84 are those of every exact area of 전용 84㎡, newest first, and never another complex's", async () => {
    const { env, seen } = await run("trades", { complex: 32148, area: 84, kind: "2" });
    expect(env, String(env.error)).toMatchObject({ ok: true, note: expect.stringMatching(/all of it: 84\.98㎡ \(110D\); 84\.94㎡ \(110F\)/) });
    expect((env.data as Array<Record<string, unknown>>).map((r) => [r.계약일, r.전용면적])).toEqual([["24", 84.98], ["21", 84.94], ["3", 84.98]]);
    expect(seen).toEqual(["mpriByType", "LatestRealTranPrc 224468", "LatestRealTranPrc 225096"]);
  });
  it("says so when the trades of several areas together are more than asked for", async () => {
    const { env } = await run("trades", { complex: 32148, area: 84, kind: "2", size: 2 });
    expect(env.data).toHaveLength(2);
    expect(env.note).toContain("the newest 2 of the 3 read");
    expect((await run("trades", { complex: 32148, area: 84, kind: "2" })).env.note).not.toContain("newest");
  });
  it("one type's number is asked as it is; a price of 84 is the type with the most households", async () => {
    expect((await run("trades", { complex: 32148, area: 225096, kind: "2" })).env.data).toEqual(TRADES["225096"]);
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
