// defillama_ranking: the largest protocols, on one chain or over all. tvl answers one protocol only, so a ranking was
// put together from names somebody remembered.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";

const INPUT: Record<string, InputField> = {
  chain: { type: "string", description: "Only the value on this chain, e.g. Ethereum, Solana, Base; left out: over all chains" },
  category: { type: "string", description: "Only this kind, e.g. Lending, Dexs, Liquid Staking" },
  limit: { type: "integer", default: 20, description: "How many of the largest (1-200)" },
};
type P = { name?: string; slug?: string; category?: string; tvl?: number | null; chainTvls?: Record<string, number>; change_7d?: number | null };
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export const defillama: ConnectorModule = {
  tools: {
    ranking: {
      description: "The largest DeFi protocols by value locked (TVL) in USD, on one chain or over all chains, largest first (name, slug for defillama_tvl, category, tvl_usd, change_7d in percent). Centralised exchanges are left out.",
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
        const data = rows.slice(0, Math.max(1, Math.min(Number(v.value.limit), 200)));
        const kinds = [...new Set(all.map((p) => p.category).filter((c): c is string => typeof c === "string"))];
        const note = data.length > 0 ? `${data.length} of ${rows.length}${chain ? ` on ${chain}` : " over all chains"}`
          : category !== "" && !kinds.some((k) => same(k, category)) ? `no such category; there are: ${kinds.sort().join(", ")}` : `nothing on chain "${chain}": defillama_chains lists the chains' names`;
        return { ...r, data, note };
      },
    },
  },
};
