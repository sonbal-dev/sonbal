import { readFileSync } from "node:fs";
import { rone } from "../../connectors/rone.js";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConnector } from "../../src/connectors/schema.js";
import { render } from "../../src/core/envelope.js";
import { FRED_EXAMPLE } from "../helpers/fixtures.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const KEY = { "fred.default.api_key": "fakeFredKey123456" };

describe("built-in connector fred", () => {
  it("sends the key in the query and hides it from params", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: KEY });
    const env = await core.pipeline.call({ connector: "fred", method: "GET", path: "/fred/series/observations", params: { series_id: "DGS10" } }, GET);
    const q = core.requests[0]!.url.searchParams;
    expect(q.get("api_key")).toBe("fakeFredKey123456");
    expect(q.get("file_type")).toBe("json");
    expect(env.params).toEqual({ series_id: "DGS10", file_type: "json" });
    expect(render(env, {}, core.redactor)).not.toContain("fakeFredKey");
  });

  it("turns error_code into a failure", async () => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, secrets: KEY,
      respond: () => ({ status: 400, json: { error_code: 400, error_message: "Bad Request. The series does not exist." } }),
    });
    const env = await core.pipeline.call({ connector: "fred", method: "GET", path: "/fred/series/observations", params: { series_id: "NOPE" } }, GET);
    expect(env.ok).toBe(false);
    expect(env.error).toMatch(/FRED 400/);
  });

  it("fred_series returns date/value rows", async () => {
    const core = await testCore({
      builtinDir: REPO_CONNECTORS, secrets: KEY,
      respond: () => ({ status: 200, json: { observations: [{ date: "2026-11-13", value: "4.1", realtime_start: "x" }] } }),
    });
    const env = await core.registry.get("fred")!.module.tools!.series!.handler({ series_id: "DGS10" }, core.pipeline.context("fred", undefined, GET));
    expect(env.data).toEqual([{ date: "2026-11-13", value: "4.1" }]);
    expect(core.requests[0]!.url.searchParams.get("series_id")).toBe("DGS10");
    expect(core.requests[0]!.url.searchParams.has("limit")).toBe(false);
    await core.registry.get("fred")!.module.tools!.series!.handler({ series_id: "DGS10", limit: 5, sort_order: "desc" }, core.pipeline.context("fred", undefined, GET));
    expect(core.requests[1]!.url.search).toMatch(/limit=5.*sort_order=desc/);
  });

  it("a tool that returns only the rows says when the provider has more of them", async () => {
    const obs = (n: number) => Array.from({ length: n }, (_, i) => ({ date: `1948-0${i + 1}-01`, value: "3.4" }));
    const ask = async (id: string, tool: string, args: Record<string, unknown>, json: unknown) => {
      const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: { ...KEY, "ecos.default.api_key": "fakeEcosKey123456" }, respond: () => ({ status: 200, json }) });
      return core.registry.get(id)!.module.tools![tool]!.handler(args, core.pipeline.context(id, undefined, GET));
    };
    const cut = await ask("fred", "series", { series_id: "UNRATE", limit: 3 }, { count: 947, observations: obs(3) });
    expect(cut.note).toBe("3 of the 947 rows the provider has for this request");
    expect(cut.order).toMatch(/oldest first/);
    expect((await ask("fred", "series", { series_id: "UNRATE" }, { count: 3, observations: obs(3) })).note).toBeUndefined();
    expect((await ask("worldbank", "indicator", { indicator: "SP.POP.TOTL" }, [{ total: "17290" }, [{ date: "2025", value: 1 }]])).note).toContain("1 of the 17290 rows");
    expect((await ask("treasury", "dataset", { endpoint: "v2/x" }, { data: [{ a: 1 }], meta: { "total-count": 50 } })).note).toContain("1 of the 50 rows");
    expect((await ask("ecos", "items", { stat_code: "722Y001" }, { StatisticItemList: { list_total_count: 2, row: [{ ITEM_CODE: "1" }] } })).note).toContain("1 of the 2 rows");
  });

  it("kosis_search keeps the columns that name and locate a table", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: { "kosis.default.api_key": "fakeKosisKey123456" }, respond: () => ({ status: 200, json: [{ ORG_ID: "101", TBL_ID: "DT_1", TBL_NM: "x", CONTENTS: "long ".repeat(80), ITEM03: "long", TBL_VIEW_URL: "u", END_PRD_DE: "2025" }] }) });
    const env = await core.registry.get("kosis")!.module.tools!.search!.handler({ query: "x" }, core.pipeline.context("kosis", undefined, GET));
    expect(env.data).toEqual([{ ORG_ID: "101", TBL_ID: "DT_1", TBL_NM: "x", END_PRD_DE: "2025" }]);
  });

  it("rone_data reads one period, or every period of a span in one call", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: { "rone.default.api_key": "fakeRoneKey123456" }, respond: () => ({ status: 200, json: { SttsApiTblData: [{ head: [{ list_total_count: 0 }] }, { row: [] }] } }) });
    const go = async (args: Record<string, unknown>) => {
      await core.registry.get("rone")!.module.tools!.data!.handler({ table: "A_1", cycle: "MM", ...args }, core.pipeline.context("rone", undefined, GET));
      const q = core.requests.at(-1)!.url.searchParams;
      return [q.get("WRTTIME_IDTFR_ID"), q.get("START_WRTTIME"), q.get("END_WRTTIME")];
    };
    expect(await go({ period: "202610" })).toEqual(["202610", null, null]);
    expect(await go({ start: "202601", end: "202612" })).toEqual([null, "202601", "202612"]);
  });
  it("rone_data takes a region by its name, whether the table has it as a group or a class", async () => {
    const item = (ITM_TAG: string, ITM_ID: number, ITM_FULLNM: string) => ({ ITM_TAG, ITM_ID, ITM_FULLNM });
    const buyers = [item("분류", 500004, "관할시도외_서울"), item("그룹", 1, "서울"), item("그룹", 2, "서울>중구"), item("그룹", 3, "부산>중구"), item("그룹", 4, "충북>청주시>흥덕구"), item("그룹", 5, "충북>(구)청주시>(구)흥덕구"), item("그룹", 6, "경기>수원시"), item("그룹", 7, "전남광주>서구"), item("그룹", 8, "전남광주>(구)광주"), item("그룹", 9, "서울>영등포신촌>홍대/합정"), item("항목", 100001, "동(호)")];
    const prices = [item("분류", 71, "서울>강남지역>동남권>강남구"), item("분류", 72, "서울>강남지역")];
    const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: { "rone.default.api_key": "fakeRoneKey123456" }, respond: (r) => { const u = new URL(r.url); return { status: 200, json: u.pathname.endsWith("SttsApiTblItm.do") ? { SttsApiTblItm: [{ head: [] }, { row: u.searchParams.get("STATBL_ID") === "B" ? buyers : prices }] } : { SttsApiTblData: [{ head: [{ list_total_count: 1 }] }, { row: [{ DTA_VAL: 1 }] }] } }; } });
    const go = async (table: string, region: string) => { const m = core.registry.get("rone")!.module, ctx = core.pipeline.context("rone", undefined, GET), env = await rone.around!.data!((a) => m.tools!.data!.handler(a, ctx), { table, cycle: "MM", region }, ctx), q = env.params as Record<string, string>; return env.ok ? [q.GRP_ID ?? null, q.CLS_ID ?? null] : [env.error, ...((env.next_steps as string[] | undefined) ?? [])].join(" "); };
    expect(await go("B", "청주시 흥덕구")).toEqual(["4", null]); expect(await go("B", "충청북도 청주시 흥덕구")).toEqual(["4", null]); expect(await go("B", "서울특별시")).toEqual(["1", null]); expect(await go("B", "수원")).toEqual(["6", null]);
    expect(await go("B", "광주 서구")).toEqual(["7", null]); expect(await go("P", "서울 강남구")).toEqual([null, "71"]);
    expect(await go("B", "중구")).toMatch(/is 2 regions.*"서울 중구" or region: "부산 중구"/); expect(await go("B", "평양")).toContain('no region "평양"');
    for (const one of ["홍대", "합정", "서울 홍대", "홍대/합정"]) expect(await go("B", one), one).toEqual(["9", null]);
  });
  it("rone_tables gives rows with the columns that name a table, and the total", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS, secrets: { "rone.default.api_key": "fakeRoneKey123456" }, respond: () => ({ status: 200, json: { SttsApiTbl: [{ head: [{ list_total_count: 770 }, { RESULT: { CODE: "INFO-000" } }] }, { row: [{ STATBL_ID: "A_1", STATBL_NM: "x", STATBL_CMMT: "long" }] }] } }) });
    const env = await core.registry.get("rone")!.module.tools!.tables!.handler({}, core.pipeline.context("rone", undefined, GET));
    expect(env, String(env.error)).toMatchObject({ ok: true, data: [{ STATBL_ID: "A_1", STATBL_NM: "x" }], note: expect.stringContaining("1 of the 770") });
  });

  it("is not usable without a key", async () => {
    const core = await testCore({ builtinDir: REPO_CONNECTORS });
    expect(core.registry.usable("fred")).toBe(false);
    await core.vault.set("fred", "default", "api_key", "fakeFredKey123456", { source: "cli", secret: true });
    expect(core.registry.usable("fred")).toBe(true);
  });

  it("the repo file stays a valid superset of the design example", () => {
    const r = parseConnector(readFileSync(join(REPO_CONNECTORS, "fred.yaml"), "utf8"), "fred");
    expect(r.errors).toEqual([]);
    expect(r.def!.tools!.map((t) => t.name)).toEqual(parseConnector(FRED_EXAMPLE, "fred").def!.tools!.map((t) => t.name));
  });
});
