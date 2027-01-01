import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const core = (answers: Array<{ status: number; text?: string; json?: unknown }>, secrets: Record<string, string>) => {
  let sent = 0;
  return testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets, respond: () => answers[Math.min(sent++, answers.length - 1)]! } as never).then((c) => ({ c, sent: () => sent }));
};
const PERMITS = { connector: "datagokr", path: "/1613000/HsPmsHubService/getHpBasisOulnInfo", method: "GET", params: { sigunguCd: "12240", bjdongCd: "11900", _type: "json" } };
const ROWS = { response: { header: { resultCode: "00" }, body: { items: { item: [{ a: 1 }] }, totalCount: 1 } } };
const KEY = { "datagokr.default.service_key": "k" };

it("data.go.kr's answer without a body is sent once more, and its rows are taken when they come", async () => {
  const { c, sent } = await core([{ status: 200, text: "" }, { status: 200, json: ROWS }], KEY);
  expect(await c.pipeline.call(PERMITS, GET)).toMatchObject({ ok: true, data: ROWS }); expect(sent()).toBe(2);
});

it("empty twice, it is a failure that is not kept", async () => {
  const { c, sent } = await core([{ status: 200, text: "" }, { status: 200, text: "" }, { status: 200, json: ROWS }], KEY);
  expect(await c.pipeline.call(PERMITS, GET)).toMatchObject({ ok: false, cause: "upstream_error", error: expect.stringContaining("0 bytes") }); expect(sent()).toBe(2);
  expect(await c.pipeline.call(PERMITS, GET)).toMatchObject({ ok: true, cached: false });
});

it("all: true of a period without data is the whole of it", async () => {
  const none = { RESULT: { CODE: "INFO-200", MESSAGE: "해당하는 데이터가 없습니다." } }, page = (n: number) => ({ SttsApiTblData: [{ head: [{ list_total_count: 1001 }] }, { row: Array.from({ length: n }, (_, i) => ({ n, i })) }] });
  const ask = { connector: "rone", path: "/r-one/openapi/SttsApiTblData.do", method: "GET", params: { STATBL_ID: "A_2024_00253" } };
  const a = await core([{ status: 200, json: none }], { "rone.default.api_key": "k" });
  expect(await a.c.pipeline.callAll(ask, GET)).toMatchObject({ ok: true, note: expect.stringContaining("INFO-200"), pages: { complete: true, items: 0, stopped: "empty_page" } });
  // Fewer rows than the count that the provider gave, and then none: still told as cut short.
  const b = await core([{ status: 200, json: page(1000) }, { status: 200, json: none }], { "rone.default.api_key": "k" });
  expect((await b.c.pipeline.callAll(ask, GET)).pages).toMatchObject({ complete: false, items: 1000 });
});
