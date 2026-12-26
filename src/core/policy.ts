import type { Config } from "./config.js";
import { methodMatches, normalizePath, wildcard } from "./effects.js";
import type { TradeSettings } from "./trade-settings.js";
import type { Effect } from "./types.js";

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string; setting: string; next_steps: string[] };

/**
 * Applies the user's policy: first matching rule, then trades.approval (a trade setting kept in the vault, passed in
 * by the caller; deny turns trades off, the other modes send them to approval), then `policy.writes`.
 */
export function checkPolicy(
  cfg: Config, q: { connector: string; method: string; path: string; effect: Effect }, trades?: { approval: TradeSettings["approval"] },
): PolicyDecision {
  const path = normalizePath(q.path);
  const rule = cfg.policy.rules.find((r) =>
    (r.connector === undefined || r.connector === q.connector) &&
    methodMatches(r.method, q.method) &&
    (r.path === undefined || wildcard(r.path).test(path)) &&
    (r.effect === undefined || r.effect === q.effect));
  if (rule?.action === "deny") {
    return { allowed: false, reason: `Blocked by a policy rule in your configuration (${q.method.toUpperCase()} ${q.path} on ${q.connector}).`,
      setting: "policy.rules", next_steps: ["Remove or narrow the matching deny rule under policy.rules in the config file."] };
  }
  if (q.effect === "trade" && trades?.approval === "deny") {
    return { allowed: false, reason: "Trades are turned off (trades.approval is deny); nothing was sent.", setting: "trades.approval",
      next_steps: ["Tell the user: trades can be turned on (confirm or auto) on the admin page (Settings, Trade approvals).", "Or place the order in the exchange or broker app."] };
  }
  if (q.effect === "write" && cfg.policy.writes === "deny") {
    return { allowed: false, reason: "Writes are turned off (policy.writes is deny).", setting: "policy.writes",
      next_steps: ["Set policy.writes to allow in the config file to permit writes, unless the owner locked it on the admin page (Settings, Locks)."] };
  }
  return { allowed: true };
}
