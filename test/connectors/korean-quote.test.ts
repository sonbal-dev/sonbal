import { expect, it } from "vitest";
import { koreanQuote } from "../../src/connectors/stock-name.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { ConnectorContext } from "../../src/connectors/api.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

// What the three brokers answered for 999999 on 2027-01-01, each as a success.
const NONE = [{ stk_cd: "", stk_nm: "", cur_prc: "" }, { rsp_cd: "00200", rsp_msg: "입력정보 오류입니다." }, {}, null];

it("a code a broker does not have is an error, not a quote with empty fields; a fall's sign is no matter", async () => {
  const of = (data: unknown) => koreanQuote("Kiwoom", (d) => (d as { cur_prc?: string } | null)?.cur_prc, async () => ({ ok: true, data, note: "KRX does not trade today", endpoint: "GET x" }));
  const ctx = {} as ConnectorContext;
  for (const d of NONE) expect(await of(d)({ symbol: "999999" }, ctx)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("no price for the stock code 999999") });
  expect(await of({ cur_prc: "-176100" })({ symbol: "005930" }, ctx)).toMatchObject({ ok: true, note: "KRX does not trade today" });
});

it("a company's name is taken for its code, and said", async () => {
  const asked: unknown[] = [], ctx = { usable: () => true, use: async () => ({ ok: true, data: { stock_code: "005930", stock_name: "삼성전자" } }) } as unknown as ConnectorContext;
  const env = await koreanQuote("DB", () => 1, async (a) => { asked.push(a.symbol); return { ok: true, data: {} }; })({ symbol: "삼성전자" }, ctx);
  expect(asked).toEqual(["005930"]); expect(env.note).toBe("삼성전자 is 삼성전자, 005930");
});

it("a comparison of funding that no venue answers says so itself", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: () => ({ status: 400, json: { code: -1121, msg: "Invalid symbol." } }) });
  try {
    const env = await core.registry.get("crypto")!.module.tools!.funding_compare!.handler({ base: "ZZZQ" }, core.pipeline.context("crypto", undefined, GET));
    expect(env).toMatchObject({ ok: false, error: expect.stringMatching(/none of the 5 venues has a perpetual of ZZZQ/) }); expect(env.cause).toBeTruthy();
  } finally { await core.close(); }
});
