import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { resetBrokerTokens } from "../../src/connectors/broker/token.js";
import { render } from "../../src/core/envelope.js";
import type { Recorded } from "../helpers/fake-fetch.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, SEND, TEST_SESSION, testCore, type TestCoreOptions } from "../helpers/test-core.js";

const KW_TOKEN = "kiwoom-token-abcdefghijklmnop";
const SECRETS = { "kiwoom.default.app_key": "fakeKiwoomAppKey012345", "kiwoom.default.secret_key": "fakeKiwoomSecret012345" };
const PAPER = { "kiwoom.paper.app_key": "fakeKiwoomPaperKey0123", "kiwoom.paper.secret_key": "fakeKiwoomPaperSec0123" };
const ok = (r: Recorded) => {
  if (r.url.pathname === "/oauth2/token") return { status: 200, json: { expires_dt: "20991231235959", token_type: "bearer", token: KW_TOKEN, return_code: 0, return_msg: "ok" } };
  return { status: 200, json: { return_code: 0, return_msg: "ok", cur_prc: "70000" } };
};
const kw = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: SECRETS, respond: ok, ...o });
type Core = Awaited<ReturnType<typeof kw>>;
const tool = (core: Core, name: string, args: Record<string, unknown>, account?: string) =>
  core.registry.get("kiwoom")!.module.tools![name]!.handler(args, core.pipeline.context("kiwoom", account, { tool: `kiwoom_${name}`, session: TEST_SESSION, mode: name === "order" || name === "cancel" ? "send" : "get" }));
const quote = { connector: "kiwoom", method: "GET", path: "/api/dostk/stkinfo", headers: { "api-id": "ka10001" }, params: { stk_cd: "005930" } };

const TRADES = new Set(["kt10000", "kt10001", "kt10002", "kt10003", "kt10006", "kt10007", "kt10008", "kt10009", "kt50000", "kt50001", "kt50002", "kt50003", "ust20000", "ust20001", "ust20002", "ust20003", "ust31302"]);

describe("built-in connector kiwoom", () => {
  beforeEach(() => resetBrokerTokens());

  it("issues one token for concurrent calls and sends api-id and the body as JSON", async () => {
    const core = await kw();
    const envs = await Promise.all([1, 2, 3].map((n) => core.pipeline.call({ ...quote, params: { stk_cd: `00593${n}` } }, GET)));
    for (const env of envs) expect(env, String(env.error)).toMatchObject({ ok: true, effect: "read" });
    expect(core.requests.filter((r) => r.url.pathname === "/oauth2/token")).toHaveLength(1);
    const last = core.requests.at(-1)!;
    expect([last.method, last.url.host, last.headers["api-id"], last.headers.authorization]).toEqual(["POST", "api.kiwoom.com", "ka10001", `Bearer ${KW_TOKEN}`]);
    expect(JSON.parse(last.body!)).toEqual({ stk_cd: expect.stringMatching(/^00593\d$/) });
    const t = core.requests.find((r) => r.url.pathname === "/oauth2/token")!;
    expect(JSON.parse(t.body!)).toEqual({ grant_type: "client_credentials", appkey: SECRETS["kiwoom.default.app_key"], secretkey: SECRETS["kiwoom.default.secret_key"] });
    expect(render(envs[0]!, {}, core.redactor)).not.toContain(KW_TOKEN);
  });

  it("classifies all 337 official API ids: the order and exchange ids are trades (writes on mock), the rest reads", async () => {
    const core = await kw();
    const rows = readFileSync(new URL("./fixtures/kiwoom-apis.tsv", import.meta.url), "utf8").split(/\r?\n/).filter(Boolean).map((l) => l.split("\t") as [string, string]);
    expect(rows).toHaveLength(337);
    for (const [id, path] of rows) {
      if (path.startsWith("/oauth2/") || path.endsWith("/websocket")) continue;
      const real = core.effects.classify({ origin: "https://api.kiwoom.com", method: "POST", path, headers: { "api-id": id }, connector: "kiwoom" }).effect;
      const mock = core.effects.classify({ origin: "https://mockapi.kiwoom.com", method: "POST", path, headers: { "api-id": id }, connector: "kiwoom" }).effect;
      expect([id, real, mock]).toEqual([id, TRADES.has(id) ? "trade" : "read", TRADES.has(id) ? "write" : "read"]);
    }
    // An id nobody knows on an order path is a trade.
    expect(core.effects.classify({ origin: "https://api.kiwoom.com", method: "POST", path: "/api/dostk/ordr", headers: { "api-id": "kt19999" }, connector: "kiwoom" }).effect).toBe("trade");
  });

  it("an upper-case api-id is sent lower-case, so the effect rules see it; a get on an order id is refused", async () => {
    const core = await kw();
    await core.pipeline.call({ ...quote, headers: { "api-id": "KA10001" } }, GET);
    expect(core.requests.at(-1)!.headers["api-id"]).toBe("ka10001");
    const env = await core.pipeline.call({ connector: "kiwoom", method: "GET", path: "/api/us/exchange", headers: { "api-id": "UST31302" }, params: { x: "1" } }, GET);
    expect(env.ok).toBe(false);
    expect(core.requests.filter((r) => r.url.pathname === "/api/us/exchange")).toHaveLength(0);
  });

  it("refuses token, WebSocket and api-id-less calls before sending", async () => {
    const core = await kw();
    for (const r of [{ path: "/oauth2/token", headers: { "api-id": "au10001" } }, { path: "/api/dostk/websocket", headers: { "api-id": "ka10001" } }, { path: "/api/dostk/stkinfo", headers: {} as Record<string, string> }] as Array<{ path: string; headers: Record<string, string> }>) {
      expect(await core.pipeline.call({ connector: "kiwoom", method: "POST", ...r }, SEND)).toMatchObject({ ok: false, cause: "bad_request" });
    }
    expect(core.requests).toHaveLength(0);
  });

  it("a real order waits for approval; a paper (mock) order is sent as a write with the paper keys", async () => {
    const core = await kw({ secrets: { ...SECRETS, ...PAPER } });
    const real = await tool(core, "order", { side: "buy", symbol: "005930", quantity: 3, order_type: "limit", price: 70000 });
    expect(real).toMatchObject({ ok: false, cause: "needs_approval" });
    const a = core.approvals.pending()[0]!;
    expect(a.description).toMatchObject({ kind: "order", amount: { value: 210000, currency: "KRW" } });
    expect(a.description.summary).toMatch(/Buy 3 shares of 005930 at 70000 KRW on KRX/);
    expect(core.requests.filter((r) => r.url.pathname === "/api/dostk/ordr")).toHaveLength(0);
    const paper = await tool(core, "order", { side: "sell", symbol: "005930", quantity: 1, order_type: "market" }, "paper");
    expect(paper).toMatchObject({ ok: true, effect: "write" });
    const sent = core.requests.filter((r) => r.url.pathname === "/api/dostk/ordr").at(-1)!;
    expect([sent.url.host, sent.headers["api-id"]]).toEqual(["mockapi.kiwoom.com", "kt10001"]);
    expect(JSON.parse(sent.body!)).toMatchObject({ stk_cd: "005930", ord_qty: "1", trde_tp: "3" });
  });

  it("re-issues on a token error (also when the code is inside return_msg) and maps rate limits", async () => {
    let first = true;
    const core = await kw({
      respond: (r) => {
        if (r.url.pathname === "/api/dostk/stkinfo" && first) { first = false; return { status: 200, json: { return_code: 3, return_msg: "인증에 실패했습니다[8005:Token이 유효하지 않습니다]" } }; }
        return ok(r);
      },
    });
    expect(await core.pipeline.call(quote, GET)).toMatchObject({ ok: true });
    expect(core.requests.map((r) => r.url.pathname)).toEqual(["/oauth2/token", "/api/dostk/stkinfo", "/oauth2/token", "/api/dostk/stkinfo"]);
    resetBrokerTokens();
    const limited = await kw({ respond: (r) => (r.url.pathname === "/api/dostk/stkinfo" ? { status: 200, json: { return_code: 1700, return_msg: "too many" } } : ok(r)) });
    expect(await limited.pipeline.call({ ...quote, params: { stk_cd: "000660" } }, GET)).toMatchObject({ ok: false, cause: "rate_limited" });
  });
});

describe("kiwoom_investor_ranking", () => {
  beforeEach(() => resetBrokerTokens());
  const row = (code: string, name: string, qty: string, amt: string) => ({ stk_cd: `${code}_AL`, stk_nm: name, netslmt_qty: qty, netslmt_amt: amt, prsm_avg_pric: "100653", cur_prc: "-104700" });
  const RANK = [row("064400", "LG씨엔에스", "+9692", "+97538"), row("069500", "KODEX 200", "+8365", "+68035"), row("035420", "NAVER", "+3606", "+56587")];
  const answer = (list?: object) => (r: Recorded) => {
    const id = r.headers["api-id"];
    return id === "ka10058" ? { status: 200, json: { return_code: 0, invsr_daly_trde_stk: RANK } } : id === "ka10099" ? { status: 200, json: list ?? { return_code: 0, list: [{ code: "069500", marketName: "ETF" }, { code: "064400", marketName: "거래소" }] } } : ok(r);
  };
  const ask = (args: Record<string, unknown>, list?: object) => kw({ respond: answer(list), clock: fakeClock(Date.UTC(2026, 11, 25, 3)) }).then(async (core) => ({ core, env: await tool(core, "investor_ranking", args) as any }));   // eslint-disable-line @typescript-eslint/no-explicit-any

  it("gives shares and won, without ETFs, and asks for the period, market and investor", async () => {
    const { core, env } = await ask({ from: "20261221", to: "20261224", market: "kospi" });
    expect(env.data).toEqual([
      { rank: 1, code: "064400", name: "LG씨엔에스", net_shares: 969200, net_krw: 97538000000, net_amount: "975억 3,800만원", average_price: 100653, price: 104700 },
      expect.objectContaining({ rank: 2, code: "035420" }),
    ]);
    expect(env.note).toContain("1 ETFs and ETNs left out");
    expect(env.note).toMatch(/^Most bought, net, by foreign \(외국인\), /);
    const sent = core.requests.find((r) => r.headers["api-id"] === "ka10058")!;
    expect(JSON.parse(sent.body!)).toEqual({ strt_dt: "20261221", end_dt: "20261224", trde_tp: "2", mrkt_tp: "001", invsr_tp: "9000", stex_tp: "3" });
  });

  it("says that KRX and Nextrade are counted together, and counts KRX alone when asked", async () => {
    expect((await ask({ from: "20261221", to: "20261224" })).env.note).toContain("KRX and Nextrade (NXT) together");
    const { core, env } = await ask({ from: "20261221", to: "20261224", venue: "krx" });
    expect(env.note).toContain("trades on KRX alone");
    expect(JSON.parse(core.requests.find((r) => r.headers["api-id"] === "ka10058")!.body!)).toMatchObject({ stex_tp: "1" });
  });

  it("keeps funds when asked, says when the list could not be read, and asks KOSDAQ without the list", async () => {
    expect((await ask({ from: "20261221", funds: true })).env.data).toHaveLength(3);
    expect((await ask({ from: "20261221" }, { return_code: 9, return_msg: "no" })).env.note).toContain("could not be read");
    const { core } = await ask({ from: "20261221", market: "kosdaq", investor: "pension", side: "sell" });
    expect(core.requests.some((r) => r.headers["api-id"] === "ka10099")).toBe(false);
    expect(JSON.parse(core.requests.at(-1)!.body!)).toMatchObject({ mrkt_tp: "101", invsr_tp: "6000", trde_tp: "1" });
  });

  it("refuses a period that ends before it begins or has not begun", async () => {
    for (const a of [{ from: "20261224", to: "20261221" }, { from: "20991231" }]) { const { core, env } = await ask(a); expect(env).toMatchObject({ ok: false, cause: "bad_request" }); expect(core.requests).toHaveLength(0); }
  });
});
