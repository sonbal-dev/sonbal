// defillama_ranking: the largest protocols, on one chain or over all. tvl answers one protocol only, so a ranking was
// put together from names somebody remembered.
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";

const INPUT: Record<string, InputField> = {
  chain: { type: "string", description: "Only the value on this chain, e.g. Ethereum, Solana, Base; left out: over all chains" },
  category: { type: "string", description: "Only this kind, e.g. Lending, Dexs, Liquid Staking" },
  limit: { type: "integer", default: 20, description: "How many of the largest (1-200; with days at most 20)" },
  days: { type: "integer", description: "Also the change since that many days ago (1-1500), e.g. 30 for a month, 365 for a year: tvl_then, then_date and change_pct beside each. Reads each protocol's history" },
};
type P = { name?: string; slug?: string; category?: string; tvl?: number | null; chainTvls?: Record<string, number>; change_7d?: number | null };
/** With `days` every protocol's own history is read, some of them megabytes. */
const HISTORY_MAX = 20;
type Point = { date?: number; totalLiquidityUSD?: number };
/** What stood locked `days` ago: the last point at or before that moment, or undefined for a protocol younger than that. */
async function then(ctx: ConnectorContext, slug: string, chain: string, days: number): Promise<{ tvl: number; date: string } | undefined | "failed"> {
  const r = await ctx.get("defillama", `/protocol/${encodeURIComponent(slug)}`);
  if (!r.ok) return "failed";
  const d = r.data as { tvl?: Point[]; chainTvls?: Record<string, { tvl?: Point[] }> } | undefined;
  const key = Object.keys(d?.chainTvls ?? {}).find((c) => same(c, chain)), points = chain === "" ? d?.tvl : key === undefined ? undefined : d!.chainTvls![key]!.tvl;
  const last = points?.at(-1)?.date;
  if (points === undefined || last === undefined) return "failed";
  const p = points.findLast((x) => typeof x.date === "number" && typeof x.totalLiquidityUSD === "number" && x.date <= last - days * 86_400);
  return p === undefined ? undefined : { tvl: p.totalLiquidityUSD!, date: new Date(p.date! * 1000).toISOString().slice(0, 10) };
}
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export const defillama: ConnectorModule = {
  around: {
    // The service gives the chains in no order, those with nothing first at times.
    chains: async (run, args) => {
      const r = await run(args);
      return r.ok && Array.isArray(r.data) ? { ...r, data: [...r.data as Array<{ tvl?: number }>].sort((a, b) => (b.tvl ?? 0) - (a.tvl ?? 0)) } : r;
    },
  },
  tools: {
    ranking: {
      description: "The largest DeFi protocols by value locked (TVL) in USD, on one chain or over all chains, largest first (name, slug for defillama_tvl, category, tvl_usd, change_7d in percent). Centralised exchanges are left out. days: 30 adds the change of a month.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const chain = typeof v.value.chain === "string" ? v.value.chain.trim() : "", category = typeof v.value.category === "string" ? v.value.category.trim() : "";
        const r = await ctx.get("defillama", "/protocols");
        if (!r.ok || !Array.isArray(r.data)) return r;
        const all = r.data as P[];
        const on = (p: P): number => {
          if (chain === "") return p.tvl ?? 0;
          const k = Object.keys(p.chainTvls ?? {}).find((c) => same(c, chain));
          return k === undefined ? 0 : p.chainTvls![k] ?? 0;
        };
        const rows = all.filter((p) => p.category !== "CEX" && p.category !== "Chain" && (category === "" || same(p.category ?? "", category)))
          .map((p) => ({ name: p.name, slug: p.slug, category: p.category, tvl_usd: Math.round(on(p)), change_7d: p.change_7d ?? null })).filter((p) => p.tvl_usd > 0)
          .sort((a, b) => b.tvl_usd - a.tvl_usd);
        const days = typeof v.value.days === "number" ? v.value.days : undefined;
        if (days !== undefined && (days < 1 || days > 1500)) return { ok: false, cause: "bad_request", error: "days goes from 1 to 1500" };
        const most = days === undefined ? 200 : HISTORY_MAX, top = rows.slice(0, Math.max(1, Math.min(Number(v.value.limit), most)));
        const data = days === undefined ? top : await Promise.all(top.map(async (p) => {
          const was = await then(ctx, String(p.slug), chain, days);
          if (was === "failed") return { ...p, change_pct: null, then_date: "its history did not come" };
          return was === undefined || was.tvl <= 0 ? { ...p, change_pct: null, then_date: "not there yet" } : { ...p, tvl_then: Math.round(was.tvl), then_date: was.date, change_pct: Math.round((p.tvl_usd / was.tvl - 1) * 1000) / 10 };
        }));
        const kinds = [...new Set(all.map((p) => p.category).filter((c): c is string => typeof c === "string"))];
        const note = data.length > 0 ? `${data.length} of ${rows.length}${chain ? ` on ${chain}` : " over all chains"}`
          : category !== "" && !kinds.some((k) => same(k, category)) ? `no such category; there are: ${kinds.sort().join(", ")}` : `nothing on chain "${chain}": defillama_chains lists the chains' names`;
        return { ...r, data, note };
      },
    },
  },
};
