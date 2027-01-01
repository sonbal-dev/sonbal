import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const as = (description: string, given: string, args: Record<string, unknown> = {}, more: Record<string, InputField> = {}) => {
  const r = validateInput({ x: { type: "string", description }, market: { type: "string" }, ...more }, { x: given, ...args });
  return r.ok ? r.value.x : r.errors.join("; ");
};

describe("a coin said as people say it, written as the field's own example is", () => {
  it("each exchange's way, by ticker and by Korean name, one or several", () => {
    for (const [example, out] of [["e.g. BTCUSDT", "ETHUSDT"], ["e.g. KRW-BTC", "KRW-ETH"], ["e.g. BTC-USDT (spot) or BTC-USDT-SWAP", "ETH-USDT"], ["e.g. BTC-USDT-SWAP", "ETH-USDT-SWAP"],
      ["e.g. BTC_USDT", "ETH_USDT"], ["e.g. btc_usd, eth_usd", "eth_usd"]] as const) for (const said of ["ETH", "eth", "이더리움"]) expect(as(example, said), example).toBe(out);
    expect(as("Market codes joined with ',', e.g. KRW-BTC,KRW-ETH", "비트코인, XRP")).toBe("KRW-BTC,KRW-XRP");
    expect(as("CoinGecko ids joined with ',', e.g. bitcoin,ethereum", "비트코인,ETH,some-coin")).toBe("bitcoin,ethereum,some-coin");
    expect(as("The coin, e.g. BTC, ETH, SOL", "솔라나")).toBe("SOL"); expect(as("The coin, e.g. BTC, ETH, SOL", "kBONK")).toBe("kBONK");
  });
  it("what may be a pair already, and a contract paid in the coin, stays as it is", () => {
    for (const s of ["ETHUSDT", "ETHBTC", "WBTC", "BTCUSDC", "BTCUSD_PERP", "BTCPERP"]) expect(as("e.g. BTCUSDT", s)).toBe(s);
    for (const s of ["KRW-ETH", "USDT-ETH", "BTC-ETH"]) expect(as("e.g. KRW-BTC", s)).toBe(s);
    expect(as("e.g. BTCUSDT (cm: BTCUSD_PERP)", "BTC", { market: "cm" })).toBe("BTC");
  });
  it("nothing is guessed in an order or a cancel", () => {
    expect(as("e.g. KRW-BTC", "BTC", {}, { side: { type: "string" } })).toBe("BTC"); expect(as("e.g. KRW-BTC", "BTC", {}, { uuid: { type: "string" } })).toBe("BTC");
  });
  it("a Korean name where a ticker is wanted is refused before anything is sent", () => {
    expect(as("e.g. AAPL", "테슬라")).toMatch(/takes the ticker of a stock, such as AAPL, not its name "테슬라"/); expect(as("e.g. AAPL", "tsla")).toBe("tsla");
  });
});

it("a day without its zeros, and a country by its name", () => {
  expect(as("First day, YYYY-MM-DD", "2026-12-1")).toBe("2026-12-01"); expect(as("First day, YYYY-MM-DD", "2026/1/5")).toBe("2026-01-05"); expect(as("YYYYMMDD", "2026.12.1")).toBe("20261201");
  expect(as("ISO2/ISO3 code, several joined with ';' (KR;US), or all", "한국;USA;베트남")).toBe("KR;USA;VN"); expect(as("ISO2/ISO3 code, several joined with ';' (KR;US), or all", "all")).toBe("all");
});

it("the real tools send the code: Binance's funding of BTC, Upbit's 비트코인, ECB's and ECOS's days; Finnhub's 0 is no price", async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, secrets: { "ecos.default.api_key": "k", "finnhub.default.api_key": "k" },
    respond: (r) => ({ status: 200, json: r.url.hostname.includes("finnhub") ? { c: 0, d: null, dp: null, h: 0, l: 0, o: 0, pc: 0, t: 0 } : [] }) });
  try {
    const run = async (id: string, tool: string, args: Record<string, unknown>) => core.registry.get(id)!.module.tools![tool]!.handler(args, core.pipeline.context(id, undefined, GET));
    await run("binance", "funding_history", { symbol: "BTC", start: "2026/12/1", end: "2026/12/2" });
    expect(core.requests.at(-1)!.url.searchParams.get("symbol")).toBe("BTCUSDT"); expect(core.requests.at(-1)!.url.searchParams.get("startTime")).toBe(String(Date.UTC(2026, 11, 1)));
    await run("upbit", "ticker", { markets: "비트코인" }); expect(core.requests.at(-1)!.url.searchParams.get("markets")).toBe("KRW-BTC");
    await run("ecb", "series", { flow: "EXR", key: "D.USD.EUR.SP00.A", start: "2026/12/01", end: "2026.12.4" }); expect(core.requests.at(-1)!.url.search).toMatch(/startPeriod=2026-12-01.*endPeriod=2026-12-04/);
    await run("ecos", "series", { stat_code: "731Y001", cycle: "D", items: "0000001", start: "2026-12-01", end: "2026-12-04" }); expect(core.requests.at(-1)!.url.pathname).toContain("/D/20261201/20261204/");
    expect(await run("finnhub", "quote", { symbol: "ZZZZ" })).toMatchObject({ ok: false, error: expect.stringContaining("no price for this symbol") });
  } finally { await core.close(); }
});
