import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { resetKisTokens } from "../../connectors/kis/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { render } from "../../src/core/envelope.js";
import { fakeClock } from "../helpers/clock.js";
import { FAKE, FAKE_KIS, TOKEN } from "../helpers/fixtures.js";
import { fakeFetch } from "../helpers/fake-fetch.js";
import type { FetchLike } from "../../src/core/types.js";
import { GET, readAll, REPO_CONNECTORS, SEND, TEST_SESSION, testCore, type TestCoreOptions } from "../helpers/test-core.js";
import type { CallOptions } from "../../src/core/pipeline.js";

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

describe("old gateway refusal cases: non-token POST paths (post_token_refuses_other_paths_without_io)", () => {
  beforeEach(() => resetKisTokens());
  const probe = (method: string, path: string, account = "stock") => ({ connector: "kis", method, path, headers: { tr_id: "TTTC0802U" }, account, body: {} });
  it.each(["/oauth2/revokeP", "/uapi/domestic-stock/v1/trading/order-cash", "/fapi/v1/order", "/papi/v1/um/order"])(
    "get refuses POST %s as classified as trade and sends nothing",
    async (path) => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await core.pipeline.call(probe("POST", path), GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/classified as trade/) });
      expect(core.requests).toHaveLength(0);
    },
  );
  it("get refuses POST /oauth2/tokenP/../order as a dot-segment path and sends nothing", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    expect(await core.pipeline.call(probe("POST", "/oauth2/tokenP/../order"), GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("dot segments") });
    expect(core.requests).toHaveLength(0);
  });
  it.each(["/oauth2/tokenP/../order", "/oauth2/revokeP/../tokenP", "/uapi/../oauth2/revokeP"])("send refuses a dot-segment path %s and sends nothing", async (path) => {
    const core = await kis({ secrets: FAKE_KIS });
    expect(await core.pipeline.call(probe("POST", path), SEND)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("dot segments") });
    expect(core.requests).toHaveLength(0);
  });
  it("send of the order path is held as a trade and sends nothing", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    expect(await core.pipeline.call(probe("POST", "/uapi/domestic-stock/v1/trading/order-cash"), SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(sentBeyondToken(core)).toHaveLength(0);
  });
  it("send of /oauth2/revokeP is classified as a trade (every KIS POST is) but refused as internal: nothing sent or held", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    // prepare refuses an internal path first, before the token is issued or an approval is made
    expect(await core.pipeline.call(probe("POST", "/oauth2/revokeP"), SEND)).toMatchObject({ ok: false, cause: "bad_request", effect: "trade" });
    expect(core.requests).toHaveLength(0);
    expect(core.approvals.recent(10)).toEqual([]);
  });
  it("send of the internal token path /oauth2/tokenP is refused as not a caller path, nothing sent", async () => {
    const core = await kis({ secrets: FAKE_KIS });
    expect(await core.pipeline.call(probe("POST", "/oauth2/tokenP"), SEND)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("/uapi/") });
    expect(core.requests).toHaveLength(0);
  });
});

// Cash orders, cancels and order status (stage 2b task 9). Fake fetch and fake accounts only: nothing here reaches KIS.
describe("kis orders", () => {
  beforeEach(() => resetKisTokens());

  const ORDER_CASH = "/uapi/domestic-stock/v1/trading/order-cash";
  const RVSECNCL = "/uapi/domestic-stock/v1/trading/order-rvsecncl";
  const CCLD = "/uapi/domestic-stock/v1/trading/inquire-daily-ccld";
  const FAKE_PAPER = { "kis.paper.app_key": "PSfakePaperKey123456", "kis.paper.app_secret": "fakePaperSecret123456", "kis.paper.account_no": "50000000-01" };
  const PAPER_HOST = "openapivts.koreainvestment.com:29443";
  const REAL_HOST = "openapi.koreainvestment.com:9443";
  type Core = Awaited<ReturnType<typeof kis>>;

  const opts = (name: string, mode: "get" | "send"): CallOptions => ({ tool: `kis_${name}`, session: TEST_SESSION, mode });
  /** Runs a kis tool the way the MCP toolset does: order and cancel in send mode, the rest in get mode. */
  const tool = (core: Core, name: string, args: Record<string, unknown>, account: string | null = "stock") =>
    core.registry.get("kis")!.module.tools![name]!.handler(args, core.pipeline.context("kis", account ?? undefined, opts(name, name === "order" || name === "cancel" ? "send" : "get")));
  const idOf = (env: Record<string, unknown>) => (env.approval as { id: string }).id;
  const to = (core: Core, path: string) => core.requests.filter((r) => r.url.pathname === path);
  const bodyOf = (r: { body?: string }) => JSON.parse(r.body!) as Record<string, string>;
  const LIMIT = { symbol: "005930", side: "buy", order_type: "limit", quantity: 10, price: 70000 };
  const QUOTE_PATH = "/uapi/domestic-stock/v1/quotations/inquire-price";
  const quoteAt = (price: string) => (r: { url: URL }) =>
    (r.url.pathname === QUOTE_PATH ? { status: 200, json: { rt_cd: "0", output: { stck_prpr: price } } } : undefined);

  describe("kis_order", () => {
    it("a live order waits for approval with no order request, then is sent once with the buy or sell tr_id and the body fields", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      for (const [side, trId] of [["buy", "TTTC0012U"], ["sell", "TTTC0011U"]] as const) {
        const env = await tool(core, "order", { ...LIMIT, side });
        expect(env, side).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
        expect(core.approvals.get(idOf(env))!.status).toBe("pending");
        expect(to(core, ORDER_CASH).filter((r) => r.headers.tr_id === trId), `${side}: nothing sent before the approval`).toHaveLength(0);
        expect(await core.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "executed" });
        const sent = to(core, ORDER_CASH).at(-1)!;
        expect([sent.method, sent.url.host, sent.headers.tr_id]).toEqual(["POST", REAL_HOST, trId]);
        expect(bodyOf(sent)).toEqual({ CANO: "12345678", ACNT_PRDT_CD: "01", PDNO: "005930", ORD_DVSN: "00", ORD_QTY: "10", ORD_UNPR: "70000" });
      }
      expect(to(core, ORDER_CASH)).toHaveLength(2);
      expect(sentBeyondToken(core)).toHaveLength(2);   // a limit order's description reads nothing
    });

    it("a token that ran out while the order waited for approval is renewed right before the send; a still-valid one is reused", async () => {
      const clock = fakeClock();
      let issued = 0;
      const core = await kis({
        secrets: FAKE_KIS, clock,
        // a short lifetime: the stored token is dropped 600 s before it expires, so this one is usable for 60 s
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? { status: 200, json: { access_token: `tok-${++issued}-abcdefghijklmnop`, expires_in: 660 } } : undefined),
      });
      const env = await tool(core, "order", LIMIT);
      expect(env).toMatchObject({ cause: "needs_approval" });
      clock.advance(120_000);   // past the token's reuse window, within the approval's 300 s
      expect(await core.approvals.decide(idOf(env), "approve", "admin")).toMatchObject({ status: "executed" });
      expect(tokenCalls(core)).toHaveLength(2);
      expect(to(core, ORDER_CASH).at(-1)!.headers.authorization).toBe("Bearer tok-2-abcdefghijklmnop");

      // approved at once: the stored token is still valid, nothing is issued
      const env2 = await tool(core, "order", { ...LIMIT, price: 69900 });
      expect(await core.approvals.decide(idOf(env2), "approve", "admin")).toMatchObject({ status: "executed" });
      expect(tokenCalls(core)).toHaveLength(2);
      expect(to(core, ORDER_CASH).at(-1)!.headers.authorization).toBe("Bearer tok-2-abcdefghijklmnop");
    });

    it("a market order sends ORD_DVSN 01 and ORD_UNPR \"0\"; strings and a lower-case alphanumeric code are accepted", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: quoteAt("71000") });
      const env = await tool(core, "order", { symbol: "0126z0", side: "sell", order_type: "market", quantity: "3" });
      await core.approvals.decide(idOf(env), "approve", "admin");
      const sent = to(core, ORDER_CASH).at(-1)!;
      expect(bodyOf(sent)).toEqual({ CANO: "12345678", ACNT_PRDT_CD: "01", PDNO: "0126Z0", ORD_DVSN: "01", ORD_QTY: "3", ORD_UNPR: "0" });
      expect(sent.headers.tr_id).toBe("TTTC0011U");
      const env2 = await tool(core, "order", { ...LIMIT, quantity: "007", price: "69900" });
      await core.approvals.decide(idOf(env2), "approve", "admin");
      expect(bodyOf(to(core, ORDER_CASH).at(-1)!)).toMatchObject({ ORD_QTY: "7", ORD_UNPR: "69900" });
    });

    it("an ETN code (Q + 6 digits) is accepted, described and looked up", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: quoteAt("10500") });
      const env = await tool(core, "order", { symbol: "q500001", side: "buy", order_type: "market", quantity: 2 });
      expect(core.approvals.get(idOf(env))!.description)
        .toMatchObject({ kind: "order", summary: "BUY 2 Q500001 MARKET (live, profile stock)", amount: { currency: "KRW", value: 21_000, estimated: true } });
      await core.approvals.decide(idOf(env), "approve", "admin");
      expect(bodyOf(to(core, ORDER_CASH).at(-1)!)).toMatchObject({ PDNO: "Q500001" });
      await tool(core, "order_status", { symbol: "Q500001" });
      expect(to(core, CCLD).at(-1)!.url.searchParams.get("PDNO")).toBe("Q500001");
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
      ["a 5-character code", { ...LIMIT, symbol: "05930" }, /symbol must be a 6-character/],
      ["a 7-character code", { ...LIMIT, symbol: "0059300" }, /symbol must be a 6-character/],
      ["a code with a sign", { ...LIMIT, symbol: "00593!" }, /symbol must be a 6-character/],
      ["an ETN-like code with a letter", { ...LIMIT, symbol: "Q50000A" }, /symbol must be a 6-character/],
      ["a zero quantity", { ...LIMIT, quantity: 0 }, /quantity must be a whole positive number/],
      ["a negative quantity", { ...LIMIT, quantity: -1 }, /quantity must be a whole positive number/],
      ["a fractional quantity", { ...LIMIT, quantity: "1.5" }, /quantity must be a whole positive number/],
      ["a quantity with letters", { ...LIMIT, quantity: "10a" }, /quantity must be a whole positive number/],
      ["a limit order without a price", { symbol: "005930", side: "buy", order_type: "limit", quantity: 1 }, /limit order needs price/],
      ["a zero price", { ...LIMIT, price: 0 }, /price must be a whole positive number of KRW/],
      ["a fractional price", { ...LIMIT, price: "70000.5" }, /price must be a whole positive number of KRW/],
      ["an exponent price", { ...LIMIT, price: "7e4" }, /price must be a whole positive number of KRW/],
      ["a market order with a price", { ...LIMIT, order_type: "market" }, /price applies to limit orders only/],
      ["an upper-case side", { ...LIMIT, side: "BUY" }, /side/],
      ["an unknown order type", { ...LIMIT, order_type: "stop" }, /order_type/],
    ])("kis_order refuses %s before any request", async (_label, args, error) => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await tool(core, "order", args)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(error) });
      expect(core.requests).toHaveLength(0);
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("kis_order without an account is refused before any request or approval", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await tool(core, "order", LIMIT, null)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("account=<profile>") });
      expect(core.requests).toHaveLength(0);
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("the paper profile uses the V tr_ids on the paper host and is sent at once without an approval", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER } });
      for (const [side, trId] of [["buy", "VTTC0012U"], ["sell", "VTTC0011U"]] as const) {
        expect(await tool(core, "order", { ...LIMIT, side }, "paper"), side).toMatchObject({ ok: true, effect: "write" });
        const sent = to(core, ORDER_CASH).at(-1)!;
        expect([sent.url.host, sent.headers.tr_id, sent.headers.appkey]).toEqual([PAPER_HOST, trId, "PSfakePaperKey123456"]);
        expect(bodyOf(sent)).toEqual({ CANO: "50000000", ACNT_PRDT_CD: "01", PDNO: "005930", ORD_DVSN: "00", ORD_QTY: "10", ORD_UNPR: "70000" });
      }
      // A paper market order is a write: not described, so no quote is read for an amount.
      expect(await tool(core, "order", { ...LIMIT, order_type: "market", price: undefined }, "paper")).toMatchObject({ ok: true, effect: "write" });
      expect(to(core, QUOTE_PATH)).toHaveLength(0);
      expect(core.requests.every((r) => r.url.host === PAPER_HOST)).toBe(true);
      expect(core.approvals.recent(10)).toEqual([]);
    });
  });

  describe("trade descriptions", () => {
    // The description without its details list (checked on its own below).
    const describeOf = async (core: Core, args: Record<string, unknown>, name = "order") => {
      const { details: _details, ...rest } = core.approvals.get(idOf(await tool(core, name, args)))!.description;
      return rest;
    };

    it("a limit order: price x quantity in KRW, the profile name and never the account number", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await describeOf(core, LIMIT))
        .toEqual({ kind: "order", summary: "BUY 10 005930 LIMIT @ 70000 KRW (live, profile stock)", amount: { currency: "KRW", value: 700_000 } });
      const env = await tool(core, "order", { ...LIMIT, side: "sell", quantity: 2, price: "123456" });
      const a = core.approvals.get(idOf(env))!;
      expect(a.description.summary).toBe("SELL 2 005930 LIMIT @ 123456 KRW (live, profile stock)");
      // the account fields are sent and listed, masked; the fields the summary states are not repeated
      expect(a.description.details).toEqual([{ name: "ACNT_PRDT_CD", value: "***" }, { name: "CANO", value: "***" }]);
      const text = JSON.stringify(env) + JSON.stringify(core.approvals.recent(10)) + readAll(core.paths.audit) + readAll(core.paths.logs);
      expect(text).not.toContain("12345678");
    });

    it("a market order: estimated from the current price read with ctx.get", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: quoteAt("71000") });
      expect(await describeOf(core, { symbol: "005930", side: "buy", order_type: "market", quantity: 10 }))
        .toEqual({ kind: "order", summary: "BUY 10 005930 MARKET (live, profile stock)", amount: { currency: "KRW", value: 710_000, estimated: true } });
      const quotes = to(core, QUOTE_PATH);
      expect(quotes).toHaveLength(1);
      expect([quotes[0]!.method, quotes[0]!.headers.tr_id, quotes[0]!.url.searchParams.get("FID_INPUT_ISCD")]).toEqual(["GET", "FHKST01010100", "005930"]);
      expect(to(core, ORDER_CASH)).toHaveLength(0);
    });

    it("a market order without a usable price has no amount", async () => {
      for (const respond of [
        (r: { url: URL }) => (r.url.pathname === QUOTE_PATH ? { status: 500, json: { msg: "down" } } : undefined),
        (r: { url: URL }) => (r.url.pathname === QUOTE_PATH ? { status: 200, json: { rt_cd: "0", output: { stck_prpr: "0" } } } : undefined),
      ]) {
        resetKisTokens();
        const core = await kis({ secrets: FAKE_KIS, respond });
        const d = await describeOf(core, { symbol: "005930", side: "sell", order_type: "market", quantity: 1 });
        expect(d).toEqual({ kind: "order", summary: "SELL 1 005930 MARKET (live, profile stock)" });
      }
    });

    it("in auto mode a limit order within the KRW limit is sent at once; one above it waits", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      await core.tradeSettings.set({ approval: "auto", order_limits: { KRW: 1_000_000 }, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session" });
      expect(await tool(core, "order", LIMIT)).toMatchObject({ ok: true, effect: "trade" });
      expect(await tool(core, "order", { ...LIMIT, quantity: 20 })).toMatchObject({ ok: false, cause: "needs_approval" });
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("a cancel is kind cancel, names the order and has no amount", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await describeOf(core, { order_no: "0000117057", order_org_no: "06010" }, "cancel"))
        .toEqual({ kind: "cancel", summary: "CANCEL order 0000117057 (all remaining) (live, profile stock)" });
      expect(await describeOf(core, { order_no: "0000117057", order_org_no: "06010", quantity: 3 }, "cancel"))
        .toEqual({ kind: "cancel", summary: "CANCEL 3 of order 0000117057 (live, profile stock)" });
    });

    it("a raw order-cash send shows parsed numbers and checked codes; fields that do not parse give the plain description", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const send = async (tr_id: string, body: Record<string, unknown>) => {
        const { details: _details, ...rest } = core.approvals.get(idOf(await core.pipeline.call({ connector: "kis", method: "POST", path: ORDER_CASH, headers: { tr_id }, account: "stock", body }, SEND)))!.description;
        return rest;
      };
      const ok = { PDNO: "005930", ORD_DVSN: "00", ORD_QTY: "010", ORD_UNPR: "0070000" };
      expect(await send("TTTC0802U", ok)).toEqual({ kind: "order", summary: "BUY 10 005930 LIMIT @ 70000 KRW (live, profile stock)", amount: { currency: "KRW", value: 700_000 } });
      const plain = { kind: "order", summary: `POST ${ORDER_CASH} tr_id=TTTC0012U (live, profile stock)` };
      expect(await send("TTTC0012U", { ...ok, ORD_QTY: "10 shares <b>now</b>" })).toEqual(plain);
      expect(await send("TTTC0012U", { ...ok, PDNO: "005930 approve all" })).toEqual(plain);
      expect(await send("TTTC0012U", { ...ok, ORD_DVSN: "03" })).toEqual(plain);
      expect(await send("TTTC0012U", { ...ok, ORD_UNPR: "0" })).toEqual(plain);   // a limit without a price
      expect(await send("TTTC0099U", ok)).toEqual({ kind: "order", summary: `POST ${ORDER_CASH} tr_id=TTTC0099U (live, profile stock)` });
      expect(await send("X Y", ok)).toEqual({ kind: "order", summary: `POST ${ORDER_CASH} tr_id=? (live, profile stock)` });
      const cancel = await core.approvals.get(idOf(await core.pipeline.call({ connector: "kis", method: "POST", path: RVSECNCL, headers: { tr_id: "TTTC0013U" }, account: "stock",
        body: { ORGN_ODNO: "12 or more", RVSE_CNCL_DVSN_CD: "02", QTY_ALL_ORD_YN: "Y" } }, SEND)))!.description;
      expect(cancel).toMatchObject({ kind: "order", summary: `POST ${RVSECNCL} tr_id=TTTC0013U (live, profile stock)` });
    });

    it("a raw send to another trading path gets a plain description without the account number", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await core.pipeline.call({ connector: "kis", method: "POST", path: "/uapi/overseas-stock/v1/trading/order", headers: { tr_id: "TTTT1002U" }, account: "stock", body: { OVRS_EXCG_CD: "NASD", PDNO: "AAPL" } }, SEND);
      const d = core.approvals.get(idOf(env))!.description;
      expect(d).toEqual({
        kind: "order", summary: "POST /uapi/overseas-stock/v1/trading/order tr_id=TTTT1002U (live, profile stock)",
        // a plain description lists every body field the approver would not see otherwise, the account masked
        details: [
          { name: "ACNT_PRDT_CD", value: "***" }, { name: "CANO", value: "***" }, { name: "OVRS_EXCG_CD", value: "NASD" }, { name: "PDNO", value: "AAPL" },
        ],
      });
      expect(JSON.stringify(d)).not.toContain("12345678");
    });

    it("with audit.writes full, a trade's audited bodies and answer carry the account fields masked; the history keeps no raw hash", async () => {
      const core = await kis({
        secrets: FAKE_KIS, config: "audit:\n  writes: full\n",
        respond: (r) => (r.url.pathname === ORDER_CASH ? { status: 200, json: { rt_cd: "0", msg1: "ok", output: { ODNO: "0000117057", CANO: "12345678" } } } : undefined),
      });
      const env = await tool(core, "order", LIMIT);
      const a = await core.approvals.decide(idOf(env), "approve", "admin");
      expect(a.status).toBe("executed");
      expect(bodyOf(to(core, ORDER_CASH).at(-1)!)).toMatchObject({ CANO: "12345678", ACNT_PRDT_CD: "01" });   // sent as it must be
      const rec = (await core.audit.query({})).find((r) => r.id === a.result!.audit_id)!;
      expect((rec.body as { sent: unknown }).sent).toMatchObject({ CANO: "***", ACNT_PRDT_CD: "***", PDNO: "005930" });
      expect((rec.body as { received: unknown }).received).toMatchObject({ output: { ODNO: "0000117057", CANO: "***" } });
      expect(readAll(core.paths.audit)).not.toContain("12345678");
      expect(JSON.stringify(a.result)).not.toContain("12345678");
      // the approval history has an HMAC, never the request hash a short account number could be guessed back from
      const history = readAll(core.paths.state);
      expect(history).not.toContain(a.hash);
    });
  });

  describe("kis_cancel", () => {
    it("cancels all that remains by default, after approval, with the rvsecncl body", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await tool(core, "cancel", { order_no: "0000117057", order_org_no: "06010" });
      expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
      expect(to(core, RVSECNCL)).toHaveLength(0);
      await core.approvals.decide(idOf(env), "approve", "admin");
      const sent = to(core, RVSECNCL).at(-1)!;
      expect([sent.method, sent.url.host, sent.headers.tr_id]).toEqual(["POST", REAL_HOST, "TTTC0013U"]);
      expect(bodyOf(sent)).toEqual({
        CANO: "12345678", ACNT_PRDT_CD: "01", KRX_FWDG_ORD_ORGNO: "06010", ORGN_ODNO: "0000117057",
        ORD_DVSN: "00", RVSE_CNCL_DVSN_CD: "02", ORD_QTY: "0", ORD_UNPR: "0", QTY_ALL_ORD_YN: "Y", EXCG_ID_DVSN_CD: "KRX",
      });
    });

    it("order numbers are strings sent exactly as given: leading zeros kept, nothing padded", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await tool(core, "cancel", { order_no: "117057", order_org_no: "00950" });
      await core.approvals.decide(idOf(env), "approve", "admin");
      expect(bodyOf(to(core, RVSECNCL).at(-1)!)).toMatchObject({ ORGN_ODNO: "117057", KRX_FWDG_ORD_ORGNO: "00950" });
    });

    it("a quantity cancels that many (QTY_ALL_ORD_YN N); the paper profile uses VTTC0013U without approval", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER } });
      const env = await tool(core, "cancel", { order_no: "0000117057", order_org_no: "06010", quantity: "3", all_remaining: false });
      await core.approvals.decide(idOf(env), "approve", "admin");
      expect(bodyOf(to(core, RVSECNCL).at(-1)!)).toMatchObject({ ORD_QTY: "3", QTY_ALL_ORD_YN: "N", RVSE_CNCL_DVSN_CD: "02", EXCG_ID_DVSN_CD: "KRX" });
      expect(await tool(core, "cancel", { order_no: "0000117057", order_org_no: "06010" }, "paper")).toMatchObject({ ok: true, effect: "write" });
      const paper = to(core, RVSECNCL).at(-1)!;
      expect([paper.url.host, paper.headers.tr_id]).toEqual([PAPER_HOST, "VTTC0013U"]);
      expect(bodyOf(paper)).toMatchObject({ CANO: "50000000", QTY_ALL_ORD_YN: "Y", EXCG_ID_DVSN_CD: "KRX" });
      expect(core.approvals.recent(10)).toHaveLength(1);
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
      ["all_remaining with a quantity", { order_no: "1", order_org_no: "06010", quantity: 3, all_remaining: true }, /quantity.*all_remaining/],
      ["a partial cancel without a quantity", { order_no: "1", order_org_no: "06010", all_remaining: false }, /needs quantity/],
      ["an order number with letters", { order_no: "12a", order_org_no: "06010" }, /order_no/],
      ["an 11-digit order number", { order_no: "12345678901", order_org_no: "06010" }, /order_no/],
      ["an organisation number with letters", { order_no: "1", order_org_no: "06O10" }, /order_org_no/],
      ["a zero quantity", { order_no: "1", order_org_no: "06010", quantity: 0 }, /quantity must be a whole positive number/],
      ["an order number as a number (its leading zeros would be lost)", { order_no: 117057, order_org_no: "06010" }, /order_no/],
      ["an organisation number as a number", { order_no: "1", order_org_no: 6010 }, /order_org_no/],
    ])("kis_cancel refuses %s before any request", async (_label, args, error) => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await tool(core, "cancel", args)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(error) });
      expect(core.requests).toHaveLength(0);
      expect(core.approvals.recent(10)).toEqual([]);
    });
  });

  describe("kis_order_status", () => {
    const BASE = {
      CANO: "12345678", ACNT_PRDT_CD: "01", INQR_STRT_DT: "20231115", INQR_END_DT: "20231115", SLL_BUY_DVSN_CD: "00", PDNO: "",
      CCLD_DVSN: "00", INQR_DVSN: "00", INQR_DVSN_3: "00", ORD_GNO_BRNO: "", ODNO: "", INQR_DVSN_1: "", CTX_AREA_FK100: "", CTX_AREA_NK100: "",
      EXCG_ID_DVSN_CD: "KRX",
    };

    it("is a read of today's orders (Korea time) with TTTC0081R, sent at once and never cached", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === CCLD ? { status: 200, json: { rt_cd: "0", output1: [{ odno: "0000117057", pdno: "005930" }], output2: {} } } : undefined) });
      const env = await tool(core, "order_status", {});
      expect(env).toMatchObject({ ok: true, effect: "read", data: { output1: [{ odno: "0000117057" }] }, frequency: "snapshot" });
      const sent = to(core, CCLD).at(-1)!;
      expect([sent.method, sent.url.host, sent.headers.tr_id]).toEqual(["GET", REAL_HOST, "TTTC0081R"]);
      expect(Object.fromEntries(sent.url.searchParams)).toEqual(BASE);
      expect((await tool(core, "order_status", {})).cached).toBe(false);
      expect(to(core, CCLD)).toHaveLength(2);
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("filters by stock code and order number over a date range; params and tr_cont continue a long list", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      await tool(core, "order_status", { symbol: "005930", order_no: "0000117057", start: "2023-11-01", end: "2023/11/10" });
      expect(Object.fromEntries(to(core, CCLD).at(-1)!.url.searchParams)).toEqual({ ...BASE, INQR_STRT_DT: "20231101", INQR_END_DT: "20231110", PDNO: "005930", ODNO: "0000117057" });
      await tool(core, "order_status", { params: { CTX_AREA_FK100: "fk", CTX_AREA_NK100: "nk" }, tr_cont: "N" });
      const next = to(core, CCLD).at(-1)!;
      expect(next.url.searchParams.get("CTX_AREA_FK100")).toBe("fk");
      expect(next.headers.tr_cont).toBe("N");
    });

    it("the account number reaches neither the order_status answer nor the audit log", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === CCLD ? { status: 200, json: { rt_cd: "0", output1: [{ odno: "0000117057" }], output2: {} } } : undefined) });
      const env = await tool(core, "order_status", { symbol: "005930" });
      expect(env.ok).toBe(true);
      expect(to(core, CCLD).at(-1)!.url.searchParams.get("CANO")).toBe("12345678");   // it was sent
      expect(JSON.stringify(env)).not.toContain("12345678");
      expect(JSON.stringify(await core.audit.query({}))).not.toContain("12345678");
    });

    it("the paper profile reads with VTTC0081R on the paper host", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER } });
      expect(await tool(core, "order_status", {}, "paper")).toMatchObject({ ok: true, effect: "read" });
      const sent = to(core, CCLD).at(-1)!;
      expect([sent.url.host, sent.headers.tr_id, sent.url.searchParams.get("CANO")]).toEqual([PAPER_HOST, "VTTC0081R", "50000000"]);
    });

    it.each<[string, Record<string, unknown>, RegExp]>([
      ["a start more than 3 months ago", { start: "2023-08-01" }, /3 months.*CTSC9215R/],
      ["a start after the end", { start: "2023-11-10", end: "2023-11-01" }, /start/],
      ["a bad stock code", { symbol: "5930" }, /symbol/],
      ["a bad order number", { order_no: "x1" }, /order_no/],
      ["an order number as a number", { order_no: 117057 }, /order_no/],
      ["a bad date", { start: "last tuesday" }, /YYYY-MM-DD/],
      ["an end in the future", { end: "2023-11-16" }, /after today/],
      ["a start date in params", { params: { INQR_STRT_DT: "20200101" } }, /params cannot set INQR_STRT_DT/],
      ["an end date in params (any case)", { params: { inqr_end_dt: "20991231" } }, /params cannot set inqr_end_dt/],
    ])("refuses %s before any request", async (_label, args, error) => {
      const core = await kis({ secrets: FAKE_KIS });
      expect(await tool(core, "order_status", args)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(error) });
      expect(core.requests).toHaveLength(0);
    });

    it("order and cancel are declared trade tools, order_status a read", async () => {
      const core = await kis();
      const tools = core.registry.get("kis")!.module.tools!;
      expect([tools.order!.effect, tools.cancel!.effect, tools.order_status!.effect ?? "read"]).toEqual(["trade", "trade", "read"]);
    });
  });

  describe("internal paths", () => {
    const INTERNAL = ["/oauth2/revokeP", "/oauth2/Approval", "/uapi/hashkey", "/uapi/hashkey/", "/UAPI/HashKey", "/uapi/%68ashkey", "/uapi//hashkey", "/oauth2/tokenP"];
    const req = (method: string, path: string, account?: string) => ({
      connector: "kis", method, path, headers: { tr_id: "TTTC0012U" }, ...(account ? { account } : {}),
      ...(method === "POST" ? { body: { PDNO: "005930" } } : {}),
    });

    it.each(INTERNAL)("%s is refused through get and send, for every method and profile, with no request and no approval", async (path) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER } });
      for (const method of ["POST", "GET"]) {
        for (const account of [undefined, "stock", "paper"]) {
          for (const mode of [GET, SEND]) {
            const env = await core.pipeline.call(req(method, path, account), mode);
            expect(env, `${mode.mode} ${method} ${account ?? "default"}`).toMatchObject({ ok: false, cause: "bad_request" });
          }
        }
      }
      expect(core.requests).toHaveLength(0);
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it.each(["/oauth2%2FrevokeP", "/%6Fauth2/Approval", "/uapi/x%2F..%2Fhashkey", "/uapi/x%2f..%2fhashkey", "/uapi/x%5C..%5Chashkey"])(
      "an encoded path %s is refused through get and send with no request and no approval",
      async (path) => {
        const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER } });
        for (const method of ["POST", "GET"]) {
          for (const account of [undefined, "stock", "paper"]) {
            for (const mode of [GET, SEND]) {
              expect(await core.pipeline.call(req(method, path, account), mode), `${mode.mode} ${method} ${account ?? "default"}`).toMatchObject({ ok: false, cause: "bad_request" });
            }
          }
        }
        expect(core.requests).toHaveLength(0);
        expect(core.approvals.recent(10)).toEqual([]);
      },
    );

    it("a ;parameter on hashkey still reads as hashkey: refused as internal before the token", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await core.pipeline.call(req("POST", "/uapi/hashkey;v=1", "stock"), SEND);
      expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("used by the connector itself") });
      expect(core.requests).toHaveLength(0);
    });

    it("a send of an internal path says it is internal", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      for (const path of ["/oauth2/revokeP", "/oauth2/Approval", "/uapi/hashkey"]) {
        expect(await core.pipeline.call(req("POST", path, "stock"), SEND), path).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("used by the connector itself") });
      }
      expect(core.requests).toHaveLength(0);
    });

    it("a send of POST /uapi/hashkey with a tr_id (classified as trade) is refused before the token is issued", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const env = await core.pipeline.call(req("POST", "/uapi/hashkey", "stock"), SEND);
      expect(env).toMatchObject({ ok: false, cause: "bad_request", effect: "trade" });
      expect(tokenCalls(core)).toHaveLength(0);
      expect(core.approvals.recent(10)).toEqual([]);
    });
  });

  describe("unclear outcomes", () => {
    it("a timeout after approval is outcome_unknown, sent once, with a kis_order_status next step for that day and stock", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => { if (r.url.pathname === ORDER_CASH) throw new DOMException("The operation timed out.", "TimeoutError"); return undefined; } });
      const env = await tool(core, "order", LIMIT);
      const id = idOf(env);
      const a = await core.approvals.decide(id, "approve", "admin");
      expect(a).toMatchObject({ status: "failed", result: { ok: false, cause: "outcome_unknown" } });
      expect(to(core, ORDER_CASH)).toHaveLength(1);
      const steps = a.result!.next_steps as string[];
      expect(steps[0]).toMatch(/^kis_order_status\(\{"account":"stock","symbol":"005930","start":"2023-11-15"\}\)/);
      expect(steps[0]).toContain("no client order id");
      expect(steps.join(" ")).toContain(id);
      expect(steps.join(" ")).not.toContain("12345678");
    });

    it("a 503 on a cancel is outcome_unknown and the next step looks the original order up", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === RVSECNCL ? { status: 503, json: { rt_cd: "1", msg1: "busy" } } : undefined) });
      const a = await core.approvals.decide(idOf(await tool(core, "cancel", { order_no: "0000117057", order_org_no: "06010" })), "approve", "admin");
      expect(a).toMatchObject({ status: "failed", result: { cause: "outcome_unknown", http_status: 503 } });
      expect(to(core, RVSECNCL)).toHaveLength(1);
      expect((a.result!.next_steps as string[])[0]).toMatch(/^kis_order_status\(\{"account":"stock","order_no":"0000117057","start":"2023-11-15"\}\)/);
    });

    it("orderLookupHint is empty for other trading paths, so the core's default step is used", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      const hint = core.registry.get("kis")!.module.orderLookupHint!;
      expect(hint({ method: "POST", origin: "", path: "/uapi/overseas-stock/v1/trading/order", query: [], headers: {}, shown: {}, meta: { profile: "stock", day: "2023-11-15" }, body: "{}" })).toBe("");
    });
  });

  // A second paper account (KIS app keys are per account): a profile named paper_<x> or paper-<x> is of the paper family.
  describe("paper profile family", () => {
    const FAKE_PAPER_FO = { "kis.paper_fo.app_key": "PSfakePaperFoKey12345", "kis.paper_fo.app_secret": "fakePaperFoSecret12345", "kis.paper_fo.account_no": "60000000-03" };

    it("paper_fo orders and cancels on the paper host with the V tr_ids and its own keys, as writes without approval", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER_FO } });
      for (const [side, trId] of [["buy", "VTTC0012U"], ["sell", "VTTC0011U"]] as const) {
        expect(await tool(core, "order", { ...LIMIT, side }, "paper_fo"), side).toMatchObject({ ok: true, effect: "write" });
        const sent = to(core, ORDER_CASH).at(-1)!;
        expect([sent.url.host, sent.headers.tr_id, sent.headers.appkey]).toEqual([PAPER_HOST, trId, "PSfakePaperFoKey12345"]);
        expect(bodyOf(sent)).toMatchObject({ CANO: "60000000", ACNT_PRDT_CD: "03" });
      }
      expect(await tool(core, "cancel", { order_no: "0000117057", order_org_no: "06010" }, "paper_fo")).toMatchObject({ ok: true, effect: "write" });
      expect([to(core, RVSECNCL).at(-1)!.url.host, to(core, RVSECNCL).at(-1)!.headers.tr_id]).toEqual([PAPER_HOST, "VTTC0013U"]);
      expect(await tool(core, "order_status", {}, "paper_fo")).toMatchObject({ ok: true, effect: "read" });
      expect(to(core, CCLD).at(-1)!.headers.tr_id).toBe("VTTC0081R");
      // the token is issued on the paper host with paper_fo's key, under its own vault key
      expect(tokenCalls(core).map((r) => [r.url.host, JSON.parse(r.body!).appkey])).toEqual([[PAPER_HOST, "PSfakePaperFoKey12345"]]);
      expect(core.requests.every((r) => r.url.host === PAPER_HOST)).toBe(true);
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("a raw send for paper-2 (a - separator) is a write on the paper host", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, "kis.paper-2.app_key": "PSfakePaper2Key123456", "kis.paper-2.app_secret": "fakePaper2Secret123456", "kis.paper-2.account_no": "70000000-01" } });
      const env = await core.pipeline.call({ connector: "kis", method: "POST", path: ORDER_CASH, headers: { tr_id: "VTTC0012U" }, account: "paper-2", body: {} }, SEND);
      expect(env).toMatchObject({ ok: true, effect: "write" });
      expect(to(core, ORDER_CASH).at(-1)!.url.host).toBe(PAPER_HOST);
    });

    it("paper_fo never borrows the default (real) keys: without its own keys nothing is sent", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, "kis.paper_fo.account_no": "60000000-03" } });
      expect(await tool(core, "order", LIMIT, "paper_fo")).toMatchObject({ ok: false, cause: "not_configured", error: expect.stringContaining("paper_fo") });
      expect(core.requests).toHaveLength(0);
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("paperx is not of the paper family: a real-host profile whose order is a trade with the T tr_id", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, "kis.paperx.account_no": "80000000-01" } });
      const env = await tool(core, "order", LIMIT, "paperx");
      expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
      expect(to(core, ORDER_CASH)).toHaveLength(0);
    });

    it("paper profiles are paced at 1 call per 0.5 s (the official minimum interval); real profiles at 18/s", async () => {
      const clock = fakeClock();
      const core = await kis({ clock, secrets: { ...FAKE_KIS, ...FAKE_PAPER_FO } });
      // token issuance (ctx.fetch) and two quotes on paper_fo: three slots of the same limiter
      for (let i = 0; i < 2; i++) await core.pipeline.call({ ...quote, params: { ...quote.params, n: String(i) }, account: "paper_fo" }, GET);
      expect(tokenCalls(core)).toHaveLength(1);
      expect(clock.slept).toEqual([500, 500]);
      clock.slept.length = 0;
      for (let i = 0; i < 3; i++) await core.pipeline.call({ ...quote, params: { ...quote.params, r: String(i) } }, GET);
      expect(clock.slept).toEqual([56, 56, 56]);   // the real profile's token and quotes, 1/18 s apart (even pacing), not 0.5 s
    });
  });

  describe("EGW00201 (calls per second exceeded)", () => {
    const EGW = { status: 500, json: { rt_cd: "1", msg_cd: "EGW00201", msg1: "초당 거래건수를 초과하였습니다." } };

    it.each([500, 200])("a paper order refused with EGW00201 at HTTP %i is rate_limited with a lookup before sending again, sent once", async (status) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER }, respond: (r) => (r.url.pathname === ORDER_CASH ? { ...EGW, status } : undefined) });
      const env = await tool(core, "order", LIMIT, "paper");
      expect(env).toMatchObject({ ok: false, cause: "rate_limited", effect: "write", http_status: status });
      for (const k of ["retry_in_s", "rate_limited", "alternatives"]) expect(env).not.toHaveProperty(k);
      expect(env.error).toContain("EGW00201");
      const steps = env.next_steps as string[];
      expect(steps[0]).toMatch(/^It was refused at the rate limit and most likely not processed\. First: kis_order_status\(\{"account":"paper","symbol":"005930"/);
      expect(steps.join(" ")).not.toMatch(/call again/);
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("an approved live order answered with EGW00201 at HTTP 200 is outcome_unknown with the lookup first and no retry hint", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === ORDER_CASH ? { ...EGW, status: 200 } : undefined) });
      const id = idOf(await tool(core, "order", LIMIT));
      const a = await core.approvals.decide(id, "approve", "admin");
      expect(a.result).toMatchObject({ ok: false, cause: "outcome_unknown", http_status: 200 });
      for (const k of ["retry_in_s", "rate_limited", "alternatives"]) expect(a.result).not.toHaveProperty(k);
      const steps = a.result!.next_steps as string[];
      expect(steps[0]).toMatch(/^kis_order_status\(/);
      expect(steps.join(" ")).toContain(id);
      expect(steps.join(" ")).not.toMatch(/call again/);
      expect(String(a.result!.error)).toMatch(/may or may not have been placed/);
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("a read refused with EGW00201 is retried after a wait; a lasting one ends rate_limited", async () => {
      let n = 0;
      const once = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH && n++ === 0 ? EGW : undefined) });
      expect(await once.pipeline.call(quote, GET)).toMatchObject({ ok: true });
      expect(to(once, QUOTE_PATH)).toHaveLength(2);
      const always = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? EGW : undefined) });
      expect(await always.pipeline.call(quote, GET)).toMatchObject({ ok: false, cause: "rate_limited", retry_in_s: 1 });
    });

    it("an approved live order answered with EGW00201 as HTTP 500 stays outcome_unknown, with no retry hint", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === ORDER_CASH ? EGW : undefined) });
      const a = await core.approvals.decide(idOf(await tool(core, "order", LIMIT)), "approve", "admin");
      expect(a.result).toMatchObject({ ok: false, cause: "outcome_unknown" });
      expect(a.result).not.toHaveProperty("retry_in_s");
      expect(a.result).not.toHaveProperty("rate_limited");
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("other KIS errors stay upstream_error", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER }, respond: (r) => (r.url.pathname === ORDER_CASH ? { status: 200, json: { rt_cd: "1", msg_cd: "APBK0013", msg1: "주문 가능 수량 초과" } } : undefined) });
      expect(await tool(core, "order", LIMIT, "paper")).toMatchObject({ ok: false, cause: "upstream_error" });
    });
  });

  describe("kis_balance on paper", () => {
    const FAKE_PAPER_FO = { "kis.paper_fo.app_key": "PSfakePaperFoKey12345", "kis.paper_fo.app_secret": "fakePaperFoSecret12345", "kis.paper_fo.account_no": "60000000-03" };
    const PAPER_KINDS: Array<[string, string, string]> = [
      ["domestic_stock", "/uapi/domestic-stock/v1/trading/inquire-balance", "VTTC8434R"],
      ["overseas_stock", "/uapi/overseas-stock/v1/trading/inquire-balance", "VTTS3012R"],
      ["overseas_stock_present", "/uapi/overseas-stock/v1/trading/inquire-present-balance", "VTRP6504R"],
      ["domestic_futures", "/uapi/domestic-futureoption/v1/trading/inquire-balance", "VTFO6118R"],
    ];
    const REAL_ONLY = ["overseas_futures_positions", "overseas_futures_deposit", "account_assets", "pension_balance", "pension_present", "pension_deposit"];

    it.each(["paper", "paper_fo"])("the four paper kinds use their V tr_ids on the paper host (account %s)", async (account) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER, ...FAKE_PAPER_FO } });
      for (const [kind, path, trId] of PAPER_KINDS) {
        expect(await tool(core, "balance", { kind }, account), kind).toMatchObject({ ok: true, effect: "read" });
        const sent = to(core, path).at(-1)!;
        expect([sent.url.host, sent.headers.tr_id], kind).toEqual([PAPER_HOST, trId]);
      }
    });

    it("the real host keeps the real tr_ids", async () => {
      const core = await kis({ secrets: FAKE_KIS });
      await tool(core, "balance", { kind: "domestic_futures" });
      expect(to(core, "/uapi/domestic-futureoption/v1/trading/inquire-balance").at(-1)!.headers.tr_id).toBe("CTFO6118R");
    });

    it.each(REAL_ONLY)("kind %s has no paper version: refused on paper and paper_fo before any request, naming the kinds that work", async (kind) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER, ...FAKE_PAPER_FO } });
      for (const account of ["paper", "paper_fo"]) {
        const env = await tool(core, "balance", { kind }, account);
        expect(env, account).toMatchObject({ ok: false, cause: "bad_request" });
        expect(String(env.error)).toContain(kind);
        expect(String(env.error)).toContain("on paper these kinds work: domestic_stock, overseas_stock, domestic_futures, overseas_stock_present");
      }
      expect(core.requests).toHaveLength(0);
    });

    it("tr_cont N is sent with the caller's CTX_AREA_* values to continue a long list", async () => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER } });
      await tool(core, "balance", { kind: "domestic_stock", tr_cont: "N", params: { CTX_AREA_FK100: "fk", CTX_AREA_NK100: "nk" } }, "paper");
      const sent = to(core, "/uapi/domestic-stock/v1/trading/inquire-balance").at(-1)!;
      expect([sent.headers.tr_cont, sent.url.searchParams.get("CTX_AREA_FK100"), sent.url.searchParams.get("CTX_AREA_NK100")]).toEqual(["N", "fk", "nk"]);
      expect(await tool(core, "balance", { tr_cont: "M" }, "paper")).toMatchObject({ ok: false, cause: "bad_request" });
    });
  });

  describe("KIS error codes", () => {
    const answer = (msg_cd: string, status = 200) => ({ status, json: { rt_cd: "1", msg_cd, msg1: "msg" } });

    it.each(["EGW00301", "EGW00302"])("%s on a paper order is outcome_unknown with the kis_order_status lookup, sent once", async (code) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER }, respond: (r) => (r.url.pathname === ORDER_CASH ? answer(code) : undefined) });
      const env = await tool(core, "order", LIMIT, "paper");
      expect(env).toMatchObject({ ok: false, cause: "outcome_unknown", effect: "write" });
      const steps = (env.next_steps as string[]).join(" ");
      expect(steps).toMatch(/kis_order_status\(\{"account":"paper","symbol":"005930"/);
      expect(steps).toContain("Do not send it again before checking");
      expect(env).not.toHaveProperty("retry_in_s");
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("EGW00301 on an approved live order (HTTP 200) is outcome_unknown with the approval id, sent once", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === ORDER_CASH ? answer("EGW00301") : undefined) });
      const id = idOf(await tool(core, "order", LIMIT));
      const a = await core.approvals.decide(id, "approve", "admin");
      expect(a.result).toMatchObject({ ok: false, cause: "outcome_unknown" });
      const steps = (a.result!.next_steps as string[]).join(" ");
      expect(steps).toMatch(/^kis_order_status/);
      expect(steps).toContain(id);
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("EGW00301 on a read stays upstream_error and its 5xx is retried (a read changed nothing); sure causes are not", async () => {
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? answer("EGW00301", 500) : undefined) });
      expect(await core.pipeline.call(quote, GET)).toMatchObject({ ok: false, cause: "upstream_error" });
      expect(to(core, QUOTE_PATH)).toHaveLength(3);
      for (const [code, cause] of [["EGW00103", "not_configured"], ["EGW00213", "bad_request"]] as const) {
        const c2 = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? answer(code, 500) : undefined) });
        expect(await c2.pipeline.call(quote, GET), code).toMatchObject({ ok: false, cause });
        expect(to(c2, QUOTE_PATH), code).toHaveLength(1);
      }
      const limited = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? answer("EGW00201", 500) : undefined) });
      expect(await limited.pipeline.call(quote, GET)).toMatchObject({ cause: "rate_limited" });
      expect(to(limited, QUOTE_PATH)).toHaveLength(3);
      const unknown = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? answer("EGW00002", 500) : undefined) });
      expect(await unknown.pipeline.call(quote, GET)).toMatchObject({ cause: "upstream_error" });
      expect(to(unknown, QUOTE_PATH)).toHaveLength(3);
    });

    it("a definition that maps another profile to the paper host gets the paper host and V tr_ids (decided by host, not name)", async () => {
      const override = readFileSync(join(REPO_CONNECTORS, "kis", "connector.yaml"), "utf8").replace("  paper: { host: paper }\n", "  paper: { host: paper }\n  sim: { host: paper }\n");
      expect(override).toContain("sim: { host: paper }");
      const core = await kis({ user: { "kis.yaml": override }, secrets: { ...FAKE_KIS, "kis.sim.app_key": "PSfakeSimKey1234567", "kis.sim.app_secret": "fakeSimSecret1234567", "kis.sim.account_no": "90000000-01" } });
      expect(core.registry.get("kis")!.builtin).toBe(false);
      expect(await tool(core, "order", LIMIT, "sim")).toMatchObject({ ok: true, effect: "write" });
      const sent = to(core, ORDER_CASH).at(-1)!;
      expect([sent.url.host, sent.headers.tr_id, sent.headers.appkey]).toEqual([PAPER_HOST, "VTTC0012U", "PSfakeSimKey1234567"]);
      expect(await tool(core, "balance", { kind: "domestic_stock" }, "sim")).toMatchObject({ ok: true });
      expect(to(core, "/uapi/domestic-stock/v1/trading/inquire-balance").at(-1)!.headers.tr_id).toBe("VTTC8434R");
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("EGW00122 (token not found) drops the token and issues a new one", async () => {
      let n = 0;
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? (++n === 1 ? answer("EGW00122") : { status: 200, json: { rt_cd: "0", output: {} } }) : undefined) });
      expect(await core.pipeline.call(quote, GET)).toMatchObject({ ok: true });
      expect(tokenCalls(core)).toHaveLength(2);
    });

    it.each(["EGW00103", "EGW00105", "EGW00304", "EGW00102", "EGW00104"])("%s is not_configured with a step to re-register that profile's keys", async (code) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER }, respond: (r) => (r.url.pathname === QUOTE_PATH ? answer(code) : undefined) });
      const env = await core.pipeline.call({ ...quote, account: "paper" }, GET);
      expect(env).toMatchObject({ ok: false, cause: "not_configured", next_steps: [expect.stringContaining('secret_request("kis", account="paper")')] });
      const dflt = await core.pipeline.call({ ...quote, params: { ...quote.params, x: "1" } }, GET);
      expect(dflt).toMatchObject({ cause: "not_configured", next_steps: [expect.stringContaining('secret_request("kis") re-registers')] });
    });

    it("an invalid app key at token issuance (error_code EGW00103) is not_configured with the re-register step", async () => {
      const core = await kis({
        secrets: { ...FAKE_KIS, ...FAKE_PAPER },
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? { status: 403, json: { error_code: "EGW00103", error_description: "유효하지 않은 AppKey입니다." } } : undefined),
      });
      const env = await core.pipeline.call({ ...quote, account: "paper" }, GET);
      expect(env).toMatchObject({ ok: false, cause: "not_configured", next_steps: [expect.stringContaining('account="paper"')] });
      expect(env.error).toContain("EGW00103");
      expect(to(core, QUOTE_PATH)).toHaveLength(0);
    });

    it.each(["EGW00213", "EGW00208", "EGW00210", "OPSQ9999", "EGW00101"])("%s is bad_request", async (code) => {
      const core = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER }, respond: (r) => (r.url.pathname === ORDER_CASH ? answer(code) : undefined) });
      expect(await tool(core, "order", LIMIT, "paper")).toMatchObject({ ok: false, cause: "bad_request" });
      expect(to(core, ORDER_CASH)).toHaveLength(1);
    });

    it("EGW00201 answered with HTTP 200: a read is sent once more after the wait and a limiter slot; a write never", async () => {
      const clock = fakeClock();
      let n = 0;
      const once = await kis({ clock, secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH && n++ === 0 ? answer("EGW00201") : undefined) });
      expect(await once.pipeline.call(quote, GET)).toMatchObject({ ok: true });
      expect(to(once, QUOTE_PATH)).toHaveLength(2);
      expect(clock.slept).toContain(1000);
      const always = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === QUOTE_PATH ? answer("EGW00201") : undefined) });
      expect(await always.pipeline.call(quote, GET)).toMatchObject({ ok: false, cause: "rate_limited", retry_in_s: 1 });
      expect(to(always, QUOTE_PATH)).toHaveLength(2);
      const write = await kis({ secrets: { ...FAKE_KIS, ...FAKE_PAPER }, respond: (r) => (r.url.pathname === ORDER_CASH ? answer("EGW00201") : undefined) });
      expect(await tool(write, "order", LIMIT, "paper")).toMatchObject({ ok: false, cause: "rate_limited" });
      expect(to(write, ORDER_CASH)).toHaveLength(1);
    });

    it("real-host profiles that use the default key share one limiter (KIS counts per app key)", async () => {
      const clock = fakeClock();
      const core = await kis({ clock, secrets: FAKE_KIS, config: "limits:\n  kis: \"1/s\"\n" });
      await core.pipeline.call({ ...quote, params: { ...quote.params, a: "1" } }, GET);    // token + quote: one wait
      clock.slept.length = 0;
      await core.pipeline.call({ connector: "kis", method: "GET", path: balance, headers: { tr_id: "TTTC8434R" }, account: "stock" }, GET);
      expect(clock.slept).toEqual([1000]);    // "stock" borrows the default key, so it waits on the default's limiter
    });
  });
});
