// kosis_data finds how many classifications a table has by itself.
import { beforeEach, describe, expect, it } from "vitest";
import { forgetFound } from "../../connectors/kosis.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

beforeEach(forgetFound);
/** A table with `levels` classifications, answering as KOSIS does (checked 2026-12-23: 20 names objL when one is missing, 21 when one is too many). */
async function table(levels: number, badCode = "") {
  const core = await testCore({
    builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kosis.default.api_key": "fakeKosisKey123456" },
    respond: (r) => {
      const q = r.url.searchParams, n = ["objL1", "objL2", "objL3", "objL4", "objL5", "objL6"].filter((k) => q.get(k)).length;
      const json = badCode !== "" && [...q.values()].includes(badCode) ? { err: "21", errMsg: "잘못된 요청 변수를 호출 하였습니다." }
        : n < levels ? { err: "20", errMsg: "필수요청변수값이 누락되었습니다. (objL)" } : n > levels ? { err: "21", errMsg: "잘못된 요청 변수를 호출 하였습니다." } : [{ C1: "00", DT: "1" }];
      return { status: 200, json };
    },
  });
  const ask = (args: Record<string, unknown>) => core.registry.get("kosis")!.module.tools!.data!.handler({ org: "101", table: "T", cycle: "M", latest: 1, ...args }, core.pipeline.context("kosis", undefined, GET));
  return { core, ask };
}

describe("kosis_codes", () => {
  it("lists a table's codes, and an answer too large for KOSIS points to it", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kosis.default.api_key": "fakeKosisKey123456" },
      respond: (r) => ({ status: 200, json: r.url.searchParams.get("method") === "getMeta" ? [{ OBJ_NM: "구분", OBJ_ID_SN: "1", ITM_ID: "A.0002", ITM_NM: "서울", TBL_ID: "T", ORG_ID: "116" }] : { err: "31", errMsg: "too many cells" } }) });
    const run = (tool: string, args: Record<string, unknown>) => core.registry.get("kosis")!.module.tools![tool]!.handler(args, core.pipeline.context("kosis", undefined, GET));
    expect((await run("codes", { org: "116", table: "T" })).data).toEqual([{ OBJ_ID_SN: "1", OBJ_NM: "구분", ITM_ID: "A.0002", ITM_NM: "서울" }]);
    expect(core.requests[0]!.url.searchParams.getAll("method")).toEqual(["getMeta"]);
    expect((await run("data", { org: "116", table: "T", cycle: "M", latest: 1 })).error).toMatch(/KOSIS 31: too many cells .*kosis_codes/);
  });
});

describe("kosis_data", () => {
  it("adds the classifications a table has and the call lacked, and says so", async () => {
    const { core, ask } = await table(3);
    const env = await ask({ obj1: "00" });
    expect(env).toMatchObject({ ok: true, data: [{ DT: "1" }] });
    expect(env.note).toMatch(/3 classifications: obj2 and obj3 added as ALL/);
    expect(core.requests).toHaveLength(3);
    expect(core.requests[2]!.url.searchParams.get("objL1")).toBe("00");
  });
  it("knows the table the next time, reaches more than four, and finds out anew when what it knew is wrong", async () => {
    const { core, ask } = await table(5); expect((await ask({ obj1: "00" })).note).toMatch(/5 classifications/); expect(core.requests).toHaveLength(5);
    const again = await ask({ obj1: "00", latest: 2 }); expect(again).toMatchObject({ ok: true, note: expect.stringMatching(/5 classifications: obj2 and obj3 and obj4 and obj5 added as ALL/) }); expect(core.requests).toHaveLength(6);
    const other = await table(2); expect((await other.ask({ obj1: "00" })).note).toMatch(/2 classifications: obj2 added as ALL/);
  });
  it("leaves out an ALL the table has no classification for", async () => {
    const { ask } = await table(1);
    const env = await ask({ obj1: "ALL", obj2: "ALL", obj3: "ALL" });
    expect(env.ok).toBe(true);
    expect(env.note).toMatch(/1 classification: obj2 and obj3 left out/);
  });
  it("a call that is right is made once, without a note", async () => {
    const { core, ask } = await table(2);
    const env = await ask({ obj1: "00", obj2: "10" });
    expect(env.ok).toBe(true);
    expect(env.note ?? "").not.toContain("classification");
    expect(core.requests).toHaveLength(1);
  });
  it("never drops a code the caller chose, and gives up with the provider's words", async () => {
    const { core, ask } = await table(1);
    const own = await ask({ obj1: "00", obj2: "10" });
    expect(own).toMatchObject({ ok: false, error: expect.stringContaining("KOSIS 21") });
    expect(core.requests).toHaveLength(1);
    const wrong = await (await table(2, "zz")).ask({ obj1: "zz", obj2: "ALL" });
    expect(wrong).toMatchObject({ ok: false, error: expect.stringContaining("KOSIS 21") });
    expect((await (await table(9)).ask({})).error).toContain("KOSIS 20");
  });
});

it("kosis_data says which quarter or half a period is: 202603 of a quarterly table is the third quarter, not March", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kosis.default.api_key": "fakeKosisKey123456" },
    respond: (r) => ({ status: 200, json: [{ PRD_SE: r.url.searchParams.get("prdSe"), PRD_DE: r.url.searchParams.get("prdSe") === "Y" ? "2026" : "202603", DT: "5" }] }) });
  const run = async (args: Record<string, unknown>) => (await core.registry.get("kosis")!.module.tools!.data!.handler({ org: "101", table: "T", ...args }, core.pipeline.context("kosis", undefined, GET))).data;
  expect(await run({ cycle: "Q", latest: 1 })).toEqual([{ PRD_SE: "Q", PRD_DE: "202603", PRD_read: "2026 Q3 (Jul-Sep)", DT: "5" }]);
  expect(await run({ cycle: "M", latest: 1 })).toEqual([{ PRD_SE: "M", PRD_DE: "202603", DT: "5" }]);
  expect(await run({ cycle: "Y", latest: 1 })).toEqual([{ PRD_SE: "Y", PRD_DE: "2026", DT: "5" }]);
  await run({ cycle: "Q", start: "2025Q4", end: "2026 q3" });
  const q = core.requests.at(-1)!.url.searchParams;
  expect([q.get("startPrdDe"), q.get("endPrdDe")]).toEqual(["202504", "202603"]);
});
