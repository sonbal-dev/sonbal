import { beforeEach, describe, expect, it } from "vitest";
import { binanceSign, resetBinanceClock } from "../../connectors/binance/index.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { render } from "../../src/core/envelope.js";
import { FAKE, FAKE_BINANCE } from "../helpers/fixtures.js";
import { fakeClock } from "../helpers/clock.js";
import { GET, REPO_CONNECTORS, SEND, testCore, type TestCoreOptions } from "../helpers/test-core.js";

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

  it("signs again after waiting for a slot: the time in a signature is not older than a second", async () => {
    const clock = fakeClock(), late: number[] = [];
    const core = await bn({ clock, secrets: FAKE_BINANCE, config: "limits:\n  binance: \"1/20s\"\n",
      respond: (req) => { if (req.url.pathname.endsWith("/time")) return { status: 200, json: { serverTime: clock.now() } }; if (req.url.pathname === "/papi/v1/balance") { late.push(clock.now() - Number(req.url.searchParams.get("timestamp"))); return { status: 200, json: [] }; } return undefined; } });
    for (let i = 0; i < 3; i++) expect((await call(core, "/papi/v1/balance")).ok).toBe(true);
    expect(Math.max(...clock.slept)).toBeGreaterThan(5000);
    expect(late.map((ms) => Math.abs(ms) <= 1000)).toEqual([true, true, true]);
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
      expect(u.searchParams.get("endTime")).toBe(String(Date.UTC(2026, 0, 6) - 1));   // all of the last day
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
      // Without a start Binance gives 500 at most, whatever limit says: they stood as all there is.
      const few = await bn({ respond: () => ({ status: 200, json: all.slice(-500) }) });
      expect((await run(few, "funding_history", { symbol: "BTCUSDT", limit: 1000 })).note).toMatch(/1000 rows were asked for and the newest 500 came.*give start/);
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
        cm_positions: "/papi/v1/cm/positionRisk", um_account: "/papi/v2/um/account", cm_account: "/papi/v1/cm/account", um_open_orders: "/papi/v1/um/openOrders",
        um_conditional_orders: "/papi/v1/um/algo/openAlgoOrders", cm_open_orders: "/papi/v1/cm/openOrders", cm_conditional_orders: "/papi/v1/cm/algo/openAlgoOrders",
      };
      for (const [section, path] of Object.entries(paths)) {
        const env = await run(core, "pm_account", { section, asset: "usdt", symbol: "btcusdt" });
        expect(env.ok, section).toBe(true);
        const u = last(core).url;
        expect([u.hostname, u.pathname], section).toEqual(["papi.binance.com", path]);
        expect(u.searchParams.get("asset"), section).toBe(section === "balance" ? "USDT" : null);
        expect(u.searchParams.get("symbol"), section).toBe(/positions|orders/.test(section) ? "BTCUSDT" : null);
        expect(env.frequency).toBe("snapshot");
        expect(u.searchParams.has("signature"), section).toBe(true);
      }
      expect(await run(core, "pm_account", { section: "orders" })).toMatchObject({ ok: false, cause: "bad_request" });
    });

    it("COIN-M conditional orders come from the old address while the new one is not open", async () => {
      const core = await bn({ secrets: FAKE_BINANCE, respond: (r) => r.url.pathname.includes("/cm/algo/") ? { status: 405, json: { code: -4084, msg: "Method is not allowed currently. Upcoming soon." } } : { status: 200, json: [{ strategyId: 1 }] } });
      const env = await run(core, "pm_account", { section: "cm_conditional_orders" });
      expect(env).toMatchObject({ ok: true, data: [{ strategyId: 1 }] });
      expect(last(core).url.pathname).toBe("/papi/v1/cm/conditional/openOrders");
    });

    it("a failed call keeps its failure and gets no annotations", async () => {
      const core = await bn({ respond: () => ({ status: 200, json: { code: -1121, msg: "Invalid symbol." } }) });
      const env = await run(core, "depth", { symbol: "NOPE" });
      expect(env).toMatchObject({ ok: false });
      expect(env.as_of).toBeUndefined();
    });
  });
});
