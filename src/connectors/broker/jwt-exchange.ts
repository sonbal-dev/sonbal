// Upbit and Bithumb private APIs (design 8 section 5.5): a JWT per request, signed with the secret key in the core
// (ctx.sign; this code never holds it), carrying the access key, a nonce and, when the request has parameters, the
// SHA-512 hash of its query string (a JSON body is hashed as the query string of its fields). Public quotation paths
// go out unsigned and need no key. Withdrawals are refused; orders, cancels, KRW deposits and deposit addresses are trades.
import { changeSince } from "./tickers.js";
import { askKey } from "../../core/ask-key.js";
import { createHash, randomUUID } from "node:crypto";
import type { ConnectorContext, ConnectorModule, PrepareResult, SoftError } from "../api.js";
import { splitPath } from "../paths.js";
import type { InputField } from "../schema.js";
import type { TradeDescription } from "../../core/trade-describe.js";
import { SonbalError } from "../../core/types.js";
import type { CallerRequest, Envelope, PreparedRequest, QueryPairs } from "../../core/types.js";
import { canonicalPath, field, tool } from "../helpers.js";

export interface ExchangeSpec {
  id: string;
  title: string;
  /** HS512 for Upbit (recommended there), HS256 for Bithumb (its only one). */
  alg: "HS256" | "HS512";
  /** Bithumb wants a millisecond timestamp claim. */
  timestamp: boolean;
  /** Where the open orders are listed (GET). */
  openOrders: { path: string; params: Record<string, string> };
  /** Whether an order takes a client identifier (Upbit documents one; unchecked for Bithumb, so it is not sent there). */
  identifier: boolean;
  /** Upbit's pockets and coin lending (docs.upbit.com, checked 2026-12-12); Bithumb has neither. */
  pocketsAndLending?: boolean;
}

const RANKING_INPUT: Record<string, InputField> = {
  by: { type: "string", enum: ["value", "gainers", "losers"], default: "value", description: "value: most traded in the last 24 hours; gainers, losers: price change since the last daily close" },
  quote: { type: "string", default: "KRW", description: "Quote currency: KRW, BTC or USDT" },
  limit: { type: "integer", default: 20, description: "How many markets (1-300)" },
};
const RANK_CHUNK = 100;   // Bithumb answers 414 to an address with all its markets

/** Every market of the exchange, in order: a ticker call alone ranks only the markets somebody thought of. */
async function ranking(id: string, args: Record<string, unknown>, ctx: ConnectorContext): Promise<Envelope> {
  const quote = String(args.quote ?? "KRW").trim().toUpperCase(), by = String(args.by ?? "value");
  const list = await ctx.get(id, "/v1/market/all");
  if (!list.ok || !Array.isArray(list.data)) return list;
  const names = new Map((list.data as Array<Record<string, unknown>>).filter((m) => String(m.market).startsWith(`${quote}-`)).map((m) => [String(m.market), String(m.korean_name ?? m.english_name ?? "")]));
  if (names.size === 0) return { ok: false, cause: "bad_request", error: `${id} has no market in ${quote}; quote is one of: ${[...new Set((list.data as Array<Record<string, unknown>>).map((m) => String(m.market).split("-")[0]))].join(", ")}` };
  const codes = [...names.keys()], parts: string[][] = [];
  for (let i = 0; i < codes.length; i += RANK_CHUNK) parts.push(codes.slice(i, i + RANK_CHUNK));
  const answers = await Promise.all(parts.map((p) => ctx.get(id, "/v1/ticker", { params: { markets: p.join(",") } })));
  const bad = answers.find((a) => !a.ok || !Array.isArray(a.data));
  if (bad !== undefined) return bad;   // a ranking with a hole would name the wrong first
  const rows = answers.flatMap((a) => a.data as Array<Record<string, unknown>>).map((t) => ({
    market: String(t.market), name: names.get(String(t.market)) ?? "", price: Number(t.trade_price),
    change_pct: Math.round(Number(t.signed_change_rate) * 10000) / 100, value_24h: Math.round(Number(t.acc_trade_price_24h)),
  }));
  rows.sort((a, b) => (by === "gainers" ? b.change_pct - a.change_pct : by === "losers" ? a.change_pct - b.change_pct : b.value_24h - a.value_24h));
  const limit = Math.max(1, Math.min(Number(args.limit ?? 20), 300));
  return { ...answers[0]!, data: rows.slice(0, limit), note: `${Math.min(limit, rows.length)} of all ${rows.length} ${quote} markets, by ${by === "value" ? "24 h traded value" : by}; value_24h is in ${quote}; ${changeSince(id)}` };
}

const PUBLIC = [/^\/v1\/market\//, /^\/v1\/ticker(\/|$)/, /^\/v1\/orderbook(\/|$)/, /^\/v1\/trades\//, /^\/v1\/candles\//];
// Money leaving the account is refused. A KRW deposit (from the user's own registered bank account, confirmed with the
// exchange's second factor) and a new deposit address go through, as trades the user approves.
const MONEY_OUT = [/^\/v1\/withdraws?(\/|$)/];

const b64url = (s: string | Buffer): string => Buffer.from(s).toString("base64url");

/** The query string the exchange hashes: keys and values as sent, not percent-encoded ("states[]=wait&states[]=done"). */
export function hashInput(pairs: QueryPairs): string {
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

const bodyPairs = (body: Record<string, unknown>): QueryPairs => {
  const out: QueryPairs = [];
  for (const [k, v] of Object.entries(body)) {
    // An array or object of objects goes in as compact JSON (Upbit's lending docs: collaterals=[{"currency":..}]).
    if (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object")) out.push([k, JSON.stringify(v)]);
    else if (Array.isArray(v)) for (const x of v) out.push([k.endsWith("[]") ? k : `${k}[]`, String(x)]);
    else if (v !== null && typeof v === "object") out.push([k, JSON.stringify(v)]);
    else if (v !== undefined && v !== null) out.push([k, String(v)]);
  }
  return out;
};

/**
 * The signed JWT. The access key goes in as its value (it names the key, the secret signs); the signature is made by
 * the core from the secret key placeholder.
 */
export function signJwt(spec: Pick<ExchangeSpec, "alg" | "timestamp">, ctx: Pick<ConnectorContext, "sign" | "secret" | "now">, accessKey: string, pairs: QueryPairs, nonce = randomUUID()): string {
  const claims: Record<string, unknown> = { access_key: accessKey, nonce };
  if (spec.timestamp) claims.timestamp = ctx.now();
  if (pairs.length > 0) {
    claims.query_hash = createHash("sha512").update(hashInput(pairs), "utf8").digest("hex");
    claims.query_hash_alg = "SHA512";
  }
  const unsigned = `${b64url(JSON.stringify({ alg: spec.alg, typ: "JWT" }))}.${b64url(JSON.stringify(claims))}`;
  const sig = ctx.sign({ algorithm: spec.alg === "HS512" ? "hmac-sha512" : "hmac-sha256", key: ctx.secret("secret_key"), payload: unsigned, encoding: "base64" });
  return `${unsigned}.${sig.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

const ORDERS_A_PAGE = 100, ORDER_PAGES = 10;

export function exchangeModule(spec: ExchangeSpec): ConnectorModule {
  const ID = spec.id;

  async function prepare(req: CallerRequest, ctx: ConnectorContext): Promise<PrepareResult> {
    const split = splitPath(req.path, req.params);
    if (/%(?:2f|5c)/i.test(split.path)) throw new SonbalError("bad_request", `${ID}: the path must not contain an encoded "/" or "\\"; nothing was sent.`);
    const c = canonicalPath(split.path);
    const method = req.method.toUpperCase();
    if (method !== "GET" && MONEY_OUT.some((r) => r.test(c))) {
      throw new SonbalError("bad_request", `${ID}: withdrawals (${split.path}) are not supported: they move money out of the account. Nothing was sent.`, {
        next_steps: [`Do it in the ${spec.title} app or site. Reading the withdrawal history (GET) works.`],
      });
    }
    let body: Record<string, unknown> | undefined;
    if (req.body !== undefined && req.body !== null) {
      if (method === "GET" || method === "DELETE") throw new SonbalError("bad_request", `${ID}: ${method} takes its parameters in params, not a body.`);
      if (typeof req.body !== "object" || Array.isArray(req.body)) throw new SonbalError("bad_request", `${ID}: body must be a JSON object.`);
      body = req.body as Record<string, unknown>;
    }
    const isPublic = method === "GET" && PUBLIC.some((r) => r.test(c));
    const headers: Record<string, string> = {};
    if (!isPublic) {
      if (ctx.secretId("access_key") === undefined || ctx.secretId("secret_key") === undefined) {
        throw new SonbalError("not_configured", `${ID}: ${split.path} is a private API and needs the access key and secret key.`, { next_steps: [askKey(ID)] });
      }
      const accessKey = await ctx.secretValue("access_key");
      if (accessKey === undefined) throw new SonbalError("not_configured", `${ID}: the access key is not registered.`, { next_steps: [askKey(ID)] });
      headers.authorization = `Bearer ${signJwt(spec, ctx, accessKey, body ? bodyPairs(body) : split.params)}`;
    }
    if (body) headers["content-type"] = "application/json; charset=utf-8";
    const shown: Record<string, string> = Object.fromEntries([...split.params, ...(body ? bodyPairs(body) : [])]);
    return {
      method, path: split.path, query: split.params, headers, shown,
      ...(body ? { body: JSON.stringify(body) } : {}),
      meta: { profile: ctx.profile, signed: !isPublic },
      // The JWT carries a fresh nonce each time it is signed; the approval still covers method, path, query and body.
      ...(!isPublic ? { volatileParams: ["authorization"] } : {}),
      ...(!isPublic ? { cacheTtl: 0 } : {}),
    };
  }

  function softError(data: unknown): string | SoftError | undefined {
    const err = field(data, "error");
    if (err === undefined || err === null || typeof err !== "object") return undefined;
    const name = String(field(err, "name") ?? "");
    const message = `${ID} ${name}: ${String(field(err, "message") ?? "")}`.trimEnd();
    if (/too_many|rate/i.test(name)) return { message, cause: "rate_limited", retry_in_s: 1 };
    if (/jwt|access_key|invalid_query_payload|no_authorization|expired/i.test(name)) return { message, cause: "not_configured", next_steps: [`secret_request("${ID}") to enter the keys again; check that the key allows this API and this IP.`] };
    return { message };
  }

  // ---- tools ----------------------------------------------------------------------------------------------------
  type Params = Record<string, unknown>;
  type Handler = (a: Params, ctx: ConnectorContext) => Promise<Envelope>;
  const badArg = (m: string): SonbalError => new SonbalError("bad_request", `${ID}: ${m}`);
  const market = (v: unknown): string => {
    const s = String(v).trim().toUpperCase();
    if (!/^[A-Z]{2,5}-[A-Z0-9]{1,15}$/.test(s)) throw badArg(`market must look like KRW-BTC (got "${String(v)}")`);
    return s;
  };
  const positive = (name: string, v: unknown): string => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw badArg(`${name} must be a positive number`);
    return String(v);
  };

  const balance: Handler = (_a, ctx) => ctx.get(ID, "/v1/accounts");
  /** Every waiting order: the exchange gives 100 a page and does not say that more follow. */
  const allOpenOrders = async (ctx: ConnectorContext, params: Record<string, string>): Promise<Envelope> => {
    const rows: unknown[] = [];
    for (let page = 1; ; page++) {
      const env = await ctx.get(ID, spec.openOrders.path, { params: { ...params, limit: String(ORDERS_A_PAGE), page: String(page) } });
      const list = Array.isArray(env.data) ? env.data : undefined;
      if (page === 1 && (!env.ok || list === undefined || list.length < ORDERS_A_PAGE)) return env;
      if (!env.ok || list === undefined) return { ...env, error: `${String(env.error)} (page ${page}; the ${rows.length} orders before it were read and are not all)` };
      rows.push(...list);
      if (list.length < ORDERS_A_PAGE) return { ...env, data: rows };
      if (page === ORDER_PAGES) return { ...env, data: rows, complete: false, note: `NOT all: the first ${rows.length} waiting orders; name a market for the others` };
    }
  };
  const orderStatus: Handler = (a, ctx) => {
    if (a.uuid !== undefined || a.identifier !== undefined) {
      return ctx.get(ID, "/v1/order", { params: a.uuid !== undefined ? { uuid: String(a.uuid) } : { identifier: String(a.identifier) } });
    }
    return allOpenOrders(ctx, { ...spec.openOrders.params, ...(a.market ? { market: market(a.market) } : {}) });
  };
  // ---- Upbit pockets and coin lending ----
  const pockets: Handler = (a, ctx) => (a.uuid !== undefined ? ctx.get(ID, "/v1/pockets/assets", { params: { uuid: String(a.uuid) } }) : ctx.get(ID, "/v1/pockets"));
  const pocketTransfer: Handler = (a, ctx) => {
    const body: Record<string, string> = { currency: String(a.currency).toUpperCase(), amount: positive("amount", a.amount) };
    if (a.to !== undefined) body.to = String(a.to);
    if (a.identifier !== undefined) body.identifier = String(a.identifier);
    if (a.from !== undefined) {
      if (a.to === undefined) throw badArg("a transfer from the main pocket's key names both from and to");
      return ctx.send(ID, "/v1/pockets/universal_transfers", "POST", { body: { from: String(a.from), ...body } });
    }
    return ctx.send(ID, "/v1/pockets/transfers", "POST", { body });
  };
  const LENDING_VIEWS: Record<string, { path: string; params: string[] }> = {
    chance: { path: "/v1/lendings/chance", params: [] },
    ongoing: { path: "/v1/lendings/ongoing", params: [] },
    closed: { path: "/v1/lendings/closed", params: ["limit", "cursor"] },
    one: { path: "/v1/lending", params: ["uuid"] },
    request: { path: "/v1/lendings/request", params: ["request_uuid", "identifier"] },
    transactions: { path: "/v1/lendings/transactions", params: ["lending_uuid", "limit", "cursor"] },
  };
  const lendings: Handler = (a, ctx) => {
    const v = LENDING_VIEWS[String(a.view ?? "ongoing")]!;
    const params: Record<string, string> = {};
    for (const k of v.params) if (a[k] !== undefined) params[k] = String(a[k]);
    return ctx.get(ID, v.path, { params });
  };
  const collaterals = (v: unknown): Array<{ currency: string; amount: string }> => {
    if (!Array.isArray(v) || v.length === 0) throw badArg("collaterals: a list of {currency, amount}, e.g. [{\"currency\":\"KRW\",\"amount\":\"1500000\"}]");
    return v.map((x: Record<string, unknown>) => ({ currency: String(x?.currency ?? "").toUpperCase(), amount: positive("collateral amount", x?.amount) }));
  };
  const LENDING_ACTIONS: Record<string, { path: string; build: (a: Params) => Record<string, unknown> }> = {
    test: { path: "/v1/lendings/test", build: (a) => ({ borrow_currency: String(a.borrow_currency).toUpperCase(), borrow_amount: positive("borrow_amount", a.borrow_amount), collaterals: collaterals(a.collaterals) }) },
    borrow: { path: "/v1/lendings", build: (a) => ({ borrow_currency: String(a.borrow_currency).toUpperCase(), borrow_amount: positive("borrow_amount", a.borrow_amount), collaterals: collaterals(a.collaterals) }) },
    borrow_more: { path: "/v1/lendings/borrow_more", build: (a) => ({ uuid: need(a, "uuid"), borrow_amount: positive("borrow_amount", a.borrow_amount) }) },
    add_collateral: { path: "/v1/lendings/adjust_collateral", build: (a) => ({ uuid: need(a, "uuid"), type: "add", collaterals: collaterals(a.collaterals) }) },
    repay: { path: "/v1/lendings/repay", build: (a) => (a.repayment_mode === "full" ? { uuid: need(a, "uuid"), repayment_mode: "full" } : { uuid: need(a, "uuid"), repayment_amount: positive("repayment_amount", a.repayment_amount) }) },
    repay_with_collateral: { path: "/v1/lendings/repay_with_collateral", build: (a) => ({ uuid: need(a, "uuid") }) },
  };
  const need = (a: Params, k: string): string => {
    if (a[k] === undefined || String(a[k]) === "") throw badArg(`${k} is needed for this action`);
    return String(a[k]);
  };
  const lending: Handler = (a, ctx) => {
    const act = LENDING_ACTIONS[String(a.action)]!;
    const body = act.build(a);
    if (String(a.action) !== "test") body.identifier = a.identifier !== undefined ? String(a.identifier) : `sonbal-${randomUUID()}`;
    return String(a.action) === "test" ? ctx.get(ID, act.path, { method: "POST", body }) : ctx.send(ID, act.path, "POST", { body });
  };
  const placeOrder: Handler = (a, ctx) => {
    const type = String(a.order_type);
    const body: Record<string, string> = { market: market(a.market), side: a.side === "sell" ? "ask" : "bid" };
    if (type === "limit") {
      body.ord_type = "limit"; body.volume = positive("volume", a.volume); body.price = positive("price", a.price);
    } else if (a.side === "sell") {
      if (a.price !== undefined) throw badArg("a market sell takes volume only");
      body.ord_type = "market"; body.volume = positive("volume", a.volume);
    } else {
      if (a.volume !== undefined) throw badArg("a market buy takes price only: the KRW amount to spend");
      body.ord_type = "price"; body.price = positive("price", a.price);
    }
    if (spec.identifier) body.identifier = a.identifier !== undefined ? String(a.identifier) : `sonbal-${randomUUID()}`;
    else if (a.identifier !== undefined) throw badArg("identifier is not supported here; look the order up by its uuid");
    return ctx.send(ID, "/v1/orders", "POST", { body });
  };
  const cancelOrder: Handler = (a, ctx) => {
    if ((a.uuid === undefined) === (a.identifier === undefined)) throw badArg("give uuid or identifier of the order (one of them)");
    return ctx.send(ID, "/v1/order", "DELETE", { params: a.uuid !== undefined ? { uuid: String(a.uuid) } : { identifier: String(a.identifier) } });
  };

  async function describeTrade(_req: CallerRequest, prepared: PreparedRequest): Promise<TradeDescription> {
    const where = `${spec.title} (profile ${String(prepared.meta.profile)})`;
    const c = canonicalPath(prepared.path);
    if (prepared.method === "POST" && c === "/v1/orders") {
      const b = JSON.parse(String(prepared.body ?? "{}")) as Record<string, string>;
      const side = b.side === "ask" ? "Sell" : "Buy";
      const krw = b.market?.startsWith("KRW-");
      if (b.ord_type === "limit") {
        const amount = Number(b.volume) * Number(b.price);
        return { kind: "order", summary: `${side} ${b.volume} ${b.market} at ${b.price} on ${where}`, ...(krw && Number.isFinite(amount) ? { amount: { value: amount, currency: "KRW" } } : {}), covered: ["market", "side", "ord_type", "volume", "price"] };
      }
      if (b.ord_type === "price") return { kind: "order", summary: `Buy ${b.market} at market for ${b.price} on ${where}`, ...(krw ? { amount: { value: Number(b.price), currency: "KRW" } } : {}), covered: ["market", "side", "ord_type", "price"] };
      return { kind: "order", summary: `Sell ${b.volume} ${b.market} at market on ${where}`, covered: ["market", "side", "ord_type", "volume"] };
    }
    if (prepared.method === "DELETE" && c.startsWith("/v1/order")) return { kind: "cancel", summary: `Cancel order ${prepared.query.map(([k, v]) => `${k}=${v}`).join(", ")} on ${where}` };
    if (prepared.method === "POST" && c === "/v1/deposits/krw") {
      const b = JSON.parse(String(prepared.body ?? "{}")) as Record<string, string>;
      const value = Number(b.amount);
      return { kind: "transfer", summary: `Deposit ${b.amount} KRW from the registered bank account into ${where}, confirmed with ${b.two_factor_type ?? "the second factor"}`, ...(Number.isFinite(value) ? { amount: { value, currency: "KRW" } } : {}), covered: ["amount", "two_factor_type"] };
    }
    if (prepared.method === "POST" && c === "/v1/deposits/generate_coin_address") {
      const b = JSON.parse(String(prepared.body ?? "{}")) as Record<string, string>;
      return { kind: "other", summary: `Create a deposit address for ${b.currency} (${b.net_type ?? b.currency}) on ${where}`, covered: ["currency", "net_type"] };
    }
    const b = prepared.body ? (JSON.parse(String(prepared.body)) as Record<string, unknown>) : {};
    const krw = (currency: unknown, amount: unknown) => (currency === "KRW" && Number.isFinite(Number(amount)) ? { amount: { value: Number(amount), currency: "KRW" } } : {});
    const coll = (v: unknown) => (Array.isArray(v) ? v.map((x: { currency?: string; amount?: string }) => `${x.amount} ${x.currency}`).join(" + ") : "");
    if (prepared.method === "POST" && (c === "/v1/pockets/universal_transfers" || c === "/v1/pockets/transfers")) {
      return { kind: "transfer", summary: `Move ${String(b.amount)} ${String(b.currency)} from ${b.from !== undefined ? `pocket ${String(b.from)}` : "this pocket"} to ${b.to !== undefined ? `pocket ${String(b.to)}` : "the main pocket"} on ${where}`, ...krw(b.currency, b.amount), covered: ["from", "to", "currency", "amount", "identifier"] };
    }
    if (prepared.method === "POST" && c.startsWith("/v1/lendings")) {
      const what = c === "/v1/lendings" ? `Borrow ${String(b.borrow_amount)} ${String(b.borrow_currency)} against ${coll(b.collaterals)}`
        : c === "/v1/lendings/borrow_more" ? `Borrow ${String(b.borrow_amount)} more on lending ${String(b.uuid)}`
          : c === "/v1/lendings/adjust_collateral" ? `${b.type === "remove" ? "Take back" : "Add"} collateral ${coll(b.collaterals)} on lending ${String(b.uuid)}`
            : c === "/v1/lendings/repay" ? `Repay lending ${String(b.uuid)} ${b.repayment_mode === "full" ? "in full" : `by ${String(b.repayment_amount)}`}`
              : c === "/v1/lendings/repay_with_collateral" ? `Repay lending ${String(b.uuid)} in full with its collateral`
                : `${prepared.method} ${prepared.path}`;
      return { kind: "other", summary: `${what} on ${where} (coin lending)`, covered: ["borrow_currency", "borrow_amount", "collaterals", "uuid", "type", "repayment_amount", "repayment_mode", "identifier"] };
    }
    return { kind: "other", summary: `${prepared.method} ${prepared.path} on ${where}` };
  }

  /** The provider's key list (GET /v1/api_keys) names each access key's end time; the profile's own key gives the date. */
  async function keyExpiry(ctx: ConnectorContext): Promise<string | undefined> {
    const mine = await ctx.secretValue("access_key");
    if (mine === undefined) return undefined;
    const env = await ctx.get(ID, "/v1/api_keys", ctx.profile === "default" ? {} : { account: ctx.profile });
    if (!env.ok || !Array.isArray(env.data)) return undefined;
    const row = (env.data as Array<Record<string, unknown>>).find((r) => r.access_key === mine);
    const at = typeof row?.expire_at === "string" ? row.expire_at : "";
    // The date as the provider writes it (its own offset, e.g. +09:00): the last day that still has some of the key's
    // life, so a key ending at 00:00:00 works until the day before.
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(at);
    if (!m) return undefined;
    const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    const midnight = m[4] === "00" && m[5] === "00" && m[6] === "00";
    return new Date(midnight ? day - 86_400_000 : day).toISOString().slice(0, 10);
  }

  return {
    prepare,
    softError,
    describeTrade,
    keyExpiry,
    orderLookupHint: (p) => {
      const b = p.body ? (JSON.parse(String(p.body)) as Record<string, string>) : {};
      if (canonicalPath(p.path).startsWith("/v1/lendings")) return `${ID}_lendings with view "request" and identifier="${String(b.identifier)}" says whether the request went through; check it before sending again.`;
      if (canonicalPath(p.path).startsWith("/v1/pockets/")) return `${ID}_pockets and GET /v1/pockets/universal_transfers or /v1/pockets/transfers (identifier ${String(b.identifier ?? "-")}) say whether the transfer went through; check them before sending again.`;
      return b.identifier ? `${ID}_order_status with identifier="${b.identifier}" says whether the order went through; check it before ordering again.` : `${ID}_order_status lists the open orders; check it before sending again.`;
    },
    // A JWT carries a fresh nonce (and timestamp): an approved trade gets a new one right before it is sent.
    async refresh(p: PreparedRequest, ctx: ConnectorContext): Promise<PreparedRequest> {
      if (p.meta.signed !== true) return p;
      const accessKey = await ctx.secretValue("access_key");
      if (accessKey === undefined) throw new SonbalError("not_configured", `${ID}: the access key is not registered.`);
      const body = p.body ? (JSON.parse(String(p.body)) as Record<string, unknown>) : undefined;
      return { ...p, headers: { ...p.headers, authorization: `Bearer ${signJwt(spec, ctx, accessKey, body ? bodyPairs(body) : p.query)}` } };
    },
    tools: {
      ranking: tool(RANKING_INPUT, `${spec.title}: all its markets in one quote currency ranked by 24 h traded value, or by price change up or down (market, name, price, change_pct, value_24h). Use it for "most traded", "biggest gainers", "biggest losers"; no key needed.`, (args, ctx) => ranking(ID, args, ctx)),
      balance: tool({}, `Balances of every asset in the ${spec.title} account (GET /v1/accounts). Needs the keys; never places orders.`, balance),
      order_status: tool({
        uuid: { type: "string", description: "One order by uuid." }, identifier: { type: "string", description: "One order by the identifier it was placed with." },
        market: { type: "string", description: "Only open orders of this market, e.g. KRW-BTC." },
      }, "One order (uuid or identifier), or the open orders. Check it after an unclear order before ordering again.", orderStatus),
      ...(spec.pocketsAndLending ? {
        pockets: tool({ uuid: { type: "string", description: "A sub-pocket's uuid: its assets (needs the main pocket's key)." } },
          `${spec.title} pockets: the main and sub-pockets with their uuids and names, or one sub-pocket's assets. Reads.`, pockets),
        pocket_transfer: tool({
          from: { type: "string", description: "With the main pocket's key: the pocket to move from (uuid). Leave out with a sub-pocket's key." },
          to: { type: "string", description: "The pocket to move to (uuid); with a sub-pocket's key left out means the main pocket." },
          currency: { type: "string", required: true, description: "e.g. KRW, BTC" }, amount: { type: "string", required: true, description: "How much to move, in the currency given, as text, e.g. \"0.01\"." },
          identifier: { type: "string", description: "Your own id for the transfer, to look it up." },
        }, `Move assets between your own ${spec.title} pockets. A trade: it waits for the user's approval and is sent once.`, pocketTransfer, "trade"),
        lendings: tool({
          view: { type: "string", enum: Object.keys(LENDING_VIEWS), description: "chance (what can be borrowed, collateral terms, limits), ongoing (default), closed, one (uuid), request (request_uuid or identifier: did a request go through), transactions (lending_uuid)." },
          uuid: { type: "string", description: "view one: the lending's uuid, from view ongoing or closed." }, request_uuid: { type: "string", description: "Only the lending made by this request (request_uuid of its answer)." }, identifier: { type: "string", description: "view request: the id you gave when asking for the lending, instead of request_uuid." }, lending_uuid: { type: "string", description: "Only this lending (its uuid from upbit_lendings)." },
          limit: { type: "string" }, cursor: { type: "string", description: "Where the next part starts: the value the previous answer gave." },
        }, `${spec.title} coin lending (코인빌리기): terms, your lendings and their history. Reads; needs the main pocket's key with the lending permission.`, lendings),
        lending: tool({
          action: { type: "string", enum: Object.keys(LENDING_ACTIONS), required: true, description: "test (checks the terms and the expected LTV, creates nothing), borrow, borrow_more, add_collateral, repay, repay_with_collateral." },
          borrow_currency: { type: "string", description: "test, borrow: the coin to borrow, e.g. BTC." },
          borrow_amount: { type: "string", description: "test, borrow, borrow_more: how much." },
          collaterals: { type: "array", description: "test, borrow, add_collateral: [{currency, amount}], e.g. [{\"currency\":\"KRW\",\"amount\":\"1500000\"}]." },
          uuid: { type: "string", description: "The lending, for borrow_more, add_collateral and the repays." },
          repayment_amount: { type: "string", description: "repay: how much; or repayment_mode full." },
          repayment_mode: { type: "string", enum: ["amount", "full"], description: "amount: pay back part (give the amount). full: pay back everything." },
          identifier: { type: "string", description: "Your own request id (one is made when left out); look the request up with lendings view request." },
        }, `${spec.title} coin lending (코인빌리기). test only checks; the others are trades: each waits for the user's approval and is sent once. Check lendings view chance first.`, lending, "trade"),
      } : {}),
      order: tool({
        market: { type: "string", required: true, description: "e.g. KRW-BTC" }, side: { type: "string", enum: ["buy", "sell"], required: true },
        order_type: { type: "string", enum: ["limit", "market"], required: true },
        volume: { type: "string", description: "Coin quantity: limit orders and market sells." },
        price: { type: "string", description: "Limit price; for a market buy the KRW amount to spend." },
        identifier: { type: "string", description: "Your own order id (one is made when left out); look the order up with it." },
      }, `Place an order on ${spec.title}. A trade: it waits for the user's approval and is then sent once, never retried.`, placeOrder, "trade"),
      cancel: tool({ uuid: { type: "string" }, identifier: { type: "string" } }, `Cancel an open order on ${spec.title} by uuid or identifier. A trade: it waits for approval.`, cancelOrder, "trade"),
    },
  };
}
