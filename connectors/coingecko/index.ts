// CoinGecko: the Demo plan (api.coingecko.com, x-cg-demo-api-key) or the Pro plan (pro-api.coingecko.com,
// x-cg-pro-api-key), chosen by the `plan` field. Without a key the public API is called on the demo host, no header;
// plan pro without a key is refused.
import type { ConnectorContext, ConnectorModule, PrepareResult } from "../../src/connectors/api.js";
import { splitPath } from "../../src/connectors/paths.js";
import { SonbalError, type CallerRequest } from "../../src/core/types.js";

async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
  if (req.account !== undefined) throw new SonbalError("bad_request", `coingecko has no profiles, so "account" is not accepted.`);
  if (Object.keys(req.headers ?? {}).length > 0) {
    throw new SonbalError("bad_request", `Headers are not allowed for coingecko.`, { next_steps: ["Allowed headers: none"] });
  }
  const split = splitPath(req.path, req.params);
  const headers: Record<string, string> = {};
  let host = "default";
  const planPro = (ctx.account.plan ?? "").trim().toLowerCase() === "pro";
  // Pro without its key would quietly become the public API with its tighter limits and fewer endpoints: refused.
  if (planPro && ctx.secretId("api_key") === undefined) {
    throw new SonbalError("not_configured", `coingecko: the plan is "pro" but no api_key is registered.`, {
      next_steps: [`secret_request("coingecko") registers the Pro key, or remove plan to use the public API.`],
    });
  }
  if (ctx.secretId("api_key") !== undefined) {
    const pro = planPro;
    headers[pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = ctx.secret("api_key");
    if (pro) host = "pro";
  }
  const shown: Record<string, string> = {};
  for (const [k, v] of split.params) shown[k] = Object.hasOwn(shown, k) ? `${shown[k]},${v}` : v;
  const body = req.body === undefined || req.body === null ? undefined : typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  if (body !== undefined && typeof req.body !== "string") headers["content-type"] = "application/json";
  return {
    method: req.method.toUpperCase(), host, path: split.path, query: split.params, headers, shown, meta: {},
    ...(body !== undefined ? { body } : {}), ...(req.cacheTtl !== undefined ? { cacheTtl: req.cacheTtl } : {}),
  };
}

type Pairs = Array<[number, number | null]>;
/** One row for each time. CoinGecko gives three lists of [epoch ms, value]: 720 hours were 74,000 characters of digits no filter worked on. */
export function chartRows(data: unknown): Array<Record<string, unknown>> | undefined {
  const d = data as { prices?: Pairs; market_caps?: Pairs; total_volumes?: Pairs } | null | undefined;
  if (!Array.isArray(d?.prices) || !d.prices.every((p) => Array.isArray(p) && typeof p[0] === "number")) return undefined;
  const of = (list: Pairs | undefined): Map<number, number | null> => new Map(Array.isArray(list) ? list : []), caps = of(d.market_caps), volumes = of(d.total_volumes);
  // A day's point stands at its midnight, UTC; the last one is the moment of the call.
  return d.prices.map(([t, price]) => ({ date: t % 86_400_000 === 0 ? new Date(t).toISOString().slice(0, 10) : `${new Date(t).toISOString().slice(0, 16)}Z`, price, market_cap: caps.get(t) ?? null, volume_24h: volumes.get(t) ?? null }));
}

/** 73,059 dollars stood beside 2026-02-05, when every exchange closed that day at 62,900: it was the close of the 4th. */
export const AT_MIDNIGHT = "a row with a day alone is the price at 00:00 UTC of that day, when it began: what an exchange's daily chart calls the close of the day BEFORE";

export const coingecko: ConnectorModule = {
  prepare,
  around: {
    market_chart: async (run, args) => {
      const r = await run(args), rows = r.ok ? chartRows(r.data) : undefined;
      return rows === undefined ? r : { ...r, data: rows, unit: `price and market_cap in ${String(args.vs_currency ?? "usd").toUpperCase()}; ${AT_MIDNIGHT}` };
    },
  },
};
