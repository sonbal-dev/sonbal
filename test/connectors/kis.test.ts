import { beforeEach, describe, expect, it } from "vitest";
import { resetKisTokens } from "../../connectors/kis/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { render } from "../../src/core/envelope.js";
import { fakeClock } from "../helpers/clock.js";
import { FAKE, FAKE_KIS, TOKEN } from "../helpers/fixtures.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import type { FetchLike } from "../../src/core/types.js";
import { GET, readAll, REPO_CONNECTORS, SEND, testCore, type TestCoreOptions } from "../helpers/test-core.js";

const price = "/uapi/domestic-stock/v1/quotations/inquire-price";
const balance = "/uapi/domestic-stock/v1/trading/inquire-balance";
const quote = { connector: "kis", method: "GET", path: price, headers: { tr_id: "FHKST01010100" }, params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: "005930" } };
const kis = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...o });
const tokenCalls = (core: Awaited<ReturnType<typeof kis>>) => core.requests.filter((r) => r.url.pathname === "/oauth2/tokenP");
/** Requests other than token issuance, which prepare does before a trade is held for approval. */
const sentBeyondToken = (core: Awaited<ReturnType<typeof kis>>) => core.requests.filter((r) => `${r.method} ${r.url.pathname}` !== "POST /oauth2/tokenP");

describe("built-in connector kis", () => {
  beforeEach(() => resetKisTokens());

  it("issues the token once, keeps it in the vault, and a restarted core reuses it", async () => {
    const first = await kis({ secrets: FAKE_KIS });
    for (let i = 0; i < 3; i++) await first.pipeline.call({ ...quote, params: { ...quote.params, n: String(i) } }, GET);
    expect(tokenCalls(first)).toHaveLength(1);
    expect(first.requests.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    await first.close();

    const second = await kis({ home: first.paths });
    const env = await second.pipeline.call(quote, GET);
    expect(env).toMatchObject({ ok: true });
    expect(render(env, {}, second.redactor)).not.toContain(TOKEN);
    expect(tokenCalls(second)).toHaveLength(0);
    expect(second.requests.at(-1)!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(second.requests.at(-1)!.method).toBe("GET");
  });

  it("sends the app key, secret, tr_id and customer type", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    await core.pipeline.call(quote, GET);
    const h = core.requests.at(-1)!.headers;
    expect(h.appkey).toBe(FAKE.KIS_APP_KEY);
    expect(h.appsecret).toBe(FAKE.KIS_APP_SECRET);
    expect(h.tr_id).toBe("FHKST01010100");
    expect(h.custtype).toBe("P");
    expect(core.requests.at(-1)!.url.host).toBe("openapi.koreainvestment.com:9443");
  });

  it("issues one token for concurrent first calls", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    await Promise.all([1, 2, 3, 4].map(() => core.pipeline.call(quote, GET)));
    expect(tokenCalls(core)).toHaveLength(1);
  });

  it("fills CANO from the account profile and hides it from the shown params", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    const env = await core.pipeline.call({ connector: "kis", method: "GET", path: balance, headers: { tr_id: "TTTC8434R" }, account: "stock" }, GET);
    expect(env.ok).toBe(true);
    const q = core.requests.at(-1)!.url.searchParams;
    expect(q.get("CANO")).toBe("12345678");
    expect(q.get("ACNT_PRDT_CD")).toBe("01");
    expect(env.params).not.toHaveProperty("CANO");
    expect(env.params).not.toHaveProperty("ACNT_PRDT_CD");
    expect(env.params).toMatchObject({ tr_id: "TTTC8434R" });
  });

  it("refuses internal paths, raw account numbers and missing accounts without any request", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    const call = (path: string, extra: Record<string, unknown> = {}) =>
      core.pipeline.call({ connector: "kis", method: "GET", path, headers: { tr_id: "TTTC8434R" }, ...extra }, GET);
    expect(await call("/oauth2/tokenP")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("/uapi/") });
    expect(await call(balance, { params: { CANO: "99999999" } })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("account=<profile>") });
    expect(await call(balance, { params: { acnt_prdt_cd: "01" }, account: "stock" })).toMatchObject({ ok: false, cause: "bad_request" });
    expect(await call(balance)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("account=<profile>") });
    expect(await core.pipeline.call({ connector: "kis", method: "GET", path: price }, GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("tr_id") });
    expect(await core.pipeline.call({ ...quote, headers: { tr_id: "X", appkey: "y" } }, GET)).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });

  it("an account with no registered profile lists the registered profiles", async () => {
    const core = await kis({ secrets: { "kis.default.app_key": FAKE.KIS_APP_KEY, "kis.default.app_secret": FAKE.KIS_APP_SECRET } });
    const env = await core.pipeline.call({ connector: "kis", method: "GET", path: balance, headers: { tr_id: "TTTC8434R" }, account: "stock" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("Registered profiles") });
    expect(core.requests).toHaveLength(0);
  });

  it("a profile without its own account_no does not borrow another one", async () => {
    const core = await kis({
      secrets: { ...FAKE_KIS, "kis.other.app_key": "PSfakeOtherKey123456", "kis.other.app_secret": "fakeOtherSecret123456" },
    });
    const env = await core.pipeline.call({ connector: "kis", method: "GET", path: balance, headers: { tr_id: "TTTC8434R" }, account: "other" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("account_no") });
    expect(core.requests).toHaveLength(0);
  });

  it("reports rt_cd errors", async () => {
    const core = await kis({
      secrets: FAKE_KIS,
      respond: (req) => (req.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "1", msg_cd: "OPSQ0002", msg1: "unknown service code" } }),
    });
    const env = await core.pipeline.call({ ...quote, path: "/uapi/x/v1/quotations/y", headers: { tr_id: "ZZZ" } }, GET);
    expect(env).toMatchObject({ ok: false, cause: "upstream_error" });
    expect(String(env.error)).toContain("OPSQ0002");
  });

  it("waits 61 s and retries once on the token issuance limit", async () => {
    let n = 0;
    const clock = fakeClock();
    const core = await kis({
      secrets: FAKE_KIS, clock,
      respond: (req) => {
        if (req.url.pathname !== "/oauth2/tokenP") return undefined;
        return ++n === 1 ? { status: 403, json: { error_code: "EGW00133", error_description: "1 per minute" } } : { status: 200, json: { access_token: "tok-after-wait-123", expires_in: 86400 } };
      },
    });
    expect(await core.pipeline.call(quote, GET)).toMatchObject({ ok: true });
    expect(n).toBe(2);
    expect(clock.slept).toContain(61_000);
    expect(core.requests.at(-1)!.headers.authorization).toBe("Bearer tok-after-wait-123");
  });

  it("a second issuance limit hit is reported, not retried forever", async () => {
    const core = await kis({
      secrets: FAKE_KIS,
      respond: (req) => (req.url.pathname === "/oauth2/tokenP" ? { status: 403, json: { error_code: "EGW00133", error_description: "1 per minute" } } : undefined),
    });
    const env = await core.pipeline.call(quote, GET);
    expect(env).toMatchObject({ ok: false, cause: "rate_limited", rate_limited: true, retry_in_s: 61, error: expect.stringContaining("EGW00133") });
    expect(tokenCalls(core)).toHaveLength(2);
  });

  it("a call that joined a token issuance its starter gave up on issues its own instead of failing", async () => {
    const ctl = new AbortController();
    const base = fakeFetch();
    let tokenRequests = 0;
    const fetch: FetchLike = (url, init) => {
      if (new URL(url).pathname === "/oauth2/tokenP" && tokenRequests++ === 0) {
        // the first issuance hangs until its caller (call A) gives up
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));
          setTimeout(() => ctl.abort(), 5);
        });
      }
      return base.fetch(url, init);
    };
    const core = await kis({ secrets: FAKE_KIS, fetch });
    const a = core.pipeline.call({ ...quote, params: { ...quote.params, n: "a" } }, { ...GET, signal: ctl.signal });
    const b = core.pipeline.call({ ...quote, params: { ...quote.params, n: "b" } }, GET);
    const [ea, eb] = await Promise.all([a, b]);
    expect(ea.ok).toBe(false);
    expect(eb).toMatchObject({ ok: true });
    expect(tokenRequests).toBe(2);
  });

  it("parallel rejections do not delete the token another call just issued", async () => {
    let issued = 0;
    let first = "";
    const core = await kis({
      secrets: FAKE_KIS,
      respond: (req) => {
        if (req.url.pathname === "/oauth2/tokenP") return { status: 200, json: { access_token: `tok-${++issued}-abcdefghijklmnop`, expires_in: 86400 } };
        if (first === "") first = req.headers.authorization!;
        return req.headers.authorization === first ? { status: 200, json: { rt_cd: "1", msg_cd: "EGW00121", msg1: "invalid token" } } : { status: 200, json: { rt_cd: "0" } };
      },
    });
    const calls = [1, 2].map((n) => core.pipeline.call({ ...quote, params: { ...quote.params, n: String(n) } }, GET));
    expect((await Promise.all(calls)).map((e) => e.ok)).toEqual([true, true]);
    expect(tokenCalls(core)).toHaveLength(2);
  });

  it("retryHint deletes the stored token only when the request carried it", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    const mod = core.registry.get("kis")!.module;
    const ctx = core.pipeline.context("kis", undefined, GET);
    const key = "token:real:kis.default.app_key";
    const prepared = (auth: string) => ({ method: "GET", origin: "", path: price, query: [], headers: { authorization: auth }, shown: {}, meta: { tokenKey: key } });
    const res = { status: 200, headers: { get: () => null } };
    const data = { msg_cd: "EGW00121" };

    await ctx.kv.set(key, "tok-2-abcdefghijklmnop", { secret: true });
    expect(await mod.retryHint!(prepared("Bearer tok-1-abcdefghijklmnop"), res, data, ctx)).toBe(true);
    expect(ctx.kv.get(key)).toBe("tok-2-abcdefghijklmnop");
    expect(await mod.retryHint!(prepared("Bearer tok-2-abcdefghijklmnop"), res, data, ctx)).toBe(true);
    expect(ctx.kv.get(key)).toBeUndefined();
  });

  it("real and paper tokens are kept under different keys", async () => {
    const core = await kis({ secrets: { ...FAKE_KIS, "kis.paper.app_key": "PSfakePaperKey123456", "kis.paper.app_secret": "fakePaperSecret123456", "kis.paper.account_no": "50000000-01" } });
    const ctx = core.pipeline.context("kis", undefined, GET);
    await core.pipeline.call(quote, GET);
    await core.pipeline.call({ ...quote, account: "paper" }, GET);
    expect(ctx.kv.get("token:real:kis.default.app_key")).toBe(TOKEN);
    expect(ctx.kv.get("token:paper:kis.paper.app_key")).toBe(TOKEN);
    expect(tokenCalls(core)).toHaveLength(2);
  });

  it("the paper profile never borrows the real keys", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    expect(await core.pipeline.call({ ...quote, account: "paper" }, GET)).toMatchObject({ ok: false, cause: "not_configured", error: expect.stringContaining("paper") });
    expect(core.requests).toHaveLength(0);
  });

  it("the paper profile of the definition maps to the paper host", async () => {
    const core = await kis();
    expect(core.registry.get("kis")!.def.profiles!.paper!.host).toBe("paper");
  });

  it("drops a rejected token and issues a new one", async () => {
    let quotes = 0;
    const core = await kis({
      secrets: FAKE_KIS,
      respond: (req) => {
        if (req.url.pathname !== price) return undefined;
        return ++quotes === 1 ? { status: 200, json: { rt_cd: "1", msg_cd: "EGW00123", msg1: "token expired" } } : { status: 200, json: { rt_cd: "0", output: {} } };
      },
    });
    expect(await core.pipeline.call(quote, GET)).toMatchObject({ ok: true });
    expect(tokenCalls(core)).toHaveLength(2);
  });

  it("issues a new token when the stored one is about to expire", async () => {
    const clock = fakeClock();
    const core = await kis({ secrets: FAKE_KIS, clock });
    await core.pipeline.call(quote, GET);
    clock.advance((86_400 - 601) * 1000);
    await core.pipeline.call({ ...quote, params: { ...quote.params, n: "1" } }, GET);
    expect(tokenCalls(core)).toHaveLength(1);
    clock.advance(2000);
    await core.pipeline.call({ ...quote, params: { ...quote.params, n: "2" } }, GET);
    expect(tokenCalls(core)).toHaveLength(2);
  });

  it("token registered before audit", async () => {
    const core = await kis({ secrets: FAKE_KIS, config: "audit:\n  reads: full\n" });
    await core.pipeline.call(quote, GET);
    const text = readAll(core.paths.audit) + readAll(core.paths.logs) + readAll(core.paths.state);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(FAKE.KIS_APP_SECRET);
  });

  it("echoed credentials never reach the output", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    for (const [path, tr_id, account] of [[price, "FHKST01010100", undefined], [balance, "TTTC8434R", "stock"]] as const) {
      const text = render(await core.pipeline.call({ connector: "kis", method: "GET", path, headers: { tr_id }, params: { q: "1" }, account }, GET), {}, core.redactor);
      for (const v of [FAKE.KIS_APP_KEY, FAKE.KIS_APP_SECRET, encodeURIComponent(FAKE.KIS_APP_SECRET), TOKEN]) expect(text).not.toContain(v);
    }
  });

  it("kis_quote works without an account", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    const tool = core.registry.get("kis")!.module.tools!.quote!;
    expect(await tool.handler({ symbol: "005930" }, core.pipeline.context("kis", undefined, GET))).toMatchObject({ ok: true });
    expect(core.requests.at(-1)!.url.searchParams.get("FID_INPUT_ISCD")).toBe("005930");
    expect(await tool.handler({}, core.pipeline.context("kis", undefined, GET))).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("market data is cached by the definition's ttl; own-account inquiries never are", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    await core.pipeline.call(quote, GET);
    expect((await core.pipeline.call(quote, GET)).cached).toBe(true);
    expect(core.requests.filter((r) => r.url.pathname === price)).toHaveLength(1);
    const own = { connector: "kis", method: "GET", path: balance, headers: { tr_id: "TTTC8434R" }, account: "stock" };
    await core.pipeline.call(own, GET);
    await core.pipeline.call(own, GET);
    expect(core.requests.filter((r) => r.url.pathname === balance)).toHaveLength(2);
  });

  it("the paper profile uses the paper host; GET stays read, POST is write", async () => {
    const core = await kis({ secrets: { ...FAKE_KIS, "kis.paper.app_key": "PSfakePaperKey123456", "kis.paper.app_secret": "fakePaperSecret123456", "kis.paper.account_no": "50000000-01" } });
    expect(await core.pipeline.call({ ...quote, account: "paper" }, GET)).toMatchObject({ ok: true, effect: "read" });
    expect(core.requests.at(-1)!.url.host).toBe("openapivts.koreainvestment.com:29443");
    expect(tokenCalls(core)[0]!.url.host).toBe("openapivts.koreainvestment.com:29443");
    expect(tokenCalls(core)[0]!.url.search).toBe("");
    const order = { connector: "kis", method: "POST", path: "/uapi/domestic-stock/v1/trading/order-cash", headers: { tr_id: "VTTC0802U" }, account: "paper", body: {} };
    expect((await core.pipeline.call(order, SEND)).effect).toBe("write");   // fake upstream only; paper host
    const sent = core.requests.at(-1)!;
    expect(sent.url.host).toBe("openapivts.koreainvestment.com:29443");
    expect(JSON.parse(sent.body!)).toMatchObject({ CANO: "50000000", ACNT_PRDT_CD: "01" });
  });

  it("orders on the real host are trades and wait for approval, nothing sent", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    const order = { connector: "kis", method: "POST", path: "/uapi/domestic-stock/v1/trading/order-cash", headers: { tr_id: "TTTC0802U" }, account: "stock", body: {} };
    expect(await core.pipeline.call(order, SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    // without an account, prepare refuses it before an approval is made
    expect(await core.pipeline.call({ ...order, account: undefined }, SEND)).toMatchObject({ ok: false, cause: "bad_request", effect: "trade" });
    expect(sentBeyondToken(core)).toHaveLength(0);
    expect(core.approvals.pending()).toHaveLength(1);
  });

  describe("tools", () => {
    type Core = Awaited<ReturnType<typeof kis>>;
    // The fake clock starts at 2023-11-14T22:13:20Z, which is already 2023-11-15 in Korea.
    const run = (core: Core, name: string, args: Record<string, unknown>, profile?: string) =>
      core.registry.get("kis")!.module.tools![name]!.handler(args, core.pipeline.context("kis", profile, GET));
    const last = (core: Core) => core.requests.at(-1)!;
    const q = (core: Core) => Object.fromEntries(last(core).url.searchParams);
    const rows = (key: string, date: string) => ({ rt_cd: "0", output1: { x: 1 }, output2: [{ [key]: date }, { [key]: "20231113" }] });

    it("kis_quote asks the right path, tr_id and query for each market", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const cases: Array<[Record<string, unknown>, string, string, Record<string, string>, string]> = [
        [{ symbol: "005930" }, price, "FHKST01010100", { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: "005930" }, "KRW"],
        [{ symbol: "aapl", market: "overseas_stock", exchange: "nas" }, "/uapi/overseas-price/v1/quotations/price", "HHDFS00000300", { AUTH: "", EXCD: "NAS", SYMB: "AAPL" }, "exchange"],
        [{ symbol: "A01612", market: "domestic_futures" }, "/uapi/domestic-futureoption/v1/quotations/inquire-price", "FHMIF10000000", { FID_COND_MRKT_DIV_CODE: "F", FID_INPUT_ISCD: "A01612" }, "index points"],
        [{ symbol: "esz26", market: "overseas_futures" }, "/uapi/overseas-futureoption/v1/quotations/inquire-price", "HHDFC55010000", { SRS_CD: "ESZ26" }, "contract"],
      ];
      for (const [args, path, trId, query, unit] of cases) {
        const env = await run(core, "quote", args);
        expect(env).toMatchObject({ ok: true, frequency: "snapshot", unit: expect.stringContaining(unit) });
        expect(env.as_of).toMatchObject({ note: expect.stringContaining("snapshot") });
        expect(last(core).url.pathname).toBe(path);
        expect(last(core).headers.tr_id).toBe(trId);
        expect(q(core)).toEqual(query);
      }
    });

    it("kis_quote refuses an unknown market without a request", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await run(core, "quote", { symbol: "X", market: "crypto" })).toMatchObject({ ok: false, cause: "bad_request" });
      expect(core.requests).toHaveLength(0);
    });

    it("domestic futures with an empty output1 says how to write the code", async () => {
      const core = await kis({
        secrets: FAKE_KIS,
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: {}, output2: {} } }),
      });
      const env = await run(core, "quote", { symbol: "101W12", market: "domestic_futures" });
      expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("check the code format, e.g. A01612") });
      expect(String(env.error)).toContain("101W12");
    });

    it("kis_ranking gives the largest companies, the most traded and the movers in one shape", async () => {
      const row = { mksc_shrn_iscd: "005930", data_rank: "1", hts_kor_isnm: "삼성전자", stck_prpr: "182300", prdy_ctrt: "1.90", acml_vol: "16117509", stck_avls: "10657766", acml_tr_pbmn: "2928991852100" };
      const pref = { ...row, mksc_shrn_iscd: "005935", data_rank: "3", hts_kor_isnm: "삼성전자우" };
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output: r.url.pathname.endsWith("fluctuation") ? [{ ...row, mksc_shrn_iscd: undefined, stck_shrn_iscd: "047400" }] : [row, pref] } }) });
      const cap = await run(core, "ranking", {});
      expect(last(core).url.pathname).toBe("/uapi/domestic-stock/v1/ranking/market-cap");
      expect(last(core).headers.tr_id).toBe("FHPST01740000");
      expect(q(core)).toMatchObject({ fid_input_iscd: "0001", fid_cond_scr_div_code: "20174" });
      expect(cap.data).toEqual([
        { rank: 1, code: "005930", name: "삼성전자", price: 182300, change_pct: 1.9, volume: 16117509, market_cap_eok: 10657766, market_cap_eok_read: "1,065조 7,766억원", traded_value: 2928991852100, traded_value_read: "2조 9,289억원" },
        { rank: 3, code: "005935", name: "삼성전자우", preferred: true, price: 182300, change_pct: 1.9, volume: 16117509, market_cap_eok: 10657766, market_cap_eok_read: "1,065조 7,766억원", traded_value: 2928991852100, traded_value_read: "2조 9,289억원" },
      ]);
      expect(cap.note).toContain("preferred");
      await run(core, "ranking", { by: "traded_value", market: "kosdaq" });
      expect(q(core)).toMatchObject({ FID_INPUT_ISCD: "1001", FID_BLNG_CLS_CODE: "3" });
      const down = await run(core, "ranking", { by: "losers", market: "all", limit: 1 });
      expect(q(core)).toMatchObject({ fid_input_iscd: "0000", fid_rank_sort_cls_code: "1" });
      expect((down.data as { code: string }[])[0]!.code).toBe("047400");
    });
    it("kis_ranking before the open, when KIS has emptied it, says so and what to call", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output: [] } }) });
      const env = await run(core, "ranking", { market: "kosdaq" });
      expect(env).toMatchObject({ ok: true, data: [] });
      expect(env.note).toContain("empties its rankings");
      expect(env.note).toContain("datagokr_stock_price");
    });
    it("kis_ranking then takes the last close of the public data portal, and says so", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output: [] } }) });
      const item = (srtnCd: string, mrktCtg: string, mrktTotAmt: string, fltRt: string) => ({ srtnCd, itmsNm: srtnCd, mrktCtg, clpr: "10", fltRt, trqu: "5", mrktTotAmt, trPrc: "50" });
      const asked: string[] = [];
      const ctx = { ...core.pipeline.context("kis", undefined, GET), use: async (_t: string, a: Record<string, unknown>) => {
        asked.push(String(a.date));
        return { ok: true, source: "data.go.kr", data: { response: { body: { items: { item: asked.length < 2 ? [] : [item("000001", "KOSDAQ", "300000000", "-1"), item("000002", "KOSPI", "900000000", "9"), item("000003", "KOSDAQ", "700000000", ".5")] } } } } };
      } };
      const env = await core.registry.get("kis")!.module.tools!.ranking!.handler({ market: "kosdaq" }, ctx as never);
      expect(asked).toEqual(["20231114", "20231113"]);      // the clock stands at 2023-11-15 in Korea
      expect(env).toMatchObject({ ok: true, source: "data.go.kr", as_of: { latest_bar: "20231113" }, note: expect.stringContaining("instead") });
      expect((env.data as { code: string; market_cap_eok: number }[]).map((r) => [r.code, r.market_cap_eok])).toEqual([["000003", 7], ["000001", 3]]);
    });
    it("kis_ranking before the first trade: no order by figures that are all zero, and no zeros beside the largest companies", async () => {
      const zero = { mksc_shrn_iscd: "000020", data_rank: "1", hts_kor_isnm: "가", stck_prpr: "5270", prdy_ctrt: "0.00", acml_vol: "0", stck_avls: "1472", acml_tr_pbmn: "0" };
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output: [zero, zero] } }) });
      expect(await run(core, "ranking", { by: "traded_value" })).toMatchObject({ ok: true, data: [], note: expect.stringContaining("datagokr_stock_price") });
      const cap = await run(core, "ranking", {});
      expect((cap.data as object[])[0]).toEqual({ rank: 1, code: "000020", name: "가", price: 5270, market_cap_eok: 1472, market_cap_eok_read: "1,472억원" });
      expect(cap.note).toContain("last close");
    });
    it("kis_daily asks for domestic bars with the default window ending today in Korea", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: rows("stck_bsop_date", "20231114") }) });
      const env = await run(core, "daily", { symbol: "005930" });
      expect(last(core).url.pathname).toBe("/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice");
      expect(last(core).headers.tr_id).toBe("FHKST03010100");
      expect(q(core)).toEqual({
        FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: "005930", FID_INPUT_DATE_1: "20230628", FID_INPUT_DATE_2: "20231115",
        FID_PERIOD_DIV_CODE: "D", FID_ORG_ADJ_PRC: "0",
      });
      expect(env).toMatchObject({
        ok: true, frequency: "daily", adjusted: true, unit: expect.stringContaining("KRW"),
        as_of: { latest_bar: "20231114", timezone: "Asia/Seoul" },
      });
    });

    it("kis_daily takes any date form, the period and unadjusted prices", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await run(core, "daily", { symbol: "005930", start: "2023/01/02", end: "20230630", period: "W", adjusted: false });
      expect(q(core)).toMatchObject({ FID_INPUT_DATE_1: "20230102", FID_INPUT_DATE_2: "20230630", FID_PERIOD_DIV_CODE: "W", FID_ORG_ADJ_PRC: "1" });
      expect(env).toMatchObject({ frequency: "weekly", adjusted: false });
    });

    it("kis_daily with a bad date makes no request and lists the accepted forms", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await run(core, "daily", { symbol: "005930", start: "last tuesday" })).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("YYYY-MM-DD") });
      expect(core.requests).toHaveLength(0);
    });

    it("kis_daily asks for overseas bars ending at end, with the period code", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: rows("xymd", "20230630") }) });
      const env = await run(core, "daily", { symbol: "tsla", market: "overseas_stock", exchange: "nas", end: "2023-06-30", period: "M" });
      expect(last(core).url.pathname).toBe("/uapi/overseas-price/v1/quotations/dailyprice");
      expect(last(core).headers.tr_id).toBe("HHDFS76240000");
      expect(q(core)).toEqual({ AUTH: "", EXCD: "NAS", SYMB: "TSLA", GUBN: "2", BYMD: "20230630", MODP: "1" });
      expect(env).toMatchObject({ ok: true, frequency: "monthly", as_of: { latest_bar: "20230630" } });
      await run(core, "daily", { symbol: "TSLA", market: "overseas_stock", period: "W", adjusted: false });
      expect(q(core)).toMatchObject({ GUBN: "1", BYMD: "20231115", MODP: "0" });
    });

    it("kis_daily refuses period Y overseas without a request", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await run(core, "daily", { symbol: "TSLA", market: "overseas_stock", period: "Y" }))
        .toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("D, W") });
      expect(core.requests).toHaveLength(0);
    });

    it("kis_daily is cached for 60 s", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      await run(core, "daily", { symbol: "005930" });
      const again = await run(core, "daily", { symbol: "005930" });
      expect(again.cached).toBe(true);
      expect(core.requests.filter((r) => r.url.pathname.endsWith("inquire-daily-itemchartprice"))).toHaveLength(1);
    });

    it("a caller cacheTtl is honoured for quotations only; /trading/ is never cached", async () => {
      const clock = fakeClock();
      const core = await kis({ secrets: FAKE_KIS, clock });
      const market = { connector: "kis", method: "GET", path: price, headers: { tr_id: "FHKST01010100" }, params: { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: "000660" }, cacheTtl: 300 };
      await core.pipeline.call(market, GET);
      clock.advance(60_000);   // far past the definition's 2 s: only the caller's 300 s can still hold the entry
      expect((await core.pipeline.call(market, GET)).cached).toBe(true);
      const own = { connector: "kis", method: "GET", path: balance, headers: { tr_id: "TTTC8434R" }, account: "stock", cacheTtl: 300 };
      await core.pipeline.call(own, GET);
      expect((await core.pipeline.call(own, GET)).cached).toBe(false);
      expect(core.requests.filter((r) => r.url.pathname === balance)).toHaveLength(2);
    });

    const KINDS: Array<[string, string, string, Record<string, string>]> = [
      ["domestic_stock", "/uapi/domestic-stock/v1/trading/inquire-balance", "TTTC8434R",
        { AFHR_FLPR_YN: "N", OFL_YN: "", INQR_DVSN: "02", UNPR_DVSN: "01", FUND_STTL_ICLD_YN: "N", FNCG_AMT_AUTO_RDPT_YN: "N", PRCS_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
      ["overseas_stock", "/uapi/overseas-stock/v1/trading/inquire-balance", "TTTS3012R", { OVRS_EXCG_CD: "NASD", TR_CRCY_CD: "USD", CTX_AREA_FK200: "", CTX_AREA_NK200: "" }],
      ["domestic_futures", "/uapi/domestic-futureoption/v1/trading/inquire-balance", "CTFO6118R", { MGNA_DVSN: "01", EXCC_STAT_CD: "1", CTX_AREA_FK200: "", CTX_AREA_NK200: "" }],
      ["overseas_futures_positions", "/uapi/overseas-futureoption/v1/trading/inquire-unpd", "OTFM1412R", { FUOP_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
      ["overseas_futures_deposit", "/uapi/overseas-futureoption/v1/trading/inquire-deposit", "OTFM1411R", { CRCY_CD: "TUS", INQR_DT: "20231115" }],
      ["overseas_stock_present", "/uapi/overseas-stock/v1/trading/inquire-present-balance", "CTRP6504R", { WCRC_FRCR_DVSN_CD: "02", NATN_CD: "000", TR_MKET_CD: "00", INQR_DVSN_CD: "00" }],
      ["account_assets", "/uapi/domestic-stock/v1/trading/inquire-account-balance", "CTRP6548R", { INQR_DVSN_1: "", BSPR_BF_DT_APLY_YN: "" }],
      ["pension_balance", "/uapi/domestic-stock/v1/trading/pension/inquire-balance", "TTTC2208R", { ACCA_DVSN_CD: "00", INQR_DVSN: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
      ["pension_present", "/uapi/domestic-stock/v1/trading/pension/inquire-present-balance", "TTTC2202R", { USER_DVSN_CD: "00", CTX_AREA_FK100: "", CTX_AREA_NK100: "" }],
      ["pension_deposit", "/uapi/domestic-stock/v1/trading/pension/inquire-deposit", "TTTC0506R", { ACCA_DVSN_CD: "00" }],
    ];

    it.each(KINDS)("kis_balance %s asks its path and tr_id with its default parameters and the profile's account", async (kind, path, trId, defaults) => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await run(core, "balance", { kind }, "stock");
      expect(env).toMatchObject({ ok: true, frequency: "snapshot", as_of: { note: expect.stringContaining("account state") } });
      expect(last(core).url.pathname).toBe(path);
      expect(last(core).headers.tr_id).toBe(trId);
      expect(q(core)).toEqual({ CANO: "12345678", ACNT_PRDT_CD: "01", ...defaults });
    });

    it("kis_balance fills the kind's defaults and lets params override them", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect((await run(core, "balance", {}, "stock")).ok).toBe(true);   // domestic_stock is the default kind
      expect(q(core)).toMatchObject({ INQR_DVSN: "02", PRCS_DVSN: "00" });
      await run(core, "balance", { kind: "overseas_stock", params: { OVRS_EXCG_CD: "NYSE", TR_CRCY_CD: "HKD", CTX_AREA_FK200: "abc" } }, "stock");
      expect(q(core)).toMatchObject({ OVRS_EXCG_CD: "NYSE", TR_CRCY_CD: "HKD", CTX_AREA_FK200: "abc", CTX_AREA_NK200: "" });
      await run(core, "balance", { kind: "overseas_futures_deposit", params: { INQR_DT: "20230101" } }, "stock");
      expect(q(core)).toMatchObject({ CRCY_CD: "TUS", INQR_DT: "20230101" });
    });

    it("kis_balance refuses a raw account number, an unknown kind and a profile without an account", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, "kis.other.app_key": "PSfakeOtherKey123456", "kis.other.app_secret": "fakeOtherSecret123456" } });
      expect(await run(core, "balance", { params: { CANO: "99999999" } }, "stock")).toMatchObject({ ok: false, cause: "bad_request" });
      expect(await run(core, "balance", { kind: "orders" }, "stock")).toMatchObject({ ok: false, cause: "bad_request" });
      expect(await run(core, "balance", {}, "other")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("account_no") });
      expect(await run(core, "balance", {})).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("account=<profile>") });
      expect(core.requests).toHaveLength(0);
    });

    it("the account number reaches neither the answer nor the audit log", async () => {
      // A quiet upstream: the default fake echoes the request url back in data, which would be the upstream's doing.
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: [] } }) });
      const env = await run(core, "balance", {}, "stock");
      expect(env.ok).toBe(true);
      expect(core.requests.at(-1)!.url.searchParams.get("CANO")).toBe("12345678");   // it was sent
      expect(JSON.stringify(env)).not.toContain("12345678");
      const audit = JSON.stringify(await core.audit.query({}));
      expect(audit).toContain("inquire-balance");
      expect(audit).not.toContain("12345678");
      expect(audit).not.toContain("CANO");
    });

    it("a request made with an account profile is never cached, even on quotations with a caller ttl", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const req = { ...quote, account: "stock", cacheTtl: 300 };
      await core.pipeline.call(req, GET);
      expect((await core.pipeline.call(req, GET)).cached).toBe(false);
      expect(core.requests.filter((r) => r.url.pathname === price)).toHaveLength(2);
    });

    it("kis_balance is never cached", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      await run(core, "balance", {}, "stock");
      expect((await run(core, "balance", {}, "stock")).cached).toBe(false);
      expect(core.requests.filter((r) => r.url.pathname === balance)).toHaveLength(2);
    });

    it("tr_cont from the response header is in upstream", async () => {
      const core = await kis({
        secrets: FAKE_KIS,
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: [] }, headers: { [r.url.pathname === balance ? "tr_cont" : "x-other"]: "M" } }),
      });
      expect(await run(core, "balance", {}, "stock")).toMatchObject({ ok: true, upstream: { tr_cont: "M" } });
      expect((await run(core, "quote", { symbol: "005930" })).upstream).toBeUndefined();
    });

    it("INVALID_CHECK_ACNO says to check the profile's app key and how to register it", async () => {
      const core = await kis({
        secrets: FAKE_KIS,
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "1", msg_cd: "OPSQ2000", msg1: "ERROR : INVALID_CHECK_ACNO" } }),
      });
      const env = await run(core, "balance", {}, "stock");
      expect(env).toMatchObject({ ok: false, cause: "bad_request" });
      expect(String(env.error)).toContain("app key");
      expect(String(env.error)).toContain('secret_request("kis"');
    });
  });
});
