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

export const coingecko: ConnectorModule = { prepare };
