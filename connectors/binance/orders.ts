// Binance orders: order markets and paths, client order ids, trade descriptions (kind, amount, summary) for the
// approval step, the order lookup hint and the order tool. Split out of index.ts.
import type { ConnectorContext } from "../../src/connectors/api.js";
import { normalizePath } from "../../src/core/effects.js";
import type { TradeDescription, TradeKind } from "../../src/core/trade-describe.js";
import { SonbalError } from "../../src/core/types.js";
import type { CallerRequest, Envelope, PreparedRequest } from "../../src/core/types.js";

const upper = (v: unknown): string => String(v).toUpperCase();
const asObject = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// The profile connector.yaml maps to a testnet host (so it never borrows the live keys); profiles named testnet_<x> or
// testnet-<x> are of its family (ctx.profileHost names the testnet host for all of them). Each live host has its testnet here; Portfolio Margin has none
//.
export const TESTNET_PROFILE = "testnet";
export const TESTNET_OF: Record<string, string> = { api: "testnet_api", fapi: "demo_fapi", dapi: "demo_dapi" };
export const TESTNET_HOSTS = new Set(Object.values(TESTNET_OF));
// Order endpoints by market: POST places, DELETE cancels, GET looks up.
export type OrderMarket = "spot" | "um" | "cm" | "pm_um" | "pm_cm";
export const ORDER_MARKETS: readonly OrderMarket[] = ["spot", "um", "cm", "pm_um", "pm_cm"];
export const ORDER_PATH: Record<OrderMarket, string> = {
  spot: "/api/v3/order", um: "/fapi/v1/order", cm: "/dapi/v1/order", pm_um: "/papi/v1/um/order", pm_cm: "/papi/v1/cm/order",
};
export const MARKET_OF_PATH: Record<string, OrderMarket> = Object.fromEntries(ORDER_MARKETS.map((m) => [ORDER_PATH[m], m]));
/** The market of an order path, compared as the upstream sees it (dot segments resolved, a trailing slash ignored). */
export function marketOf(path: string): OrderMarket | undefined {
  const key = normalizePath(path).replace(/\/+$/, "");
  return Object.hasOwn(MARKET_OF_PATH, key) ? MARKET_OF_PATH[key] : undefined;
}
export const MARKET_LABEL: Record<OrderMarket, string> = { spot: "spot", um: "USD-M", cm: "COIN-M", pm_um: "PM USD-M", pm_cm: "PM COIN-M" };
// Only spot and USD-M have a test order endpoint (validates, places nothing).
export const TEST_MARKETS = new Set<OrderMarket>(["spot", "um"]);
// Where a market order's current price is read for its estimated amount; coin-margined orders count contracts.
export const PRICE_PATH: Partial<Record<OrderMarket, string>> = { spot: "/api/v3/ticker/price", um: "/fapi/v1/ticker/price", pm_um: "/fapi/v1/ticker/price" };
// Quote assets recognised by symbol suffix, longest first where one ends another.
export const QUOTES = ["FDUSD", "USDT", "USDC", "BUSD", "BTC", "ETH", "BNB"];
// newClientOrderId: futures `^[\.A-Z\:/a-z0-9_-]{1,36}$`, Portfolio Margin UM/CM the same set up to 32 (spot: unpublished,
// the futures form is used).
export const CLIENT_ID_CHARS = /^[.A-Z:/a-z0-9_-]+$/;
// Spot publishes no format; its -1100 "Illegal characters" text points at the narrower set, so spot takes only these.
export const CLIENT_ID_CHARS_SPOT = /^[A-Za-z0-9_-]+$/;
export const CLIENT_ID_MAX = 36;
export const CLIENT_ID_MAX_PM = 32;

// ---- orders ------------------------------------------------------------------------------------------------------

export const badArg = (message: string): SonbalError => new SonbalError("bad_request", `binance: ${message}; nothing was sent.`);

/** A number as plain decimal text (no exponent), cut to 15 significant digits so 0.1 + 0.2 is "0.3". */
export function plainDecimal(n: number): string {
  const [mant, exp = "0"] = n.toPrecision(15).split("e");
  const neg = mant!.startsWith("-");
  const m = neg ? mant!.slice(1) : mant!;
  const dot = m.indexOf(".");
  const digits = m.replace(".", "");
  const point = (dot < 0 ? m.length : dot) + Number(exp);
  let out = point <= 0 ? `0.${"0".repeat(-point)}${digits}`
    : point >= digits.length ? digits + "0".repeat(point - digits.length)
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  if (out.includes(".")) out = out.replace(/0+$/, "").replace(/\.$/, "");
  out = out.replace(/^0+(?=\d)/, "");
  return (neg ? "-" : "") + out;
}

/** A positive decimal as Binance takes it: a string as written (".5" becomes "0.5"), a number as plain decimal text. */
export function decimalArg(name: string, v: unknown): string {
  let s = typeof v === "number" && Number.isFinite(v) ? plainDecimal(v) : typeof v === "string" ? v.trim() : "";
  const fail = badArg(`${name} must be a positive decimal number such as 0.01, as a string or a number (got ${JSON.stringify(v)})`);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) throw fail;
  if (s.startsWith(".")) s = `0${s}`;
  if (s.endsWith(".")) s = s.slice(0, -1);
  if (!/[1-9]/.test(s)) throw fail;
  return s;
}

export function clientOrderIdArg(v: unknown, market: OrderMarket): string {
  const max = market.startsWith("pm_") ? CLIENT_ID_MAX_PM : CLIENT_ID_MAX;
  const s = String(v);
  const spot = market === "spot";
  if (!(spot ? CLIENT_ID_CHARS_SPOT : CLIENT_ID_CHARS).test(s) || s.length > max) {
    const chars = spot ? `A-Z, a-z, 0-9, "_" and "-"` : `A-Z, a-z, 0-9, ".", ":", "/", "_" and "-"`;
    throw badArg(`client_order_id must be 1 to ${max} characters of ${chars} on ${market} (got ${JSON.stringify(s)})`);
  }
  return s;
}

/** The order a cancel or status call names: exactly one of order_id (Binance's number) and client_order_id. */
export function orderRef(a: Record<string, unknown>, market: OrderMarket): Record<string, string> {
  const hasId = a.order_id !== undefined, hasClient = a.client_order_id !== undefined;
  if (hasId === hasClient) throw badArg(hasId ? "give order_id or client_order_id, not both" : "give order_id or client_order_id");
  if (hasClient) return { origClientOrderId: clientOrderIdArg(a.client_order_id, market) };
  const id = a.order_id;
  if (typeof id === "number" ? !Number.isSafeInteger(id) || id <= 0 : typeof id !== "string" || !/^[1-9]\d{0,19}$/.test(id.trim())) {
    throw badArg(`order_id must be a whole positive number (beyond 2^53 pass it as a string) (got ${JSON.stringify(id)})`);
  }
  return { orderId: String(id).trim() };
}

/** The quote asset of a symbol by its suffix (a dated future's _YYMMDD part left out); undefined when unknown. */
export function quoteOf(symbol: string): string | undefined {
  const base = symbol.toUpperCase().split("_")[0]!;
  return QUOTES.find((q) => base.endsWith(q) && base.length > q.length);
}

export const round = (n: number): number => Number(n.toPrecision(12));

// The last path segments that cancel orders when sent with DELETE: one order, all open orders, a batch, an order list
// (OCO), and the algo order services (/sapi/v1/algo/{spot,futures}/order, /fapi/v1/algoOrder, PM conditional orders).
export const CANCEL_SEGMENTS = new Set(["order", "openOrders", "allOpenOrders", "batchOrders", "orderList", "algoOrder", "algoOpenOrders"]);
export const API_PREFIX = /^\/(?:api|sapi|fapi|dapi|papi)\/v\d+\//;

/** Whether a DELETE to this path cancels orders (compared as the upstream sees it: dot segments, a trailing slash). */
export function isCancelPath(path: string): boolean {
  const key = normalizePath(path).replace(/\/+$/, "");
  return API_PREFIX.test(key) && CANCEL_SEGMENTS.has(key.split("/").pop() ?? "");
}

/**
 * The kind of a trade. Only a DELETE of an order-cancel path is a cancel (auto mode approves cancels without a limit);
 * any other DELETE (an API key's IP list, a sub-account setting) is "other" and asks a person.
 */
export function kindOf(method: string, path: string): TradeKind {
  if (/withdraw/i.test(path)) return "withdraw";
  if (/transfer|loan|repay|borrow|collection/i.test(path)) return "transfer";
  if (method === "DELETE") return isCancelPath(path) ? "cancel" : "other";
  if (/order/i.test(path)) return "order";
  return "other";
}

// Order types whose price is the limit price (futures STOP and TAKE_PROFIT are limit orders with a trigger); for any
// other type (MARKET, STOP_MARKET, spot STOP_LOSS and TAKE_PROFIT, ...) a price says nothing about what it costs.
export const LIMIT_TYPES = new Set(["LIMIT", "LIMIT_MAKER", "STOP", "STOP_LOSS_LIMIT", "TAKE_PROFIT", "TAKE_PROFIT_LIMIT"]);
/** On spot, TAKE_PROFIT (like STOP_LOSS) is a market order once triggered; the futures type of the same name is a limit. */
export const isLimitType = (type: string, market: OrderMarket): boolean => LIMIT_TYPES.has(type) && !(market === "spot" && type === "TAKE_PROFIT");

/**
 * The amount of an order in its quote asset: price x quantity for a limit-type order (or a modify, which only limit
 * orders allow), or quoteOrderQty, or estimated from the current price.
 */
export async function amountOf(s: Record<string, string>, market: OrderMarket, ctx: ConnectorContext, method = "POST"): Promise<TradeDescription["amount"]> {
  if (market === "cm" || market === "pm_cm") return undefined;   // quantity counts contracts, not the quote asset
  const symbol = s.symbol ?? "";
  const currency = quoteOf(symbol);
  if (currency === undefined) return undefined;
  // A value that is not one positive number (e.g. "abc", or "1,2" from a repeated key) gives no amount.
  const positive = (v: string | undefined): number | undefined => {
    const n = v === undefined ? NaN : Number(v);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  if (s.quoteOrderQty !== undefined && s.quantity === undefined) {
    const total = positive(s.quoteOrderQty);
    return total === undefined ? undefined : { currency, value: round(total) };
  }
  const qty = positive(s.quantity);
  if (qty === undefined) return undefined;
  // A modify (PUT) carries no type: only limit orders can be modified, so its price is the limit price.
  const limit = s.type === undefined && method === "PUT" ? true : isLimitType(String(s.type ?? "").toUpperCase(), market);
  if (s.price !== undefined && limit) {
    const price = positive(s.price);
    return price === undefined ? undefined : { currency, value: round(price * qty) };
  }
  const path = PRICE_PATH[market];
  if (path === undefined) return undefined;
  try {
    const env = await ctx.get("binance", path, { params: { symbol } });
    const price = env.ok ? Number(asObject(env.data).price) : NaN;
    return price > 0 ? { currency, value: round(price * qty), estimated: true } : undefined;
  } catch {
    return undefined;   // no price, no amount: the approval then asks a person
  }
}

/** What a trade does, for the person approving it, e.g. `BUY 0.010 BTCUSDT LIMIT @ 95000 GTC (USD-M, live)`. */
export async function describeTrade(_req: CallerRequest, p: PreparedRequest, ctx: ConnectorContext): Promise<TradeDescription> {
  const s = p.shown;
  // Unreachable today (testnet requests are writes, which are never described); kept so a summary can never say "live" for testnet.
  const where = TESTNET_HOSTS.has(String(p.meta.host)) ? "testnet" : "live";
  const market = marketOf(p.path);
  if (market === undefined) {
    const params = Object.entries(s).map(([k, v]) => `${k}=${v}`).join(", ");
    return { kind: kindOf(p.method, p.path), summary: `${p.method} ${p.path}${params ? ` ${params}` : ""} (${where})` };
  }
  const tail = `(${MARKET_LABEL[market]}, ${where})`;
  const symbol = s.symbol ?? "?";
  if (p.method === "DELETE") {
    const which = s.orderId !== undefined ? `order ${s.orderId}` : s.origClientOrderId !== undefined ? `client order ${s.origClientOrderId}` : "an order";
    // Only what the line names; every other field sent shows under it (core details).
    const covered = ["symbol", ...(s.orderId !== undefined ? ["orderId"] : s.origClientOrderId !== undefined ? ["origClientOrderId"] : [])];
    return { kind: "cancel", summary: `CANCEL ${symbol} ${which} ${tail}`, covered };
  }
  const parts = [p.method === "PUT" ? `MODIFY ${s.side ?? "?"}` : s.side ?? "?"];
  if (s.quantity !== undefined) parts.push(s.quantity);
  parts.push(symbol, s.type ?? "?");
  if (s.quantity === undefined && s.quoteOrderQty !== undefined) parts.push(`for ${s.quoteOrderQty} ${quoteOf(symbol) ?? "quote asset"}`);
  if (s.price !== undefined) parts.push(`@ ${s.price}`);
  if (s.timeInForce !== undefined) parts.push(s.timeInForce);
  if (s.reduceOnly === "true") parts.push("reduce-only");
  const amount = await amountOf(s, market, ctx, p.method);
  // The fields the line states; stopPrice, positionSide, closePosition, the client order id and the rest show under it.
  const covered = ["side", "symbol", "type", "price", "timeInForce", ...(s.quantity !== undefined ? ["quantity"] : ["quoteOrderQty"]),
    ...(s.reduceOnly === "true" ? ["reduceOnly"] : [])];
  return { kind: "order", summary: `${parts.join(" ")} ${tail}`, covered, ...(amount !== undefined ? { amount } : {}) };
}

/** For an order or cancel whose outcome is unknown: the binance_order_status call that finds it. */
export function orderLookupHint(p: PreparedRequest): string {
  const market = marketOf(p.path);
  if (market === undefined) return "";
  const q = new URLSearchParams(p.rawQuery ?? "");
  for (const [k, v] of p.query) q.append(k, v);
  const ref: Record<string, string> = {};
  const client = q.get(p.method === "POST" ? "newClientOrderId" : "origClientOrderId");
  if (client !== null) ref.client_order_id = client;
  else if (q.get("orderId") !== null) ref.order_id = q.get("orderId")!;
  else return "";
  const args = { symbol: q.get("symbol") ?? "", market, ...ref, ...(TESTNET_HOSTS.has(String(p.meta.host)) ? { account: typeof p.meta.profile === "string" ? p.meta.profile : TESTNET_PROFILE } : {}) };
  return `binance_order_status(${JSON.stringify(args)})`;
}

export const ORDER_MARKET = {
  type: "string", enum: ORDER_MARKETS, default: "um",
  description: "spot, um (USDS-M futures, default), cm (COIN-M futures), pm_um or pm_cm (Portfolio Margin USDS-M / COIN-M; no testnet)",
} as const;
export const ORDER_ID = { type: ["string", "integer"], description: "Binance's order id (orderId); give this or client_order_id" } as const;
export const CLIENT_ORDER_ID = { type: "string", description: "the client order id (newClientOrderId of the order, e.g. ap<approval id>); give this or order_id" } as const;

export async function placeOrder(a: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const market = a.market as OrderMarket;
  const type = String(a.type);
  const params: Record<string, string> = { symbol: upper(a.symbol), side: String(a.side), type };
  const quantity = decimalArg("quantity", a.quantity);
  if (type === "LIMIT") {
    if (a.price === undefined) throw badArg("a LIMIT order needs price");
    const tif = String(a.time_in_force ?? "GTC");
    if (tif === "GTX" && market === "spot") throw badArg("time_in_force GTX (post only) is for futures; spot takes GTC, IOC or FOK");
    params.timeInForce = tif;
    params.quantity = quantity;
    params.price = decimalArg("price", a.price);
  } else {
    if (a.price !== undefined) throw badArg("price applies to LIMIT orders only; a MARKET order fills at the market price");
    if (a.time_in_force !== undefined) throw badArg("time_in_force applies to LIMIT orders only");
    params.quantity = quantity;
  }
  if (a.reduce_only !== undefined) {
    if (market === "spot") throw badArg("reduce_only is for futures (um, cm, pm_um, pm_cm)");
    if (a.reduce_only === true) params.reduceOnly = "true";
  }
  if (a.client_order_id !== undefined) params.newClientOrderId = clientOrderIdArg(a.client_order_id, market);
  let path = ORDER_PATH[market];
  if (a.test === true) {
    if (!TEST_MARKETS.has(market)) throw badArg("test orders exist for spot and um only");
    path += "/test";
  }
  return ctx.send("binance", path, "POST", { params });
}

