import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { isStockCode, stockCodeOf } from "../../src/connectors/stock-name.js";
import type { ConnectorContext } from "../../src/connectors/api.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const NAMES: Record<string, object> = { LG: { stock_code: "003550", stock_name: "LG" }, 네이버: { stock_code: "035420", stock_name: "NAVER" }, 당근마켓: { stock_code: "", corp_name: "당근마켓" } };
const use = async (_t: string, a: Record<string, unknown>) => (NAMES[String(a.corp_code)] ? { ok: true, data: NAMES[String(a.corp_code)] } : { ok: false, cause: "bad_request", error: `DART has no company named ${String(a.corp_code)}` });
const ctx = (usable = true) => ({ usable: () => usable, use }) as unknown as ConnectorContext;

it("a stock is found by its code or its company's name, and refused when neither", async () => {
  for (const s of ["005930", "0001a0", "Q500001"]) expect(isStockCode(s), s).toBe(true);
  for (const s of ["LG", "AAPL", "네이버", "00593"]) expect(isStockCode(s), s).toBe(false);
  expect(await stockCodeOf(ctx(), "005930")).toEqual({ code: "005930" }); expect(await stockCodeOf(ctx(), "네이버")).toEqual({ code: "035420", note: "네이버 is NAVER, 035420" });
  expect(await stockCodeOf(ctx(), "당근마켓")).toMatchObject({ error: expect.stringContaining("당근마켓 is not listed") }); expect(await stockCodeOf(ctx(), "없는것")).toMatchObject({ error: expect.stringContaining("DART has no company") });
  expect(await stockCodeOf(ctx(false), "LG")).toMatchObject({ error: expect.stringContaining("no 6-digit stock code") });
});

it("kis_quote gives no price of 0: a name is looked up, a code KIS does not have is refused", async () => {
  const c = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "kis.default.app_key": "fakeAppKey0000000001", "kis.default.app_secret": "fakeAppSecret000000001", "opendart.default.api_key": "fakeDartKey00000000001" }, respond: (r) => (r.url.pathname.includes("token") ? { status: 200, json: { access_token: "fakeToken000000000001", expires_in: 86400, token_type: "Bearer" } }
    : { status: 200, json: { rt_cd: "0", output: r.url.searchParams.get("FID_INPUT_ISCD") === "003550" ? { stck_prpr: "105100", stck_mxpr: "136600" } : { stck_prpr: "0", stck_mxpr: "0" } } }) });
  c.pipeline.setToolRunner(use as never);
  const ask = (symbol: string) => c.registry.get("kis")!.module.tools!.quote!.handler({ symbol }, c.pipeline.context("kis", undefined, GET));
  const r = await ask("LG"); expect(r.ok, String(r.error)).toBe(true); expect(JSON.stringify(r.data)).toContain("105100"); expect(r.note).toContain("LG is LG, 003550");
  expect(await ask("999999")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("KIS has no stock with the code 999999") });
});
