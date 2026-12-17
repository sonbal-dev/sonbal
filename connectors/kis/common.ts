// KIS helpers shared by index.ts (prepare, tools) and orders.ts: the paper host, internal paths, Korea dates and
// answer annotations.
import type { ConnectorContext } from "../../src/connectors/api.js";
import type { Envelope } from "../../src/core/types.js";

export const PAPER_HOST = "paper";               // the paper-trading host key in connector.yaml
export const field = (data: unknown, name: string): unknown =>
  data !== null && typeof data === "object" ? (data as Record<string, unknown>)[name] : undefined;
// Paths the connector keeps to itself: token issuance (it does this) and revocation, the WebSocket approval key, and
// hashkey. hashkey is never used: the official examples mark it optional ("생략가능", kis_auth.py) and it only guards
// against tampering in transit, which TLS already covers; it gives no duplicate protection either.
export const INTERNAL_PATHS = new Set(["/oauth2/tokenp", "/oauth2/revokep", "/oauth2/approval", "/uapi/hashkey"]);
/**
 * The path as a server could read it: percent-decoded, lower-case, ";" parameters and empty segments dropped, and dot
 * segments resolved after decoding (so "x%2F..%2Fhashkey" reads as "hashkey").
 */
export function canonicalPath(path: string): string {
  let p = path;
  try { p = decodeURIComponent(path); } catch { /* keep raw */ }
  const out: string[] = [];
  for (const raw of p.toLowerCase().split(/[/\\]/)) {
    const s = raw.split(";", 1)[0]!;
    if (s === "" || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return "/" + out.join("/");
}
// A profile whose declared host is the paper host: "paper", its family (paper_<x>, paper-<x>: another paper account
// with its own app key), or any profile a definition maps to the paper host.
export const isPaper = (ctx: ConnectorContext): boolean => ctx.profileHost === PAPER_HOST;
export const KST = "Asia/Seoul";
export const DAY_MS = 86_400_000;
export const DOMESTIC_QUOTE = "/uapi/domestic-stock/v1/quotations/inquire-price";
export type Params = Record<string, unknown>;
export const asObject = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const compact = (day: string): string => day.replaceAll("-", "");
/** Today's date in Korea (YYYY-MM-DD): KIS dates are Korea time whatever the configured display zone is. */
export function todayKst(ctx: ConnectorContext): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: KST, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ctx.now()));
}
export function annotate(env: Envelope, o: { asOf: unknown; unit: string; frequency: string; adjusted?: boolean }): Envelope {
  if (!env.ok) return env;
  return { ...env, as_of: o.asOf, unit: o.unit, frequency: o.frequency, ...(o.adjusted !== undefined ? { adjusted: o.adjusted } : {}) };
}
