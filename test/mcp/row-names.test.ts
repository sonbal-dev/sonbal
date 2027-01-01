import { expect, it } from "vitest";
import type { ConnectorDef } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { withRowNames } from "../../src/mcp/tools/row-names.js";
import { registerCoreTools } from "../../src/mcp/tools/index.js";
import { VERSION } from "../../src/version.js";
import { connect, data } from "../helpers/mcp.js";
import { REPO_CONNECTORS } from "../helpers/test-core.js";

// As OKX and Gate answer: the close is fifth here and third there.
const OKX = [["1798765200000", "1594.81", "1596.2", "1586.06", "1588.94", "2655.62", "4225212.6", "4225212.6", "0"], ["1798761600000", "1599.54", "1604.24", "1593", "1594.63", "2251.65", "3600586.2", "3600586.2", "1"]];
const GATE = [["1798675200", "717745015.18", "49381.2", "51715.9", "48867.1", "49995.3", "14216.55", "true"]];

it("candles keep the provider's shape, with the names told, until columns are asked for by name", async () => {
  const c = await connect({
    core: {
      builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES,
      respond: (r) => ({ status: 200, json: r.url.hostname.includes("okx") ? { code: "0", msg: "", data: OKX } : GATE }),
    },
    route: "local",
    register: (ts, core) => registerCoreTools(ts, core, { secretUrl: () => "", open: async () => true, adminUrl: () => "", approvalUrl: () => "" }, { pid: 1, version: VERSION, started: 0, sessions: () => 1 } as never),
  });
  const okx = { connector: "okx", path: "/api/v5/market/candles", params: { instId: "ETH-USDT", bar: "1H" } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const envelope = async (args: Record<string, unknown>): Promise<any> => JSON.parse(((await c.call("get", args)) as any).content[0].text);
  const plain = await envelope(okx);
  expect(plain.data.data).toEqual(OKX);
  expect(plain.note).toMatch(/each row is \[ts, open, high, low, close, volume/);
  const some = await envelope({ ...okx, fields: ["ts", "close"] });
  expect(some.data.data).toEqual([{ ts: "1798765200000", close: "1588.94" }, { ts: "1798761600000", close: "1594.63" }]);
  const high = await envelope({ ...okx, where: { high: ">1600" } });
  expect(high.data.data.map((x: { ts: string }) => x.ts)).toEqual(["1798761600000"]);
  const gate = await envelope({ connector: "gateio", path: "/api/v4/spot/candlesticks", params: { currency_pair: "BTC_USDT" }, fields: ["open", "close"] });
  expect(gate.data).toEqual([{ open: "49995.3", close: "49381.2" }]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const batch = data(await c.call("batch", { calls: [{ tool: "get", args: { ...okx, fields: ["close"] } }] })) as any;
  expect(JSON.stringify(batch)).toContain("1588.94");
  expect(JSON.stringify(batch)).not.toContain("1594.81");
});

it("a table file gets the names too, and rows nobody named are numbered from 0", () => {
  const env: Envelope = { ok: true, source: "x", data: { prices: [[1, 5], [2, 6]] } };
  const told = { units: [{ paths: ["/v2/tvl*"], unit: "USD" }] } as unknown as ConnectorDef, tvl = { ok: true, data: [{ date: 1, tvl: 2 }] } as unknown as Envelope;
  expect(withRowNames(tvl, "/v2/tvl/Solana?x=1", told, undefined)).toMatchObject({ unit: "USD", data: [{ date: 1, tvl: 2 }] });
  expect(withRowNames({ ...tvl, unit: "KRW" }, "/v2/tvl/Solana", told, undefined).unit).toBe("KRW"); expect(withRowNames(tvl, "/other", told, undefined).unit).toBeUndefined();
  const def = { row_names: [{ paths: ["/chart/*"], names: ["time", "price"] }] } as unknown as ConnectorDef;
  expect(withRowNames(env, "/chart/btc?days=1", def, { save: "x.csv" }).data).toEqual({ prices: [{ time: 1, price: 5 }, { time: 2, price: 6 }] });
  expect(withRowNames(env, "/chart/btc", def, { save: "x.json" }).data).toEqual(env.data);
  const unnamed = withRowNames(env, "/other", def, { where: { group_by: "0 sum 1" } });
  expect(unnamed.data).toEqual({ prices: [{ 0: 1, 1: 5 }, { 0: 2, 1: 6 }] });
  expect(unnamed.note).toMatch(/numbered from "0" to "1"/);
  expect(withRowNames(env, "/other", def, {})).toBe(env);
  const records: Envelope = { ok: true, source: "x", data: [{ a: 1 }] };
  expect(withRowNames(records, "/chart/btc", def, { fields: ["a"] })).toBe(records);
});
