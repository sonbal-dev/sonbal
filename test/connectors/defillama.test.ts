import { expect, it } from "vitest";
import { BUILTIN_MODULES } from "../../src/connectors/builtin.js";
import { GET, REPO_CONNECTORS, testCore } from "../helpers/test-core.js";

const DAY = 86_400, LAST = 1_798_755_600;
const history = (...v: Array<[number, number]>) => v.map(([ago, tvl]) => ({ date: LAST - ago * DAY, totalLiquidityUSD: tvl }));
const PROTOCOLS = [
  { name: "Small", slug: "small", category: "Lending", tvl: 50, chainTvls: { Solana: 50 }, change_7d: 1 },
  { name: "Big", slug: "big", category: "Lending", tvl: 880, chainTvls: { Ethereum: 780, Solana: 100 }, change_7d: 2 },
  { name: "Gone", slug: "gone", category: "Dexs", tvl: 300, chainTvls: { Ethereum: 300 }, change_7d: null },
  { name: "An exchange", slug: "cex", category: "CEX", tvl: 9_000, chainTvls: {} },
];
const start = async () => {
  const core = await testCore({ builtinDir: REPO_CONNECTORS, builtinModules: BUILTIN_MODULES, respond: (req) => {
    const p = req.url.pathname;
    if (p === "/protocols") return { status: 200, json: PROTOCOLS };
    if (p === "/v2/chains") return { status: 200, json: [{ name: "Empty", tvl: 0 }, { name: "Base", tvl: 4 }, { name: "Ethereum", tvl: 33 }] };
    if (p === "/protocol/big") return { status: 200, json: { tvl: history([40, 1], [31, 1_000], [29, 5], [0, 880]), chainTvls: { Solana: { tvl: history([31, 80], [0, 100]) } } } };
    if (p === "/protocol/small") return { status: 200, json: { tvl: history([3, 40], [0, 50]), chainTvls: { Solana: { tvl: history([3, 40], [0, 50]) } } } };
    return { status: 500, json: {} };
  } });
  const use = (tool: string, args: Record<string, unknown>) => core.registry.get("defillama")!.module.tools![tool]!.handler(args, core.pipeline.context("defillama", undefined, GET));
  return { core, use };
};

it("the ranking tells the change over a period beside each, and why where it cannot", async () => {
  const { use } = await start();
  expect((await use("ranking", { days: 30 })).data).toEqual([
    { name: "Big", slug: "big", category: "Lending", tvl_usd: 880, change_7d: 2, tvl_then: 1_000, then_date: new Date((LAST - 31 * DAY) * 1000).toISOString().slice(0, 10), change_pct: -12 },
    { name: "Gone", slug: "gone", category: "Dexs", tvl_usd: 300, change_7d: null, change_pct: null, then_date: "its history did not come" },
    { name: "Small", slug: "small", category: "Lending", tvl_usd: 50, change_7d: 1, change_pct: null, then_date: "not there yet" },
  ]);
  expect((await use("ranking", { days: 30, chain: "solana", limit: 1 })).data).toMatchObject([{ slug: "big", tvl_usd: 100, tvl_then: 80, change_pct: 25 }]);
  expect(await use("ranking", { days: 0 })).toMatchObject({ ok: false, error: "days goes from 1 to 1500" });
});

it("without days no history is read; the chains come largest first", async () => {
  const { core, use } = await start();
  expect(((await use("ranking", {})).data as unknown[]).length).toBe(3);
  expect(core.requests.some((r) => r.url.pathname.startsWith("/protocol/"))).toBe(false);
  expect(((await use("chains", {})).data as Array<{ name: string }>).map((c) => c.name)).toEqual(["Ethereum", "Base", "Empty"]);
});
