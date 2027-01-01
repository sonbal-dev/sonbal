import { describe, expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { registerCoreTools, type AdminLinks } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, text } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

const day = 86_400_000, a = 1704067200000;
const bars = (n: number) => Array.from({ length: n }, (_, i) => [a + i * day, "1", "2", "1", String(i), "5", a + i * day + day - 1, "9", 3, "1", "1", "0"]);
const links: AdminLinks = { secretUrl: () => "x", open: async () => true, adminUrl: () => "x", approvalUrl: () => "x" };
async function open(respond: (url: URL) => unknown) {
  const c = await connect({ core: { builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (r) => ({ status: 200, json: respond(r.url) as never }) },
    register: (ts, k) => registerCoreTools(ts, k, links, { pid: 1, version: VERSION, started: 0, sessions: () => [] }) });
  return async (args: Record<string, unknown>) => JSON.parse(text(await c.call("get", { fmt: "json", ...args })));
}

describe("a list cut at the number of rows an address gives at once", () => {
  it("is told as a part, also to a filter and in its sums", async () => {
    const get = await open(() => bars(500)), three = { connector: "binance", path: "/api/v3/klines", params: { symbol: "BTCUSDT", interval: "1d", startTime: a, endTime: a + 1095 * day } };
    const page = (await get(three)).page;
    expect(page.not_all).toMatch(/^these are 500 rows, and the provider may have more: 500 is a number at which such an address cuts its list, so this is most likely NOT everything of the period asked for.*send limit.*crypto_ohlcv/);
    expect((await get({ ...three, where: { order_by: "close desc 1" } })).page.where_note).toMatch(/looked at the 500 rows of this one call only, NOT at any the provider has beyond them/);
  });
  it("with a number of rows asked for: only when a period was asked for too", async () => {
    const get = await open((u) => bars(Number(u.searchParams.get("limit"))));
    expect((await get({ connector: "binance", path: "/api/v3/klines", params: { symbol: "BTCUSDT", interval: "1d", limit: 200 } })).page?.not_all).toBeUndefined();
    expect((await get({ connector: "binance", path: "/api/v3/klines", params: { symbol: "BTCUSDT", interval: "1d", limit: 1000, startTime: a } })).page.not_all).toMatch(/1000 is a number/);
  });
  it("any other number of rows is the whole list, and a small one where the address takes a size", async () => {
    const get = await open((u) => (u.pathname.includes("openInterestHist") ? Array.from({ length: 30 }, (_, i) => ({ timestamp: i, sumOpenInterest: "1" })) : bars(363)));
    expect((await get({ connector: "binance", path: "/api/v3/klines", params: { symbol: "BTCUSDT", interval: "1d", startTime: a } })).page?.not_all).toBeUndefined();
    expect((await get({ connector: "binance", path: "/futures/data/openInterestHist", params: { symbol: "BTCUSDT", period: "1h" } })).page.not_all).toMatch(/30 is a number/);
  });
  it("World Bank's total and FRED's count are the provider's own word", async () => {
    const get = await open(() => [{ page: 1, pages: 4, per_page: 50, total: 198 }, Array.from({ length: 50 }, (_, i) => ({ date: String(i), value: i }))]);
    expect((await get({ connector: "worldbank", path: "/v2/country/KR/indicator/X", params: { format: "json" } })).page.not_all).toMatch(/50 of the 198 rows/);
  });
});
