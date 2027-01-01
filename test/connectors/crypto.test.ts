import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, testCore, type TestCoreOptions } from "../helpers/test-core.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";

const crypto = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...o });
type TestCore = Awaited<ReturnType<typeof crypto>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = async (core: TestCore, args: Record<string, unknown> = {}): Promise<any> =>
  core.registry.get("crypto")!.module.tools!.funding_compare!.handler(args, core.pipeline.context("crypto", undefined, GET));

const NEXT = Date.UTC(2026, 10, 18, 16, 0, 0);
const HYPE = [
  { universe: [{ name: "ETH" }, { name: "BTC" }] },
  [{ funding: "0.5", markPx: "1", openInterest: "1" }, { funding: "0.0000125", markPx: "60001.5", openInterest: "321.5" }],
];
const FAKE: Record<string, FakeReply> = {
  "fapi.binance.com/fapi/v1/premiumIndex": { status: 200, json: { symbol: "BTCUSDT", markPrice: "60000.10", lastFundingRate: "0.0001", nextFundingTime: NEXT } },
  "fapi.binance.com/fapi/v1/fundingInfo": { status: 200, json: [{ symbol: "ETHUSDT", fundingIntervalHours: 4 }, { symbol: "BTCUSDT", fundingIntervalHours: 8 }] },
  "api.bybit.com/v5/market/tickers": { status: 200, json: { retCode: 0, result: { list: [{ symbol: "BTCUSDT", fundingRate: "0.00005", markPrice: "60002", nextFundingTime: String(NEXT), openInterest: "777", singleOpenInterest: "388.5" }] } } },
  "api.bybit.com/v5/market/instruments-info": { status: 200, json: { retCode: 0, result: { list: [{ symbol: "BTCUSDT", fundingInterval: 240 }] } } },
  "www.okx.com/api/v5/public/funding-rate": { status: 200, json: { code: "0", data: [{ instId: "BTC-USDT-SWAP", fundingRate: "0.0002", fundingTime: String(NEXT), nextFundingTime: String(NEXT + 8 * 3_600_000) }] } },
  "api.gateio.ws/api/v4/futures/usdt/contracts/BTC_USDT": { status: 200, json: { name: "BTC_USDT", funding_rate: "0.0000205", funding_interval: 14400, funding_next_apply: NEXT / 1000, mark_price: "60003" } },
  "api.hyperliquid.xyz/info": { status: 200, json: HYPE },
};
const respondWith = (over: Record<string, FakeReply> = {}) => (r: Recorded): FakeReply | undefined =>
  ({ ...FAKE, ...over })[`${r.url.hostname}${r.url.pathname}`];

describe("crypto_funding_compare", () => {
  it("finds a coin that a venue lists by the thousand, and gives its price for one coin", async () => {
    const none = { status: 400, json: { code: -1121, msg: "Invalid symbol." } }, core = await crypto({
      respond: (r) => {
        const u = new URL(r.url), symbol = u.searchParams.get("symbol"), linear = (list: unknown[]): FakeReply => ({ status: 200, json: { retCode: 0, result: { list } } });
        if (u.pathname === "/fapi/v1/premiumIndex") {
          const row = { symbol: "1000PEPEUSDT", markPrice: "0.00375", lastFundingRate: "-0.0002", nextFundingTime: NEXT };
          return symbol === null ? { status: 200, json: [{ symbol: "BTCUSDT" }, row] } : symbol === "1000PEPEUSDT" ? { status: 200, json: row } : none;
        }
        if (u.pathname === "/fapi/v1/fundingInfo") return { status: 200, json: [{ symbol: "1000PEPEUSDT", fundingIntervalHours: 4 }] };
        if (u.pathname === "/v5/market/instruments-info") return linear([{ symbol, fundingInterval: 480 }]);
        if (u.pathname === "/v5/market/tickers") {
          const row = { symbol: "PEPE1000USDT", fundingRate: "0.0001", markPrice: "0.0038", nextFundingTime: String(NEXT), singleOpenInterest: "2000" };
          return symbol === null ? linear([{ symbol: "1000PEPEPERP" }, row]) : symbol === "PEPE1000USDT" ? linear([row]) : { status: 200, json: { retCode: 10001, retMsg: "params error: symbol invalid", result: {} } };
        }
        if (u.pathname === "/info") return { status: 200, json: [{ universe: [{ name: "BTC" }, { name: "kPEPE" }] }, [{ funding: "0", markPx: "1" }, { funding: "0.00001", markPx: "0.00374", openInterest: "50" }]] };
        return { status: 404, json: {} };
      },
    });
    for (const base of ["pepe", "1000PEPE", "kPEPE"]) {
      const by = Object.fromEntries((await run(core, { base })).data.map((r: { exchange: string }) => [r.exchange, r]));
      expect(by.binance).toMatchObject({ ok: true, symbol: "1000PEPEUSDT", interval_hours: 4, mark_price: 0.00000375, contract_note: expect.stringContaining("1,000 coins") });
      expect(by.bybit).toMatchObject({ ok: true, symbol: "PEPE1000USDT", mark_price: 0.0000038, open_interest: "2000000" });
      expect(by.hyperliquid).toMatchObject({ ok: true, symbol: "kPEPE-PERP (USDC)", mark_price: 0.00000374, open_interest: "50000" });
    }
    const btc = (await run(core, { base: "NOPE" })).data; expect(btc.every((r: { ok: boolean }) => !r.ok)).toBe(true); expect(btc[0].error).toContain("1000PEPEUSDT"); expect(btc[1].error).toContain("SHIB1000USDT");
  });

  it("compares five venues and computes 8h-equivalent and annualized rates", async () => {
    const core = await crypto({ respond: respondWith() });
    const env = await run(core, { base: "btc" });
    expect(env).toMatchObject({
      ok: true, source: "Binance, Bybit, OKX, Gate.io, Hyperliquid", base: "BTC", frequency: "snapshot", unit: expect.stringContaining("fraction per interval"),
    });
    const by = Object.fromEntries(env.data.map((r: { exchange: string }) => [r.exchange, r]));
    expect(Object.keys(by)).toEqual(["binance", "bybit", "okx", "gateio", "hyperliquid"]);
    expect(by.binance).toMatchObject({
      ok: true, symbol: "BTCUSDT", funding_rate: 0.0001, interval_hours: 8, mark_price: 60000.1,
      next_funding_time: { utc: "2026-11-18T16:00:00Z" }, computed: { rate_8h_equiv: 0.0001, annualized_pct: 10.95 },
    });
    expect(by.binance.semantics).toMatch(/lastFundingRate/);
    expect(by.bybit).toMatchObject({ ok: true, interval_hours: 4, open_interest: "388.5", computed: { rate_8h_equiv: 0.0001, annualized_pct: 10.95 } });
    expect(by.okx).toMatchObject({ ok: true, symbol: "BTC-USDT-SWAP", interval_hours: 8, funding_rate: 0.0002, computed: { rate_8h_equiv: 0.0002, annualized_pct: 21.9 } });
    expect(by.gateio).toMatchObject({ ok: true, symbol: "BTC_USDT", interval_hours: 4, mark_price: 60003, next_funding_time: { utc: "2026-11-18T16:00:00Z" }, computed: { rate_8h_equiv: 0.000041 } });
    expect(by.hyperliquid).toMatchObject({
      ok: true, symbol: "BTC-PERP (USDC)", interval_hours: 1, mark_price: 60001.5, open_interest: "321.5", computed: { rate_8h_equiv: 0.0001, annualized_pct: 10.95 },
    });
    const hyper = core.requests.find((r) => r.url.hostname === "api.hyperliquid.xyz")!;
    expect([hyper.method, JSON.parse(hyper.body!)]).toEqual(["POST", { type: "metaAndAssetCtxs" }]);
    expect(core.requests.find((r) => r.url.pathname.endsWith("/premiumIndex"))!.url.searchParams.get("symbol")).toBe("BTCUSDT");
  });

  it("an interval of zero or less is not used: the default 8 h, said as assumed", async () => {
    const core = await crypto({ respond: respondWith({
      "api.bybit.com/v5/market/instruments-info": { status: 200, json: { retCode: 0, result: { list: [{ symbol: "BTCUSDT", fundingInterval: 0 }] } } },
      "www.okx.com/api/v5/public/funding-rate": { status: 200, json: { code: "0", data: [{ instId: "BTC-USDT-SWAP", fundingRate: "0.0002", fundingTime: String(NEXT), nextFundingTime: String(NEXT) }] } },
    }) });
    const env = await run(core, { base: "btc" });
    const by = Object.fromEntries(env.data.map((r: { exchange: string }) => [r.exchange, r]));
    expect(by.bybit.interval_hours).toBe(8);
    expect(by.okx.interval_hours).toBe(8);
    expect(JSON.stringify(by.bybit) + JSON.stringify(by.okx)).toMatch(/assumed/);
  });

  it("interval lookups are cached for an hour", async () => {
    const clock = fakeClock();
    const core = await crypto({ respond: respondWith(), clock });
    await run(core);
    clock.advance(60_000);
    await run(core);
    const count = (p: string) => core.requests.filter((r) => r.url.pathname === p).length;
    expect(count("/fapi/v1/fundingInfo")).toBe(1);
    expect(count("/v5/market/instruments-info")).toBe(1);
    expect(count("/fapi/v1/premiumIndex")).toBe(2);
  });

  it("one venue failing leaves the others and reports its cause", async () => {
    const core = await crypto({ respond: respondWith({ "www.okx.com/api/v5/public/funding-rate": { status: 200, json: { code: "51001", msg: "Instrument ID doesn't exist" } } }) });
    const env = await run(core);
    expect(env.ok).toBe(true);
    const okx = env.data.find((r: { exchange: string }) => r.exchange === "okx");
    expect(okx).toMatchObject({ exchange: "okx", ok: false, cause: "upstream_error", error: expect.stringContaining("51001") });
    expect(env.data.filter((r: { ok: boolean }) => r.ok).map((r: { exchange: string }) => r.exchange)).toEqual(["binance", "bybit", "gateio", "hyperliquid"]);
  });

  it("a disabled venue is a not_configured row and sends nothing to it", async () => {
    const core = await crypto({ respond: respondWith(), config: "connectors:\n  disabled: [bybit]\n" });
    const env = await run(core);
    const row = env.data.find((r: { exchange: string }) => r.exchange === "bybit");
    expect(row).toMatchObject({ ok: false, cause: "not_configured", error: expect.stringMatching(/disabled/) });
    expect(core.requests.filter((r) => r.url.hostname === "api.bybit.com")).toHaveLength(0);
    expect(env.data).toHaveLength(5);
  });

  it("a base not listed on hyperliquid is a per-row failure", async () => {
    const core = await crypto({ respond: respondWith() });
    const env = await run(core, { base: "DOGE" });
    const row = env.data.find((r: { exchange: string }) => r.exchange === "hyperliquid");
    expect(row).toMatchObject({ exchange: "hyperliquid", ok: false, error: "DOGE not listed" });
    expect(row.cause).toBeTruthy();
  });

  it("every venue failing gives ok:false with one row per venue", async () => {
    const down: FakeReply = { status: 503, text: "down" };
    const core = await crypto({ respond: () => down });
    const env = await run(core);
    expect(env.ok).toBe(false);
    expect(env.data.map((r: { exchange: string; ok: boolean }) => [r.exchange, r.ok])).toEqual([["binance", false], ["bybit", false], ["okx", false], ["gateio", false], ["hyperliquid", false]]);
    for (const r of env.data) expect(r.cause).toBeTruthy();
  });

  it("an empty base is a bad_request without requests", async () => {
    const core = await crypto({ respond: respondWith() });
    const env = await run(core, { base: "  " });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });
});

describe("ctx.unusableReason", () => {
  it("answers without a request or an audit record", async () => {
    const core = await crypto({ config: "connectors:\n  disabled: [okx]\n", secrets: { "tiingo.default.api_key": "fakeTiingoKey123456" } });
    const ctx = core.pipeline.context("crypto", undefined, GET);
    expect(ctx.unusableReason("bybit")).toBeUndefined();
    expect(ctx.unusableReason("tiingo")).toBeUndefined();
    expect(ctx.unusableReason("okx")).toMatchObject({ cause: "not_configured", error: expect.stringMatching(/disabled/) });
    expect(ctx.unusableReason("massive")).toMatchObject({ cause: "not_configured", error: expect.stringMatching(/not added yet/), next_steps: [expect.stringMatching(/^secret_request\("massive"\) opens a page/)] });
    expect(ctx.unusableReason("nope")).toMatchObject({ cause: "bad_request", error: expect.stringMatching(/Unknown connector/) });
    expect(core.requests).toHaveLength(0);
    expect(await core.audit.query({})).toHaveLength(0);
  });

  it("a locked vault is vault_locked", async () => {
    const core = await crypto({ lockedVault: true, secrets: { "tiingo.default.api_key": "fakeTiingoKey123456" } });
    expect(core.pipeline.context("crypto", undefined, GET).unusableReason("massive")).toMatchObject({ cause: "vault_locked" });
  });
});
