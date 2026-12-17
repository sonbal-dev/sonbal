// hyperliquid_info: a Hyperliquid info request (POST /info, a read). For type metaAndAssetCtxs the two lists of the
// answer, meta.universe and the asset contexts (matched by index), are merged into one row per perp.
import type { ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import type { Envelope } from "../../src/core/types.js";

const INPUT: Record<string, InputField> = {
  type: { type: "string", required: true, description: "Info type, e.g. metaAndAssetCtxs, fundingHistory, l2Book, candleSnapshot" },
  coin: { type: "string", description: "e.g. BTC" },
  user: { type: "string", description: "Public wallet address (0x...), for user state types" },
  startTime: { type: "integer", description: "Epoch ms" },
  endTime: { type: "integer", description: "Epoch ms" },
  req: { type: "object", description: "Nested request, e.g. for candleSnapshot {coin: BTC, interval: 1h, startTime, endTime}" },
  dex: { type: "string", description: "Perp dex name (builder-deployed perps); empty for the main dex" },
  params: { type: "object", description: "Any other body keys of the info request, e.g. {aggregateByTime: true}. The named fields above win over a key of the same name here." },
};
const UNIT = "funding = fraction per hour; prices in USD(C); openInterest in coin units";
const NAMED = ["type", "coin", "user", "startTime", "endTime", "req", "dex"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const ACCOUNT_INPUT: Record<string, InputField> = {
  user: { type: "string", description: "Wallet address (0x...); the saved address of the profile when omitted" },
};

export const hyperliquid: ConnectorModule = {
  tools: {
    account: {
      description: "Account of the saved wallet address (or user): perp state (clearinghouseState: marginSummary, assetPositions, withdrawable), spot balances (spotClearinghouseState.balances) and open orders (frontendOpenOrders). Reads only; no key is used.",
      input: ACCOUNT_INPUT,
      async handler(args, ctx) {
        const v = validateInput(ACCOUNT_INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const user = (v.value.user as string | undefined) ?? ctx.account.address;
        if (!user) return { ok: false, cause: "not_configured", error: "hyperliquid_account needs a wallet address: pass user, or save one with secret_request(\"hyperliquid\").", next_steps: ['secret_request("hyperliquid")'] };
        const [perp, spot, orders] = (await Promise.all(["clearinghouseState", "spotClearinghouseState", "frontendOpenOrders"].map((type) => ctx.get("hyperliquid", "/info", { method: "POST", body: { type, user } })))) as [Envelope, Envelope, Envelope];
        const failed = [perp, spot, orders].find((e) => !e.ok);
        if (failed) return failed;
        return { ...perp, ok: true, data: { perp: perp.data, spot: spot.data, open_orders: orders.data }, frequency: "snapshot", note: "three info reads (clearinghouseState, spotClearinghouseState, frontendOpenOrders) for one address" } as Envelope;
      },
    },
    info: {
      description: "Hyperliquid info request (POST /info, a read). type examples: metaAndAssetCtxs (all perps as rows {name, maxLeverage, funding per hour, openInterest, markPx, oraclePx, ...}), allMids, fundingHistory (coin, startTime), l2Book (coin), candleSnapshot (req), predictedFundings, clearinghouseState (user). params adds other body keys.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const a = v.value;
        const body: Record<string, unknown> = isObj(a.params) ? { ...a.params } : {};
        for (const k of NAMED) if (a[k] !== undefined) body[k] = a[k];
        const env = await ctx.get("hyperliquid", "/info", { method: "POST", body });
        if (!env.ok) return env;
        const out: Envelope = { ...env, frequency: "snapshot", unit: UNIT };
        if (a.type !== "metaAndAssetCtxs" || !Array.isArray(env.data) || env.data.length !== 2) return out;
        const [meta, ctxs] = env.data as unknown[];
        const universe = isObj(meta) ? meta.universe : undefined;
        if (!Array.isArray(universe) || !Array.isArray(ctxs)) return out;
        const rows = universe.slice(0, ctxs.length).map((u, i) => ({
          name: isObj(u) ? u.name : undefined, maxLeverage: isObj(u) ? u.maxLeverage : undefined, ...(isObj(ctxs[i]) ? (ctxs[i] as Record<string, unknown>) : {}),
        }));
        const left = Math.max(universe.length, ctxs.length) - rows.length;
        const gap = left > 0 ? `; ${universe.length} perps in meta.universe, ${ctxs.length} asset contexts: ${left} left out` : "";
        return { ...out, data: rows, note: `rows = meta.universe merged with assetCtxs by index (gateway)${gap}` };
      },
    },
  },
};
