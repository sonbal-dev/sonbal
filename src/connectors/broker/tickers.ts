// Prices of several markets in one call. An exchange that knows one of them not answers 404 for all: the coins of an
// account, two of them no longer traded, got no price at all.
import type { Envelope } from "../../core/types.js";

type Run = (args: Record<string, unknown>) => Promise<Envelope>;
/** Asked one by one when the call for all failed: at most this many. */
const ONE_BY_ONE_MAX = 30;

/**
 * From when an exchange counts its change. At one minute bitcoin stood at -1.3 % (Upbit), -2.6 % (Bithumb) and +2.0 % (Binance, the last
 * 24 hours), at the same price (2027-01-01 04:27, compared with their candles).
 */
export const changeSince = (id: string): string => `${id === "bithumb" ? "the change is since 00:00 Korean time today" : "the change is since 09:00 Korean time (00:00 UTC), when Upbit's day begins"}, not over 24 hours: Upbit, Bithumb and Binance (the last 24 hours) each count from another moment, so do not compare their changes. For 24 hours take ${id}_candles with interval minutes/60 and count 25`;

/** The ticker tool of an exchange (`id`), which leaves out the markets it does not have and says which. */
export const tickerOf = (id: string) => async (run: Run, args: Record<string, unknown>): Promise<Envelope> => {
  const env = await run(args), all = `get("${id}", "/v1/market/all") lists the markets there are; write them as KRW-BTC.`;
  if (env.ok) return { ...env, note: [env.note, changeSince(id)].filter(Boolean).join("; ") };
  if (env.http_status !== 404) return env;
  const codes = [...new Set(String(args.markets ?? "").split(",").map((m) => m.trim().toUpperCase()).filter(Boolean))];
  if (codes.length < 2 || codes.length > ONE_BY_ONE_MAX) return { ...env, next_steps: [all] };
  const each = await Promise.all(codes.map((markets) => run({ ...args, markets }))), had = each.filter((e) => e.ok && Array.isArray(e.data));
  const missing = codes.filter((_, i) => each[i]!.http_status === 404 && !each[i]!.ok);
  if (had.length === 0) return { ...env, next_steps: [all] };
  const failed = codes.filter((c, i) => !each[i]!.ok && !missing.includes(c));
  return {
    ...had[0]!, params: { markets: codes.join(",") }, data: had.flatMap((e) => e.data as unknown[]),
    note: [had[0]!.note, changeSince(id), `no price: ${missing.join(", ")} ${missing.length === 1 ? "is no market" : "are no markets"} of this exchange (not traded there, or no longer)`, ...(failed.length > 0 ? [`not read: ${failed.join(", ")}`] : [])].filter(Boolean).join("; "),
  };
};
