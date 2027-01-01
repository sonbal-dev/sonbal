import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { resetBrokerTokens } from "../../src/connectors/broker/token.js";
import { render } from "../../src/core/envelope.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, SEND, TEST_SESSION, testCore, type TestCoreOptions } from "../helpers/test-core.js";

const NH_TOKEN = "nh-token-abcdefghijklmnopqr";
const KEY = "fakeNhAppKey0123456789";
const SECRET = "fakeNhAppSecret012345678";
const SECRETS = { "nhplug.default.app_key": KEY, "nhplug.default.app_secret": SECRET, "nhplug.main.account_no": "20212345678" };
const PAPER = { "nhplug.paper.app_key": "fakeNhPaperKey0123456", "nhplug.paper.app_secret": "fakeNhPaperSecret0123", "nhplug.paper.account_no": "90000000001" };
const PRICE = "/krstock/quote/v1/currentPrice";
const ok = (r: Recorded) => (r.url.pathname === "/oauth2/token"
  ? { status: 200, json: { access_token: NH_TOKEN, token_type: "Bearer", expires_in: 86400 } }
  : { status: 200, json: { rsp_cd: "00000", Output_0: { cur_pr: "70000" } } });
const nh = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: SECRETS, respond: ok, ...o });
type Core = Awaited<ReturnType<typeof nh>>;
const tool = (core: Core, name: string, args: Record<string, unknown>, account?: string) =>
  core.registry.get("nhplug")!.module.tools![name]!.handler(args, core.pipeline.context("nhplug", account, { tool: `nhplug_${name}`, session: TEST_SESSION, mode: name === "order" ? "send" : "get" }));
const tokens = (core: Core) => core.requests.filter((r) => r.url.pathname === "/oauth2/token");

describe("built-in connector nhplug", () => {
  beforeEach(() => resetBrokerTokens());

  it("issues one token (keys in the query) for concurrent calls and wraps params in Input_0", async () => {
    const core = await nh();
    const envs = await Promise.all([1, 2, 3].map((n) => core.pipeline.call({ connector: "nhplug", method: "GET", path: PRICE, params: { iem_cd: `00593${n}`, market_cd: "KRX" } }, GET)));
    for (const env of envs) expect(env, String(env.error)).toMatchObject({ ok: true, effect: "read" });
    expect(tokens(core)).toHaveLength(1);
    const t = tokens(core)[0]!;
    expect([t.url.host, t.url.searchParams.get("appkey"), t.url.searchParams.get("appsecretkey"), t.url.searchParams.get("scope")]).toEqual(["api.nhplug.com:8443", KEY, SECRET, "oob"]);
    const last = core.requests.at(-1)!;
    expect([last.method, last.headers.authorization]).toEqual(["POST", `Bearer ${NH_TOKEN}`]);
    expect(JSON.parse(last.body!)).toEqual({ Input_0: { iem_cd: expect.stringMatching(/^00593\d$/), market_cd: "KRX" } });
    expect(render(envs[0]!, {}, core.redactor)).not.toContain(NH_TOKEN);
  });

  it("fills act_no from the profile, refuses it from the caller, and needs account on own-account paths", async () => {
    const core = await nh();
    const env = await tool(core, "balance", {}, "main");
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(JSON.parse(core.requests.at(-1)!.body!).Input_0).toMatchObject({ act_no: "20212345678", aly_qut_cd: "1" });
    expect(render(env, {}, core.redactor)).not.toContain("20212345678");
    expect(await core.pipeline.call({ connector: "nhplug", method: "GET", path: "/krstock/inquiry/v1/balance", account: "main", params: { act_no: "1" } }, GET)).toMatchObject({ cause: "bad_request" });
    expect(await core.pipeline.call({ connector: "nhplug", method: "GET", path: "/krstock/inquiry/v1/balance" }, GET)).toMatchObject({ cause: "bad_request" });
  });

  it("keeps numbers as JSON numbers and sends the overseas decimal fields as numbers even when given as text", async () => {
    const core = await nh({ secrets: { ...SECRETS, "nhplug.default.account_no": "20299999999" } });
    const env = await core.pipeline.call({ connector: "nhplug", method: "GET", path: "/gbstock/inquiry/v1/buyableAmount",
      params: { pcs_dit: "1", fc_sec_trd_nat_cd: "200", iem_cd: "AAPL", fc_orr_uit_pr: 200.5, orr_amt: "100", wtm_cur_knd_cd: "1", ahi_nmn_pr_tp_cd: "00" } }, GET);
    expect(env, String(env.error)).toMatchObject({ ok: true });
    const input = JSON.parse(core.requests.at(-1)!.body!).Input_0;
    expect(input).toMatchObject({ fc_orr_uit_pr: 200.5, orr_amt: 100, pcs_dit: "1", fc_sec_trd_nat_cd: "200", iem_cd: "AAPL" });
    // A code that only looks like a number stays text.
    await core.pipeline.call({ connector: "nhplug", method: "GET", path: PRICE, params: { iem_cd: "005930", market_cd: "KRX" } }, GET);
    expect(JSON.parse(core.requests.at(-1)!.body!).Input_0).toEqual({ iem_cd: "005930", market_cd: "KRX" });
    // Text that is not a number is left for NH to refuse.
    await core.pipeline.call({ connector: "nhplug", method: "GET", path: "/gbstock/inquiry/v1/buyableAmount", params: { pcs_dit: "1", orr_amt: "abc" } }, GET);
    expect(JSON.parse(core.requests.at(-1)!.body!).Input_0).toMatchObject({ orr_amt: "abc" });
  });

  it("without account, the default profile's own account_no is used", async () => {
    const core = await nh({ secrets: { ...SECRETS, "nhplug.default.account_no": "20299999999" } });
    const env = await tool(core, "balance", {});
    expect(env, String(env.error)).toMatchObject({ ok: true });
    expect(JSON.parse(core.requests.at(-1)!.body!).Input_0).toMatchObject({ act_no: "20299999999" });
  });

  it("orders are trades on the real host and writes on mock, where the token still comes from the real host", async () => {
    const core = await nh({ secrets: { ...SECRETS, ...PAPER } });
    expect(await tool(core, "order", { side: "buy", symbol: "005930", quantity: 2, order_type: "limit", price: 70000 }, "main")).toMatchObject({ ok: false, cause: "needs_approval" });
    expect(core.approvals.pending()[0]!.description).toMatchObject({ kind: "order", amount: { value: 140000, currency: "KRW" } });
    expect(core.requests.filter((r) => r.url.pathname.includes("/order/"))).toHaveLength(0);
    const paper = await tool(core, "order", { side: "sell", symbol: "005930", quantity: 1, order_type: "market" }, "paper");
    expect(paper, String(paper.error)).toMatchObject({ ok: true, effect: "write" });
    const sent = core.requests.filter((r) => r.url.pathname === "/krstock/order/v1/cashSell").at(-1)!;
    expect(sent.url.host).toBe("moapi.nhplug.com:8443");
    expect(JSON.parse(sent.body!).Input_0).toMatchObject({ act_no: "90000000001", nmn_pr_tp_cd: "05", orr_qty: "1" });
    expect(tokens(core).map((t) => t.url.host)).toEqual(["api.nhplug.com:8443", "api.nhplug.com:8443"]);
    // An unknown POST path (neither quote, inquiry nor order) counts as a trade.
    expect(core.effects.classify({ origin: "https://api.nhplug.com:8443", method: "POST", path: "/krstock/other/v1/x", connector: "nhplug" }).effect).toBe("trade");
  });

  it("re-issues once on 401, never on 429", async () => {
    let first = true;
    const core = await nh({ respond: (r) => (r.url.pathname === PRICE && first ? ((first = false), { status: 401, json: { error_code: "IGW40043", error_description: "유효하지 않은 token" } }) : ok(r)) });
    expect(await core.pipeline.call({ connector: "nhplug", method: "GET", path: PRICE, params: { iem_cd: "005930" } }, GET)).toMatchObject({ ok: true });
    expect(tokens(core)).toHaveLength(2);
    resetBrokerTokens();
    const limited = await nh({ respond: (r) => (r.url.pathname === PRICE ? { status: 429, json: { error_code: "IGW42902", error_description: "too many" } } : ok(r)) });
    const env = await limited.pipeline.call({ connector: "nhplug", method: "GET", path: PRICE, params: { iem_cd: "000660" } }, GET);
    expect(env.ok).toBe(false);
    expect(tokens(limited)).toHaveLength(1);
  });

  it("an input error NH sends as HTTP 200 without any output is a failure", async () => {
    const say = async (json: Record<string, unknown>) => (await nh({ respond: (r) => (r.url.pathname === PRICE ? { status: 200, json } : ok(r)) })).pipeline.call({ connector: "nhplug", method: "GET", path: PRICE, params: { iem_cd: "999998" } }, GET);
    expect(await say({ rsp_cd: "00200", rsp_msg: "입력정보 오류입니다." })).toMatchObject({ ok: false, error: expect.stringContaining("nhplug 00200: 입력정보 오류입니다.") });
    expect(await say({ rsp_cd: "00000", rsp_msg: "조회가 완료되었습니다.", Output_0: {} })).toMatchObject({ ok: true });
    expect(await say({ rsp_cd: "00310", rsp_msg: "조회할 자료가 없습니다." })).toMatchObject({ ok: true });
  });

  it("a 429 for too many calls in a second holds the account for a second, not a minute", async () => {
    let n = 0;
    const core = await nh({ respond: (r) => (r.url.pathname === PRICE && ++n === 1 ? { status: 429, json: { error_code: "IGW42902", error_description: "too many" } } : ok(r)) });
    const ask = () => core.pipeline.call({ connector: "nhplug", method: "GET", path: PRICE, params: { iem_cd: "000660" } }, GET);
    expect(await ask()).toMatchObject({ ok: false, cause: "rate_limited", retry_in_s: 1 });
    (core.clock as unknown as { advance(ms: number): void }).advance(1100);
    expect(await ask()).toMatchObject({ ok: true });
  });

  it("a fall is negative: NH sends the change without its sign", async () => {
    const say = async (d: Record<string, unknown>) => { const core = await nh({ respond: (r) => (r.url.pathname === PRICE ? { status: 200, json: { rsp_cd: "00000", Output_0: d } } : ok(r)) }); return tool(core, "quote", { symbol: "005930" }); };
    const fell = await say({ stck_prpr: 176500, prdy_vrss_sign: "", prdy_vrss: 4600, prdy_ctrt: 2.54, stck_prdy_clpr: 181100 });
    expect(fell.data).toMatchObject({ Output_0: { prdy_vrss: -4600, prdy_ctrt: -2.54 } }); expect(fell.note).toContain("negative for a fall");
    expect((await say({ stck_prpr: 311500, prdy_vrss: 500, prdy_ctrt: 0.16, stck_prdy_clpr: 311000 })).data).toMatchObject({ Output_0: { prdy_vrss: 500, prdy_ctrt: 0.16 } });
  });

  it("refuses the token path from callers", async () => {
    const core = await nh();
    expect(await core.pipeline.call({ connector: "nhplug", method: "POST", path: "/oauth2/token" }, SEND)).toMatchObject({ cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });
});
