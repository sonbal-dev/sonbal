// An answer that holds some of the rows must say so: 5 of 2,881 prices were told as "all 5 rows", and a broker's first 50
// holdings as the account.
import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { resetBrokerTokens } from "../../src/connectors/broker/token.js";
import { renderTemplate } from "../../src/connectors/template.js";
import { render } from "../../src/core/envelope.js";
import { Redactor } from "../../src/core/redact.js";
import { stepItem } from "../../src/mcp/tools/batch.js";
import type { Envelope } from "../../src/core/types.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, TEST_SESSION, testCore } from "../helpers/test-core.js";

const start = (respond: (r: Recorded) => FakeReply | undefined, secrets: Record<string, string> = {}) =>
  testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond, secrets });
type Core = Awaited<ReturnType<typeof start>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (core: Core, id: string, tool: string, args: Record<string, unknown> = {}, account?: string): Promise<any> =>
  core.registry.get(id)!.module.tools![tool]!.handler(args, core.pipeline.context(id, account, { ...GET, tool: `${id}_${tool}`, session: TEST_SESSION }));
const many = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
const shown = (env: Envelope, view = {}) => JSON.parse(render(env, view, new Redactor()));

describe("rows of a provider that has more", () => {
  const prices = (total: number, n = 5): Envelope => ({ ok: true, endpoint: "https://x.test/a", data: { response: { body: { totalCount: total, items: { item: many(n, (i) => ({ name: `n${i}`, clpr: 100 + i })) } } } } });
  it("are told as some of them, also without a filter", () => {
    const page = shown(prices(2881)).page;
    expect(page.not_all).toMatch(/^these are 5 of the 2881 rows the provider has/);
    expect(shown(prices(2881, 60)).page.numbers.of).toBe("the 60 rows of this answer only");
  });
  it("are told by a bare total too, when it stands beside the list", () => {
    const beside: Envelope = { ok: true, endpoint: "https://x.test/a", data: { total: 651, rows: many(30, (i) => ({ price: i })) } };
    expect(shown(beside).page.not_all).toMatch(/^these are 30 of the 651 rows/);
    expect(stepItem(0, "get", beside).not_all).toMatch(/30 of the 651/);
  });
  it("say nothing of the kind when they are all", () => {
    expect(shown(prices(5)).page?.not_all).toBeUndefined();
    expect(shown(prices(60, 60)).page.numbers.of).toBe("all 60 rows");
  });
  it("are told inside a batch too, with what the provider says of further rows", () => {
    expect(stepItem(0, "get", prices(2881)).not_all).toMatch(/5 of the 2881/);
    expect(stepItem(0, "get", { ...prices(5), upstream: { tr_cont: "M", more_follows: "call again" } })).toMatchObject({ more_follows: "call again" });
  });
  it("a list that ends exactly at the number asked for may go on", async () => {
    const core = await start(() => ({ status: 200, json: { documents: many(3, (i) => ({ title: `t${i}` })), meta: {} } }), { "kakao.default.rest_api_key": "fakeKakaoKey0123456789" });
    const env = await call(core, "kakao", "search", { query: "서울", size: 3 });
    expect(env.ok, String(env.error)).toBe(true);
    expect(env.note).toMatch(/3 rows, as many as were asked for: there may be more/);
  });
  it("cancelled contracts that were left out are no missing rows", async () => {
    const item = [{ aptNm: "a", cdealType: "O" }, { aptNm: "b", cdealType: " " }, { aptNm: "c", cdealType: " " }];
    const core = await start(() => ({ status: 200, json: { response: { header: { resultCode: "000" }, body: { totalCount: 3, items: { item } } } } }), { "datagokr.default.service_key": "fakeServiceKey0123456789" });
    const env = await call(core, "datagokr", "apt_trades", { region: "11680", month: "202310" });
    expect(env.ok, String(env.error)).toBe(true);
    expect(shown(env, { fmt: "table" }).page?.not_all).toBeUndefined();
  });
});

describe("an account's list is read to its end", () => {
  beforeEach(() => resetBrokerTokens());
  const KIS = { "kis.stock.app_key": "PSfakeAppKey0123456789", "kis.stock.app_secret": "fakeSecret0123456789012345", "kis.stock.account_no": "12345678-01" };
  const kis = (last: FakeReply) => (r: Recorded): FakeReply | undefined => {
    if (r.url.pathname === "/oauth2/tokenP") return { status: 200, json: { access_token: "kis-token-0123456789abcdef", token_type: "Bearer", expires_in: 86400, access_token_token_expired: "2099-01-01 00:00:00" } };
    const key = r.url.searchParams.get("CTX_AREA_NK100") ?? "";
    if (key === "") return { status: 200, headers: { tr_cont: "F" }, json: { rt_cd: "0", ctx_area_fk100: "F1", ctx_area_nk100: "N1", output1: many(50, (i) => ({ pdno: `a${i}` })), output2: [{ tot: "9" }] } };
    expect([key, r.headers.tr_cont]).toEqual(["N1", "N"]);
    return last;
  };
  it("KIS: 50 holdings, then the others", async () => {
    const core = await start(kis({ status: 200, headers: { tr_cont: "E" }, json: { rt_cd: "0", ctx_area_nk100: "", output1: [{ pdno: "b" }], output2: [{ tot: "9" }] } }), KIS);
    const env = await call(core, "kis", "balance", {}, "stock");
    expect(env.ok, String(env.error)).toBe(true);
    expect(env.data.output1).toHaveLength(51);
    expect(env.data.output2).toEqual([{ tot: "9" }]);
    expect(env).toMatchObject({ complete: true, note: expect.stringContaining("51 rows, read in 2 parts") });
  });
  it("KIS: a part that fails is said, never passed over", async () => {
    const core = await start(kis({ status: 200, json: { rt_cd: "1", msg_cd: "X", msg1: "no" } }), KIS);
    const env = await call(core, "kis", "balance", {}, "stock");
    expect(env).toMatchObject({ ok: true, complete: false, note: expect.stringMatching(/NOT all of the account: output1 has 50 rows/) });
  });
  it("Kiwoom: next-key is followed", async () => {
    const core = await start((r): FakeReply => {
      if (r.url.pathname === "/oauth2/token") return { status: 200, json: { expires_dt: "20991231235959", token_type: "bearer", token: "kiwoom-token-abcdefghijk", return_code: 0 } };
      return r.headers["next-key"] === "K2" ? { status: 200, headers: { "cont-yn": "N" }, json: { return_code: 0, acnt_evlt_remn_indv_tot: [{ stk_cd: "3" }] } }
        : { status: 200, headers: { "cont-yn": "Y", "next-key": "K2" }, json: { return_code: 0, acnt_evlt_remn_indv_tot: [{ stk_cd: "1" }, { stk_cd: "2" }] } };
    }, { "kiwoom.default.app_key": "fakeKiwoomAppKey012345", "kiwoom.default.secret_key": "fakeKiwoomSecret012345" });
    expect((await call(core, "kiwoom", "balance")).data.acnt_evlt_remn_indv_tot.map((x: { stk_cd: string }) => x.stk_cd)).toEqual(["1", "2", "3"]);
  });
  it("Upbit: 100 waiting orders are a page", async () => {
    const core = await start((r) => ({ status: 200, json: r.url.searchParams.get("page") === "2" ? [{ uuid: "last" }] : many(100, (i) => ({ uuid: `u${i}` })) }), { "upbit.default.access_key": "fakeAccess0123456789", "upbit.default.secret_key": "fakeSecret0123456789fakeSecret0123456789fakeSecret0123456789xxxx" });
    const env = await call(core, "upbit", "order_status");
    expect(env.ok, String(env.error)).toBe(true);
    expect(env.data).toHaveLength(101);
  });
});

describe("exchanges", () => {
  const BYBIT = { "bybit.default.api_key": "fakeBybitKey012345", "bybit.default.api_secret": "fakeBybitSecret0123456789" };
  const bybit = (n = 1) => (r: Recorded): FakeReply => {
    const coin = r.url.searchParams.get("settleCoin");
    return { status: 200, json: { retCode: 0, retMsg: "OK", result: { nextPageCursor: "c", list: many(n, (i) => ({ symbol: `${coin ?? "none"}${i}` })) } } };
  };
  it("Bybit: linear positions are those of USDT and of USDC, and other categories name no coin", async () => {
    const core = await start(bybit(), BYBIT);
    const env = await call(core, "bybit", "positions");
    expect(env.data.result.list.map((x: { symbol: string }) => x.symbol)).toEqual(["USDT0", "USDC0"]);
    expect(env.note).toMatch(/USDT \(1\) and in USDC \(1\)/);
    expect((await call(core, "bybit", "open_orders", { category: "option" })).data.result.list[0].symbol).toBe("none0");
    expect(core.requests.every((r) => ["50", "200"].includes(r.url.searchParams.get("limit")!))).toBe(true);
  });
  it("Bybit: as many orders as one call gives may not be all", async () => {
    const core = await start(bybit(50), BYBIT);
    expect((await call(core, "bybit", "open_orders")).note).toMatch(/NOT all of USDT and USDC/);
    expect((await call(core, "bybit", "open_orders", { category: "spot" })).note).toMatch(/the most of one call, so there may be more.*nextPageCursor/);
  });
  it("Hyperliquid: positions on the other perp dexes are read too", async () => {
    const core = await start((r) => {
      const b = JSON.parse(r.body!) as { type: string; dex?: string };
      if (b.type === "perpDexs") return { status: 200, json: [null, { name: "xyz" }, { name: "flx" }] };
      if (b.type === "clearinghouseState") return { status: 200, json: { marginSummary: { accountValue: b.dex === "xyz" ? "5" : "0" }, assetPositions: b.dex === "xyz" ? [{ position: { coin: "xyz:GOLD" } }] : [] } };
      return { status: 200, json: b.type === "spotClearinghouseState" ? { balances: [] } : [] };
    });
    const env = await call(core, "hyperliquid", "account", { user: `0x${"1".repeat(40)}` });
    expect(env.data.other_perp_dexes).toMatchObject([{ dex: "xyz", perp: { assetPositions: [{ position: { coin: "xyz:GOLD" } }] } }]);
  });
  it("Bithumb takes Korean time only: a time with an offset is turned into it", () => {
    const at = (to: string) => renderTemplate("{{to|korean_time}}", { to });
    expect(at("2026-12-01T00:00:00Z")).toBe("2026-12-01 09:00:00");
    expect(at("2026-12-01T00:00:00+09:00")).toBe("2026-12-01 00:00:00");
    expect(at("2026-12-01 00:00:00")).toBe("2026-12-01 00:00:00");
  });
});

it("KB's search says that ten complexes are not all of a name", async () => {
  const found = (n: number, totcnt: string) => ({ data: many(n, (i) => ({ COMPLEX_NO: String(i), HSCM_NM: "래미안" })), totcnt });
  const core = await start(() => ({ status: 200, json: { dataHeader: { resultCode: "10000", message: "NO_ERROR" }, dataBody: { resultCode: 11000, data: { data: { HSCM: found(10, "322"), VILLA: found(4, "4") } } } } }));
  expect((await call(core, "kbland", "search", { query: "래미안" })).note).toMatch(/NOT all: 10 of 322 단지\. page: 2/);
});

it("the pre-sale search starts at the site's first page, 0: from 1 the first 20 were never seen", async () => {
  const core = await start(() => ({ status: 200, json: { result: { hasNextPage: false, totalCount: 1, list: [{ preSaleComplexName: "철산역자이" }] } } }));
  await call(core, "naverpresale", "search", { query: "철산" });
  expect(JSON.parse(core.requests[0]!.body!)).toMatchObject({ keyword: "철산", page: 0 });
});

it("the pre-sale map answers a box whatever the zoom: from 12 down the site gave an empty list", async () => {
  const core = await start(() => ({ status: 200, json: { result: { total_count: 0, list: [] } } }));
  await call(core, "naverpresale", "map", { west: 126.9, east: 127.1, south: 37.4, north: 37.6, zoom: "8" });
  expect(JSON.parse(core.requests.at(-1)!.body!)).toMatchObject({ zoom: "13", top: "126.9" });
});
