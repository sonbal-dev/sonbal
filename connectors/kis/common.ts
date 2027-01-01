// KIS helpers shared by index.ts (prepare, tools) and orders.ts: the paper host, internal paths, Korea dates and
// answer annotations.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { everyPart } from "../../src/connectors/broker/every-page.js";
import { asObject } from "../../src/connectors/helpers.js";
import type { Envelope } from "../../src/core/types.js";

export const PAPER_HOST = "paper";               // the paper-trading host key in connector.yaml
// Paths the connector keeps to itself: token issuance (it does this) and revocation, the WebSocket approval key, and
// hashkey. hashkey is never used: the official examples mark it optional ("생략가능", kis_auth.py) and it only guards
// against tampering in transit, which TLS already covers; it gives no duplicate protection either.
export const INTERNAL_PATHS = new Set(["/oauth2/tokenp", "/oauth2/revokep", "/oauth2/approval", "/uapi/hashkey"]);
// A profile whose declared host is the paper host: "paper", its family (paper_<x>, paper-<x>: another paper account
// with its own app key), or any profile a definition maps to the paper host.
export const isPaper = (ctx: ConnectorContext): boolean => ctx.profileHost === PAPER_HOST;
export const KST = "Asia/Seoul";
export const DAY_MS = 86_400_000;
export const DOMESTIC_QUOTE = "/uapi/domestic-stock/v1/quotations/inquire-price";
export type Params = Record<string, unknown>;
export const compact = (day: string): string => day.replaceAll("-", "");
/** Today's date in Korea (YYYY-MM-DD): KIS dates are Korea time whatever the configured display zone is. */
export function todayKst(ctx: ConnectorContext): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: KST, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ctx.now()));
}
export function annotate(env: Envelope, o: { asOf: unknown; unit: string; frequency: string; adjusted?: boolean }): Envelope {
  if (!env.ok) return env;
  return { ...env, as_of: o.asOf, unit: o.unit, frequency: o.frequency, ...(o.adjusted !== undefined ? { adjusted: o.adjusted } : {}) };
}

/**
 * An ETF's payouts among the daily rows, for adjusted prices: KIS lowers the prices before each 분배락 (flng_cls_code 03) by it,
 * which it does not do for a stock's dividend. KODEX 200 stood 1.3 % lower in September 2026 than it was traded.
 */
export function payoutsSaid(rows: readonly unknown[]): string | undefined {
  const cuts = rows.map(asObject).filter((r) => r.flng_cls_code === "03" && Number(r.prtt_rate) !== 0).map((r) => ({ day: String(r.stck_bsop_date), pct: Math.abs(Number(r.prtt_rate)) })).sort((a, b) => b.day.localeCompare(a.day));
  if (cuts.length === 0) return undefined;
  const day = (d: string): string => d.replace(/^(\d{4})(\d\d)(\d\d)$/, "$1-$2-$3");
  return `this fund's payouts are in it (분배락: ${cuts.slice(0, 6).map((c) => `${day(c.day)} ${c.pct}%`).join(", ")}${cuts.length > 6 ? ` and ${cuts.length - 6} before` : ""}): the prices before each day are lowered by it, so a change over the period is with payouts, and an old price is not what it was traded at. As traded: adjusted: false`;
}

/** Said of a raw read whose header tr_cont is M or F: KIS holds more rows. */
export const KIS_MORE = "KIS has more rows: the same call again with headers tr_cont N and the CTX_AREA_* values of this answer in params";

/**
 * An own-account list to its end: KIS gives 50 holdings or 100 orders in one answer (paper 20 and 15), tr_cont M or F
 * when more follow, and the key of the next part in ctx_area_fk100/nk100 (200 for overseas and futures).
 */
export async function everyKisPart(ctx: ConnectorContext, path: string, headers: Record<string, string>, params: Params): Promise<Envelope> {
  const keys = Object.keys(params).filter((k) => /^CTX_AREA_[FN]K\d+$/.test(k));
  const ask = (next?: Params): Promise<Envelope> =>
    ctx.get("kis", path, { headers: next === undefined ? headers : { ...headers, tr_cont: "N" }, params: { ...params, ...next } });
  if (keys.length === 0) return ask();
  // Overseas futures and pensions call their list output.
  return everyPart<Params>(["output1", "output"], ask, (env) => {
    if (!/^[MF]$/.test(String(asObject(env.upstream).tr_cont ?? "").trim())) return undefined;
    const data = asObject(env.data), next = Object.fromEntries(keys.map((k) => [k, String(data[k.toLowerCase()] ?? "")]));
    return Object.values(next).some((v) => v.trim() !== "") ? next : undefined;
  });
}

/**
 * KIS adjusts the prices of a foreign stock for a split and leaves the volume (tvol) as it was traded, so the days before
 * look eight times quieter than they were. The traded value (tamt) is as it was too: over volume and close it jumps then
 * (a day of wild trading moves it by some tenths, a split of 3 for 2 by half).
 */
export function volumeNotAdjusted(rows: readonly unknown[]): boolean {
  const per = rows.flatMap((r) => { const x = r as Record<string, unknown>, v = Number(x.tamt) / (Number(x.tvol) * Number(x.clos)); return Number.isFinite(v) && v > 0 ? [v] : []; });
  return per.length > 1 && Math.max(...per) / Math.min(...per) > 1.4;
}
