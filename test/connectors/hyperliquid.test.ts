import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import type { FakeReply, Recorded } from "../helpers/fake-fetch.js";
import { GET, REPO_CONNECTORS, SEND, testCore } from "../helpers/test-core.js";

const hl = (o: { respond?: (r: Recorded) => FakeReply | undefined; config?: string } = {}) =>
  testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, ...o });
type TestCore = Awaited<ReturnType<typeof hl>>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const info = async (core: TestCore, args: Record<string, unknown>): Promise<any> =>
  core.registry.get("hyperliquid")!.module.tools!.info!.handler(args, core.pipeline.context("hyperliquid", undefined, GET));

const META = { universe: [{ name: "BTC", maxLeverage: 40, szDecimals: 5 }, { name: "ETH", maxLeverage: 25 }] };
const CTXS = [{ funding: "0.0000125", openInterest: "321.5", markPx: "60001.5" }, { funding: "-0.00001", openInterest: "9", markPx: "3000" }];
const answer = (data: unknown) => (): FakeReply => ({ status: 200, json: data });

describe("hyperliquid_info", () => {
  it("takes days as well as epoch ms, also inside req", async () => {
    const core = await hl({ respond: answer([]) });
    await info(core, { type: "fundingHistory", coin: "ETH", startTime: "2026-12-01", endTime: "2026-12-05" });
    await info(core, { type: "candleSnapshot", req: { coin: "ETH", interval: "1d", startTime: "2026-12-01", endTime: 1796515200000 } });
    expect(core.requests.map((r) => JSON.parse(r.body!))).toEqual([
      { type: "fundingHistory", coin: "ETH", startTime: Date.UTC(2026, 11, 1), endTime: Date.UTC(2026, 11, 6) - 1 },
      { type: "candleSnapshot", req: { coin: "ETH", interval: "1d", startTime: Date.UTC(2026, 11, 1), endTime: 1796515200000 } }]);
  });
  it("metaAndAssetCtxs is merged by index into rows { name, maxLeverage, ...ctx } with a note", async () => {
    const core = await hl({ respond: answer([META, CTXS]) });
    const env = await info(core, { type: "metaAndAssetCtxs" });
    expect(env.ok).toBe(true);
    expect(env.data).toEqual([
      { name: "BTC", maxLeverage: 40, funding: "0.0000125", openInterest: "321.5", markPx: "60001.5" },
      { name: "ETH", maxLeverage: 25, funding: "-0.00001", openInterest: "9", markPx: "3000" },
    ]);
    expect(env.note).toMatch(/meta\.universe.*assetCtxs.*index/);
    expect(env.frequency).toBe("snapshot");
    expect(env.unit).toMatch(/fraction per hour/);
    expect(JSON.parse(core.requests[0]!.body!)).toEqual({ type: "metaAndAssetCtxs" });
  });

  it("lists of different lengths: rows up to the shorter one, and the note says how many were left out", async () => {
    const core = await hl({ respond: answer([{ universe: [...META.universe, { name: "SOL", maxLeverage: 20 }] }, CTXS]) });
    const env = await info(core, { type: "metaAndAssetCtxs" });
    expect((env.data as unknown[]).map((r) => (r as { name: string }).name)).toEqual(["BTC", "ETH"]);
    expect(env.note).toMatch(/3 perps in meta\.universe, 2 asset contexts: 1 left out/);
  });

  it("an answer that is not [meta, ctxs] is returned as it came, without a note", async () => {
    const core = await hl({ respond: answer({ unexpected: true }) });
    const env = await info(core, { type: "metaAndAssetCtxs" });
    expect(env.data).toEqual({ unexpected: true });
    expect(env.note).toBeUndefined();
  });

  it("other types are not merged and still carry frequency and unit", async () => {
    const core = await hl({ respond: answer({ BTC: "60000" }) });
    const env = await info(core, { type: "allMids" });
    expect(env.data).toEqual({ BTC: "60000" });
    expect(env.note).toBeUndefined();
    expect(env).toMatchObject({ frequency: "snapshot" });
  });

  it("params adds free-form body keys; the named fields win over a params key of the same name", async () => {
    const core = await hl({ respond: answer([]) });
    await info(core, { type: "fundingHistory", coin: "ETH", params: { startTime: 5, endTime: 9, coin: "BTC", aggregateByTime: true } });
    expect(JSON.parse(core.requests[0]!.body!)).toEqual({ type: "fundingHistory", startTime: 5, endTime: 9, coin: "ETH", aggregateByTime: true });
  });

  it("the old fixed fields still go as given, and only the given ones", async () => {
    const core = await hl({ respond: answer({}) });
    await info(core, { type: "candleSnapshot", req: { coin: "BTC", interval: "1h", startTime: 1 }, dex: "xyz" });
    expect(JSON.parse(core.requests[0]!.body!)).toEqual({ type: "candleSnapshot", req: { coin: "BTC", interval: "1h", startTime: 1 }, dex: "xyz" });
    expect(core.requests[0]!.method).toBe("POST");
  });

  it("fundingHistory goes on past the 500 rates of one answer, to the end of the period", async () => {
    const all = Array.from({ length: 1230 }, (_, i) => ({ coin: "BTC", fundingRate: "0.0000125", time: 1_700_000_000_000 + i * 3_600_000 }));
    const core = await hl({ respond: (r) => {
      const b = JSON.parse(r.body!) as { startTime: number; endTime?: number };
      return { status: 200, json: all.filter((x) => x.time >= b.startTime && x.time <= (b.endTime ?? Infinity)).slice(0, 500) };
    } });
    const env = await info(core, { type: "fundingHistory", coin: "BTC", startTime: all[0]!.time });
    expect(env.data).toEqual(all);
    expect(env.note).toBeUndefined();
    expect(core.requests.length).toBe(3);
    const part = await info(core, { type: "fundingHistory", coin: "BTC", startTime: all[0]!.time, endTime: all[599]!.time });
    expect((part.data as unknown[]).length).toBe(600);
  });

  it("a missing type is bad_request and sends nothing", async () => {
    const core = await hl();
    const env = await info(core, {});
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(core.requests).toEqual([]);
  });

  it("a failed call is returned as it is", async () => {
    const core = await hl({ respond: () => ({ status: 500, text: "boom" }) });
    const env = await info(core, { type: "metaAndAssetCtxs" });
    expect(env.ok).toBe(false);
    expect(env.note).toBeUndefined();
  });

  it("is a read under policy.writes: deny", async () => {
    const core = await hl({ respond: answer([META, CTXS]), config: "policy:\n  writes: deny\n" });
    const env = await info(core, { type: "metaAndAssetCtxs" });
    expect(env).toMatchObject({ ok: true, effect: "read" });
    expect(core.requests).toHaveLength(1);
  });
});

describe("ctx.get with method", () => {
  const ctxOf = (core: TestCore) => core.pipeline.context("hyperliquid", undefined, GET);

  it("sends a POST that classifies as a read, under policy.writes: deny", async () => {
    const core = await hl({ respond: answer({ BTC: "1" }), config: "policy:\n  writes: deny\n" });
    const env = await ctxOf(core).get("hyperliquid", "/info", { method: "POST", body: { type: "allMids" } });
    expect(env).toMatchObject({ ok: true, effect: "read" });
    expect([core.requests[0]!.method, JSON.parse(core.requests[0]!.body!)]).toEqual(["POST", { type: "allMids" }]);
  });

  it("still refuses what is not a read, sending nothing", async () => {
    const core = await hl();
    const env = await ctxOf(core).get("hyperliquid", "/exchange", { method: "POST", body: { action: {} } });
    expect(env).toMatchObject({ ok: false, cause: "bad_request" });
    expect(env.error).toMatch(/classified as trade.*read mode/);
    expect(core.requests).toEqual([]);
  });

  it("without method it is a GET as before", async () => {
    const core = await hl();
    await ctxOf(core).get("bybit", "/v5/market/time");
    expect(core.requests[0]!.method).toBe("GET");
  });
});

describe("old gateway refusal cases: hyperliquid POST is for /info only (post_query_only_hyperliquid_info)", () => {
  const post = (path: string) => ({ connector: "hyperliquid", method: "POST", path, body: { type: "allMids" } });
  it.each(["/info/../exchange", "http://api.hyperliquid.xyz/info", "https://evil.example/info", "//evil.example/info", "/info/%2e%2e/exchange"])(
    "get and send both refuse %s and send nothing",
    async (path) => {
      const core = await hl();
      expect(await core.pipeline.call(post(path), GET)).toMatchObject({ ok: false, cause: "bad_request" });
      expect(await core.pipeline.call(post(path), SEND)).toMatchObject({ ok: false, cause: "bad_request" });
      expect(core.requests).toHaveLength(0);
    },
  );
  it("a Binance order path on the hyperliquid host is not a read: get refuses it, send holds it, nothing sent", async () => {
    const core = await hl();
    expect(await core.pipeline.call(post("/fapi/v1/order"), GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/classified as trade/) });
    expect(await core.pipeline.call(post("/fapi/v1/order"), SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(core.requests).toHaveLength(0);
  });
  it("POST /exchange: get refuses it, send holds it as a trade, nothing sent", async () => {
    const core = await hl();
    expect(await core.pipeline.call(post("/exchange"), GET)).toMatchObject({ ok: false, cause: "bad_request", error: expect.stringMatching(/classified as trade/) });
    expect(await core.pipeline.call(post("/exchange"), SEND)).toMatchObject({ ok: false, cause: "needs_approval", effect: "trade" });
    expect(core.requests).toHaveLength(0);
  });
  it("the code tool hyperliquid_info only posts to /info", async () => {
    const core = await hl({ respond: answer({}) });
    await info(core, { type: "allMids" });
    expect(core.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(["POST /info"]);
  });
});
