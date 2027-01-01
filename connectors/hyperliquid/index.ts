// hyperliquid_info: a Hyperliquid info request (POST /info, a read). For type metaAndAssetCtxs the two lists of the
// answer, meta.universe and the asset contexts (matched by index), are merged into one row per perp.
import type { ConnectorContext, ConnectorModule } from "../../src/connectors/api.js";
import { validateInput } from "../../src/connectors/input.js";
import type { InputField } from "../../src/connectors/schema.js";
import { epochOf } from "../../src/connectors/template.js";
import type { Envelope } from "../../src/core/types.js";
import { isRecord } from "../../src/core/util.js";

const INPUT: Record<string, InputField> = {
  type: { type: "string", required: true, description: "Info type, e.g. metaAndAssetCtxs, fundingHistory, l2Book, candleSnapshot" },
  coin: { type: "string", description: "e.g. BTC" },
  user: { type: "string", description: "Public wallet address (0x...), for user state types" },
  startTime: { type: ["integer", "string"], description: "A day (2026-12-01, UTC) or epoch ms" },
  endTime: { type: ["integer", "string"], description: "A day, itself included (2026-12-31, UTC), or epoch ms" },
  req: { type: "object", description: "Nested request, e.g. for candleSnapshot {coin: BTC, interval: 1h, startTime, endTime}" },
  dex: { type: "string", description: "Perp dex name (builder-deployed perps); empty for the main dex" },
  params: { type: "object", description: "Any other body keys of the info request, e.g. {aggregateByTime: true}. The named fields above win over a key of the same name here." },
};
const UNIT = "funding = fraction per hour; prices in USD(C); openInterest in coin units";
const NAMED = ["type", "coin", "user", "startTime", "endTime", "req", "dex"] as const;

/** One answer holds 500 rates, the oldest first, and does not say that there are more: three weeks stood for a month. */
const FUNDING_ROWS = 500, FUNDING_CALLS = 20;
async function restOfFunding(first: Envelope, body: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const all = Array.isArray(first.data) ? [...first.data] : [];
  for (let n = 1, page: unknown = first.data; Array.isArray(page) && page.length === FUNDING_ROWS; n++) {
    const last: unknown = page.at(-1), at = isRecord(last) ? Number(last.time) : NaN;
    if (!Number.isFinite(at)) break;
    const next = n < FUNDING_CALLS ? await ctx.get("hyperliquid", "/info", { method: "POST", body: { ...body, startTime: at + 1 } }) : undefined;
    if (next === undefined || !next.ok) return { ...first, data: all, complete: false, note: `the period is not complete: it ends at the last row (${next === undefined ? `${FUNDING_CALLS * FUNDING_ROWS} rows are the most of one call` : String(next.error)}); go on with startTime ${at + 1}` };
    page = next.data;
    if (Array.isArray(page)) all.push(...page);
  }
  return { ...first, data: all };
}

const ACCOUNT_INPUT: Record<string, InputField> = {
  user: { type: "string", description: "Wallet address (0x...); the saved address of the profile when omitted" },
};

/** Perps are traded on several dexes since HIP-3, and a request that names none is answered for the first only. */
async function otherDexes(user: string, ctx: ConnectorContext): Promise<{ found: Record<string, unknown>[]; asked: number; failed: boolean }> {
  const info = (body: Record<string, unknown>): Promise<Envelope> => ctx.get("hyperliquid", "/info", { method: "POST", body });
  const list = await info({ type: "perpDexs" });
  const names = (Array.isArray(list.data) ? list.data : []).flatMap((d) => (isRecord(d) && typeof d.name === "string" && d.name !== "" ? [d.name] : []));
  const read = await Promise.all(names.map(async (dex) => ({ dex, state: await info({ type: "clearinghouseState", user, dex }), orders: await info({ type: "frontendOpenOrders", user, dex }) })));
  const found = read.flatMap(({ dex, state, orders }) => {
    const s = isRecord(state.data) ? state.data : {}, open = Array.isArray(orders.data) ? orders.data : [], positions = Array.isArray(s.assetPositions) ? s.assetPositions : [];
    const value = Number(isRecord(s.marginSummary) ? s.marginSummary.accountValue : 0);
    return positions.length > 0 || open.length > 0 || value !== 0 ? [{ dex, perp: state.data, open_orders: orders.data }] : [];
  });
  return { found, asked: names.length, failed: !list.ok || !Array.isArray(list.data) || read.some((r) => !r.state.ok || !r.orders.ok) };
}

export const hyperliquid: ConnectorModule = {
  tools: {
    account: {
      description: "Account of the saved wallet address (or user): perp state (clearinghouseState: marginSummary, assetPositions, withdrawable), spot balances (spotClearinghouseState.balances), open orders (frontendOpenOrders), and other_perp_dexes: the same of each other perp dex the address uses. Reads only; no key is used.",
      input: ACCOUNT_INPUT,
      async handler(args, ctx) {
        const v = validateInput(ACCOUNT_INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const user = (v.value.user as string | undefined) ?? ctx.account.address;
        if (!user) return { ok: false, cause: "not_configured", error: "hyperliquid_account needs a wallet address: pass user, or save one with secret_request(\"hyperliquid\").", next_steps: ['secret_request("hyperliquid")'] };
        const [perp, spot, orders] = (await Promise.all(["clearinghouseState", "spotClearinghouseState", "frontendOpenOrders"].map((type) => ctx.get("hyperliquid", "/info", { method: "POST", body: { type, user } })))) as [Envelope, Envelope, Envelope];
        const failed = [perp, spot, orders].find((e) => !e.ok);
        if (failed) return failed;
        const other = await otherDexes(user, ctx);
        return {
          ...perp, ok: true, data: { perp: perp.data, spot: spot.data, open_orders: orders.data, ...(other.found.length > 0 ? { other_perp_dexes: other.found } : {}) }, frequency: "snapshot", ...(other.failed ? { complete: false } : {}),
          note: ["info reads (clearinghouseState, spotClearinghouseState, frontendOpenOrders) for one address",
            other.failed ? "the perp dexes beside Hyperliquid's own could NOT be read: positions there are missing here" : `perp is Hyperliquid's own dex; the ${other.asked} others were read too: ${other.found.length > 0 ? "other_perp_dexes" : "nothing on them"}`].join("; "),
        } as Envelope;
      },
    },
    info: {
      description: "An info request (POST /info, a read). type examples: metaAndAssetCtxs (all perps as rows {name, maxLeverage, funding per hour, openInterest, markPx, oraclePx, ...}), allMids, fundingHistory (coin, startTime), l2Book (coin), candleSnapshot (req), predictedFundings, clearinghouseState (user). params adds other body keys.",
      input: INPUT,
      async handler(args, ctx) {
        const v = validateInput(INPUT, args);
        if (!v.ok) return { ok: false, cause: "bad_request", error: v.errors.join("; ") };
        const a = v.value;
        const body: Record<string, unknown> = isRecord(a.params) ? { ...a.params } : {};
        for (const k of NAMED) if (a[k] !== undefined) body[k] = a[k];
        for (const o of [body, ...(isRecord(body.req) ? [body.req = { ...body.req }] : [])] as Record<string, unknown>[]) {
          if (o.startTime !== undefined) o.startTime = epochOf(o.startTime, "epoch_ms");
          if (o.endTime !== undefined) o.endTime = epochOf(o.endTime, "epoch_ms_end");
        }
        let env = await ctx.get("hyperliquid", "/info", { method: "POST", body });
        if (!env.ok) return env;
        if (a.type === "fundingHistory") env = await restOfFunding(env, body, ctx);
        const out: Envelope = { ...env, frequency: "snapshot", unit: UNIT };
        if (a.type !== "metaAndAssetCtxs" || !Array.isArray(env.data) || env.data.length !== 2) return out;
        const [meta, ctxs] = env.data as unknown[];
        const universe = isRecord(meta) ? meta.universe : undefined;
        if (!Array.isArray(universe) || !Array.isArray(ctxs)) return out;
        const rows = universe.slice(0, ctxs.length).map((u, i) => ({
          name: isRecord(u) ? u.name : undefined, maxLeverage: isRecord(u) ? u.maxLeverage : undefined, ...(isRecord(ctxs[i]) ? (ctxs[i] as Record<string, unknown>) : {}),
        }));
        const left = Math.max(universe.length, ctxs.length) - rows.length;
        const gap = left > 0 ? `; ${universe.length} perps in meta.universe, ${ctxs.length} asset contexts: ${left} left out` : "";
        return { ...out, data: rows, note: `rows = meta.universe merged with assetCtxs by index (gateway)${gap}` };
      },
    },
  },
};
