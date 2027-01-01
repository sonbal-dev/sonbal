import { beforeEach, describe, expect, it } from "vitest";
import { forgetDividends } from "../../connectors/kis/dividends.js";
import { nearestFuture, resetKisTokens } from "../../connectors/kis/index.js";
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

  it("a read without a tr_id gets the one KIS lists for its path; the paper profile gets paper trading's", async () => {
    const core = await kis({ secrets: { ...FAKE_KIS, "kis.paper.app_key": FAKE.KIS_APP_KEY, "kis.paper.app_secret": FAKE.KIS_APP_SECRET, "kis.paper.account_no": "50000001-01" } });
    const shown = async (path: string, account?: string): Promise<unknown> => (await core.pipeline.call({ connector: "kis", method: "GET", path, ...(account ? { account } : {}) }, GET)).params;
    expect(await shown(price)).toMatchObject({ tr_id: "FHKST01010100" });
    expect(await shown(balance, "stock")).toMatchObject({ tr_id: "TTTC8434R" });
    expect(await shown(balance, "paper")).toMatchObject({ tr_id: "VTTC8434R" });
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
    expect(await core.pipeline.call({ connector: "kis", method: "GET", path: "/uapi/domestic-stock/v1/quotations/no-such-read" }, GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("tr_id") });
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
      expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("check the code format, e.g. A01") });
      expect(String(env.error)).toContain("101W12");
      expect((env.next_steps as string[]).join(" ")).toContain('symbol: "KOSPI200"');
    });

    it("the nearest contract of an index future, by the index's name", () => {
      const at = (day: string, time = "10:00") => Date.parse(`${day}T${time}:00+09:00`);
      expect(nearestFuture("KOSPI200", at("2026-12-25"))).toEqual(["A01703", "A01706"]);
      expect(nearestFuture("코스피200", at("2026-12-10"))).toEqual(["A01612", "A01703"]);            // the last trading day, a second Thursday
      expect(nearestFuture("kospi 200", at("2026-12-10", "15:20"))).toEqual(["A01703", "A01706"]);   // trading in it is over
      expect(nearestFuture("KOSDAQ150", at("2027-01-04"))).toEqual(["A06703", "A06706"]);
      expect(nearestFuture("MINI KOSPI200", at("2026-12-25"))).toEqual(["A05701", "A05702"]);        // one a month
      expect(nearestFuture("A01703", at("2026-12-25"))).toBeUndefined();
    });

    it("an index's name takes the nearest contract that answers, and the night market its own", async () => {
      const core = await kis({
        secrets: FAKE_KIS, clock: fakeClock(Date.UTC(2026, 11, 25, 7)),
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: r.url.searchParams.get("FID_INPUT_ISCD") === "A01703" ? {} : { futs_prpr: "795.00" } } }),
      });
      const env = await run(core, "quote", { symbol: "KOSPI200", market: "domestic_futures_night" });
      expect(env).toMatchObject({ ok: true, data: { output1: { futs_prpr: "795.00" } } });
      expect(env.note).toContain("A01706 is the nearest contract of KOSPI200");
      expect(last(core).url.searchParams.get("FID_COND_MRKT_DIV_CODE")).toBe("CM");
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
    it("kis_short_sale gives a stock's short selling by day, and says when a code has none", async () => {
      const day = { stck_bsop_date: "20231114", stck_clpr: "183900", acml_vol: "12222643", ssts_cntg_qty: "91112", ssts_vol_rlim: "0.75", ssts_tr_pbmn: "16745454000", ssts_tr_pbmn_rlim: "0.75" };
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: {}, output2: r.url.searchParams.get("FID_INPUT_ISCD") === "005930" ? [day] : [{}, {}] } }) });
      const env = await run(core, "short_sale", { symbol: "005930" });
      expect(last(core).url.pathname).toBe("/uapi/domestic-stock/v1/quotations/daily-short-sale");
      expect(last(core).headers.tr_id).toBe("FHPST04830000");
      expect(q(core)).toMatchObject({ FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_DATE_1: "20231016", FID_INPUT_DATE_2: "20231115" });
      expect(env.data).toEqual([{ date: "2023-11-14", close: 183900, volume: 12222643, short_volume: 91112, short_pct: 0.75, short_value: 16745454000, short_value_pct: 0.75 }]);
      expect(env.note).toBeUndefined();
      const none = await run(core, "short_sale", { symbol: "999999", start: "2023-11-01" });
      expect(none).toMatchObject({ ok: true, data: [], note: expect.stringContaining("check the code") });
      expect(await run(core, "short_sale", { symbol: "삼성전자" })).toMatchObject({ ok: false, cause: "bad_request" });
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
    it("kis_screen reads the larger ordinary stocks itself, keeps those that fit and says what it left out", async () => {
      const quotes: Record<string, object> = { "000010": { per: "4.50", pbr: "0.4" }, "000020": { per: "2.10", pbr: "1.4" }, "000030": { per: "-3.00", pbr: "0.2" }, "000040": { per: "0.00", pbr: "0.0" }, "000050": { per: "9.00", pbr: "0.9" } };
      const seen: string[] = [];
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => {
        if (r.url.pathname === "/oauth2/tokenP") return undefined;
        const code = r.url.searchParams.get("FID_INPUT_ISCD")!;
        seen.push(code);
        return { status: 200, json: quotes[code] ? { rt_cd: "0", output: { ...quotes[code], eps: "10", bps: "20", stck_prpr: "100", hts_avls: "20000", bstp_kor_isnm: "화학" } } : { rt_cd: "1", msg_cd: "X", msg1: "no" } };
      } });
      const item = (srtnCd: string, eok: number, mrktCtg = "KOSPI") => ({ srtnCd, itmsNm: `n${srtnCd}`, mrktCtg, mrktTotAmt: String(eok * 1e8) });
      const list = [...Object.keys(quotes).map((c) => item(c, 20000)), item("000060", 15000), item("000025", 30000), item("000070", 500), item("000080", 90000, "KOSDAQ")];
      const ctx = { ...core.pipeline.context("kis", undefined, GET), use: async () => ({ ok: true, source: "data.go.kr", data: { response: { body: { items: { item: list } } } } }) };
      const go = (args: object) => core.registry.get("kis")!.module.tools!.screen!.handler(args as never, ctx as never);
      const env = await go({ per_max: 5 });
      expect(seen.sort()).toEqual(["000010", "000020", "000030", "000040", "000050", "000060"]);   // no preferred, small or KOSDAQ stock
      expect((env.data as { code: string; per: number }[]).map((r) => [r.code, r.per])).toEqual([["000020", 2.1], ["000010", 4.5]]);
      expect(env.note).toContain("2 of the 5");
      expect(env.note).toContain("1 with a loss and 1 without a PER");
      expect(env.note).toContain("1 could NOT be read, say so: n000060");
      expect(((await go({ pbr_max: 0.5, sort: "pbr", limit: 1 })).data as { code: string }[]).map((r) => r.code)).toEqual(["000030"]);
      expect(await go({})).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("per_max") });
    });
    it("kis_dividend_yield adds up a year of payments over the last close, page by page, and leaves out a stock that was split", async () => {
      forgetDividends();
      const asked: string[] = [];
      const pay = (sht_cd: string, record_date: string, won: string) => ({ sht_cd, record_date, divi_kind: "결산", per_sto_divi_amt: won });
      const core = await kis({ secrets: FAKE_KIS, clock: fakeClock(Date.UTC(2026, 11, 25, 3)), respond: (r) => {
        if (r.url.pathname === "/oauth2/tokenP") return undefined;
        const q = r.url.searchParams, from = q.get("F_DT")!, cts = q.get("CTS")!;
        asked.push(`${from}-${q.get("T_DT")}${cts && ` after ${cts}`}`);
        if (from !== "20261219") return { status: 200, headers: { tr_cont: "E" }, json: { rt_cd: "0", output1: [] } };
        return cts === "" ? { status: 200, headers: { tr_cont: "F" }, json: { rt_cd: "0", output1: [pay("000010", "20261220", "30"), pay("000020", "20261221", "0")] } }
          : { status: 200, headers: { tr_cont: "E" }, json: { rt_cd: "0", output1: [pay("000010", "20261222", "20"), pay("000030", "20261222", "900"), pay("000015", "20261222", "10"), pay("069500", "20261222", "99")] } };
      } });
      const item = (srtnCd: string, shares: number) => ({ srtnCd, itmsNm: `n${srtnCd}`, mrktCtg: "KOSPI", clpr: "1000", lstgStCnt: String(shares), mrktTotAmt: "1000000000000" });
      const ctx = { ...core.pipeline.context("kis", undefined, GET), use: async (_t: string, a: { date: string }) => ({ ok: true, source: "data.go.kr", data: { response: { body: { items: { item: ["000010", "000020", "000030", "000015"].map((c) => item(c, c === "000030" && a.date > "20260601" ? 500 : 100)) } } } } }) };
      const go = (args: object) => core.registry.get("kis")!.module.tools!.dividend_yield!.handler(args as never, ctx as never);
      const env = await go({});
      expect(env.data).toEqual([
        expect.objectContaining({ rank: 1, code: "000010", yield_pct: 5, dividends_per_share: 50, paid: "2026-12-20 결산 30, 2026-12-22 결산 20" }),
        expect.objectContaining({ rank: 2, code: "000015", preferred: true, yield_pct: 1 }),
      ]);
      expect(env.note).toContain("not comparable: n000030");
      expect(asked.filter((x) => x.includes("after"))).toEqual(["20261219-20261225 after 20261221000020"]);
      expect(asked.map((x) => x.slice(0, 8)).sort()[0]).toBe("20251226");
      const calls = asked.length;
      expect((await go({ preferred: false })).data).toHaveLength(1);
      expect(asked).toHaveLength(calls);   // a year's payments are read once
      forgetDividends();
    });
    it("kis_dividend_yield does not add up a year whose pages do not end", async () => {
      forgetDividends();
      let n = 0;
      const core = await kis({ secrets: FAKE_KIS, clock: fakeClock(Date.UTC(2026, 11, 25, 3)), respond: (r) => {
        if (r.url.pathname === "/oauth2/tokenP") return undefined;
        const endless = r.url.searchParams.get("F_DT") === "20261219";
        return { status: 200, headers: { tr_cont: endless ? "M" : "E" }, json: { rt_cd: "0", output1: endless ? [{ sht_cd: String(++n).padStart(6, "0"), record_date: "20261220", divi_kind: "결산", per_sto_divi_amt: "1" }] : [] } };
      } });
      const ctx = { ...core.pipeline.context("kis", undefined, GET), get: async (_c: string, _p: string, o: { params: Record<string, string> }) => {
        const endless = o.params.F_DT === "20261219";
        return { ok: true, upstream: { tr_cont: endless ? "M" : "E" }, data: { output1: endless ? [{ sht_cd: String(++n).padStart(6, "0"), record_date: "20261220", divi_kind: "결산", per_sto_divi_amt: "1" }] : [] } };
      }, use: async () => ({ ok: true, source: "data.go.kr", data: { response: { body: { items: { item: [{ srtnCd: "000010", itmsNm: "a", mrktCtg: "KOSPI", clpr: "1000", lstgStCnt: "1", mrktTotAmt: "1000000000000" }] } } } } }) };
      expect(await core.registry.get("kis")!.module.tools!.dividend_yield!.handler({} as never, ctx as never)).toMatchObject({ ok: false, cause: "upstream_error", error: expect.stringContaining("did not end") });
      forgetDividends();
    });
    it("kis_dividends gives one stock's payments, and says of an amount of 0 that it is not decided yet", async () => {
      let asked: URLSearchParams | undefined;
      const row = (record_date: string, won: string, paid: string) => ({ record_date, sht_cd: "005930", isin_name: "삼성전자", divi_kind: "분기", per_sto_divi_amt: won, stk_divi_rate: "0.00", divi_pay_dt: paid, stk_kind: "보통" });
      const core = await kis({ secrets: FAKE_KIS, clock: fakeClock(Date.UTC(2026, 11, 26, 3)), respond: (r) => {
        if (r.url.pathname === "/oauth2/tokenP") return undefined;
        asked = r.url.searchParams;
        return { status: 200, json: { rt_cd: "0", output1: asked.get("SHT_CD") === "005930" ? [row("20261231", "0", ""), row("20260930", "4601", "2026/11/27"), row("20260630", "374", "2026/08/28"), row("20251231", "566", "2026/04/17"), row("20250930", "370", "2025/11/19")] : [] } };
      } });
      const env = await run(core, "dividends", { symbol: "005930" });
      expect(Object.fromEntries(asked!)).toMatchObject({ F_DT: "20250101", T_DT: "20261231", SHT_CD: "005930" });
      expect(env.data).toEqual([
        { record_date: "2026-12-31", name: "삼성전자", kind: "분기", won_per_share: null, paid_on: null },
        { record_date: "2026-09-30", name: "삼성전자", kind: "분기", won_per_share: 4601, paid_on: "2026-11-27" },
        expect.objectContaining({ won_per_share: 374 }), expect.objectContaining({ won_per_share: 566 }), expect.objectContaining({ won_per_share: 370 }),
      ]);
      expect(env.note).toMatch(/not decided/);
      // A special dividend twelve times the usual one was left out of the sum as an error, and the yield told as 0.7% instead of 3.2%.
      expect(env.note).toContain("record date in the 12 months to 2026-12-26: 5,541 won a share (566 + 374 + 4,601)");
      expect((await run(core, "dividends", { symbol: "005930", start: "2026-06-01" })).note).not.toContain("12 months");
      expect(await run(core, "dividends", { symbol: "000001", start: "2024-01-01" })).toMatchObject({ ok: true, data: [], note: expect.stringContaining("no dividend") });
      expect(asked!.get("F_DT")).toBe("20240101");
    });
    it("kis_ranking by short_sale is one day's short selling, with its day and the amounts in words", async () => {
      let asked: URLSearchParams | undefined;
      const row = (code: string, name: string, qty: string, won: string, day: string) => ({ mksc_shrn_iscd: code, hts_kor_isnm: name, stck_prpr: "3860", prdy_ctrt: "-1.66", acml_vol: "5009478", ssts_cntg_qty: qty, ssts_vol_rlim: "7.54", ssts_tr_pbmn: won, stnd_date1: day, stnd_date2: day });
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => {
        if (r.url.pathname === "/oauth2/tokenP") return undefined;
        asked = r.url.searchParams;
        return { status: 200, json: { rt_cd: "0", output: [row("034020", "나", "206028", "11328283650", "20261224"), row("018880", "가", "377839", "1467681112", "0")] } };
      } });
      const env = await run(core, "ranking", { by: "short_sale", market: "kospi", limit: 2 });
      expect(Object.fromEntries(asked!)).toMatchObject({ fid_input_iscd: "0001", fid_input_cnt_1: "0", fid_period_div_code: "D" });   // 1 is two days added up
      expect(env.data).toEqual([
        { rank: 1, code: "018880", name: "가", short_volume: 377839, short_pct: 7.54, short_value: 1467681112, short_value_read: "14억 6,768만원", price: 3860, change_pct: -1.66, volume: 5009478 },
        expect.objectContaining({ rank: 2, code: "034020", short_value_read: "113억 2,828만원" }),
      ]);
      expect(env.note).toContain("2026-12-24");
    });
    it("kis_ranking before the first trade: no order by figures that are all zero, and no zeros beside the largest companies", async () => {
      const zero = { mksc_shrn_iscd: "000020", data_rank: "1", hts_kor_isnm: "가", stck_prpr: "5270", prdy_ctrt: "0.00", acml_vol: "0", stck_avls: "1472", acml_tr_pbmn: "0" };
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output: [zero, zero] } }) });
      expect(await run(core, "ranking", { by: "traded_value" })).toMatchObject({ ok: true, data: [], note: expect.stringContaining("datagokr_stock_price") });
      const cap = await run(core, "ranking", {});
      expect((cap.data as object[])[0]).toEqual({ rank: 1, code: "000020", name: "가", price: 5270, market_cap_eok: 1472, market_cap_eok_read: "1,472억원" });
      expect(cap.note).toContain("last close");
    });
    it("kis_daily says when a period came back cut, and what gives all of it", async () => {
      const days = Array.from({ length: 100 }, (_, i) => ({ stck_bsop_date: new Date(Date.UTC(2023, 10, 14 - i)).toISOString().slice(0, 10).replaceAll("-", "") }));
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output2: days } }) });
      const cut = await run(core, "daily", { symbol: "005930", start: "2023-01-02" });
      expect(cut.note).toContain("back to 20230807");
      expect(cut.note).toContain('equity_ohlcv({"symbol": "005930", "start": "2023-01-02"})');
      expect((await run(core, "daily", { symbol: "0001", market: "domestic_index", start: "2023-01-02" })).note).toContain('"KOSPI"');
      expect((await run(core, "daily", { symbol: "005930", start: "2023-08-05" })).note).toBeUndefined();
      expect((await run(core, "daily", { symbol: "005930" })).note).toBeUndefined();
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
      // One week earlier: KIS leaves out the week in which the first day falls.
      expect(q(core)).toMatchObject({ FID_INPUT_DATE_1: "20221226", FID_INPUT_DATE_2: "20230630", FID_PERIOD_DIV_CODE: "W", FID_ORG_ADJ_PRC: "1" });
      expect(env).toMatchObject({ frequency: "weekly", adjusted: false });
    });

    it("abroad a fall is negative: KIS sends diff without its sign", async () => {
      const row = { xymd: "20261231", clos: "134.8500", sign: "5", diff: "1.8200", rate: "-1.33" };
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname.includes("/overseas-price/") ? { status: 200, json: { rt_cd: "0", output: { last: "134.8500", sign: "5", diff: "1.8200", rate: "-1.33" }, output2: [row, { ...row, sign: "2", rate: " 1.33" }] } } : undefined) });
      expect((await run(core, "quote", { symbol: "NVDA", market: "overseas_stock", exchange: "NAS" })).data).toMatchObject({ output: { diff: "-1.8200" } });
      expect((await run(core, "daily", { symbol: "NVDA", market: "overseas_stock", exchange: "NAS", end: "2026-12-31" })).data).toMatchObject({ output2: [{ diff: "-1.8200" }, { diff: "1.8200" }] });
    });

    it("kis_daily begins with the week, month or year of the start", async () => {
      const days = async (period: string, start: string, from: string[]) => {
        const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname.endsWith("/inquire-daily-itemchartprice") ? { status: 200, json: { rt_cd: "0", output1: {}, output2: from.map((d) => ({ stck_bsop_date: d, stck_clpr: "1" })) } } : undefined) });
        return ((await run(core, "daily", { symbol: "005930", start, end: "2023-06-30", period })).data as { output2: { stck_bsop_date: string }[] }).output2.map((r) => r.stck_bsop_date);
      };
      expect(await days("M", "2023-05-10", ["20230630", "20230531", "20230428"])).toEqual(["20230630", "20230531"]);
      expect(await days("W", "2023-06-14", ["20230619", "20230612", "20230605"])).toEqual(["20230619", "20230612"]);
      expect(await days("Y", "2022-03-01", ["20230630", "20221229", "20211230"])).toEqual(["20230630", "20221229"]);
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

    it("kis_daily overseas keeps to start: KIS takes none and always sends 100 bars", async () => {
      const bars = ["20260320", "20260302", "20260227"].map((xymd) => ({ xymd, clos: "1" }));
      const core = await kis({ secrets: FAKE_KIS, respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: {}, output2: bars } }) });
      const env = await run(core, "daily", { symbol: "AAPL", market: "overseas_stock", start: "2026-03-02", end: "2026-03-20" });
      expect((env.data as { output2: Array<{ xymd: string }> }).output2.map((r) => r.xymd)).toEqual(["20260320", "20260302"]);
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

    it("says that an ETF's holdings are the 30 largest of more", async () => {
      const path = "/uapi/etfetn/v1/quotations/inquire-component-stock-price";
      const core = await kis({
        secrets: FAKE_KIS,
        respond: (r) => (r.url.pathname === "/oauth2/tokenP" ? undefined : { status: 200, json: { rt_cd: "0", output1: { etf_cnfg_issu_cnt: r.url.searchParams.get("FID_INPUT_ISCD") === "069500" ? "201" : "2" }, output2: [{ hts_kor_isnm: "A" }, { hts_kor_isnm: "B" }] } }),
      });
      const ask = (code: string) => core.pipeline.call({ connector: "kis", method: "GET", path, params: { FID_INPUT_ISCD: code } }, GET);
      expect((await ask("069500")).upstream).toMatchObject({ rows_missing: expect.stringMatching(/2 of the ETF's 201 holdings/) });
      expect(JSON.stringify(await ask("000001"))).not.toContain("rows_missing");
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
