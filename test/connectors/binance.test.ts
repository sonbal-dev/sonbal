import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { binanceSign, resetBinanceClock } from "../../connectors/binance/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { render } from "../../src/core/envelope.js";
import { FAKE, FAKE_BINANCE } from "../helpers/fixtures.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, SEND, TEST_SESSION, testCore, type TestCoreOptions } from "../helpers/test-core.js";
import type { CallOptions } from "../../src/core/pipeline.js";

const bn = (o: TestCoreOptions = {}) => testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...o });
const premium = { connector: "binance", method: "GET", path: "/fapi/v1/premiumIndex", params: { symbol: "BTCUSDT" } };
const call = (core: Awaited<ReturnType<typeof bn>>, path: string, params: Record<string, unknown> = {}) =>
  core.pipeline.call({ connector: "binance", method: "GET", path, params }, GET);

/**
 * Requests other than the server-clock reads that signing makes while preparing and the price read that a market
 * order's description makes (the trade itself is held).
 */
const CLOCK_READS = new Set(["GET /api/v3/time", "GET /fapi/v1/time", "GET /dapi/v1/time"]);
const PRICE_READS = new Set(["GET /api/v3/ticker/price", "GET /fapi/v1/ticker/price"]);
const sentBeyondClock = (core: Awaited<ReturnType<typeof bn>>) =>
  core.requests.filter((r) => !CLOCK_READS.has(`${r.method} ${r.url.pathname}`) && !PRICE_READS.has(`${r.method} ${r.url.pathname}`));

function assertClean(text: string): void {
  for (const value of [FAKE.BINANCE_API_KEY, FAKE.BINANCE_API_SECRET]) {
    for (const form of [value, encodeURIComponent(value)]) expect(text.includes(form), `${form} leaked`).toBe(false);
  }
}

describe("built-in connector binance", () => {
  beforeEach(() => resetBinanceClock());

  it("signature matches the official example", () => {
    const secret = "NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j";
    const query = "symbol=LTCBTC&side=BUY&type=LIMIT&timeInForce=GTC&quantity=1&price=0.1&recvWindow=5000&timestamp=1499827319559";
    expect(binanceSign(secret, query)).toBe("c8db56825ae71d6d79447849e617115f4a920fa2acdcab2b053c4b2838bd6b71");
  });

  it("signs with the core and never exposes the secret", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await core.pipeline.call({ connector: "binance", method: "GET", path: "/papi/v1/um/commissionRate", params: { symbol: "BTCUSDT" } }, GET);
    expect(env.ok).toBe(true);
    const req = core.requests.find((r) => r.url.pathname === "/papi/v1/um/commissionRate")!;
    const q = req.url.search.slice(1);
    expect(q.startsWith("symbol=BTCUSDT&recvWindow=5000&timestamp=")).toBe(true);
    const [body, sig] = q.split("&signature=");
    expect(sig).toBe(binanceSign(FAKE.BINANCE_API_SECRET, body!));
    expect(req.headers["X-MBX-APIKEY"]).toBe(FAKE.BINANCE_API_KEY);
    expect(env.params).toEqual({ symbol: "BTCUSDT" });
    expect(render(env, {}, core.redactor)).not.toContain(FAKE.BINANCE_API_KEY);
  });

  it("public market data works without keys", async () => {
    const core = await bn();
    const env = await core.pipeline.call(premium, GET);
    const req = core.requests.at(-1)!;
    expect(env.ok).toBe(true);
    expect(req.url.searchParams.has("signature")).toBe(false);
    expect(req.headers["X-MBX-APIKEY"]).toBeUndefined();
  });

  it("a signed endpoint without keys is not_configured and sends nothing", async () => {
    const core = await bn();
    expect(await call(core, "/papi/v1/balance")).toMatchObject({ ok: false, cause: "not_configured" });
    expect(core.requests).toHaveLength(0);
  });

  it("refuses an account", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await core.pipeline.call({ ...premium, account: "default" }, GET);
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("the audit log keeps the shown params, not the signed query", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    await core.pipeline.call({ connector: "binance", method: "GET", path: "/papi/v1/um/commissionRate", params: { symbol: "BTCUSDT" } }, GET);
    expect(core.requests.at(-1)!.url.search).toContain("signature=");   // it was sent signed
    const text = JSON.stringify(await core.audit.query({}));
    expect(text).toContain("commissionRate");
    expect(text).toContain("BTCUSDT");
    for (const hidden of ["signature=", "timestamp=", "recvWindow="]) expect(text).not.toContain(hidden);
  });

  it("never caches signed requests", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    await call(core, "/papi/v1/balance");
    await call(core, "/papi/v1/balance");
    expect(core.requests.filter((r) => r.url.pathname === "/papi/v1/balance")).toHaveLength(2);
  });

  it("caches public reads by the definition's ttl", async () => {
    const core = await bn();
    await core.pipeline.call(premium, GET);
    expect((await core.pipeline.call(premium, GET)).cached).toBe(true);
    expect(core.requests).toHaveLength(1);
  });

  it.each([
    ["POST", "/api/v3/orderList/oco"], ["POST", "/sapi/v1/margin/orderList"], ["POST", "/sapi/v1/margin/loan"],
    ["POST", "/sapi/v1/margin/borrow-repay"], ["POST", "/sapi/v1/sub-account/universalTransfer"],
    ["POST", "/papi/v1/marginLoan"], ["POST", "/papi/v1/asset-collection"], ["POST", "/papi/v1/bnb-transfer"],
  ])("%s %s is a trade", async (method, path) => {
    const core = await bn({ secrets: FAKE_BINANCE });
    expect(await core.pipeline.call({ connector: "binance", method, path, params: {} }, SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(sentBeyondClock(core)).toHaveLength(0);
  });

  it("tools run through the module without an account", async () => {
    const core = await bn();
    const tool = core.registry.get("binance")!.module.tools!.premium_index!;
    expect(await tool.handler({ symbol: "BTCUSDT" }, core.pipeline.context("binance", undefined, GET))).toMatchObject({ ok: true });
    expect(core.requests.at(-1)!.url.pathname).toBe("/fapi/v1/premiumIndex");
  });

  it("binance_ranking orders every market of the quote asset, and funding by what eight hours cost", async () => {
    const t = (symbol: string, quoteVolume: string, priceChangePercent: string, count = 5) => ({ symbol, lastPrice: "2", quoteVolume, priceChangePercent, count, closeTime: 1_700_000_000_000 });
    const p = (symbol: string, lastFundingRate: string, next = 1_700_003_600_000) => ({ symbol, markPrice: "2", lastFundingRate, nextFundingTime: next, time: 1_700_000_000_000 });
    const core = await bn({ respond: (r) => ({ status: 200, json: r.url.pathname.endsWith("premiumIndex") ? [p("AUSDT", "0.0010"), p("BUSDT", "0.0008"), p("OLDUSDT", "0.09", 0), p("CUSDT", "-0.0030")]
      : r.url.pathname.endsWith("fundingInfo") ? [{ symbol: "BUSDT", fundingIntervalHours: 4 }] : [t("AUSDT", "10", "1"), t("BUSDT", "900", "-7"), t("ABTC", "9999", "50"), t("HALTUSDT", "0", "0", 0)] }) });
    const tool = core.registry.get("binance")!.module.tools!.ranking!;
    const ctx = core.pipeline.context("binance", undefined, GET);
    const top = await tool.handler({}, ctx);
    expect(core.requests.at(-1)!.url.pathname).toBe("/api/v3/ticker/24hr");
    expect(top.data).toEqual([{ symbol: "BUSDT", price: 2, change_pct: -7, value_24h: 900 }, { symbol: "AUSDT", price: 2, change_pct: 1, value_24h: 10 }]);
    expect((await tool.handler({ market: "um", by: "gainers", limit: 1 }, ctx)).data).toMatchObject([{ symbol: "AUSDT" }]);
    expect(core.requests.at(-1)!.url.pathname).toBe("/fapi/v1/ticker/24hr");
    expect((await tool.handler({ by: "funding_high" }, ctx)).data).toEqual([
      { symbol: "BUSDT", funding_pct: 0.08, interval_hours: 4, funding_8h_pct: 0.16, year_pct: 175.2, price: 2 },
      { symbol: "AUSDT", funding_pct: 0.1, interval_hours: 8, funding_8h_pct: 0.1, year_pct: 109.5, price: 2 },
      { symbol: "CUSDT", funding_pct: -0.3, interval_hours: 8, funding_8h_pct: -0.3, year_pct: -328.5, price: 2 },
    ]);
    expect((await tool.handler({ by: "funding_low", limit: 1 }, ctx)).data).toMatchObject([{ symbol: "CUSDT" }]);
  });

  it("binance_ticker picks the endpoint by market and upper-cases the symbol", async () => {
    const core = await bn();
    const tool = core.registry.get("binance")!.module.tools!.ticker!;
    const ctx = core.pipeline.context("binance", undefined, GET);
    expect(await tool.handler({ market: "spot", symbol: "btcusdt" }, ctx)).toMatchObject({ ok: true });
    expect(core.requests.at(-1)!.url.hostname).toBe("api.binance.com");
    expect(core.requests.at(-1)!.url.pathname).toBe("/api/v3/ticker/24hr");
    expect(core.requests.at(-1)!.url.searchParams.get("symbol")).toBe("BTCUSDT");
    await tool.handler({ market: "um", symbol: "ethusdt" }, ctx);
    expect(core.requests.at(-1)!.url.hostname).toBe("fapi.binance.com");
    expect(core.requests.at(-1)!.url.pathname).toBe("/fapi/v1/ticker/24hr");
    expect(await tool.handler({ market: "coin", symbol: "x" }, ctx)).toMatchObject({ ok: false, cause: "bad_request" });
  });

  it("orders are trades and wait for approval, nothing sent", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    for (const [method, path] of [["POST", "/fapi/v1/order"], ["DELETE", "/api/v3/openOrders"]]) {
      expect(await core.pipeline.call({ connector: "binance", method: method!, path: path!, params: { symbol: "BTCUSDT" } }, SEND))
        .toMatchObject({ ok: false, cause: "needs_approval" });
    }
    expect(sentBeyondClock(core)).toHaveLength(0);
    expect(core.approvals.pending()).toHaveLength(2);
  });

  it.each(["/fapi/v1/order", "/papi/v1/um/order"])("old gateway case: POST %s is refused by get and held as a trade by send, nothing sent", async (path) => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const req = { connector: "binance", method: "POST", path, params: { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1" } };
    expect(await core.pipeline.call(req, GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/classified as trade/) });
    expect(await core.pipeline.call(req, SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(sentBeyondClock(core)).toHaveLength(0);
  });

  it("reports used weight", async () => {
    const core = await bn({ respond: () => ({ status: 200, json: {}, headers: { "x-mbx-used-weight-1m": "12", "x-mbx-order-count-10s": "1" } }) });
    const up = (await core.pipeline.call(premium, GET)).upstream as { used_weight: Record<string, string> };
    expect(up.used_weight["x-mbx-used-weight-1m"]).toBe("12");
    expect(up.used_weight["x-mbx-order-count-10s"]).toBe("1");
  });

  it("resyncs the clock and retries once on -1021", async () => {
    let calls = 0;
    const core = await bn({
      secrets: FAKE_BINANCE,
      respond: (req) => {
        if (req.url.pathname === "/papi/v1/balance") {
          return ++calls === 1 ? { status: 400, json: { code: -1021, msg: "Timestamp outside recvWindow" } } : { status: 200, json: [] };
        }
        return undefined;
      },
    });
    const env = await call(core, "/papi/v1/balance");
    expect(env.ok).toBe(true);
    expect(calls).toBe(2);
    // the time endpoint is asked on the futures host (Portfolio Margin has none): once up front, once for the resync
    const times = core.requests.filter((r) => r.url.pathname.endsWith("/time"));
    expect(times).toHaveLength(2);
    expect(times.every((r) => r.url.hostname === "fapi.binance.com")).toBe(true);
  });

  it("returns upstream errors as-is", async () => {
    const core = await bn({ respond: () => ({ status: 451, json: { code: 0, msg: "Service unavailable from a restricted location" } }) });
    const env = await core.pipeline.call(premium, GET);
    expect(env.ok).toBe(false);
    expect(env.http_status).toBe(451);
    expect(JSON.stringify(env.data)).toContain("restricted location");
  });

  it("turns a negative code in a 200 into a failure", async () => {
    const core = await bn({ respond: () => ({ status: 200, json: { code: -1121, msg: "Invalid symbol." } }) });
    const env = await core.pipeline.call(premium, GET);
    expect(env.ok).toBe(false);
    expect(env.error).toMatch(/-1121/);
  });

  it.each(["https://evil.example/x", "//evil.example/x", "/fapi/../../x", "/a\\b", "/x@evil.example", "/fapi/v1/x#frag"])(
    "refuses a path that could leave the host: %s",
    async (path) => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const env = await call(core, path);
      expect(env.ok).toBe(false);
      expect(core.requests).toHaveLength(0);
    },
  );

  it("refuses a path that matches no host prefix", async () => {
    const core = await bn();
    expect(await call(core, "/v1/x")).toMatchObject({ ok: false, cause: "bad_request" });
  });

  describe("redaction", () => {
    it.each(["/papi/v1/account", "/fapi/v1/premiumIndex"])("echoed credentials never reach the output: %s", async (path) => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const text = render(await call(core, path, { q: "1" }), {}, core.redactor);
      expect(core.requests.length).toBeGreaterThan(0);
      assertClean(text);
    });

    it("redacts keys echoed in error bodies", async () => {
      const core = await bn({ secrets: FAKE_BINANCE, respond: (req) => ({ status: 401, json: { msg: `bad key ${FAKE.BINANCE_API_KEY} at ${req.url}` } }) });
      const text = render(await core.pipeline.call(premium, GET), {}, core.redactor);
      expect(text).toContain("HTTP 401");
      assertClean(text);
    });
  });

  describe("tools", () => {
    const T0 = 1_700_000_000_000;
    const tz = "timezone: Asia/Seoul\n";
    const run = async (core: Awaited<ReturnType<typeof bn>>, name: string, args: Record<string, unknown>) =>
      core.registry.get("binance")!.module.tools![name]!.handler(args, core.pipeline.context("binance", undefined, GET));
    const last = (core: Awaited<ReturnType<typeof bn>>) => core.requests.at(-1)!;
    const as = (env: Record<string, unknown>) => env.as_of as { utc: string; local: string };

    it("ticker defaults to um, supports cm and spot, and annotates as_of from closeTime", async () => {
      const core = await bn({ config: tz, respond: () => ({ status: 200, json: { symbol: "BTCUSDT", closeTime: T0 } }) });
      const env = await run(core, "ticker", { symbol: "btcusdt" });
      expect(last(core).url.hostname).toBe("fapi.binance.com");
      expect(last(core).url.pathname).toBe("/fapi/v1/ticker/24hr");
      expect(as(env).utc).toBe(new Date(T0).toISOString().replace(".000Z", "Z"));
      expect(as(env).local.endsWith("+09:00")).toBe(true);
      expect(env.frequency).toBe("rolling 24h window");
      expect(env.unit).toMatch(/quote asset/);
      expect(env.audit_id).toBeDefined();
      expect(env.source).toBeDefined();
      await run(core, "ticker", { symbol: "BTCUSD_PERP", market: "cm" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["dapi.binance.com", "/dapi/v1/ticker/24hr"]);
      await run(core, "ticker", { symbol: "BTCUSDT", market: "spot" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["api.binance.com", "/api/v3/ticker/24hr"]);
    });

    it("ticker annotates the first element of a list answer", async () => {
      const core = await bn({ respond: () => ({ status: 200, json: [{ closeTime: T0 }] }) });
      expect(as(await run(core, "ticker", { symbol: "BTCUSDT" })).utc).toContain("2023-11-14T22:13:20");
    });

    it("depth uses the market path, sends limit, and notes a spot book has no time", async () => {
      const core = await bn({ respond: (r) => ({ status: 200, json: r.url.hostname === "api.binance.com" ? { lastUpdateId: 1, bids: [], asks: [] } : { T: T0, bids: [], asks: [] } }) });
      const um = await run(core, "depth", { symbol: "btcusdt" });
      expect(last(core).url.pathname).toBe("/fapi/v1/depth");
      expect(last(core).url.searchParams.get("limit")).toBe("20");
      expect(last(core).url.searchParams.get("symbol")).toBe("BTCUSDT");
      expect(um.frequency).toBe("snapshot");
      expect(as(um).utc).toContain("2023-11-14T22:13:20");
      const spot = await run(core, "depth", { symbol: "BTCUSDT", market: "spot", limit: 5 });
      expect([last(core).url.hostname, last(core).url.pathname, last(core).url.searchParams.get("limit")]).toEqual(["api.binance.com", "/api/v3/depth", "5"]);
      expect((spot.as_of as { note: string }).note).toMatch(/no timestamp/);
      await run(core, "depth", { symbol: "BTCUSD_PERP", market: "cm" });
      expect(last(core).url.pathname).toBe("/dapi/v1/depth");
    });

    it("depth is cached for 1 second, funding history for 30, open interest history and constituents for 60", async () => {
      const clock = fakeClock();
      const core = await bn({ clock });
      const n = () => core.requests.length;
      for (const [tool, args, ttl] of [
        ["depth", { symbol: "BTCUSDT" }, 1], ["funding_history", { symbol: "BTCUSDT" }, 30],
        ["open_interest", { symbol: "BTCUSDT", period: "1h" }, 60], ["index_constituents", { symbol: "BTCUSDT" }, 60],
      ] as const) {
        const before = n();
        await run(core, tool, args);
        await run(core, tool, args);
        expect(n() - before, `${tool} second call is cached`).toBe(1);
        clock.advance(ttl * 1000 + 500);
        await run(core, tool, args);
        expect(n() - before, `${tool} refetches after ${ttl}s`).toBe(2);
      }
    });

    it("funding_history parses dates and refuses a bad one without a request", async () => {
      const core = await bn({ respond: () => ({ status: 200, json: [{ fundingTime: T0 - 1000 }, { fundingTime: T0 }] }) });
      const env = await run(core, "funding_history", { symbol: "btcusdt", start: "2026-01-02", end: "20260105", limit: 50 });
      const u = last(core).url;
      expect(u.pathname).toBe("/fapi/v1/fundingRate");
      expect(u.searchParams.get("symbol")).toBe("BTCUSDT");
      expect(u.searchParams.get("startTime")).toBe(String(Date.UTC(2026, 0, 2)));
      expect(u.searchParams.get("endTime")).toBe(String(Date.UTC(2026, 0, 5)));
      expect(u.searchParams.get("limit")).toBe("50");
      expect(as(env).utc).toContain("2023-11-14T22:13:20");
      expect(env.unit).toBe("fundingRate = decimal fraction per funding interval (0.0001 = 0.01%); markPrice in quote asset");
      await run(core, "funding_history", { symbol: "BTCUSD_PERP", market: "cm" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["dapi.binance.com", "/dapi/v1/fundingRate"]);
      expect(last(core).url.searchParams.has("startTime")).toBe(false);
      const before = core.requests.length;
      const bad = await run(core, "funding_history", { symbol: "BTCUSDT", start: "02/01/2026" });
      expect(bad).toMatchObject({ ok: false, cause: "bad_request" });
      expect(String(bad.error)).toMatch(/YYYY-MM-DD/);
      expect(core.requests.length).toBe(before);
    });

    it("funding_history fetches a whole period given by its start, and says when a limit cut it", async () => {
      const all = Array.from({ length: 2300 }, (_, i) => ({ fundingTime: T0 + i * 28_800_000, fundingRate: "0.0001" }));
      const core = await bn({ respond: (r) => {
        const q = r.url.searchParams, from = Number(q.get("startTime") ?? 0);
        return { status: 200, json: all.filter((x) => x.fundingTime >= from).slice(0, Number(q.get("limit"))) };
      } });
      const whole = await run(core, "funding_history", { symbol: "BTCUSDT", start: T0 });
      expect((whole.data as unknown[]).length).toBe(2300);
      expect(new Set((whole.data as Array<{ fundingTime: number }>).map((x) => x.fundingTime)).size).toBe(2300);
      expect(core.requests.length).toBe(3);
      expect(whole.note).toBeUndefined();
      const cut = await run(core, "funding_history", { symbol: "BTCUSDT", start: T0, limit: 50 });
      expect((cut.data as unknown[]).length).toBe(50);
      expect(cut.note).toMatch(/first 50.*leave limit out/);
      const latest = await run(core, "funding_history", { symbol: "BTCUSDT" });
      expect(last(core).url.searchParams.get("limit")).toBe("100");
      expect(latest.note).toBeUndefined();
    });

    it("premium_index upper-cases the symbol, lists all when omitted, and supports cm", async () => {
      const core = await bn({ respond: () => ({ status: 200, json: [{ time: T0 }] }) });
      const one = await run(core, "premium_index", { symbol: "btcusdt" });
      expect(last(core).url.searchParams.get("symbol")).toBe("BTCUSDT");
      expect(as(one).utc).toContain("2023-11-14T22:13:20");
      await run(core, "premium_index", {});
      expect(last(core).url.pathname).toBe("/fapi/v1/premiumIndex");
      expect(last(core).url.searchParams.has("symbol")).toBe(false);
      await run(core, "premium_index", { market: "cm" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["dapi.binance.com", "/dapi/v1/premiumIndex"]);
    });

    it("open_interest: snapshot without period, history with period (um symbol, cm pair)", async () => {
      const core = await bn({ respond: (r) => ({ status: 200, json: r.url.pathname.endsWith("Hist") ? [{ timestamp: T0 }] : { time: T0 } }) });
      const snap = await run(core, "open_interest", { symbol: "btcusdt" });
      expect(last(core).url.pathname).toBe("/fapi/v1/openInterest");
      expect(snap.frequency).toBe("snapshot");
      expect(as(snap).utc).toContain("2023-11-14T22:13:20");
      await run(core, "open_interest", { symbol: "BTCUSD_PERP", market: "cm" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["dapi.binance.com", "/dapi/v1/openInterest"]);
      const hist = await run(core, "open_interest", { symbol: "btcusdt", period: "1h", limit: 10 });
      const u = last(core).url;
      expect([u.hostname, u.pathname]).toEqual(["fapi.binance.com", "/futures/data/openInterestHist"]);
      expect([u.searchParams.get("symbol"), u.searchParams.get("period"), u.searchParams.get("limit")]).toEqual(["BTCUSDT", "1h", "10"]);
      expect(hist.frequency).toBe("1h");
      expect(as(hist).utc).toContain("2023-11-14T22:13:20");
      await run(core, "open_interest", { symbol: "btcusd", market: "cm", period: "4h" });
      const c = last(core).url;
      expect([c.hostname, c.pathname]).toEqual(["dapi.binance.com", "/futures/data/openInterestHist"]);
      expect(c.searchParams.get("pair")).toBe("BTCUSD");
      expect(c.searchParams.get("contractType")).toBe("PERPETUAL");
      expect(c.searchParams.has("symbol")).toBe(false);
    });

    it("a get of /futures/data/basis with pair stays on fapi, and an unknown host hint is refused unsent", async () => {
      const core = await bn();
      await call(core, "/futures/data/basis", { pair: "BTCUSDT", contractType: "PERPETUAL", period: "1h" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["fapi.binance.com", "/futures/data/basis"]);
      const before = core.requests.length;
      const env = await core.pipeline.call({ connector: "binance", method: "GET", path: "/futures/data/openInterestHist", params: { pair: "BTCUSD" }, hostKey: "evil" }, GET);
      expect(env).toMatchObject({ ok: false, cause: "bad_request" });
      expect(core.requests.length).toBe(before);
    });

    it("index_constituents annotates weights", async () => {
      const core = await bn({ respond: () => ({ status: 200, json: { symbol: "BTCUSDT", time: T0, constituents: [] } }) });
      const env = await run(core, "index_constituents", { symbol: "btcusdt", market: "cm" });
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["dapi.binance.com", "/dapi/v1/constituents"]);
      expect(env.unit).toBe("weight = fraction of index");
      expect(as(env).utc).toContain("2023-11-14T22:13:20");
    });

    it("account_commission signs the right endpoint per market", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const cases: Array<[Record<string, unknown>, string, string]> = [
        [{ symbol: "btcusdt" }, "papi.binance.com", "/papi/v1/um/commissionRate"],
        [{ symbol: "BTCUSD_PERP", market: "cm" }, "papi.binance.com", "/papi/v1/cm/commissionRate"],
        [{ symbol: "BTCUSDT", market: "spot" }, "api.binance.com", "/api/v3/account/commission"],
      ];
      for (const [args, host, path] of cases) {
        const env = await run(core, "account_commission", args);
        expect(env).toMatchObject({ ok: true, unit: "decimal fraction of notional (0.0002 = 0.02%)", frequency: "snapshot" });
        expect([last(core).url.hostname, last(core).url.pathname]).toEqual([host, path]);
        expect(last(core).url.searchParams.get("symbol")).toBe(String(args.symbol).toUpperCase());
        expect(last(core).url.searchParams.has("signature")).toBe(true);
      }
    });

    it("leverage_bracket takes an optional symbol and a market", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      await run(core, "leverage_bracket", {});
      expect([last(core).url.hostname, last(core).url.pathname]).toEqual(["papi.binance.com", "/papi/v1/um/leverageBracket"]);
      expect(last(core).url.searchParams.has("symbol")).toBe(false);
      await run(core, "leverage_bracket", { symbol: "btcusd_perp", market: "cm" });
      expect(last(core).url.pathname).toBe("/papi/v1/cm/leverageBracket");
      expect(last(core).url.searchParams.get("symbol")).toBe("BTCUSD_PERP");
      expect(last(core).url.searchParams.has("signature")).toBe(true);
    });

    it("a signed read ignores a caller cacheTtl", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const get = () => core.pipeline.call({ connector: "binance", method: "GET", path: "/papi/v1/balance", cacheTtl: 600 }, GET);
      await get();
      await get();
      expect(core.requests.filter((r) => r.url.pathname === "/papi/v1/balance")).toHaveLength(2);
    });

    it("pm_account maps every section and keeps asset only for balance, symbol only for positions", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const paths: Record<string, string> = {
        account: "/papi/v1/account", balance: "/papi/v1/balance", um_positions: "/papi/v1/um/positionRisk",
        cm_positions: "/papi/v1/cm/positionRisk", um_account: "/papi/v2/um/account", cm_account: "/papi/v1/cm/account",
      };
      for (const [section, path] of Object.entries(paths)) {
        const env = await run(core, "pm_account", { section, asset: "usdt", symbol: "btcusdt" });
        expect(env.ok, section).toBe(true);
        const u = last(core).url;
        expect([u.hostname, u.pathname], section).toEqual(["papi.binance.com", path]);
        expect(u.searchParams.get("asset"), section).toBe(section === "balance" ? "USDT" : null);
        expect(u.searchParams.get("symbol"), section).toBe(section.endsWith("positions") ? "BTCUSDT" : null);
        expect(env.frequency).toBe("snapshot");
        expect(u.searchParams.has("signature"), section).toBe(true);
      }
      expect(await run(core, "pm_account", { section: "orders" })).toMatchObject({ ok: false, cause: "bad_request" });
    });

    it("a failed call keeps its failure and gets no annotations", async () => {
      const core = await bn({ respond: () => ({ status: 200, json: { code: -1121, msg: "Invalid symbol." } }) });
      const env = await run(core, "depth", { symbol: "NOPE" });
      expect(env).toMatchObject({ ok: false });
      expect(env.as_of).toBeUndefined();
    });
  });
});

// Orders, cancels and order status (stage 2b task 8). Fake fetch and fake keys only: nothing here reaches Binance.
describe("binance orders", () => {
  beforeEach(() => resetBinanceClock());

  const TESTNET_KEY = "fakeBinanceTestnetKey00001";
  const TESTNET_SECRET = "fakeBinanceTestnetSecret0002";
  const FAKE_TESTNET = { "binance.testnet.api_key": TESTNET_KEY, "binance.testnet.api_secret": TESTNET_SECRET };
  type Core = Awaited<ReturnType<typeof bn>>;

  const opts = (name: string, mode: "get" | "send"): CallOptions => ({ tool: `binance_${name}`, session: TEST_SESSION, mode });
  /** Runs a binance tool the way the MCP toolset does: order and cancel in send mode, order_status in get mode. */
  const tool = (core: Core, name: string, args: Record<string, unknown>, account?: string) =>
    core.registry.get("binance")!.module.tools![name]!.handler(args, core.pipeline.context("binance", account, opts(name, name === "order_status" ? "get" : "send")));
  const idOf = (env: Record<string, unknown>) => (env.approval as { id: string }).id;
  const orderRequests = sentBeyondClock;
  const LIMIT = { symbol: "btcusdt", side: "BUY", type: "LIMIT", quantity: "0.010", price: 95000 };
  const signedOk = (q: string, secret: string) => {
    const [body, sig] = q.split("&signature=");
    expect(sig).toBe(binanceSign(secret, body!));
  };

  it("binance_order uses each market's order path and sends the required fields once approved", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const cases: Array<[string, string, string]> = [
      ["spot", "api.binance.com", "/api/v3/order"], ["um", "fapi.binance.com", "/fapi/v1/order"], ["cm", "dapi.binance.com", "/dapi/v1/order"],
      ["pm_um", "papi.binance.com", "/papi/v1/um/order"], ["pm_cm", "papi.binance.com", "/papi/v1/cm/order"],
    ];
    for (const [i, [market, host, path]] of cases.entries()) {
      const env = await tool(core, "order", { ...LIMIT, market });
      expect(env, market).toMatchObject({ ok: false, cause: "needs_approval" });
      const id = idOf(env);
      expect(orderRequests(core), `${market}: nothing sent before the approval`).toHaveLength(i);
      expect(await core.approvals.decide(id, "approve", "admin"), market).toMatchObject({ status: "executed" });
      const sent = orderRequests(core).at(-1)!;
      expect([sent.method, sent.url.hostname, sent.url.pathname], market).toEqual(["POST", host, path]);
      const q = sent.url.search.slice(1);
      expect(q.startsWith(`symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.010&price=95000&newClientOrderId=ap${id}&recvWindow=5000&timestamp=`), market).toBe(true);
      signedOk(q, FAKE.BINANCE_API_SECRET);
      expect(sent.headers["X-MBX-APIKEY"]).toBe(FAKE.BINANCE_API_KEY);
    }
    expect(orderRequests(core)).toHaveLength(5);
  });

  it("a MARKET order sends quantity only; reduce_only and a caller's client_order_id go through", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await tool(core, "order", { symbol: "BTCUSDT", side: "SELL", type: "MARKET", quantity: 0.5, reduce_only: true, client_order_id: "my.order:1/a" });
    await core.approvals.decide(idOf(env), "approve", "admin");
    const u = orderRequests(core).at(-1)!.url;
    expect(u.search.slice(1).startsWith("symbol=BTCUSDT&side=SELL&type=MARKET&quantity=0.5&reduceOnly=true&newClientOrderId=my.order%3A1%2Fa&recvWindow=5000")).toBe(true);
    expect(u.searchParams.has("price")).toBe(false);
    expect(u.searchParams.has("timeInForce")).toBe(false);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["LIMIT without price", { symbol: "BTCUSDT", side: "BUY", type: "LIMIT", quantity: "1" }, /LIMIT order needs price/],
    ["a MARKET order with a price", { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1", price: "10" }, /price applies to LIMIT/],
    ["time_in_force on a MARKET order", { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1", time_in_force: "IOC" }, /time_in_force applies to LIMIT/],
    ["a zero quantity", { ...LIMIT, quantity: "0" }, /quantity must be a positive decimal/],
    ["a negative quantity", { ...LIMIT, quantity: -1 }, /quantity must be a positive decimal/],
    ["an exponent string", { ...LIMIT, quantity: "1e-3" }, /quantity must be a positive decimal/],
    ["a word as price", { ...LIMIT, price: "cheap" }, /price must be a positive decimal/],
    ["an infinite price", { ...LIMIT, price: "Infinity" }, /price must be a positive decimal/],
    ["reduce_only on spot", { ...LIMIT, market: "spot", reduce_only: true }, /reduce_only is for futures/],
    ["GTX on spot", { ...LIMIT, market: "spot", time_in_force: "GTX" }, /GTX/],
    ["test on cm", { ...LIMIT, market: "cm", test: true }, /test orders exist for spot and um only/],
    ["test on pm_um", { ...LIMIT, market: "pm_um", test: true }, /test orders exist for spot and um only/],
    ["a client order id with a space", { ...LIMIT, client_order_id: "my order" }, /client_order_id/],
    ["a 37-character client order id", { ...LIMIT, client_order_id: "a".repeat(37) }, /client_order_id/],
    ["a 33-character client order id on Portfolio Margin", { ...LIMIT, market: "pm_um", client_order_id: "a".repeat(33) }, /client_order_id.*32/],
    ["a spot client order id with a dot, colon or slash", { ...LIMIT, market: "spot", client_order_id: "my.order:1/a" }, /client_order_id.*"_" and "-" on spot/],
    ["a lower-case side", { ...LIMIT, side: "buy" }, /side/],
  ])("binance_order refuses %s before any request", async (_label, args, error) => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await tool(core, "order", args);
    expect(env).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(error) });
    expect(core.requests).toHaveLength(0);
    expect(core.approvals.recent(10)).toEqual([]);
  });

  it("a 36-character client order id is accepted on um and a 32-character one on Portfolio Margin", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    expect(await tool(core, "order", { ...LIMIT, client_order_id: "A".repeat(36) })).toMatchObject({ cause: "needs_approval" });
    expect(await tool(core, "order", { ...LIMIT, market: "pm_um", client_order_id: "B".repeat(32) })).toMatchObject({ cause: "needs_approval" });
    expect(await tool(core, "order", { ...LIMIT, market: "spot", client_order_id: `${"C".repeat(34)}_-` })).toMatchObject({ cause: "needs_approval" });
  });

  it("numbers are sent as plain decimal strings without float artifacts; strings are kept as written", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await tool(core, "order", { ...LIMIT, quantity: 0.1 + 0.2, price: 1e-7 });
    await core.approvals.decide(idOf(env), "approve", "admin");
    const u = orderRequests(core).at(-1)!.url;
    expect(u.searchParams.get("quantity")).toBe("0.3");
    expect(u.searchParams.get("price")).toBe("0.0000001");
    const env2 = await tool(core, "order", { ...LIMIT, quantity: "0.0100", price: 2e21 });
    await core.approvals.decide(idOf(env2), "approve", "admin");
    const u2 = orderRequests(core).at(-1)!.url;
    expect(u2.searchParams.get("quantity")).toBe("0.0100");
    expect(u2.searchParams.get("price")).toBe("2000000000000000000000");
  });

  it("a live order waits for approval with nothing sent, then is sent once with newClientOrderId ap<approval id>", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await tool(core, "order", LIMIT);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade", approval: { summary: "BUY 0.010 BTCUSDT LIMIT @ 95000 GTC (USD-M, live)" } });
    expect(orderRequests(core)).toHaveLength(0);
    const id = idOf(env);
    expect(core.approvals.get(id)!.description).toEqual({
      kind: "order", summary: "BUY 0.010 BTCUSDT LIMIT @ 95000 GTC (USD-M, live)", amount: { currency: "USDT", value: 950 },
      // every field the summary does not state, sorted; timestamp and signature (renewed at send) are not listed
      details: [{ name: "newClientOrderId", value: `ap${id}` }, { name: "recvWindow", value: "5000" }],
    });
    const a = await core.approvals.decide(id, "approve", "admin");
    expect(a).toMatchObject({ status: "executed", result: { ok: true, effect: "trade" } });
    expect(orderRequests(core)).toHaveLength(1);
    const clientId = orderRequests(core)[0]!.url.searchParams.get("newClientOrderId")!;
    expect(clientId).toBe(`ap${id}`);
    expect(clientId).toMatch(/^[A-Za-z0-9_-]{1,32}$/);
    await expect(core.approvals.decide(id, "approve", "admin")).rejects.toMatchObject({ cause: "bad_request" });
    expect(orderRequests(core)).toHaveLength(1);
    // the keys never show in the approval history or the audit log
    const kept = JSON.stringify(core.approvals.get(id)) + JSON.stringify(await core.audit.query({}));
    assertClean(kept);
  });

  it("a raw send of an order without newClientOrderId gets ap<approval id>; one with its own keeps it", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const order = { connector: "binance", method: "POST", path: "/fapi/v1/order", params: { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1" } };
    const env = await core.pipeline.call(order, SEND);
    await core.approvals.decide(idOf(env), "approve", "admin");
    expect(orderRequests(core).at(-1)!.url.searchParams.get("newClientOrderId")).toBe(`ap${idOf(env)}`);
    const own = await core.pipeline.call({ ...order, params: { ...order.params, newClientOrderId: "mine1" } }, SEND);
    await core.approvals.decide(idOf(own), "approve", "admin");
    expect(orderRequests(core).at(-1)!.url.searchParams.getAll("newClientOrderId")).toEqual(["mine1"]);
  });

  it("an approval 4 minutes later sends a fresh timestamp and signature, and the approval hash still holds", async () => {
    const clock = fakeClock();
    const core = await bn({ secrets: FAKE_BINANCE, clock });
    const T0 = clock.now();
    const env = await tool(core, "order", LIMIT);
    clock.advance(240_000);
    const a = await core.approvals.decide(idOf(env), "approve", "admin");
    expect(a).toMatchObject({ status: "executed", result: { ok: true } });
    const sent = orderRequests(core)[0]!;
    expect(sent.url.searchParams.get("timestamp")).toBe(String(T0 + 240_000));
    signedOk(sent.url.search.slice(1), FAKE.BINANCE_API_SECRET);
    expect(sent.url.searchParams.get("newClientOrderId")).toBe(`ap${idOf(env)}`);   // not volatile: as approved
  });

  it("a refresh whose server-time read fails falls back to offset 0, keeps the hash and sends once", async () => {
    const clock = fakeClock();
    let timeDown = false;
    const core = await bn({
      secrets: FAKE_BINANCE, clock,
      respond: (r) => (r.url.pathname.endsWith("/time") ? (timeDown ? { status: 500, json: { msg: "down" } } : { status: 200, json: { serverTime: clock.now() + 2000 } }) : undefined),
    });
    const env = await tool(core, "order", LIMIT);
    resetBinanceClock();          // the cached offset is gone, so refresh must ask again
    timeDown = true;
    clock.advance(30_000);
    const a = await core.approvals.decide(idOf(env), "approve", "admin");
    expect(a).toMatchObject({ status: "executed", result: { ok: true } });
    // prepare's read, then refresh's read: a read, so the core retries its 500s (3 attempts) before refresh falls back
    expect(core.requests.filter((r) => r.url.pathname === "/fapi/v1/time")).toHaveLength(4);
    expect(orderRequests(core)).toHaveLength(1);
    const sent = orderRequests(core)[0]!;
    expect(sent.url.searchParams.get("timestamp")).toBe(String(clock.now()));                  // no offset known: local time
    signedOk(sent.url.search.slice(1), FAKE.BINANCE_API_SECRET);
  });

  it("the default profile cannot pick a testnet host through hostKey; nothing is sent", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    for (const method of ["GET", "POST"]) {
      const env = await core.pipeline.call({ connector: "binance", method, path: "/fapi/v1/order", params: { symbol: "BTCUSDT", orderId: "1" }, hostKey: "demo_fapi" }, method === "GET" ? GET : SEND);
      expect(env, method).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining(`no host "demo_fapi"`) });
    }
    expect(orderRequests(core)).toHaveLength(0);
  });

  it("a raw send to an order path with a trailing slash also gets a client order id", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await core.pipeline.call({ connector: "binance", method: "POST", path: "/fapi/v1/order/", params: { symbol: "BTCUSDT", side: "BUY", type: "LIMIT", timeInForce: "GTC", quantity: "1", price: "10" } }, SEND);
    expect(env).toMatchObject({ ok: false, cause: "needs_approval", approval: { summary: "BUY 1 BTCUSDT LIMIT @ 10 GTC (USD-M, live)" } });
    expect(core.approvals.get(idOf(env))!.description.amount).toEqual({ currency: "USDT", value: 10 });
    await core.approvals.decide(idOf(env), "approve", "admin");
    expect(orderRequests(core).at(-1)!.url.searchParams.get("newClientOrderId")).toBe(`ap${idOf(env)}`);
  });

  it("the refreshed timestamp uses the server-clock offset", async () => {
    const clock = fakeClock();
    // the server is 2 s ahead of the local clock
    const core = await bn({ secrets: FAKE_BINANCE, clock, respond: (r) => (r.url.pathname.endsWith("/time") ? { status: 200, json: { serverTime: clock.now() + 2000 } } : undefined) });
    const env = await tool(core, "order", LIMIT);
    clock.advance(60_000);
    await core.approvals.decide(idOf(env), "approve", "admin");
    expect(orderRequests(core)[0]!.url.searchParams.get("timestamp")).toBe(String(clock.now() + 2000));
  });

  it("the testnet profile sends to the testnet hosts with its own keys and no approval", async () => {
    const core = await bn({ secrets: { ...FAKE_BINANCE, ...FAKE_TESTNET } });
    const cases: Array<[string, string, string]> = [
      ["um", "demo-fapi.binance.com", "/fapi/v1/order"], ["spot", "testnet.binance.vision", "/api/v3/order"], ["cm", "demo-dapi.binance.com", "/dapi/v1/order"],
    ];
    for (const [market, host, path] of cases) {
      const env = await tool(core, "order", { ...LIMIT, market }, "testnet");
      expect(env, market).toMatchObject({ ok: true, effect: "write" });
      const sent = orderRequests(core).at(-1)!;
      expect([sent.url.hostname, sent.url.pathname], market).toEqual([host, path]);
      expect(sent.headers["X-MBX-APIKEY"]).toBe(TESTNET_KEY);
      signedOk(sent.url.search.slice(1), TESTNET_SECRET);
      expect(sent.url.searchParams.get("newClientOrderId")).toMatch(/^[A-Za-z0-9_-]{3,32}$/);
    }
    // the clock is read on the testnet hosts too; nothing goes to a live host
    expect(core.requests.every((r) => ["demo-fapi.binance.com", "testnet.binance.vision", "demo-dapi.binance.com"].includes(r.url.hostname))).toBe(true);
    expect(core.approvals.recent(10)).toEqual([]);
    const ids = orderRequests(core).map((r) => r.url.searchParams.get("newClientOrderId"));
    expect(new Set(ids).size).toBe(3);                                       // random, one per order
    // cancel and status on testnet too
    expect(await tool(core, "cancel", { symbol: "BTCUSDT", order_id: 42 }, "testnet")).toMatchObject({ ok: true, effect: "write" });
    expect([orderRequests(core).at(-1)!.method, orderRequests(core).at(-1)!.url.hostname]).toEqual(["DELETE", "demo-fapi.binance.com"]);
    expect(await tool(core, "order_status", { symbol: "BTCUSDT", order_id: 42 }, "testnet")).toMatchObject({ ok: true, effect: "read" });
    expect(orderRequests(core).at(-1)!.url.hostname).toBe("demo-fapi.binance.com");
  });

  it("a testnet call never borrows the default profile's live keys", async () => {
    const core = await bn({ secrets: FAKE_BINANCE });
    const env = await tool(core, "order", LIMIT, "testnet");
    expect(env).toMatchObject({ ok: false, cause: "not_configured", next_steps: [`secret_request("binance", account="testnet")`] });
    expect(core.requests).toHaveLength(0);
    // a public testnet read goes out without the live key
    expect(await tool(core, "ticker", { symbol: "BTCUSDT" }, "testnet")).toMatchObject({ ok: true });
    const r = core.requests.at(-1)!;
    expect(r.url.hostname).toBe("demo-fapi.binance.com");
    expect(r.headers["X-MBX-APIKEY"]).toBeUndefined();
    assertClean(JSON.stringify(core.requests));
  });

  it("Portfolio Margin has no testnet: refused before any request", async () => {
    const core = await bn({ secrets: { ...FAKE_BINANCE, ...FAKE_TESTNET } });
    for (const market of ["pm_um", "pm_cm"]) {
      const env = await tool(core, "order", { ...LIMIT, market }, "testnet");
      expect(env, market).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("Portfolio Margin has no testnet") });
    }
    expect(await core.pipeline.call({ connector: "binance", method: "GET", path: "/papi/v1/balance", account: "testnet" }, GET)).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toHaveLength(0);
  });

  it("a testnet_<x> or testnet-<x> profile (another testnet account) uses the testnet hosts with its own keys, as writes", async () => {
    const OTHER = { "binance.testnet_2.api_key": "fakeBinanceTestnet2Key01", "binance.testnet_2.api_secret": "fakeBinanceTestnet2Secret02" };
    const core = await bn({ secrets: { ...FAKE_BINANCE, ...FAKE_TESTNET, ...OTHER } });
    for (const [market, host] of [["um", "demo-fapi.binance.com"], ["spot", "testnet.binance.vision"]] as const) {
      expect(await tool(core, "order", { ...LIMIT, market }, "testnet_2"), market).toMatchObject({ ok: true, effect: "write" });
      const sent = orderRequests(core).at(-1)!;
      expect(sent.url.hostname, market).toBe(host);
      expect(sent.headers["X-MBX-APIKEY"]).toBe("fakeBinanceTestnet2Key01");
      signedOk(sent.url.search.slice(1), "fakeBinanceTestnet2Secret02");
    }
    expect(core.approvals.recent(10)).toEqual([]);
    expect(core.requests.every((r) => ["demo-fapi.binance.com", "testnet.binance.vision"].includes(r.url.hostname))).toBe(true);
    // without its own keys a family member borrows neither the live keys nor the testnet profile's
    const bare = await bn({ secrets: { ...FAKE_BINANCE, ...FAKE_TESTNET, "binance.testnet-b.note": "x" } });
    expect(await tool(bare, "order", LIMIT, "testnet-b")).toMatchObject({ ok: false, cause: "not_configured", next_steps: [`secret_request("binance", account="testnet-b")`] });
    expect(bare.requests).toHaveLength(0);
    expect(await tool(bare, "order", { ...LIMIT, market: "pm_um" }, "testnet-b")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("Portfolio Margin has no testnet") });
  });

  it("testnetx is not of the testnet family and is refused as an account", async () => {
    const core = await bn({ secrets: { ...FAKE_BINANCE, "binance.testnetx.api_key": "fakeOtherKey000001" } });
    expect(await tool(core, "ticker", { symbol: "BTCUSDT" }, "testnetx")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("testnet_<x>") });
    expect(core.requests).toHaveLength(0);
  });

  it("only the testnet profile is accepted as an account", async () => {
    const core = await bn({ secrets: { ...FAKE_BINANCE, "binance.main.api_key": "fakeOtherKey000001" } });
    expect(await tool(core, "ticker", { symbol: "BTCUSDT" }, "main")).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringContaining("testnet") });
    expect(core.requests).toHaveLength(0);
  });

  describe("effects: testnet hosts are writes, live hosts trades", () => {
    const LIVE = ["https://api.binance.com", "https://fapi.binance.com", "https://dapi.binance.com", "https://papi.binance.com"];
    const TESTNET = ["https://testnet.binance.vision", "https://demo-fapi.binance.com", "https://demo-dapi.binance.com"];
    const PATHS = ["/api/v3/order", "/fapi/v1/order", "/dapi/v1/order", "/papi/v1/um/order", "/api/v3/openOrders", "/fapi/v1/batchOrders", "/sapi/v1/capital/withdraw/apply"];
    const classify = (core: Core, origin: string, method: string, path: string) => core.effects.classify({ origin, method, path, connector: "binance" }).effect;

    it("orders, cancels and transfers on a live origin are trades; on a testnet origin writes", async () => {
      const core = await bn();
      for (const path of PATHS) {
        for (const method of ["POST", "PUT", "DELETE"]) {
          for (const o of LIVE) expect(classify(core, o, method, path), `${method} ${o}${path}`).toBe("trade");
          for (const o of TESTNET) expect(classify(core, o, method, path), `${method} ${o}${path}`).toBe("write");
        }
        for (const o of [...LIVE, ...TESTNET]) expect(classify(core, o, "GET", path), `GET ${o}${path}`).toBe("read");
      }
    });

    it("a test order (/order/test, spot and um) is a read on the live hosts; nothing near it is", async () => {
      const core = await bn();
      expect(classify(core, LIVE[0]!, "POST", "/api/v3/order/test")).toBe("read");
      expect(classify(core, LIVE[1]!, "POST", "/fapi/v1/order/test")).toBe("read");
      for (const [o, path] of [
        [LIVE[2]!, "/dapi/v1/order/test"], [LIVE[3]!, "/papi/v1/um/order/test"], [LIVE[1]!, "/fapi/v1/order/test/"],
        [LIVE[1]!, "/fapi/v1/order/test/../../order"], [LIVE[1]!, "/fapi/v1/order/tests"], [LIVE[0]!, "/api/v3/orderList/test"],
      ] as const) expect(classify(core, o, "POST", path), `${o}${path}`).toBe("trade");
      expect(classify(core, LIVE[1]!, "DELETE", "/fapi/v1/order/test")).toBe("trade");
    });

    it("a user override cannot lower a live order below trade; the testnet rules stay host-bound", async () => {
      const text = readFileSync(join(REPO_CONNECTORS, "binance", "connector.yaml"), "utf8")
        .replace(/^effects:[\s\S]*?(?=^cache:)/m, "effects:\n  - { match: { method: \"POST|PUT|DELETE\" }, effect: write }\n\n");
      const core = await bn({ user: { "binance.yaml": text } });
      expect(core.registry.errors().filter((e) => e.id === "binance")).toEqual([]);
      expect(core.registry.get("binance")!.builtin).toBe(false);
      for (const o of LIVE) expect(classify(core, o, "POST", "/fapi/v1/order"), o).toBe("trade");
      for (const o of TESTNET) expect(classify(core, o, "POST", "/fapi/v1/order"), o).toBe("write");
    });

    it("a test order is sent at once as a read without approval, on spot and um", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      for (const [market, host, path] of [["um", "fapi.binance.com", "/fapi/v1/order/test"], ["spot", "api.binance.com", "/api/v3/order/test"]] as const) {
        const env = await tool(core, "order", { ...LIMIT, market, test: true });
        expect(env, market).toMatchObject({ ok: true, effect: "read" });
        const sent = orderRequests(core).at(-1)!;
        expect([sent.method, sent.url.hostname, sent.url.pathname]).toEqual(["POST", host, path]);
        signedOk(sent.url.search.slice(1), FAKE.BINANCE_API_SECRET);
      }
      expect(core.approvals.recent(10)).toEqual([]);
    });
  });

  describe("trade descriptions", () => {
    // The description without its details list (checked on its own below).
    const describeOf = async (core: Core, args: Record<string, unknown>) => {
      const { details: _details, ...rest } = core.approvals.get(idOf(await tool(core, "order", args)))!.description;
      return rest;
    };

    it("LIMIT: price x quantity in the quote asset", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      expect(await describeOf(core, { ...LIMIT, market: "spot", symbol: "ETHBTC", quantity: "2", price: "0.05" }))
        .toEqual({ kind: "order", summary: "BUY 2 ETHBTC LIMIT @ 0.05 GTC (spot, live)", amount: { currency: "BTC", value: 0.1 } });
      expect((await describeOf(core, { ...LIMIT, symbol: "BTCFDUSD", market: "spot" })).amount).toEqual({ currency: "FDUSD", value: 950 });
      expect((await describeOf(core, { ...LIMIT, symbol: "BTCUSDC", time_in_force: "IOC", reduce_only: true })))
        .toEqual({ kind: "order", summary: "BUY 0.010 BTCUSDC LIMIT @ 95000 IOC reduce-only (USD-M, live)", amount: { currency: "USDC", value: 950 } });
      expect((await describeOf(core, { ...LIMIT, market: "pm_um" })).summary).toBe("BUY 0.010 BTCUSDT LIMIT @ 95000 GTC (PM USD-M, live)");
    });

    it("MARKET: estimated from the current price read with ctx.get", async () => {
      const core = await bn({ secrets: FAKE_BINANCE, respond: (r) => (r.url.pathname.endsWith("/ticker/price") ? { status: 200, json: { symbol: "BTCUSDT", price: "50000.00" } } : undefined) });
      expect(await describeOf(core, { symbol: "BTCUSDT", side: "SELL", type: "MARKET", quantity: "0.002" }))
        .toEqual({ kind: "order", summary: "SELL 0.002 BTCUSDT MARKET (USD-M, live)", amount: { currency: "USDT", value: 100, estimated: true } });
      const price = core.requests.filter((r) => r.url.pathname.endsWith("/ticker/price"));
      expect(price.map((r) => `${r.url.hostname}${r.url.pathname}?${r.url.searchParams.get("symbol")}`)).toEqual(["fapi.binance.com/fapi/v1/ticker/price?BTCUSDT"]);
      expect((await describeOf(core, { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "0.002", market: "spot" })).amount).toEqual({ currency: "USDT", value: 100, estimated: true });
      expect(core.requests.at(-2)!.url.hostname).toBe("api.binance.com");
    });

    it("MARKET without a usable price, coin-margined orders and unknown quote assets have no amount", async () => {
      const core = await bn({ secrets: FAKE_BINANCE, respond: (r) => (r.url.pathname.endsWith("/ticker/price") ? { status: 500, json: { msg: "down" } } : undefined) });
      expect((await describeOf(core, { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1" })).amount).toBeUndefined();
      const cm = await describeOf(core, { ...LIMIT, symbol: "BTCUSD_PERP", market: "cm", quantity: "3" });
      expect(cm).toEqual({ kind: "order", summary: "BUY 3 BTCUSD_PERP LIMIT @ 95000 GTC (COIN-M, live)" });
      expect((await describeOf(core, { ...LIMIT, market: "pm_cm", symbol: "BTCUSD_PERP" })).amount).toBeUndefined();
      expect((await describeOf(core, { ...LIMIT, symbol: "BTCTRY", market: "spot" })).amount).toBeUndefined();
    });

    it("a price, quantity or quoteOrderQty that is not one positive number gives no amount (raw send)", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const send = async (path: string, params: Record<string, unknown>) => {
        const { details: _details, ...rest } = core.approvals.get(idOf(await core.pipeline.call({ connector: "binance", method: "POST", path, params }, SEND)))!.description;
        return rest;
      };
      const base = { symbol: "BTCUSDT", side: "BUY", type: "LIMIT", timeInForce: "GTC" };
      const bad = await send("/fapi/v1/order", { ...base, quantity: "1", price: "abc" });
      expect(bad).toEqual({ kind: "order", summary: "BUY 1 BTCUSDT LIMIT @ abc GTC (USD-M, live)" });
      // a repeated key is shown joined ("1,2"): not a number
      expect((await send("/fapi/v1/order?price=5&price=6", { ...base, quantity: "1" })).amount).toBeUndefined();
      expect((await send("/fapi/v1/order?quantity=1&quantity=2", { ...base, price: "5" })).amount).toBeUndefined();
      expect((await send("/api/v3/order", { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "abc" })).amount).toBeUndefined();
      expect((await send("/api/v3/order", { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quoteOrderQty: "100" })).amount).toEqual({ currency: "USDT", value: 100 });
    });

    it("in auto mode a LIMIT order within the limit is sent at once; a coin-margined one waits for a person", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      await core.tradeSettings.set({ approval: "auto", order_limits: { USDT: 1000 }, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session" });
      expect(await tool(core, "order", LIMIT)).toMatchObject({ ok: true, effect: "trade" });
      expect(await tool(core, "order", { ...LIMIT, symbol: "BTCUSD_PERP", market: "cm" })).toMatchObject({ ok: false, cause: "needs_approval" });
      expect(orderRequests(core)).toHaveLength(1);
    });

    it("cancel: kind cancel, no amount, names the order", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const env = await tool(core, "cancel", { symbol: "btcusdt", order_id: "123456789012345678" });
      expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
      expect(core.approvals.get(idOf(env))!.description).toEqual({
        kind: "cancel", summary: "CANCEL BTCUSDT order 123456789012345678 (USD-M, live)", details: [{ name: "recvWindow", value: "5000" }],
      });
      const env2 = await tool(core, "cancel", { symbol: "ETHUSDT", market: "spot", client_order_id: "apabc" });
      expect(core.approvals.get(idOf(env2))!.description).toMatchObject({ kind: "cancel", summary: "CANCEL ETHUSDT client order apabc (spot, live)" });
    });

    it("only a DELETE of an order-cancel path is a cancel; any other DELETE is other and is never auto-approved", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      await core.tradeSettings.set({ approval: "auto", order_limits: { USDT: 1000 }, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session" });
      const del = (path: string, params: Record<string, unknown> = { symbol: "BTCUSDT" }) => core.pipeline.call({ connector: "binance", method: "DELETE", path, params }, SEND);
      // an API key's IP list is not an order: it waits for a person, kind other
      const ip = await del("/sapi/v1/sub-account/subAccountApi/ipRestriction/ipList", { email: "sub@example.test", subAccountApiKey: "x", ipAddress: "1.2.3.4" });
      expect(ip).toMatchObject({ ok: false, cause: "needs_approval", approval: { status: "pending" } });
      expect(core.approvals.get(idOf(ip))!.description.kind).toBe("other");
      // order cancels (one, all open, a batch, an order list, algo orders; a trailing slash too) are cancels: auto-approved
      for (const path of ["/fapi/v1/allOpenOrders", "/api/v3/openOrders", "/fapi/v1/batchOrders", "/api/v3/orderList", "/sapi/v1/algo/futures/order",
        "/papi/v1/um/conditional/order", "/fapi/v1/algoOrder", "/dapi/v1/order/"]) {
        const env = await del(path);
        expect(env, path).toMatchObject({ ok: true, effect: "trade" });
        expect(core.approvals.recent(1)[0]!.description.kind, path).toBe("cancel");
      }
      // a DELETE of some other path that merely contains "order" is not a cancel either
      const other = await del("/sapi/v1/margin/isolated/orderSettings");
      expect(other).toMatchObject({ ok: false, cause: "needs_approval" });
      expect(core.approvals.get(idOf(other))!.description.kind).toBe("other");
    });

    it("a MARKET order's price says nothing about its cost: no price x quantity amount, the quote estimate is used", async () => {
      const send = async (core: Core, params: Record<string, unknown>) =>
        core.approvals.get(idOf(await core.pipeline.call({ connector: "binance", method: "POST", path: "/fapi/v1/order", params }, SEND)))!.description;
      const quoted = await bn({ secrets: FAKE_BINANCE, respond: (r) => (r.url.pathname.endsWith("/ticker/price") ? { status: 200, json: { symbol: "BTCUSDT", price: "50000" } } : undefined) });
      const market = { symbol: "BTCUSDT", side: "BUY", type: "MARKET", quantity: "1", price: "0.01" };
      expect((await send(quoted, market)).amount).toEqual({ currency: "USDT", value: 50000, estimated: true });
      // without a quote there is no amount at all (so no auto approval), never 0.01 x 1
      const unquoted = await bn({ secrets: FAKE_BINANCE, respond: (r) => (r.url.pathname.endsWith("/ticker/price") ? { status: 500, json: {} } : undefined) });
      await unquoted.tradeSettings.set({ approval: "auto", order_limits: { USDT: 1000 }, transfer_limits: {}, daily_max: 20, expiry_s: 300, chat_approval: "any_session" });
      const env = await unquoted.pipeline.call({ connector: "binance", method: "POST", path: "/fapi/v1/order", params: market }, SEND);
      expect(env).toMatchObject({ ok: false, cause: "needs_approval" });
      expect(unquoted.approvals.get(idOf(env))!.description.amount).toBeUndefined();
      // limit-type orders with a price keep price x quantity (futures STOP / TAKE_PROFIT, spot LIMIT_MAKER)
      for (const type of ["STOP", "TAKE_PROFIT", "LIMIT_MAKER", "STOP_LOSS_LIMIT"]) {
        expect((await send(quoted, { ...market, type, price: "100", stopPrice: "99" })).amount, type).toEqual({ currency: "USDT", value: 100 });
      }
      // spot TAKE_PROFIT is a market order with a trigger: its price is estimated from the quote, never price x quantity
      const spotEnv = await quoted.pipeline.call({ connector: "binance", method: "POST", path: "/api/v3/order", params: { ...market, type: "TAKE_PROFIT", price: "100", stopPrice: "99" } }, SEND);
      expect(quoted.approvals.get(idOf(spotEnv))!.description.amount).toEqual({ currency: "USDT", value: 50000, estimated: true });
      // a futures modify (PUT, no type: only limit orders can be modified) is price x quantity, not an estimate
      const amend = await quoted.pipeline.call({ connector: "binance", method: "PUT", path: "/fapi/v1/order", params: { symbol: "BTCUSDT", side: "BUY", orderId: "1", quantity: "2", price: "100" } }, SEND);
      expect(quoted.approvals.get(idOf(amend))!.description.amount).toEqual({ currency: "USDT", value: 200 });
      // a STOP_MARKET with a stray price is estimated from the quote too
      expect((await send(quoted, { ...market, type: "STOP_MARKET", stopPrice: "49000" })).amount).toEqual({ currency: "USDT", value: 50000, estimated: true });
    });

    it("every field the summary does not state is listed in details, sorted; signatures and timestamps are not", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const env = await core.pipeline.call({
        connector: "binance", method: "POST", path: "/fapi/v1/order",
        params: { symbol: "BTCUSDT", side: "SELL", type: "STOP", quantity: "1", price: "90000", stopPrice: "91000", positionSide: "SHORT",
          workingType: "MARK_PRICE", priceMatch: "NONE", timeInForce: "GTC", closePosition: "false", reduceOnly: "false" },
      }, SEND);
      const d = core.approvals.get(idOf(env))!.description;
      expect(d.summary).toBe("SELL 1 BTCUSDT STOP @ 90000 GTC (USD-M, live)");
      expect(d.details!.map((x) => x.name)).toEqual(["closePosition", "newClientOrderId", "positionSide", "priceMatch", "recvWindow", "reduceOnly", "stopPrice", "workingType"]);
      expect(d.details).toContainEqual({ name: "stopPrice", value: "91000" });
      expect(d.details).toContainEqual({ name: "reduceOnly", value: "false" });
      const text = JSON.stringify(d);
      for (const hidden of ["signature", "timestamp", FAKE.BINANCE_API_KEY, FAKE.BINANCE_API_SECRET]) expect(text).not.toContain(hidden);
    });
  });

  describe("cancel and order status", () => {
    it("binance_cancel sends DELETE on the market's order path with orderId or origClientOrderId, after approval", async () => {
      const core = await bn({ secrets: FAKE_BINANCE });
      const env = await tool(core, "cancel", { symbol: "btcusdt", market: "pm_um", order_id: 42 });
      expect(orderRequests(core)).toHaveLength(0);
      await core.approvals.decide(idOf(env), "approve", "admin");
      const sent = orderRequests(core).at(-1)!;
      expect([sent.method, sent.url.hostname, sent.url.pathname]).toEqual(["DELETE", "papi.binance.com", "/papi/v1/um/order"]);
      expect(sent.url.search.slice(1).startsWith("symbol=BTCUSDT&orderId=42&recvWindow=5000")).toBe(true);
      expect(sent.url.searchParams.has("newClientOrderId")).toBe(false);
      const env2 = await tool(core, "cancel", { symbol: "BTCUSDT", market: "spot", client_order_id: "apxyz" });
      await core.approvals.decide(idOf(env2), "approve", "admin");
      const sent2 = orderRequests(core).at(-1)!;
      expect([sent2.method, sent2.url.pathname, sent2.url.searchParams.get("origClientOrderId")]).toEqual(["DELETE", "/api/v3/order", "apxyz"]);
    });

    it.each<[string, Record<string, unknown>]>([
      ["neither id", { symbol: "BTCUSDT" }],
      ["both ids", { symbol: "BTCUSDT", order_id: 1, client_order_id: "x" }],
      ["a fractional order id", { symbol: "BTCUSDT", order_id: 1.5 }],
      ["an order id beyond 2^53 as a number", { symbol: "BTCUSDT", order_id: 2 ** 60 }],
      ["an order id with letters", { symbol: "BTCUSDT", order_id: "12a" }],
      ["a bad client order id", { symbol: "BTCUSDT", client_order_id: "a b" }],
    ])("cancel and order status refuse %s before any request", async (_label, args) => {
      const core = await bn({ secrets: FAKE_BINANCE });
      for (const name of ["cancel", "order_status"]) {
        expect(await tool(core, name, args), name).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/order_id|client_order_id/) });
      }
      expect(core.requests).toHaveLength(0);
    });

    it("binance_order_status is a read: GET on the order path, sent at once", async () => {
      const core = await bn({ secrets: FAKE_BINANCE, respond: (r) => (r.url.pathname === "/dapi/v1/order" ? { status: 200, json: { status: "FILLED", updateTime: 1_700_000_000_000 } } : undefined) });
      const env = await tool(core, "order_status", { symbol: "btcusd_perp", market: "cm", client_order_id: "ap123" });
      expect(env).toMatchObject({ ok: true, effect: "read", data: { status: "FILLED" } });
      const sent = orderRequests(core).at(-1)!;
      expect([sent.method, sent.url.hostname, sent.url.pathname]).toEqual(["GET", "dapi.binance.com", "/dapi/v1/order"]);
      expect(sent.url.searchParams.get("symbol")).toBe("BTCUSD_PERP");
      expect(sent.url.searchParams.get("origClientOrderId")).toBe("ap123");
      expect((env.as_of as { utc: string }).utc).toContain("2023-11-14T22:13:20");
      expect(core.approvals.recent(10)).toEqual([]);
    });

    it("order and cancel are declared trade tools, order_status a read", async () => {
      const core = await bn();
      const tools = core.registry.get("binance")!.module.tools!;
      expect([tools.order!.effect, tools.cancel!.effect, tools.order_status!.effect ?? "read"]).toEqual(["trade", "trade", "read"]);
    });
  });

  describe("unclear outcomes", () => {
    it("a timeout after approval is outcome_unknown, never re-sent, with a binance_order_status next step", async () => {
      const core = await bn({
        secrets: FAKE_BINANCE,
        respond: (r) => { if (r.url.pathname === "/fapi/v1/order") throw new DOMException("The operation timed out.", "TimeoutError"); return undefined; },
      });
      const env = await tool(core, "order", LIMIT);
      const id = idOf(env);
      const a = await core.approvals.decide(id, "approve", "admin");
      expect(a).toMatchObject({ status: "failed", result: { ok: false, cause: "outcome_unknown" } });
      expect(orderRequests(core)).toHaveLength(1);
      const steps = a.result!.next_steps as string[];
      expect(steps[0]).toBe(`binance_order_status({"symbol":"BTCUSDT","market":"um","client_order_id":"ap${id}"})`);
      expect(steps.join(" ")).toContain(id);
    });

    it("a 503 on a cancel is outcome_unknown and the next step looks the cancelled order up", async () => {
      const core = await bn({ secrets: FAKE_BINANCE, respond: (r) => (r.url.pathname === "/api/v3/order" ? { status: 503, json: { code: -1007, msg: "Timeout waiting for response from backend server." } } : undefined) });
      const env = await tool(core, "cancel", { symbol: "BTCUSDT", market: "spot", client_order_id: "apold1" });
      const a = await core.approvals.decide(idOf(env), "approve", "admin");
      expect(a).toMatchObject({ status: "failed", result: { cause: "outcome_unknown", http_status: 503 } });
      expect(orderRequests(core)).toHaveLength(1);
      expect((a.result!.next_steps as string[])[0]).toBe(`binance_order_status({"symbol":"BTCUSDT","market":"spot","client_order_id":"apold1"})`);
      const byId = await tool(core, "cancel", { symbol: "BTCUSDT", market: "spot", order_id: 7 });
      const b = await core.approvals.decide(idOf(byId), "approve", "admin");
      expect((b.result!.next_steps as string[])[0]).toBe(`binance_order_status({"symbol":"BTCUSDT","market":"spot","order_id":"7"})`);
    });
  });
});
